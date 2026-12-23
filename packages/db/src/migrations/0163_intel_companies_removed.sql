-- 0163_intel_companies_removed.sql
-- A holding table for directory entries taken off the public directory.
--
-- intel_companies is read by more than 40 queries (public list and detail,
-- search, sitemap, the feed crons). Moving a row here takes it out of all of
-- them at once, and it can be put back with one INSERT ... SELECT. The
-- discovery job treats slugs in this table as known, so it never adds them
-- again. Same columns as intel_companies, plus when and why.

CREATE TABLE IF NOT EXISTS "intel_companies_removed" (
  LIKE "intel_companies" INCLUDING DEFAULTS,
  "removed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "removed_reason" text
);
