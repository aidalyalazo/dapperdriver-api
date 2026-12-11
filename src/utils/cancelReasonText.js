/**
 * Plain words for the codes the server stamps on an order it cancels by itself
 * (orders.decline_reason). The app's tracking screen prints
 * `cancelled_reason ?? decline_reason` under "This order has been cancelled.",
 * so without this a shopper read a raw code such as "boutique_no_response".
 *
 * Used only to fill `cancelled_reason` in the order returned by GET /orders/:id
 * when that field is empty. The stored code is never changed: the jobs
 * (orderTimeoutProcessor and others) keep reading orders.decline_reason.
 *
 * The wording promises only what is true on every path for that code: these
 * orders are cancelled before the card is charged (the payment is a hold that is
 * released) or are refunded by the timeout processor.
 */
const SHOPPER_TEXT = {
  boutique_no_response: 'The boutique didn\'t respond in time, so we cancelled the order. You won\'t be charged for it.',
  boutique_timeout: 'The boutique didn\'t respond in time, so we cancelled the order. You won\'t be charged for it.',
  no_driver: 'We couldn\'t find an available driver, so we cancelled the order. You won\'t be charged for it.',
  uncollected_pickup: 'This pickup order wasn\'t collected in time, so we cancelled it. You won\'t be charged for it.',
  failed_delivery: 'We couldn\'t complete your delivery, so we cancelled the order. You won\'t be charged for the order.',
  stock_unavailable: 'An item in this order was no longer available, so we cancelled the order. You won\'t be charged for it.',
  auth_expiring_unfulfilled: 'This order couldn\'t be completed in time, so we cancelled it. You won\'t be charged for it.',
  auth_expired: 'The payment hold for this order ran out before it could be completed, so it was cancelled. You weren\'t charged.',
  pi_canceled: 'The payment for this order was cancelled, so the order was cancelled too. You weren\'t charged.',
  never_authorized: 'The payment for this order didn\'t go through, so it was cancelled. You weren\'t charged.',
  pi_resource_missing: 'The payment for this order didn\'t go through, so it was cancelled. You weren\'t charged.',
};

// Boutique and driver see the same screen in places; they get the fact without
// the customer's payment wording.
const STAFF_TEXT = {
  boutique_no_response: 'Cancelled automatically: the order was not started in time.',
  boutique_timeout: 'Cancelled automatically: the order was not started in time.',
  no_driver: 'Cancelled automatically: no driver was available.',
  uncollected_pickup: 'Cancelled automatically: the pickup was not collected in time.',
  failed_delivery: 'Cancelled: the delivery could not be completed.',
  stock_unavailable: 'Cancelled automatically: an item was no longer available.',
  auth_expiring_unfulfilled: 'Cancelled automatically: the order could not be completed in time.',
  auth_expired: 'Cancelled: the customer\'s payment hold ran out.',
  pi_canceled: 'Cancelled: the customer\'s payment was cancelled.',
  never_authorized: 'Cancelled: the customer\'s payment did not go through.',
  pi_resource_missing: 'Cancelled: the customer\'s payment did not go through.',
};

/**
 * @param {string|null|undefined} code  orders.decline_reason
 * @param {string|null} role            'shopper' | 'boutique' | 'driver' | 'admin' | null
 * @returns {string|null} friendly text, or null when the value is not one of our
 *   codes (free text someone typed is left exactly as it is)
 */
function cancelReasonText(code, role) {
  if (typeof code !== 'string') return null;
  const key = code.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(SHOPPER_TEXT, key)) return null;
  return (role === 'boutique' || role === 'driver') ? STAFF_TEXT[key] : SHOPPER_TEXT[key];
}

module.exports = { cancelReasonText };
