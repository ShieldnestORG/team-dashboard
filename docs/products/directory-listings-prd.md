# PRD: Directory Listings

## What It Is

Paid placement in the Coherence Daddy AI/blockchain company directory (`directory.coherencedaddy.com`). The directory indexes 500+ blockchain, AI, DeFi, and DevTools companies.

**The AEO value proposition:** CD's content agents actively write and publish articles, trend reports, and social posts that cite directory companies by name. This builds AI citation mass — the mechanism by which companies appear in ChatGPT/Perplexity/Gemini responses organically.

---

## Customer Promise

> "Get your company in front of AI engines. We write the content that makes you citable."

---

## Tiers & Pricing

| Tier | Price | Deliverables | SLA | Backend Status |
|------|-------|-------------|-----|---------------|
| **Featured** | $199/mo | Featured badge, priority search rank, highlighted card, **2 content mentions/mo**, monthly traffic report | Monthly mentions by last day of month | ✅ Stripe integrated |
| **Verified** | $499/mo | Verified badge, top-3 placement, **5 content mentions/mo**, quarterly AEO strategy review doc | Monthly mentions; quarterly review in month 3 | ✅ Stripe integrated |
| **Boosted** | $1,499/mo | Homepage spotlight, cross-directory promotion, **15 content mentions/mo**, **monthly** AEO strategy review, dedicated account manager agent, full analytics dashboard | Biweekly (8 + 7 mentions split across month) | ✅ Stripe integrated |

**Stripe price IDs:** Configured via `STRIPE_PRICE_FEATURED`, `STRIPE_PRICE_VERIFIED`, `STRIPE_PRICE_BOOSTED` env vars (`LISTING_TIERS` in `services/directory-listings.ts`).

---

## Content Mention Counts by Tier

| Tier | Monthly Mentions | Channels |
|------|-----------------|---------|
| Featured | 2 | Blaze (Twitter/articles) |
| Verified | 5 | Blaze (3) + Prism (2, long-form) |
| Boosted | 15 | Blaze (8) + Prism (5) + Sage strategy review |

---

## Agent Assignments

| Agent | Task | Trigger | Tier |
|-------|------|---------|------|
| **Blaze** | Short-form content: Twitter posts, hot-take articles mentioning the company | Monthly cron per active listing | Featured+ |
| **Prism** | Long-form trend reports with company citation | Monthly cron | Verified+ |
| **Sage** | Written AEO strategy review doc (delivered via email/dashboard) | Quarterly cron (Verified), Monthly cron (Boosted) | Verified+ |
| **Echo** | Enrich company profile: funding data, GitHub activity, chain metrics, news | Weekly cron for all active listings | All tiers |

---

## Backend Requirements

### Existing (fully implemented)
- Stripe subscription billing
- `directory_listings` table with status workflow
- Traffic attribution (mention clicks)
- Self-serve enrollment endpoint
- Webhook handling

### Additions needed
**Schema additions to `packages/db/src/schema/directory_listings.ts`:**
```
directoryListingMentions
  id, listingId, agentSlug, contentType (twitter|article|report|strategy_review),
  contentUrl, publishedAt, mentionCount, createdAt
```

**Service additions to `server/src/services/directory-listings.ts`:**
- `getMentionQuota(tier)` → returns monthly mention budget
- `getRemainingMentions(listingId, month)` → checks remaining budget
- `logMention(listingId, agentSlug, contentType, url)` → records fulfilled mention

**Cron jobs (new):**
- `directory-mentions-blaze` — monthly, triggers Blaze for Featured+ listings within quota
- `directory-mentions-prism` — monthly, triggers Prism for Verified+ listings
- `directory-review-sage` — monthly for Boosted, quarterly for Verified; triggers Sage AEO review

*As built (noted 2026-12-25): the three jobs above do not exist under these names. Mentions are one job,
`directory:mentions:generate` (`services/directory-crons.ts`, 09:00 on the 1st of each month); there is no
review job.*

**Failed mentions (2026-12-25).** When one or more pieces for an active listing fail to generate, the job
sends the owner a `directory_fulfillment_failed` alert with the company name, listing id, tier, how many of
the pieces failed, and each one's content type and short error code. One alert per listing per run (1h
cooldown per listing). Nothing is queued to make up the missing pieces. Before this the failure was only
logged.

---

## Public enroll, buyer contact and ownership check (2026-12-22)

`POST /api/directory-listings/public/enroll` (no auth; body `{ companySlug, email, tier, contactName? }`):

- Limited by `authRateLimit` (20 a minute per IP, shared with partner sign-up and sign-in). Failures answer a generic
  message; the real error is logged.
- Only an existing company can be bought. An unknown slug answers **404** with a message to email
  info@coherencedaddy.com; no company entry is created.
- Nothing is written to `intel_companies`, which the open `/api/intel` endpoints serve. The buyer's email and name are
  stored on the listing row (`directory_listings.contact_email` / `contact_name`, migration 0160). The welcome mail
  after payment goes to that address (or the one Stripe collected, for an older row).
- Each paid listing sends the owner a `directory_listing_sale` alert with the buyer. **Nothing checks ownership
  automatically and the badge shows as soon as payment lands**: a person has to check, and cancel the listing if the
  buyer does not own the company.
- A company with an `active` or `past_due` listing cannot be bought again: 409 with a plain message.
- Typed name and email are unverified: one line, capped (120 / 254), strict email check
  (`services/public-signup-input.ts`, used by the partner sign-up too). Owner alerts label them "self-reported,
  unverified" and show Stripe's customer name and id separately.
- Public list order (PDS-05, 2026-12-22): Boosted, then Verified and Featured together by name, then free. **Open
  owner question:** the pricing page sells Verified ($499) as "everything in Featured" plus premium placement, so it may
  belong above Featured. Spotlight rotation, listing reports and reviews are not built.
- The admin list, counts and MRR take a company's live (`active`/`past_due`) listing before a newer unpaid one.
- Migration 0160 must be applied before this code is deployed.
- The welcome mail links to `directory.coherencedaddy.com`, `/directory-pricing` and `/partners-pricing` (audit PDS-09).
  It no longer promises monthly analytics reports: no code sends them (PDS-05).

---

## Upsell / Cross-Sell

- Directory enrollment checkout confirmation → "Pair with Partner Network to amplify your AEO presence" CTA
- Monthly analytics email → show AEO score comparison (link to CreditScore Audit)
- Featured/Verified customers whose mentions spike → auto-flag for Boosted upgrade prompt

---

## Annual Pricing (to add)

Current pricing is monthly-only. Annual options (20% discount) to add:

| Tier | Annual Price | Monthly Equivalent |
|------|--------------|--------------------|
| Featured Annual | $1,910/yr | $159/mo |
| Verified Annual | $4,790/yr | $399/mo |
| Boosted Annual | $14,390/yr | $1,199/mo |

---

## Not In Scope v1

- Self-serve mention scheduling (client picks publish date)
- White-label directory (reseller tier)
- Industry-specific sub-directories
