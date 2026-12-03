-- 041: Per-listing "keep our photos" mark for listings that come from a
-- connected store (Shopify).
--
-- The product sync replaces a store-synced listing's photos with the store's
-- set whenever they differ. A listing with keep_own_photos = true is skipped by
-- that step, so photos set by hand on our side stay. Everything else on the
-- listing (stock, sizes, price, status) keeps following the store.
--
-- Default false: every existing listing behaves exactly as before.
-- Additive and idempotent; safe to re-run. Run BEFORE deploying the API code
-- that reads the column (the sync selects it by name).

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS keep_own_photos boolean NOT NULL DEFAULT false;
