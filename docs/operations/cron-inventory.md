# Cron Inventory — Team Dashboard

## Cron Overview
The system relies on a vast array of scheduled jobs to power the intel engine, content generation, and agent memories. All cron jobs are associated with an `ownerAgent` for accountability and operational clarity.

## Intel Engine Crons
- **Ingest (5 jobs)**: Data collection for the blockchain intel pipeline.
- **Backfill (1 job)**: Historical data building for sparse companies.
- **Discovery (1 job)**: Automated trending project discovery (CoinGecko + GitHub). Since 2026-12-23 nothing adds itself: every candidate goes to the review queue for an admin to approve. A project already waiting is not queued again (until 2026-12-23 it was re-queued on every run: 17,537 rows for 1,542 projects). Review screen: `/intel/discoveries`; routes in `docs/api/intel.md`. Slugs in `intel_companies_removed` (entries taken off the directory) are never added back.
- **Chain Metrics LCD (1 job)**: Staking APR, validator count, block height.
- **Chain TVL DefiLlama (1 job)**: TVL ingestion for cosmos/osmosis.
- **Validator Ranks LCD (1 job)**: Top-50 validator rank tracking.
- **Billing Overage (1 job)**: Daily reporting of Intel API usage to Stripe.

## Socials Hub
All content cron jobs below are mirrored into `social_automations` (linked to `social_accounts` by `brand` + `platform`). View them in the UI at `/socials → Automation`. The mirror is upserted by `POST /api/socials/automations/sync` — see [docs/products/socials-hub.md](../products/socials-hub.md).

### Socials Hub Crons (`server/src/services/social-crons.ts`, owner `system`)
- **Queue Relayer (1 job)**: `socials:relay` — every minute, drains due `social_posts` rows to the platform publishers (`FOR UPDATE SKIP LOCKED`, batch 5).
- **Lead Sync (1 job)**: `socials:lead-sync` — every 5 min, pushes email-bearing `social_leads` rows to the Brevo founding list (`SOURCE` = clickTag). Warns once and no-ops when `BREVO_API_KEY`/`BREVO_FOUNDING_LIST_ID` unset.
- **Zernio Sync (1 job)**: `socials:zernio-sync` — hourly at :20, refreshes the `zernio_comment_automations` mirror and polls tagged Zernio contacts (clickTag audience) into `social_leads`. No-ops without `ZERNIO_KEY_*`.
- **Zernio Analytics (1 job)**: `socials:zernio-analytics` — daily 06:40, snapshots daily-metrics / best-time / content-decay / posting-frequency / follower-stats / health / inbox-volume per connected account into `zernio_analytics_snapshots` (the 402/403 add-on gate is recorded, not thrown) and upserts per-post rows into `zernio_post_analytics` with External-Post-ID correlation back to `social_posts`. Zernio numbers only — never blended with `x_engagement_log`.
- **Funnel Library Top-Up (1 job)**: `socials:funnel-topup` — daily 05:30, for every funnels-capable account (`social_accounts.zernio_account_id` set) AI-drafts the shortfall when `count(status IN ('draft','ready')) < 5` into the `funnels` table (status always `'draft'`; never approves or arms), capped at 10 drafts/run across every account. See [docs/products/funnels-library.md](../products/funnels-library.md).
- **Daily AI Brief (1 job)**: `socials:daily-brief` — daily 07:15 (after Zernio Analytics), reads the last 7 days across Zernio snapshots/posts, `x_tweet_analytics` (own section, never blended with Zernio), `social_leads`, University email events, and every `new` `inspiration_items` row, then makes ONE `callLlmChat` call to write a plain-English brief into `daily_briefs` (upsert on `company_id`+`brief_date`). Defensive JSON parsing never crashes the cron — a bad LLM response stores a `fallback.rawText` section instead. Marks reviewed inspiration items with an AI comment. Owner `system`. See [docs/products/daily-brief.md](../products/daily-brief.md).

## Content Engine Crons
- **SEO Engine (1 job)**: Daily blog generation from trends at 7:03 AM (`content:seo-engine`).
- **Retweet Cycle (1 job)**: Automated content sharing.
- **Partner Sites (1 job)**: Coordination of partner content injection.
- **Text Generation (7 jobs)**: Personality-driven content for various platforms.
- **Video Scripts (3 jobs)**: Script generation for YouTube/Reels.
- **Intel Alerts (2 jobs)**: Triggering content based on intel signals.
- **TX Chain Daily (1 job)**: Daily blockchain-focused reports. Target `sn` → shieldnest.org/blog (LIVE).
- **XRP/Vanguard (4 jobs)**: Specialized Ripple/XRP reports.
- **AEO Comparison/Forge (3 jobs)**: Competitive analysis reports.
- **Slideshow Blog (2 jobs)**: Interactive HTML slideshow generation. `:cd` → coherencedaddy.com/blog; `:sn` → shieldnest.org/blog. Both LIVE.

> **Blog publish targets.** Crons with `publishTarget: "all"` fan out to `cd` + `sn` + `tokns-app` in parallel via `Promise.allSettled`. Per-target outcomes (`success`, `error`, `url`, `publishedAt`) are persisted to `content_items.publish_results` (JSONB, migration 0092) and surfaced in the `/content-review` admin UI with retry buttons. See [docs/products/blog-distribution.md](../products/blog-distribution.md) for the full target matrix, contracts, and SQL health queries.

## Product Fulfillment Crons
- **Directory Mentions (1 job)**: Monthly batch content generation for active Featured/Verified/Boosted listings — Blaze + Prism agents, 1st of month at 9 AM (`directory:mentions:generate`).
- **Directory Expire (1 job)**: Expire past_due listings overdue 30+ days — 3 AM daily (`directory:expire-listings`).
- **Partner Mentions (1 job)**: Monthly content batch for all active partner tiers — Cipher/Blaze/Spark, 1st of month at 10 AM (`partner:mentions:generate`).
- **Partner Strategy Docs (1 job)**: Biweekly Sage strategy document for Premium partners — 1st and 15th at 8 AM (`partner:strategy-doc:premium`).
- **CreditScore Scans (1 job)**: Rescans active Starter/Growth (monthly cadence) and Pro (weekly cadence) subscriptions when the last complete report is older than the tier cadence. Sends `monthly_report` (Starter/Growth), `weekly_report` (Pro), or `score_drop_alert` (≥10pt drop) email via storefront callback. Each rescan also audits the report's competitors (at most 5, one at a time, 90 s each), so a subscription can take about 7.5 minutes longer. Each run starts by sending any first report email still owed (stored report, no new audit; also once 16 minutes after boot; see `docs/api/creditscore.md`). A subscriber with no earlier stored report and no confirmed first email gets the welcome instead of a rescan email. Owner: `auditor`. Every 6 hours (`creditscore:scan`).
- **CreditScore Fix-Priority Digest (1 job)**: On the 1st of each month at 9 AM UTC, pulls latest complete report for every active Starter+ subscription, extracts the top-priority recommendation, sends `fix_priority_monthly` coaching email. Owner: `sage`. Monthly (`creditscore:fix-priority-digest`).
- **CreditScore Content Drafts (1 job)**: On the 1st of each month at 10 AM UTC, generates AEO-optimized page drafts for every active Growth (2 pages) and Pro (4 pages) subscription via Ollama Cloud (`https://ollama.com/api`, default model `gemma4:31b-cloud`), targeting the weakest audit signals. Drafts land in `creditscore_content_drafts` with `status=pending_review` for board approval. Owner: `cipher`. Monthly (`creditscore:content-drafts`).
- **CreditScore Schema Impls (1 job)**: On the 1st of each month at 11 AM UTC, generates JSON-LD implementations (Growth=1, Pro=2) per active subscription via Ollama. Prefers schema.org types the audit shows are missing (FAQPage → Organization → Article → Product → LocalBusiness → BreadcrumbList → WebSite). Lands in `creditscore_schema_impls` pending review. Owner: `core`. Monthly (`creditscore:schema-impls`).
- **CreditScore Competitor Scans (1 job)**: On the 1st of each month at 11:30 AM UTC, runs the audit pipeline against the top competitor domains identified in the latest report (Growth=3, Pro=5) and stores comparative results with a short gap summary in `creditscore_competitor_scans`. A competitor whose audit fails or whose crawl comes back empty is stored as `failed` with no score. Owner: `forge`. Monthly (`creditscore:competitor-scans`).
- **CreditScore Sage Weekly (1 job)**: Every Monday at 12:00 UTC, generates a 1-page strategy doc per active Pro subscription by synthesizing latest audit + 45d competitor scans + content drafts + schema impls. Delivers via `sage_weekly_digest` email kind. Stored in `creditscore_strategy_docs`. Owner: `sage`. Weekly (`creditscore:sage-weekly`).
- **Owned Sites Metrics Sync (1 job)**: Pulls GA4 + AdSense daily rows into `owned_site_metrics` for sites in `live` / `adsense_pending` / `monetized` status. Owner: `metrics-agent`. Every 6 hours (`owned-sites:sync-metrics`).
- **Owned Sites Content Refresh (1 job)**: Monthly trigger for Ollama-driven article refresh (pipeline wiring follow-up; was previously scoped to VPS2 — now targets Ollama Cloud per `reference_ollama_routing.md`). Owner: `content-agent`. Monthly, 1st at 9 AM (`owned-sites:content-refresh`).
- **Watchtower Weekly Runs (1 job)**: Every Monday at 09:00 UTC, fans out across active+weekly `watchtower_subscriptions` rows (concurrency 5) and replays each subscription's prompts × engines (chatgpt/claude/perplexity/gemini/grok), persisting one `watchtower_results` row per cell and a `watchtower_runs` summary. Sends a digest email per subscription via the `WATCHTOWER_EMAIL_CALLBACK_URL` storefront callback. Engines without API keys configured are skipped with a single warning log per run (Gemini specifically per spec). Owner: `watchtower`. Weekly (`watchtower:weekly-runs`). See [docs/products/watchtower.md](../products/watchtower.md).

## University Lifecycle Crons (`server/src/services/university-crons.ts`, owner `mark`)

All 11 jobs are registered by `startUniversityCrons(db)` and named `university:*`. There is **no** per-cron `UNIVERSITY_*_ENABLED` env kill-switch — pause individual jobs from the cron UI (`system_crons.enabled`), and the global circuit breaker (`CRON_CIRCUIT_BREAKER_THRESHOLD` / `_ENABLED`) applies as it does to every cron. All emails are dispatched through the storefront email callback (`sendCreditscoreEmail`). The touch-1 / day-0 sends (welcome, receipt, first past-due notice, cancel) are **event-driven** on the University Stripe webhook (`server/src/services/university-stripe-handler.ts`), not crons.

> **Changelog 2026-07-07 — array-binding fix:** `university:streak-nudge`, `university:reengage`, and `university:dunning-d3` / `university:dunning-d7` were silently throwing Postgres `malformed array literal` on every non-empty batch. The dedup/lookup queries interpolated a JS array directly into `= ANY(${jsArray})`, which drizzle + postgres.js renders as `ANY(($1, $2, …))` — a row expression, not an array literal. Fixed to `= ANY(ARRAY[...]::text[])` (`university-crons.ts:666 / 685 / 837 / 967`). See [PG array-binding footgun](../guides/pg-array-binding-footgun.md) for the canonical pitfall + safe forms.

- **Onboarding D1 (1 job)**: `university:onboarding-d1` — daily 14:00 UTC (`0 14 * * *`). Active members who joined ~1 day ago. Emails `university_onboarding_d1`.
- **Onboarding D3 (1 job)**: `university:onboarding-d3` — daily 14:15 UTC (`15 14 * * *`). Active members who joined ~3 days ago. Emails `university_onboarding_d3`.
- **Win-back (1 job)**: `university:winback` — daily 14:30 UTC (`30 14 * * *`). Cancelled members ~14 days after cancel. Emails `university_winback`.
- **Re-engagement (1 job)**: `university:reengage` — daily 14:45 UTC (`45 14 * * *`). Active members who have been quiet for exactly 7 / 14 / 30 UTC-days. One cron, three tiers — emits `university_reengage_d7` / `_d14` / `_d30` by tier (30-day log dedup).
- **Dunning D3 (1 job)**: `university:dunning-d3` — daily 15:00 UTC (`0 15 * * *`). First asks Stripe how every `past_due` subscription stands and mirrors the answer. Then members whose payment has been missing ≥3 days (`university_members.past_due_since`). Emails `university_past_due` (touch 2), once per failed payment. Added 2026-07-03 (#140). Log-only dedup marker `university_past_due_d3`.
- **Dunning D7 (1 job)**: `university:dunning-d7` — daily 15:15 UTC (`15 15 * * *`). Members whose payment has been missing ≥7 days. Emails `university_past_due` (touch 3) AND `university_payment_failed_final` (final warning; the member area closes on day 14), once per failed payment. Added 2026-07-03 (#140). Log-only dedup marker `university_past_due_d7`.
- **Session Reminder 24h (1 job)**: `university:session-reminder-24h` — hourly at :05 (`5 * * * *`). `going` RSVPs whose session starts in ~24h. Emails `university_session_reminder_24h`.
- **Session Reminder 1h (1 job)**: `university:session-reminder-1h` — hourly at :10 (`10 * * * *`). `going` RSVPs whose session starts in ~1h. Emails `university_session_reminder_1h`.
- **Session Starting Now (1 job)**: `university:session-starting-now` — every minute (`* * * * *`). `going` RSVPs for a session starting this minute. Emails `university_session_starting_now` (carries the real join URL).
- **Session Recap (1 job)**: `university:session-recap` — every minute (`* * * * *`). `going` RSVPs for a session that just ended. Emails `university_session_recap` (optional recording URL).
- **Streak Nudge (1 job)**: `university:streak-nudge` — daily 22:00 UTC (`0 22 * * *`). Active members who repped yesterday but not today (streak at risk). Emails `university_streak_nudge` (weekly cap, log-backed).

## Other Operational Crons
- **Trends Scan (1 job)**: CoinGecko, HackerNews, Google Trends, Bing News every 6h.
- **Maintenance (2 jobs)**: Stale content cleanup and general health checks.
- **Admin Access Log Retention (1 job)**: Daily 04:30 UTC purge of `admin_access_log` rows older than 90 days (per migration 0114 spec). Batch-capped at 100k rows per run to avoid table locks on a long backlog. Owner: `system`. Daily (`admin-access-log:purge`). Source: `server/src/services/admin-access-log-retention-cron.ts`.
- **SSL Monitor (1 job)**: Certificate expiry check every 6h.
- **Auto-Reply (1 job)**: Single `search/recent` query covering all targets (default 30 min).
- **Cron Watchdog (1 job)**: `alert:cron-watchdog` — every 15 min, owner `nova`. Reads `getAutomationHealth()` and records one `cron_stale` alert for any enabled job that is `critical`-stale or has a non-null `lastError` (respects the existing 1h per-type cooldown). **Since 2026-07-09 `cron_stale` is a routine-severity type: it is persisted to `alert_events` and rolled into the Sunday weekly recap instead of emailed immediately** (see [Alerting Policy](alerting-policy.md)). Pairs with the in-registry **circuit breaker** (`cron-registry.ts`): after `CRON_CIRCUIT_BREAKER_THRESHOLD` (default 5) consecutive failures it fires one `cron_breaker` alert (critical — emails immediately, own cooldown key since 2026-07-09) and — unless `CRON_CIRCUIT_BREAKER_ENABLED=false` — auto-disables the crash-looping job (re-enable from `/automation-health`). Source: `server/src/services/alert-crons.ts`.
- **Weekly Ops Recap (1 job)**: `alert:weekly-recap` — Sunday 08:00 UTC, owner `nova`. The one scheduled ops email: summarizes the last 7 days of `alert_events` (routine alerts surface here), current unhealthy crons, and the latest eval run. Sends even when all clear so the cadence is predictable. Replaced `alert:digest` (retired 2026-07-09; its `system_crons` row is deleted by migration 0152; this said 0151 until 2026-11-04). Source: `server/src/services/alert-crons.ts`.
- **Blog Publish Health (1 job)**: `alert:blog-publish-health` — hourly at :30 (`30 * * * *`), owner `nova`. Reads `content_items.publish_results` per target and sends one critical `blog_publish_failing` alert per target per outage when cd / sn / tokns-app has 5 failed attempts in a row, or 2+ attempts in 24 h with none succeeding. Added 2026-11-04 after the six-month unseen cd 401 outage. Source: `server/src/services/alert-crons.ts` → `blog-publish-health.ts`; details in [Blog Distribution](../products/blog-distribution.md#failure-alert-alertblog-publish-health).
- **Synthetic Canary (opt-in, 1 job)**: `monitor:synthetic-canary` — every 15 min, owner `nova`, **gated by `SYNTHETIC_MONITOR_ENABLED` (default off)**. Playwright canary over key public URLs; alerts after 2 consecutive failures with a recovery notice. Registers no cron until the flag is set. Source: `server/src/services/synthetic-monitor-cron.ts`.
- **Moltbook Backend (5 jobs)**: Ingest, post, engage, heartbeat, and performance tracking.
- **YouTube Pipeline (6 jobs)**: Production, publish-queue, analytics, strategy, optimization, and 30-day video file cleanup.
- **Video Edit Pipeline (3 jobs)**: `ve:drain-queue` (every 1m — picks the oldest pending `video_edit_jobs` row, dispatches to `runVideoUseEngine`, single-runner discipline), `ve:reap-stuck` (every 15m — resets `running` jobs whose `startedAt` exceeds the 2hr engine timeout to `failed`), `ve:cleanup-outputs` (daily 02:00 — deletes `final.mp4` for `ready` jobs older than 30 days, sets `files_purged_at`). Gated by `VIDEO_EDIT_ENABLED` (default: enabled). Owner: `core`. Source: `server/src/services/video-edit/ve-crons.ts`. See [docs/products/video-edit.md](../products/video-edit.md).
- **Discord Plugin (2 jobs)**: Ticket cleanup and daily stats.
- **Twitter Plugin (4 jobs)**: Post-dispatcher (2m), engagement-cycle (30m), queue-cleanup (6h), analytics-rollup (daily).
- **Moltbook Plugin (3 jobs)**: Content-dispatcher (5m), heartbeat (30m), daily-cleanup (midnight).
- **Knowledge Graph (10 jobs)** — full list in [agent-cron-ownership.md](../guides/agent-cron-ownership.md):
  - Nexus Extraction (2 jobs): `kg:extract-relationships`, `kg:embed-tags`.
  - Weaver Curation (3 jobs): `kg:deduplicate-tags`, `kg:prune-edges`, `kg:stats`.
  - Recall Memory (4 jobs): `memory:expire`, `memory:compact`, `memory:embed`, `memory:extract-comments` (every 5 min) — Ollama-driven extraction of operational triples from agent-authored `issue_comments` into `agent_memory` under `agent_name='recall'`. Predicate set: `lives_at`, `owned_by`, `depends_on`, `blocks`, `causes`, `breaks`, `replaces`, `deprecated_by`, `requires`, `do_not`, `learned_that`. Decays confidence by 0.15 on existing rows that share `(subject, predicate)` but disagree on `object` (stigmergic contradiction signal). Source: `server/src/services/comment-knowledge-extractor.ts`.
  - Oracle Cache (1 job): `kg:warm-cache`.

For a full mapping of which agent owns which specific cron, refer to:
`docs/guides/agent-cron-ownership.md`

## Host-level crons (VPS1 + VPS4)

> **Scope note.** The crons listed below are **not** part of the team-dashboard application cron registry (`system_crons` table / `server/src/cron/`). They are system-level cron entries managed via `/etc/cron.d/egress-watch` on the VPS hosts themselves. They appear here so operators looking for "what's scheduled on our infra" can find them in one place — but they will not show up in the `/automation-health` dashboard or the in-app cron UI, and they cannot be paused/edited from the team-dashboard.

Added 2026-05-09 alongside the day's container hardening (cap_drop / no-new-privileges / read_only on Ollama, BGE-M3, team-dashboard, partial on Firecrawl).

- **Egress Watch (every 5 min, VPS1 + VPS4)**
  - **Schedule**: `*/5 * * * *`
  - **Path on VPS**: `/usr/local/bin/egress-watch.sh` (mode 750 root:root)
  - **Cron file**: `/etc/cron.d/egress-watch` (root)
  - **Config**: `/etc/egress-watch.env` (mode 600 root:root) — Proton SMTP creds + thresholds.
  - **What it actually does**: Samples eth0 RX/TX bytes from `/proc/net/dev` over 10s, reads `/proc/loadavg`, appends a line to `/var/log/egress-watch/YYYY-MM-DD.log`. Sends Proton SMTP alert (`curl --ssl-reqd smtp://smtp.protonmail.ch:587`) when **either** TX exceeds `TX_THRESHOLD_BYTES_PER_SEC` **or** load15 > nproc × 0.9. 1-hour cooldown via `/var/lib/egress-watch/last-alert`.
  - **TX thresholds (2026-07-09)**: VPS4 = 512000 (500 KB/s, box is quiet). VPS1 = 4194304 (4 MB/s) — the `tokns-ipfs` kubo node (deployed 2026-07-02) legitimately pushes P2P traffic that peaked ~2.1 MB/s; the old 500 KB/s threshold alerted on normal workload 13–26×/day.
  - **Why this catches miners**: XMRig pool traffic is small (KB/s) and slips under bandwidth alerts — load15 is the more reliable signal because miners peg cores. Designed to catch a repeat of the 2026-05-08 Ollama-RCE → XMRig pattern early.
  - **Alert destination**: `info@coherencedaddy.com` (`ALERT_EMAIL_TO`/`ALERT_DEST` in `/etc/egress-watch.env`) from `info@coherencedaddy.com` via Proton SMTP (16-char token, rotated 2026-05-09).
  - **Owner**: Infra (HEAD_DEV / `nestd@pm.me`); not assigned to an in-app agent.

- **Egress Weekly Summary (Sundays 23:55, VPS1 + VPS4)** — *was daily until 2026-07-09*
  - **Schedule**: `55 23 * * 0`
  - **Path on VPS**: `/usr/local/bin/egress-weekly-summary.sh` (mode 750 root:root; replaced `egress-daily-summary.sh`)
  - **Cron file**: `/etc/cron.d/egress-watch` (root)
  - **What it actually does**: Rolls up the last 7 days of `/var/log/egress-watch/YYYY-MM-DD.log` into one per-day table (samples, avg/max TX, samples over threshold, max load15) and prunes logs older than 30 days. Always sent, even on clean weeks, so a missing email is itself a signal that the host or cron is dead.
  - **Alert destination**: `info@coherencedaddy.com` from `info@coherencedaddy.com` via Proton SMTP.
  - **Owner**: Infra (HEAD_DEV / `nestd@pm.me`); not assigned to an in-app agent.

> **Status (2026-05-09 EOD):** team-dashboard's `.env.production` on VPS4 has been synced with the new Proton SMTP token and the container restarted (hardening preserved, healthy). VPS1 Tailscale re-auth + admin-console key-expiry-disable on both `shield-llm` and `shield-main-1` are complete. Both egress-watch crons firing on schedule on both VPSs.
