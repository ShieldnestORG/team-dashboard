-- 0161_partner_hand_vetted.sql
-- A partner the owner visited in person carries hand_vetted = true. The
-- storefront prints "personally visited and verified this business" only for
-- those. A payment never sets it (since 2026-12-22 a paying partner is listed
-- automatically), so the default is false.
--
-- Backfill: the owner said on 2026-12-22 that every partner in the table that
-- day was visited ("all"). Rows created after this migration start false.

ALTER TABLE "partner_companies" ADD COLUMN IF NOT EXISTS "hand_vetted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "partner_companies" SET "hand_vetted" = true WHERE "created_at" < '2026-12-23T00:00:00Z';
