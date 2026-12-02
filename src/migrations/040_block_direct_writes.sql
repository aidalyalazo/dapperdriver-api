-- 040_block_direct_writes.sql
-- Audit of Dec 2, 2026, blocker B1 (confirmed on the live database the same day).
--
-- PROBLEM
--   The "owner" access rules on these tables were created as FOR ALL, and the
--   roles used by the app (anon, authenticated) hold INSERT/UPDATE/DELETE. So a
--   signed-in user could change their OWN rows straight through the database
--   API with the public key from the app, skipping every check in the server:
--     drivers    -> a driver setting is_approved = true
--     boutiques  -> a boutique setting status, commission_rate, city_id
--     orders     -> a shopper lowering total_amount before capture, or inserting
--                   a "paid" order; a boutique raising boutique_earnings
--     shoppers   -> pointing stripe_customer_id at another customer
--
-- WHO WRITES THESE TABLES LEGITIMATELY
--   * the API            -> service role, which bypasses row-level security
--   * the admin panel    -> the admin's own login; passes is_admin()
--   * the mobile app     -> never (checked in 1.0.1 and 1.0.2: it only READS
--                           its own drivers row at login)
--
-- FIX
--   Leave every existing rule in place (reads keep working exactly as before)
--   and add RESTRICTIVE rules: an insert, update or delete on these tables
--   must ALSO pass is_admin(). Restrictive rules are ANDed with the others.
--   Also take write and truncate rights away from the signed-out public key.
--
-- Safe to run more than once. Undo: see the block at the bottom.

begin;

do $$
declare t text;
begin
  foreach t in array array['orders', 'order_items', 'drivers', 'boutiques', 'shoppers', 'driver_documents']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists no_direct_insert on public.%I', t);
    execute format('drop policy if exists no_direct_update on public.%I', t);
    execute format('drop policy if exists no_direct_delete on public.%I', t);
    execute format('create policy no_direct_insert on public.%I as restrictive for insert to public with check (public.is_admin())', t);
    execute format('create policy no_direct_update on public.%I as restrictive for update to public using (public.is_admin()) with check (public.is_admin())', t);
    execute format('create policy no_direct_delete on public.%I as restrictive for delete to public using (public.is_admin())', t);
  end loop;
end $$;

-- The signed-out public key never writes these tables.
revoke insert, update, delete, truncate on
  public.orders, public.order_items, public.drivers, public.boutiques, public.shoppers,
  public.driver_documents, public.products, public.payouts, public.platform_settings,
  public.boutique_integrations, public.integration_product_map
from anon;

-- Nobody empties a table through the API (TRUNCATE is not covered by row rules).
revoke truncate on
  public.orders, public.order_items, public.drivers, public.boutiques, public.shoppers,
  public.driver_documents, public.products, public.payouts, public.platform_settings,
  public.boutique_integrations, public.integration_product_map
from authenticated;

-- These two hold store connections and tokens and have no access rules at all:
-- make sure row-level security is on, so "no rule" means "no access".
alter table public.boutique_integrations enable row level security;
alter table public.integration_product_map enable row level security;

commit;

-- UNDO (only if something legitimate stops working):
--   do $$ declare t text; begin
--     foreach t in array array['orders','order_items','drivers','boutiques','shoppers','driver_documents'] loop
--       execute format('drop policy if exists no_direct_insert on public.%I', t);
--       execute format('drop policy if exists no_direct_update on public.%I', t);
--       execute format('drop policy if exists no_direct_delete on public.%I', t);
--     end loop; end $$;
