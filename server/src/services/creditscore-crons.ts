// ---------------------------------------------------------------------------
// CreditScore cron jobs.
//
// One job: creditscore:scan — every 6 hours, picks up active subscriptions
// whose last complete rescan is older than the tier's cadence, and kicks off
// a fresh audit. Pro = weekly, Starter/Growth = monthly. Report tier is
// one-time-only and ignored.
//
// Owner agent: auditor. See docs/products/creditscore-prd.md § Agent
// Assignments and docs/operations/cron-inventory.md § Product Fulfillment.
// ---------------------------------------------------------------------------

import { and, desc, eq, gt, inArray, like, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { alertEvents, creditscoreReports, creditscoreSubscriptions } from "@paperclipai/db";
import { registerCronJob } from "./cron-registry.js";
import {
  FIRST_REPORT_RETRY_AFTER_MS,
  creditscoreService,
  isDegradedAuditResult,
  type CreditscoreServiceDeps,
} from "./creditscore.js";
import { sendCreditscoreEmail } from "./creditscore-email-callback.js";
import { alertReportEmailNotConfirmed, safeErrorCode, sendProductAlert } from "./product-alerts.js";
import { logger } from "../middleware/logger.js";

// Tier cadence in milliseconds.
const CADENCE_MS: Record<string, number> = {
  starter: 30 * 24 * 60 * 60 * 1000, // ~monthly
  growth: 30 * 24 * 60 * 60 * 1000, // ~monthly
  pro: 7 * 24 * 60 * 60 * 1000, // weekly
};

// Score-drop threshold that triggers an alert email.
const SCORE_DROP_ALERT_THRESHOLD = 10;

// A scan that keeps failing stays due, so it is told once a day, not each cycle.
// Read from alert_events so a restart does not reset it.
async function alertScanFailed(db: Db, sub: { id: string; domain: string | null }, err: unknown): Promise<void> {
  const [recent] = await db
    .select({ id: alertEvents.id })
    .from(alertEvents)
    .where(
      and(
        eq(alertEvents.type, "creditscore_report_failed"),
        like(alertEvents.body, `The scheduled scan failed %Subscription: ${sub.id}%`),
        gt(alertEvents.createdAt, new Date(Date.now() - 24 * 60 * 60_000)),
      ),
    )
    .limit(1)
    // An unreadable history must not silence the alert or stop the other scans.
    .catch(() => []);
  if (recent) return;
  sendProductAlert(
    "creditscore_report_failed",
    `scan:${sub.id}`,
    `Site Score scheduled scan failed: ${sub.domain}`,
    `The scheduled scan failed (${safeErrorCode(err)}; see server logs).\n\nSubscription: ${sub.id}\nDomain: ${sub.domain}`,
  );
}

async function runScheduledScans(db: Db, deps?: CreditscoreServiceDeps): Promise<void> {
  const svc = creditscoreService(db, deps);
  const now = Date.now();

  // A stored report is not a delivered one: send any first report still owed.
  await svc.retryFirstReports().catch((err) => {
    logger.error({ err }, "creditscore:scan — first-report retry failed");
  });
  await svc.alertStuckOneTimeReports().catch((err) => {
    logger.error({ err }, "creditscore:scan — stuck one-time report check failed");
  });

  const dueSubs = await db
    .select()
    .from(creditscoreSubscriptions)
    .where(
      and(
        inArray(creditscoreSubscriptions.tier, ["starter", "growth", "pro"]),
        or(
          eq(creditscoreSubscriptions.status, "active"),
          eq(creditscoreSubscriptions.status, "past_due"),
        ),
      ),
    );

  let enqueued = 0;
  let skipped = 0;

  for (const sub of dueSubs) {
    if (!sub.domain) {
      skipped += 1;
      continue;
    }
    const cadence = CADENCE_MS[sub.tier];
    if (!cadence) {
      skipped += 1;
      continue;
    }

    // When was the last complete report for this sub?
    const last = await db
      .select({
        score: creditscoreReports.score,
        createdAt: creditscoreReports.createdAt,
      })
      .from(creditscoreReports)
      .where(
        and(
          eq(creditscoreReports.subscriptionId, sub.id),
          eq(creditscoreReports.status, "complete"),
        ),
      )
      .orderBy(desc(creditscoreReports.createdAt))
      .limit(1);

    const lastAt = last[0]?.createdAt?.getTime() ?? 0;
    if (lastAt && now - lastAt < cadence) {
      skipped += 1;
      continue;
    }

    const previousScore = last[0]?.score ?? null;

    try {
      const { result } = await svc.generateReport(sub.domain, {
        subscriptionId: sub.id,
        email: sub.email ?? undefined,
      });
      enqueued += 1;

      if (result && sub.email) {
        // Refuse to email customers off a degraded result. generateReport
        // already wrote status:"degraded" + score:null to the DB, but it
        // returns the in-memory AuditResult unchanged (with the bogus
        // score:30 / all-zero subscores), so without this guard the cron
        // would fire score_drop_alert / weekly_report / monthly_report
        // emails containing fake data the moment Firecrawl flapped.
        if (isDegradedAuditResult(result)) {
          logger.warn(
            { subId: sub.id, domain: sub.domain },
            "creditscore:scan — skipping email; rescan was degraded; will retry next cycle",
          );
          continue;
        }
        // Nothing was stored for this customer before and nothing was mailed
        // (the first audit was lost or degraded): this one goes as the welcome.
        if (!sub.firstReportEmailedAt && !last[0]) {
          await svc.deliverOwedReport(sub, result);
          continue;
        }
        // Score-drop alert takes priority over the regular monthly report.
        if (
          typeof previousScore === "number" &&
          result.score <= previousScore - SCORE_DROP_ALERT_THRESHOLD
        ) {
          const id = await sendCreditscoreEmail({
            kind: "score_drop_alert",
            to: sub.email,
            data: {
              url: result.url,
              previousScore,
              newScore: result.score,
              delta: result.score - previousScore,
              topIssues: result.recommendations.slice(0, 3).map((r) => r.title),
            },
          });
          if (!id) alertReportEmailNotConfirmed("score_drop_alert", sub);
        } else {
          const kind = sub.tier === "pro" ? "weekly_report" : "monthly_report";
          const id = await sendCreditscoreEmail({
            kind,
            to: sub.email,
            data: {
              url: result.url,
              score: result.score,
              breakdown: result.breakdown,
              competitors: result.competitors,
              recommendations: result.recommendations,
              previousScore,
            },
          });
          if (!id) alertReportEmailNotConfirmed(kind, sub);
        }
      }
    } catch (err) {
      logger.error(
        { err, subId: sub.id, domain: sub.domain },
        "creditscore:scan — generateReport failed for subscription",
      );
      await alertScanFailed(db, sub, err);
    }
  }

  logger.info(
    { enqueued, skipped, considered: dueSubs.length },
    "creditscore:scan — cycle complete",
  );
}

export function startCreditscoreCrons(db: Db): void {
  registerCronJob({
    jobName: "creditscore:scan",
    schedule: "0 */6 * * *", // every 6 hours
    ownerAgent: "auditor",
    sourceFile: "creditscore-crons.ts",
    handler: () => runScheduledScans(db),
  });
  // A restart is what loses a first email, so also look once after boot, late
  // enough that a report stored just before the restart is old enough to retry.
  setTimeout(() => {
    const svc = creditscoreService(db);
    void svc
      .retryFirstReports()
      .catch((err) => logger.error({ err }, "creditscore: first-report retry after boot failed"));
    void svc
      .alertStuckOneTimeReports()
      .catch((err) => logger.error({ err }, "creditscore: stuck one-time report check after boot failed"));
  }, FIRST_REPORT_RETRY_AFTER_MS + 60_000).unref();
}

// Export for testing / manual trigger from services/creditscore.scheduleScans.
export { runScheduledScans };
