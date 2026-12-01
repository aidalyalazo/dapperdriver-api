-- 039: Ledger of stock changes DapperDriver owes a boutique's own store.
--
-- When a DapperDriver order sells a product that came from a connected store
-- (Shopify today), that store's stock has to go down by the same amount, and
-- come back if the order is cancelled. Each such change is one row here:
--
--   direction 'decrement'  — the order took stock          (-quantity in the store)
--   direction 'restore'    — the order was cancelled       (+quantity in the store)
--
-- The row is written BEFORE the store is called and marked done AFTER, so a
-- failed or interrupted call is retried by a background job instead of being
-- lost, and the unique key makes each change happen at most once per order line.
-- The product sync reads the rows that the store has not confirmed yet, so a
-- re-sync never hands back stock that a DapperDriver order already sold.
--
-- Status: pending → processing → done
--         pending/processing → failed   (gave up after retries; admins alerted)
--         pending → void                (cancelled before it was ever applied,
--                                        or nothing to adjust in the store)
--         processing → unknown          (the call's outcome could not be
--                                        confirmed; needs a human look)
--
-- Idempotent; safe to re-run. Service-role only (RLS on, no policies).

CREATE TABLE IF NOT EXISTS integration_stock_adjustments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id        uuid        NOT NULL,
  product_id      uuid        NOT NULL,
  integration_id  uuid        NOT NULL,
  platform        text        NOT NULL,
  size            text        NOT NULL DEFAULT '',
  color           text        NOT NULL DEFAULT '',
  quantity        integer     NOT NULL CHECK (quantity > 0),
  direction       text        NOT NULL CHECK (direction IN ('decrement', 'restore')),
  status          text        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'done', 'failed', 'void', 'unknown')),
  attempts        integer     NOT NULL DEFAULT 0,
  last_error      text,
  -- Where in the store the change was applied (location + inventory item), so a
  -- restore goes back to exactly the same place.
  external_ref    jsonb,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  done_at         timestamptz,
  CONSTRAINT integration_stock_adjustments_once
    UNIQUE (order_id, product_id, size, color, direction)
);

CREATE INDEX IF NOT EXISTS integration_stock_adjustments_due
  ON integration_stock_adjustments (next_attempt_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS integration_stock_adjustments_by_integration
  ON integration_stock_adjustments (integration_id, status);

CREATE INDEX IF NOT EXISTS integration_stock_adjustments_by_order
  ON integration_stock_adjustments (order_id);

ALTER TABLE integration_stock_adjustments ENABLE ROW LEVEL SECURITY;
