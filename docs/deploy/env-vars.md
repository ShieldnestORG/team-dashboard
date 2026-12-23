# Environment Variables — Team Dashboard

## Overview
These variables are required for the project to function. **VPS** requires all variables in `.env.production` at `/opt/team-dashboard/`. **Vercel** gets `DATABASE_URL` via Neon integration and requires no other variables as it only serves the static UI.

## Variable Reference

| Variable | Required | Where | Purpose |
|----------|----------|-------|---------|
| **Database** | | | |
| `DATABASE_URL` | Yes | VPS + Vercel + Local | Neon PostgreSQL connection string. **Pooler endpoint, public TLS — not on Tailnet.** Reachable from any host with the creds; export from `.env` to run `pnpm db:migrate` or `psql` against prod from a local shell. **Never run a session-level `SET` through this pooler** (for example `set default_transaction_read_only=on` to make a check "safe"): the pooler hands that server connection to the next client with the setting still on, and that client's writes fail with `25006 cannot execute … in a read-only transaction`. Measured 2026-10-11 (one pooled backend kept it until `set default_transaction_read_only = off` cleared it; the prod logs showed no failed writes in that window). For a read-only look, use `BEGIN READ ONLY; …; ROLLBACK;`. |
| `PAPERCLIP_MIGRATION_AUTO_APPLY` | Yes (prod) | VPS | Set to `true` on VPS4. Boot-time safety net: if a container restarts against a stale schema (e.g. `predeploy.sh` was bypassed, or `docker compose up` reused an existing image), the server applies pending migrations during startup instead of refusing to boot. Without this, the server hard-fails on any pending migration — see the 2026-05-17 migration-0116 incident. |
| **Auth** | | | |
| `PAPERCLIP_AGENT_JWT_SECRET` | Yes | VPS | Agent JWT signing secret |
| `BETTER_AUTH_SECRET` | Yes | VPS | Better Auth session signing |
| `BETTER_AUTH_TRUSTED_ORIGINS` | Yes | VPS | Extra origins better-auth trusts for sign-in and redirect targets, comma-separated (e.g. `https://affiliates.coherencedaddy.com`). CORS is not set here: the API's CORS list is in `server/src/middleware/browser-boundary.ts` (coherencedaddy.com hosts, `https://team-dashboard-cyan.vercel.app`, localhost); Vercel preview URLs are not trusted (since 2026-12-11). |
| `PAPERCLIP_PUBLIC_URL` | Yes | VPS | Public URL for auth callbacks |
| `PAPERCLIP_ALLOWED_HOSTNAMES` | Yes | VPS | Allowed hostnames — comma-separated (includes `affiliates.coherencedaddy.com`) |
| `AFFILIATE_JWT_SECRET` | Recommended | VPS | Dedicated signing secret for affiliate JWTs — falls back to `BETTER_AUTH_SECRET`. Rotate independently of admin auth. Generate: `openssl rand -hex 32` |
| **Customer Portal** | | | |
| `PORTAL_SESSION_SECRET` | Yes (when portal enabled) | VPS | HMAC-SHA256 signing key for the `cd_portal_session` cookie. Must be ≥32 chars; rotate quarterly. Generate: `openssl rand -hex 32`. Without it, every `/api/portal/*` session-required endpoint fails closed. |
| `PORTAL_BASE_URL` | Optional | VPS | Public URL of the customer portal frontend (default: `https://app.coherencedaddy.com`). Used for magic-link emails and post-auth redirects. |
| `PORTAL_MAGIC_LINK_TTL_MIN` | Optional | VPS | Magic-link TTL in minutes (default: 15, clamped 1–60). |
| `PORTAL_COOKIE_DOMAIN` | Optional | VPS | Override the cookie `Domain=` attribute. Default: `.coherencedaddy.com`. Set to empty string in dev/test. |
| `PORTAL_STRIPE_RETURN_URL` | Optional | VPS | URL Stripe sends users back to after the Billing Portal. Default: `${PORTAL_BASE_URL}/billing`. |
| `PAPERCLIP_SECRETS_MASTER_KEY` | Yes (when portal credentials used) | VPS | 32-byte master key (hex/base64) used to encrypt `customer_credentials.encrypted_value` via AES-256-GCM. Same key as the company-secrets vault — rotating breaks all stored credentials. |
| **API** | | | |
| `PAPERCLIP_API_URL` | Yes | VPS | Backend API base URL |
| `TEAM_DASHBOARD_COMPANY_ID` | Yes | VPS + Local | `8365d8c2-ea73-4c04-af78-a7db3ee7ecd4` (Coherence Daddy) |
| **AI / LLM** | | | |
| `ANTHROPIC_API_KEY` | Yes | VPS | Claude API for agent runtime |
| `ANTHROPIC_MODEL` | Optional | VPS | Default Claude model. Agent runtime defaults to `claude-haiku-4-5-20251001`; the content-LLM path (`anthropic-client.ts`, used when `contentLlmProvider=claude`) defaults to `claude-sonnet-5` when unset. |
| `OLLAMA_URL` | Yes | VPS | Ollama API endpoint (default: `https://ollama.com/api`) |
| `OLLAMA_MODEL` | Optional | VPS | Ollama model (default: gemma4:31b-cloud) |
| `OLLAMA_API_KEY` | Yes | VPS | Ollama Cloud API bearer token |
| **Visual Content** | | | |
| `CONTENT_API_KEY` | Yes | VPS | Auth for content, visual content, and trend endpoints |
| `CD_BLOG_API_URL` | Optional | VPS | Blog publish endpoint for coherencedaddy.com (default: `https://www.coherencedaddy.com/api/blog/posts`). Posts land at `https://www.coherencedaddy.com/blog/<slug>`. |
| `CD_BLOG_API_KEY` | Yes | VPS | Bearer token for coherencedaddy.com blog API |
| `SN_BLOG_API_URL` | Optional | VPS | Blog publish endpoint for shieldnest.org (default: `https://shieldnest.org/api/articles`). Endpoint is provided by the `shieldnest_landing_page` Vercel project (`feat/blog-pipeline` branch). Posts land at `https://shieldnest.org/blog/<slug>`. |
| `SN_BLOG_API_KEY` | Optional | VPS | Bearer token for the shieldnest.org blog API. Matches `BLOG_API_KEY` on the shieldnest_landing_page side. Leaving blank silently drops the SN leg for any cron with `publishTarget: "sn"` or `"all"`. |
| `TOKNS_APP_BLOG_API_URL` | Optional | VPS | Blog publish endpoint for app.tokns.fi (default: `https://app.tokns.fi/api/articles`). Supabase-backed. Posts land in the dashboard "News & Insights" feed at `https://app.tokns.fi/articles/<slug>`. Also surfaced at `https://tokns.fi/lab` (reads from app.tokns.fi client-side). |
| `TOKNS_APP_BLOG_API_KEY` | Optional | VPS | Bearer token for the app.tokns.fi articles API. Must match `SN_ARTICLE_API_KEY` on the `tokns` Vercel project side. Leaving blank silently drops the tokns-app leg. |
| `INDEXNOW_KEY` | Optional | VPS | IndexNow verification key for search engine ping |
| `GEMINI_API_KEY` | Optional | VPS | Enables Gemini visual backend (Imagen 3 + Veo 2) |
| `GROK_API_KEY` | Optional | VPS | Enables Grok/xAI backend (grok-2-image + grok-imagine-video + TTS) |
| `GROK_TTS_VOICE` | Optional | VPS | Voice for Grok TTS (default: `rex`) |
| `CANVA_API_KEY` | Optional | VPS | Enables Canva template backend (Python bridge) |
| `CANVA_CLIENT_ID` | Optional | VPS | Canva Connect API client ID (OAuth 2.0) |
| `CANVA_CLIENT_SECRET` | Optional | VPS | Canva Connect API client secret |
| `CANVA_CALLBACK_URL` | Optional | VPS | Canva OAuth callback URL |
| `CANVA_MEDIA_FOLDER_ID` | Optional | VPS | Canva folder to pull designs from for media tweets |
| `YT_PIPELINE_ENABLED` | Optional | VPS | Set to `false` to leave the 6 YouTube crons dormant (this said 5 until 2026-10-09; `yt:cleanup-videos` was never counted). Default: enabled |
| `YT_TTS_PROVIDER` | Optional | VPS | YouTube narration voice: `elevenlabs` (default — Mark's clone via `ELEVENLABS_VOICE_KEY`, model `eleven_multilingual_v2`) or `grok` (Grok "Rex", needs `GROK_API_KEY`). Any other value fails the run. See [YouTube Pipeline](../products/youtube-pipeline.md). |
| `YT_ELEVENLABS_MODEL` | Optional | VPS | Mark's YouTube voice model: `eleven_v3` (default since 2026-10-08, the owner's energetic pick; no neighbour context) or `eleven_multilingual_v2` (steadier; the clone is fine-tuned for it). Anything else fails the run. |
| `YT_MIN_SCRIPT_WORDS` | Optional | VPS | Scripts with fewer spoken words are sent back to the model to be lengthened (default 380; 0 turns the rule off). |
| `YT_VISUAL_MODE` | Optional | VPS | What the daily YouTube video looks like: `presentation` (default; branded slides, one per beat) or `animated` (word-by-word animated scenes, 1920x1080 30 fps, rendered in Chromium; about 8.5 min of render for a 3-minute video on VPS4; needs `ELEVENLABS_VOICE_KEY` for forced alignment, which falls back to estimated word times per beat; a render error and, since 2026-10-10, a failed sync gate both fall back to slides). `runProductionPipeline(db, …, "animated")` overrides it for one run. VPS4 runs `animated` (since 2026-10-09 19:02 PDT; read back in the container 2026-11-16). *Until 2026-11-16 this cell said "a failed sync gate does not" and "VPS4 is still `presentation` (2026-10-09)", both stale.* The value is recorded as `yt_productions.assets.visualMode` (`animated` / `presentation` / `presentation-fallback`). `site-walker` (browser walkthrough) is also recognised; any other value takes the legacy AI-image path. See [YouTube Pipeline](../products/youtube-pipeline.md). |
| `YT_CAST_PILLARS` | Optional | VPS | **Off by default.** Content pillars whose animated daily videos get the cast: three gears with faces that react to the narration and act out each line, plus a song under the voice (from `YT_MUSIC_DIR`), ducked by it; no sound effects. Comma-separated pillar names as stored in `yt_content_strategies.pillar` (`motivation`, `crypto`, `tx_blockchain`) or `all`; unset or empty = no cast, the videos stay exactly as before. Animated mode only. A cast render that fails is rendered again without the cast (the plain animated video ships); `yt_productions.assets.cast` records what happened. Read in `animated-video.ts` (`castFor`). See [YouTube Pipeline](../products/youtube-pipeline.md#cast-and-music-bed-yt_cast_pillars-off-by-default). |
| `YT_MUSIC_DIR` | Optional | VPS | Folder of original instrumental songs for cast videos, one subfolder per pillar (`motivation/`, `crypto/`, `tx_blockchain/`); `.m4a`, `.mp3`, `.wav`, `.ogg`, `.opus`, `.flac` or `.aac`. One song per video, picked from the production id (`pickSong` in `animated-video.ts`), mixed 12 LU under the voice and ducked by it. Unset, or no song for the pillar: cast videos have the voice only. Keep it on the data volume (e.g. `/paperclip/youtube/music`), never in this public repo. Only read when `YT_CAST_PILLARS` turns the cast on. |
| `YT_ANIMATED_CHROMIUM` | Optional | VPS | Path of a Chromium executable for the animated renderer. Unset: the Playwright Chromium in the image (`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`, build 1217) is used. Read in `animated/render.ts`; also by `server/scripts/yt-animated-demo.ts`. |
| `YT_PUBLISH_PER_DAY` | Optional | VPS | Proposed YouTube slots per day, 1–5 (default 1). |
| `YT_PUBLISH_HOURS` | Optional | VPS | Local hours for those slots, comma list (default `7`). |
| `YT_PUBLISH_TZ` | Optional | VPS | IANA time zone for the slots (default `America/Los_Angeles`). |
| `YT_REQUIRE_REVIEW` | Optional | VPS | Default on: a new YouTube video enters the queue as `pending_review` and posts only after the owner approves it in the dashboard. `false` restores automatic scheduling. |
| **Video Edit** | | | |
| `VIDEO_USE_BIN` | Optional | VPS | Absolute path to the `video-use` entry script on the host. Leave unset and jobs queue but won't run (UI shows "Engine not configured"). Used by `server/src/services/video-edit/engine.ts`. |
| `VIDEO_EDIT_DATA_DIR` | Optional | VPS | Base dir for raw-input folders + outputs. Default: `/paperclip/video-edit`. |
| `ELEVENLABS_API_KEY` | Optional | VPS | ElevenLabs Scribe key — required by video-use for word-level transcription. Sign up at <https://elevenlabs.io/app/settings/api-keys>. |
| `ELEVENLABS_VOICE_KEY` | Optional | VPS | ElevenLabs key for Content Hub voice snippets (`POST /api/voice-snippets`) **and, since 2026-10-07, the YouTube pipeline's narration (Mark's clone; required while `YT_TTS_PROVIDER` is `elevenlabs`)**. **Different account from `ELEVENLABS_API_KEY`** — the Scribe key's account has none of the 5 registry voices (Mark's clone + 4 personas), so there is deliberately NO fallback between the two vars: when this is unset the endpoint answers 503 ("voice generation isn't set up yet"). Mint a scoped key (`text_to_speech` + `voices_read`) in the voice-owning account. Verify with `GET /api/voice-snippets/health` (checks every registry voice exists on the account). |
| `VOICE_SNIPPETS_DAILY_LIMIT` | Optional | VPS | Per-user daily cap on PAID voice generations (cache misses) for `POST /api/voice-snippets`; over the cap → plain-English 429. Default 200. Cached lines never count. |
| **Platform Publishing** | | | |
| `YOUTUBE_CLIENT_ID/SECRET` | Optional | VPS | YouTube Shorts auto-publishing |
| `YOUTUBE_REFRESH_TOKEN` | Optional | VPS | YouTube OAuth refresh token |
| `TIKTOK_ACCESS_TOKEN` | Optional | VPS | TikTok Content Posting API |
| `TWITTER_API_KEY/SECRET` | Optional | VPS | Twitter/X video posting |
| `TWITTER_ACCESS_TOKEN/SECRET` | Optional | VPS | Twitter/X OAuth tokens |
| `X_CLIENT_ID_CD` | Optional | VPS | X OAuth 2.0 client ID for @coherencedaddy account |
| `X_CLIENT_SECRET_CD` | Optional | VPS | X OAuth 2.0 client secret for @coherencedaddy account |
| `X_CALLBACK_URL_CD` | Optional | VPS | OAuth callback URL for coherencedaddy account |
| `INSTAGRAM_ACCESS_TOKEN` | Optional | VPS | Instagram Graph API |
| `INSTAGRAM_BUSINESS_ACCOUNT_ID` | Optional | VPS | Instagram business account |
| **Moltbook** | | | |
| `MOLTBOOK_API_KEY` | Optional | VPS | Moltbook API key |
| **Discord Bot** | | | |
| `DISCORD_TOKEN` | Yes | VPS | Discord bot token from Developer Portal |
| `DISCORD_GUILD_ID` | Yes | VPS | Discord server ID (Next.ai: `1481053410152288422`) |
| `DISCORD_TICKET_CHANNEL_ID` | Yes | VPS | #submit-a-ticket channel for ticket threads |
| `DISCORD_TICKET_LOG_CHANNEL_ID` | Yes | VPS | #ticket-logs channel for status embeds |
| `DISCORD_ANNOUNCEMENTS_CHANNEL_ID` | Optional | VPS | #moderators-updates for mod action logs |
| `DISCORD_WELCOME_CHANNEL_ID` | Optional | VPS | #welcome channel |
| `DISCORD_ROLE_MEMBER` | Optional | VPS | Auto-assigned role on join |
| `DISCORD_ROLE_MODERATOR` | Optional | VPS | Role for mod commands |
| `DISCORD_ROLE_ADMIN` | Optional | VPS | Role for admin commands |
| **Intel Engine** | | | |
| `INTEL_INGEST_KEY` | Yes | VPS | Auth for intel data ingestion |
| `COIN_GECKO_API_KEY` | Optional | VPS | CoinGecko Demo API key |
| `COSMOS_LCD_URL` | Optional | VPS | Public Cosmos Hub LCD endpoint |
| `OSMOSIS_LCD_URL` | Optional | VPS | Public Osmosis LCD endpoint |
| `TX_LCD_URL` | Optional | VPS | TX Blockchain LCD endpoint |
| `TX_VALIDATORS_URL` | Optional | VPS | Public validator-list URL for TX chain |
| `SHIELDNEST_COSMOS_MONIKER` / `_OSMOSIS_MONIKER` / `_TX_MONIKER` | Optional | VPS | Validator monikers tracked for rank-delta content |
| `GITHUB_TOKEN` | Yes | VPS | GitHub API access for intel + deployment |
| `EMBED_URL` | Yes | VPS | BGE-M3 embedding service over Tailnet (`http://100.67.128.51:8080` — VPS1 `shield-llm`). Pre-2026-05-09 value `http://147.79.78.251:8000` (VPS3) is dead. |
| `FIRECRAWL_URL` | Yes | VPS | Firecrawl over Tailnet (`http://100.67.128.51:3002` — VPS1 `shield-llm`). |
| `FIRECRAWL_API_KEY` | Yes | VPS | `self-hosted` for Tailnet self-hosted Firecrawl (`USE_DB_AUTHENTICATION=false`). |
| `EMBED_API_KEY` | Yes | VPS | Embedding service auth |
| `FIRECRAWL_EMBEDDING_API_KEY` | Yes | VPS | Firecrawl scraping API auth |
| `CRAWLEE_FALLBACK_ENABLED` | Optional | VPS | `true` to activate the Crawlee + Playwright fallback when Firecrawl `/v1/scrape` fails. Currently wired into `firecrawl-sync` only. Requires Playwright browsers installed in the runtime (`pnpm exec playwright install chromium`). Default `false`. |
| `SYNTHETIC_MONITOR_ENABLED` | Optional | VPS | `true` to enable the synthetic uptime monitor (`server/src/services/synthetic-monitor.ts`), now wired to the `monitor:synthetic-canary` cron (every 15 min, owner `nova`) — Playwright-rendered canary checks that capture JS console errors, uncaught page errors, broken images, and load time; alerts after 2 consecutive failures. Requires Playwright browsers installed in the runtime (`pnpm exec playwright install chromium`). Default `false` (registers no cron when unset). |
| `SYNTHETIC_MONITOR_URLS` | Optional | VPS | Comma-separated URLs for the synthetic canary to check when `SYNTHETIC_MONITOR_ENABLED=true`. Defaults to the key public surfaces (coherencedaddy.com + creditscore / affiliates / directory). |
| `CRON_CIRCUIT_BREAKER_THRESHOLD` | Optional | VPS | Consecutive-failure count after which the cron registry trips a job's circuit breaker (fires one `cron_stale` alert + auto-disables the job). Default `5`, floored at `1`. In-memory per process — resets on restart and on any successful run. |
| `CRON_CIRCUIT_BREAKER_ENABLED` | Optional | VPS | When `false`, the circuit breaker alerts on a crash-looping cron but does NOT auto-disable it (alert-only). Default `true` (auto-disable on). |
| `SITEMAP_CRAWL_ENABLED` | Optional | VPS | `true` to activate the sitemap deep-crawl service (`server/src/services/sitemap-crawl.ts`) — walks N same-origin pages of a target site (default 20 pages, depth 2) and returns markdown per page for competitor/partner intel. Standalone service; no consumers wired in yet. Requires Playwright browsers (`pnpm exec playwright install chromium`). Default `false`. |
| `AUDIT_DEEP_ENABLED` | Optional | VPS | `true` to enable `POST /api/audit/deep` — the premium deep-audit tier that renders pages in Playwright and captures console/page errors + broken images + an above-the-fold screenshot. Requires Playwright browsers installed (`pnpm exec playwright install chromium`). When unset the endpoint returns 503 `{ error: "deep audit disabled" }`. Default `false`. |
| `LAUNCH_MONITOR_CRAWLEE_ENABLED` | Optional | VPS | `true` to activate Crawlee-powered launch-monitor sources (`server/src/services/launch-monitor-crawlee-sources.ts`) for platforms with no usable API — currently Product Hunt discussion pages. Service-only until a follow-up PR wires it into the launch-monitor cron; setting the flag without that wiring is a no-op. Requires Playwright browsers (`pnpm exec playwright install chromium`). Default `false`. |
| `SOCIALS_BLUESKY_CRAWLEE_FALLBACK` | Optional | VPS | `true` to activate the Crawlee + Playwright fallback in `services/socials/bluesky-scrape.ts` when the `@atproto/api` SDK call fails. SDK path is always on (unauthenticated public read); this flag only gates the rendered-DOM fallback against `https://bsky.app/profile/<handle>`. Requires Playwright browsers installed in the runtime. Default `false`. |
| `BING_NEWS_KEY` | Optional | VPS | Bing News Search API v7 key for trend scanning |
| **Zernio + Brevo (socials engagement)** | | | |
| `ZERNIO_KEY_<accountId>` | Required for Zernio publish + engagement | VPS | Per-account Zernio Bearer key (mirrors IG_Auditor's `POST_KEY_<accountId>`). Keys are PER-ACCOUNT scoped — one env var per connected account; the publisher, comment-automation CRUD, webhook registration, contacts poll, and analytics ingest all resolve keys from this namespace at call time. |
| `ZERNIO_API_BASE` | Optional | VPS | Zernio API base. Default `https://zernio.com/api/v1`. |
| `ZERNIO_WEBHOOK_SECRET` | Required for Zernio webhooks | VPS | HMAC-SHA256 secret for `POST /api/zernio/webhook` (`X-Zernio-Signature` over the raw body). Fail-closed: the route 503s when unset and 401s on a bad signature. Also sent as the webhook `secret` by `POST /api/socials/zernio/webhooks/register`. |
| `BREVO_API_KEY` | Required for lead nurture sync | VPS | Brevo API key for the `socials:lead-sync` cron (captured `social_leads` with an email → Brevo contact upsert, same contract as the storefront's subscribe route). When unset the cron warns once and no-ops. |
| `BREVO_FOUNDING_LIST_ID` | Required for lead nurture sync | VPS | Brevo list id the synced leads join (founding list, id `3` in prod — verify in Brevo). |
| `BREVO_ENDPOINT` | Optional | VPS | Brevo API base. Default `https://api.brevo.com/v3`. |
| **Payments** | | | |
| `STRIPE_SECRET_KEY` | Optional | VPS | Stripe API secret key for donations + Intel API paid tier |
| `STRIPE_WEBHOOK_SECRET` | Optional | VPS | Stripe webhook signature verification |
| `STRIPE_PRICE_STARTER_BASE` / `_METERED` | Optional | VPS | Stripe price IDs for Intel Starter plan |
| `STRIPE_PRICE_PRO_BASE` / `_METERED` | Optional | VPS | Stripe price IDs for Intel Pro plan |
| `STRIPE_PRICE_ENTERPRISE_BASE` / `_METERED` | Optional | VPS | Stripe price IDs for Intel Enterprise plan |
| `STRIPE_PRICE_FEATURED` | Optional | VPS | Stripe price ID for Directory Listings Featured tier ($199/mo) |
| `STRIPE_PRICE_VERIFIED` | Optional | VPS | Stripe price ID for Directory Listings Verified tier ($499/mo) |
| `STRIPE_PRICE_BOOSTED` | Optional | VPS | Stripe price ID for Directory Listings Boosted tier ($1499/mo) |
| `STRIPE_PRICE_PARTNER_PROOF` | Optional | VPS | Stripe price ID for Partner Network Proof tier ($49/mo) |
| `STRIPE_PRICE_PARTNER_PERFORMANCE` | Optional | VPS | Stripe price ID for Partner Network Performance tier ($149/mo) |
| `STRIPE_PRICE_PARTNER_PREMIUM` | Optional | VPS | Stripe price ID for Partner Network Premium tier ($499/mo) |
| `STRIPE_WEBHOOK_SECRET_DIRECTORY` | Optional | VPS | Dedicated signing secret for Directory Listings webhook |
| `DIRECTORY_CHECKOUT_SUCCESS_URL` | Optional | VPS | Post-checkout redirect |
| `DIRECTORY_CHECKOUT_CANCEL_URL` | Optional | VPS | Abandon-checkout redirect |
| `STRIPE_PRICE_CREDITSCORE_REPORT` | Optional | VPS | Stripe price ID for CreditScore One-Time Report ($19) |
| `STRIPE_PRICE_CREDITSCORE_STARTER` | Optional | VPS | Stripe price ID for CreditScore Starter ($49/mo) |
| `STRIPE_PRICE_CREDITSCORE_GROWTH_MONTHLY` | Optional | VPS | Stripe price ID for CreditScore Growth monthly ($199/mo) |
| `STRIPE_PRICE_CREDITSCORE_GROWTH_ANNUAL` | Optional | VPS | Stripe price ID for CreditScore Growth annual ($1,188/yr) |
| `STRIPE_PRICE_CREDITSCORE_PRO` | Optional | VPS | Stripe price ID for CreditScore Pro ($499/mo) |
| `STRIPE_WEBHOOK_SECRET_CREDITSCORE` | Optional | VPS | Dedicated signing secret for CreditScore Stripe webhook |
| `CREDITSCORE_SUCCESS_URL` | Optional | VPS | Post-checkout redirect for **every** tier. Leave unset for the per-tier default under `creditscore.coherencedaddy.com/creditscore-home/`: `starter-success`, `growth-success`, else `success`, each with `?session_id={CHECKOUT_SESSION_ID}` |
| `CREDITSCORE_CANCEL_URL` | Optional | VPS | Abandon-checkout redirect (default: `https://creditscore.coherencedaddy.com/?checkout=canceled`) |
| `CREDITSCORE_CALLBACK_KEY` | Optional | VPS + coherencedaddy | HMAC shared secret for email callback from team-dashboard → storefront. If unset, emails are skipped. **University Sessions go-live (2026-06-30): REUSE the existing prod value — copy the current VPS value into the Vercel landing project; do NOT rotate casually.** It is a symmetric HMAC (td signer ↔ landing verifier) that ALSO signs unsubscribe + member-login (magic-link) tokens, so rotating invalidates every outstanding unsubscribe/login link and risks callback 400s if the two sides drift. |
| `CREDITSCORE_EMAIL_CALLBACK_URL` | Optional | VPS | Storefront endpoint that renders + sends via Brevo (default: `https://freetools.coherencedaddy.com/api/email/creditscore`) |
| `EMAIL_EVENTS_KEY` | Required for email analytics | VPS + Vercel (storefront) | HMAC shared secret for the INBOUND leg of email analytics: the storefront forwards Brevo open/click/bounce events to `POST /api/university/email-events`, signed `X-Email-Events-Signature: v1=<hex>` over the raw body. Fail-closed: the route 500s when unset and 401s on a bad signature. Pairs with coherencedaddy-landing branch `feat/email-event-analytics`. |
| `WATCHTOWER_STRIPE_PRICE_ID` | Optional | VPS | Stripe price ID for Watchtower ($49/mo). Fallback when `lookup_key=watchtower_monthly` resolution fails. |
| `STRIPE_WEBHOOK_SECRET_WATCHTOWER` | Optional | VPS | Dedicated signing secret for Watchtower Stripe webhook. Falls back to `STRIPE_WEBHOOK_SECRET`. |
| `WATCHTOWER_RETURN_URL` | Optional | VPS | Legacy single-URL knob (used as both success + cancel base when set). Prefer `WATCHTOWER_SUCCESS_URL` / `WATCHTOWER_CANCEL_URL` below. |
| `WATCHTOWER_SUCCESS_URL` | Optional | VPS | Stripe success_url base. Default: `https://app.coherencedaddy.com/dashboard` (customer portal — surfaces the new entitlement + Watchtower cross-sell shelf). |
| `WATCHTOWER_CANCEL_URL` | Optional | VPS | Stripe cancel_url base. Default: `https://coherencedaddy.com/watchtower-home` (storefront signup page — bounced visitors land back where they were). |
| `WATCHTOWER_CHECKOUT_PUBLIC_URL` | Optional | VPS | URL embedded in `/api/public/answer-check/run` rate-limit error responses. Default: `https://coherencedaddy.com/watchtower-home#pricing`. |
| `WATCHTOWER_CALLBACK_KEY` | Required for emails | VPS + Vercel (storefront) | HMAC shared secret signing `POST /api/email/watchtower` envelopes. Required for the answer-check report email + the weekly digest. If unset, both emails are no-op'd with a warning. |
| `WATCHTOWER_EMAIL_CALLBACK_URL` | Optional | VPS | Storefront endpoint that handles both `answer_check_report` and `watchtower_weekly_digest` Brevo dispatch (default: `https://freetools.coherencedaddy.com/api/email/watchtower` — 301-redirects to coherencedaddy.com). |
| **Payments — Coherent Ones University (separate Stripe account: Starwise Ventures)** | | | |
| `UNIVERSITY_STRIPE_SECRET_KEY` | Required for University in prod | VPS | Secret key for the Stripe account Coherent Ones University bills on. **Since 2026-11-13 this is the same Exegesis Ventures key as `STRIPE_SECRET_KEY`** (owner: all Coherence Daddy revenue → Exegesis). The separate variable stays so University can be split onto its own account again without code changes. Used by the University price lookup + checkout and the billing-portal session for University members. Falls back to `STRIPE_SECRET_KEY` only in development/test; in production a missing value throws. See `docs/deploy/stripe-runbook.md` §Account inventory. *(Until 2026-11-13 this said it must be the Starwise key.)* |
| `UNIVERSITY_STRIPE_PRICE_ID` | Optional | VPS | Bare Starwise price ID for the FOUNDING monthly price ($50/mo). Fallback only — University resolves by `lookup_key=university_monthly` first. Leave unset to keep the lookup_key path canonical. |
| `UNIVERSITY_ANNUAL_PRICE_ID` | Optional | VPS | Bare Starwise price ID for the FOUNDING annual price ($500/yr). Fallback only — resolves by `lookup_key=university_annual` first. |
| `UNIVERSITY_STRIPE_STANDARD_PRICE_ID` | Optional | VPS | Bare Starwise price ID for the STANDARD monthly price ($79/mo) sold once the Founding-100 cap fills. Fallback only — resolves by `lookup_key=university_monthly_standard` first. If NEITHER resolves once the cap is reached, checkout **fails closed (503)** rather than underselling — create the price before seat 100 fills. See `docs/university-founding-pricing.md`. |
| `VOICE_ADDON_PRICE_1HR` | Optional | VPS | Stripe price ID for the Rex Voice +1 hour/mo add-on ($10). Defaults to the add-on price on `acct_1TsdfKI4ork6rI44`; set it when the add-on bills on another Stripe account (owner 2026-11-12: Coherence Daddy revenue moves to the Exegesis account). Must live on the same account as `UNIVERSITY_STRIPE_SECRET_KEY`. |
| `VOICE_ADDON_PRICE_2P5HR` | Optional | VPS | Same as above for the +2.5 hours/mo add-on ($20). |
| `UNIVERSITY_ANNUAL_STANDARD_PRICE_ID` | Optional | VPS | Bare Starwise price ID for the STANDARD annual price ($790/yr — "two months free", owner-priced 2026-07-09, live as `price_1TrLvUAf8PjDIzDYhXFQbKdl`). Fallback only — resolves by `lookup_key=university_annual_standard` first. Leave unset to keep the lookup_key path canonical. |
| `UNIVERSITY_FOUNDING_CAP` | Optional (default 100) | VPS | The Founding-100 cap. **Load-bearing since the price switch**: checkout charges the founding rate while `COUNT(university_members) < cap`, the standard rate after. `0` disables the founding offer entirely. Set to `100` on VPS4 since 2026-06-20. |
| `STRIPE_WEBHOOK_SECRET_UNIVERSITY` | Optional | VPS | Dedicated signing secret for the University Stripe webhook, registered on the **Starwise** account. Falls back to `STRIPE_WEBHOOK_SECRET`, but the global is for the CD Intel endpoint — set this once the Starwise webhook exists. |
| `UNIVERSITY_SUCCESS_URL` | Optional | VPS | Stripe success_url base for University checkout. Default: `https://app.coherencedaddy.com/university`. |
| `UNIVERSITY_CANCEL_URL` | Optional | VPS | Stripe cancel_url base for University checkout. Default: `https://coherencedaddy.com/university`. |
| **Google Ads — University purchase conversion upload (all-or-nothing group: until EVERY required var is set, uploads are logged instead of sent — see `docs/deploy/google-ads-conversions.md`)** | | | |
| `GOOGLE_ADS_DEVELOPER_TOKEN` | Required for Ads upload | VPS | Google Ads API developer token (Ads UI → Tools → API Center on the MANAGER account). |
| `GOOGLE_ADS_OAUTH_CLIENT_ID` | Required for Ads upload | VPS | OAuth2 client id (Google Cloud console, same project the developer token was approved for). |
| `GOOGLE_ADS_OAUTH_CLIENT_SECRET` | Required for Ads upload | VPS | OAuth2 client secret. |
| `GOOGLE_ADS_OAUTH_REFRESH_TOKEN` | Required for Ads upload | VPS | Refresh token minted for a Google user with access to the Ads account (scope `https://www.googleapis.com/auth/adwords`). |
| `GOOGLE_ADS_CUSTOMER_ID` | Required for Ads upload | VPS | The Ads account id the conversion action lives in (dashes tolerated — `226-801-4496` and `2268014496` both work). |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | Optional | VPS | Manager (MCC) account id, only when API access is delegated through one. |
| `GOOGLE_ADS_UNIVERSITY_CONVERSION_ACTION_ID` | Required for Ads upload | VPS | Numeric id of the **University purchase** conversion action (create it as an IMPORT-type action — see the runbook). |
| `GOOGLE_ADS_API_VERSION` | Optional (default `v21`) | VPS | Google Ads REST API version segment. Bump here when Google sunsets the pinned default — no redeploy of code needed beyond the env change. |
| `UNIVERSITY_SESSION_ADMINS` | Required for Sessions admin | VPS | Comma-separated email allowlist for University **Sessions** admin actions (comma-sep, case-insensitive; read in `server/src/routes/portal.ts`, checked AFTER portal membership). Prod value set 2026-06-30 (UBIT legal read CLEARED → Sessions go-live): `nestd@pm.me,info@coherencedaddy.com`. Already present in this repo's local `.env`. **Note:** the two feature switches that turn Sessions ON — `UNIVERSITY_SESSION_UPSELL_ENABLED` and `UNIVERSITY_BRING_A_FRIEND_ENABLED` — are NOT read here; they live on the Vercel **landing** + **portal** projects and must be set to the literal string `"true"` (portal strict-compares `=== "true"`, so `"1"` works on landing but silently fails on portal; code default is OFF). |
| `OLLAMA_URL` / `OLLAMA_API_KEY` / `OLLAMA_MODEL` | Yes | VPS | Ollama Cloud endpoint (`https://ollama.com/api`, default model `gemma4:31b-cloud`). Powers the Content Agent (AEO page drafting), SEO Engine, and other content pipelines. Self-hosted fallback runs on VPS1 Tailnet `http://100.67.128.51:11434` (gemma2:2b) for agent + KG workloads. |
| `INTEL_BILLING_SUCCESS_URL` | Optional | VPS | Checkout success redirect |
| `INTEL_BILLING_CANCEL_URL` | Optional | VPS | Checkout cancel redirect |
| `ENTERPRISE_BOOKING_URL` | Optional | VPS | Cal.com or Calendly booking URL for enterprise calls |
| `VITE_ENTERPRISE_BOOKING_URL` | Optional | UI build | Same URL exposed to frontend |
| **Monitoring** | | | |
| `SITE_METRICS_KEY` | Yes | VPS + coherencedaddy | Site analytics ingestion auth |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | Optional | VPS | Email alerting via Proton Mail SMTP (`smtp.protonmail.ch:587`). `SMTP_PASS` is a 16-char Proton SMTP token, NOT the account password. Rotate when `535 5.7.8 auth failed` appears (last rotated 2026-05-09). The host-level `egress-watch` cron on VPS1+VPS4 also reads from `/etc/egress-watch.env` — keep both in sync after rotation. |
| `ALERT_EMAIL_TO` / `ALERT_EMAIL_FROM` | Optional | VPS | Alert recipient + sender (also receives new affiliate application notifications). Production: `nestd@pm.me` ← `info@coherencedaddy.com`. |
| `AFFILIATE_SUPPORT_EMAIL` | Optional | VPS | Support email shown to affiliates on pending/approved screens (default: `SMTP_USER`) |

## Content-LLM provider (instance setting, not an env var)

> Which provider serves **content generation** (Ollama vs Claude) is chosen at runtime in the admin UI — **Paperclip → Instance Settings → General → `contentLlmProvider`** (`ollama` default; optional `contentLlmModel` overrides the model for the selected provider). It is deliberately **not** env-driven. The `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` and `OLLAMA_URL` / `OLLAMA_MODEL` / `OLLAMA_API_KEY` vars above only need to be *present* so the selected provider can authenticate; `server/src/services/llm-client.ts` auto-fails-over to the other provider when the primary errors. Voice snippets (`POST /api/voice-snippets`) additionally require `ELEVENLABS_VOICE_KEY` (see the Video Edit section — different account from the Scribe key, no fallback).
