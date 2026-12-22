import { timingSafeEqual } from "node:crypto";
import express, { Router } from "express";
import type { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { and, count, desc, eq, gte, ilike, isNotNull, or, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  creditscoreReports,
  creditscoreSubscriptions,
  creditscoreAuditRuns,
} from "@paperclipai/db";
import { creditscoreService } from "../services/creditscore.js";
import { creditscoreContentAgent } from "../services/creditscore-content-agent.js";
import { creditscoreSchemaAgent } from "../services/creditscore-schema-agent.js";
import { creditscoreCompetitorAgent } from "../services/creditscore-competitor-agent.js";
import { creditscoreSageStrategist } from "../services/creditscore-sage-strategist.js";
import { signBody } from "../services/creditscore-email-callback.js";
import { logAdminAccess } from "../middleware/log-admin-access.js";
import { logger } from "../middleware/logger.js";

// ---------------------------------------------------------------------------
// CreditScore routes — mounted at /api/creditscore.
// Webhook router exported separately; mount BEFORE express.json() in app.ts.
// ---------------------------------------------------------------------------

// Unauthenticated writes: each makes a database row, and checkout a Stripe
// session. These arrive through the storefront's rewrite, so many buyers share
// one address: this ceiling only stops a runaway script. A real per-visitor
// limit waits for the forwarded-client-IP design.
const publicWriteLimit = () =>
  rateLimit({
    windowMs: 60_000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests. Please try again in a minute." },
  });

// A real free-audit result is at most three pages of 60,000 characters.
const MAX_AUDIT_RESULT_CHARS = 1_000_000;

// What the public writes will store. Returns the message to refuse with, or null.
function badInput(url: string, email: string | undefined): string | null {
  const protocol = URL.canParse(url) ? new URL(url).protocol : "";
  if (url.length > 2048 || (protocol !== "http:" && protocol !== "https:")) {
    return "url must be a web address (http or https) of at most 2048 characters";
  }
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return "email must be a valid address of at most 254 characters";
  }
  return null;
}

// Server-to-server proof for reads that answer about a person, with the key
// already shared with the storefront. The signed text names its purpose, method,
// path, query and time, so a captured header stops working after 5 minutes and
// cannot be reused for anything else.
const SIGNATURE_MAX_SKEW_SECONDS = 300;

function hasEntitlementSignature(req: Request): boolean {
  const secret = process.env.CREDITSCORE_CALLBACK_KEY?.trim();
  if (!secret) return false;
  const ts = String(req.headers["x-creditscore-timestamp"] ?? "");
  if (!/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > SIGNATURE_MAX_SKEW_SECONDS) return false;
  const given = Buffer.from(String(req.headers["x-creditscore-signature"] ?? ""));
  const expected = Buffer.from(signBody(`entitlement:v1:${ts}:GET:${req.originalUrl}`, secret));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// A report link is shareable, so the public view is an allow-list: never the
// buyer's email, the subscription, Stripe ids or the scraped pages. Inside
// resultJson the same, and no stored error text.
const PUBLIC_REPORT_FIELDS = [
  "id", "domain", "score", "previousScore", "status", "shareableSlug", "resultJson", "createdAt",
] as const;
const PUBLIC_RESULT_FIELDS = [
  "url", "score", "breakdown", "competitors", "recommendations", "pagesScraped", "scannedAt",
] as const;

function pick(source: unknown, keys: readonly string[]): Record<string, unknown> {
  const from = (source ?? {}) as Record<string, unknown>;
  return Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
}

export function creditscoreRoutes(db: Db): Router {
  const router = Router();
  const svc = creditscoreService(db);
  const contentAgent = creditscoreContentAgent(db);
  const schemaAgent = creditscoreSchemaAgent(db);
  const competitorAgent = creditscoreCompetitorAgent(db);
  const sageStrategist = creditscoreSageStrategist(db);
  // Audit middleware applied per-route on board-only endpoints. This router
  // mixes public storefront proxies (/plans, /checkout,
  // /report/:id, /audit/store) with ~17 board-only admin endpoints; a
  // router-level mount would over-log the high-volume public surfaces.
  // Same pattern as intel-billing.ts.
  const audit = logAdminAccess(db);

  // GET /api/creditscore/plans — public; consumed by coherencedaddy-landing
  router.get("/plans", async (_req, res) => {
    try {
      const plans = await svc.listPlans();
      res.json({
        plans: plans.map((p) => ({
          slug: p.slug,
          name: p.name,
          tier: p.tier,
          billingInterval: p.billingInterval,
          priceCents: p.priceCents,
          stripePriceId: p.stripePriceId,
          entitlements: p.entitlements,
        })),
      });
    } catch (err) {
      logger.error({ err }, "creditscore: listPlans failed");
      res.status(500).json({ error: "Failed to list plans" });
    }
  });

  // POST /api/creditscore/checkout — public (storefront proxies here)
  router.post("/checkout", publicWriteLimit(), async (req: Request, res: Response) => {
    const tier = typeof req.body?.tier === "string" ? req.body.tier : "";
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const email =
      typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() || undefined : undefined;
    const auditResultId =
      typeof req.body?.audit_result_id === "string"
        ? req.body.audit_result_id
        : typeof req.body?.auditResultId === "string"
          ? req.body.auditResultId
          : undefined;
    const companyId = req.actor?.companyId;

    if (!tier || !url) {
      res.status(400).json({ error: "tier and url required" });
      return;
    }
    const refusal = badInput(url, email);
    if (refusal) {
      res.status(400).json({ error: refusal });
      return;
    }
    try {
      const out = await svc.createCheckout({ tier, url, email, auditResultId, companyId });
      res.json(out);
    } catch (err) {
      if ((err as Error).message.includes("not implemented")) {
        res.status(501).json({ error: "Checkout is not available" });
        return;
      }
      logger.error({ err, tier }, "creditscore: checkout failed");
      res.status(500).json({ error: "Could not start checkout. Please try again." });
    }
  });

  // POST /api/creditscore/comp-grant — board admin: comp a subscription (free promo)
  // Body: { tier, url, email, compReason, durationDays? }
  router.post("/comp-grant", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const tier = typeof req.body?.tier === "string" ? req.body.tier : "";
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const email =
      typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const compReason =
      typeof req.body?.compReason === "string" ? req.body.compReason : "";
    const parsedDuration = Number.parseInt(String(req.body?.durationDays ?? ""), 10);
    const durationDays =
      Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : undefined;

    if (!tier || !url || !email || !compReason) {
      res.status(400).json({ error: "tier, url, email, compReason required" });
      return;
    }
    try {
      const out = await svc.compGrant({
        tier,
        url,
        email,
        compReason,
        durationDays,
        grantedByUserId: req.actor.userId ?? undefined,
      });
      res.json(out);
    } catch (err) {
      logger.error({ err, tier, email }, "creditscore: comp-grant failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // GET /api/creditscore/promo-codes — board admin: list Stripe promo codes
  router.get("/promo-codes", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      const codes = await svc.listPromoCodes();
      res.json({ codes });
    } catch (err) {
      logger.error({ err }, "creditscore: listPromoCodes failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // POST /api/creditscore/promo-codes — board admin: create Stripe coupon + promo code
  // Body: { code, percentOff?, amountOffCents?, currency?, maxRedemptions?, expiresAt?,
  //         duration?, durationInMonths?, name? }
  router.post("/promo-codes", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const percentOffRaw = req.body?.percentOff;
    const amountOffRaw = req.body?.amountOffCents;
    const maxRedemptionsRaw = req.body?.maxRedemptions;
    const durationInMonthsRaw = req.body?.durationInMonths;
    const expiresAtRaw =
      typeof req.body?.expiresAt === "string" ? req.body.expiresAt : "";
    const duration =
      req.body?.duration === "repeating" || req.body?.duration === "forever"
        ? (req.body.duration as "repeating" | "forever")
        : "once";
    const currency =
      typeof req.body?.currency === "string" ? req.body.currency : "usd";
    const name = typeof req.body?.name === "string" ? req.body.name : undefined;

    const percentOff = Number(percentOffRaw);
    const amountOffCents = Number(amountOffRaw);
    const maxRedemptions = Number(maxRedemptionsRaw);
    const durationInMonths = Number(durationInMonthsRaw);

    let expiresAt: Date | null = null;
    if (expiresAtRaw) {
      const d = new Date(expiresAtRaw);
      if (Number.isNaN(d.getTime())) {
        res.status(400).json({ error: "expiresAt must be a valid date" });
        return;
      }
      expiresAt = d;
    }

    if (!code) {
      res.status(400).json({ error: "code required" });
      return;
    }

    try {
      const out = await svc.createPromoCode({
        code,
        percentOff: Number.isFinite(percentOff) && percentOff > 0 ? percentOff : undefined,
        amountOffCents:
          Number.isFinite(amountOffCents) && amountOffCents > 0
            ? amountOffCents
            : undefined,
        currency,
        maxRedemptions:
          Number.isFinite(maxRedemptions) && maxRedemptions > 0
            ? maxRedemptions
            : undefined,
        expiresAt,
        duration,
        durationInMonths:
          Number.isFinite(durationInMonths) && durationInMonths > 0
            ? durationInMonths
            : undefined,
        name,
      });
      res.json(out);
    } catch (err) {
      logger.error({ err, code }, "creditscore: createPromoCode failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // GET /api/creditscore/entitlement?domain=X&email=Y — signed callers only.
  // It says whether an address or domain pays for a plan, so it is not public.
  router.get("/entitlement", async (req: Request, res: Response) => {
    if (!hasEntitlementSignature(req)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const domain = typeof req.query.domain === "string" ? req.query.domain : undefined;
    const email = typeof req.query.email === "string" ? req.query.email.toLowerCase() : undefined;
    if (!domain && !email) {
      res.status(400).json({ error: "domain or email required" });
      return;
    }
    try {
      const sub = await svc.resolveEntitlement({ domain, email });
      if (!sub) {
        res.json({ active: false, tier: null });
        return;
      }
      res.json({
        active: true,
        tier: sub.tier,
        status: sub.status,
        currentPeriodEnd: sub.currentPeriodEnd,
      });
    } catch (err) {
      logger.error({ err }, "creditscore: resolveEntitlement failed");
      res.status(500).json({ error: "Failed to resolve entitlement" });
    }
  });

  // GET /api/creditscore/report/:id — public (shareable reports)
  router.get("/report/:id", async (req: Request, res: Response) => {
    const id = req.params.id as string;
    try {
      const report = await svc.getReport(id);
      if (!report) {
        res.status(404).json({ error: "Report not found" });
        return;
      }
      res.json({
        report: {
          ...pick(report, PUBLIC_REPORT_FIELDS),
          resultJson: pick(report.resultJson, PUBLIC_RESULT_FIELDS),
        },
      });
    } catch (err) {
      logger.error({ err, id }, "creditscore: getReport failed");
      res.status(500).json({ error: "Failed to fetch report" });
    }
  });

  // GET /api/creditscore/reports — board admin lead view of stored reports
  // Filters: q (domain/email ilike), status, hasEmail, hasSubscription, tier,
  //          since (ISO date), limit (max 200), offset.
  router.get("/reports", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }

    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const tier = typeof req.query.tier === "string" ? req.query.tier : "";
    const sinceRaw = typeof req.query.since === "string" ? req.query.since : "";
    const hasEmail = req.query.hasEmail === "true" || req.query.hasEmail === "1";
    const hasSubscription =
      req.query.hasSubscription === "true" || req.query.hasSubscription === "1";

    const parsedLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
    const parsedOffset = Number.parseInt(String(req.query.offset ?? ""), 10);
    const limit =
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 200)
        : 50;
    const offset =
      Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

    const conditions: SQL[] = [];
    if (q) {
      const like = `%${q}%`;
      const search = or(
        ilike(creditscoreReports.domain, like),
        ilike(creditscoreReports.email, like),
      );
      if (search) conditions.push(search);
    }
    if (
      status === "pending"
      || status === "complete"
      || status === "failed"
      || status === "degraded"
    ) {
      conditions.push(eq(creditscoreReports.status, status));
    }
    if (hasEmail) {
      conditions.push(isNotNull(creditscoreReports.email));
    }
    if (hasSubscription) {
      conditions.push(isNotNull(creditscoreReports.subscriptionId));
    }
    if (tier) {
      conditions.push(eq(creditscoreSubscriptions.tier, tier));
    }
    if (sinceRaw) {
      const sinceDate = new Date(sinceRaw);
      if (!Number.isNaN(sinceDate.getTime())) {
        conditions.push(gte(creditscoreReports.createdAt, sinceDate));
      }
    }
    const where = conditions.length ? and(...conditions) : undefined;

    try {
      const rowsQuery = db
        .select({
          id: creditscoreReports.id,
          domain: creditscoreReports.domain,
          email: creditscoreReports.email,
          score: creditscoreReports.score,
          previousScore: creditscoreReports.previousScore,
          status: creditscoreReports.status,
          shareableSlug: creditscoreReports.shareableSlug,
          createdAt: creditscoreReports.createdAt,
          subscriptionId: creditscoreReports.subscriptionId,
          subscriptionTier: creditscoreSubscriptions.tier,
          subscriptionStatus: creditscoreSubscriptions.status,
        })
        .from(creditscoreReports)
        .leftJoin(
          creditscoreSubscriptions,
          eq(creditscoreSubscriptions.id, creditscoreReports.subscriptionId),
        )
        .orderBy(desc(creditscoreReports.createdAt))
        .limit(limit)
        .offset(offset);

      const totalQuery = db
        .select({ total: count() })
        .from(creditscoreReports)
        .leftJoin(
          creditscoreSubscriptions,
          eq(creditscoreSubscriptions.id, creditscoreReports.subscriptionId),
        );

      const [rows, totalRows] = await Promise.all([
        where ? rowsQuery.where(where) : rowsQuery,
        where ? totalQuery.where(where) : totalQuery,
      ]);

      res.json({
        reports: rows.map((r) => ({
          id: r.id,
          domain: r.domain,
          email: r.email,
          score: r.score,
          previousScore: r.previousScore,
          status: r.status,
          shareableSlug: r.shareableSlug,
          createdAt:
            r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt,
          subscriptionId: r.subscriptionId,
          subscriptionTier: r.subscriptionTier,
          subscriptionStatus: r.subscriptionStatus,
        })),
        total: Number(totalRows[0]?.total ?? 0),
        limit,
        offset,
      });
    } catch (err) {
      logger.error({ err }, "creditscore: listReports failed");
      res.status(500).json({ error: "Failed to list reports" });
    }
  });

  // GET /api/creditscore/content-drafts — board admin review queue
  router.get("/content-drafts", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      const drafts = await contentAgent.listPendingDrafts();
      res.json({ drafts });
    } catch (err) {
      logger.error({ err }, "creditscore: listPendingDrafts failed");
      res.status(500).json({ error: "Failed to list drafts" });
    }
  });

  // GET /api/creditscore/content-drafts/:id — single draft detail
  router.get("/content-drafts/:id", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const id = req.params.id as string;
    try {
      const draft = await contentAgent.getDraft(id);
      if (!draft) {
        res.status(404).json({ error: "Draft not found" });
        return;
      }
      res.json({ draft });
    } catch (err) {
      logger.error({ err, id }, "creditscore: getDraft failed");
      res.status(500).json({ error: "Failed to fetch draft" });
    }
  });

  // POST /api/creditscore/content-drafts/:id/approve
  router.post("/content-drafts/:id/approve", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const id = req.params.id as string;
    const reviewNotes =
      typeof req.body?.reviewNotes === "string" ? req.body.reviewNotes : undefined;
    try {
      await contentAgent.approveDraft(id, {
        userId: req.actor.userId ?? undefined,
        reviewNotes,
      });
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err, id }, "creditscore: approveDraft failed");
      res.status(500).json({ error: "Failed to approve draft" });
    }
  });

  // POST /api/creditscore/content-drafts/:id/reject
  router.post("/content-drafts/:id/reject", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const id = req.params.id as string;
    const reviewNotes =
      typeof req.body?.reviewNotes === "string" ? req.body.reviewNotes : undefined;
    try {
      await contentAgent.rejectDraft(id, {
        userId: req.actor.userId ?? undefined,
        reviewNotes,
      });
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err, id }, "creditscore: rejectDraft failed");
      res.status(500).json({ error: "Failed to reject draft" });
    }
  });

  // POST /api/creditscore/content-drafts/:id/published — mark as live on customer site
  router.post("/content-drafts/:id/published", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const id = req.params.id as string;
    const publishedUrl =
      typeof req.body?.publishedUrl === "string" ? req.body.publishedUrl : "";
    if (!publishedUrl) {
      res.status(400).json({ error: "publishedUrl required" });
      return;
    }
    try {
      await contentAgent.markPublished(id, publishedUrl);
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err, id }, "creditscore: markPublished failed");
      res.status(500).json({ error: "Failed to mark published" });
    }
  });

  // -- Schema Impls (admin review) --------------------------------------------

  router.get("/schema-impls", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      res.json({ impls: await schemaAgent.listPending() });
    } catch (err) {
      logger.error({ err }, "creditscore: listPending schema impls failed");
      res.status(500).json({ error: "Failed to list schema impls" });
    }
  });

  router.get("/schema-impls/:id", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      const impl = await schemaAgent.getImpl(req.params.id as string);
      if (!impl) {
        res.status(404).json({ error: "Impl not found" });
        return;
      }
      res.json({ impl });
    } catch (err) {
      logger.error({ err }, "creditscore: getImpl failed");
      res.status(500).json({ error: "Failed to fetch impl" });
    }
  });

  router.post("/schema-impls/:id/approve", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      await schemaAgent.approve(req.params.id as string, {
        userId: req.actor.userId ?? undefined,
        reviewNotes:
          typeof req.body?.reviewNotes === "string" ? req.body.reviewNotes : undefined,
      });
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err }, "creditscore: approve schema impl failed");
      res.status(500).json({ error: "Failed to approve impl" });
    }
  });

  router.post("/schema-impls/:id/reject", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      await schemaAgent.reject(req.params.id as string, {
        userId: req.actor.userId ?? undefined,
        reviewNotes:
          typeof req.body?.reviewNotes === "string" ? req.body.reviewNotes : undefined,
      });
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err }, "creditscore: reject schema impl failed");
      res.status(500).json({ error: "Failed to reject impl" });
    }
  });

  router.post("/schema-impls/:id/delivered", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      await schemaAgent.markDelivered(req.params.id as string);
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err }, "creditscore: mark schema impl delivered failed");
      res.status(500).json({ error: "Failed to mark delivered" });
    }
  });

  // -- Competitor scans (read-only; generated by cron) -------------------------

  // GET /api/creditscore/competitor-scans — recent scans across all subs.
  router.get("/competitor-scans", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      const scans = await competitorAgent.listRecent(50);
      res.json({ scans });
    } catch (err) {
      logger.error({ err }, "creditscore: listRecent competitor scans failed");
      res.status(500).json({ error: "Failed to list scans" });
    }
  });

  router.get(
    "/subscriptions/:id/competitor-scans",
    audit,
    async (req: Request, res: Response) => {
      if (req.actor?.type !== "board") {
        res.status(401).json({ error: "Board authentication required" });
        return;
      }
      const cycleTag =
        typeof req.query.cycleTag === "string" ? req.query.cycleTag : undefined;
      try {
        const scans = await competitorAgent.listForSubscription(
          req.params.id as string,
          cycleTag,
        );
        res.json({ scans });
      } catch (err) {
        logger.error({ err }, "creditscore: list competitor scans failed");
        res.status(500).json({ error: "Failed to list scans" });
      }
    },
  );

  // -- Sage weekly strategy docs (Pro) -----------------------------------------

  // GET /api/creditscore/strategy-docs — recent docs across all subs.
  router.get("/strategy-docs", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      const docs = await sageStrategist.listRecent(50);
      res.json({ docs });
    } catch (err) {
      logger.error({ err }, "creditscore: listRecent strategy docs failed");
      res.status(500).json({ error: "Failed to list docs" });
    }
  });

  router.get("/subscriptions/:id/strategy-docs", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    try {
      const docs = await sageStrategist.listForSubscription(req.params.id as string);
      res.json({ docs });
    } catch (err) {
      logger.error({ err }, "creditscore: list strategy docs failed");
      res.status(500).json({ error: "Failed to list docs" });
    }
  });

  // GET /api/creditscore/audit-runs — board admin: per-audit diagnostic log.
  // Query params:
  //   status=error|complete|running  (filter)
  //   url=<substring>                (case-insensitive partial match)
  //   limit=N (default 50, max 200)
  //
  // Backed by creditscore_audit_runs (migration 0119). Use this to answer
  // "why did audit X fail" without grepping rolling container logs — every
  // audit attempt has a row, including the URL, error step, scrape failure
  // details, and timings.
  router.get("/audit-runs", audit, async (req: Request, res: Response) => {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Board authentication required" });
      return;
    }
    const statusFilter = typeof req.query.status === "string" ? req.query.status : "";
    const urlFilter = typeof req.query.url === "string" ? req.query.url : "";
    const limitRaw = Number.parseInt(String(req.query.limit ?? "50"), 10);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 50, 1), 200);
    try {
      const filters: SQL[] = [];
      if (statusFilter) filters.push(eq(creditscoreAuditRuns.status, statusFilter));
      if (urlFilter) filters.push(ilike(creditscoreAuditRuns.url, `%${urlFilter}%`));
      const where = filters.length === 0 ? undefined : filters.length === 1 ? filters[0] : and(...filters);
      const rows = await db
        .select()
        .from(creditscoreAuditRuns)
        .where(where)
        .orderBy(desc(creditscoreAuditRuns.startedAt))
        .limit(limit);
      res.json({ rows });
    } catch (err) {
      logger.error({ err }, "creditscore: audit-runs list failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // POST /api/creditscore/audit/store — public (storefront proxies free-audit
  // results here from the in-browser SSE stream so we can upsell against them)
  router.post("/audit/store", publicWriteLimit(), async (req: Request, res: Response) => {
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const email =
      typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() || undefined : undefined;
    const result = req.body?.result;
    if (!url || !result || typeof result !== "object") {
      res.status(400).json({ error: "url and result required" });
      return;
    }
    const refusal = badInput(url, email);
    if (refusal) {
      res.status(400).json({ error: refusal });
      return;
    }
    if (JSON.stringify(result).length > MAX_AUDIT_RESULT_CHARS) {
      res.status(413).json({ error: "result is too large" });
      return;
    }
    try {
      const out = await svc.storeAuditResult({ url, email, result });
      res.json(out);
    } catch (err) {
      logger.error({ err }, "creditscore: audit/store failed");
      res.status(500).json({ error: "Could not store the audit result" });
    }
  });

  return router;
}

export function creditscoreWebhookRouter(db: Db): Router {
  const router = Router();
  const svc = creditscoreService(db);

  router.post(
    "/webhook",
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response) => {
      const sig = req.headers["stripe-signature"] as string | undefined;
      try {
        const out = await svc.handleWebhook(req.body as Buffer, sig);
        res.json(out);
      } catch (err) {
        logger.error({ err }, "creditscore: webhook failed");
        const msg = (err as Error).message;
        if (msg.includes("Invalid Stripe signature")) {
          res.status(400).json({ error: "Invalid Stripe signature" });
        } else {
          res.status(500).json({ error: "Webhook handler failed" });
        }
      }
    },
  );

  return router;
}
