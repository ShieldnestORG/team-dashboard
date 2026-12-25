import { and, asc, desc, eq, gt, inArray, isNull, like, lt, notExists, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  alertEvents,
  creditscorePlans,
  creditscoreReports,
  creditscoreSubscriptions,
} from "@paperclipai/db";
import { stripeRequest, verifyStripeSignature } from "./stripe-client.js";
import { logger } from "../middleware/logger.js";
import {
  runAudit,
  scoreCompetitors,
  type AuditResult,
  type CompetitorAudit,
} from "../routes/audit.js";
import { isDegradedAuditResult } from "../lib/audit-degraded.js";
import { sendCreditscoreEmail } from "./creditscore-email-callback.js";
import { linkStripeCustomerToAccount } from "./customer-account-linker.js";
import { safeErrorCode, sendProductAlert } from "./product-alerts.js";
import {
  invoiceSubscriptionId,
  invoiceSubscriptionPeriod,
  subscriptionPeriod,
  type StripeInvoiceLineLike,
  type StripeInvoiceSubscriptionLike,
  type StripeSubscriptionPeriodLike,
} from "./stripe-shapes.js";

// ---------------------------------------------------------------------------
// CreditScore product service.
// Mirrors the structure of bundle-entitlements.ts.
// ---------------------------------------------------------------------------

export type CreditscoreTier = "report" | "starter" | "growth" | "pro";

export interface CreateCheckoutArgs {
  // Slug of the creditscore_plans row (e.g. "starter_monthly").
  tier: string;
  // Site URL the customer is auditing; stored on the subscription.
  url: string;
  email?: string;
  auditResultId?: string;
  companyId?: string;
  successUrl?: string;
  cancelUrl?: string;
}

function domainFromUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export { isDegradedAuditResult };

type RawScrape = AuditResult["rawData"][number];
function rawDataForDb(result: AuditResult): RawScrape[] | null {
  return result.rawData && result.rawData.length > 0 ? result.rawData : null;
}

// Where Stripe returns the buyer: the storefront has a page per subscription
// tier, and one shared page for every other tier.
const STOREFRONT_URL = "https://creditscore.coherencedaddy.com";
const SUCCESS_PAGE_BY_TIER: Record<string, string> = {
  starter: "starter-success",
  growth: "growth-success",
};

// Ceiling for all of one report's competitor scoring, above the five
// per-competitor limits (90 s each). Past it the report goes out unscored.
const COMPETITOR_SCORING_TIMEOUT_MS = 8 * 60_000;

// A first report still unmailed is retried once it is older than the longest
// possible delivery (audit plus scoring) and until it is too old to be welcome.
export const FIRST_REPORT_RETRY_AFTER_MS = 15 * 60_000;
const FIRST_REPORT_RETRY_WINDOW_MS = 7 * 24 * 60 * 60_000;
// Purchases that may be mailed: not unpaid, behind on payment or cancelled.
const PAID_STATUSES = ["active", "fulfilled"];

type SubscriptionRow = typeof creditscoreSubscriptions.$inferSelect;

export interface CreditscoreServiceDeps {
  // Overrides for tests; the defaults are scoreCompetitors' own.
  competitorAudit?: CompetitorAudit;
  competitorTimeoutMs?: number;
  competitorScoringTimeoutMs?: number;
}

export function creditscoreService(db: Db, deps: CreditscoreServiceDeps = {}) {
  // Adds real competitor scores to a report that is already stored. Never
  // throws or hangs: the caller always gets a report to mail.
  async function withCompetitorScores(result: AuditResult, reportId: string): Promise<AuditResult> {
    if (!result.competitors?.length) return result;
    let timer: NodeJS.Timeout | undefined;
    try {
      const competitors = await Promise.race([
        scoreCompetitors(
          result.competitors.map((c) => c.domain),
          deps.competitorAudit,
          deps.competitorTimeoutMs,
        ),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("competitor scoring timed out")),
            deps.competitorScoringTimeoutMs ?? COMPETITOR_SCORING_TIMEOUT_MS,
          );
        }),
      ]);
      const scored = { ...result, competitors };
      await db
        .update(creditscoreReports)
        .set({ resultJson: scored as unknown as Record<string, unknown>, updatedAt: new Date() })
        .where(eq(creditscoreReports.id, reportId));
      return scored;
    } catch (err) {
      logger.warn({ err, reportId }, "creditscore: competitor scoring failed; sending without scores");
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function listPlans() {
    return db
      .select()
      .from(creditscorePlans)
      .where(eq(creditscorePlans.active, true));
  }

  async function getPlanBySlug(slug: string) {
    const rows = await db
      .select()
      .from(creditscorePlans)
      .where(eq(creditscorePlans.slug, slug))
      .limit(1);
    return rows[0] ?? null;
  }

  async function getReport(reportId: string) {
    const rows = await db
      .select()
      .from(creditscoreReports)
      .where(eq(creditscoreReports.id, reportId))
      .limit(1);
    return rows[0] ?? null;
  }

  async function resolveEntitlement(args: { domain?: string; email?: string }) {
    const filters: Parameters<typeof and> = [];
    if (args.email) filters.push(eq(creditscoreSubscriptions.email, args.email));
    if (args.domain) filters.push(eq(creditscoreSubscriptions.domain, args.domain));
    if (!filters.length) return null;

    const rows = await db
      .select()
      .from(creditscoreSubscriptions)
      .where(
        and(
          or(
            eq(creditscoreSubscriptions.status, "active"),
            eq(creditscoreSubscriptions.status, "past_due"),
          ),
          ...filters,
        ),
      )
      .orderBy(desc(creditscoreSubscriptions.createdAt))
      .limit(1);

    return rows[0] ?? null;
  }

  async function createCheckout(args: CreateCheckoutArgs): Promise<{ url: string; sessionId: string }> {
    const plan = await getPlanBySlug(args.tier);
    if (!plan) throw new Error(`Unknown creditscore plan: ${args.tier}`);
    if (!plan.stripePriceId) {
      throw new Error(`Creditscore plan ${args.tier} has no Stripe price configured`);
    }

    const domain = domainFromUrl(args.url);
    if (!domain) throw new Error("Valid url required (must be absolute URL)");

    const successUrl =
      args.successUrl ||
      process.env.CREDITSCORE_SUCCESS_URL ||
      `${STOREFRONT_URL}/creditscore-home/${SUCCESS_PAGE_BY_TIER[plan.tier] ?? "success"}?session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl =
      args.cancelUrl ||
      process.env.CREDITSCORE_CANCEL_URL ||
      `${STOREFRONT_URL}/?checkout=canceled`;

    const mode = plan.billingInterval === "one_time" ? "payment" : "subscription";

    const body: Record<string, string> = {
      mode,
      "line_items[0][price]": plan.stripePriceId,
      "line_items[0][quantity]": "1",
      success_url: successUrl,
      cancel_url: cancelUrl,
      allow_promotion_codes: "true",
      "metadata[product]": "creditscore",
      "metadata[plan_slug]": plan.slug,
      "metadata[tier]": plan.tier,
      "metadata[billing_interval]": plan.billingInterval,
      "metadata[domain]": domain,
      "metadata[url]": args.url,
    };
    if (args.email) body.customer_email = args.email;
    if (args.companyId) body["metadata[company_id]"] = args.companyId;
    if (args.auditResultId) body["metadata[audit_result_id]"] = args.auditResultId;

    const session = await stripeRequest<{ id: string; url: string }>(
      "POST",
      "/checkout/sessions",
      body,
    );

    await db.insert(creditscoreSubscriptions).values({
      companyId: args.companyId ?? null,
      email: args.email || null,
      domain,
      planId: plan.id,
      tier: plan.tier,
      stripeCheckoutSessionId: session.id,
      status: "pending",
    });

    return { url: session.url, sessionId: session.id };
  }

  async function compGrant(args: {
    tier: string;
    url: string;
    email: string;
    compReason: string;
    grantedByUserId?: string;
    durationDays?: number;
  }): Promise<{ subscriptionId: string }> {
    const plan = await getPlanBySlug(args.tier);
    if (!plan) throw new Error(`Unknown creditscore plan: ${args.tier}`);

    const domain = domainFromUrl(args.url);
    if (!domain) throw new Error("Valid url required (must be absolute URL)");

    const reason = args.compReason.trim();
    if (!reason) throw new Error("compReason required");

    const oneTime = plan.billingInterval === "one_time";
    const now = new Date();
    const durationDays = args.durationDays ?? 30;
    const periodEnd = oneTime
      ? null
      : new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);

    const [row] = await db
      .insert(creditscoreSubscriptions)
      .values({
        companyId: null,
        email: args.email,
        domain,
        planId: plan.id,
        tier: plan.tier,
        status: oneTime ? "fulfilled" : "active",
        currentPeriodStart: oneTime ? null : now,
        currentPeriodEnd: periodEnd,
        compReason: reason,
        grantedByUserId: args.grantedByUserId ?? null,
      })
      .returning({ id: creditscoreSubscriptions.id });
    const subId = row!.id;

    // Fire-and-forget initial audit + welcome email (mirrors paid checkout path).
    void generateReport(args.url, {
      subscriptionId: subId,
      email: args.email,
    })
      .then(async ({ result }) => {
        if (!result) return;
        if (isDegradedAuditResult(result)) {
          logger.warn(
            { subId },
            "creditscore: skipping welcome email — initial report was degraded; will retry on next scheduled scan",
          );
          return;
        }
        await sendFirstReport(subId, result);
      })
      .catch((err) => {
        logger.error({ err, subId }, "creditscore: comp grant initial audit failed");
      });

    return { subscriptionId: subId };
  }

  async function createPromoCode(args: {
    code: string;
    percentOff?: number;
    amountOffCents?: number;
    currency?: string;
    maxRedemptions?: number;
    expiresAt?: Date | null;
    duration?: "once" | "repeating" | "forever";
    durationInMonths?: number;
    name?: string;
  }): Promise<{ couponId: string; promoCodeId: string; code: string }> {
    const code = args.code.trim().toUpperCase();
    if (!code) throw new Error("code required");
    if (!/^[A-Z0-9_-]{3,40}$/.test(code)) {
      throw new Error("code must be 3-40 chars, A-Z 0-9 _ - only");
    }
    if (
      (args.percentOff == null || args.percentOff <= 0) &&
      (args.amountOffCents == null || args.amountOffCents <= 0)
    ) {
      throw new Error("percentOff or amountOffCents required");
    }

    const couponBody: Record<string, unknown> = {
      duration: args.duration ?? "once",
      name: args.name ?? `CreditScore promo ${code}`,
    };
    if (args.percentOff != null) couponBody.percent_off = String(args.percentOff);
    if (args.amountOffCents != null) {
      couponBody.amount_off = String(args.amountOffCents);
      couponBody.currency = (args.currency ?? "usd").toLowerCase();
    }
    if (args.duration === "repeating" && args.durationInMonths) {
      couponBody.duration_in_months = String(args.durationInMonths);
    }
    if (args.maxRedemptions && args.maxRedemptions > 0) {
      couponBody.max_redemptions = String(args.maxRedemptions);
    }

    const coupon = await stripeRequest<{ id: string }>("POST", "/coupons", couponBody);

    const promoBody: Record<string, unknown> = {
      coupon: coupon.id,
      code,
    };
    if (args.expiresAt) {
      promoBody.expires_at = String(Math.floor(args.expiresAt.getTime() / 1000));
    }
    if (args.maxRedemptions && args.maxRedemptions > 0) {
      promoBody.max_redemptions = String(args.maxRedemptions);
    }

    const promo = await stripeRequest<{ id: string; code: string }>(
      "POST",
      "/promotion_codes",
      promoBody,
    );

    return { couponId: coupon.id, promoCodeId: promo.id, code: promo.code };
  }

  async function listPromoCodes(): Promise<
    Array<{
      id: string;
      code: string;
      active: boolean;
      timesRedeemed: number;
      maxRedemptions: number | null;
      expiresAt: number | null;
      coupon: {
        id: string;
        percentOff: number | null;
        amountOff: number | null;
        currency: string | null;
        duration: string;
      };
    }>
  > {
    type StripePromo = {
      id: string;
      code: string;
      active: boolean;
      times_redeemed: number;
      max_redemptions: number | null;
      expires_at: number | null;
      coupon: {
        id: string;
        percent_off: number | null;
        amount_off: number | null;
        currency: string | null;
        duration: string;
      };
    };
    const res = await stripeRequest<{ data: StripePromo[] }>(
      "GET",
      "/promotion_codes?limit=100",
    );
    return res.data.map((p) => ({
      id: p.id,
      code: p.code,
      active: p.active,
      timesRedeemed: p.times_redeemed,
      maxRedemptions: p.max_redemptions,
      expiresAt: p.expires_at,
      coupon: {
        id: p.coupon.id,
        percentOff: p.coupon.percent_off,
        amountOff: p.coupon.amount_off,
        currency: p.coupon.currency,
        duration: p.coupon.duration,
      },
    }));
  }

  async function activateFromCheckout(session: {
    id: string;
    customer?: string;
    subscription?: string;
    payment_intent?: string;
    payment_status?: string;
    customer_email?: string | null;
    customer_details?: { email?: string | null } | null;
    metadata?: Record<string, string>;
  }) {
    const meta = session.metadata ?? {};
    const oneTime = meta.billing_interval === "one_time";
    const stillPending = and(
      eq(creditscoreSubscriptions.stripeCheckoutSessionId, session.id),
      eq(creditscoreSubscriptions.status, "pending"),
    );
    // The storefront's buy button sends no address, so the one Stripe collected
    // is often the only one there is. Every report send needs it on the row.
    const buyerEmail = (session.customer_details?.email || session.customer_email || "")
      .trim()
      .toLowerCase();
    const keepEmail = buyerEmail
      ? { email: sql`coalesce(nullif(${creditscoreSubscriptions.email}, ''), ${buyerEmail})` }
      : {};

    // A bank payment completes checkout before the money arrives: stay pending
    // and let checkout.session.async_payment_succeeded fulfil it.
    // "no_payment_required" is a 100% promo code.
    if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
      logger.info(
        { sessionId: session.id, paymentStatus: session.payment_status },
        "creditscore: checkout not paid yet — not fulfilling",
      );
      await db
        .update(creditscoreSubscriptions)
        .set({ ...keepEmail, updatedAt: new Date() })
        .where(stillPending);
      return;
    }

    // Only the delivery that moves the row out of pending fulfils, so a
    // redelivered event does not regenerate and resend the report.
    const [sub] = await db
      .update(creditscoreSubscriptions)
      .set({
        ...keepEmail,
        stripeCustomerId: session.customer ?? null,
        stripeSubscriptionId: session.subscription ?? null,
        stripePaymentIntentId: session.payment_intent ?? null,
        status: oneTime ? "fulfilled" : "active",
        updatedAt: new Date(),
      })
      .where(stillPending)
      .returning();

    if (!sub) {
      const existing = await db
        .select({ id: creditscoreSubscriptions.id })
        .from(creditscoreSubscriptions)
        .where(eq(creditscoreSubscriptions.stripeCheckoutSessionId, session.id))
        .limit(1);
      // A row that already left "pending" is a redelivery. No row at all means
      // someone paid and there is nothing to deliver to.
      if (!existing[0]) {
        alertFulfilmentFailed(
          { tier: meta.tier, domain: meta.domain, email: buyerEmail, sessionId: session.id },
          "payment received but no subscription row matches this checkout session",
        );
      }
      return;
    }

    const sale = {
      tier: sub.tier,
      domain: sub.domain,
      email: sub.email,
      sessionId: session.id,
      subscriptionId: sub.id,
    };
    sendProductAlert(
      "creditscore_sale",
      session.id,
      `Site Score sale: ${sub.tier} for ${sub.domain}`,
      saleLines(sale),
    );

    if (!meta.url) {
      alertFulfilmentFailed(sale, "the checkout session carries no site url; no report was made");
      return;
    }
    // Fire-and-forget: the webhook answers Stripe without waiting for the audit.
    void deliverFirstReport(sub, meta.url, sale);
  }

  interface Sale {
    tier?: string | null;
    domain?: string | null;
    email?: string | null;
    sessionId: string;
    subscriptionId?: string;
  }

  function saleLines(sale: Sale): string {
    return [
      `Tier: ${sale.tier ?? "unknown"}`,
      `Domain: ${sale.domain ?? "unknown"}`,
      `Buyer email: ${sale.email || "none"}`,
      `Stripe checkout session: ${sale.sessionId}`,
      ...(sale.subscriptionId ? [`Subscription: ${sale.subscriptionId}`] : []),
    ].join("\n");
  }

  function alertFulfilmentFailed(sale: Sale, why: string): void {
    sendProductAlert(
      "creditscore_fulfilment_failed",
      sale.sessionId,
      `Site Score paid but not delivered: ${sale.domain ?? sale.sessionId}`,
      `${why}\n\n${saleLines(sale)}`,
    );
  }

  // The initial audit for the purchased domain and the tier-appropriate welcome
  // email. Every way this can end without the buyer getting mail alerts the owner.
  async function deliverFirstReport(
    sub: typeof creditscoreSubscriptions.$inferSelect,
    url: string,
    sale: Sale,
  ): Promise<void> {
    try {
      const { result } = await generateReport(url, {
        subscriptionId: sub.id,
        email: sub.email ?? undefined,
      });
      if (!result) return alertFulfilmentFailed(sale, "the audit returned no result");
      if (isDegradedAuditResult(result)) {
        logger.warn({ subId: sub.id }, "creditscore: skipping welcome email — initial report was degraded");
        return alertFulfilmentFailed(
          sale,
          "the first report came out degraded (the crawler got little or no content), so no email was sent. A one-time report is never retried.",
        );
      }
      if (!sub.email) return alertFulfilmentFailed(sale, "no buyer email on the session, so the report was not sent");
      if ((await sendFirstReport(sub.id, result)) === "not_confirmed") {
        alertFulfilmentFailed(sale, "the report email was not confirmed as sent by the storefront (see server logs)");
      }
    } catch (err) {
      logger.error({ err, subId: sub.id }, "creditscore: initial audit after checkout failed");
      alertFulfilmentFailed(sale, `the report could not be made (${safeErrorCode(err)}; see server logs)`);
    }
  }

  // The only place a first report is mailed. The row lock lets one sender
  // through at a time and a crash releases it; the marker is written only when
  // the storefront confirms. A crash between the two means a repeat, not a loss.
  async function sendFirstReport(
    subId: string,
    report: AuditResult,
  ): Promise<"sent" | "not_confirmed" | "skipped"> {
    return db.transaction(async (tx) => {
      const [sub] = await tx
        .select()
        .from(creditscoreSubscriptions)
        .where(
          and(
            eq(creditscoreSubscriptions.id, subId),
            isNull(creditscoreSubscriptions.firstReportEmailedAt),
            inArray(creditscoreSubscriptions.status, PAID_STATUSES),
          ),
        )
        // Not "for update": that would also block new report rows for this sub.
        .for("no key update");
      if (!sub?.email) return "skipped";
      const messageId = await sendCreditscoreEmail({
        kind:
          sub.tier === "report"
            ? "one_time_report"
            : sub.tier === "pro"
              ? "welcome_pro"
              : sub.tier === "growth"
                ? "welcome_growth"
                : "welcome_starter",
        to: sub.email,
        messageId: `first-report:${sub.id}`,
        data: {
          url: report.url,
          score: report.score,
          breakdown: report.breakdown,
          competitors: report.competitors,
          recommendations: report.recommendations,
          scanFrequency: sub.tier === "pro" ? "weekly" : "monthly",
        },
      });
      if (!messageId) return "not_confirmed";
      await tx
        .update(creditscoreSubscriptions)
        .set({ firstReportEmailedAt: new Date() })
        .where(eq(creditscoreSubscriptions.id, sub.id));
      return "sent";
    });
  }

  // Refunds are not recorded on these rows, so Stripe is asked before a late
  // send. Only one-time checkouts store a payment intent.
  async function isRefunded(paymentIntentId: string | null): Promise<boolean> {
    if (!paymentIntentId) return false;
    const intent = await stripeRequest<{
      latest_charge?: { refunded?: boolean; amount_refunded?: number; disputed?: boolean } | null;
    }>("GET", `/payment_intents/${paymentIntentId}?expand[]=latest_charge`);
    const charge = intent.latest_charge;
    return Boolean(charge && (charge.refunded || charge.amount_refunded || charge.disputed));
  }

  // One "still not delivered" alert per purchase per day, counting the one
  // raised at checkout. Read from alert_events so a restart does not reset it.
  async function alertStillOwed(sale: Sale, why: string): Promise<void> {
    const [recent] = await db
      .select({ id: alertEvents.id })
      .from(alertEvents)
      .where(
        and(
          eq(alertEvents.type, "creditscore_fulfilment_failed"),
          like(alertEvents.body, `%Subscription: ${sale.subscriptionId}%`),
          gt(alertEvents.createdAt, new Date(Date.now() - 24 * 60 * 60_000)),
        ),
      )
      .limit(1);
    if (!recent) alertFulfilmentFailed(sale, why);
  }

  // A first report mailed after checkout's own attempt, from a report already
  // made. Never throws.
  async function deliverOwedReport(sub: SubscriptionRow, report: AuditResult): Promise<void> {
    const sale = {
      tier: sub.tier,
      domain: sub.domain,
      email: sub.email,
      sessionId: sub.stripeCheckoutSessionId ?? sub.id,
      subscriptionId: sub.id,
    };
    try {
      if (await isRefunded(sub.stripePaymentIntentId)) return;
      if ((await sendFirstReport(sub.id, report)) === "not_confirmed") {
        await alertStillOwed(sale, "the report email is still not confirmed as sent; it will be retried");
      }
    } catch (err) {
      logger.error({ err, subId: sub.id }, "creditscore: first-report retry failed");
      await alertStillOwed(sale, `the report email retry failed (${safeErrorCode(err)}; see server logs)`).catch(
        (alertErr) => logger.error({ err: alertErr, subId: sub.id }, "creditscore: could not raise the alert"),
      );
    }
  }

  // Mails every stored first report that never went out (a restart mid-scoring,
  // a failed send). No new audit.
  async function retryFirstReports(): Promise<void> {
    const owed = await db
      .selectDistinctOn([creditscoreSubscriptions.id], {
        sub: creditscoreSubscriptions,
        report: creditscoreReports.resultJson,
        reportedAt: creditscoreReports.createdAt,
      })
      .from(creditscoreSubscriptions)
      .innerJoin(creditscoreReports, eq(creditscoreReports.subscriptionId, creditscoreSubscriptions.id))
      .where(
        and(
          isNull(creditscoreSubscriptions.firstReportEmailedAt),
          inArray(creditscoreSubscriptions.status, PAID_STATUSES),
          eq(creditscoreReports.status, "complete"),
        ),
      )
      // The oldest complete report of each purchase is its first report.
      .orderBy(creditscoreSubscriptions.id, asc(creditscoreReports.createdAt));

    for (const { sub, report, reportedAt } of owed) {
      const age = Date.now() - reportedAt.getTime();
      if (!sub.email || age < FIRST_REPORT_RETRY_AFTER_MS || age > FIRST_REPORT_RETRY_WINDOW_MS) continue;
      await deliverOwedReport(sub, report as unknown as AuditResult);
    }
  }

  // A one-time purchase has no scan cycle: if its first audit never finished
  // (a restart), no report exists to retry, so the owner is told. No re-audit.
  async function alertStuckOneTimeReports(): Promise<void> {
    const stuck = await db
      .select()
      .from(creditscoreSubscriptions)
      .where(
        and(
          eq(creditscoreSubscriptions.tier, "report"),
          eq(creditscoreSubscriptions.status, "fulfilled"),
          isNull(creditscoreSubscriptions.firstReportEmailedAt),
          // A comped grant was not paid for.
          isNull(creditscoreSubscriptions.compReason),
          lt(creditscoreSubscriptions.updatedAt, new Date(Date.now() - FIRST_REPORT_RETRY_AFTER_MS)),
          gt(creditscoreSubscriptions.updatedAt, new Date(Date.now() - FIRST_REPORT_RETRY_WINDOW_MS)),
          // A degraded report was already alerted at checkout.
          notExists(
            db
              .select({ id: creditscoreReports.id })
              .from(creditscoreReports)
              .where(
                and(
                  eq(creditscoreReports.subscriptionId, creditscoreSubscriptions.id),
                  inArray(creditscoreReports.status, ["complete", "degraded"]),
                ),
              ),
          ),
        ),
      );

    for (const sub of stuck) {
      // A refunded purchase is owed nothing. If Stripe cannot say, the owner is still told.
      const refunded = await isRefunded(sub.stripePaymentIntentId).catch((err) => {
        logger.warn({ err, subId: sub.id }, "creditscore: refund check for a stuck report failed");
        return false;
      });
      if (refunded) continue;
      await alertStillOwed(
        {
          tier: sub.tier,
          domain: sub.domain,
          email: sub.email,
          sessionId: sub.stripeCheckoutSessionId ?? sub.id,
          subscriptionId: sub.id,
        },
        "no report was made for this one-time purchase (the first audit did not finish); it is not retried",
      );
    }
  }

  async function handleWebhook(rawBody: Buffer, signature: string | undefined) {
    const secret = process.env.STRIPE_WEBHOOK_SECRET_CREDITSCORE;
    if (!secret) {
      throw new Error("STRIPE_WEBHOOK_SECRET_CREDITSCORE not configured");
    }
    if (!verifyStripeSignature(rawBody, signature, secret)) {
      throw new Error("Invalid Stripe signature");
    }

    const event = JSON.parse(rawBody.toString("utf8")) as {
      type: string;
      data: { object: Record<string, unknown> };
    };

    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const session = event.data.object as {
        id: string;
        customer?: string;
        customer_email?: string | null;
        customer_details?: { email?: string | null } | null;
        subscription?: string;
        payment_intent?: string;
        payment_status?: string;
        metadata?: Record<string, string>;
      };
      if (session.metadata?.product === "creditscore") {
        await activateFromCheckout(session);
      }
      // Link Stripe customer to portal account — cross-cutting; runs for every
      // checkout regardless of product. Wrapped in try/catch so a linker
      // failure never rolls back product fulfillment.
      const sessionEmail =
        session.customer_details?.email || session.customer_email || null;
      if (sessionEmail && session.customer) {
        try {
          await linkStripeCustomerToAccount(db, {
            email: sessionEmail,
            stripeCustomerId: session.customer,
          });
        } catch (err) {
          logger.error(
            { err, sessionId: session.id },
            "creditscore: customer-account-linker failed (non-fatal)",
          );
        }
      }
    }

    if (event.type === "invoice.paid") {
      const invoice = event.data.object as StripeInvoiceSubscriptionLike & {
        lines?: { data?: StripeInvoiceLineLike[] | null } | null;
      };
      const subscriptionId = invoiceSubscriptionId(invoice);
      if (subscriptionId) {
        // The paid period from the invoice's subscription line, not
        // invoice.period_* (the month before, on a renewal).
        const paid = invoiceSubscriptionPeriod(invoice, subscriptionId);
        await db
          .update(creditscoreSubscriptions)
          .set({
            status: "active",
            currentPeriodStart: paid?.start ?? undefined,
            currentPeriodEnd: paid?.end ?? undefined,
            updatedAt: new Date(),
          })
          .where(eq(creditscoreSubscriptions.stripeSubscriptionId, subscriptionId));
      }
    }

    if (event.type === "customer.subscription.updated") {
      const sub = event.data.object as StripeSubscriptionPeriodLike & {
        id: string;
        status: string;
      };
      const mappedStatus =
        sub.status === "active" ? "active" : sub.status === "past_due" ? "past_due" : "canceled";
      const period = subscriptionPeriod(sub);
      await db
        .update(creditscoreSubscriptions)
        .set({
          status: mappedStatus,
          currentPeriodStart: period.start ?? undefined,
          currentPeriodEnd: period.end ?? undefined,
          updatedAt: new Date(),
        })
        .where(eq(creditscoreSubscriptions.stripeSubscriptionId, sub.id));
    }

    if (event.type === "customer.subscription.deleted") {
      const sub = event.data.object as { id: string };
      await db
        .update(creditscoreSubscriptions)
        .set({ status: "canceled", canceledAt: new Date(), updatedAt: new Date() })
        .where(eq(creditscoreSubscriptions.stripeSubscriptionId, sub.id));
    }

    return { received: true, handled: true, type: event.type };
  }

  // Only paid and comped reports come through here (the free audit is stored by
  // storeAuditResult), so this is where competitors get their scores.
  async function generateReport(
    urlOrDomain: string,
    opts: { email?: string; subscriptionId?: string; persistComplete?: boolean } = {},
  ): Promise<{ reportId: string; result: AuditResult | null }> {
    const asUrl = urlOrDomain.startsWith("http")
      ? urlOrDomain
      : `https://${urlOrDomain.replace(/^\/\//, "")}`;
    const domain = domainFromUrl(asUrl);
    if (!domain) throw new Error("Valid url or domain required");

    // Find prior score for delta tracking.
    const prior = await db
      .select({ score: creditscoreReports.score })
      .from(creditscoreReports)
      .where(
        and(eq(creditscoreReports.domain, domain), eq(creditscoreReports.status, "complete")),
      )
      .orderBy(desc(creditscoreReports.createdAt))
      .limit(1);
    const previousScore = prior[0]?.score ?? null;

    const [row] = await db
      .insert(creditscoreReports)
      .values({
        subscriptionId: opts.subscriptionId ?? null,
        domain,
        email: opts.email ?? null,
        status: "pending",
        previousScore: previousScore ?? undefined,
      })
      .returning({ id: creditscoreReports.id });
    const reportId = row!.id;

    let result: AuditResult | null = null;
    try {
      await runAudit(
        asUrl,
        (ev) => {
          if (ev.type === "complete") result = ev.result;
        },
        () => false,
      );
    } catch (err) {
      await db
        .update(creditscoreReports)
        .set({
          status: "failed",
          resultJson: { error: (err as Error).message },
          updatedAt: new Date(),
        })
        .where(eq(creditscoreReports.id, reportId));
      throw err;
    }

    if (!result) {
      await db
        .update(creditscoreReports)
        .set({
          status: "failed",
          resultJson: { error: "Audit returned no result" },
          updatedAt: new Date(),
        })
        .where(eq(creditscoreReports.id, reportId));
      throw new Error("Audit returned no result");
    }

    const typedResult = result as AuditResult;
    const degraded = isDegradedAuditResult(typedResult);

    if (degraded) {
      logger.warn(
        {
          reportId,
          domain,
          pagesScraped: typedResult.pagesScraped,
          score: typedResult.score,
        },
        "creditscore: generated report is degraded — crawler returned partial/no data",
      );
    }

    await db
      .update(creditscoreReports)
      .set({
        status: degraded ? "degraded" : "complete",
        score: degraded ? null : typedResult.score,
        resultJson: typedResult as unknown as Record<string, unknown>,
        rawData: rawDataForDb(typedResult) as unknown as Record<string, unknown> | null,
        updatedAt: new Date(),
      })
      .where(eq(creditscoreReports.id, reportId));

    // Scored only after the report is safely stored: it survives a restart during
    // the minutes this takes. A degraded report is never mailed, so no crawls
    // are spent on its competitors.
    return {
      reportId,
      result: degraded ? typedResult : await withCompetitorScores(typedResult, reportId),
    };
  }

  async function storeAuditResult(args: {
    url: string;
    result: AuditResult;
    email?: string;
  }): Promise<{ reportId: string; status: "complete" | "degraded" }> {
    const domain = domainFromUrl(args.url);
    if (!domain) throw new Error("Valid url required");

    const degraded = isDegradedAuditResult(args.result);
    const status: "complete" | "degraded" = degraded ? "degraded" : "complete";

    if (degraded) {
      logger.warn(
        {
          domain,
          pagesScraped: args.result.pagesScraped,
          score: args.result.score,
        },
        "creditscore: storing audit result as degraded — crawler returned partial/no data",
      );
    }

    const [row] = await db
      .insert(creditscoreReports)
      .values({
        subscriptionId: null,
        domain,
        email: args.email ?? null,
        status,
        // Suppress score on degraded rows so dashboards / upsells can't
        // ORDER BY score and surface garbage data.
        score: degraded ? null : args.result.score,
        resultJson: args.result as unknown as Record<string, unknown>,
        rawData: rawDataForDb(args.result) as unknown as Record<string, unknown> | null,
      })
      .returning({ id: creditscoreReports.id });
    return { reportId: row!.id, status };
  }

  async function scheduleScans(): Promise<void> {
    // Real implementation lives in creditscore-crons.ts to avoid a circular
    // import (crons depends on this service). Call the helper directly.
    const { runScheduledScans } = await import("./creditscore-crons.js");
    await runScheduledScans(db);
  }

  return {
    retryFirstReports,
    alertStuckOneTimeReports,
    deliverOwedReport,
    listPlans,
    getPlanBySlug,
    getReport,
    resolveEntitlement,
    createCheckout,
    compGrant,
    createPromoCode,
    listPromoCodes,
    handleWebhook,
    generateReport,
    storeAuditResult,
    scheduleScans,
  };
}
