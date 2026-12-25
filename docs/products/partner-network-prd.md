# PRD: Partner Network

## What It Is

AEO content marketing for SMBs and local businesses. Coherence Daddy's content agents write and publish articles, blog posts, and social content that mention the partner company, building AI citation mass so the company appears when people ask AI engines for recommendations.

Every partner also gets a deployed microsite (`{slug}.coherencedaddy.com`) — a CD-hosted landing page that indexes quickly and contributes to their AEO citation graph.

## Funnel (self-serve)

1. Discovery — storefront entry points: nav link ("Partners"), footer link, Products Grid card on coherencedaddy.com.
2. Pricing page — `coherencedaddy.com/partners-pricing` (lives in **coherencedaddy-landing**, modeled on `/directory-pricing`). Shows the three tiers + inline enrollment form.
3. Enrollment — form POSTs to `/api/partners/public/enroll` (proxied via `vercel.json` to `api.coherencedaddy.com`). Backend creates a `partner_companies` row with `status='pending_payment'` and returns a Stripe Checkout URL. This route and the directory enroll share `authRateLimit` (20 a minute per IP, one
   counter with sign-in and shop sharers) and answer failures with a generic message (audit PDS-11, 2026-12-22).
4. Stripe Checkout — partner completes payment.
5. Activation — shared partner webhook (`handlePartnerStripeEvent` in [server/src/routes/directory-listings.ts](../../server/src/routes/directory-listings.ts)) flips `status='active'`, sends the `partner-welcome` email containing the dashboard magic link, and kicks off microsite deployment.
6. Landing — partner is redirected to `/partner-dashboard/{slug}?token={dashboardToken}`.

Both checkouts (this public one and the admin "Send Checkout Link" on a partner's CRM tab, `POST /api/partners/:slug/checkout`)
put `source=partner_network`, `partner_slug`, `partner_id` and `tier` on the Checkout session **and** on the Subscription
(`subscription_data[metadata]`, since 2026-12-13). The webhook router finds the partner handler from the event object's
`metadata.source`, or, for invoices, from the subscription metadata Stripe copies onto the invoice
(`parent.subscription_details.metadata`). Without the Subscription copy, renewal (`invoice.paid`), failed payment
(`invoice.payment_failed`) and cancel (`customer.subscription.deleted`) never reached the partner handler. The admin
checkout lands on the same `/partner-dashboard/{slug}?token=…` page (it used to land on the board page `/partners/{slug}`),
and it refuses a tier other than proof, performance or premium instead of billing it as Proof.

The admin partner page's CRM tab has a **Public listing** card for `featured`, `featuredOrder`, `tagline` and `logoUrl`
(saved through `PUT /api/partners/:slug`). Since 2026-12-22 (audit PDS-07) a first payment sets `featured=true` with
`featuredOrder` = current highest + 1 (a partner already featured keeps its order; a redelivered event for the same
subscription changes neither), and sends the owner a `partner_sale` alert to review the listing. Until then paying never
set `featured`, so a paying partner was not on the partners site. The card sends only the
fields the person changed and refills the others when the partner row changes (onboarding writes `tagline` in the
background). `featuredOrder` is an `integer` column: the PUT refuses values outside its range with a 400.

On `invoice.paid` the partner handler takes `currentPeriodEnd` from the invoice line of the subscription item
(`lines.data[].period.end`), never from `invoice.period_end`, which Stripe defines as the last time items can be added
to the invoice (the payment day on a first invoice). Recurring commissions take their period from the same line.

When the subscription is deleted (`customer.subscription.deleted`), the partner row holding that subscription id is set
`churned`, which takes it off every public list, the `/go` redirect and the content crons (they show `active` or
`trial` only). `featured` is kept, so a new checkout lists the partner again. Partners listed by hand with no
subscription are never matched.

A refund (`charge.refunded`) reverses that invoice's commission, or flags it `clawed_back` when it was already paid.
The Charge names its invoice only through an InvoicePayment since Stripe 2025-03-31.basil, so the handler looks it up.
The `/api/stripe/webhook` endpoint must list `charge.refunded` among its events (an owner step in Stripe).

The marketing/directory landing at `partners.coherencedaddy.com` (featured partners grid, how-it-works) is served from **coherencedaddy-landing** via Next.js middleware rewrite to `/partners-home/*` — NOT from team-dashboard.

---

## Customer Promise

> "We write the content. You get found by AI. Every month, guaranteed mentions — tracked to the click."

---

## Tiers & Pricing

| Tier | Price | Deliverables | SLA | Backend Status |
|------|-------|-------------|-----|---------------|
| **Proof** | $49/mo | Microsite deployment, **2 content mentions/mo** (blog + social), click-tracking dashboard, monthly traffic report | Microsite within 48hr of activation; mentions by EOM | ✅ Stripe integrated |
| **Performance** | $149/mo | Everything in Proof + **8 content mentions/mo** (blog + LinkedIn + Twitter + Discord), monthly performance report | Monthly mentions across channels, report by 5th | ✅ Stripe integrated |
| **Premium** | $499/mo | Everything in Performance + **20 content mentions/mo**, dedicated AEO strategist (Sage), custom landing page redesign, **biweekly strategy call document** | Biweekly mention batches (10+10); strategy doc every 2 weeks | ✅ Stripe integrated |

---

## Content Mention Counts by Tier

| Tier | Monthly Mentions | Channels |
|------|-----------------|---------|
| Proof | 2 | Cipher (1 blog) + Spark (1 community) |
| Performance | 8 | Cipher (3 blog/LinkedIn) + Blaze (3 Twitter) + Spark (2 Discord/Bluesky) |
| Premium | 20 | Cipher (9) + Blaze (7) + Spark (4). The Sage strategy docs are on top (until 2026-12-22 they were counted inside the 20, so 18 mentions were made) |

---

## Agent Assignments

| Agent | Task | Trigger | Tier |
|-------|------|---------|------|
| **Bridge** | Deploy partner microsite to Vercel on `{slug}.coherencedaddy.com` | On `checkout.session.completed` | All tiers |
| **Cipher** | Blog posts, LinkedIn articles, long-form content mentioning partner | Monthly content cron | All tiers |
| **Blaze** | Twitter/X posts, hot-take short content with partner mention | Monthly content cron | Performance+ |
| **Spark** | Discord announcements, Bluesky posts, community shoutouts | Monthly content cron | Performance+ |
| **Sage** | Biweekly AEO strategy document: performance review + next-cycle plan | Every 2 weeks cron | Premium only |
| **Pixel** | Custom landing page redesign (replaces default microsite template) | Once per Premium activation | Premium only |

---

## Backend Requirements

### Existing (fully implemented)
- Stripe subscription billing (Proof/Performance/Premium prices)
- `partnerCompanies`, `partnerClicks`, `partnerSiteContent` tables
- Microsite deployment (Vercel integration via Bridge)
- Click tracking + attribution
- Dashboard token-based access
- Commission tracking for affiliates

### Additions needed

**Service additions to `server/src/services/partner-network.ts` (new file — currently in `partner.ts`):**
- `getMentionQuota(tier)` → returns monthly mention budget per channel
- `getRemainingMentions(partnerId, month, channel)` → budget check
- `logMention(partnerId, agentSlug, channel, url, publishedAt)` → records mention
- `generateStrategyDoc(partnerId)` → triggers Sage, stores in `partnerStrategyDocs`

**Schema additions to `packages/db/src/schema/partners.ts`:**
```
partnerMentions
  id, partnerId, agentSlug, channel (blog|linkedin|twitter|discord|bluesky|strategy_doc),
  contentUrl, publishedAt, mentionCount, createdAt

partnerStrategyDocs
  id, partnerId, cycleStart, cycleEnd, docContent, deliveredAt, createdAt
```

**Cron jobs (new):**
- `partner-mentions-cipher` — monthly, blog/LinkedIn content for all active partners within quota
- `partner-mentions-blaze` — monthly, Twitter content for Performance+ partners
- `partner-mentions-spark` — monthly, Discord/Bluesky for Performance+ partners
- `partner-strategy-sage` — biweekly, Sage strategy doc for Premium partners

**Clarify existing cron:** Confirm `partner-microsite-deploy` triggers correctly from Stripe webhook on checkout completion.

---

## Monthly report (2026-12-22, audit PDS-04)

`reports:partner-metrics` (1st, 08:00) mails every `active`, `isPaying` partner last calendar month's (UTC) own numbers:
clicks by source (agents excluded), content published (mentions and microsite posts), dashboard link
(`partner-monthly-report` template, no owner copy: it carries the token). The owner gets one `partner_metrics_report`
alert: the combined summary plus who was skipped (no contact email) or not delivered. Before this only the owner got a
report, under `service_down`, and its HTML arrived as source code. Comped partners get none.

---

## Premium strategy document (2026-12-22, audit PDS-03)

`partner:strategy-doc:premium` (1st and 15th, 08:00) writes a `sage` / `strategy_doc` content item from the partner's
profile and last 14 days (clicks, published pieces) and emails it to the partner (`partner-strategy-doc`, owner BCC).
No person reviews it first. No contact email, a failed generation or an undelivered mail alerts the owner
(`partner_fulfillment_failed`). It does not count against the mention quota. Before this the job failed every run
(no such personality or content type).

---

## What a mention is written from (2026-12-22)

A partner mention uses a neutral brief, not the writer personas' prompts: name, description, location, services,
industry, website (`partnerBrief`, `services/partner-content.ts`). No intel context, house CTA or other partners. A
partner with a website gets `https://coherencedaddy.com/go/<slug>?src=<channel>` in the text, put there by code.
Directory mentions use the company's name, description and website. Before this the model got only name and industry.
A self-serve partner has no description unless onboarding ran (public sign-up does not run it).

---

## When mentions are written (2026-12-22, audit PDS-08)

A paid activation starts the first month's batch at once (in the background, skipped if the partner already has pieces
this month); the 1st-of-month job covers later months. Only **published** pieces count toward the quota, so unpublished
drafts no longer use it up. Failures for a paying partner alert the owner (`partner_fulfillment_failed`). A partner who
activates on the 1st before 10:00 UTC gets a second set of drafts from the monthly job unless the first set was published.

---

## Fulfillment Deliverable Matrix

```
Tier     | Cipher | Blaze | Spark | Sage  | Bridge | Pixel
---------|--------|-------|-------|-------|--------|------
Proof    | 1/mo   |  -    | 1/mo  |  -    | 1x     |  -
Perform. | 3/mo   | 3/mo  | 2/mo  |  -    | 1x     |  -
Premium  | 9/mo   | 7/mo  | 4/mo  | 2/mo  | 1x     | 1x
```

---

## Upsell / Cross-Sell

- Proof trial → month 1 report shows clicks/mentions → "Double your reach with Performance" CTA
- Performance → show month-over-month AEO score improvement (via CreditScore API) → Premium upgrade nudge
- All tiers → "See how you compare to competitors" → link to CreditScore Audit ($19 one-time)

---

## Annual Pricing (to add)

| Tier | Annual Price | Monthly Equivalent |
|------|--------------|--------------------|
| Proof Annual | $470/yr | $39/mo |
| Performance Annual | $1,430/yr | $119/mo |
| Premium Annual | $4,790/yr | $399/mo |

---

## Not In Scope v1

- Partner white-labeling (agency manages clients under one account)
- Multi-location support (chain businesses with >1 microsite)
- Real-time AI engine monitoring (live alerts when partner is mentioned by AI)

---

## Free (comped) partners

Some partners are on the Proof tier for free: `tier='proof'`, `status='active'`, `monthly_fee` NULL,
no Stripe ids, `featured=true`. They get the Proof content mentions (2/month via
`partner-fulfillment-crons.ts`) and a `/partners-home/<slug>` page on coherencedaddy.com. That page
comes from the featured list, so a partner that isn't featured gets no page. No microsite is built
for them: `deployPartnerMicrosite` runs only from the manual `partner-site` admin route.

| Seeded | Script | Partners |
|---|---|---|
| 2026-04-24 | `server/scripts/seed-partners-2026-04-24.ts` (ran the AI onboarding) | sacred-wild, artisan-metal-works, tokns, mark-joseph-jr-co, house-of-exegesis, exegesis-ventures, get-probed |
| 2026-10-11 | `server/scripts/seed-ecosystem-partners-2026-10-11.ts` (copy from each company's own site; onboarding marked complete without the AI pass) | starwise-ventures, upright-prospects |

