# Watchtower — Brand Mention Monitor (v1)

> The cheap, in-house alternative to Profound / Peec ($300–$1,500/mo SaaS) for tracking how AI answer engines (ChatGPT, Claude, Perplexity, Gemini, Grok) talk about a brand. v1 = the smallest thing that's useful. Not a marketing-claims product yet.

## Pricing

| Plan | Price | Cadence | Engines | Prompt cap | Surfaces |
|---|---|---|---|---|---|
| **Watchtower** | **$49 / month** recurring | Weekly | All five (chatgpt, claude, perplexity, gemini, grok) | 25 prompts (system hard-cap 50) | Weekly digest email + read-only run viewer at `/api/watchtower/runs/:id` |

Stripe price ID lives in `docs/deploy/stripe-products.md`. Frequency `daily` is reserved for a future upsell tier — no cron is wired for it in v1.

## What it does

- A **subscription** is one `(brand_name, domain, prompts[])` bundle.
- Every Monday 09:00 UTC the cron `watchtower:weekly-runs` selects every `status='active'` AND `frequency='weekly'` subscription and runs each prompt against each enabled engine.
- One row per `(prompt, engine)` lands in `watchtower_results` with: `mentioned`, `sentiment`, `excerpt`, `raw_response` (capped 8 KB), `latency_ms`.
- One `watchtower_runs` row aggregates the cycle and stores a JSONB summary used by the email digest (per-engine mention counts + top-3 excerpts). Since 2026-12-13 `byEngine[engine]` also has `failed` (cells the engine did not answer) and `engineErrors` lists each failed cell with its error class (e.g. `HTTP 429 RESOURCE_EXHAUSTED after 3 attempts`); a failed cell keeps `raw_response = ''` and `sentiment = 'unknown'` and is **not** a "not mentioned" result. The digest payload carries `engineFailures` (per engine: failed of queried + the most common reason) when any engine failed. After a per-day quota 429 the rest of that run's Gemini cells are not sent and are stored as failures ("daily quota used up earlier in this run (not sent)"; `EngineQuery.run`, one state per engine per run). Customers: `GET /runs/:id` gives each result `answered` (false = did not answer) and the CSV export has a `status` column (`answered` / `did not answer`, with `mentioned` and `sentiment` empty for a failed cell); the portal still shows a failed cell as "not mentioned" until its repo changes. The storefront digest email names the engines that did not answer in a "Did not answer this week: ..." line (coherencedaddy pull request 234, merged 2026-12-25 UTC). *(Until 2026-12-25 this said: "the portal and the storefront email still show a failed cell as "not mentioned" until their repos change.")*
- The digest's `weekStartISO` ("Week of …") is Monday 00:00 UTC of the week the run happens in (until 2026-12-22 it was the signup date, every week).
- A digest email is sent to the recipient resolved from `watchtower_subscriptions.account_id` → `customer_accounts.email`. If no account is linked, the digest is **skipped with a warning** rather than falling back to a shared ops env address — preventing cross-customer leaks. Per-row send/skip outcomes are logged with the (masked) recipient and surface in the cron summary as `skippedNoRecipient`.

## v1 detection — DO NOT use these signals for marketing claims

Two design decisions deliberately trade fidelity for shipping speed; both are flagged in code comments and have explicit v2 follow-up tasks.

### Mention detection

- **Rule:** case-insensitive substring of `brand_name` OR `domain` in the response text.
- **False positives:** common-word brand names ("Apple", "Notion", "Vercel") fire on incidental mentions in code blocks, URLs, fictional examples.
- **False negatives:** paraphrased mentions ("the company that makes the design tool"), pronoun-only references after the first sentence.

**v2 plan:** small Haiku one-shot classifier (`is the response talking about $brand? yes/no/maybe`) — cost is negligible at the volumes we operate at and removes most false positives.

### Sentiment

- **Rule:** keyword bag, read only from the sentences or lines that contain the matched brand name (or the domain, when the name is absent). A sentence ends at `.`, `!` or `?` followed by a space; a new line also splits.
  - `positive` if one of them contains any of `recommend, best, great, leading`
  - else `negative` if one of them contains any of `avoid, bad, poor, scam`
  - else `neutral`. No answer (engine failure or blank answer) = `unknown`.
  - *(Until 2026-12-25 the words were matched anywhere in the response; this said: "`positive` if response contains brand AND any of `recommend, best, great, leading`", and the same for `negative`.)*
- **Known limit:** a word outside the brand's own sentence or line reads `neutral`. That includes text after an abbreviation ("Acme Inc. is highly recommended.", brand "Acme") and a list lead-in ("We recommend:" on the line above the brand).
- **Why this is bad:** any AI-style "you might want to avoid Acme if Y" trips negative; "Stripe is the leading processor" trips positive even when paraphrasing third-party copy.

**v2 plan:** classifier prompt that returns `{positive | neutral | negative}` against the surrounding ±200 chars of the brand mention.

## Prompt cap rationale

- **Default 25** prompts/subscription. Most operators don't have more than ~10 distinct buyer-intent queries; 25 is the SaaS-norm sweet spot.
- **Hard ceiling 50.** Enforced in `services/watchtower-monitor.ts` (`HARD_PROMPT_CEILING`). Per `CLAUDE.md` cost protection — a runaway prompt list at 50 × 5 engines = 250 LLM calls per subscription per run; at the math below that's still under $0.05/run, but we want the budget brake to be deliberate.
- **Checkout size limit (2026-12-25).** The paid checkout carries the prompts to the webhook as JSON in Stripe metadata, split over `prompts`, `prompts_2`, ... at most 490 characters each (Stripe caps a value at 500; `services/watchtower-metadata.ts`), and the webhook joins them. `POST /api/watchtower/checkout` refuses with a 400 when the whole JSON is longer than 4900 characters (`PROMPTS_TOTAL_MAX`); the signup form shows the message. `groundTruth` is split the same way (`ground_truth`, `ground_truth_2`, ...) and cut at 1500 characters (`GROUND_TRUTH_MAX`). `competitors` stays in one value (490 characters at most). *(Until 2026-12-25 this said: "The paid checkout carries the prompts to the webhook as JSON in one Stripe metadata value ... refuses with a 400 when that JSON is longer than 490 characters (`PROMPTS_METADATA_MAX`, roughly 8 short prompts)"; `ground_truth` was then cut at 490. Until 2026-12-13 the route cut the prompts JSON at 490 characters, the cut JSON failed to parse, and the webhook created the subscription with zero prompts and no error.)* More prompts can be added after subscribing (`PATCH /api/watchtower/subscriptions/:id/prompts`). *(Until 2026-12-22 competitors typed on the paid form were not read by the checkout route.)*
- **Competitors (2026-12-22, migration 0159).** Checkout takes `competitors`: at most 5 names of 80 characters, trimmed, repeats dropped (`400` otherwise), stored on `watchtower_subscriptions.competitors`. Each run counts the answers that contain each name (the same substring rule as the brand, but with no domain match) and the digest carries `competitors: [{ name, mentions }]`; the key is absent when none were named. Not included: competitor sentiment or excerpts, the portal run viewer, editing the list after checkout, and subscriptions bought before this change.

## Checkout rules (`POST /api/watchtower/checkout`)

- With `WATCHTOWER_ENABLED` not `"true"` (the switch that starts the weekly job) the route answers `503 { "error": "Watchtower sign-up is not open right now. You have not been charged." }` and creates no Stripe session (2026-12-22; before, it sold the plan anyway).
- The owner gets an immediate `watchtower_run_failed` alert when a subscriber's weekly run fails, the digest is not accepted by the storefront, or there is no address to send to; and one when the whole cycle throws.
- The owner also gets `watchtower_engine_skipped` at the start of a weekly cycle that has at least one active weekly subscription and at least one of the five engines without an API key; it names those engines (2026-12-25). Manual and test runs do not send it.
- `returnUrl` (optional, legacy) is honoured only when it is an `https` address on `coherencedaddy.com` or a subdomain of it; anything else is ignored and the default addresses are used (2026-12-22).

## Welcome email

When the Stripe webhook first creates a subscription (not on a replayed event), the backend posts `kind: "watchtower_welcome"` to the storefront email callback with `messageId: "watchtower-welcome:<subscriptionId>"` and `data: { brand, domain, promptCount, competitors, firstDigestISO, dashboardUrl, manageSubscriptionUrl }` (2026-12-22). The template belongs to the storefront; until it handles this kind it answers 400 and the send is only logged.

## Cost per run (default 25 prompts × 5 engines = 125 calls)

Order-of-magnitude estimates at v1 model choices and ~600 max output tokens. Treat as ceiling — most prompts return less.

| Engine | Model | Per-call ~cost | 25 prompts/week | Notes |
|---|---|---|---|---|
| ChatGPT | gpt-4o-mini | ~$0.0003 | ~$0.0075 | Cheapest of the five for billed tiers |
| Claude | claude-haiku-4-5 | ~$0.001 | ~$0.025 | Override via `WATCHTOWER_CLAUDE_MODEL` if quality needs Sonnet |
| Perplexity | sonar | ~$0.001 | ~$0.025 | Includes citation overhead |
| Gemini | gemini-3.5-flash-lite | ~$0.00015 | ~$0.004 | Skipped if `WATCHTOWER_GEMINI_API_KEY` unset. Cost cells are the old 2.0-flash estimate, not re-measured. gemini-2.5-flash was shut down 2026-12-01 (Google routes it to 3.5-flash-lite) |
| Grok | grok-2-1212 | ~$0.006 | ~$0.15 | xAI; OpenAI-compatible API — dominates per-run cost |
| **Total / week** | | | **≈ $0.21** | |
| **Total / month** | | | **≈ $0.85** | |

**Margin on $49 retail:** ~98%. Even with 10× actual token usage we stay >80% gross margin, which is why this product exists.

## Env vars (which engines are gated on what)

All engine keys are **product-scoped with the `WATCHTOWER_` prefix** so credentials don't leak between products (Codex Local, content agents, etc. that read the un-prefixed names are independent — give Watchtower its own accounts).

| Var | Required for | If missing |
|---|---|---|
| `WATCHTOWER_OPENAI_API_KEY` | ChatGPT engine | Adapter `enabled()` returns false → engine skipped, single warning log per run |
| `WATCHTOWER_ANTHROPIC_API_KEY` | Claude engine | Same skip-with-warning behavior |
| `WATCHTOWER_PERPLEXITY_API_KEY` | Perplexity engine | Same |
| `WATCHTOWER_GEMINI_API_KEY` | Gemini engine | Same — explicitly mandated to skip-not-crash by the spec |
| `WATCHTOWER_GROK_API_KEY` | Grok engine | Same skip-with-warning behavior |
| `WATCHTOWER_CLAUDE_MODEL` | optional override | defaults to `claude-haiku-4-5` |
| `WATCHTOWER_GEMINI_MODEL` | optional override | defaults to `gemini-3.5-flash-lite` |
| `WATCHTOWER_GEMINI_MIN_INTERVAL_MS` | optional | spacing between Gemini calls in weekly/manual runs, default `6500` (the key's per-minute quota); `0` = no spacing. The public answer-check is never spaced or retried |
| `WATCHTOWER_MANUAL_RUN_WAIT_MS` | optional | how long "Run now" waits for its run before answering `202 {status: "running"}`, default `20000` |
| `WATCHTOWER_CALLBACK_KEY` | digest email HMAC | digest send is no-op'd with a warning |
| `WATCHTOWER_EMAIL_CALLBACK_URL` | storefront receiver override | falls back to `https://freetools.coherencedaddy.com/api/email/watchtower` |
| `WATCHTOWER_DIGEST_EMAIL` | (deprecated — no longer read) | n/a — recipient is now resolved per row via `customer_accounts.email` |
| `INTERNAL_API_TOKEN` | `/runs/:id/trigger-test` route | route returns 503 |

If **all five** engine keys are missing, `runSubscription()` throws `no engines enabled` — the cron's per-subscription error capture turns this into a logged error per row, not a process crash.

## API surface

Mounted at `/api/watchtower` by `app.ts`. Subscription CRUD lives with the portal/Stripe webhook path; the reads + the manual-run trigger live here.

| Route | Purpose |
|---|---|
| `GET /subscriptions/:id` | Subscription row + last 4 runs (summary only). Board actor OR owning portal session. |
| `GET /runs/:id` | One run + every per-result row; each row has `answered` (false = the engine did not answer: show "did not answer", not "not mentioned"). Same auth as above. |
| `POST /subscriptions/:id/runs/manual` | Customer-facing "Run now". Same auth as the GETs. Non-board callers are rate-limited by `checkManualRunCaps` — **1 / 24h + 5 / 30d per subscription, 50 / hour global**, runs in progress included — and get `429` with `error` ∈ {`manual_run_in_progress`, `manual_run_daily_cap`, `manual_run_monthly_cap`, `manual_runs_global_cap`} + a `Retry-After` header. One manual run per subscription at a time, board included (`manual_run_in_progress`). Waits up to `WATCHTOWER_MANUAL_RUN_WAIT_MS` (20 s): a run done by then answers 200 `{ok, runId, mentionCount, totalPrompts}`, a longer one answers `202 {ok: true, status: "running"}` and finishes on its own. Records the run with `trigger='manual'`. Board actors bypass the caps. |
| `GET /subscriptions/:id/results.csv` | Every result of every run as CSV (`routes/watchtower-export.ts`; same auth): `run_at,run_id,trigger,prompt,engine,status,mentioned,sentiment,excerpt,latency_ms`. `status` is `answered` or `did not answer`; a cell the engine did not answer leaves `mentioned` and `sentiment` empty. No `raw_response`. |
| `POST /runs/:id/trigger-test` | INTERNAL — runs the subscription whose id is in the path. Gated on `X-Internal-Token` header matching `INTERNAL_API_TOKEN` env. Dev/QA helper. Records the run with `trigger='test'`. |

The `watchtower_runs.trigger` column (`cron` \| `manual` \| `test`, migration 0113) is what lets the limiter count manual runs without the weekly cron consuming a customer's quota. `runSubscription` only writes its run row after the engine fan-out, which takes about a minute to several since Gemini calls are spaced, so manual runs in progress are held in-process (`startManualRun` / `finishManualRun`, one server process in production) and counted too. *(Until 2026-12-13 this said: "two clicks inside that ~20s window can both pass — worst case one extra paid run".)* A server restart drops a run in progress and its slot together; precise cross-process enforcement (Redis counter) is still deferred per the audit V2 spec.

## Free-tool wedge (`/api/public/answer-check/*`)

Funnel-top single-prompt brand-mention check. Lives at
`coherencedaddy.com/tools/answer-check` (storefront) → proxies via
`vercel.json` rewrite to team-dashboard's public, unauthenticated routes.
No subscription required. Each visitor's run is persisted to a new
`answer_check_runs` table; email + upsell-click attribution flow into the
same row.

| Route | Purpose | Rate limit |
|---|---|---|
| `POST /run` | Run one prompt across all enabled engines, persist a row, return per-engine results | 5 per IP per 24h (in-memory bucket, identical pattern to `/api/public/audit`) |
| `POST /email` | Attach an email to an existing run + dispatch the HTML report via the storefront Resend template `answer_check_report`. `emailed_at` is set only after the storefront accepts it; otherwise `502 { "error": "We could not send the email just now. Please try again." }` and the same run can be retried (2026-12-22; before, a failed send answered `ok` and could never be retried) | global only |
| `POST /click` | Stamp `upsell_clicked_at` on the run row when the visitor clicks the $49 Watchtower CTA | global only |

Reuses the engine adapters and `detectMention()` directly via the new
`runPromptOneShot()` export in `services/watchtower-monitor.ts`. Cost per
free-tool call is ~$0.007–0.008 (one prompt × five engines), and the IP
rate limit caps daily exposure per visitor at ~$0.01.

The keyword-targeted public surface for the paid product lives at
`coherencedaddy.com/watchtower` (signup form + Stripe checkout
handoff + competitor comparison table). The upgrade link in the report email
and on the 429 reply is `WATCHTOWER_CHECKOUT_PUBLIC_URL`, default
`https://coherencedaddy.com/watchtower` (until 2026-12-22 the default was
`/watchtower-home#pricing`, a 404; report emails already sent still carry it). Both pages were sized against
the May 2026 SERP/competitor research (see commit message of the wedge
PR for the source list).

## Files

- Migrations: `packages/db/src/migrations/0109_watchtower.sql`,
  `packages/db/src/migrations/0111_watchtower_stripe_columns.sql`,
  `packages/db/src/migrations/0112_answer_check.sql`
- Drizzle schema: `packages/db/src/schema/watchtower.ts`,
  `packages/db/src/schema/answer_check.ts`
- Service: `server/src/services/watchtower-monitor.ts`
  (exports `runPromptOneShot()` + `runSubscription()`)
- Free-tool service: `server/src/services/answer-check.ts`
- Engine adapters: `server/src/services/watchtower-engines/*.ts`
- Cron: `server/src/services/watchtower-cron.ts`
- Read-only routes: `server/src/routes/watchtower.ts`
- Checkout + webhook: `server/src/routes/watchtower-checkout.ts`
- Long Stripe metadata values (split and join): `server/src/services/watchtower-metadata.ts`
- Free-tool routes: `server/src/routes/answer-check.ts`
- Stripe handlers: `server/src/services/watchtower-stripe-handler.ts`
- Email callback: `server/src/services/watchtower-email-callback.ts`
  (kinds: `watchtower_weekly_digest`, `answer_check_report`, `watchtower_welcome`)
- Storefront pages (separate repo `coherencedaddy-landing`):
  - `app/tools/answer-check/page.tsx` + `components/tools/AnswerCheckTool.tsx` — free single-prompt wedge tool (kept under /tools because it IS a free utility)
  - `app/watchtower/page.tsx` + `components/tools/WatchtowerSignup.tsx` — paid product landing + signup form (canonical surface)
  - `app/api/email/watchtower/route.ts`, `lib/watchtower-email.ts`
- Tests: `server/src/__tests__/watchtower-monitor.test.ts`,
  `watchtower-engines.test.ts`, `watchtower-stripe-handler.test.ts`

## Open follow-ups (post-v1)

1. v2 mention detection (Haiku one-shot classifier).
2. v2 sentiment classifier.
3. Daily-frequency cron (currently the schema accepts `'daily'` but no cron is wired).
4. Storefront-side `/api/email/watchtower` Resend template (mirrors `lib/creditscore-email.ts`).
5. Portal CRUD + dashboard read view (Worker A).
6. Structure diagram update — register the watchtower service in `ui/src/pages/Structure.tsx` `DEFAULT_DIAGRAM`.

## Changelog

- **2026-12-25** — **Paid-service check fixes.** Checkout splits long prompts (up to 4900 characters of JSON)
  and `groundTruth` (up to 1500) over several Stripe metadata values; sentiment is read only from the
  sentences or lines that name the brand; a weekly cycle with an engine that has no API key alerts the
  owner (`watchtower_engine_skipped`).
- **2026-12-13** — **"Did not answer" + follow-ups** (`fix/cd-followups-1213`, stacks on #234). Run API
  `answered` per result; CSV `status` column (failed cell: `did not answer`, mentioned/sentiment empty);
  after a per-day Gemini quota the run's other Gemini cells are not sent (still failures); "Run now"
  counts runs in progress toward the caps (`manual_run_in_progress`) and answers 202 `running` after
  `WATCHTOWER_MANUAL_RUN_WAIT_MS`. Portal (app-coherencedaddy-portal `run-accordion.tsx`,
  `engine-grid.tsx`) and storefront email (coherencedaddy-landing `lib/watchtower-email.ts`) changes are
  still needed for customers to SEE "did not answer". *(2026-12-25: the storefront email part merged in
  coherencedaddy pull request 234; the portal part was not checked.)*
- **2026-12-13** — Checkout refuses prompts too long for Stripe metadata (was: cut, then zero prompts
  stored), and answers `checkoutUrl` as well as `url`: the storefront signup form
  (coherencedaddy-landing `components/tools/WatchtowerSignup.tsx`) reads `json.checkoutUrl`.
- **2026-12-13** — **Gemini blanks fixed** (`fix/watchtower-gemini-1213`). Production had 121 of 164
  Gemini cells blank over 30 days; every blank was an HTTP 429 RESOURCE_EXHAUSTED (per-minute quota hit
  by ~40 calls in a minute), a 503 UNAVAILABLE or a 30 s timeout, and `runSubscription` dropped the
  adapter's error. Now: Gemini calls in a run are spaced and retried (bounded, honours Google's retry
  delay, no retry on a per-day quota), the default model is `gemini-3.5-flash-lite`, a 200 without text
  is a failure with its reason, and failures are stored in the run summary (`failed`, `engineErrors`) and
  the digest payload (`engineFailures`). The storefront digest template renders `engineFailures` as a
  "Did not answer this week: ..." line since coherencedaddy pull request 234, merged 2026-12-25 UTC *(until
  2026-12-25 this said: "The storefront digest template does not render `engineFailures` yet
  (coherencedaddy-landing follow-up)")*, and the portal still shows a failed cell as
  "Not mentioned" (app-coherencedaddy-portal follow-up: use the run API's `answered`, or an empty
  `rawResponse`; *until the follow-up entry above this said "treat `sentiment = 'unknown'` as no answer",
  which would also mark answered cells that do not name the brand*).
- **2026-10-11** — **Four comped ecosystem subscriptions** (owner: "put them on the watchtower
  for free"): Starwise Ventures, Exegesis Ventures, Mark Joseph Jr Co, Upright Prospects. Seeded by
  `server/scripts/seed-ecosystem-partners-2026-10-11.ts` (dry run by default, `--apply` to write,
  idempotent per domain): status `active`, plan `watchtower_monthly`, weekly, no Stripe ids (the
  same shape as the Rogue Defender subscription, comped since 2026-06-01), prompt version 1 minted
  the way the webhook does, digests to each brand's info@ inbox. The prompts are discovery
  questions that never name the brand: detection is brand-name/domain substring, so a question
  naming the brand would count the engine echoing it. A comped subscription is one with
  `stripe_subscription_id IS NULL`; nothing bills it and the Stripe webhooks never touch it.
- **2026-07-13** — **Price change $29 → $49/mo** (owner decision). New Stripe
  Price `price_1TseofQvkbvTR7OgrYdGUBNL` created on `prod_UUNfgdeWldCIQS`
  with `lookup_key=watchtower_monthly`
  transferred from the original $29 price (`price_1TVOu6QvkbvTR7Og3xrx0GsG`,
  now archived). Zero subscriptions existed on the old price at flip time, so
  no grandfathering was needed. Checkout resolves by lookup_key at request
  time — no backend deploy required. Storefront copy updated in the same
  session (incl. removing the "only $29 tier with Grok" positioning and the
  price-floor promise on `/watchtower-home`). See `docs/deploy/stripe-products.md`
  for the new price ID.
- **2026-05-15** — Weekly digest email — Stream F (partial) of the
  Watchtower portal audit. Payload contract gained `dashboardUrl`
  (UTM-tagged deep-link to `${PORTAL_BASE_URL}/watchtower?run=<id>`,
  `utm_source=watchtower-digest`, `utm_medium=email`,
  `utm_campaign=weekly-digest`) and `manageSubscriptionUrl`
  (`${PORTAL_BASE_URL}/billing?…utm_campaign=manage-subscription`).
  URL builders read `PORTAL_BASE_URL` (matches `customer-portal.ts`)
  with `https://app.coherencedaddy.com` fallback so the cron never
  crashes on a missing env. Storefront template (`coherencedaddy-landing
  /lib/watchtower-email.ts`) now renders both CTAs plus a full
  plain-text body alongside the existing HTML (deliverability +
  a11y win). **Deferred to Agent E**: the "prompt set changed since
  last run" inline notice, which depends on the
  `watchtower_prompt_versions` table (PR pending). A TODO marker in
  `watchtower-email-callback.ts` points to it.
- **2026-05-14** — Phase 2: customer-facing "Run now". New `POST /api/watchtower/subscriptions/:id/runs/manual` route + `watchtower_runs.trigger` column (`cron`\|`manual`\|`test`, migration 0113). `checkManualRunCaps` (in `watchtower-monitor.ts`) enforces 1/24h + 5/30d per subscription and 50/hour global, all DB-counted (no Redis in this repo); board actors bypass. `runSubscription` now takes a `trigger` opt — the weekly cron stays `cron`, `/trigger-test` records `test`. Tests in `__tests__/watchtower-manual-run.test.ts`. Portal "Run now" button is a follow-up in `app-coherencedaddy-portal`.
- **2026-05-11** — Added Grok (xAI) as the 5th engine. New adapter `server/src/services/watchtower-engines/grok.ts` (model `grok-2-1212`, env `WATCHTOWER_GROK_API_KEY`). Engine env vars in the same batch were renamed to the `WATCHTOWER_` namespace (e.g. `OPENAI_API_KEY` → `WATCHTOWER_OPENAI_API_KEY`) so Watchtower credentials are isolated from Codex Local / content-agent / visual-backend keys. Cost per sub/mo: $0.25 → $0.85 (margin 99% → 97%, still healthy).
- **2026-05-09** — ✅ Live Stripe Product + Price created on Coherence
  Daddy account `acct_1TJQywQvkbvTR7Og`:
  `prod_UUNfgdeWldCIQS` / `price_1TVOu6QvkbvTR7Og3xrx0GsG` (lookup_key
  `watchtower_monthly`, $29.00/mo USD). Backend resolves by lookup_key
  automatically — no env var update required. First-dollar revenue
  path is now unblocked; flipping `WATCHTOWER_ENABLED=true` is the
  remaining gate.
- **2026-05-09** — Post-checkout flow points at the customer portal
  (`app.coherencedaddy.com/dashboard`) instead of the storefront, so the
  new entitlement renders inside the portal's Active Entitlements card
  AND the visitor sees the Watchtower cross-sell shelf (CreditScore
  Growth $149/mo, 100 Agents $199/mo, Wikidata + Crunchbase entity
  service $499 one-time). New env vars `WATCHTOWER_SUCCESS_URL` and
  `WATCHTOWER_CANCEL_URL` override per-side; legacy `WATCHTOWER_RETURN_URL`
  still works as a unified fallback.
- **2026-05-09** — Free-tool wedge shipped. Migration 0112 (`answer_check_runs`).
  New `runPromptOneShot()` kernel extracted from `runSubscription()` (no DB
  required). New `POST /api/public/answer-check/{run,email,click}` routes
  with 5-per-IP-per-day rate limit. Storefront pages
  `/tools/answer-check` (free single-prompt check) and `/watchtower-home`
  (signup + Stripe checkout handoff + competitor comparison table; promoted
  out of `/tools/*` after launch) shipped to `coherencedaddy-landing`. Email callback extended with
  `answer_check_report` kind; storefront handler at
  `/api/email/watchtower` mounts both digest and answer-check templates
  via shared HMAC. Built off May 2026 SERP/competitor research:
  Profound $99 ChatGPT-only, Otterly Lite $29 with Gemini paywall,
  Watchtower $29 with all 5 engines × 25 prompts is the genuinely
  uncontested slot.
- **2026-05-09** — Per-account digest recipient: replaced shared `WATCHTOWER_DIGEST_EMAIL` broadcast with a `account_id → customer_accounts.email` join. Subscriptions without a linked account are skipped (logged + counted in cron summary as `skippedNoRecipient`) rather than falling back to ops, to prevent cross-customer leaks.
- **2026-05-09** — v1 initial. Migration 0109, 4 engine adapters, weekly cron, read-only API.
- **2026-05-09** — Stripe checkout + webhook + provisioning. Migration 0111
  (adds `stripe_customer_id`, `plan`, `email`; loosens status CHECK to allow
  `past_due`). New `POST /api/watchtower/checkout` route (lookup_key + env
  fallback price resolution) and `POST /api/watchtower/webhook` handler
  covering `checkout.session.completed`,
  `customer.subscription.updated`, and `customer.subscription.deleted`.
  All handlers idempotent. Customer-account-linker is chained on checkout
  so portal-auth can later resolve the customer.
