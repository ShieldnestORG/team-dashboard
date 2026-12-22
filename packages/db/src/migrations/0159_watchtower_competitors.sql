-- 0159_watchtower_competitors.sql
-- Watchtower — the competitor names a buyer types at checkout. The signup form
-- has sent them since June 2026 and the paid card promises side-by-side
-- competitor mentions, but nothing stored them.
--
--   - watchtower_subscriptions.competitors — string[] (at most 5 names). The
--     weekly run counts the answers that name each one and the digest carries
--     the counts. NULL = none named, which is every existing row.
--
-- Hand-written in the repo's forward-only convention (no drizzle
-- journal/snapshot), next free slot after 0158. Additive only: one nullable
-- column, IF NOT EXISTS, safe to apply against prod.

ALTER TABLE watchtower_subscriptions ADD COLUMN IF NOT EXISTS competitors JSONB;
