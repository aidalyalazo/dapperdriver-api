const { supabaseAdmin } = require('../config/supabase');
const { sendOpsAlert } = require('./opsAlerts');

/**
 * The owner's "a boutique just got an order" email.
 *
 * Sent once per order, at the same moment the boutique gets its own "New Order
 * Received" alert: when the payment is authorised and the order turns 'confirmed'
 * (orderService.updateOrderStatus). Goes out through sendOpsAlert, so it lands in
 * the admin inbox and — when RESEND_API_KEY is set — in the owner's email
 * (OPS_ALERT_EMAIL, or the owner's login email by default).
 *
 * It carries no customer name, address or contact details: the boutique, the
 * order number, what was bought and the money lines only.
 *
 * Never throws and is never awaited by the order flow: an email problem can
 * never slow down or fail an order.
 */

function money(n) {
  if (n === null || n === undefined || n === '') return '—';
  const v = Number(n);
  return Number.isFinite(v) ? `$${v.toFixed(2)}` : '—';
}

/** Pure: builds the subject and text. Exported for the test. */
function buildNewOrderEmail({ order, boutiqueName, items }) {
  const isPickup = order.fulfillment_type === 'pickup';
  const isRush = order.delivery_speed === 'express';
  const kind = isPickup ? 'Pickup' : (isRush ? 'Rush delivery' : 'Delivery');
  const number = order.order_number ? String(order.order_number) : '';
  const title = `🛍️ New order — ${boutiqueName}${number ? ` (${number})` : ''}`;

  const lines = (items || []).map((i) => {
    const qty = Number(i.quantity) || 1;
    const opts = [i.selected_size && `size ${i.selected_size}`, i.selected_color].filter(Boolean).join(', ');
    return `  • ${qty} × ${i.name || 'Item'}${opts ? ` (${opts})` : ''} — ${money(Number(i.unit_price) * qty)}`;
  });

  const placedAt = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  const body = [
    `${boutiqueName} just received a paid order.`,
    '',
    `Order: ${number || '(no number yet)'}`,
    `Type: ${kind}`,
    `Time: ${placedAt} ET`,
    '',
    'Items:',
    ...(lines.length ? lines : ['  (could not load the items — open the order in the admin panel)']),
    '',
    `Items total: ${money(order.subtotal)}`,
    `Order total charged to the customer: ${money(order.total_amount)}`,
    `Boutique earns: ${money(order.boutique_earnings)} · Your commission: ${money(order.dd_commission_amount)}`,
    '',
    'The boutique now has to accept it in the app. See it in the admin panel under Orders.',
  ].join('\n');

  return { title, body };
}

async function emailOwnerNewOrder(order) {
  try {
    if (!order || !order.id) return;
    const [boutiqueRes, itemsRes] = await Promise.all([
      supabaseAdmin.from('boutiques').select('name').eq('id', order.boutique_id).maybeSingle(),
      supabaseAdmin.from('order_items')
        .select('name, quantity, unit_price, selected_size, selected_color')
        .eq('order_id', order.id),
    ]);
    const boutiqueName = (boutiqueRes && boutiqueRes.data && boutiqueRes.data.name) || 'A boutique';
    const items = (itemsRes && itemsRes.data) || [];
    const { title, body } = buildNewOrderEmail({ order, boutiqueName, items });
    sendOpsAlert({
      type: 'owner_new_order',
      title,
      body,
      data: { order_id: order.id, boutique_id: order.boutique_id },
    });
  } catch (e) {
    console.warn('[ORDER] owner new-order email failed:', e && e.message);
  }
}

module.exports = { emailOwnerNewOrder, buildNewOrderEmail };
