const { sendOpsAlert } = require('./opsAlerts');

/**
 * "A cancelled order's card hold may still be on the customer's card."
 *
 * A cancel releases the hold by asking Stripe. When Stripe cannot be reached or
 * refuses, the failure was only written to the server log: the order showed as
 * cancelled while the hold could sit on the card until it expired (about 7 days),
 * and nobody was told. This raises it to the owner (admin inbox + email).
 *
 * One alert per order per server run — the timeout job retries every 2 minutes
 * and must not send the same alert each time.
 */
const alerted = new Set();

function alertHoldNotReleased({ orderId, orderNumber, paymentIntentId, where, error }) {
  try {
    if (!orderId || alerted.has(orderId)) return;
    alerted.add(orderId);
    if (alerted.size > 5000) alerted.clear(); // never grows without limit
    const label = orderNumber || String(orderId).slice(0, 8);
    sendOpsAlert({
      type: 'card_hold_release_failed',
      title: `🔴 Card hold may not be released — order ${label}`,
      body:
        `Order ${label} was cancelled, but the server could not confirm that the hold on the customer's card was released` +
        `${error ? ` (${String(error).slice(0, 200)})` : ''}.\n\n` +
        `What to do: open Stripe → Payments, find ${paymentIntentId || 'this order\'s payment'}, and if it still shows "Uncaptured", cancel it there. ` +
        `If it already shows "Canceled" or "Refunded", nothing is needed.`,
      data: { order_id: orderId, payment_intent: paymentIntentId || null, where: where || null },
    });
  } catch (e) {
    console.error('[HOLD ALERT] failed:', e?.message);
  }
}

module.exports = { alertHoldNotReleased, _alerted: alerted };
