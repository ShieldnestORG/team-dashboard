# Prices

> **Cluster:** pricing · **Tags:** prices, plans, catalog, stripe, generated · **Related:** [Change a price](guides/change-a-price.md), [Ownership](OWNERSHIP.md), [Stripe products](deploy/stripe-products.md)

**Generated, do not hand-edit.** Source: `packages/shared/src/pricing-catalog.json`.
Rebuild: `node scripts/pricing/generate-pricing-doc.mjs`.

Currency: USD. Catalog updated 2026-12-25.
The catalog records prices; it does not charge them. "Charged from" says where the charged amount is resolved.
"Checked against": live-endpoint = the public server, on the catalog date; repo-code = code in a repo only; docs-only = only written text.

## Site Score

- Id: `site-score`
- Status: on sale
- Charged from: DB table creditscore_plans (price_cents, stripe_price_id), seeded by migration 0088
- Checked against: live-endpoint

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| One-Time Report | `report_onetime` | $19 | one-time |  |
| Starter | `starter_monthly` | $49 | per month | domains: 1 |
| Growth | `growth_monthly` | $199 | per month | domains: 1; page drafts per month: 2; schema drafts per month: 1; competitor domains: 3 |
| Growth (Annual) | `growth_annual` | $1,188 | per year | domains: 1; page drafts per month: 2; schema drafts per month: 1; competitor domains: 3 |
| Pro | `pro_monthly` | $499 | per month | domains: 1; page drafts per month: 4; schema drafts per month: 2; competitor domains: 5 |

## Bundles

- Id: `bundles`
- Status: on sale
- Charged from: DB table bundle_plans: stripe_price_id / stripe_annual_price_id (price_cents and annual_price_cents are display), seeded by migration 0087
- Checked against: live-endpoint

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| AEO Starter | `aeo_starter` | $199 | per month |  |
| AEO Starter (billed annually, per month) | `aeo_starter_annual` | $159 | per month | billed: annually |
| AEO Growth | `aeo_growth` | $499 | per month |  |
| AEO Growth (billed annually, per month) | `aeo_growth_annual` | $399 | per month | billed: annually |
| AEO Scale | `aeo_scale` | $1,299 | per month |  |
| AEO Scale (billed annually, per month) | `aeo_scale_annual` | $1,049 | per month | billed: annually |
| All-Inclusive | `all_inclusive` | $2,499 | per month |  |
| All-Inclusive (billed annually, per month) | `all_inclusive_annual` | $2,499 | per month | billed: annually |

## Intel API

- Id: `intel-api`
- Status: on sale
- Charged from: DB table intel_plans: stripe_price_id / stripe_metered_price_id (price_cents is display), seeded by migration 0067
- Checked against: live-endpoint

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Free | `free` | $0 | per month | requests per month: 1,000; rate limit per min: 60; overage cents per 1k: 0 |
| Starter | `starter` | $19 | per month | requests per month: 100,000; rate limit per min: 300; overage cents per 1k: 10 |
| Pro | `pro` | $49 | per month | requests per month: 500,000; rate limit per min: 1,000; overage cents per 1k: 5 |
| Enterprise | `enterprise` | $199 | per month | requests per month: 5,000,000; rate limit per min: 5,000; overage cents per 1k: 3 |

## Coherent Education

- Id: `coherent-education`
- Status: on sale
- Charged from: Stripe lookup keys university_monthly_standard / university_annual_standard; fallback STANDARD_PRICE_CONFIG in server/src/routes/university-checkout.ts
- Checked against: live-endpoint

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Monthly | `monthly` | $79 | per month |  |
| Annual | `annual` | $790 | per year |  |

## Coherent Education (founding rate)

- Id: `coherent-education-founding`
- Status: grandfathered
- Charged from: Each member's own Stripe subscription (lookup keys university_monthly / university_annual); fallback PLAN_PRICE_CONFIG in server/src/routes/university-checkout.ts
- Checked against: repo-code

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Founding monthly | `monthly` | $50 | per month |  |
| Founding annual | `annual` | $500 | per year |  |

## Voice add-on

- Id: `voice-addon`
- Status: on sale
- Charged from: env VOICE_ADDON_PRICE_1HR / VOICE_ADDON_PRICE_2P5HR, default price in VOICE_ADDON_TIERS (server/src/services/university-stripe-handler.ts); amounts are only written in docs and comments
- Checked against: docs-only

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| +1 hour a month | `1hr` | $10 | per month | voice seconds per month: 3,600 |
| +2.5 hours a month | `2p5hr` | $20 | per month | voice seconds per month: 9,000 |

## Watchtower

- Id: `watchtower`
- Status: on sale
- Charged from: Stripe lookup key watchtower_monthly; fallback env WATCHTOWER_STRIPE_PRICE_ID
- Checked against: repo-code

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Watchtower | `monthly` | $49 | per month | prompts: 25 |

## Directory Listings

- Id: `directory-listings`
- Status: on sale
- Charged from: env STRIPE_PRICE_FEATURED / STRIPE_PRICE_VERIFIED / STRIPE_PRICE_BOOSTED; amounts shown from LISTING_TIERS in server/src/services/directory-listings.ts
- Checked against: repo-code

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Featured | `featured` | $199 | per month |  |
| Verified | `verified` | $499 | per month |  |
| Boosted | `boosted` | $1,499 | per month |  |

## Partner Network

- Id: `partner-network`
- Status: on sale
- Charged from: env STRIPE_PRICE_PARTNER_PROOF / STRIPE_PRICE_PARTNER_PERFORMANCE / STRIPE_PRICE_PARTNER_PREMIUM; no amount in server code
- Checked against: docs-only

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Proof | `proof` | $49 | per month | mentions per month: 2 |
| Performance | `performance` | $149 | per month | mentions per month: 8 |
| Premium | `premium` | $499 | per month | mentions per month: 20 |

## AEO pack

- Id: `aeo-pack`
- Status: on sale
- Charged from: storefront repo (coherencedaddy-landing) lib/products.ts; not in this repo
- Checked against: docs-only

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| AEO pack | `aeo_pack` | $49 | one-time |  |

## llms.txt generator

- Id: `llms-txt-generator`
- Status: not on sale
- Charged from: No checkout: handleLlmsTxtCheckout in server/src/services/llms-txt-generator.ts has no caller
- Checked against: docs-only

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| One generation | `llms_txt_generator_one_time` | $19 | one-time |  |

## Agent plans

- Id: `agents`
- Status: not on sale
- Charged from: No checkout in this repo
- Checked against: docs-only

| Plan | Slug | Price | Billed | Limits |
|---|---|---|---|---|
| Starter | `starter` | $79 | per month |  |
| Growth | `growth` | $199 | per month |  |
| Pro | `pro` | $499 | per month |  |
| Command | `command` | $1,499 | per month |  |
