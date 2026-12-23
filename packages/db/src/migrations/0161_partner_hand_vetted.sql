-- 0161_partner_hand_vetted.sql
-- A partner the owner visited in person carries hand_vetted = true. The
-- storefront prints "personally visited and verified this business" only for
-- those. A payment never sets it (since 2026-12-22 a paying partner is listed
-- automatically), so the default is false.
--
-- Backfill: the owner said on 2026-12-22 that every partner in the directory
-- was visited ("all"). These are the 14 rows the public directory listed that
-- day (status active or trial, read from production 2026-12-23 02:10 UTC),
-- named one by one so no other row can pick the mark up.

ALTER TABLE "partner_companies" ADD COLUMN IF NOT EXISTS "hand_vetted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "partner_companies" SET "hand_vetted" = true
WHERE "company_id" = '8365d8c2-ea73-4c04-af78-a7db3ee7ecd4'
  AND "status" IN ('active', 'trial')
  AND "slug" IN (
    'artisan-metal-works', 'bulk-bark', 'divine-domain', 'evntrace-com',
    'exegesis-ventures', 'get-probed', 'house-of-exegesis', 'iron-haven-fitness',
    'mark-joseph-jr-co', 'roguedefender-law', 'sacred-wild', 'starwise-ventures',
    'tokns', 'upright-prospects'
  );
