-- 0159_directory_listing_contact.sql
-- Directory listings keep the buyer's contact on the listing row.
--
-- The public enroll used to write it onto intel_companies, which is served by
-- the open /api/intel endpoints, before any payment (audit finding PDS-02).
-- Two nullable columns, so existing rows and older code keep working. Apply
-- before deploying the code that reads them: a select of directory_listings
-- names every column in the schema.

ALTER TABLE "directory_listings" ADD COLUMN IF NOT EXISTS "contact_email" text;--> statement-breakpoint
ALTER TABLE "directory_listings" ADD COLUMN IF NOT EXISTS "contact_name" text;
