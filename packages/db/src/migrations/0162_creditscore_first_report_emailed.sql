-- 0162_creditscore_first_report_emailed.sql
-- When the buyer's first report email was confirmed sent. Null = still owed, so
-- a send lost to a restart or a storefront failure can be retried from the
-- stored report.
--
-- Backfill: every purchase that already left "pending" counts as emailed, so no
-- old buyer gets a surprise mail. A "pending" row stays null on purpose: nothing
-- retries it while unpaid, and if it is paid later it is still owed its report.

ALTER TABLE "creditscore_subscriptions" ADD COLUMN IF NOT EXISTS "first_report_emailed_at" timestamp with time zone;--> statement-breakpoint
UPDATE "creditscore_subscriptions" SET "first_report_emailed_at" = "updated_at"
WHERE "first_report_emailed_at" IS NULL AND "status" <> 'pending';
