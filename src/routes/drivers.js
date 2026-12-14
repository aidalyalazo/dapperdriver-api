const router = require('express').Router();
const { authenticate, requireRole } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { body } = require('express-validator');
const { validate } = require('../middleware/validate');
const { supabaseAdmin } = require('../config/supabase');
const { getPlatformSetting } = require('../utils/platformSettings');
const { fetchAllRows } = require('../utils/dbPaginate');

router.use(authenticate);

/**
 * Helper: get driver row ID from auth user ID.
 */
async function getDriverId(userId) {
  const { data, error } = await supabaseAdmin
    .from('drivers')
    .select('id')
    .eq('user_id', userId)
    .single();
  if (error || !data) return null;
  return data.id;
}

/**
 * GET /api/v1/drivers/me
 */
router.get(
  '/me',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const { data, error } = await supabaseAdmin
      .from('drivers')
      .select('*')
      .eq('user_id', req.userId)
      .single();

    if (error) throw Object.assign(new Error('Driver not found'), { status: 404 });
    res.json(data);
  })
);

/**
 * GET /api/v1/drivers/me/dashboard
 * Driver dashboard stats.
 */
router.get(
  '/me/dashboard',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const driverId = await getDriverId(req.userId);
    if (!driverId) return res.status(404).json({ error: 'Driver not found' });

    // M13: mirror /me/earnings exactly — delivered OR completed (pickup skips
    // 'delivered') AND payment captured — so the dashboard and earnings screen
    // can never show contradictory lifetime numbers again.
    const [deliveredRes, activeRes, earningsRes] = await Promise.all([
      supabaseAdmin
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('driver_id', driverId)
        .in('status', ['delivered', 'completed'])
        .eq('payment_status', 'paid'),
      supabaseAdmin
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('driver_id', driverId)
        .in('status', ['driver_assigned', 'picked_up', 'out_for_delivery']),
      fetchAllRows(() => supabaseAdmin
        .from('orders')
        .select('driver_earnings, tip')
        .eq('driver_id', driverId)
        .in('status', ['delivered', 'completed'])
        .eq('payment_status', 'paid')),
    ]);

    const totalEarnings = (earningsRes.data || []).reduce(
      (s, o) => s + parseFloat(o.driver_earnings || 0) + parseFloat(o.tip || 0), 0
    );

    res.json({
      total_deliveries: deliveredRes.count || 0,
      active_deliveries: activeRes.count || 0,
      total_earnings: totalEarnings.toFixed(2),
    });
  })
);

/**
 * PATCH /api/v1/drivers/me
 */
router.patch(
  '/me',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const allowed = ['full_name', 'phone', 'vehicle_make', 'vehicle_model',
                     'vehicle_year', 'vehicle_color', 'license_plate', 'city_id'];
    const updates = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => allowed.includes(k))
    );

    const { data, error } = await supabaseAdmin
      .from('drivers')
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq('user_id', req.userId)
      .select()
      .single();

    if (error) throw new Error(error.message);
    res.json(data);
  })
);

/**
 * PATCH /api/v1/drivers/me/status
 * Toggle driver availability (online | offline | busy).
 */
router.patch(
  '/me/status',
  requireRole('driver'),
  [
    body('status').isIn(['online', 'offline', 'busy']).withMessage('Invalid status'),
    validate,
  ],
  asyncHandler(async (req, res) => {
    // A suspended driver cannot lift their own suspension with the online/offline
    // switch (this route used to overwrite 'suspended' with whatever was sent).
    // Read first for a clear refusal; the update below repeats the condition so a
    // suspension that lands between the two steps still wins.
    const { data: current, error: readErr } = await supabaseAdmin
      .from('drivers').select('id, status').eq('user_id', req.userId).maybeSingle();
    if (readErr) throw new Error(readErr.message);
    if (!current) return res.status(404).json({ error: 'Driver profile not found.' });
    const suspendedReply = { error: 'Your driver account is suspended. Please contact support.', code: 'ACCOUNT_SUSPENDED' };
    if (current.status === 'suspended') return res.status(403).json(suspendedReply);

    const { data, error } = await supabaseAdmin
      .from('drivers')
      .update({ status: req.body.status, updated_at: new Date().toISOString() })
      .eq('id', current.id)
      .or('status.is.null,status.neq.suspended')
      .select('id, status')
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) return res.status(403).json(suspendedReply);
    res.json(data);
  })
);

/**
 * PATCH /api/v1/drivers/me/location
 * Update driver's current GPS coordinates.
 */
router.patch(
  '/me/location',
  requireRole('driver'),
  [
    body('lat').isFloat({ min: -90, max: 90 }).withMessage('lat must be between -90 and 90'),
    body('lng').isFloat({ min: -180, max: 180 }).withMessage('lng must be between -180 and 180'),
    validate,
  ],
  asyncHandler(async (req, res) => {
    const { lat, lng } = req.body;

    const { error } = await supabaseAdmin
      .from('drivers')
      .update({
        current_lat: lat,
        current_lng: lng,
        last_location_at: new Date().toISOString(),
      })
      .eq('user_id', req.userId);

    if (error) throw new Error(error.message);
    res.json({ message: 'Location updated.' });
  })
);

/**
 * GET /api/v1/drivers/me/earnings
 * Driver earnings summary.
 */
router.get(
  '/me/earnings',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const driverId = await getDriverId(req.userId);
    // No fallback to the auth user id — orders.driver_id stores drivers.id,
    // so a fallback query silently returns $0 instead of surfacing the problem.
    if (!driverId) return res.status(404).json({ error: 'Driver profile not found' });

    // Period scope for the activity stats (Today / Week / Month / All Time).
    const period = String(req.query.period || 'all').toLowerCase();
    const now = new Date();
    let since = null;
    if (period === 'today') {
      // Start of the current LOCAL day, not the UTC day — with setUTCHours(0,0,0,0)
      // the "day" flipped at 6–7 PM Chicago, so evening deliveries vanished from Today.
      // No-dep approach: Intl gives the local H/M/S in tz; subtract ms-into-day from now.
      // (Off by 1h on DST-transition days — acceptable.)
      const tz = process.env.EARNINGS_TIMEZONE || 'America/Chicago';
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(now);
      const part = (t) => parseInt(parts.find((p) => p.type === t)?.value, 10) || 0;
      const msIntoLocalDay = (((part('hour') % 24) * 3600 + part('minute') * 60 + part('second')) * 1000) + now.getMilliseconds();
      since = new Date(now.getTime() - msIntoLocalDay).toISOString();
    }
    else if (period === 'week')  { since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(); }
    else if (period === 'month') { since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(); }

    // Captured (paid) deliveries in the period — the basis for delivery count, tips
    // earned, and gross earned. Filtering to payment_status='paid' keeps the count in
    // step with the money (a delivered-but-never-captured order earned the driver $0).
    const buildPeriodQ = () => {
      let q = supabaseAdmin
        .from('orders')
        .select('driver_earnings, tip')
        .eq('driver_id', driverId)
        .in('status', ['delivered', 'completed'])
        .eq('payment_status', 'paid');
      if (since) q = q.gte('created_at', since);
      return q;
    };

    const [payoutsRes, unpaidRes, periodRes, driverRes] = await Promise.all([
      supabaseAdmin
        .from('payouts')
        .select('amount, paid_at, stripe_transfer_id')
        // payouts.recipient_id is the AUTH USER id, but orders/driver use drivers.id.
        // Match on driver_id (the table-row id stamped on the payout) or total_paid
        // is always $0 even after a real cash-out.
        .eq('driver_id', driverId)
        .eq('recipient_type', 'driver')
        .order('paid_at', { ascending: false })
        .limit(52),
      // CURRENT withdrawable (NOT period-scoped) — drives the Pending Payout card + cash out.
      fetchAllRows(() => supabaseAdmin
        .from('orders')
        .select('driver_earnings, tip')
        .eq('driver_id', driverId)
        .in('status', ['delivered', 'completed'])
        .eq('payment_status', 'paid')
        .eq('driver_paid', false)),
      fetchAllRows(buildPeriodQ),
      supabaseAdmin
        .from('drivers')
        .select('rating, review_count')
        .eq('user_id', req.userId)
        .single(),
    ]);

    if (payoutsRes.error) throw new Error(payoutsRes.error.message);

    const payouts = payoutsRes.data || [];
    const unpaidOrders = unpaidRes.data || [];
    const periodOrders = periodRes.data || [];

    // Pending payout = current withdrawable (always "now", not period-scoped).
    const pendingAmount = unpaidOrders.reduce(
      (s, o) => s + parseFloat(o.driver_earnings || 0) + parseFloat(o.tip || 0), 0);
    // Period activity — deliveries, tips earned, and gross earned (paid orders only).
    const totalDeliveries = periodOrders.length;
    const totalTips = periodOrders.reduce((s, o) => s + parseFloat(o.tip || 0), 0);
    const earned = periodOrders.reduce(
      (s, o) => s + parseFloat(o.driver_earnings || 0) + parseFloat(o.tip || 0), 0);
    // Paid out within the period (lifetime for 'all').
    const totalPaid = payouts
      .filter((p) => !since || (p.paid_at && p.paid_at >= since))
      .reduce((s, p) => s + parseFloat(p.amount || 0), 0);

    const driver = driverRes.data || {};

    res.json({
      total_paid:       totalPaid.toFixed(2),
      pending_payout:   pendingAmount.toFixed(2),
      total_tips:       totalTips.toFixed(2),
      total_deliveries: totalDeliveries,
      earned:           earned.toFixed(2),
      avg_rating:       parseFloat(driver.rating || 0),
      review_count:     parseInt(driver.review_count || 0, 10),
      payout_history:   payouts,
    });
  })
);

/**
 * GET /api/v1/drivers/me/deliveries
 * Driver's assigned orders.
 */
router.get(
  '/me/deliveries',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const driverId = await getDriverId(req.userId);
    if (!driverId) return res.status(404).json({ error: 'Driver not found' });

    const { status } = req.query;
    let q = supabaseAdmin
      .from('orders')
      .select('*, order_items(*), boutiques!orders_boutique_id_fkey(name, logo_url, address)')
      .eq('driver_id', driverId)
      .order('created_at', { ascending: false })
      .limit(50);

    // Status filter accepts a comma-separated list, e.g.
    // ?status=driver_assigned,picked_up,out_for_delivery
    if (status) {
      const list = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      q = list.length > 1 ? q.in('status', list) : q.eq('status', list[0]);
    }

    const { data, error } = await q;
    if (error) throw new Error(error.message);

    // The customer's FIRST NAME only (never the full name, phone or email),
    // and in this list only while the delivery is in progress. The driver's
    // delivery screen reads customer_name from this list and showed "Customer"
    // for everyone because it was never filled in here.
    const OVER = ['delivered', 'completed', 'cancelled'];
    const firstName = {};
    const shopperIds = [...new Set((data || [])
      .filter((d) => !OVER.includes(d.status) && d.shopper_id)
      .map((d) => d.shopper_id))];
    if (shopperIds.length) {
      const { data: shoppers } = await supabaseAdmin
        .from('shoppers').select('user_id, display_name').in('user_id', shopperIds);
      for (const s of shoppers || []) {
        const dn = (s.display_name || '').trim();
        if (dn) firstName[s.user_id] = dn.split(/\s+/)[0];
      }
    }

    // Flatten boutique info into each delivery
    const deliveries = (data || []).map(d => ({
      ...d,
      customer_name: (!OVER.includes(d.status) && firstName[d.shopper_id]) || 'Customer',
      // Privacy: once an order is delivered/completed the driver must no longer
      // retain the customer's home address (matches orderController.js + the
      // hosted privacy policy). Active deliveries still need it for navigation.
      delivery_address: ['delivered', 'completed'].includes(d.status) ? null : d.delivery_address,
      delivery_city:  ['delivered', 'completed'].includes(d.status) ? null : d.delivery_city,
      delivery_state: ['delivered', 'completed'].includes(d.status) ? null : d.delivery_state,
      delivery_zip:   ['delivered', 'completed'].includes(d.status) ? null : d.delivery_zip,
      // delivery_notes can itself hold the unit/gate code — drop it post-delivery too. (SEC-2)
      delivery_notes: ['delivered', 'completed'].includes(d.status) ? null : d.delivery_notes,
      boutique_name: d.boutiques?.name || 'Store',
      boutique_logo: d.boutiques?.logo_url || null,
      boutique_address: d.boutiques?.address || null,
    }));

    res.json({ deliveries });
  })
);

/**
 * GET /api/v1/drivers/me/deliveries/available
 * Unassigned delivery orders waiting for a driver (ready_for_pickup).
 */
router.get(
  '/me/deliveries/available',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    // Geo-scope to the driver's city so a Miami driver doesn't see Chicago orders. Match on
    // city_id — the same field the broadcast targets. Fall back to all-cities when the driver
    // has no city_id set (don't blank the feed for un-geotagged drivers).
    const findDriver = () => supabaseAdmin
      .from('drivers').select('city_id, is_approved, status').eq('user_id', req.userId).maybeSingle();
    let { data: drv, error: drvErr } = await findDriver();
    // A failed lookup must not look like "no deliveries" to a real driver: try once
    // more, then say so (the other dashboard calls would be failing too).
    if (drvErr) ({ data: drv, error: drvErr } = await findDriver());
    if (drvErr) throw Object.assign(new Error('Could not load your driver profile. Pull to refresh.'), { status: 503 });
    // The open-order feed is only for a driver the operator has approved: there must
    // be a driver profile AND it must be approved. Before, a login with the driver
    // role but NO driver profile (the role can come from self-editable sign-up
    // data) fell through and read every open order's area and items. Anyone else
    // gets an empty feed rather than an error, so the app's dashboard still loads.
    // An admin account keeps its view (its role cannot be self-assigned).
    const isAdmin = require('../middleware/auth').resolveRole(req) === 'admin';
    if (!isAdmin && (!drv || drv.is_approved !== true || drv.status === 'suspended')) return res.json({ deliveries: [] });
    let query = supabaseAdmin
      .from('orders')
      .select('*, order_items(*), boutiques!orders_boutique_id_fkey(name, logo_url, address)')
      .eq('status', 'ready_for_pickup')
      .eq('fulfillment_type', 'delivery')
      .is('driver_id', null);
    // Also keep NULL-city orders visible — metro suburbs (Miami Beach, Evanston, Hialeah)
    // don't ILIKE-match a cities row so they get city_id=NULL; an .eq filter would hide them
    // from every geotagged driver. (REG-1)
    if (drv?.city_id) query = query.or(`city_id.eq.${drv.city_id},city_id.is.null`);
    const { data, error } = await query
      .order('created_at', { ascending: true })
      .limit(50);

    if (error) throw new Error(error.message);

    // Pre-accept privacy (#14): an UNASSIGNED order is visible to the whole driver
    // pool, so don't broadcast the customer's exact home. Show only the delivery AREA,
    // built from the structured delivery_city/state/zip COLUMNS (delivery_address is a
    // free-form string that includes the street, and isn't always JSON-parseable). The
    // full address + coords + name are revealed on the assigned feed once a driver
    // accepts. We put the coarse area into `delivery_address` because that's the field
    // the driver app's card renders (via formatAddress).
    const deliveries = (data || []).map(d => {
      const hasArea = d.delivery_city || d.delivery_state || d.delivery_zip;
      const coarse = { city: d.delivery_city ?? null, state: d.delivery_state ?? null, zip: d.delivery_zip ?? null };
      return {
        ...d,
        delivery_address: hasArea ? JSON.stringify(coarse) : null,
        delivery_lat: null,
        delivery_lng: null,
        customer_name: null,
        customer_phone: null,
        // delivery_notes holds free-form access info (apt/unit, gate/buzzer codes — live data
        // shows "code 1111 to get in to the house"); must NOT broadcast to the unassigned pool.
        // Revealed on the assigned feed after a driver accepts. (SEC-1)
        delivery_notes: null,
        notes: null,
        // Never needed to decide on a delivery, and each is a key to something
        // else: the customer's account id (→ their profile) and the payment id.
        shopper_id: null,
        stripe_payment_intent_id: null,
        boutique_name: d.boutiques?.name || 'Store',
        boutique_logo: d.boutiques?.logo_url || null,
        boutique_address: d.boutiques?.address || null,
      };
    });

    res.json({ deliveries });
  })
);

/**
 * POST /api/v1/drivers/me/deliveries/:orderId/accept
 * Driver claims an unassigned ready_for_pickup order
 * (ready_for_pickup → driver_assigned).
 */
router.post(
  '/me/deliveries/:orderId/accept',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const orderService = require('../services/orderService');
    const updated = await orderService.assignDriver({
      orderId:  req.params.orderId,
      driverId: req.userId,
    });
    res.json(updated);
  })
);

/**
 * POST /api/v1/drivers/me/deliveries/:orderId/decline
 * Driver releases an order they accepted but haven't picked up
 * (driver_assigned → ready_for_pickup, driver unassigned).
 */
router.post(
  '/me/deliveries/:orderId/decline',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const driverId = await getDriverId(req.userId);
    if (!driverId) return res.status(404).json({ error: 'Driver not found' });

    const { data, error } = await supabaseAdmin
      .from('orders')
      .update({ status: 'ready_for_pickup', driver_id: null, updated_at: new Date().toISOString() })
      .eq('id', req.params.orderId)
      .eq('driver_id', driverId)
      .eq('status', 'driver_assigned') // can't abandon after pickup
      .select()
      .single();

    if (error || !data) {
      return res.status(422).json({
        error: 'Order cannot be declined — it may already be picked up or assigned to someone else.',
      });
    }

    // #11: re-broadcast the released order so other drivers are offered it again,
    // instead of it sitting in the pool until the stalled sweep eventually notices.
    require('../services/driverAssignmentService')
      .broadcastAvailableOrder(req.params.orderId).catch(() => {});

    res.json(data);
  })
);

/**
 * PATCH /api/v1/drivers/me/deliveries/:orderId/status
 * Advance a delivery through the canonical order state machine:
 *   driver_assigned → picked_up → out_for_delivery → delivered
 * Routed through orderService.updateOrderStatus so transition validation,
 * notifications, and the boutique transfer on delivery all run.
 */
router.patch(
  '/me/deliveries/:orderId/status',
  requireRole('driver'),
  [
    body('status').isIn(['picked_up', 'out_for_delivery', 'delivered']).withMessage('Invalid status'),
    validate,
  ],
  asyncHandler(async (req, res) => {
    const driverId = await getDriverId(req.userId);
    // A login with no driver record owns no delivery. Without this, "no driver
    // record" and "order has no driver yet" compared as equal below.
    if (!driverId) return res.status(404).json({ error: 'Order not found or not assigned to you' });
    const { orderId } = req.params;

    // Ownership check
    const { data: order } = await supabaseAdmin
      .from('orders')
      .select('id, driver_id')
      .eq('id', orderId)
      .single();

    if (!order || order.driver_id !== driverId) {
      return res.status(404).json({ error: 'Order not found or not assigned to you' });
    }

    const orderService = require('../services/orderService');
    const updated = await orderService.updateOrderStatus({
      orderId,
      newStatus: req.body.status,
      actorId:   req.userId,
    });
    res.json(updated);
  })
);

/**
 * GET /api/v1/drivers/available
 * Admin-only: list available drivers.
 */
router.get(
  '/available',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const { city } = req.query;
    let q = supabaseAdmin
      .from('drivers')
      .select('id, user_id, full_name, phone, city_id, rating, vehicle_make, vehicle_color, license_plate')
      // #5: drivers set 'online' when available (see PATCH /me/status) — never 'available',
      // so this list was always empty. 'busy' = on a delivery (at capacity), excluded.
      .eq('status', 'online');

    if (city) q = q.eq('city_id', city);

    const { data, error } = await q;
    if (error) throw new Error(error.message);
    res.json(data);
  })
);

/**
 * POST /api/v1/drivers/me/cashout
 */
router.post(
  '/me/cashout',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const { cashOut } = require('../services/payoutService');
    const result = await cashOut({
      recipientId: req.userId,
      recipientType: 'driver',
    });
    res.json(result);
  })
);

/**
 * POST /api/v1/drivers/me/documents
 */
router.post(
  '/me/documents',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const { type, doc_type, file_url } = req.body;
    const docType = doc_type || type; // column is doc_type; accept legacy `type`

    if (!docType || !file_url) {
      throw Object.assign(new Error('doc_type and file_url are required'), { status: 400 });
    }

    // driver_documents.driver_id references the drivers row id, not the auth id
    const { data: driverRow, error: driverErr } = await supabaseAdmin
      .from('drivers')
      .select('id')
      .eq('user_id', req.userId)
      .single();

    if (driverErr || !driverRow) {
      throw Object.assign(new Error('Driver profile not found'), { status: 404 });
    }

    const { data, error } = await supabaseAdmin
      .from('driver_documents')
      .insert({
        driver_id: driverRow.id,
        doc_type: docType,
        file_url,
        status: 'pending',
      })
      .select()
      .single();

    if (error) throw new Error(error.message);

    res.status(201).json(data);
  })
);

/**
 * GET /api/v1/drivers/me/documents
 * The caller's verification documents (latest row per doc_type). H3: the
 * documents screen previously PATCHed phantom drivers columns and had nothing
 * to read status back from — this is that read path.
 */
router.get(
  '/me/documents',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const { data: driverRow } = await supabaseAdmin
      .from('drivers').select('id').eq('user_id', req.userId).single();
    if (!driverRow) throw Object.assign(new Error('Driver profile not found'), { status: 404 });

    const { data, error } = await supabaseAdmin
      .from('driver_documents')
      .select('doc_type, file_url, status, created_at')
      .eq('driver_id', driverRow.id)
      .order('created_at', { ascending: false });
    if (error) throw new Error(error.message);

    // Latest row per doc_type wins
    const latest = {};
    for (const d of data || []) if (!latest[d.doc_type]) latest[d.doc_type] = d;
    res.json({ documents: Object.values(latest) });
  })
);

/**
 * GET /api/v1/drivers/me/balance
 * Withdrawable earnings (unpaid delivery earnings + tips).
 */
router.get(
  '/me/balance',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const { getAvailableBalance } = require('../services/payoutService');
    res.json(await getAvailableBalance({ recipientId: req.userId, recipientType: 'driver' }));
  })
);

/**
 * POST /api/v1/drivers/me/withdraw
 * Self-service cash out — transfers all available earnings to the driver's
 * connected Stripe account on demand (no waiting for a scheduled payout).
 */
router.post(
  '/me/withdraw',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    try {
      const { cashOut } = require('../services/payoutService');
      const result = await cashOut({ recipientId: req.userId, recipientType: 'driver' });
      res.json(result);
    } catch (e) {
      throw Object.assign(new Error(e.message), { status: e.status || 500 });
    }
  })
);

/**
 * DELETE /api/v1/drivers/me
 * Permanently delete the driver account (App Store 5.1.1(v)).
 * Past deliveries are kept (anonymized) for financial records.
 */
router.delete(
  '/me',
  requireRole('driver'),
  asyncHandler(async (req, res) => {
    const userId = req.userId;

    const { data: driver } = await supabaseAdmin
      .from('drivers').select('id, full_name, email').eq('user_id', userId).maybeSingle();
    if (!driver) return res.status(404).json({ error: 'Driver not found' });
    const origName = driver.full_name, origEmail = driver.email; // capture before anonymizing

    // Block deletion while a delivery is in flight.
    const { count } = await supabaseAdmin.from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('driver_id', driver.id)
      .in('status', ['driver_assigned', 'picked_up', 'out_for_delivery']);
    if ((count || 0) > 0) {
      return res.status(422).json({
        error: 'You have a delivery in progress. Complete it, then try again.',
      });
    }

    // Remove uploaded documents; anonymize the driver row (kept for payout records).
    await supabaseAdmin.from('driver_documents').delete().eq('driver_id', driver.id);
    const scrambledEmail = `deleted-${userId.slice(0, 8)}@deleted.dapperdriver.com`;
    await supabaseAdmin.from('drivers').update({
      full_name: 'Deleted Driver', email: scrambledEmail, phone: null,
      license_plate: null, vehicle_make: null, vehicle_model: null, vehicle_color: null,
      stripe_account_id: null, fcm_token: null,
      current_lat: null, current_lng: null, status: 'offline', is_approved: false,
    }).eq('id', driver.id);

    const { error: authErr } = await supabaseAdmin.auth.admin.deleteUser(userId);
    if (authErr) {
      const { error: banErr } = await supabaseAdmin.auth.admin.updateUserById(userId, {
        email: scrambledEmail, password: require('crypto').randomUUID(),
        ban_duration: '876000h', user_metadata: { deleted: true },
      });
      if (banErr) return res.status(500).json({ error: 'Account deletion failed. Please contact support.' });
    }
    console.log(`[ACCOUNT] Driver account deleted: ${userId}`);
    const { notifyAdmins } = require('../utils/adminAlerts');
    await notifyAdmins({
      type: 'account_deleted',
      title: '🗑️ Driver deleted their account',
      body: `Driver "${origName || 'Unknown'}" (${origEmail || 'no email'}) permanently deleted their account. Documents removed; records anonymized.`,
      data: { role: 'driver', driver_id: driver.id, user_id: userId, name: origName, email: origEmail },
    });
    res.json({ deleted: true });
  })
);

module.exports = router;
