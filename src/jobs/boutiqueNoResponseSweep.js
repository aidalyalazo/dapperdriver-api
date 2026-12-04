const cron = require('node-cron');
const { supabaseAdmin } = require('../config/supabase');
const { sendOrderNotification } = require('../services/fcmService');
const { getPlatformSettingJson } = require('../utils/platformSettings');
const { sendOpsAlert } = require('../utils/opsAlerts');
const { boutiqueTimezone, STATE_TZ, partsInTz, utcFromWallClock } = require('../services/orderService');
const { normalizeState } = require('../utils/usStates');

/**
 * Paid order the boutique never starts.
 *
 * Once the card is authorised an order sits at 'confirmed' until the boutique taps
 * "Accept & Prepare" (→ 'preparing'). Nothing chased a boutique that never did: the
 * shopper waited with a hold on their card until staleAuthSweep cancelled it near
 * day 6. This job turns the wait into two steps:
 *
 *  1. REMIND_AFTER_MINUTES after it became confirmed → one reminder to the boutique
 *     (push + in-app row) and one alert to the owner (admin inbox + email). Once per
 *     order — marked in order_timeline by label, the way stalledOrderSweep marks its
 *     search restarts, so it survives a deploy.
 *  2. CANCEL_AFTER_MINUTES (express: CANCEL_AFTER_MINUTES_EXPRESS) → cancel it and
 *     queue the card release the same way the no-driver sweep does
 *     (payment_status=refund_pending → orderTimeoutProcessor voids/refunds, restores
 *     stock and tells the shopper). The boutique and the owner are told from here.
 *
 * The clock only runs while the boutique is OPEN (boutique_hours, read in the
 * boutique's own timezone): an order paid at 11pm is not cancelled overnight.
 * Delivery and pickup orders alike — both wait on the same tap.
 *
 * The automatic cancel is deliberately narrow. It happens ONLY when all of these hold:
 *   - the boutique has usable opening hours saved (no hours, or a day whose closing
 *     time is not after its opening time — an AM/PM slip reads like that — means we
 *     cannot know it is open, so the order is reminded + the owner alerted, and a
 *     person decides);
 *   - its state maps to a known timezone (otherwise "open" would be read on the wrong clock);
 *   - the reminder that WARNED of the cancel was sent on an EARLIER run and its mark is
 *     readable in order_timeline, and the boutique then had at least (cancel − remind)
 *     more open minutes to act — so a backlog met on the first run after a deploy is
 *     reminded, never cancelled cold. A reminder that told the owner "no automatic
 *     cancel" is written under a different label and never counts as that warning:
 *     saving hours afterwards does not arm a cancel on an order already reminded;
 *   - with a schedule, the reminder itself is only sent while the boutique is open, so
 *     the warning is seen during opening hours and not the moment after closing;
 *   - the card is only AUTHORISED (a hold to release). A captured payment is a refund
 *     decision for the owner, not for a timer.
 * Anything else stays with the owner, who has already been alerted; staleAuthSweep
 * remains the backstop before the card hold expires.
 *
 * "Became confirmed" = the 'confirmed' row the DB trigger writes to order_timeline;
 * if that cannot be read, orders.updated_at (set by updateOrderStatus on the move).
 * There is no confirmed_at column. Both can only run late, never early.
 */
const REMIND_AFTER_MINUTES         = 10; // open minutes at 'confirmed' before the reminder + owner alert
const CANCEL_AFTER_MINUTES         = 45; // open minutes at 'confirmed' before cancel + card release
const CANCEL_AFTER_MINUTES_EXPRESS = 20; // the same, for express orders
// Owner override without a deploy: platform_settings row with this key, value
// {"remind_minutes":10,"cancel_minutes":45,"cancel_minutes_express":20}. A missing
// row, a missing field or a value that is not a number ≥ 1 falls back to the above.
const SETTINGS_KEY = 'boutique_start_timeout';

const REMINDER_LABEL = 'Boutique Reminded (Not Started)';           // warned: will be auto-cancelled
const REMINDER_NO_CANCEL_LABEL = 'Boutique Reminded (No Auto-Cancel)'; // reminded; owner told a person must decide
const REMINDER_LABELS = [REMINDER_LABEL, REMINDER_NO_CANCEL_LABEL];
const CANCEL_LABEL   = 'Auto-Cancelled (Boutique No Response)';
const QUERY_CAP = 100;
const MAX_ORDER_AGE_DAYS = 7; // older rows are left alone (staleAuthSweep / the owner handle them)
const MAX_DAYS_WALKED = 14;   // > MAX_ORDER_AGE_DAYS + 1, so the day walk is never cut short
const MIN_MINUTES_AFTER_REMINDER = 5; // floor if the owner sets cancel ≤ remind

// Second line of defence for "once per order" if the order_timeline mark cannot be
// written or read: at most one reminder per order per process.
const remindedThisProcess = new Set();

function positiveMinutes(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

async function loadTimings() {
  let s = {};
  try {
    s = (await getPlatformSettingJson(SETTINGS_KEY, {})) || {};
  } catch (_) { /* settings unreadable → defaults */ }
  return {
    remind:        positiveMinutes(s.remind_minutes, REMIND_AFTER_MINUTES),
    cancel:        positiveMinutes(s.cancel_minutes, CANCEL_AFTER_MINUTES),
    cancelExpress: positiveMinutes(s.cancel_minutes_express, CANCEL_AFTER_MINUTES_EXPRESS),
  };
}

const toMinutes = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };

/**
 * Why this boutique's saved hours cannot be used to time a cancel — or null when
 * they can. The hours editor is a free time picker, so a closing time that is not
 * after the opening time is far more likely a slip (7:00 for 19:00) than a boutique
 * open past midnight; reading it as "open all night" would cancel orders overnight.
 */
function scheduleIssue(hoursRows) {
  const open = (hoursRows || []).filter((r) => !r.is_closed && r.open_time && r.close_time);
  if (open.length === 0) return 'the boutique has no opening hours saved';
  const bad = open.some((r) => {
    const o = toMinutes(r.open_time);
    const c = toMinutes(r.close_time);
    return !Number.isFinite(o) || !Number.isFinite(c) || c <= o;
  });
  return bad ? "the boutique's opening hours have a closing time that is not after the opening time" : null;
}

/**
 * Minutes between two instants during which the boutique was open.
 * boutique_hours: day_of_week 0 = Sunday, local wall-clock open_time/close_time,
 * is_closed; no row for a day = closed that day.
 * With hours that cannot be used (scheduleIssue) this returns plain elapsed minutes —
 * the caller uses that for the reminder only and never cancels on it.
 */
function openMinutesBetween(hoursRows, tz, from, to) {
  const fromMs = from.getTime();
  const toMs = to.getTime();
  if (!(toMs > fromMs)) return 0;

  if (scheduleIssue(hoursRows)) return (toMs - fromMs) / 60000;

  const start = partsInTz(from, tz);
  // Walk the boutique's LOCAL calendar days from the day it was confirmed.
  const day = new Date(Date.UTC(start.year, start.month - 1, start.day));
  let total = 0;
  for (let i = 0; i < MAX_DAYS_WALKED; i++) {
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    if (utcFromWallClock(y, mo, d, 0, 0, tz).getTime() >= toMs) break; // this local day starts after "now"

    const row = hoursRows.find((r) => r.day_of_week === day.getUTCDay());
    if (row && !row.is_closed && row.open_time && row.close_time) {
      const openMins = toMinutes(row.open_time);
      const closeMins = toMinutes(row.close_time); // > openMins, or scheduleIssue would have said so
      const openAt = utcFromWallClock(y, mo, d, Math.floor(openMins / 60), openMins % 60, tz).getTime();
      const closeAt = utcFromWallClock(y, mo, d, Math.floor(closeMins / 60), closeMins % 60, tz).getTime();
      const a = Math.max(openAt, fromMs);
      const b = Math.min(closeAt, toMs);
      if (b > a) total += (b - a) / 60000;
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return total;
}

// Boutique row + its hours. Returns null when either read FAILS: an unreadable
// schedule must never be mistaken for "no hours = always open" and cancel a paid order.
async function loadBoutique(boutiqueId) {
  const [bRes, hRes] = await Promise.all([
    supabaseAdmin.from('boutiques')
      .select('id, name, state, user_id, fcm_token').eq('id', boutiqueId).maybeSingle(),
    supabaseAdmin.from('boutique_hours')
      .select('day_of_week, open_time, close_time, is_closed').eq('boutique_id', boutiqueId),
  ]);
  if (bRes.error || hRes.error || !bRes.data) {
    console.error('[BOUTIQUE NO-RESPONSE] could not read boutique/hours — skipping its orders this run:',
      boutiqueId, bRes.error?.message || hRes.error?.message || 'boutique not found');
    return null;
  }
  return { ...bRes.data, hours: hRes.data || [] };
}

async function confirmedAtOf(order) {
  let at = order.updated_at || order.created_at;
  try {
    const { data: rows, error } = await supabaseAdmin
      .from('order_timeline')
      .select('timestamp')
      .eq('order_id', order.id)
      .eq('status', 'confirmed')
      // Our own reminder marks are also written with status 'confirmed' — they are not
      // the moment the order was confirmed and must not restart the clock.
      .neq('label', REMINDER_LABEL)
      .neq('label', REMINDER_NO_CANCEL_LABEL)
      .order('timestamp', { ascending: true })
      .limit(1);
    if (!error && rows?.[0]?.timestamp) at = rows[0].timestamp;
  } catch (_) { /* fall back to updated_at */ }
  // Never before the order existed, whatever a stray row says.
  const ms = Math.max(new Date(at).getTime(), new Date(order.created_at).getTime());
  return new Date(ms);
}

async function tellBoutique(boutique, orderId, type, title, body) {
  const tokens = [boutique.fcm_token].filter(Boolean);
  if (tokens.length > 0) {
    await sendOrderNotification({ tokens, title, body, orderId })
      .catch((e) => console.warn('[BOUTIQUE NO-RESPONSE] boutique push failed:', e.message));
  }
  if (boutique.user_id) {
    await Promise.resolve(supabaseAdmin.from('notifications').insert({
      user_id:   boutique.user_id,
      type,
      title,
      body,
      data:      { order_id: orderId },
      is_read:   false,
      sent_push: tokens.length > 0,
    })).catch(() => {});
  }
}

async function sweepUnstartedOrders() {
  try {
    const timings = await loadTimings();
    const firstStep = Math.min(timings.remind, timings.cancel, timings.cancelExpress);
    // created_at is only a cheap pre-filter (an order cannot be confirmed before it
    // exists); the real clock is worked out per order below.
    const cutoff = new Date(Date.now() - firstStep * 60 * 1000).toISOString();
    const oldest = new Date(Date.now() - MAX_ORDER_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();

    const { data: orders, error } = await supabaseAdmin
      .from('orders')
      .select('id, order_number, created_at, updated_at, boutique_id, fulfillment_type, delivery_speed, total_amount, payment_status')
      .eq('status', 'confirmed')
      .in('payment_status', ['authorized', 'paid'])
      // orderTimeoutProcessor can only finish a cancel that has a PaymentIntent.
      .not('stripe_payment_intent_id', 'is', null)
      .lt('created_at', cutoff)
      .gt('created_at', oldest)
      .order('created_at', { ascending: true })
      .limit(QUERY_CAP);

    if (error) {
      console.error('[BOUTIQUE NO-RESPONSE] Query failed:', error.message);
      return;
    }

    const boutiques = new Map(); // one read per boutique per run
    const now = new Date();

    for (const order of orders || []) {
      try {
        if (!boutiques.has(order.boutique_id)) {
          boutiques.set(order.boutique_id, await loadBoutique(order.boutique_id));
        }
        const boutique = boutiques.get(order.boutique_id);
        if (!boutique) continue;

        // Timezone: resolve the state the way the rest of the API does ("Illinois" = "IL").
        // An unknown state still gets a reminder (on the default clock) but never a cancel.
        const stateCode = normalizeState(boutique.state);
        const knownTz = stateCode ? STATE_TZ[stateCode] : null;
        const tz = knownTz || boutiqueTimezone(boutique.state);
        const hoursProblem = scheduleIssue(boutique.hours);

        const confirmedAt = await confirmedAtOf(order);
        const waited = openMinutesBetween(boutique.hours, tz, confirmedAt, now);
        const isExpress = order.delivery_speed === 'express';
        const cancelAfter = isExpress ? timings.cancelExpress : timings.cancel;
        const ref = order.order_number || String(order.id).slice(0, 8);
        const where = boutique.name || `boutique ${String(order.boutique_id).slice(0, 8)}`;
        if (waited < Math.min(timings.remind, cancelAfter)) continue;

        // Why this order may not be cancelled by the timer (null = it may be).
        const noAutoCancel =
          hoursProblem ? hoursProblem
          : !knownTz ? "the boutique's state is not one we have a timezone for"
          : order.payment_status !== 'authorized' ? 'the payment has already been captured'
          : null;

        // The reminder marks (order_timeline, by label). Either label means "already
        // reminded — do not remind again". Only REMINDER_LABEL — the reminder that
        // warned of the cancel — is proof, for the cancel below, that the boutique was
        // warned on an earlier run.
        const { data: marks, error: markErr } = await supabaseAdmin
          .from('order_timeline')
          .select('label, timestamp')
          .eq('order_id', order.id)
          .in('label', REMINDER_LABELS)
          .order('timestamp', { ascending: true });
        const warned = !markErr ? (marks || []).find((m) => m.label === REMINDER_LABEL) : null;
        const warnedAt = warned?.timestamp ? new Date(warned.timestamp) : null;
        const remindedBefore = !markErr && (marks || []).length > 0;

        // ── Not started in time: cancel + release the card ───────────────────
        if (remindedBefore) {
          // Reminded without a cancel warning (or the mark has no usable time): a person decides.
          if (!warnedAt || noAutoCancel || waited < cancelAfter) continue;
          const remindedAt = warnedAt;
          const sinceReminder = openMinutesBetween(boutique.hours, tz, remindedAt, now);
          const graceAfterReminder = Math.max(cancelAfter - timings.remind, MIN_MINUTES_AFTER_REMINDER);
          if (sinceReminder < graceAfterReminder) continue;

          // Atomic status gate — only acts if the boutique STILL has not started it
          // (their "Accept & Prepare" is guarded on 'confirmed' too, in updateOrderStatus)
          // and the card is still only authorised.
          const { data: cancelled, error: cancelErr } = await supabaseAdmin
            .from('orders')
            .update({ status: 'cancelled', payment_status: 'refund_pending', cancelled_at: new Date().toISOString(), decline_reason: 'boutique_no_response' })
            .eq('id', order.id)
            .eq('status', 'confirmed')
            .eq('payment_status', 'authorized')
            .select('id')
            .maybeSingle();
          if (cancelErr) console.error('[BOUTIQUE NO-RESPONSE] cancel write failed:', order.id, cancelErr.message);
          if (!cancelled) continue;

          await Promise.resolve(supabaseAdmin.from('order_timeline').insert({
            order_id: order.id,
            status: 'cancelled',
            label: CANCEL_LABEL, // label is NOT NULL
            notes: `Auto-cancelled: the boutique did not start the order within ${Math.round(cancelAfter)} open minutes (${isExpress ? 'express' : 'standard'}), ${Math.round(sinceReminder)} open minutes after its reminder. Card release queued.`,
          })).catch(() => {});

          // The shopper is told by orderTimeoutProcessor once the card is actually
          // released ("The boutique didn't respond in time…") — one message, not two.
          await tellBoutique(boutique, order.id, 'order_cancelled',
            'Order Cancelled — not started in time',
            `Order ${ref} was cancelled automatically because it was not started in time. The customer's payment is being returned and any held stock is restored.`);

          sendOpsAlert({
            type: 'boutique_no_response_cancelled',
            title: `🚨 Order auto-cancelled — ${where} never started it`,
            body: `Order ${ref} ($${Number(order.total_amount || 0).toFixed(2)}, ${order.fulfillment_type === 'pickup' ? 'pickup' : 'delivery'}${isExpress ? ', express' : ''}) sat paid and unstarted at ${where} for ${Math.round(waited)} open minutes. It was cancelled and the customer's card is being released (within about 2 minutes). Next: find out why the boutique did not respond.`,
            data: { order_id: order.id, boutique_id: order.boutique_id, waited_open_minutes: Math.round(waited) },
          });
          console.warn(`[BOUTIQUE NO-RESPONSE] cancelled order ${order.id} after ${Math.round(waited)} open min`);
          continue;
        }

        // ── Reminder + owner alert, once per order ───────────────────────────
        // (Never a cancel on this run: the boutique is always warned first.)
        if (waited < timings.remind) continue;
        if (remindedThisProcess.has(order.id)) continue;
        // With a usable schedule, remind only while the boutique is open — a warning
        // sent the minute after closing would start the cancel countdown unseen and
        // cost the order shortly after the doors open. It goes out at the next opening.
        if (!noAutoCancel && openMinutesBetween(boutique.hours, tz, new Date(now.getTime() - 60000), now) <= 0) continue;
        if (remindedThisProcess.size > 5000) remindedThisProcess.clear();
        remindedThisProcess.add(order.id);
        if (markErr) console.warn('[BOUTIQUE NO-RESPONSE] reminder mark unreadable — reminding once this process:', order.id, markErr.message);

        // Mark first: a crash after this line costs one reminder, never a repeat.
        // If the mark does not land the order is simply never auto-cancelled.
        const { error: markWriteErr } = await Promise.resolve(supabaseAdmin.from('order_timeline').insert({
          order_id: order.id,
          status: 'confirmed',   // the order's real status; the mark is the label
          // The once-only check counts both labels; only REMINDER_LABEL arms the cancel.
          label: noAutoCancel ? REMINDER_NO_CANCEL_LABEL : REMINDER_LABEL,
          timestamp: now.toISOString(), // read back as "when the boutique was warned"
          notes: noAutoCancel
            ? `Not started after ${Math.round(waited)} minutes — boutique reminded, owner alerted. No automatic cancel (${noAutoCancel}).`
            : `Not started after ${Math.round(waited)} open minutes — boutique reminded, owner alerted. Auto-cancel at ${Math.round(cancelAfter)}.`,
        })).catch((e) => ({ error: e }));
        if (markWriteErr) console.error('[BOUTIQUE NO-RESPONSE] reminder mark not saved (order will not be auto-cancelled):', order.id, markWriteErr.message);
        const willAutoCancel = !noAutoCancel && !markWriteErr;

        await tellBoutique(boutique, order.id, 'order_start_reminder',
          'Order waiting to be started',
          willAutoCancel
            ? `Order ${ref} is paid and still waiting. Open it and tap Accept & Prepare — an order that is not started is cancelled automatically.`
            : `Order ${ref} is paid and still waiting. Open it and tap Accept & Prepare.`);

        sendOpsAlert({
          type: 'boutique_not_started',
          title: `⚠️ Paid order not started — ${where}`,
          body: `Order ${ref} ($${Number(order.total_amount || 0).toFixed(2)}, ${order.fulfillment_type === 'pickup' ? 'pickup' : 'delivery'}${isExpress ? ', express' : ''}) has been paid and waiting at ${where} for ${Math.round(waited)} ${hoursProblem ? '' : 'open '}minutes without being started. The boutique was reminded. `
            + (willAutoCancel
              ? `It will be cancelled and the card released at ${Math.round(cancelAfter)} open minutes. Next: call the boutique.`
              : `It will NOT be cancelled automatically (${noAutoCancel || 'the reminder could not be recorded'}). Next: call the boutique, or cancel the order from the admin panel.`),
          data: { order_id: order.id, boutique_id: order.boutique_id, waited_open_minutes: Math.round(waited), auto_cancel: willAutoCancel },
        });
      } catch (e) {
        console.error('[BOUTIQUE NO-RESPONSE] order failed:', order.id, e.message);
      }
    }
  } catch (err) {
    console.error('[BOUTIQUE NO-RESPONSE] Fatal error:', err.message);
  }
}

cron.schedule('*/3 * * * *', sweepUnstartedOrders);
console.log('[BOUTIQUE NO-RESPONSE] Scheduled: every 3 minutes');

module.exports = { sweepUnstartedOrders, openMinutesBetween, scheduleIssue };
