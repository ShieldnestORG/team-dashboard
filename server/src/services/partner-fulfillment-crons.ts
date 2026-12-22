// ---------------------------------------------------------------------------
// Partner Network fulfillment cron jobs
// Generates the guaranteed monthly content mentions per tier (Proof/Performance/Premium)
// and biweekly Sage strategy docs for Premium partners.
// ---------------------------------------------------------------------------

import { eq, inArray, sql, and } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { partnerCompanies } from "@paperclipai/db";
import { registerCronJob } from "./cron-registry.js";
import { contentService } from "./content.js";
import { sendTransactional } from "./email-templates.js";
import { sendAlert, type AlertType } from "./alerting.js";
import { partnerActivity } from "./partner-reports.js";
import { trackPartnerMention } from "./partner-content.js";
import { logger } from "../middleware/logger.js";

const COMPANY_ID =
  process.env.TEAM_DASHBOARD_COMPANY_ID || "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";

// Monthly mention quotas per tier (matches partner-network-prd.md).
export const TIER_QUOTA: Record<string, number> = {
  proof: 2,
  performance: 8,
  premium: 20,
};

// Content plan per tier: ordered list of { personality, contentType }.
// Slice to quota minus already-generated count.
export const TIER_CONTENT_PLAN: Record<string, Array<{ personality: string; contentType: string; ownerAgent: string }>> = {
  proof: [
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "spark", contentType: "discord", ownerAgent: "spark" },
  ],
  performance: [
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "linkedin", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "spark", contentType: "discord", ownerAgent: "spark" },
    { personality: "spark", contentType: "bluesky", ownerAgent: "spark" },
  ],
  premium: [
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "linkedin", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "linkedin", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "linkedin", ownerAgent: "cipher" },
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "linkedin", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
    { personality: "spark", contentType: "discord", ownerAgent: "spark" },
    { personality: "spark", contentType: "bluesky", ownerAgent: "spark" },
    { personality: "spark", contentType: "discord", ownerAgent: "spark" },
    { personality: "spark", contentType: "bluesky", ownerAgent: "spark" },
    // The Sage strategy doc (separate cron) is sold on top of the 20 mentions.
    { personality: "cipher", contentType: "blog_post", ownerAgent: "cipher" },
    { personality: "blaze", contentType: "tweet", ownerAgent: "blaze" },
  ],
};

async function getMentionsThisMonth(db: Db, partnerId: string, onlyPublished: boolean): Promise<number> {
  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);
  const result = await db.execute(sql`
    SELECT COUNT(*)::int AS cnt
    FROM content_items
    WHERE partner_id = ${partnerId}::uuid
      AND content_type <> 'strategy_doc'
      AND created_at >= ${startOfMonth.toISOString()}
      ${onlyPublished ? sql`AND status = 'published'` : sql``}
  `);
  const rows = result as unknown as Array<{ cnt: number }>;
  return rows[0]?.cnt ?? 0;
}

type Partner = typeof partnerCompanies.$inferSelect;

/** Makes what is still missing from this month's quota. A draft nobody
 *  published is not a delivered mention, so only published items count. */
async function generateMentionsForPartner(db: Db, partner: Partner): Promise<void> {
  const quota = TIER_QUOTA[partner.tier] ?? 0;
  if (quota === 0) return;

  const published = await getMentionsThisMonth(db, partner.id, true);
  const toGenerate = (TIER_CONTENT_PLAN[partner.tier] ?? []).slice(published, quota);
  if (toGenerate.length === 0) return;

  const failures: string[] = [];
  for (const item of toGenerate) {
    try {
      await contentService(db).generate({
        personalityId: item.personality,
        contentType: item.contentType,
        topic: `${partner.name} — ${partner.industry === "Unknown" ? "" : `${partner.industry} `}partner spotlight`,
        companyId: COMPANY_ID,
        partnerId: partner.id,
      });
      await trackPartnerMention(db, partner.slug);
    } catch (err) {
      failures.push(errorKind(err));
      logger.error(
        { err, partnerId: partner.id, personality: item.personality },
        "partner:mentions — generation failed",
      );
    }
  }

  if (failures.length > 0 && partner.isPaying) {
    await alertUndelivered(
      partner,
      "content mentions",
      `${failures.length} of ${toGenerate.length} pieces failed (${[...new Set(failures)].join(", ")})`,
    );
  }
  logger.info(
    { partnerId: partner.id, tier: partner.tier, generated: toGenerate.length - failures.length },
    "partner:mentions — batch complete",
  );
}

async function mentionsBatchFailed(partner: Partner, err: unknown): Promise<void> {
  logger.error({ err, partnerId: partner.id }, "partner:mentions — batch failed");
  if (partner.isPaying) await alertUndelivered(partner, "content mentions", `batch failed (${errorKind(err)})`);
}

const firstBatchRunning = new Set<string>();

/** The first month's mentions, on activation rather than on the next 1st. */
export async function runFirstMentionBatch(db: Db, partner: Partner): Promise<void> {
  if (firstBatchRunning.has(partner.id)) return;
  firstBatchRunning.add(partner.id);
  try {
    // A redelivered payment event must not make a second batch.
    if ((await getMentionsThisMonth(db, partner.id, false)) > 0) return;
    await generateMentionsForPartner(db, partner);
  } catch (err) {
    await mentionsBatchFailed(partner, err);
  } finally {
    firstBatchRunning.delete(partner.id);
  }
}

async function generatePartnerMentions(db: Db): Promise<void> {
  const activePartners = await db
    .select()
    .from(partnerCompanies)
    .where(
      and(
        eq(partnerCompanies.companyId, COMPANY_ID),
        inArray(partnerCompanies.status, ["trial", "active"]),
      ),
    );

  for (const partner of activePartners) {
    try {
      await generateMentionsForPartner(db, partner);
    } catch (err) {
      await mentionsBatchFailed(partner, err);
    }
  }
}

// Owner alerts carry no raw error text (it can hold addresses, keys or SQL):
// the error code or class only. The full error goes to the log.
function errorKind(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown } | null;
  const kind = typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "";
  return /^[A-Za-z0-9_]{1,40}$/.test(kind) ? kind : "unknown";
}

async function alertUndelivered(
  partner: { id: string; name: string },
  what: "strategy document" | "content mentions",
  reason: string,
): Promise<void> {
  await sendAlert(
    "partner_fulfillment_failed" as AlertType,
    `Partner not served: ${what} for ${partner.name}`,
    [`Partner: ${partner.name}`, `Partner id: ${partner.id}`, `Missing: ${what}`, `Reason: ${reason}`].join("\n"),
    { cooldownKey: `partner_fulfillment_failed:${what}:${partner.id}` },
  );
}

// Sage strategy document for Premium partners — biweekly. Stored in
// content_items (contentType "strategy_doc", never auto-published: it has no
// social platform) and emailed to the partner.
async function generatePremiumStrategyDocs(db: Db): Promise<void> {
  const premiumPartners = await db
    .select()
    .from(partnerCompanies)
    .where(
      and(
        eq(partnerCompanies.companyId, COMPANY_ID),
        eq(partnerCompanies.tier, "premium"),
        inArray(partnerCompanies.status, ["active"]),
      ),
    );

  for (const partner of premiumPartners) {
    try {
      const until = new Date();
      const since = new Date(until.getTime() - 14 * 24 * 60 * 60 * 1000);
      const activity = await partnerActivity(db, partner, since, until);
      const doc = await contentService(db).generate({
        personalityId: "sage",
        contentType: "strategy_doc",
        topic: `Strategy review for ${partner.name}: the last 14 days and the next plan`,
        companyId: COMPANY_ID,
        partnerId: partner.id,
        facts: [
          `Business: ${partner.name}`,
          `Industry: ${partner.industry}`,
          `Location: ${partner.location ?? "not given"}`,
          `Website: ${partner.website ?? "not given"}`,
          `Description: ${partner.description ?? "not given"}`,
          `Services: ${partner.services?.join(", ") || "not given"}`,
          `Clicks in the last 14 days by source: ${activity.clickSources.map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`,
          `Published in the last 14 days (${activity.published.length}):`,
          ...activity.published.map((line) => `- ${line}`),
        ].join("\n"),
      });

      const email = partner.contactEmail?.trim();
      if (!email) {
        await alertUndelivered(partner, "strategy document", "the partner has no contact email");
        continue;
      }
      const delivered = await sendTransactional("partner-strategy-doc", email, {
        recipientEmail: email,
        companyName: partner.name,
        documentText: doc.content,
      });
      if (!delivered) {
        await alertUndelivered(partner, "strategy document", `email not delivered (content item ${doc.contentId})`);
        continue;
      }
      logger.info({ partnerId: partner.id }, "partner:strategy-doc — sent to premium partner");
    } catch (err) {
      logger.error({ err, partnerId: partner.id }, "partner:strategy-doc — failed");
      await alertUndelivered(partner, "strategy document", `generation failed (${errorKind(err)})`);
    }
  }
}

export function startPartnerFulfillmentCrons(db: Db): void {
  // Monthly mention generation — 1st of month at 10 AM (staggered from directory at 9 AM).
  registerCronJob({
    jobName: "partner:mentions:generate",
    schedule: "0 10 1 * *",
    ownerAgent: "cipher",
    sourceFile: "partner-fulfillment-crons.ts",
    handler: () => generatePartnerMentions(db),
  });

  // Biweekly Sage strategy doc for Premium partners — 1st and 15th at 8 AM.
  registerCronJob({
    jobName: "partner:strategy-doc:premium",
    schedule: "0 8 1,15 * *",
    ownerAgent: "sage",
    sourceFile: "partner-fulfillment-crons.ts",
    handler: () => generatePremiumStrategyDocs(db),
  });
}
