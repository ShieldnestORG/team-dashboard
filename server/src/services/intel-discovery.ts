import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { intelCompanies } from "@paperclipai/db";
import { getEmbedding } from "./intel-embeddings.js";
import { logger } from "../middleware/logger.js";

// ---------------------------------------------------------------------------
// Intel Discovery Service
// Finds new companies/projects trending across multiple sources and either
// auto-adds high-confidence ones or queues them for review.
// ---------------------------------------------------------------------------

interface DiscoveryCandidate {
  slug: string;
  name: string;
  category: string;
  directory: string;
  description: string;
  website: string;
  coingecko_id: string | null;
  github_org: string | null;
  subreddit: string | null;
  twitter_handle: string | null;
  rss_feeds: string[];
  score: number;
  sources: string[];
}

interface DiscoveryResult {
  discovered: number;
  autoAdded: number;
  queued: number;
  errors: string[];
}

// Minimum score to auto-add (must have at least 2 verifiable data sources)
const AUTO_ADD_THRESHOLD = 3;

// Nothing adds itself to the public directory any more: every candidate goes
// to the review queue and a signed-in admin approves it (approveDiscovery).
// Until 2026-12-23 a score of 3 was enough, and one GitHub repo tagged with two
// of the searched topics scored 1 + 1 + the github bonus = 3: it approved
// itself. 27 of the 55 rows added that way pointed at repos that were later
// taken down, several named like cracked software. Requiring two different
// sources is not enough either: the sources are matched by slug only, so a repo
// named after a trending coin would pass and bring its own GitHub owner along.
export function shouldAutoAdd(_candidate: { score: number; sources: string[] }): boolean {
  return false;
}

export function intelDiscoveryService(db: Db) {

  async function rawQuery<T = Record<string, unknown>>(query: ReturnType<typeof sql>): Promise<T[]> {
    const result = await db.execute(query);
    return result as unknown as T[];
  }

  // ------ Source: CoinGecko Trending ------

  async function fetchCoinGeckoTrending(): Promise<DiscoveryCandidate[]> {
    const candidates: DiscoveryCandidate[] = [];
    try {
      const cgHeaders: Record<string, string> = { Accept: "application/json" };
      const cgKey = process.env.COIN_GECKO_API_KEY;
      if (cgKey) cgHeaders["x-cg-demo-api-key"] = cgKey;
      const res = await fetch("https://api.coingecko.com/api/v3/search/trending", {
        headers: cgHeaders,
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return candidates;
      const data = await res.json() as { coins?: Array<{ item: { id: string; name: string; symbol: string; slug?: string; large?: string } }> };

      for (const { item } of data.coins ?? []) {
        candidates.push({
          slug: item.id,
          name: item.name,
          category: "crypto-trending",
          directory: "crypto",
          description: `${item.name} (${item.symbol}) — trending on CoinGecko`,
          website: `https://www.coingecko.com/en/coins/${item.id}`,
          coingecko_id: item.id,
          github_org: null,
          subreddit: null,
          twitter_handle: null,
          rss_feeds: [],
          score: 1,
          sources: ["coingecko-trending"],
        });
      }
    } catch (err) {
      logger.warn({ err }, "Discovery: CoinGecko trending fetch failed");
    }
    return candidates;
  }

  // ------ Source: GitHub Trending ------

  async function fetchGitHubTrending(): Promise<DiscoveryCandidate[]> {
    const candidates: DiscoveryCandidate[] = [];
    try {
      // Use GitHub search API for recently created popular repos
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "CoherenceDaddy/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
      };
      if (process.env.GITHUB_TOKEN) {
        headers["Authorization"] = `Bearer ${process.env.GITHUB_TOKEN}`;
      }

      const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
      const queries = [
        `created:>${weekAgo} stars:>50 topic:blockchain`,
        `created:>${weekAgo} stars:>50 topic:ai`,
        `created:>${weekAgo} stars:>50 topic:defi`,
        `created:>${weekAgo} stars:>100 topic:developer-tools`,
      ];

      for (const q of queries) {
        try {
          const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=10`;
          const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
          if (!res.ok) continue;
          const data = await res.json() as { items?: Array<{ full_name: string; name: string; description: string; html_url: string; owner: { login: string } }> };

          for (const repo of data.items ?? []) {
            const slug = repo.name.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
            const directory = q.includes("blockchain") || q.includes("defi") ? "crypto"
              : q.includes("ai") ? "ai-ml" : "devtools";
            candidates.push({
              slug,
              name: repo.name,
              category: `${directory}-trending`,
              directory,
              description: repo.description || `${repo.name} — trending on GitHub`,
              website: repo.html_url,
              coingecko_id: null,
              github_org: repo.owner.login,
              subreddit: null,
              twitter_handle: null,
              rss_feeds: [],
              score: 1,
              sources: ["github-trending"],
            });
          }
        } catch {
          // individual query failed, continue
        }
      }
    } catch (err) {
      logger.warn({ err }, "Discovery: GitHub trending fetch failed");
    }
    return candidates;
  }

  // ------ Main Discovery ------

  async function discoverNewProjects(): Promise<DiscoveryResult> {
    const errors: string[] = [];
    let discovered = 0;
    let autoAdded = 0;
    let queued = 0;

    // Get existing slugs to filter out already-tracked companies
    const existing = await rawQuery<{ slug: string }>(
      // Taken-down entries count as known, so discovery never adds them back.
      // A project already waiting in the review queue is known too: until
      // 2026-12-23 it was queued again on every run (17,537 rows for 1,542 projects).
      sql`SELECT slug FROM intel_companies
          UNION SELECT slug FROM intel_companies_removed
          UNION SELECT body::jsonb->>'slug' FROM intel_reports WHERE report_type = 'discovery' AND body::jsonb->>'slug' IS NOT NULL`,
    );
    const existingSlugs = new Set(existing.map((r) => r.slug));

    // Fetch candidates from all sources
    const [cgCandidates, ghCandidates] = await Promise.all([
      fetchCoinGeckoTrending(),
      fetchGitHubTrending(),
    ]);

    // Merge and score — candidates appearing in multiple sources get higher scores
    const candidateMap = new Map<string, DiscoveryCandidate>();
    for (const c of [...cgCandidates, ...ghCandidates]) {
      if (existingSlugs.has(c.slug)) continue;

      const existing = candidateMap.get(c.slug);
      if (existing) {
        existing.score += c.score;
        existing.sources.push(...c.sources);
        // Merge data sources
        // The two sources agree on a name only, never on who the project is,
        // so one source's CoinGecko id or GitHub owner is not copied onto the
        // other's candidate (until 2026-12-23 it was). The first source seen
        // keeps its own identity fields.
      } else {
        candidateMap.set(c.slug, { ...c });
      }
    }

    // Score bonus for having verifiable data sources
    for (const candidate of candidateMap.values()) {
      if (candidate.coingecko_id) candidate.score += 1;
      if (candidate.github_org) candidate.score += 1;
    }

    // Process candidates
    for (const candidate of candidateMap.values()) {
      discovered++;

      try {
        if (shouldAutoAdd(candidate)) {
          // Auto-add high-confidence discoveries
          await db.execute(sql`
            INSERT INTO intel_companies (slug, name, category, directory, description, website, coingecko_id, github_org, subreddit, twitter_handle, rss_feeds)
            VALUES (
              ${candidate.slug},
              ${candidate.name},
              ${candidate.category},
              ${candidate.directory},
              ${candidate.description},
              ${candidate.website},
              ${candidate.coingecko_id},
              ${candidate.github_org},
              ${candidate.subreddit},
              ${candidate.twitter_handle},
              ${JSON.stringify(candidate.rss_feeds)}::jsonb
            )
            ON CONFLICT (slug) DO NOTHING
          `);
          autoAdded++;

          logger.info(
            { slug: candidate.slug, score: candidate.score, sources: candidate.sources },
            "Discovery: auto-added new company",
          );
        } else {
          // Queue as discovery report for review
          const headline = `Discovered trending project: ${candidate.name}`;
          const body = JSON.stringify({
            name: candidate.name,
            slug: candidate.slug,
            directory: candidate.directory,
            category: candidate.category,
            description: candidate.description,
            website: candidate.website,
            score: candidate.score,
            sources: candidate.sources,
            data_sources: {
              coingecko_id: candidate.coingecko_id,
              github_org: candidate.github_org,
            },
          });

          const embedding = await getEmbedding(`${headline} ${candidate.description}`);
          const embeddingStr = `[${embedding.join(",")}]`;

          await db.execute(sql`
            INSERT INTO intel_reports (company_slug, report_type, headline, body, source_url, embedding)
            VALUES (${"_discovery"}, 'discovery', ${headline}, ${body}, ${candidate.website}, ${embeddingStr}::vector)
            ON CONFLICT DO NOTHING
          `);
          queued++;
        }
      } catch (err) {
        errors.push(`${candidate.slug}: ${String(err)}`);
      }
    }

    logger.info({ discovered, autoAdded, queued, errors: errors.length }, "Discovery cycle completed");
    return { discovered, autoAdded, queued, errors };
  }

  // ------ List pending discoveries ------

  // One row per suggested project (the job queued the same project again on
  // every run until 2026-12-23), newest first, leaving out anything already on
  // the directory or taken off it.
  async function listDiscoveries(opts: { directory?: string; q?: string; limit?: number; offset?: number } = {}) {
    const limit = Math.min(Math.max(1, opts.limit ?? 25), 100);
    const offset = Math.max(0, opts.offset ?? 0);
    const directory = opts.directory?.trim() || null;
    const q = opts.q?.trim() ? `%${opts.q.trim().slice(0, 100).replace(/[\\%_]/g, "\\$&")}%` : null;

    const pending = sql`
      WITH d AS (
        SELECT id, body::jsonb AS b, captured_at
        FROM intel_reports WHERE report_type = 'discovery'
      ), latest AS (
        SELECT DISTINCT ON (b->>'slug') id, b, b->>'slug' AS slug, captured_at AS last_seen
        FROM d ORDER BY b->>'slug', captured_at DESC
      ), agg AS (
        SELECT b->>'slug' AS slug, MIN(captured_at) AS first_seen, COUNT(*) AS times_seen
        FROM d GROUP BY 1
      )
      SELECT l.id, l.slug, l.b, l.last_seen, a.first_seen, a.times_seen
      FROM latest l JOIN agg a ON a.slug = l.slug
      WHERE l.slug IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM intel_companies c WHERE c.slug = l.slug)
        AND NOT EXISTS (SELECT 1 FROM intel_companies_removed x WHERE x.slug = l.slug)
        AND (${directory}::text IS NULL OR l.b->>'directory' = ${directory})
        AND (${q}::text IS NULL OR l.b->>'name' ILIKE ${q} OR l.b->>'description' ILIKE ${q} OR l.slug ILIKE ${q})
    `;

    const rows = await rawQuery<{
      id: number; slug: string; b: Record<string, any>; last_seen: string; first_seen: string; times_seen: string;
    }>(sql`SELECT * FROM (${pending}) p ORDER BY p.last_seen DESC, p.id DESC LIMIT ${limit} OFFSET ${offset}`);
    const totalRows = await rawQuery<{ total: string }>(sql`SELECT COUNT(*) AS total FROM (${pending}) p`);

    const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
    return {
      total: Number(totalRows[0]?.total ?? 0),
      discoveries: rows.map((r) => ({
        id: Number(r.id),
        slug: r.slug,
        name: str(r.b.name) ?? r.slug,
        directory: str(r.b.directory) ?? "",
        category: str(r.b.category) ?? "",
        description: str(r.b.description),
        website: str(r.b.website),
        score: Number(r.b.score ?? 0),
        sources: Array.isArray(r.b.sources) ? r.b.sources.filter((x: unknown) => typeof x === "string") : [],
        coingeckoId: str(r.b.data_sources?.coingecko_id),
        githubOrg: str(r.b.data_sources?.github_org),
        firstSeen: r.first_seen,
        lastSeen: r.last_seen,
        timesSeen: Number(r.times_seen),
      })),
    };
  }

  // ------ Approve a discovery ------

  async function approveDiscovery(reportId: number) {
    const rows = await rawQuery<{ body: string; id: number }>(
      sql`SELECT id, body FROM intel_reports WHERE id = ${reportId} AND report_type = 'discovery' LIMIT 1`,
    );
    if (rows.length === 0) return { success: false, error: "Discovery not found" };

    const data = JSON.parse(rows[0]!.body);

    // An entry that was taken off the directory is not approved back in by
    // this route; restoring it is a deliberate move out of the removed table.
    const removed = await rawQuery<{ slug: string }>(
      sql`SELECT slug FROM intel_companies_removed WHERE slug = ${data.slug} LIMIT 1`,
    );
    if (removed.length > 0) {
      return { success: false, error: "This entry was removed from the directory. Restore it from the removed list first." };
    }

    await db.execute(sql`
      INSERT INTO intel_companies (slug, name, category, directory, description, website, coingecko_id, github_org, subreddit, twitter_handle, rss_feeds)
      VALUES (
        ${data.slug},
        ${data.name},
        ${data.category},
        ${data.directory},
        ${data.description},
        ${data.website},
        ${data.data_sources?.coingecko_id ?? null},
        ${data.data_sources?.github_org ?? null},
        ${null},
        ${null},
        '[]'::jsonb
      )
      ON CONFLICT (slug) DO NOTHING
    `);

    // Remove every queued copy of this project, not only the one clicked.
    await db.execute(sql`
      DELETE FROM intel_reports
      WHERE report_type = 'discovery' AND (id = ${reportId} OR body::jsonb->>'slug' = ${data.slug})
    `);

    return { success: true, slug: data.slug };
  }

  // ------ Reject a discovery ------

  // A rejected project goes into intel_companies_removed, so the job never
  // suggests it again, and every queued copy of it leaves the queue.
  async function rejectDiscovery(reportId: number) {
    const rows = await rawQuery<{ body: string }>(
      sql`SELECT body FROM intel_reports WHERE id = ${reportId} AND report_type = 'discovery' LIMIT 1`,
    );
    if (rows.length === 0) return { success: false, error: "Discovery not found" };
    const data = JSON.parse(rows[0]!.body);
    const slug = typeof data.slug === "string" ? data.slug : null;

    // A slug that is on the directory now is a live company: rejecting a
    // stale suggestion with the same name only clears the queue. Putting it in
    // the removed table would hide the live company's reports.
    const live = slug
      ? await rawQuery<{ slug: string }>(sql`SELECT slug FROM intel_companies WHERE slug = ${slug} LIMIT 1`)
      : [];
    if (slug && live.length === 0) {
      await db.execute(sql`
        INSERT INTO intel_companies_removed (slug, name, category, directory, description, website, coingecko_id, github_org, rss_feeds, removed_reason)
        SELECT ${slug}, ${data.name ?? slug}, ${data.category ?? ""}, ${data.directory ?? ""}, ${data.description ?? ""}, ${data.website ?? ""},
               ${data.data_sources?.coingecko_id ?? null}, ${data.data_sources?.github_org ?? null}, '[]'::jsonb,
               'rejected in review, never listed'
        WHERE NOT EXISTS (SELECT 1 FROM intel_companies_removed WHERE slug = ${slug})
      `);
    }
    await db.execute(sql`
      DELETE FROM intel_reports
      WHERE report_type = 'discovery' AND (id = ${reportId} OR body::jsonb->>'slug' = ${slug})
    `);
    return { success: true, slug };
  }

  async function rejectDiscoveries(reportIds: number[]) {
    let rejected = 0;
    for (const id of reportIds) {
      const r = await rejectDiscovery(id);
      if (r.success) rejected++;
    }
    return { success: true, rejected };
  }

  return {
    discoverNewProjects,
    listDiscoveries,
    approveDiscovery,
    rejectDiscoveries,
    rejectDiscovery,
  };
}
