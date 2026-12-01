/**
 * Price-changed guard for checkout.
 *
 * Store-synced prices can move every 15 minutes, and the server always charges
 * ITS price — so a shopper who opened checkout just before a change would be
 * charged an amount they never saw. An app that can show the new price and ask
 * again sends `price_check: true`; for it, a stale price stops the order before
 * anything is reserved or charged. Older app builds do not send the flag and
 * behave exactly as before.
 */
const cents = (n) => Math.round(Number(n) * 100);

/**
 * @param {Array<{product_id: string, unit_price: any}>} items   what the app sent
 * @param {Object<string, {price: any, name?: string}>} trusted  server rows by product id
 * @returns {Array<{product_id, name, old_price, new_price}>} one entry per PRODUCT whose price differs
 */
function findPriceChanges(items, trusted) {
  const seen = new Set();
  const out = [];
  for (const i of items || []) {
    const row = trusted && trusted[i.product_id];
    if (!row || row.price == null) continue;            // unknown products are rejected elsewhere
    if (i.unit_price == null || i.unit_price === '') continue; // no price sent: nothing to compare
    const sent = Number(i.unit_price);
    if (!Number.isFinite(sent)) continue;
    if (cents(sent) === cents(row.price) || seen.has(i.product_id)) continue;
    seen.add(i.product_id);
    out.push({
      product_id: i.product_id,
      name: row.name || 'An item',
      old_price: sent,
      new_price: parseFloat(row.price),
    });
  }
  return out;
}

function priceChangedError(changed) {
  const money = (n) => `$${Number(n).toFixed(2)}`;
  const message = changed.length === 1
    ? `The price of ${changed[0].name} changed from ${money(changed[0].old_price)} to ${money(changed[0].new_price)}. Please review your updated total.`
    : `The price of ${changed.length} items in your bag changed. Please review your updated total.`;
  return Object.assign(new Error(message), { status: 409, code: 'PRICE_CHANGED', changedItems: changed });
}

module.exports = { findPriceChanges, priceChangedError };
