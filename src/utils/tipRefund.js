const { stripe } = require('../config/stripe');

/**
 * Refund every post-delivery tip charged for an order.
 *
 * Tips are separate off-session PaymentIntents (metadata.order_id + type='tip', see
 * POST /orders/:id/tip), charged on the SAME Stripe customer as the order's own PI.
 * The order's refund/void never touches them, so a fully-refunded order would otherwise
 * keep the shopper charged for the tip (#4).
 *
 * Implementation note: uses paymentIntents.list({customer}) — which is IMMEDIATELY
 * consistent — NOT paymentIntents.search, whose index lags up to ~a minute and (verified
 * in end-to-end testing) silently missed a tip refunded soon after it was charged.
 *
 * Call ONLY on a FULL refund or cancel (a partial refund / item-removal is still
 * delivered, so the driver keeps the tip). Best-effort: never throws. Returns the count
 * of tip charges refunded.
 *
 * @param {string} orderId
 * @param {string} orderPaymentIntentId  the order's own PI id — used to resolve the customer
 */
async function refundOrderTips(orderId, orderPaymentIntentId) {
  return (await refundOrderTipsDetailed(orderId, orderPaymentIntentId)).refunded;
}

/**
 * The same work, for a caller that must know when it could NOT be done:
 * { refunded: <count>, failed: <true when Stripe could not be asked, or a tip charge
 * could not be refunded for any reason other than "already refunded"> }.
 * failed:true means a tip may still be charged — someone has to look. Never throws.
 */
async function refundOrderTipsDetailed(orderId, orderPaymentIntentId) {
  let refunded = 0;
  let failed = false;
  try {
    if (!orderPaymentIntentId) return { refunded, failed };
    const orderPi = await stripe.paymentIntents.retrieve(orderPaymentIntentId);
    const customerId = orderPi.customer;
    if (!customerId) return { refunded, failed }; // no customer => a saved-card tip was never possible

    // list() reflects just-created PIs immediately (search() does not). 100 covers a
    // realistic per-customer history; a tip is always refunded within days of the order.
    const list = await stripe.paymentIntents.list({ customer: customerId, limit: 100 });
    for (const pi of list.data) {
      if (pi.metadata?.order_id !== orderId || pi.metadata?.type !== 'tip') continue;
      if (pi.status !== 'succeeded') continue; // only captured tips can be refunded
      try {
        await stripe.refunds.create({ payment_intent: pi.id });
        refunded += 1;
      } catch (e) {
        // already refunded — Stripe blocks double-refunds; anything else is a tip
        // that is still charged.
        if (!/already.*refund/i.test(e?.message || '')) {
          failed = true;
          console.warn('[TIP REFUND] could not refund tip', pi.id, 'for order', orderId, e?.message);
        }
      }
    }
    return { refunded, failed };
  } catch (e) {
    console.warn('[TIP REFUND] failed for order', orderId, e?.message);
    return { refunded, failed: true };
  }
}

module.exports = { refundOrderTips, refundOrderTipsDetailed };
