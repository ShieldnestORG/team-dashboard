# CreditScore API

Owned end-to-end by team-dashboard per [`docs/OWNERSHIP.md`](../OWNERSHIP.md). Product spec: [`docs/products/creditscore-prd.md`](../products/creditscore-prd.md).

Base path: `/api/creditscore`. Public host: `https://api.coherencedaddy.com`.

---

## Plans catalog

### `GET /api/creditscore/plans`

Public. Returns all active tiers from `creditscore_plans`.

```json
{
  "plans": [
    {
      "slug": "report_onetime",
      "name": "One-Time Report",
      "tier": "report",
      "billingInterval": "one_time",
      "priceCents": 1900,
      "stripePriceId": "price_1TPd1z...",
      "entitlements": { "oneTimeReport": true }
    },
    // starter_monthly, growth_monthly, growth_annual, pro_monthly ...
  ]
}
```

Tiers: `report | starter | growth | pro`. Billing intervals: `one_time | monthly | annual`. Entitlement shape varies per tier — see `docs/products/creditscore-prd.md`.

---

## Checkout

### `POST /api/creditscore/checkout`

Public. Storefront (`coherencedaddy-landing`) proxies this from `freetools.coherencedaddy.com/creditscore-home`. Creates a Stripe checkout session and inserts a `creditscore_subscriptions` row with `status=pending` keyed on the returned session ID.

**Body**

```json
{
  "tier": "starter_monthly",        // plan slug from /plans
  "url": "https://customer-site.com",
  "email": "customer@example.com",  // optional
  "audit_result_id": "<uuid>",      // optional; from a prior free audit
  "companyId": "<uuid>"             // optional; if known
}
```

**Returns**

```json
{ "url": "https://checkout.stripe.com/...", "sessionId": "cs_..." }
```

**Errors** (since 2026-12-22 the body never carries internal error text)
- `429` — more than 300 calls a minute from one address (`POST /checkout` and `POST /audit/store`, each counted on its own). Buyers reach these through the storefront rewrite and share addresses, so this only stops a runaway; there is no per-visitor limit yet
- `400` — `url` not `http`/`https` or over 2048 characters; `email` (optional) not an address or over 254 characters
- `413` — `POST /audit/store` only: `result` is over 1,000,000 characters of JSON
- `400` — `tier` or `url` missing / invalid URL
- `501` — plan has no Stripe price configured (shouldn't happen in prod)

**Return addresses.** Each is the env var if set (`CREDITSCORE_SUCCESS_URL` / `CREDITSCORE_CANCEL_URL`), else the default below. A set env var overrides the default for **every** tier, so leave both unset to get the per-tier pages. The HTTP route does not accept a caller's `successUrl` / `cancelUrl`.

| Plan `tier` | Success page under `https://creditscore.coherencedaddy.com` |
|---|---|
| `starter` | `/creditscore-home/starter-success?session_id={CHECKOUT_SESSION_ID}` |
| `growth` (monthly and annual) | `/creditscore-home/growth-success?session_id={CHECKOUT_SESSION_ID}` |
| `report`, `pro`, any other | `/creditscore-home/success?session_id={CHECKOUT_SESSION_ID}` |

Cancel, every tier: `https://creditscore.coherencedaddy.com/?checkout=canceled`. *(Until 2026-12-22 every tier defaulted to `/creditscore-home/success` and cancel to the bare home page.)*

---

## Stripe webhook

### `POST /api/creditscore/webhook`

Public, but signature-verified against `STRIPE_WEBHOOK_SECRET_CREDITSCORE`. Mounted **before** `express.json()` with raw body.

Handles five event types. The Stripe endpoint must also be subscribed to `checkout.session.async_payment_succeeded`, or a bank-payment buyer is never fulfilled:

| Event | Action |
|---|---|
| `checkout.session.completed` | Saves the address Stripe collected (`customer_details.email`, else `customer_email`) on the row unless it already has one (before 2026-12-22 it was never copied, so web buyers got no report). Only when `payment_status` is `paid` or `no_payment_required` (100% promo code): flip pending sub → `active` (sub) / `fulfilled` (one-time), kick off initial audit, fire tier-appropriate welcome email. An `unpaid` (bank payment) session stays pending. Only the delivery that moves the row out of `pending` fulfils, so a redelivered event sends nothing again. |
| `checkout.session.async_payment_succeeded` | Same as above, once the money has arrived. |
| `invoice.paid` | Update `current_period_start`/`end`, ensure `status=active` |
| `customer.subscription.updated` | Map Stripe status → `active | past_due | canceled`, update period |
| `customer.subscription.deleted` | `status=canceled`, `canceled_at=now()` |

Owner alerts (immediate email, `services/product-alerts.ts`): `creditscore_sale` once per activated checkout (tier, domain, buyer email, session id), `creditscore_fulfilment_failed` when a paid checkout ends without the buyer being mailed (no matching row, no url, audit failed or degraded, no address, or the storefront did not confirm the email), and `creditscore_report_failed` for a scheduled report that did not go out:

- a `weekly_report`, `monthly_report`, `score_drop_alert`, `fix_priority_monthly` or `sage_weekly_digest` email that was not confirmed as sent (the send was skipped or failed, or no message id came back). The alert says it is not retried.
- a scheduled scan that throws: at most once per 24 hours per subscription. The check reads `alert_events`, so a restart does not reset it; if that read fails the alert is raised anyway.

A degraded rescan sends no email and raises no alert. *(Until 2026-12-25 this said: "Scheduled rescans (`creditscore:scan`) do not alert.")*

Returns `{ received: true, handled: true, type }` on success; `400` on invalid signature; `500` `{ "error": "Webhook handler failed" }` on handler error (the detail is logged, not returned).

---

## Entitlement lookup

### `GET /api/creditscore/entitlement?domain=X&email=Y`

Server-to-server only (since 2026-12-22; it was public before, so anyone could ask about any address). Send `X-Creditscore-Timestamp: <unix seconds>` and `X-Creditscore-Signature: v1=<hex HMAC-SHA256(CREDITSCORE_CALLBACK_KEY, "entitlement:v1:<ts>:GET:<path-with-query>")>`, signing the path and query exactly as sent, e.g. `entitlement:v1:1766400000:GET:/api/creditscore/entitlement?email=a%40b.com`. A timestamp more than 5 minutes from the server clock is refused. Without a valid pair, or when the key is not configured, the answer is `401 { "error": "Unauthorized" }`. No browser page calls this route; the storefront's `vercel.json` rewrite for it now only reaches that 401.

At least one of `domain` or `email` required. Resolves the highest-tier active standalone CreditScore subscription matching either filter.

```json
// active customer
{ "active": true, "tier": "starter", "status": "active", "currentPeriodEnd": "..." }
// no match
{ "active": false, "tier": null }
```

Bundle-granted CreditScore tiers are resolved via the bundle entitlement resolver — see `GET /api/bundles/entitlements`. Higher-of-bundle-or-standalone wins.

---

## Reports

### `GET /api/creditscore/report/:id`

Public (shareable). Returns only the fields below, and inside `resultJson` only `url`, `score`, `breakdown`, `competitors`, `recommendations`, `pagesScraped` and `scannedAt`. Never the email, subscription id, scraped page text (`rawData`) or a stored error (until 2026-12-22 it returned the whole row). `GET /reports` (board) is unchanged.

```json
{
  "report": {
    "id": "<uuid>",
    "domain": "example.com",
    "score": 72,
    "previousScore": 65,
    "status": "complete",
    "shareableSlug": null,
    "resultJson": { /* full audit result */ },
    "createdAt": "..."
  }
}
```

`404` if not found.

### `POST /api/creditscore/audit/store`

Public. Storefront proxies this to persist a free-audit result originated in the browser SSE stream.

**Body**

```json
{
  "url": "https://example.com",
  "email": "optional@example.com",
  "result": { /* AuditResult from server/src/routes/audit.ts */ }
}
```

Returns `{ reportId: "<uuid>" }`. Row is created with `subscriptionId=null`, `status=complete`.

---

## Content drafts — review queue (board-auth)

All routes below require `req.actor.type === "board"`. Unauthenticated → `401`.

### `GET /api/creditscore/content-drafts`

List all `pending_review` drafts (newest first, limit 100).

```json
{ "drafts": [ /* creditscore_content_drafts rows */ ] }
```

### `GET /api/creditscore/content-drafts/:id`

Single draft. `404` if not found.

### `POST /api/creditscore/content-drafts/:id/approve`

**Body:** `{ "reviewNotes": "optional string" }`. Sets `status=approved`, stamps reviewer.

### `POST /api/creditscore/content-drafts/:id/reject`

**Body:** `{ "reviewNotes": "optional string" }`. Sets `status=rejected`.

### `POST /api/creditscore/content-drafts/:id/published`

**Body:** `{ "publishedUrl": "https://customer-site.com/the-page" }`. Marks the draft as live on the customer site. `400` if `publishedUrl` missing.

---

## Schema implementations — review queue (board-auth)

### `GET /api/creditscore/schema-impls`

List all `pending_review` schema impls.

### `GET /api/creditscore/schema-impls/:id`

Single impl; response includes `jsonLd` (object) and `htmlSnippet` (copy-paste `<script type="application/ld+json">`).

### `POST /api/creditscore/schema-impls/:id/approve`
### `POST /api/creditscore/schema-impls/:id/reject`
### `POST /api/creditscore/schema-impls/:id/delivered`

Same semantics as content-drafts counterparts. `delivered` marks the impl as installed on the customer site.

---

## Competitors in an audit result

`competitors` in every audit result is `Array<{ domain: string; score: number | null }>`.

- `score` is the result of a real audit of that competitor's own site, or `null`.
  It is never an estimate. *(Until 2026-12-22 the free audit gave each search result a random
  number from 55 to 84: product audit finding SS-2.)*
- The list holds real hostnames only: not the audited site, not review or social sites, not
  bare IP addresses, no duplicates, at most 5.
- A client must show a competitor with `score: null` by name only, and may compare scores
  ("N points higher") only among competitors that have a number.

**Who gets scores** (`scoreCompetitors` in `server/src/routes/audit.ts`):

- **Paid and comped reports:** the first report after checkout or a comp grant, and every
  `creditscore:scan` rescan. The report is stored first with `null` scores, then competitors are
  audited, then the stored report is updated and the email is sent.
- **Free audit** (and `POST /audit/store`): always `null`. It needs no sign-in, and five extra
  crawls per anonymous request would invite abuse and run up crawler cost.
- At most 5 competitors, one after another, 90 s each. One that fails, times out or comes back
  degraded stays `null`; the buyer's report is sent regardless. This can add up to about
  7.5 minutes before the email (8 minutes is the hard ceiling, after which it goes out unscored).
  The Stripe webhook has already answered by then.
- A restart during scoring delays that email; it does not lose it (see "First report email" below).
- A degraded buyer report is not emailed, so its competitors are not audited.
- The monthly competitor scans below are separate and audit again on their own.

**What the crawler is given** (every audit, free and paid). Firecrawl follows redirects on its own
host, so the server walks each redirect chain first and sends Firecrawl only the end of it. A start
URL that leads to a private address is refused. Mapped pages are scraped only if they are on the
audited host or its `www` form and pass the same check. A competitor whose site the server cannot
reach itself is not crawled; a buyer's or free audit still is. This is best effort: Firecrawl makes
its own request afterwards.

**First report email.** `creditscore_subscriptions.first_report_emailed_at` (migration 0162) is set
only when the storefront confirms the send; null means the email is still owed.

- **Retry:** at the start of every `creditscore:scan`, and once 16 minutes after boot. It mails the
  oldest stored `complete` report of a purchase, with competitor scores as stored (`null` allowed)
  and no new audit, when that report is older than 15 minutes and younger than 7 days.
- **Who:** `active` or `fulfilled` only. Never `pending`, `past_due` or `canceled`. A one-time
  charge is checked with Stripe first; a refunded or disputed one is not mailed, and if the check
  fails nothing is sent. A subscription refunded but not canceled is not detected.
- **No double send:** every first-report send holds a row lock. A crash after the storefront
  accepted the mail but before the marker was saved, or a callback that times out after the mail
  left, sends it again: the storefront does not de-duplicate on `messageId`.
- **Alerts:** `creditscore_fulfilment_failed` at most once per purchase per day while unsent.
- **Not covered:** a one-time purchase whose first audit never finished (a restart mid-audit, or a
  degraded result) has no report to send. A subscription gets its welcome from the next scan. A
  degraded result is alerted at checkout; an unfinished audit is alerted by the check below. *(Until
  2026-12-25 nothing here mentioned an alert for the unfinished one.)*
- **Stuck one-time report** (`alertStuckOneTimeReports`, at the start of every `creditscore:scan`
  and once 16 minutes after boot): a `report` purchase that is `fulfilled`, not comped, has no
  confirmed first email and no `complete` or `degraded` report, and whose row was last updated more
  than 15 minutes and less than 7 days ago, raises `creditscore_fulfilment_failed` (at most once per
  purchase per 24 hours, counting the one raised at checkout). A charge Stripe reports as refunded
  or disputed is skipped; if Stripe cannot say, the owner is still told. No audit is re-run.
- **After 7 days** retrying stops. A subscriber still gets the normal scheduled reports.

## Competitor scans (read-only, board-auth)

### `GET /api/creditscore/subscriptions/:id/competitor-scans?cycleTag=2026-04`

Returns scans for a given subscription. Optional `cycleTag` query filters by ISO month. Scans are generated by the `creditscore:competitor-scans` cron — see [`docs/operations/cron-inventory.md`](../operations/cron-inventory.md).

---

## Strategy docs (Pro tier, read-only, board-auth)

### `GET /api/creditscore/subscriptions/:id/strategy-docs`

Returns the last 12 weekly strategy docs for a Pro subscription. Generated by the `creditscore:sage-weekly` cron and emailed via `sage_weekly_digest`.

When the subscription has an address, the doc is marked `delivered` only after the send is confirmed; otherwise it stays `draft` and the owner gets `creditscore_report_failed` (since 2026-12-25; before, the send was not waited for and the doc was marked `delivered` either way).

---

## Related

- **Crons that populate these tables:** [`docs/operations/cron-inventory.md`](../operations/cron-inventory.md) § CreditScore.
- **Email callback contract** (team-dashboard → storefront): `server/src/services/creditscore-email-callback.ts`. HMAC-SHA256 signed POST using `CREDITSCORE_CALLBACK_KEY`.
- **Env vars:** [`docs/deploy/env-vars.md`](../deploy/env-vars.md) § Payments (all `STRIPE_PRICE_CREDITSCORE_*`, `STRIPE_WEBHOOK_SECRET_CREDITSCORE`, `CREDITSCORE_*`).
