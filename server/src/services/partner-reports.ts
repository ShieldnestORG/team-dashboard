/**
 * Partner reports — monthly metrics email + site health monitoring.
 *
 * - sendPartnerMonthlyReports: each active paying partner gets last month's numbers
 * - sendPartnerMetricsReport: runs the above, then sends the owner the combined summary
 * - checkPartnerSiteHealth: HEAD-checks deployed partner sites, alerts on failures
 */

import { eq, and, gte, lt, ne, sql, count } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { partnerCompanies, partnerClicks, partnerSiteContent, contentItems } from "@paperclipai/db";
import { sendAlert, type AlertType } from "./alerting.js";
import { sendTransactional } from "./email-templates.js";
import { logger } from "../middleware/logger.js";
import { safeFetch } from "../lib/ssrf-guard.js";

const COMPANY_ID =
  process.env.TEAM_DASHBOARD_COMPANY_ID ||
  "8365d8c2-ea73-4c04-af78-a7db3ee7ecd4";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PartnerStats {
  id: string;
  slug: string;
  name: string;
  industry: string;
  location: string | null;
  status: string;
  tier: string;
  totalClicks: number;
  recentClicks: number;
  contentMentions: number;
  siteContentCount: number;
  siteDeployStatus: string;
  dashboardToken: string | null;
  baselineAnalytics: {
    capturedAt: string;
    monthlyVisitors?: number;
    domainAuthority?: number;
    topKeywords?: string[];
    sourceBreakdown?: Record<string, number>;
  } | null;
  clickSources: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Data gathering
// ---------------------------------------------------------------------------

async function gatherPartnerStats(db: Db): Promise<PartnerStats[]> {
  // Get active/trial partners
  const partners = await db
    .select()
    .from(partnerCompanies)
    .where(
      and(
        eq(partnerCompanies.companyId, COMPANY_ID),
        sql`${partnerCompanies.status} IN ('active', 'trial')`,
      ),
    );

  if (partners.length === 0) return [];

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const results: PartnerStats[] = [];

  for (const p of partners) {
    // Total clicks
    const [totalRow] = await db
      .select({ value: count() })
      .from(partnerClicks)
      .where(
        and(
          eq(partnerClicks.partnerSlug, p.slug),
          eq(partnerClicks.companyId, COMPANY_ID),
        ),
      );

    // Clicks in last 30 days
    const [recentRow] = await db
      .select({ value: count() })
      .from(partnerClicks)
      .where(
        and(
          eq(partnerClicks.partnerSlug, p.slug),
          eq(partnerClicks.companyId, COMPANY_ID),
          gte(partnerClicks.clickedAt, thirtyDaysAgo),
        ),
      );

    // Click sources breakdown (last 30 days)
    const sourceRows = await db
      .select({
        sourceType: partnerClicks.sourceType,
        value: count(),
      })
      .from(partnerClicks)
      .where(
        and(
          eq(partnerClicks.partnerSlug, p.slug),
          eq(partnerClicks.companyId, COMPANY_ID),
          gte(partnerClicks.clickedAt, thirtyDaysAgo),
        ),
      )
      .groupBy(partnerClicks.sourceType);

    const clickSources: Record<string, number> = {};
    for (const row of sourceRows) {
      clickSources[row.sourceType || "unknown"] = row.value;
    }

    // Site content count
    const [siteContentRow] = await db
      .select({ value: count() })
      .from(partnerSiteContent)
      .where(eq(partnerSiteContent.partnerId, p.id));

    results.push({
      id: p.id,
      slug: p.slug,
      name: p.name,
      industry: p.industry,
      location: p.location,
      status: p.status,
      tier: p.tier,
      totalClicks: totalRow?.value ?? 0,
      recentClicks: recentRow?.value ?? 0,
      contentMentions: p.contentMentions,
      siteContentCount: siteContentRow?.value ?? 0,
      siteDeployStatus: p.siteDeployStatus,
      dashboardToken: p.dashboardToken,
      baselineAnalytics: p.baselineAnalytics ?? null,
      clickSources,
    });
  }

  return results;
}

// ---------------------------------------------------------------------------
// One partner's own numbers for a period
// ---------------------------------------------------------------------------

export async function partnerActivity(
  db: Db,
  partner: { id: string; slug: string },
  since: Date,
  until: Date,
): Promise<{ clickSources: Array<[string, number]>; published: string[] }> {
  const sourceRows = await db
    .select({ sourceType: partnerClicks.sourceType, value: count() })
    .from(partnerClicks)
    .where(
      and(
        eq(partnerClicks.partnerSlug, partner.slug),
        eq(partnerClicks.companyId, COMPANY_ID),
        gte(partnerClicks.clickedAt, since),
        lt(partnerClicks.clickedAt, until),
        sql`${partnerClicks.visitorType} IS DISTINCT FROM 'agent'`,
      ),
    )
    .groupBy(partnerClicks.sourceType);

  const mentions = await db
    .select({ channel: contentItems.platform, text: contentItems.content })
    .from(contentItems)
    .where(
      and(
        eq(contentItems.partnerId, partner.id),
        eq(contentItems.status, "published"),
        ne(contentItems.contentType, "strategy_doc"),
        gte(contentItems.publishedAt, since),
        lt(contentItems.publishedAt, until),
      ),
    );
  const sitePages = await db
    .select({ title: partnerSiteContent.title })
    .from(partnerSiteContent)
    .where(
      and(
        eq(partnerSiteContent.partnerId, partner.id),
        eq(partnerSiteContent.status, "published"),
        gte(partnerSiteContent.publishedAt, since),
        lt(partnerSiteContent.publishedAt, until),
      ),
    );

  const excerpt = (text: string) => {
    const line = text.replace(/\s+/g, " ").trim();
    return line.length > 140 ? `${line.slice(0, 137)}...` : line;
  };
  return {
    clickSources: sourceRows
      .map((r): [string, number] => [r.sourceType || "direct", r.value])
      .sort((x, y) => y[1] - x[1]),
    published: [
      ...mentions.map((m) => `${m.channel}: ${excerpt(m.text)}`),
      ...sitePages.map((p) => `your site: ${excerpt(p.title)}`),
    ],
  };
}

/** The calendar month (UTC) before `now`. */
function previousMonth(now: Date) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const label = since.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  return { since, until, label };
}

export async function sendPartnerMonthlyReports(db: Db, now = new Date()) {
  const { since, until, label } = previousMonth(now);
  const partners = await db
    .select()
    .from(partnerCompanies)
    .where(
      and(
        eq(partnerCompanies.companyId, COMPANY_ID),
        eq(partnerCompanies.status, "active"),
        eq(partnerCompanies.isPaying, true),
      ),
    );

  const result = { sent: [] as string[], skipped: [] as string[], failed: [] as string[] };
  const base = process.env.PAPERCLIP_PUBLIC_URL || "https://api.coherencedaddy.com";

  for (const p of partners) {
    if (p.convertedAt && p.convertedAt >= until) continue; // not a partner yet that month
    const email = p.contactEmail?.trim();
    if (!email) {
      result.skipped.push(p.name);
      continue;
    }
    try {
      const activity = await partnerActivity(db, p, since, until);
      const delivered = await sendTransactional("partner-monthly-report", email, {
        recipientEmail: email,
        companyName: p.name,
        month: label,
        clickSources: activity.clickSources,
        published: activity.published,
        partnerDashboardUrl: `${base}/partner-dashboard/${p.slug}`,
        partnerToken: p.dashboardToken ?? undefined,
      });
      (delivered ? result.sent : result.failed).push(p.name);
    } catch (err) {
      logger.error({ err, partner: p.slug }, "partner monthly report failed");
      result.failed.push(p.name);
    }
  }
  return { ...result, month: label };
}

// ---------------------------------------------------------------------------
// Send report
// ---------------------------------------------------------------------------

export async function sendPartnerMetricsReport(db: Db): Promise<void> {
  // Partner mails first; a failure there must not cost the owner the summary.
  let delivery: string[];
  try {
    const r = await sendPartnerMonthlyReports(db);
    delivery = [
      `Partner reports for ${r.month}: ${r.sent.length} sent.`,
      ...(r.skipped.length ? [`Skipped, no contact email: ${r.skipped.join(", ")}`] : []),
      ...(r.failed.length ? [`Not delivered: ${r.failed.join(", ")}`] : []),
    ];
  } catch (err) {
    logger.error({ err }, "partner monthly reports failed");
    delivery = ["Partner reports were NOT sent: the run failed. See the server log."];
  }

  try {
    const stats = await gatherPartnerStats(db);
    // Plain text: the alert frame escapes its body.
    const lines = [
      `Active or trial partners: ${stats.length}`,
      `Clicks (30d): ${stats.reduce((n, p) => n + p.recentClicks, 0)}`,
      "",
      ...stats.flatMap((p) => [
        `${p.name} (${p.tier}, ${p.status})`,
        `  clicks 30d ${p.recentClicks}, total ${p.totalClicks}, mentions ${p.contentMentions}, site pages ${p.siteContentCount}, site ${p.siteDeployStatus}`,
        `  sources 30d: ${Object.entries(p.clickSources).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`,
      ]),
      "",
      ...delivery,
    ];
    await sendAlert(
      "partner_metrics_report" as AlertType,
      "AEO Partner Network — Monthly Report",
      lines.join("\n"),
    );
    logger.info("Partner metrics email sent");
  } catch (err) {
    logger.error({ err }, "Failed to send partner metrics email");
  }
}

// ---------------------------------------------------------------------------
// Site health check
// ---------------------------------------------------------------------------

export async function checkPartnerSiteHealth(db: Db): Promise<void> {
  const partners = await db
    .select({
      name: partnerCompanies.name,
      slug: partnerCompanies.slug,
      siteUrl: partnerCompanies.siteUrl,
    })
    .from(partnerCompanies)
    .where(
      and(
        eq(partnerCompanies.companyId, COMPANY_ID),
        eq(partnerCompanies.siteDeployStatus, "deployed"),
        sql`${partnerCompanies.siteUrl} IS NOT NULL`,
      ),
    );

  if (partners.length === 0) {
    logger.info("Partner site health check: no deployed sites to check");
    return;
  }

  let healthy = 0;
  let down = 0;

  for (const p of partners) {
    if (!p.siteUrl) continue;

    try {
      const resp = await safeFetch(p.siteUrl, {
        method: "HEAD",
        signal: AbortSignal.timeout(10000),
      });

      if (resp.ok) {
        healthy++;
      } else {
        down++;
        await sendAlert(
          "service_down",
          `Partner site down: ${p.name}`,
          `${p.siteUrl} returned ${resp.status}`,
        );
      }
    } catch (err) {
      down++;
      const reason = err instanceof Error ? err.message : String(err);
      await sendAlert(
        "service_down",
        `Partner site down: ${p.name}`,
        `${p.siteUrl} — ${reason}`,
      );
    }
  }

  logger.info(
    { healthy, down },
    `Partner site health check: ${healthy} healthy, ${down} down`,
  );
}
