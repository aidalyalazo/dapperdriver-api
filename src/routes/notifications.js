const router = require('express').Router();
const { authenticate, resolveRole } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { body } = require('express-validator');
const { validate } = require('../middleware/validate');
const { supabaseAdmin } = require('../config/supabase');

router.use(authenticate);

/**
 * GET /api/v1/notifications
 * List the caller's in-app notifications, newest first.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    // notifications.user_id is always the recipient's auth UUID for every role.
    const { data, error } = await supabaseAdmin
      .from('notifications')
      .select('*')
      .eq('user_id', req.userId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw new Error(error.message);
    res.json({ notifications: data ?? [] });
  })
);

/**
 * PATCH /api/v1/notifications/:id/read
 * Mark a single notification as read.
 */
router.patch(
  '/:id/read',
  asyncHandler(async (req, res) => {
    const { error } = await supabaseAdmin
      .from('notifications')
      .update({ is_read: true })
      .eq('id', req.params.id)
      .eq('user_id', req.userId); // ownership check

    if (error) throw new Error(error.message);
    res.json({ message: 'Marked as read.' });
  })
);

/**
 * DELETE /api/v1/notifications/:id
 * Delete one of the caller's notifications.
 */
// UUID-constrained so it never shadows DELETE /token below.
router.delete(
  '/:id([0-9a-fA-F-]{36})',
  asyncHandler(async (req, res) => {
    const { error } = await supabaseAdmin
      .from('notifications')
      .delete()
      .eq('id', req.params.id)
      .eq('user_id', req.userId); // ownership check
    if (error) throw new Error(error.message);
    res.json({ message: 'Notification deleted.' });
  })
);

/**
 * POST /api/v1/notifications/mark-all-read
 * Mark all of the caller's notifications as read.
 */
router.post(
  '/mark-all-read',
  asyncHandler(async (req, res) => {
    await supabaseAdmin
      .from('notifications')
      .update({ is_read: true })
      .eq('user_id', req.userId)
      .eq('is_read', false);

    res.json({ message: 'All notifications marked as read.' });
  })
);

/**
 * PUT /api/v1/notifications/token
 * Register or refresh the caller's FCM device token.
 */
router.put(
  '/token',
  [body('fcm_token').notEmpty().withMessage('fcm_token is required'), validate],
  asyncHandler(async (req, res) => {
    const { fcm_token } = req.body;
    const role = resolveRole(req);

    const table =
      role === 'boutique' ? 'boutiques' :
      role === 'driver'   ? 'drivers'   :
      'shoppers';

    // A device token belongs to ONE account at a time. A phone that was signed
    // in as someone else (a shopper, then the boutique, then the driver) must
    // stop receiving the earlier account's alerts, so the token is cleared
    // from every other account's row first. Best effort — it never blocks the
    // registration itself.
    await Promise.allSettled(['shoppers', 'boutiques', 'drivers'].map((t) =>
      Promise.resolve(
        supabaseAdmin.from(t).update({ fcm_token: null })
          .eq('fcm_token', fcm_token).neq('user_id', req.userId)
      )));

    // All three role tables link to auth via user_id (id is the row uuid).
    const { data: saved, error } = await supabaseAdmin
      .from(table)
      .update({ fcm_token })
      .eq('user_id', req.userId)
      .select('user_id');

    if (error) throw new Error(error.message);
    // An update that matched no row saved nothing — say so instead of
    // answering "updated".
    if (!saved || saved.length === 0) {
      return res.status(404).json({ error: `No ${table} profile found for this account — token not saved.` });
    }
    res.json({ message: 'FCM token updated.' });
  })
);

/**
 * DELETE /api/v1/notifications/token
 * Deregister FCM token (e.g., on logout).
 */
router.delete(
  '/token',
  asyncHandler(async (req, res) => {
    const role = resolveRole(req);
    const table =
      role === 'boutique' ? 'boutiques' :
      role === 'driver'   ? 'drivers'   :
      'shoppers';

    // An account has ONE token slot, and the same account can be signed in on
    // two phones. Signing out on one phone must not silence the other, so when
    // the app says which device is signing out (1.0.2+ sends its token) only
    // that device's token is removed. Without one, the old behaviour applies.
    const deviceToken = (req.body && req.body.fcm_token) || req.query.fcm_token || null;
    let q = supabaseAdmin.from(table).update({ fcm_token: null }).eq('user_id', req.userId);
    if (deviceToken) q = q.eq('fcm_token', String(deviceToken));
    const { data: cleared, error } = await q.select('user_id');

    if (error) throw new Error(error.message);
    res.json({ message: 'FCM token removed.', removed: (cleared || []).length });
  })
);

module.exports = router;
