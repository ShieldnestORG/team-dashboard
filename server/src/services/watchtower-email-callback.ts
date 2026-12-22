// ---------------------------------------------------------------------------
// Watchtower email callback — outbound signed HTTP to the storefront.
//
// Mirrors creditscore-email-callback.ts. Per docs/OWNERSHIP.md, Resend
// templates live in coherencedaddy-landing; team-dashboard posts a
// {kind, to, data} envelope with HMAC-SHA256 signature, the storefront
// resolves the template and calls Resend.
//
// This file is deliberately decoupled from the watchtower service so that
// shipping the storefront-side template later doesn't require a backend
// redeploy — the callback fails-soft when env vars are missing.
//
// Secrets:
//   WATCHTOWER_CALLBACK_KEY        — shared HMAC secret with storefront.
//   WATCHTOWER_EMAIL_CALLBACK_URL  — storefront receiver, optional.
// ---------------------------------------------------------------------------

import { createHmac } from "node:crypto";
import { logger } from "../middleware/logger.js";

export type WatchtowerEmailKind =
  | "watchtower_weekly_digest"
  | "answer_check_report"
  | "watchtower_welcome";

export interface WatchtowerWeeklyDigestData {
  brand: string;
  weekStartISO: string;
  totalMentions: number;
  totalPrompts: number;
  totalEngines: number;
  topExcerpts: Array<{
    engine: string;
    prompt: string;
    sentiment: string;
    excerpt: string;
  }>;
  reportUrl: string;
  /**
   * UTM-tagged portal deep-link to this run's dashboard view. Rendered as
   * the primary footer CTA. See `buildDashboardRunUrl`.
   */
  dashboardUrl: string;
  /**
   * UTM-tagged portal billing page link. Rendered as a small footer link
   * ("Manage subscription") to reduce churn-via-buried-cancel.
   */
  manageSubscriptionUrl: string;
  /**
   * How many answers named each competitor (migration 0159), comparable to
   * `totalMentions`. Present only when the subscriber named competitors.
   */
  competitors?: Array<{ name: string; mentions: number }>;
  /**
   * Google-rank entries (migration 0119). Optional and backwards-compatible:
   * present only for trackRank subscriptions. The storefront digest template
   * renders a "Google rank" section when this is a non-empty array.
   */
  rank?: Array<{
    query: string;
    position: number | null;
    matchedUrl: string | null;
    topUrl: string | null;
  }>;
  /**
   * Hallucination / accuracy alerts (Watchtower accuracy judge, 2026-06).
   * Present only when the subscription supplied ground-truth text AND the
   * Haiku judge flagged at least one engine answer as contradicting it.
   * Optional + backward-compatible: absent for subscriptions without ground
   * truth and for older team-dashboard deploys that predate the feature.
   * Rendered as an "Accuracy alerts" section only when this is a non-empty
   * array; no-ops entirely when absent or empty (same guard as rankSection /
   * competitorsSection).
   */
  accuracyAlerts?: Array<{
    engine: string            // EngineId: chatgpt | claude | perplexity | gemini | grok
    prompt: string            // the prompt whose answer contradicted ground truth
    claim: string             // the specific incorrect statement the judge extracted
    correction: string        // what the ground truth actually says
    severity: "high" | "low"  // judge-assigned; high = factual contradiction, low = misleading/incomplete
  }>;
  /**
   * Engines that left cells unanswered this run (HTTP 429 quota, 5xx,
   * timeout, blank answer), one entry per engine: `failed` of `queried`
   * cells and the most common error class. Present only when some engine
   * failed; a failed cell is NOT a "not mentioned" result. Optional +
   * backward-compatible: the storefront template ignores it until it
   * renders a "did not answer" line (coherencedaddy-landing follow-up).
   */
  engineFailures?: Array<{
    engine: string;
    failed: number;
    queried: number;
    reason: string;
  }>;
  // TODO(stream-f): when Agent E ships the `watchtower_prompt_versions`
  // table (PR pending), add an optional `promptVersionChange` field here
  // and inline a "prompt set changed since last run" notice in the
  // template. Skipped now to avoid blocking on that schema.
}

// ---------------------------------------------------------------------------
// Portal URL helpers (UTM-tagged)
//
// Convention: read `PORTAL_BASE_URL`, fall back to `https://app.coherencedaddy.com`.
// Mirrors `server/src/services/customer-portal.ts:portalBaseUrl()` so the
// digest, the Stripe-portal redirect, and the upsell endpoint all agree on
// what "the portal" is.
// ---------------------------------------------------------------------------

function portalBaseUrl(): string {
  return (
    process.env.PORTAL_BASE_URL?.trim() || "https://app.coherencedaddy.com"
  ).replace(/\/$/, "");
}

export function buildDashboardRunUrl(runId: string): string {
  const base = portalBaseUrl();
  const qs = new URLSearchParams({
    run: runId,
    utm_source: "watchtower-digest",
    utm_medium: "email",
    utm_campaign: "weekly-digest",
  });
  return `${base}/watchtower?${qs.toString()}`;
}

export function buildManageSubscriptionUrl(): string {
  const base = portalBaseUrl();
  const qs = new URLSearchParams({
    utm_source: "watchtower-digest",
    utm_medium: "email",
    utm_campaign: "manage-subscription",
  });
  return `${base}/billing?${qs.toString()}`;
}

export interface AnswerCheckReportData {
  brand: string;
  domain: string | null;
  prompt: string;
  mentionCount: number;
  enginesUsed: string[];
  perEngine: Array<{
    engine: string;
    ok: boolean;
    mentioned: boolean;
    sentiment: string;
    excerpt: string | null;
  }>;
  upgradeUrl: string;
}

/** Sent once, when a paid subscription is first created. */
export interface WatchtowerWelcomeData {
  brand: string;
  domain: string | null;
  promptCount: number;
  competitors: string[];
  /** The first weekly run after the purchase (Monday 09:00 UTC). */
  firstDigestISO: string;
  /** Portal page; a new buyer signs in there with the address this went to. */
  dashboardUrl: string;
  manageSubscriptionUrl: string;
}

export function buildWelcomeUrls(): Pick<WatchtowerWelcomeData, "dashboardUrl" | "manageSubscriptionUrl"> {
  const utm = "utm_source=watchtower-welcome&utm_medium=email&utm_campaign=welcome";
  return {
    dashboardUrl: `${portalBaseUrl()}/watchtower?${utm}`,
    manageSubscriptionUrl: `${portalBaseUrl()}/billing?${utm}`,
  };
}

export interface SendArgs<TData> {
  kind: WatchtowerEmailKind;
  to: string;
  data: TData;
  messageId?: string;
}

export function signBody(body: string, secret: string): string {
  return `v1=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

function callbackEndpoint(): string | null {
  const url = process.env.WATCHTOWER_EMAIL_CALLBACK_URL?.trim();
  if (url) return url;
  // Fallback to the storefront prod path (consistent with creditscore).
  // Disable the fallback by setting WATCHTOWER_EMAIL_CALLBACK_URL_FALLBACK_ENABLED=false.
  if (process.env.WATCHTOWER_EMAIL_CALLBACK_URL_FALLBACK_ENABLED === "false") {
    return null;
  }
  return "https://freetools.coherencedaddy.com/api/email/watchtower";
}

// Both resolve true only when the storefront accepted the envelope; false means
// the send was skipped or failed (already logged here). They never throw.
export async function sendAnswerCheckReport(
  args: SendArgs<AnswerCheckReportData>,
): Promise<boolean> {
  return postEnvelope(args);
}

export async function sendWatchtowerDigest(
  args: SendArgs<WatchtowerWeeklyDigestData>,
): Promise<boolean> {
  return postEnvelope(args);
}

export async function sendWatchtowerWelcome(
  args: SendArgs<WatchtowerWelcomeData>,
): Promise<boolean> {
  return postEnvelope(args);
}

async function postEnvelope<T>(args: SendArgs<T>): Promise<boolean> {
  const secret = process.env.WATCHTOWER_CALLBACK_KEY?.trim();
  const endpoint = callbackEndpoint();

  if (!secret || !endpoint) {
    logger.warn(
      { kind: args.kind, hasSecret: !!secret, hasEndpoint: !!endpoint },
      "watchtower-email: callback not configured, skipping send",
    );
    return false;
  }

  const body = JSON.stringify({
    kind: args.kind,
    to: args.to,
    data: args.data,
    messageId: args.messageId,
    sentAt: new Date().toISOString(),
  });

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Watchtower-Signature": signBody(body, secret),
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.error(
        {
          kind: args.kind,
          to: args.to,
          status: res.status,
          text: text.slice(0, 200),
        },
        "watchtower-email: callback returned non-2xx",
      );
      return false;
    }
    logger.info({ kind: args.kind, to: args.to }, "watchtower-email: delivered");
    return true;
  } catch (err) {
    logger.error(
      { err, kind: args.kind, to: args.to },
      "watchtower-email: callback failed",
    );
    return false;
  }
}
