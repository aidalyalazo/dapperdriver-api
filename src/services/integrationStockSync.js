/**
 * Keeps a boutique's own store (Shopify) in step with DapperDriver orders.
 *
 *   order placed     → queueDecrements(orderId, items)   store stock goes down
 *   order cancelled  → queueRestores(orderId)            store stock comes back
 *   every minute     → processDue()                      applies / retries queued changes
 *   product sync     → unconfirmedByProduct(...)         what the store's numbers do NOT include yet
 *
 * Every change is a row in `integration_stock_adjustments` (migration 039),
 * written BEFORE the store is called. That gives three guarantees:
 *   - nothing is lost if the store is unreachable (the job retries with backoff);
 *   - each order line is applied at most once (unique key + claim-before-call);
 *   - a re-sync cannot hand back stock an order already sold (the sync subtracts
 *     whatever the store has not confirmed, and if this ledger cannot be read
 *     at all the sync refuses to RAISE any existing listing's stock).
 *
 * Nothing here may break checkout or cancellation: every public function
 * catches its own errors.
 *
 * Admin switch (platform_settings): integration_stock_push = {"enabled": false}
 * stops CALLING the store. Sales are still written to the ledger, so syncs keep
 * holding them back and they are sent when the switch is turned on again.
 */
const { supabaseAdmin } = require('../config/supabase');
const { getPlatformSettingJson } = require('../utils/platformSettings');

const TABLE = 'integration_stock_adjustments';
// Backoff is 30s, 1m, 2m … capped at 1h, so 30 attempts ≈ a day of trying.
const MAX_ATTEMPTS = 30;
const ALERT_AT_ATTEMPT = 8; // ≈ 2 hours of failures: tell the admins, keep trying
const STUCK_MINUTES = 10;
const DAY = 24 * 60 * 60 * 1000;

const norm = (v) => (v == null ? '' : String(v).trim());
const backoffMs = (attempts) => Math.min(60 * 60 * 1000, 30 * 1000 * 2 ** Math.max(0, attempts - 1));

const isMissingTable = (error) => !!error && (
  error.code === '42P01' || error.code === 'PGRST205'
  || /integration_stock_adjustments.*(does not exist|schema cache)|could not find the table/i.test(String(error.message || ''))
);
let warnedMissing = false;
function noteMissingTable() {
  if (warnedMissing) return;
  warnedMissing = true;
  console.warn('[StockSync] table integration_stock_adjustments is missing — run migration 039. Store stock is NOT being updated for orders.');
}

async function pushEnabled() {
  try {
    const setting = await getPlatformSettingJson('integration_stock_push', { enabled: true });
    return setting.enabled !== false;
  } catch (_) { return true; }
}

function platformAdapter(platform) {
  if (platform === 'shopify') return require('./shopifyService');
  return null; // Square / Lightspeed: not wired to this ledger yet.
}

async function alertAdmins(title, body, data) {
  try {
    const { notifyAdmins } = require('../utils/adminAlerts');
    await notifyAdmins({ type: 'integration_stock_sync', title, body, data });
  } catch (_) { /* alerting must never break the caller */ }
}

/** Collapse order lines to one entry per product + size + colour. Pure. */
function groupItems(items) {
  const by = new Map();
  for (const i of items || []) {
    const qty = Math.trunc(Number(i.quantity ?? i.qty ?? 0));
    if (!i.product_id || !(qty > 0)) continue;
    const size = norm(i.selected_size ?? i.size);
    const color = norm(i.selected_color ?? i.color);
    const key = `${i.product_id}|${size}|${color}`;
    const cur = by.get(key);
    if (cur) cur.quantity += qty;
    else by.set(key, { product_id: i.product_id, size, color, quantity: qty });
  }
  return [...by.values()];
}

/**
 * Order placed and our own stock already lowered: queue the same reduction for
 * the boutique's store, then try it straight away in the background.
 */
async function queueDecrements(orderId, items) {
  try {
    if (!orderId) return { queued: 0 };
    const lines = groupItems(items);
    if (!lines.length) return { queued: 0 };

    const { data: maps, error: mapErr } = await supabaseAdmin
      .from('integration_product_map')
      .select('dapper_product_id, integration_id, boutique_integrations(platform, status)')
      .in('dapper_product_id', [...new Set(lines.map((l) => l.product_id))]);
    if (mapErr) throw new Error(mapErr.message);
    const byProduct = new Map((maps || []).map((m) => [m.dapper_product_id, m]));

    // Due immediately whatever the clock difference between this server and the database.
    const dueNow = new Date(Date.now() - 60 * 1000).toISOString();
    const rows = [];
    for (const l of lines) {
      const m = byProduct.get(l.product_id);
      const platform = m && m.boutique_integrations && m.boutique_integrations.platform;
      if (!m || !platformAdapter(platform)) continue; // manual product, or a platform not on this ledger
      rows.push({
        order_id: orderId, product_id: l.product_id, integration_id: m.integration_id, platform,
        size: l.size, color: l.color, quantity: l.quantity, direction: 'decrement', next_attempt_at: dueNow,
      });
    }
    if (!rows.length) return { queued: 0 };

    const { error } = await supabaseAdmin.from(TABLE)
      .upsert(rows, { onConflict: 'order_id,product_id,size,color,direction', ignoreDuplicates: true });
    if (isMissingTable(error)) { noteMissingTable(); return { queued: 0, ledgerMissing: true }; }
    if (error) throw new Error(error.message);

    // Don't make the shopper wait on the store's API; the job is the safety net.
    setImmediate(() => { processDue({ orderId }).catch((e) => console.error('[StockSync] immediate push failed:', e.message)); });
    return { queued: rows.length };
  } catch (e) {
    console.error(`[StockSync] could not queue store stock reduction for order ${orderId}:`, e.message);
    await alertAdmins('⚠️ Store stock not updated', `Order ${orderId}: the boutique's store could not be told about this sale (${e.message}). Its stock there may be too high.`, { order_id: orderId });
    return { queued: 0, error: e.message };
  }
}

/**
 * Order cancelled and our own stock given back: give the store's stock back
 * too — the same units fn_restore_order_stock returns to ours: never for a line
 * the boutique flagged unavailable, and only the quantity still on the line if
 * the boutique removed part of it. A reduction that never reached the store is
 * cancelled instead of being sent and undone.
 */
async function queueRestores(orderId) {
  try {
    if (!orderId) return { queued: 0, voided: 0 };
    const { data: decs, error } = await supabaseAdmin.from(TABLE)
      .select('id, product_id, integration_id, platform, size, color, quantity, status')
      .eq('order_id', orderId).eq('direction', 'decrement');
    if (isMissingTable(error)) { noteMissingTable(); return { queued: 0, voided: 0, ledgerMissing: true }; }
    if (error) throw new Error(error.message);
    if (!decs || !decs.length) return { queued: 0, voided: 0 };

    const { data: items, error: itemsErr } = await supabaseAdmin.from('order_items')
      .select('product_id, selected_size, selected_color, quantity, unavailable').eq('order_id', orderId);
    if (itemsErr) throw new Error(itemsErr.message);
    // Units still on the order per product + size + colour (unavailable lines count as 0).
    const remaining = new Map();
    for (const i of items || []) {
      const k = `${i.product_id}|${norm(i.selected_size)}|${norm(i.selected_color)}`;
      const q = i.unavailable === true ? 0 : Math.max(0, Math.trunc(Number(i.quantity) || 0));
      remaining.set(k, (remaining.get(k) || 0) + q);
    }

    let queued = 0, voided = 0;
    for (const d of decs) {
      const k = `${d.product_id}|${d.size}|${d.color}`;
      // No order line at all (the order failed before its items were saved): everything goes back.
      const giveBack = remaining.has(k) ? Math.min(d.quantity, remaining.get(k)) : d.quantity;

      // Not sent yet (or still failing): cancel it rather than send and undo —
      // unless part of it must stand (units the boutique said it does not have).
      if (giveBack === d.quantity) {
        const { data: voidedRows, error: voidErr } = await supabaseAdmin.from(TABLE)
          .update({ status: 'void', last_error: 'order cancelled before the store was updated', updated_at: new Date().toISOString() })
          .eq('id', d.id).in('status', ['pending', 'failed']).select('id');
        if (voidErr) throw new Error(voidErr.message);
        if (voidedRows && voidedRows.length) { voided++; continue; }
      }
      if (giveBack <= 0) continue;

      // Applied, in flight, or uncertain: queue the give-back. processDue only
      // applies it once the reduction is confirmed.
      const { error: insErr } = await supabaseAdmin.from(TABLE).upsert([{
        order_id: orderId, product_id: d.product_id, integration_id: d.integration_id, platform: d.platform,
        size: d.size, color: d.color, quantity: giveBack, direction: 'restore',
        next_attempt_at: new Date(Date.now() - 60 * 1000).toISOString(),
      }], { onConflict: 'order_id,product_id,size,color,direction', ignoreDuplicates: true });
      if (insErr) throw new Error(insErr.message);
      queued++;
    }
    if (queued) setImmediate(() => { processDue({ orderId }).catch((e) => console.error('[StockSync] immediate restore failed:', e.message)); });
    return { queued, voided };
  } catch (e) {
    console.error(`[StockSync] could not queue store stock give-back for order ${orderId}:`, e.message);
    await alertAdmins('⚠️ Store stock not returned', `Order ${orderId} was cancelled but the boutique's store could not be given its stock back (${e.message}).`, { order_id: orderId });
    return { queued: 0, voided: 0, error: e.message };
  }
}

/** Apply one claimed row. Returns the patch to write back; throws to retry. */
async function applyRow(row) {
  const adapter = platformAdapter(row.platform);
  if (!adapter) return { status: 'void', last_error: `platform ${row.platform} is not supported` };

  const opts = {};
  if (row.direction === 'restore') {
    const { data: dec, error } = await supabaseAdmin.from(TABLE)
      .select('status, external_ref').eq('order_id', row.order_id).eq('product_id', row.product_id)
      .eq('size', row.size).eq('color', row.color).eq('direction', 'decrement').maybeSingle();
    if (error) throw new Error(`could not read the matching reduction: ${error.message}`); // retry, never void on a read error
    if (!dec || dec.status === 'void' || dec.status === 'failed') return { status: 'void', last_error: 'the reduction never reached the store, nothing to give back' };
    if (dec.status === 'pending' || dec.status === 'processing') return { status: 'pending', defer: true };
    if (dec.status === 'unknown') return { status: 'unknown', last_error: 'the matching reduction is unconfirmed; check the store by hand' };
    if (dec.external_ref && dec.external_ref.location_id) opts.ref = dec.external_ref;
  }
  // A previous try that got no clear answer left a note of the level it saw.
  if (row.external_ref && row.external_ref.check) opts.verify = row.external_ref.check;

  const delta = row.direction === 'decrement' ? -row.quantity : row.quantity;
  const out = await adapter.adjustStock(row.product_id, delta, row.size || null, row.color || null, opts);
  if (!out.applied) return { status: 'void', last_error: out.reason || 'nothing to adjust in the store' };
  return { status: 'done', external_ref: out.ref || null, done_at: new Date().toISOString(), last_error: null };
}

/**
 * Apply queued changes that are due. Safe to run concurrently: a row is
 * claimed (pending → processing) before the store is called.
 */
async function processDue({ orderId = null, limit = 25 } = {}) {
  const summary = { done: 0, retry: 0, failed: 0, void: 0, unknown: 0, deferred: 0 };
  if (!(await pushEnabled())) return summary;

  let q = supabaseAdmin.from(TABLE).select('*').eq('status', 'pending')
    .lte('next_attempt_at', new Date().toISOString())
    // Reductions before give-backs, oldest first.
    .order('direction', { ascending: true }).order('created_at', { ascending: true }).limit(limit);
  if (orderId) q = q.eq('order_id', orderId);
  const { data: due, error } = await q;
  if (isMissingTable(error)) { noteMissingTable(); return summary; }
  if (error) { console.error('[StockSync] could not read due rows:', error.message); return summary; }

  for (const row of due || []) {
    const { data: claimed } = await supabaseAdmin.from(TABLE)
      .update({ status: 'processing', attempts: row.attempts + 1, updated_at: new Date().toISOString() })
      .eq('id', row.id).eq('status', 'pending').select('id, attempts');
    if (!claimed || !claimed.length) continue; // someone else has it
    const attempts = claimed[0].attempts;

    let patch;
    try {
      patch = await applyRow(row);
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 500);
      if (e && e.ambiguous) {
        patch = { status: 'unknown', last_error: msg };
        await alertAdmins('⚠️ Store stock change unconfirmed', `Order ${row.order_id}: a ${row.direction} of ${row.quantity} could not be confirmed in the boutique's store. Check that product's stock there.`, { adjustment_id: row.id, order_id: row.order_id, product_id: row.product_id });
      } else if (attempts >= MAX_ATTEMPTS) {
        patch = { status: 'failed', last_error: msg };
        await alertAdmins('⚠️ Store stock change failed', `Order ${row.order_id}: a ${row.direction} of ${row.quantity} could not be applied to the boutique's store after ${attempts} tries (${msg}). Correct that product's stock in the store by hand.`, { adjustment_id: row.id, order_id: row.order_id, product_id: row.product_id });
      } else {
        patch = { status: 'pending', last_error: msg, next_attempt_at: new Date(Date.now() + backoffMs(attempts)).toISOString() };
        // Remember the level seen by a try that got no clear answer, so the
        // next try can tell whether that one landed late.
        if (e && e.check) patch.external_ref = { check: e.check };
        if (attempts === ALERT_AT_ATTEMPT) {
          await alertAdmins('⚠️ Store stock change keeps failing', `Order ${row.order_id}: a ${row.direction} of ${row.quantity} has failed ${attempts} times (${msg}). Still retrying.`, { adjustment_id: row.id, order_id: row.order_id, product_id: row.product_id });
        }
      }
    }

    const { defer, ...fields } = patch;
    if (defer) {
      // Waiting on its reduction: not a failed attempt.
      fields.attempts = row.attempts;
      fields.next_attempt_at = new Date(Date.now() + 30 * 1000).toISOString();
    }
    const write = () => supabaseAdmin.from(TABLE)
      .update({ ...fields, updated_at: new Date().toISOString() }).eq('id', row.id).eq('status', 'processing');
    let { error: writeErr } = await write();
    if (writeErr) ({ error: writeErr } = await write()); // one more go before the row is left to flagStuck
    if (writeErr) console.error(`[StockSync] could not record the outcome of ${row.id} (${fields.status}):`, writeErr.message);

    if (defer) summary.deferred++;
    else if (fields.status === 'pending') summary.retry++;
    else summary[fields.status] = (summary[fields.status] || 0) + 1;
  }
  return summary;
}

/**
 * A row left 'processing' means the process died mid-call: we cannot know
 * whether the store was changed, so it is never retried automatically.
 */
async function flagStuck() {
  const cutoff = new Date(Date.now() - STUCK_MINUTES * 60 * 1000).toISOString();
  const { data: stuck, error } = await supabaseAdmin.from(TABLE)
    .update({ status: 'unknown', last_error: 'interrupted while calling the store; outcome not known', updated_at: new Date().toISOString() })
    .eq('status', 'processing').lt('updated_at', cutoff).select('id, order_id, product_id, direction, quantity');
  if (error || !stuck || !stuck.length) return 0;
  for (const r of stuck) {
    await alertAdmins('⚠️ Store stock change unconfirmed', `Order ${r.order_id}: a ${r.direction} of ${r.quantity} was interrupted. Check that product's stock in the boutique's store.`, { adjustment_id: r.id, order_id: r.order_id, product_id: r.product_id });
  }
  return stuck.length;
}

/**
 * Units per product + size that the store's numbers may NOT include yet, as of
 * a catalog read that started at `readStartedAt`: reductions the store has not
 * confirmed, plus ones confirmed after the read began (the read may have seen
 * the older number). Errs towards showing LESS stock, never more.
 *
 * Rows that will never be confirmed stop counting after a while so one dead
 * row cannot hide a unit forever (admins were alerted when it happened and are
 * expected to correct the store by hand): 'failed' after 7 days, 'unknown'
 * after 1 day.
 *
 * THROWS if the ledger cannot be read — the caller must then not raise stock.
 * Returns Map(product_id → Map(size → units)).
 */
async function unconfirmedByProduct(integrationId, readStartedAt) {
  const out = new Map();
  const add = (r) => {
    if (!out.has(r.product_id)) out.set(r.product_id, new Map());
    const m = out.get(r.product_id);
    m.set(r.size || '', (m.get(r.size || '') || 0) + r.quantity);
  };
  const since = new Date(new Date(readStartedAt).getTime() - 5000).toISOString(); // clock slack
  const now = Date.now();

  const [open, late] = await Promise.all([
    supabaseAdmin.from(TABLE).select('product_id, size, quantity, status, created_at')
      .eq('integration_id', integrationId).eq('direction', 'decrement')
      .in('status', ['pending', 'processing', 'failed', 'unknown']).limit(5000),
    supabaseAdmin.from(TABLE).select('product_id, size, quantity')
      .eq('integration_id', integrationId).eq('direction', 'decrement').eq('status', 'done').gte('done_at', since).limit(5000),
  ]);
  if (open.error) throw new Error(open.error.message);
  if (late.error) throw new Error(late.error.message);
  for (const r of open.data || []) {
    const age = now - new Date(r.created_at).getTime();
    if (r.status === 'unknown' && age > DAY) continue;
    if (r.status === 'failed' && age > 7 * DAY) continue;
    add(r);
  }
  for (const r of late.data || []) add(r);
  return out;
}

/**
 * Take unconfirmed units out of a freshly mapped listing before it is saved.
 * Pure. `listing` has { stock, sizes, sizeInventory, variantStock }; `bySize`
 * is Map(size → units) for that product.
 */
function subtractUnconfirmed(listing, bySize) {
  if (!bySize || !bySize.size) return listing;
  const vs = listing.variantStock && typeof listing.variantStock === 'object' ? { ...listing.variantStock } : null;
  if (!vs || !Object.keys(vs).length) {
    let units = 0; for (const q of bySize.values()) units += q;
    return { ...listing, stock: Math.max(0, (Number(listing.stock) || 0) - units) };
  }
  const keyFor = (size) => Object.keys(vs).find((k) => k === size) || Object.keys(vs).find((k) => k.toLowerCase() === String(size).toLowerCase());
  let unsized = 0;
  for (const [size, units] of bySize) {
    const k = size ? keyFor(size) : null;
    if (k) vs[k] = Math.max(0, (Number(vs[k]) || 0) - units);
    else unsized += units; // size no longer exists in the store: take it off the total
  }
  return rebuild(listing, vs, unsized);
}

/**
 * When the ledger cannot be read we do not know what has been sold, so an
 * existing listing may only go DOWN this run: each size (and the total) is the
 * lower of the store's number and what we already show. Pure.
 * `current` is the saved product row: { stock, variant_stock }.
 */
function capToCurrent(listing, current) {
  if (!current) return listing;
  const vs = listing.variantStock && typeof listing.variantStock === 'object' ? { ...listing.variantStock } : null;
  const cur = current.variant_stock && typeof current.variant_stock === 'object' ? current.variant_stock : null;
  if (!vs || !Object.keys(vs).length) {
    return { ...listing, stock: Math.max(0, Math.min(Number(listing.stock) || 0, Number(current.stock) || 0)) };
  }
  if (!cur) return listing; // nothing comparable saved yet
  for (const k of Object.keys(vs)) vs[k] = Math.max(0, Math.min(Number(vs[k]) || 0, k in cur ? (Number(cur[k]) || 0) : 0));
  return rebuild(listing, vs, 0);
}

function rebuild(listing, vs, unsized) {
  const si = listing.sizeInventory && typeof listing.sizeInventory === 'object' ? { ...listing.sizeInventory } : listing.sizeInventory;
  if (si && typeof si === 'object') for (const k of Object.keys(si)) if (k in vs) si[k] = vs[k];
  return {
    ...listing,
    variantStock: vs,
    sizeInventory: si,
    sizes: (listing.sizes || []).filter((z) => (Number(vs[z]) || 0) > 0),
    stock: Math.max(0, Object.values(vs).reduce((a, b) => a + (Number(b) || 0), 0) - unsized),
  };
}

module.exports = {
  queueDecrements, queueRestores, processDue, flagStuck, unconfirmedByProduct, subtractUnconfirmed, capToCurrent,
  _internals: { groupItems, backoffMs, MAX_ATTEMPTS, ALERT_AT_ATTEMPT, isMissingTable },
};
