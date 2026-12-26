// ---------------------------------------------------------------------------
// Watchtower weekly cron registration.
//
// Job:    watchtower:weekly-runs
// When:   Every Monday at 09:00 UTC.
// Owner:  watchtower (the brand-mention monitor product agent).
//
// On tick: select every active+weekly subscription, fan out runs with
// concurrency 5, then queue a per-subscription digest email via the
// storefront callback. Engine env vars are checked inside each adapter;
// missing keys produce a single warning log per run, not a crash.
// ---------------------------------------------------------------------------

import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { customerAccounts, watchtowerSubscriptions } from "@paperclipai/db";
import { registerCronJob } from "./cron-registry.js";
import { runSubscription } from "./watchtower-monitor.js";
import { ALL_ENGINES } from "./watchtower-engines/index.js";
import {
  buildDashboardRunUrl,
  buildManageSubscriptionUrl,
  sendWatchtowerDigest,
  type WatchtowerWeeklyDigestData,
} from "./watchtower-email-callback.js";
import { safeErrorCode, sendProductAlert } from "./product-alerts.js";
import { logger } from "../middleware/logger.js";

const WEEKLY_SCHEDULE = "0 9 * * 1"; // Monday 09:00 UTC
const FANOUT_CONCURRENCY = 5;

export interface WatchtowerWeeklyRunsResult {
  processed: number;
  totalMentions: number;
  errors: number;
  /** Subscriptions that ran but had no resolvable recipient — digest skipped to prevent leaking. */
  skippedNoRecipient: number;
}

/**
 * Mask an email for log output: `user@example.com` → `us***@example.com`.
 * Keeps the domain intact for ops debugging without leaking the local-part.
 */
export function maskEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at <= 0) return "***";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

/**
 * Resolve the digest recipient email for a single subscription row.
 *
 * Resolution order:
 *   1. `account_id` → `customer_accounts.email` (the normal paid path).
 *   2. the subscription's own captured `email` (e.g. promo clients inserted
 *      without a customer_accounts row — see watchtower_subscriptions.email,
 *      documented as the recipient fallback).
 *
 * Returns `null` when neither resolves. The cron treats `null` as "skip this
 * subscription's digest". The fallback is the subscription's OWN email, not a
 * shared ops env address — so it does not reintroduce the cross-customer leak
 * the account-only path guarded against (one env address receiving every
 * customer's mentions).
 */
export async function resolveWatchtowerRecipient(
  db: Db,
  subscription: { id: string; accountId: string | null; email?: string | null },
): Promise<string | null> {
  if (subscription.accountId) {
    const [account] = await db
      .select({ email: customerAccounts.email })
      .from(customerAccounts)
      .where(eq(customerAccounts.id, subscription.accountId));

    const email = account?.email?.trim().toLowerCase();
    if (email) return email;
  }

  const subEmail = subscription.email?.trim().toLowerCase();
  return subEmail || null;
}

/** A paying subscriber got no digest this week. */
function alertNotDelivered(sub: { id: string; brandName: string }, why: string): void {
  sendProductAlert(
    "watchtower_run_failed",
    sub.id,
    `Watchtower weekly digest not delivered: ${sub.brandName}`,
    `${why}\n\nSubscription: ${sub.id}\nBrand: ${sub.brandName}`,
  );
}

/**
 * Exported for tests — does the same work the cron handler does, returns
 * a summary. Tests inject a `db` against an embedded Postgres.
 */
export async function runWeeklyWatchtowerJobs(
  db: Db,
): Promise<WatchtowerWeeklyRunsResult> {
  const subs = await db
    .select()
    .from(watchtowerSubscriptions)
    .where(
      and(
        eq(watchtowerSubscriptions.status, "active"),
        eq(watchtowerSubscriptions.frequency, "weekly"),
      ),
    );

  let processed = 0;
  let totalMentions = 0;
  let errors = 0;
  let skippedNoRecipient = 0;

  const skippedEngines = ALL_ENGINES.filter((a) => !a.enabled()).map((a) => a.id);
  if (subs.length > 0 && skippedEngines.length > 0) {
    sendProductAlert(
      "watchtower_engine_skipped",
      "weekly",
      `Watchtower: ${skippedEngines.length} engine(s) not asked this week`,
      `No API key is set for: ${skippedEngines.join(", ")}. Weekly digests for this cycle do not include them.`,
    );
  }

  let cursor = 0;
  const workers = Array.from({
    length: Math.min(FANOUT_CONCURRENCY, subs.length || 1),
  }).map(async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= subs.length) return;
      const sub = subs[idx]!;
      try {
        const result = await runSubscription(db, sub.id);
        processed += 1;
        totalMentions += result.mentionCount;

        const recipient = await resolveWatchtowerRecipient(db, sub);
        if (!recipient) {
          skippedNoRecipient += 1;
          logger.warn(
            {
              subscriptionId: sub.id,
              brand: sub.brandName,
              accountId: sub.accountId,
              action: "skipped-no-account",
            },
            "watchtower: digest skipped — no account/email resolvable for subscription (refusing to fall back to shared ops env to prevent cross-customer leak)",
          );
          alertNotDelivered(sub, "The subscription has no account or email address, so there is nobody to send to.");
          continue;
        }

        if (!(await sendDigest(recipient, sub.brandName, result))) {
          alertNotDelivered(sub, "The run finished but the storefront did not accept the digest email (see server logs).");
          continue;
        }
        logger.info(
          {
            subscriptionId: sub.id,
            recipientEmail: maskEmail(recipient),
            action: "sent",
          },
          "watchtower: digest dispatched",
        );
      } catch (err) {
        errors += 1;
        logger.error(
          { err, subscriptionId: sub.id, brand: sub.brandName },
          "watchtower: subscription run failed",
        );
        alertNotDelivered(sub, `The weekly run failed (${safeErrorCode(err)}; see server logs).`);
      }
    }
  });
  await Promise.all(workers);

  return { processed, totalMentions, errors, skippedNoRecipient };
}

/**
 * Build the weekly digest payload for one run. Pure — exported for tests.
 * `engineFailures` is present only when an engine left cells unanswered, so a
 * clean run's payload is unchanged (same pattern as `rank`).
 */
export function buildWeeklyDigestData(
  brand: string,
  result: Awaited<ReturnType<typeof runSubscription>>,
  runAt: Date = new Date(),
): WatchtowerWeeklyDigestData {
  const summary = result.summary;
  const totalEngines = Object.keys(summary.byEngine).length;
  const portal = process.env.TEAM_DASHBOARD_PUBLIC_URL ?? "";
  const reportUrl = portal
    ? `${portal.replace(/\/$/, "")}/api/watchtower/runs/${result.runId}`
    : "";
  const engineFailures = summarizeEngineFailures(summary);

  return {
    brand,
    weekStartISO: weekStartOf(runAt).toISOString(),
    totalMentions: result.mentionCount,
    totalPrompts: result.totalPrompts,
    totalEngines,
    topExcerpts: summary.topExcerpts.slice(0, 3),
    reportUrl,
    dashboardUrl: buildDashboardRunUrl(result.runId),
    manageSubscriptionUrl: buildManageSubscriptionUrl(),
    // Present only when competitors were named at checkout (migration 0159).
    ...(summary.competitors && summary.competitors.length > 0 ? { competitors: summary.competitors } : {}),
    // Present only for trackRank subscriptions (migration 0119); omitted
    // otherwise so the digest payload is unchanged for existing customers.
    ...(summary.rank && summary.rank.length > 0 ? { rank: summary.rank } : {}),
    // Present only when the accuracy judge (migration 0123) flagged
    // contradictions; omitted otherwise so the payload is unchanged for
    // subscriptions without ground truth.
    ...(summary.accuracyAlerts && summary.accuracyAlerts.length > 0
      ? { accuracyAlerts: summary.accuracyAlerts }
      : {}),
    ...(engineFailures.length > 0 ? { engineFailures } : {}),
  };
}

/** Monday 00:00 UTC of the week `at` falls in: the week the digest reports. */
function weekStartOf(at: Date): Date {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  return start;
}

/** Per engine with failed cells: counts + the most common error class. */
function summarizeEngineFailures(
  summary: Awaited<ReturnType<typeof runSubscription>>["summary"],
): NonNullable<WatchtowerWeeklyDigestData["engineFailures"]> {
  const out: NonNullable<WatchtowerWeeklyDigestData["engineFailures"]> = [];
  for (const [engine, counts] of Object.entries(summary.byEngine)) {
    if (!counts.failed) continue;
    const tally = new Map<string, number>();
    for (const e of summary.engineErrors ?? []) {
      if (e.engine === engine) tally.set(e.error, (tally.get(e.error) ?? 0) + 1);
    }
    let reason = "";
    let best = 0;
    for (const [error, n] of tally) {
      if (n > best) {
        reason = error;
        best = n;
      }
    }
    out.push({ engine, failed: counts.failed, queried: counts.queried, reason });
  }
  return out;
}

async function sendDigest(
  to: string,
  brand: string,
  result: Awaited<ReturnType<typeof runSubscription>>,
): Promise<boolean> {
  return sendWatchtowerDigest({
    kind: "watchtower_weekly_digest",
    to,
    data: buildWeeklyDigestData(brand, result),
    messageId: `watchtower:${result.runId}`,
  });
}

export function startWatchtowerCron(db: Db): void {
  registerCronJob({
    jobName: "watchtower:weekly-runs",
    schedule: WEEKLY_SCHEDULE,
    ownerAgent: "watchtower",
    sourceFile: "watchtower-cron.ts",
    handler: async () => {
      try {
        const summary = await runWeeklyWatchtowerJobs(db);
        logger.info(
          summary,
          "watchtower: weekly cycle complete",
        );
      } catch (err) {
        logger.error({ err }, "watchtower: weekly cycle failed");
        sendProductAlert(
          "watchtower_run_failed",
          "cycle",
          "Watchtower weekly cycle failed",
          `No digest is guaranteed to have gone out this week (${safeErrorCode(err)}; see server logs).`,
        );
        throw err;
      }
    },
  });
}
