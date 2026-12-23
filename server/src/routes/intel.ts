import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { intelService } from "../services/index.js";
import { intelDiscoveryService } from "../services/intel-discovery.js";
import { nitterHealthService } from "../services/nitter-health.js";
import { logger } from "../middleware/logger.js";
import { createIntelRateLimit } from "../middleware/intel-rate-limit.js";

// ---------------------------------------------------------------------------
// Auth helper — ingest/seed endpoints require INTEL_INGEST_KEY
// ---------------------------------------------------------------------------

const INTEL_INGEST_KEY = process.env.INTEL_INGEST_KEY || "";

function requireIngestKey(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
) {
  if (!INTEL_INGEST_KEY) {
    res.status(503).json({ error: "Intel ingest key not configured" });
    return;
  }
  const provided =
    req.headers["x-intel-key"] as string | undefined ??
    req.headers["authorization"]?.replace("Bearer ", "");
  if (provided !== INTEL_INGEST_KEY) {
    res.status(401).json({ error: "Invalid or missing intel ingest key" });
    return;
  }
  next();
}

// Nitter instance management is reachable two ways: the admin dashboard (board
// cookie session, set by actorMiddleware) and automated ingest callers (the
// INTEL_INGEST_KEY header). The UI sends cookies only, so requiring the ingest
// key alone 401'd the SystemHealth Nitter panel. Accept an authenticated board
// admin OR a valid ingest key.
function requireIngestKeyOrBoard(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
) {
  if (req.actor?.type === "board") {
    next();
    return;
  }
  requireIngestKey(req, res, next);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function intelRoutes(db: Db) {
  const router = Router();
  const svc = intelService(db);
  const discovery = intelDiscoveryService(db);

  router.use(createIntelRateLimit(db));

  // ---- Public read endpoints (no auth) ----

  router.get("/search", async (req, res) => {
    // Accept either `q` (primary) or `query` (alias). Both have shipped in
    // client examples and the storefront, so honour whichever is present.
    const q = (req.query.q ?? req.query.query) as string | undefined;
    if (!q || q.trim().length === 0) {
      res.json({ results: [] });
      return;
    }

    const limit = Math.min(Math.max(1, parseInt(req.query.limit as string ?? "10", 10) || 10), 50);
    const company = req.query.company as string | undefined;

    try {
      const result = await svc.search(q, limit, company);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel search error");
      res.status(500).json({ results: [], error: "Search unavailable" });
    }
  });

  router.get("/company/:slug", async (req, res) => {
    try {
      const result = await svc.getCompany(req.params.slug);
      if (!result) {
        res.status(404).json({ error: "Company not found" });
        return;
      }
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel company error");
      res.status(500).json({ error: "Failed to fetch company data" });
    }
  });

  router.get("/companies", async (req, res) => {
    try {
      const directory = req.query.directory as string | undefined;
      const limit = parseInt(req.query.limit as string ?? "100", 10) || 100;
      const offset = parseInt(req.query.offset as string ?? "0", 10) || 0;
      const result = await svc.listCompanies(directory, limit, offset);
      res.json({ companies: result.items, total: result.total, limit: result.limit, offset: result.offset, directory: directory ?? "all" });
    } catch (err) {
      logger.error({ err }, "Intel list companies error");
      res.status(500).json({ error: "Failed to list companies" });
    }
  });

  router.get("/stats", async (_req, res) => {
    try {
      const result = await svc.stats();
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel stats error");
      res.status(500).json({ error: "Stats unavailable" });
    }
  });

  router.get("/chain/:network", async (req, res) => {
    try {
      const network = req.params.network as string;
      const rows = (await db.execute(sql`
        SELECT headline, body, captured_at
        FROM intel_reports
        WHERE company_slug = ${network}
          AND report_type = 'chain-metrics'
        ORDER BY captured_at DESC
        LIMIT 1
      `)) as unknown as Array<{ headline: string; body: string; captured_at: string }>;

      if (rows.length === 0) {
        res.json({ network, metrics: null });
        return;
      }

      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(rows[0]!.body);
      } catch {
        parsed = { raw: rows[0]!.body };
      }

      res.json({
        network,
        metrics: {
          ...parsed,
          headline: rows[0]!.headline,
          captured_at: rows[0]!.captured_at,
        },
      });
    } catch (err) {
      logger.error({ err }, "Chain metrics fetch error");
      res.status(500).json({ error: "Failed to fetch chain metrics" });
    }
  });

  // ---- Protected write endpoints (require INTEL_INGEST_KEY) ----

  router.post("/seed", requireIngestKeyOrBoard, async (_req, res) => {
    try {
      const result = await svc.seedCompanies();
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel seed error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post("/backfill", requireIngestKeyOrBoard, async (_req, res) => {
    try {
      const result = await svc.backfillNewCompanies();
      res.json({ success: true, ...result });
    } catch (err) {
      logger.error({ err }, "Intel backfill error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post("/ingest/prices", requireIngestKeyOrBoard, async (req, res) => {
    const limit = parseInt(req.query.limit as string ?? "90", 10);
    const offset = parseInt(req.query.offset as string ?? "0", 10);
    try {
      const result = await svc.ingestPrices(limit, offset);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel price ingest error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post("/ingest/news", requireIngestKeyOrBoard, async (req, res) => {
    const limit = parseInt(req.query.limit as string ?? "30", 10);
    const offset = parseInt(req.query.offset as string ?? "0", 10);
    try {
      const result = await svc.ingestNews(limit, offset);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel news ingest error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post("/ingest/twitter", requireIngestKeyOrBoard, async (req, res) => {
    const limit = parseInt(req.query.limit as string ?? "20", 10);
    const offset = parseInt(req.query.offset as string ?? "0", 10);
    try {
      const result = await svc.ingestTwitter(limit, offset);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel twitter ingest error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post("/ingest/github", requireIngestKeyOrBoard, async (req, res) => {
    const limit = parseInt(req.query.limit as string ?? "15", 10);
    const offset = parseInt(req.query.offset as string ?? "0", 10);
    try {
      const result = await svc.ingestGithub(limit, offset);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel github ingest error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  router.post("/ingest/reddit", requireIngestKeyOrBoard, async (req, res) => {
    const limit = parseInt(req.query.limit as string ?? "20", 10);
    const offset = parseInt(req.query.offset as string ?? "0", 10);
    try {
      const result = await svc.ingestReddit(limit, offset);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel reddit ingest error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ---- Discovery endpoints ----

  // The review queue. Approving puts a project on the public directory, so
  // these four need a signed-in instance admin: a dashboard session alone is
  // not enough, and neither is the machine ingest key that the feed jobs use
  // (it was until 2026-12-23).
  function requireBoard(
    req: import("express").Request,
    res: import("express").Response,
    next: import("express").NextFunction,
  ) {
    if (req.actor?.type !== "board") {
      res.status(401).json({ error: "Sign in to review directory entries." });
      return;
    }
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
      next();
      return;
    }
    res.status(403).json({ error: "Only an instance admin can review directory entries." });
  }
  const reportId = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,12}$/.test(v) ? Number(v) : NaN;
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };

  router.get("/discoveries", requireBoard, async (req, res) => {
    try {
      const one = (v: unknown) => (typeof v === "string" ? v : undefined);
      const result = await discovery.listDiscoveries({
        directory: one(req.query.directory),
        q: one(req.query.q),
        limit: parseInt(one(req.query.limit) ?? "25", 10) || 25,
        offset: parseInt(one(req.query.offset) ?? "0", 10) || 0,
      });
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel discoveries list error");
      res.status(500).json({ error: "Failed to list discoveries" });
    }
  });

  router.post("/discoveries/reject-bulk", requireBoard, async (req, res) => {
    const raw = (req.body as { ids?: unknown } | undefined)?.ids;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
      res.status(400).json({ error: "ids must be a list of 1 to 100 entries." });
      return;
    }
    const ids = raw.map(reportId);
    if (ids.some((n) => n === null)) {
      res.status(400).json({ error: "ids must be whole numbers." });
      return;
    }
    try {
      res.json(await discovery.rejectDiscoveries(ids as number[]));
    } catch (err) {
      logger.error({ err }, "Intel discovery bulk reject error");
      res.status(500).json({ success: false, error: "Could not reject the entries." });
    }
  });

  router.post("/discoveries/:id/approve", requireBoard, async (req, res) => {
    const id = reportId(req.params.id as string);
    if (id === null) {
      res.status(400).json({ error: "Not a valid entry." });
      return;
    }
    try {
      res.json(await discovery.approveDiscovery(id));
    } catch (err) {
      logger.error({ err }, "Intel discovery approve error");
      res.status(500).json({ success: false, error: "Could not approve the entry." });
    }
  });

  router.post("/discoveries/:id/reject", requireBoard, async (req, res) => {
    const id = reportId(req.params.id as string);
    if (id === null) {
      res.status(400).json({ error: "Not a valid entry." });
      return;
    }
    try {
      res.json(await discovery.rejectDiscovery(id));
    } catch (err) {
      logger.error({ err }, "Intel discovery reject error");
      res.status(500).json({ success: false, error: "Could not reject the entry." });
    }
  });

  router.post("/discover", requireIngestKeyOrBoard, async (_req, res) => {
    try {
      const result = await discovery.discoverNewProjects();
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel discovery run error");
      res.status(500).json({ success: false, error: String(err) });
    }
  });

  // ── Feed endpoint (recent reports for Discord/external polling) ──────────

  router.get("/feed", async (req, res) => {
    try {
      const since = req.query.since as string | undefined;
      if (!since) {
        res.status(400).json({ error: "since parameter required (ISO timestamp)" });
        return;
      }
      const typeFilter = req.query.type as string | undefined;
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit as string ?? "20", 10) || 20));

      const types = typeFilter ? typeFilter.split(",").map((t: string) => t.trim()) : null;

      const { sql: sqlTag } = await import("drizzle-orm");

      // Build type filter using sql.join for proper parameterization
      const typeCondition = types && types.length > 0
        ? sqlTag`AND r.report_type IN (${sqlTag.join(types.map((t) => sqlTag`${t}`), sqlTag`, `)})`
        : sqlTag``;

      const result = await db.execute(sqlTag`
        SELECT
          r.id,
          r.company_slug,
          c.name AS company_name,
          r.report_type,
          r.headline,
          LEFT(r.body, 300) AS body,
          r.source_url,
          r.captured_at
        FROM intel_reports r
        LEFT JOIN intel_companies c ON c.slug = r.company_slug
        WHERE r.captured_at > ${since}::timestamptz
          -- Pending discoveries are unreviewed, and a removed entry's reports
          -- leave the public feed with it.
          AND r.report_type <> 'discovery'
          AND NOT EXISTS (SELECT 1 FROM intel_companies_removed x WHERE x.slug = r.company_slug)
        ${typeCondition}
        ORDER BY r.captured_at DESC
        LIMIT ${limit}
      `);

      res.json({ reports: result as unknown as Record<string, unknown>[] });
    } catch (err) {
      logger.error({ err }, "Intel feed error");
      res.status(500).json({ error: "Feed unavailable" });
    }
  });

  // ---- Company sub-resource endpoints (public, no auth) ----

  router.get("/company/:slug/price-history", async (req, res) => {
    try {
      const slug = req.params.slug as string;
      const range = (req.query.range as string | undefined) ?? "30d";
      const allowed = ["7d", "30d", "90d", "1y"];
      if (!allowed.includes(range)) {
        res.status(400).json({ error: `Invalid range. Allowed: ${allowed.join(", ")}` });
        return;
      }
      const result = await svc.getPriceHistory(slug, range);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel price-history error");
      res.status(500).json({ error: "Failed to fetch price history" });
    }
  });

  router.get("/company/:slug/news", async (req, res) => {
    try {
      const slug = req.params.slug as string;
      const limit = Math.min(Math.max(1, parseInt(req.query.limit as string ?? "10", 10) || 10), 50);
      const result = await svc.getCompanyNews(slug, limit);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel company news error");
      res.status(500).json({ error: "Failed to fetch company news" });
    }
  });

  router.get("/company/:slug/social", async (req, res) => {
    try {
      const slug = req.params.slug as string;
      const limit = Math.min(Math.max(1, parseInt(req.query.limit as string ?? "10", 10) || 10), 50);
      const result = await svc.getCompanySocial(slug, limit);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel company social error");
      res.status(500).json({ error: "Failed to fetch company social data" });
    }
  });

  router.get("/company/:slug/related", async (req, res) => {
    try {
      const slug = req.params.slug as string;
      const limit = Math.min(Math.max(1, parseInt(req.query.limit as string ?? "10", 10) || 10), 20);
      const result = await svc.getRelatedCompanies(slug, limit);
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Intel related companies error");
      res.status(500).json({ error: "Failed to fetch related companies" });
    }
  });

  // ── Nitter instance management ──────────────────────────────────────────────
  const nitterSvc = nitterHealthService(db);

  router.get("/nitter/instances", requireIngestKeyOrBoard, async (_req, res) => {
    try {
      res.json({ instances: await nitterSvc.getInstances() });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.post("/nitter/instances", requireIngestKeyOrBoard, async (req, res) => {
    try {
      const { url } = req.body as { url?: string };
      if (!url || !url.startsWith("http")) { res.status(400).json({ error: "Valid URL required" }); return; }
      const instance = await nitterSvc.addInstance(url.trim().replace(/\/$/, ""));
      res.json({ ok: true, instance });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  router.delete("/nitter/instances", requireIngestKeyOrBoard, async (req, res) => {
    try {
      const { url } = req.body as { url?: string };
      if (!url) { res.status(400).json({ error: "URL required" }); return; }
      await nitterSvc.removeInstance(url);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.post("/nitter/check", requireIngestKeyOrBoard, async (_req, res) => {
    try {
      const result = await nitterSvc.runHealthCheck();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  return router;
}
