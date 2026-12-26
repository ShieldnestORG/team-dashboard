# CLAUDE.md — Team Dashboard

## Repo Identity
This repo is the internal admin control plane for the Coherence Daddy ecosystem. It manages AI agents, intel pipelines, operational dashboards, and authenticated admin workflows.
**Not public-facing.** Requires authentication.

Primary Company:
- **Coherence Daddy**
- `TEAM_DASHBOARD_COMPANY_ID=8365d8c2-ea73-4c04-af78-a7db3ee7ecd4`

## Critical Rules

### One Writer Per Branch
**Never run multiple agent sessions editing the same branch simultaneously.**
Use feature branches or worktrees for parallel work. See: [Branch & Session Safety](docs/guides/branch-safety.md)

### Feature Branch Requirements
Any new backend service, route, or DB migration must be done on a feature branch.

**Permitted exceptions:**
- **2026-04-22 — commit `676f29d2`** (PRD 1 CreditScore cutover): pushed directly to `master` with explicit user authorization. Typechecks clean on both server and UI before push. Two migrations applied to prod Neon, Stripe webhook endpoint created, VPS1 redeployed same session. Noted here so the rule stays in force for future PRs — re-request explicit authorization before bypassing again.

### Verify Before Merge
Always run these commands and confirm zero errors before merging or pushing to master:
```bash
npx tsc --noEmit --project server/tsconfig.json
cd ui && npx tsc --noEmit
```

### Git Hygiene
- Stage specific files only. Do not use `git add -A`.
- Cast `req.params.*` as `string` in Express routes.
- Never interpolate a JS array into `= ANY(${arr})` — it renders `ANY(($1,$2))` → Postgres `malformed array literal`. Use drizzle `inArray()` or `= ANY(ARRAY[...]::text[])`. See [PG array-binding footgun](docs/guides/pg-array-binding-footgun.md).
- Production's database (Neon us-east-1) is 55 ms from VPS4, and every drizzle query with parameters costs two round trips (~110 ms), so a request's time is the number of queries it waits for one after another. Put independent queries in one `Promise.all`, never make a request wait for a bookkeeping write (`lastUsedAt`), and prefer one query to lookup-then-query. See [DB round trips](docs/guides/db-round-trips.md) (measured 2026-10-21).

## GitHub Identity Map

Three GitHub accounts/orgs operate across this ecosystem. Be deliberate about which one a new repo belongs in:

| Identity | Type | Used for |
|---|---|---|
| **`ShieldNEST`** (HEAD_DEV, `nestd@pm.me`) | Personal user | Active dev account; owns no repos directly — admin in both orgs below |
| **`ShieldnestORG`** | Org (private + public mix) | All ecosystem **infrastructure** repos: `coherencedaddy` (storefront; cloned locally as `coherencedaddy-landing`), `team-dashboard` (this repo), `shieldnest_landing_page`, `tokns.fi_landing_page`, `tokns` (app.tokns.fi), validator scripts |
| **`Coherence-Daddy`** | Org (public) | Public-facing **share-ready content** repos meant to be discovered, starred, and forked: tutorials, copy-paste prompts, demo code. First repo: [`use-ollama-to-enhance-claude`](https://github.com/Coherence-Daddy/use-ollama-to-enhance-claude) (launched 2026-04-25). |

**Decision rule for a new repo:** infrastructure / private / proprietary → `ShieldnestORG`. Tutorial / hero asset / something we *want* random builders on Twitter to fork → `Coherence-Daddy`.

## Ownership Matrix

This repo is the engine room for a two-repo system. The public storefront
(`coherencedaddy-landing`) is the front door. Canonical boundary:
[docs/OWNERSHIP.md](docs/OWNERSHIP.md).

**Owned here (team-dashboard):**
- Product pricing + plan definitions (`*_plans` tables)
- Subscription state (`*_subscriptions` tables)
- Stripe checkout session creation + Stripe webhooks (all products)
- Entitlement resolution (`bundle-entitlements.ts`)
- Product fulfillment crons (rescans, agent runs, report mailing)

**Owned in coherencedaddy-landing:**
- Public storefront UI (pricing pages, CTAs, report viewer)
- Free audit SSE stream (browser-side)
- Resend email templates (team-dashboard invokes via callback; do not duplicate)

When adding a new product: add tables + service + routes here, then expose a
`/plans` + `/checkout` + `/webhook` + `/entitlement` surface for the storefront
to call via its `vercel.json` rewrites. Never re-fork pricing or webhook logic
in the storefront.

## Documentation Rules
Documentation must be updated whenever code structure or behavior changes.
- Update relevant docs in `docs/`
- Remove stale references
- Verify accuracy during final review

## Structure Diagram Rules
Any structural change must update the company structure diagram.
- **Triggers**: New/removed backend services, routes, cron jobs, or plugin restructuring.
- **Source of truth**: `docs/architecture/company-structure.mmd`. Edit it, push, and redeploy — the server auto-syncs it to the DB at boot (no API call, no SQL). `DEFAULT_DIAGRAM` in `ui/src/pages/Structure.tsx` is a Vite `?raw` import of that same file, so there is no separate fallback to hand-maintain.
- **Also**: include a dated changelog summary. The `PUT /api/.../structure` endpoint is a legacy/emergency manual override only.
- See: [Structure Diagram Policy](docs/architecture/structure-diagram-policy.md)

## Pre-deploy (mandatory)
**Always run `./scripts/predeploy.sh` first**, or `dig +short api.coherencedaddy.com` and confirm `31.220.61.14`. Team-dashboard runs on **VPS4 (`.14`)**, not VPS1 (`.12`). See [VPS Cheat Sheet](docs/deploy/vps-cheat-sheet.md) for the full domain → VPS map and the trap log. A 2026-05-09 deploy lost ~30 min by SSHing to the wrong VPS — the predeploy script exists to make this impossible to repeat.

## Build & Run
```bash
# UI dev server (port 5173)
cd ui && npm run dev

# Backend
npm run dev

# Build
cd ui && npm run build
```

## Deployment Summary
Production is split across Vercel (frontend) and VPS4 (backend + admin + the Postgres database, a `db` service in the same compose project since 2026-11-03). *(Until 2026-11-03 this line said "…, VPS (backend + admin), and Neon (DB)".)* Neon still holds shieldnest.org's `blog_posts`, so it is **not** to be deleted yet.
- See: [Production Deployment](docs/deploy/production.md)
- See: [Environment Variables](docs/deploy/env-vars.md)

## Reference Docs
- [System Overview](docs/architecture/system-overview.md) — Ecosystem and core systems.
- [Prices](docs/PRICING.md) — Every product and plan, generated from `packages/shared/src/pricing-catalog.json` (its public cut is served at `/api/pricing/catalog`). Do not hand-edit.
- [Change a price](docs/guides/change-a-price.md) — The one checklist. **Read before changing any price or sold limit.** `pnpm check:prices` fails on a stale PRICING.md or a new hand-typed price.
- [Org Structure](docs/architecture/org-structure.md) — 508(c)(1)(A) governance → ShieldNest → ventures → storefronts flow chart; Hostinger WooCommerce shop detail.
- [Project Structure](docs/architecture/project-structure.md) — Directory map and key files.
- [Cron Inventory](docs/operations/cron-inventory.md) — Scheduled jobs and ownership.
- [Alerting Policy](docs/operations/alerting-policy.md) — Immediate-vs-weekly severity routing (`alert_events` + Sunday recap), egress-watch thresholds. **Read before adding any `sendAlert` call or ops email.**
- [Email look](docs/ux/email-look.md) — House look for every Coherence Daddy email this repo sends (ported from coherencedaddy-landing `emails/theme.ts`): `server/src/services/email-theme.ts`, the customer vs owner frames, unsubscribe + postal address, plain-text part, sender inventory. **Read before adding or changing any email template or `sendAlert` mail body.**
- [Key Files Reference](docs/operations/key-files.md) — Critical file mapping.
- [Branch Safety](docs/guides/branch-safety.md) — Concurrent session rules.
- [Test Isolation](docs/guides/test-isolation.md) — macOS port-steal race; never `request(bare app)` in server tests, use `useLocalServer()`.
- [VPS Cheat Sheet](docs/deploy/vps-cheat-sheet.md) — **One-page. Read before any SSH or deploy.** Which VPS does what + the pre-deploy `dig` check.
- [Production Guide](docs/deploy/production.md) — VPS and Docker cleanup.
- [Environment Variables](docs/deploy/env-vars.md) — Full variable reference.
- [Stripe Runbook](docs/deploy/stripe-runbook.md) — Account inventory, full webhook + product audit, two-account gotcha, standard ops (add product, add webhook, rotate key). **Read before any Stripe operation.**
- [Stripe Products](docs/deploy/stripe-products.md) — Per-product spec (price IDs, webhook events, fulfillment behavior).
- [Structure Diagram Policy](docs/architecture/structure-diagram-policy.md) — Mermaid maintenance.
- [Blog Distribution](docs/products/blog-distribution.md) — Target surfaces, cron → target map, current wiring status.
- [Design System](docs/ux/design-system.md) — v1 rulebook for the admin UI under `ui/src` (black-and-coral, dark first, roomier, rounded, five status colours): tokens, layout rules, component catalog, working rules, drift list with file:line, rollout order and work items W1-W4 (including the `--radius-lg`/`--radius-xl` = 0 trap). **Read before any UI change.**
- [Socials Hub](docs/products/socials-hub.md) — Unified `/socials` view: account registry + automation mirror + release calendar.
- [Funnel Library](docs/products/funnels-library.md) — Standing library of comment→DM funnel drafts per Zernio-capable account; AI drafts, an admin approves/arms, keeps every account at ≥5 "ready" funnels.
- [Shop Sharers](docs/products/shop-sharers.md) — Email capture on shop.coherencedaddy.com → referral code + QR + shareable link + opt-in affiliate approval queue.
- [Tutorials Hub](docs/products/tutorials-hub.md) — `coherencedaddy.com/tutorials/<slug>` content surface: registry, subdirectory-vs-subdomain decision, add-a-tutorial checklist, AdSense behavior.
- [Launch Monitor](docs/products/launch-monitor.md) — HN/Reddit/dev.to launch-post comment poller + Haiku pattern classifier + human-in-the-loop reply queue at `/socials/launch-monitor`.
- [Video Edit](docs/products/video-edit.md) — Sibling to the YouTube synth pipeline. Edits **real footage** via browser-use/video-use at `/video-edit`. Backend + UI shipped; engine integration pending `VIDEO_USE_BIN`. Automation TODO list lives in this doc.
- [YouTube Pipeline](docs/products/youtube-pipeline.md) — Daily Coherence Daddy videos on VPS4: one beat = one slide = one voice clip (timing measured, never estimated), Mark's ElevenLabs clone on `eleven_v3` (owner's pick), script v2 (rule checker + repair, owner's topic mix, 1/day slots, archive), owner-approval queue status `pending_review`, sync gate. Measurements, decisions and open items live there.
- [YouTube Area UX Spec](docs/ux/youtube-area-spec.md) — One YouTube tab inside Socials & Content (`/socials/youtube/{review,scheduled,posted,files}`): review card with player, one-click Approve, Post now behind a confirm, editable title/description, gate failure falls back to a slide video, clean-up plan. Owner decisions of 2026-10-10 applied; build order starts from #202.
- [Watchtower](docs/products/watchtower.md) — $49/mo brand-mention monitor across five AI answer engines (ChatGPT, Claude, Perplexity, Gemini, Grok). Weekly digest + read-only run viewer; admin at `/watchtower`. In-house alternative to Profound/Peec.
- [Daily AI Brief + Inspiration Board](docs/products/daily-brief.md) — Daily 07:15 cron reads the last 7 days across Zernio/X/leads/University email/Watchtower and writes a plain-English brief at `/daily-brief`; the team pastes saved-post links at `/inspiration` for the same run to review.
- [Content Hub — Deploy Notes](docs/deploy/content-hub-notes.md) — VPS4 env vars for the marketing Content Hub (`ELEVENLABS_VOICE_KEY` minting steps) + authenticated-mode E2E click-through results.
- [Eagan Desktop Setup](docs/eagan-desktop-setup.md) — Give-to-Eagan doc: install the marketing MCPB extension in Claude Desktop + the custom-instructions block (team guidelines, escalation-to-Mark clause, owner content-guidelines placeholder).
- [Eagan Access Runbook](docs/eagan-access-runbook.md) — Owner ops for the external-marketing board key: 90-day mint (two-step bootstrap — approval binds the key to the approver), revoke/rotate, audit-log queries, .mcpb build.
- [Marketing Content Hub Handoff](docs/marketing-content-hub-handoff.md) — Self-contained handoff for the Content Hub build: funnel-kit surface with live Zernio status, `/CD` path fixes, Tokns project switcher, ElevenLabs voice-snippet factory.

## Videos and animations (pointer, 2026-10-17)
**Videos, animations and explainers** outside the daily YouTube robot: the owner's local motion-lab hub and its `motion-lab` skill (not part of this repo; never copy it here).
**The daily videos stay here** (`server/src/services/youtube/`); motion-lab's teaser template reads this pipeline's `timeline.json`, and the channel's look is motion-lab's Coherence Daddy kit.
