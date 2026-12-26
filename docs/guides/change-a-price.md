# Change a price

> **Cluster:** pricing · **Tags:** price-change, catalog, stripe, check:prices, checklist · **Related:** [Prices](../PRICING.md), [Ownership](../OWNERSHIP.md), [Stripe runbook](../deploy/stripe-runbook.md), [Test isolation](test-isolation.md)

The one price list is `packages/shared/src/pricing-catalog.json`. Its public cut (no `charged_from`, no `verified`) is
generated into `pricing-catalog.public.json` beside it and served at `GET /api/pricing/catalog`. The list **records**
prices; it does not charge them. Editing it alone changes nothing a customer pays.

A new price does not move people who already subscribe: a Stripe subscription stays on the price it was created with.
Keep the old Stripe price. If old members keep the old amount, record it as a `grandfathered` product in the catalog.

## Checklist

1. Get the owner's yes for the new amount.
2. Edit the catalog: `amount_cents` / `limits`, and `updated`.
3. The owner creates the new Stripe price (table below says where its id or lookup key goes).
4. Update what charges or enforces (table below). Where a DB table holds the price, add a **new migration**; never edit
   an old seed.
5. `node scripts/pricing/generate-pricing-doc.mjs` and `node scripts/pricing/generate-public-catalog.mjs`
6. Update the drift test if the source moved (a new migration has to be parsed there):
   `server/src/__tests__/price-catalog.test.ts`.
7. Sync the copies outside this repo. In the storefront (coherencedaddy-landing) and in the member portal
   (app-coherencedaddy-portal) run `node scripts/sync-pricing-catalog.mjs --from <backend public file or the live URL>`,
   which updates that repo's `lib/pricing-catalog.json`; `--check` only compares. The live URL shows the new price only
   after step 9. Prices typed by hand there and in their `llms.txt` files are not changed by the sync.
8. Run the checks: `pnpm check:prices`, then
   `cd server && npx vitest run src/__tests__/price-catalog.test.ts`, then the typechecks in CLAUDE.md.
9. Deploy only with the owner's yes, then read the public plan endpoint and confirm the new amount.

## Per kind of product

| Kind | Products | What charges | Also change |
|---|---|---|---|
| DB plan row | Site Score, Bundles, Intel API | The Stripe id on the row, not the cents (those are what is shown): `creditscore_plans.stripe_price_id`; `bundle_plans.stripe_price_id` / `stripe_annual_price_id`; `intel_plans.stripe_price_id` / `stripe_metered_price_id` (overage) | New migration (or row update) that changes the id together with the cents, the metered price too for Intel overage; on the running server check the row changed |
| Stripe lookup key | Coherent Education, Watchtower | Move the lookup key to the new price | Fallback amounts: `STANDARD_PRICE_CONFIG` (`university-checkout.ts`); `AMOUNT_CENTS` (setup script), `WATCHTOWER_MONTHLY_PRICE_CENTS` (`watchtower-admin.ts`) |
| Env price id | Directory Listings, Partner Network, Voice add-on | `STRIPE_PRICE_*` / `VOICE_ADDON_PRICE_*` on the server | Directory: `LISTING_TIERS`. Partner: PRD table and `env-vars.md`. Voice: `env-vars.md` and the default ids |
| Held elsewhere | AEO pack | The storefront | Its amount in the drift test |
| Not on sale | llms.txt generator, Agent plans | Nothing | Their product doc |

Limits (quotas, prompts, drafts, mentions) follow the same steps: the drift test compares them with the code that
enforces them.

## Hand-typed prices

`pnpm check:prices` fails on a **new** money literal in `server/src`, `ui/src`, `docs` or a root `.md` file. The ones
that already exist are listed in `scripts/pricing/price-literals-baseline.json`. After a price change, grep that file for
the old amount: each row is a place that may still say it.
It does not catch spelled-out numbers ("fifty-nine dollars"), dollar-valued fields (`price: 149`) or a cents constant
whose name says nothing about money (`FEE = 4900`). When you remove strays, or add a deliberate figure that is not
one of our prices (a supplier cost in a doc), run `node scripts/pricing/check-price-literals.mjs --update` and commit the
baseline.
