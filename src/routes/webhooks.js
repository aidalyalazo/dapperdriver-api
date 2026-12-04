const router = require('express').Router();
const { stripe } = require('../config/stripe');
const stripeService = require('../services/stripeService');
const { supabaseAdmin } = require('../config/supabase');
const orderService = require('../services/orderService');
const { notifyAdmins } = require('../utils/adminAlerts');
// The admin-inbox row notifyAdmins writes PLUS an email to the owner (when
// RESEND_API_KEY is set) — for the events where money is already at risk and the
// panel may not be open. Fire-and-forget; never throws.
const { sendOpsAlert } = require('../utils/opsAlerts');

/**
 * Stripe requires the raw request body to verify webhook signatures.
 * This router is mounted BEFORE express.json() in app.js.
 */

router.post(
  '/stripe',
  // Parse raw body for signature verification
  require('express').raw({ type: 'application/json' }),
  async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, endpointSecret);
    } catch (err) {
      console.error('[WEBHOOK] Signature verification failed:', err.message);
      return res.status(400).json({ error: `Webhook error: ${err.message}` });
    }

    console.log(`[WEBHOOK] Received event: ${event.type}`);

    try {
      // ── Try-on PI guard ────────────────────────────────────────────────────
      // Try-on PaymentIntents carry metadata.type starting with 'try_on_'.
      // Acknowledge and return early — do NOT fall through to the order branch.
      // The full try-on handler is added in Phase 1.
      const piMeta = event.data?.object?.metadata || {};
      if (piMeta.type && piMeta.type.startsWith('try_on_')) {
        await handleTryOnWebhook(event, piMeta);
        return res.json({ received: true });
      }

      // ── Tip PI guard ───────────────────────────────────────────────────────
      // A tip is a separate charge that carries the order's id (metadata.type
      // 'tip', see POST /orders/:id/tip). Its success or failure says nothing
      // about the ORDER's own payment, so it must never reach the order branches
      // below: a declined tip marked a delivered order 'failed' (its earnings
      // dropped out of cash-out), and a tip paid during delivery marked a
      // not-yet-captured order 'paid'. The tip route itself records the tip.
      if (piMeta.type === 'tip' && event.type.startsWith('payment_intent.')) {
        return res.json({ received: true });
      }

      switch (event.type) {

        // ── Payment authorized (manual-capture flow) ──────────────────────
        // With capture_method:'manual', the PI enters 'requires_capture' after
        // the shopper confirms their card. Stripe fires THIS event — not
        // payment_intent.succeeded — at that point. The actual capture (and
        // payment_intent.succeeded) happens later when the driver marks
        // the order as delivered and the server calls capturePaymentIntent().
        case 'payment_intent.amount_capturable_updated': {
          const pi = event.data.object;
          const orderId = pi.metadata?.order_id;
          if (!orderId) break;

          // Only act when the PI just became capturable (i.e. card authorised)
          if (pi.status !== 'requires_capture') break;

          console.log(`[WEBHOOK] PI authorized — amount_capturable: $${(pi.amount_capturable / 100).toFixed(2)}, order: ${orderId}`);

          // Mark payment as authorized (pre-auth hold on card) — unless the order
          // is ALREADY cancelled. One guarded write, so there is no gap between
          // "check the status" and "mark it authorised" for a cancel to slip into.
          // payment_confirmed_at is set only on the transition to 'paid', not here.
          const { data: marked } = await supabaseAdmin
            .from('orders')
            .update({ payment_status: 'authorized' })
            .eq('id', orderId)
            .neq('status', 'cancelled')
            .select('status');
          const pendingOrder = (marked || [])[0];

          if (!pendingOrder) {
            // Nothing was marked. If that is because the order is cancelled (it
            // timed out or was cancelled while the payment sheet was still open),
            // this is a hold on an order nothing will ever deliver or capture.
            const { data: late } = await supabaseAdmin
              .from('orders')
              .select('status, payment_status')
              .eq('id', orderId)
              .maybeSingle();
            // 'refund_pending' belongs to the timeout job (orderTimeoutProcessor):
            // within 2 minutes it releases the hold itself, then marks the order
            // refunded, gives its stock back and tells the shopper. Leave it be.
            // Any other cancelled order has no job looking at its hold — release
            // it here. Checked against the PaymentIntent's live state, so a
            // re-delivered old event does nothing.
            if (late?.status === 'cancelled' && late.payment_status !== 'refund_pending') {
              try {
                const live = await stripe.paymentIntents.retrieve(pi.id);
                if (live.status === 'requires_capture') {
                  await stripe.paymentIntents.cancel(pi.id);
                  console.warn(`[WEBHOOK] Order ${orderId} was already cancelled — released the late payment hold (${pi.id})`);
                  await notifyAdmins({
                    type: 'late_hold_released',
                    title: '⚠️ Payment hold released on a cancelled order',
                    body: `A card was authorised for order ${orderId} after the order had already been cancelled. The hold was released automatically — the customer was not charged, but may believe the order went through.`,
                    data: { order_id: orderId, payment_intent: pi.id },
                  }).catch(() => {});
                }
              } catch (e) {
                // Someone else may have released it between our look and our try.
                const now = await stripe.paymentIntents.retrieve(pi.id).catch(() => null);
                if (!now || now.status !== 'canceled') {
                  console.error(`[WEBHOOK] Could not release the late hold on cancelled order ${orderId}:`, e.message);
                  await notifyAdmins({
                    type: 'late_hold_release_failed',
                    title: '🔴 Hold on a cancelled order could NOT be released',
                    body: `A card was authorised for order ${orderId} after it was cancelled, and releasing the hold failed: ${e.message}. Cancel PaymentIntent ${pi.id} in Stripe.`,
                    data: { order_id: orderId, payment_intent: pi.id },
                  }).catch(() => {});
                }
              }
            }
            break;
          }

          // Advance order from 'pending' → 'confirmed'
          if (pendingOrder.status === 'pending') {
            await orderService.updateOrderStatus({
              orderId,
              newStatus: 'confirmed',
              actorId:   'stripe-webhook',
            });
            console.log(`[WEBHOOK] Order ${orderId} advanced to confirmed`);
          }
          break;
        }

        // ── Payment fully captured (delivery completed) ───────────────────
        case 'payment_intent.succeeded': {
          const pi = event.data.object;
          const orderId = pi.metadata?.order_id;
          if (!orderId) break;

          // Mark order as fully paid. Guarded: Stripe can retry this event days
          // later, and an unconditional write would clobber a 'refunded' (or
          // 'failed') status back to 'paid' — only transition from the states
          // that legitimately precede capture. (paid→paid is no longer rewritten,
          // which is fine for idempotency.)
          await supabaseAdmin
            .from('orders')
            .update({ payment_status: 'paid', payment_confirmed_at: new Date().toISOString() })
            .eq('id', orderId)
            .in('payment_status', ['pending', 'authorized']);

          // Advance order to 'confirmed' if it somehow never got confirmed
          // (e.g. if amount_capturable_updated was missed)
          const { data: order } = await supabaseAdmin
            .from('orders')
            .select('status')
            .eq('id', orderId)
            .single();

          if (order?.status === 'pending') {
            await orderService.updateOrderStatus({
              orderId,
              newStatus: 'confirmed',
              actorId:   'stripe-webhook',
            });
          }

          // Decision A (additive): on full capture convert holds → call decrementStock
          // This is idempotent — convertHolds is a no-op if holds are already converted.
          try {
            const { convertHolds } = require('../services/tryOnInventoryService');
            const { data: heldItems } = await supabaseAdmin
              .from('inventory_holds')
              .select('product_id')
              .eq('order_id', orderId)
              .eq('status', 'active');
            if (heldItems && heldItems.length > 0) {
              const keptIds = heldItems.map((h) => h.product_id);
              await convertHolds(orderId, 'order', keptIds);
              console.log(`[WEBHOOK] Decision A: converted ${keptIds.length} holds for order ${orderId}`);
            }
          } catch (holdErr) {
            // Non-fatal: hold conversion failure should not prevent order state advance
            console.error('[WEBHOOK] Hold conversion error on capture:', holdErr.message);
          }
          break;
        }

        // ── Payment failed ────────────────────────────────────────────────
        case 'payment_intent.payment_failed': {
          const pi = event.data.object;
          const orderId = pi.metadata?.order_id;
          if (!orderId) break;

          // A declined card does NOT end the checkout: the payment sheet stays
          // open and the shopper can try another card on the SAME PaymentIntent.
          // This used to cancel the order (and release its stock) on the first
          // decline, so a second card then authorised a hold on a cancelled order
          // while the app showed success. Now the order stays open: record the
          // failure only while it is still unpaid, and let the existing paths end
          // it — the app cancels when the sheet is dismissed, and the abandoned
          // sweep cancels (and voids) anything still unpaid after 15 minutes.
          // Guarded so a late or out-of-order failure event can never overwrite
          // an order that has since been authorised, paid, refunded or cancelled.
          await supabaseAdmin
            .from('orders')
            .update({ payment_status: 'failed' })
            .eq('id', orderId)
            .eq('status', 'pending')
            .eq('payment_status', 'pending');
          break;
        }

        // ── Refund processed ──────────────────────────────────────────────
        case 'charge.refunded': {
          const charge = event.data.object;
          const pi = charge.payment_intent;

          // M4: only mark FULLY refunded when the whole charge was refunded. A partial
          // refund must leave the order payout-eligible (payoutService requires
          // payment_status='paid') — otherwise the boutique/driver lose the unrefunded
          // remainder. Idempotent: never re-stamp an already-refunded order.
          if (charge.amount_refunded >= charge.amount) {
            const { data: refunded } = await supabaseAdmin
              .from('orders')
              .update({ payment_status: 'refunded', refunded_at: new Date().toISOString() })
              .eq('stripe_payment_intent_id', pi)
              .neq('payment_status', 'refunded')
              // 'refund_pending' = orderTimeoutProcessor is reversing this cancelled
              // order and made this refund itself. It stamps 'refunded' and THEN puts
              // the stock back and tells the shopper; stamping it from here first made
              // it skip both.
              .neq('payment_status', 'refund_pending')
              .select('id, order_number, status, driver_id, driver_paid, driver_earnings, tip');
            // POLICY GUARD (M27): a FULL refund issued from the Stripe dashboard
            // bypasses the API's refund policy (driver fee+tip never refunded; the
            // driver is always paid for completed work). payment_status='refunded'
            // makes the order payout-ineligible, silently stripping the driver's
            // pay — alert ops to pay the driver manually.
            for (const o of (refunded || [])) {
              if (['delivered', 'completed'].includes(o.status) && o.driver_id && o.driver_paid === false) {
                await notifyAdmins({
                  type: 'refund_stripped_driver_pay',
                  title: '⚠️ Full refund stripped driver pay',
                  body: `Order ${o.order_number || o.id} was FULLY refunded (likely via the Stripe dashboard) after the driver completed the delivery. The order is no longer payout-eligible, so the driver's $${Number(o.driver_earnings || 0).toFixed(2)} earnings + $${Number(o.tip || 0).toFixed(2)} tip will never sweep — pay the driver manually (policy: drivers are always paid for completed work).`,
                  data: { order_id: o.id, driver_id: o.driver_id },
                }).catch(() => {});
              }
            }
          } else {
            // Partial refund: record the amount, keep the order payout-eligible.
            await supabaseAdmin
              .from('orders')
              .update({ refund_amount: charge.amount_refunded / 100 })
              .eq('stripe_payment_intent_id', pi);
          }
          break;
        }

        // ── Boutique Connect account updated ──────────────────────────────
        case 'account.updated': {
          const account = event.data.object;
          const boutiqueId = account.metadata?.boutique_id;
          const driverId   = account.metadata?.driver_id;

          // `payouts_enabled` is the authoritative "can be paid" signal — we only
          // ever PAY these accounts (Connect transfers), never charge them. Write
          // the real `stripe_onboarded` column (there is NO stripe_onboarding_complete
          // column on the DB) so account.updated keeps the mirror fresh on ANY status
          // change, matching the /connect/return writer. Payout-readiness is still
          // checked live against Stripe at cash-out; this column is a convenience mirror.
          const onboarded = account.payouts_enabled === true;

          if (boutiqueId) {
            await supabaseAdmin
              .from('boutiques')
              .update({ stripe_onboarded: onboarded })
              .eq('stripe_account_id', account.id);
          }
          if (driverId) {
            await supabaseAdmin
              .from('drivers')
              .update({ stripe_onboarded: onboarded })
              .eq('stripe_account_id', account.id);
          }
          break;
        }

        // ── Transfer paid to boutique ─────────────────────────────────────
        // NOTE: boutique payouts are ON-DEMAND via cashOut() (payoutService.js),
        // guarded by a boutique_paid CAS. updateOrderStatus() only CAPTURES the
        // PaymentIntent — it does NOT transfer. So we do NOT transfer here either;
        // this handler exists only for logging / audit of Stripe-side transfers.
        case 'transfer.created': {
          const transfer = event.data.object;
          console.log(`[WEBHOOK] Transfer created: ${transfer.id} → destination ${transfer.destination}, amount $${(transfer.amount / 100).toFixed(2)}`);
          break;
        }

        // ── Payment intent cancelled ───────────────────────────────────────
        case 'payment_intent.canceled': {
          const pi = event.data.object;
          const orderId = pi.metadata?.order_id;
          if (!orderId) break;
          // Leave 'refund_pending' alone: that marks an order the timeout job
          // still has to finish (mark refunded + give its stock back). Stamping
          // 'cancelled' over it would hide the order from that job.
          // Leave 'pending' / 'failed' alone too: this event also fires when an
          // abandoned checkout's PaymentIntent is cancelled (by the app's cancel or
          // the 15-minute sweep) — a card that was never authorised. Stamping
          // 'cancelled' on those made them indistinguishable from an authorised
          // hold that was voided, so they showed up as cancelled orders
          // (orderService.paymentNeverAuthorised relies on this).
          await Promise.resolve(supabaseAdmin
            .from('orders')
            .update({ payment_status: 'cancelled' })
            .eq('id', orderId)
            .neq('payment_status', 'refund_pending')
            .not('payment_status', 'in', '("pending","failed")'))
            .catch(() => {});
          // Cancel the order itself if it's still open — this also restores the
          // inventory that was decremented at order creation (fn_restore_order_stock
          // inside updateOrderStatus). Previously this path only released holds
          // (which are disabled by default), so abandoned-checkout stock leaked.
          // updateOrderStatus throws on an already-terminal order → no double-restore.
          try {
            const { data: ord } = await supabaseAdmin
              .from('orders').select('status').eq('id', orderId).single();
            if (ord && !['cancelled', 'delivered', 'completed'].includes(ord.status)) {
              await orderService.updateOrderStatus({ orderId, newStatus: 'cancelled', actorId: 'stripe-webhook' });
            }
          } catch (e) {
            console.warn('[WEBHOOK] cancel-restore failed:', orderId, e.message);
          }
          // Legacy holds release (no-op unless inventory holds are enabled).
          try {
            const { releaseHoldsForOrder } = require('../services/tryOnInventoryService');
            await releaseHoldsForOrder(orderId);
          } catch (holdErr) {
            console.error('[WEBHOOK] Hold release error on cancel:', holdErr.message);
          }
          break;
        }

        // ── Payout paid to recipient bank account ─────────────────────────
        case 'payout.paid': {
          const payout = event.data.object;
          const payoutId = payout.metadata?.payout_id;
          if (payoutId) {
            // Idempotent: only the first delivery advances + notifies
            const { data: advanced } = await Promise.resolve(supabaseAdmin
              .from('payouts')
              .update({ status: 'paid', stripe_transfer_id: payout.id })
              .eq('id', payoutId)
              .neq('status', 'paid')
              .select('recipient_id, recipient_type, amount')
              .single())
              .catch(() => ({ data: null }));

            const payoutRecord = advanced;
            if (payoutRecord) {
              await Promise.resolve(supabaseAdmin
                .from('notifications')
                .insert({
                  user_id: payoutRecord.recipient_id,
                  type: 'payout_sent',
                  title: 'Payout Sent',
                  body: `Your payout of $${parseFloat(payoutRecord.amount).toFixed(2)} has been sent to your bank account.`,
                  data: { payout_id: payoutId },
                  is_read: false,
                  sent_push: false,
                }))
                .catch(() => {});
            }
          }
          break;
        }

        // ── Payout failed ─────────────────────────────────────────────────
        case 'payout.failed': {
          const payout = event.data.object;
          const payoutId = payout.metadata?.payout_id;
          if (payoutId) {
            await Promise.resolve(supabaseAdmin
              .from('payouts')
              .update({ status: 'failed' })
              .eq('id', payoutId))
              .catch(() => {});
          }
          console.error('[WEBHOOK] ⚠️ Payout FAILED:', payout.id, 'Payout record:', payoutId);
          // This used to be a log line only — nobody was told. A failed bank payout
          // means a boutique/driver is waiting on money that bounced.
          sendOpsAlert({
            type: 'payout_failed',
            title: '🚨 Bank payout failed',
            body: `Stripe payout ${payout.id} ($${((payout.amount || 0) / 100).toFixed(2)}) failed` +
                  `${payout.failure_message ? `: ${payout.failure_message}` : ''}. ` +
                  `Check the recipient's bank details in Stripe${payoutId ? ` (payout record ${payoutId})` : ''}.`,
            data: { stripe_payout_id: payout.id, payout_id: payoutId || null, amount: payout.amount, failure_code: payout.failure_code || null },
          });
          break;
        }

        // ── Chargeback / dispute filed on an ORDER charge ──────────────────
        // The biggest silent money-loss hole: the cardholder's bank claws back
        // funds, but the boutique/driver may already have been paid. We can't
        // safely auto-reverse payouts here (transfer→order mapping isn't 1:1 for
        // weekly driver batches), so surface it to ops IMMEDIATELY so they can
        // respond in Stripe before the deadline.
        case 'charge.dispute.created': {
          const dispute = event.data.object;
          const piId = dispute.payment_intent;
          if (!piId) break;
          const { data: order } = await supabaseAdmin
            .from('orders')
            .select('id, total_amount, boutique_paid, driver_paid, boutique_id')
            .eq('stripe_payment_intent_id', piId)
            .maybeSingle();
          if (!order) break; // not an order PI
          sendOpsAlert({
            type: 'chargeback',
            title: '⚠️ Chargeback filed',
            body: `Dispute on order ${order.id} for $${Number(order.total_amount).toFixed(2)}. ` +
                  `Boutique paid: ${order.boutique_paid}, driver paid: ${order.driver_paid}. ` +
                  `Submit evidence in the Stripe dashboard before the response deadline.`,
            data: { order_id: order.id, dispute_id: dispute.id, amount: dispute.amount, reason: dispute.reason },
          });
          await Promise.resolve(supabaseAdmin.from('order_timeline').insert({
            order_id: order.id, status: 'disputed', timestamp: new Date().toISOString(),
          })).catch(() => {});
          console.warn(`[WEBHOOK] Chargeback on order ${order.id} — dispute ${dispute.id}`);
          break;
        }

        // ── Transfer reversed (boutique/driver payout clawed back) ─────────
        case 'transfer.reversed': {
          const transfer = event.data.object;
          console.warn('[WEBHOOK] Transfer reversed:', transfer.id, 'amount:', transfer.amount_reversed);
          sendOpsAlert({
            type: 'transfer_reversed',
            title: '⚠️ Payout transfer reversed',
            body: `Stripe transfer ${transfer.id} was reversed ($${(transfer.amount_reversed / 100).toFixed(2)}). ` +
                  `Review the linked payout/order — the recipient may still show as paid.`,
            data: { transfer_id: transfer.id, amount_reversed: transfer.amount_reversed, destination: transfer.destination },
          });
          break;
        }

        default:
          console.log(`[WEBHOOK] Unhandled event type: ${event.type}`);
      }
    } catch (err) {
      console.error(`[WEBHOOK] Handler error for ${event.type}:`, err.message);
      // Return 200 so Stripe doesn't retry — log for manual review
    }

    res.json({ received: true });
  }
);

// ── Try-on webhook handler (separate branch — never touches order branch) ──────

async function handleTryOnWebhook(event, meta) {
  const sessionId = meta.session_id;
  if (!sessionId) return;

  try {
    switch (event.type) {

      // Fee PI authorized → advance booked → pickup_pending
      case 'payment_intent.amount_capturable_updated': {
        if (meta.type !== 'try_on_session_fee') break;
        const pi = event.data.object;
        if (pi.status !== 'requires_capture') break;

        await supabaseAdmin
          .from('try_on_sessions')
          .update({ status: 'pickup_pending', updated_at: new Date().toISOString() })
          .eq('id', sessionId)
          .eq('status', 'booked');  // idempotent — only advances from booked

        console.log(`[WEBHOOK/TryOn] Fee authorized — session ${sessionId} → pickup_pending`);
        break;
      }

      // Fee PI captured (on session completion)
      case 'payment_intent.succeeded': {
        if (!['try_on_session_fee', 'try_on_session_items'].includes(meta.type)) break;
        await supabaseAdmin
          .from('try_on_sessions')
          .update({ updated_at: new Date().toISOString() })
          .eq('id', sessionId);
        console.log(`[WEBHOOK/TryOn] PI succeeded — session ${sessionId} type=${meta.type}`);
        break;
      }

      // Any try-on PI cancelled → release holds + mark session cancelled
      case 'payment_intent.canceled': {
        const { releaseHoldsForSession } = require('../services/tryOnInventoryService');
        await releaseHoldsForSession(sessionId);

        await supabaseAdmin
          .from('try_on_sessions')
          .update({
            status:       'cancelled',
            cancelled_at: new Date().toISOString(),
            cancelled_by: 'stripe-webhook',
            updated_at:   new Date().toISOString(),
          })
          .eq('id', sessionId)
          .not('status', 'in', '("completed","cancelled")');

        console.log(`[WEBHOOK/TryOn] PI canceled — session ${sessionId} holds released`);
        break;
      }

      // Dispute filed — flag the shopper silently for admin review
      case 'charge.dispute.created': {
        await Promise.resolve(supabaseAdmin
          .from('try_on_shopper_flags')
          .insert({
            shopper_id:  meta.shopper_id,
            session_id:  sessionId,
            flag_type:   'dispute',
            severity:    'critical',
            notes:       `Stripe dispute on ${meta.type} PI — session ${sessionId}`,
          }))
          .catch(() => {});
        console.warn(`[WEBHOOK/TryOn] Dispute filed for session ${sessionId}`);
        break;
      }

      default:
        console.log(`[WEBHOOK/TryOn] Unhandled event: ${event.type} session=${sessionId}`);
    }
  } catch (err) {
    console.error(`[WEBHOOK/TryOn] Handler error for ${event.type}:`, err.message);
    // Return 200 to Stripe so it doesn't retry — log for manual review
  }
}

module.exports = router;
