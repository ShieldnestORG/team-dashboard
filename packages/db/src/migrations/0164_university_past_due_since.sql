-- 0164_university_past_due_since.sql
-- When a member's renewal payment first failed. The member area stays open for
-- two weeks from this date and the reminders count from it
-- (server/src/services/university-access.ts). Only read while status is
-- 'past_due'; set by the Stripe webhook, cleared when a payment goes through.
--
-- Backfill: a member who is already past_due gets the moment of this deploy as
-- their date, so nobody loses the two weeks or the reminders.

ALTER TABLE "university_members" ADD COLUMN IF NOT EXISTS "past_due_since" timestamp with time zone;--> statement-breakpoint
UPDATE "university_members" SET "past_due_since" = now()
WHERE "status" = 'past_due' AND "past_due_since" IS NULL;
