import { Router } from "express";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { getRateLimitStatus } from "../services/x-api/index.js";
import { logger } from "../middleware/logger.js";
import { requireBoardCompanyActor } from "../middleware/require-actor.js";

// ---------------------------------------------------------------------------
// Company ID from env
// ---------------------------------------------------------------------------

const COMPANY_ID = process.env.TEAM_DASHBOARD_COMPANY_ID || "";

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function xAnalyticsRoutes(db: Db) {
  const router = Router();

  // Board-only, except GET /recent-posts: the Discord plugin polls it with no
  // credentials, and it returns only already-published post text and counts.
  const boardGuard = requireBoardCompanyActor(COMPANY_ID);
  router.use((req, res, next) => {
    if (req.method === "GET" && req.path === "/recent-posts") {
      next();
      return;
    }
    boardGuard(req, res, next);
  });

  // ── Rate Limits ──────────────────────────────────────────────────────────
  router.get("/rate-limits", (_req, res) => {
    try {
      const status = getRateLimitStatus();
      res.json(status);
    } catch (err) {
      logger.error({ err }, "Failed to get rate limit status");
      res.status(500).json({ error: "Failed to get rate limit status" });
    }
  });

  // ── Engagement Analytics ─────────────────────────────────────────────────
  router.get("/engagement", async (req, res) => {
    try {
      const days = Math.min(90, Math.max(1, parseInt(req.query.days as string, 10) || 7));

      // Daily counts grouped by action type
      const dailyCounts = await db.execute(sql`
        SELECT
          date_trunc('day', executed_at)::date AS date,
          action,
          COUNT(*)::int AS count
        FROM x_engagement_log
        WHERE company_id = ${COMPANY_ID}
          AND executed_at >= NOW() - (${days} || ' days')::interval
        GROUP BY date_trunc('day', executed_at), action
        ORDER BY date ASC, action ASC
      `);

      // Total counts by action
      const totalCounts = await db.execute(sql`
        SELECT
          action,
          COUNT(*)::int AS count,
          COUNT(*) FILTER (WHERE success = true)::int AS success_count
        FROM x_engagement_log
        WHERE company_id = ${COMPANY_ID}
          AND executed_at >= NOW() - (${days} || ' days')::interval
        GROUP BY action
        ORDER BY count DESC
      `);

      // Top 10 target usernames by engagement count
      const topTargets = await db.execute(sql`
        SELECT
          target_username AS username,
          COUNT(*)::int AS engagement_count,
          array_agg(DISTINCT action) AS actions
        FROM x_engagement_log
        WHERE company_id = ${COMPANY_ID}
          AND executed_at >= NOW() - (${days} || ' days')::interval
          AND target_username IS NOT NULL
        GROUP BY target_username
        ORDER BY engagement_count DESC
        LIMIT 10
      `);

      res.json({
        daily: dailyCounts as unknown as Record<string, unknown>[],
        totals: totalCounts as unknown as Record<string, unknown>[],
        topTargets: topTargets as unknown as Record<string, unknown>[],
        days,
      });
    } catch (err) {
      logger.error({ err }, "Failed to get engagement analytics");
      res.status(500).json({ error: "Failed to get engagement analytics" });
    }
  });

  // ── Posting Analytics ────────────────────────────────────────────────────
  router.get("/posting", async (req, res) => {
    try {
      const days = Math.min(90, Math.max(1, parseInt(req.query.days as string, 10) || 7));

      // Daily post counts
      const dailyPosts = await db.execute(sql`
        SELECT
          date_trunc('day', posted_at)::date AS date,
          COUNT(*)::int AS count
        FROM x_tweet_analytics
        WHERE company_id = ${COMPANY_ID}
          AND posted_at >= NOW() - (${days} || ' days')::interval
        GROUP BY date_trunc('day', posted_at)
        ORDER BY date ASC
      `);

      // Recent 20 posts with metrics
      const recentPosts = await db.execute(sql`
        SELECT
          tweet_id,
          tweet_text,
          posted_at,
          like_count,
          retweet_count,
          reply_count,
          impression_count,
          quote_count,
          fetched_at
        FROM x_tweet_analytics
        WHERE company_id = ${COMPANY_ID}
          AND posted_at >= NOW() - (${days} || ' days')::interval
        ORDER BY posted_at DESC
        LIMIT 20
      `);

      // Success rate (posts with at least 1 impression)
      const statsResult = await db.execute(sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE impression_count > 0)::int AS with_impressions,
          COALESCE(SUM(like_count), 0)::int AS total_likes,
          COALESCE(SUM(retweet_count), 0)::int AS total_retweets,
          COALESCE(SUM(reply_count), 0)::int AS total_replies,
          COALESCE(SUM(impression_count), 0)::int AS total_impressions
        FROM x_tweet_analytics
        WHERE company_id = ${COMPANY_ID}
          AND posted_at >= NOW() - (${days} || ' days')::interval
      `);

      const statsRows = statsResult as unknown as Record<string, number>[];
      const stats = statsRows[0] ?? { total: 0, with_impressions: 0, total_likes: 0, total_retweets: 0, total_replies: 0, total_impressions: 0 };

      res.json({
        daily: dailyPosts as unknown as Record<string, unknown>[],
        recentPosts: recentPosts as unknown as Record<string, unknown>[],
        stats,
        days,
      });
    } catch (err) {
      logger.error({ err }, "Failed to get posting analytics");
      res.status(500).json({ error: "Failed to get posting analytics" });
    }
  });

  // ── Extension Bot Status ─────────────────────────────────────────────────
  // Reads the latest heartbeat from the local Chrome extension (stored by
  // the plugin-twitter ext-heartbeat webhook handler in plugin_state).
  router.get("/extension-status", async (_req, res) => {
    try {
      const result = await db.execute(sql`
        SELECT ps.value_json, ps.updated_at
        FROM plugin_state ps
        JOIN plugins p ON p.id = ps.plugin_id
        WHERE p.plugin_key = 'coherencedaddy.twitter'
          AND ps.scope_kind = 'instance'
          AND ps.namespace = 'extension'
          AND ps.state_key = 'ext-heartbeat'
        LIMIT 1
      `);

      const rows = result as unknown as Array<{ value_json: Record<string, unknown>; updated_at: string }>;
      const row = rows[0];

      if (row) {
        const heartbeat = row.value_json;
        const lastSeen = (heartbeat.lastHeartbeatAt as string) || row.updated_at;
        const ageMs = Date.now() - new Date(lastSeen).getTime();
        // Consider the extension "online" if heartbeat received within 5 minutes
        const online = ageMs < 5 * 60 * 1000;

        res.json({
          online,
          lastHeartbeatAt: lastSeen,
          sessionId: heartbeat.sessionId ?? null,
          botEnabled: heartbeat.botEnabled ?? false,
          currentUrl: heartbeat.currentUrl ?? null,
          ageSeconds: Math.round(ageMs / 1000),
        });
      } else {
        res.json({
          online: false,
          lastHeartbeatAt: null,
          sessionId: null,
          botEnabled: false,
          currentUrl: null,
          ageSeconds: null,
        });
      }
    } catch (err) {
      logger.error({ err }, "Failed to get extension bot status");
      res.status(500).json({ error: "Failed to get extension bot status" });
    }
  });

  // ── Connection Status ────────────────────────────────────────────────────
  // Query param: ?account=tx_rizz|coherencedaddy (default: tx_rizz)
  router.get("/connection", async (req, res) => {
    const accountSlug = (req.query.account as string) || "tx_rizz";
    try {
      const result = await db.execute(sql`
        SELECT x_username, x_user_id, expires_at, created_at
        FROM x_oauth_tokens
        WHERE company_id = ${COMPANY_ID}
          AND account_slug = ${accountSlug}
        LIMIT 1
      `);

      const rows = result as unknown as Record<string, unknown>[];
      const row = rows[0];
      if (row) {
        res.json({
          connected: true,
          accountSlug,
          username: row.x_username as string,
          userId: row.x_user_id as string,
          expiresAt: row.expires_at,
          connectedAt: row.created_at,
        });
      } else {
        res.json({ connected: false, accountSlug });
      }
    } catch (err) {
      logger.error({ err }, "Failed to get connection status");
      res.status(500).json({ error: "Failed to get connection status" });
    }
  });

  // ── Recent Posts Feed (for Discord polling) ──────────────────────────────
  router.get("/recent-posts", async (req, res) => {
    try {
      const since = req.query.since as string | undefined;
      if (!since) {
        res.status(400).json({ error: "since parameter required (ISO timestamp)" });
        return;
      }
      const limit = Math.min(30, Math.max(1, parseInt(req.query.limit as string ?? "10", 10) || 10));

      const posts = await db.execute(sql`
        SELECT
          tweet_id,
          tweet_text,
          posted_at,
          like_count,
          retweet_count,
          reply_count,
          impression_count,
          quote_count
        FROM x_tweet_analytics
        WHERE company_id = ${COMPANY_ID}
          AND posted_at > ${since}::timestamptz
        ORDER BY posted_at DESC
        LIMIT ${limit}
      `);

      res.json({ posts: posts as unknown as Record<string, unknown>[] });
    } catch (err) {
      logger.error({ err }, "Failed to get recent posts feed");
      res.status(500).json({ error: "Failed to get recent posts" });
    }
  });

  return router;
}
