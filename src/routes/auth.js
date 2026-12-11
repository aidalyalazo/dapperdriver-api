const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { asyncHandler } = require('../middleware/errorHandler');
const { authenticate } = require('../middleware/auth');
const { body } = require('express-validator');
const { validate } = require('../middleware/validate');
const { supabaseAdmin } = require('../config/supabase');
const { createClient } = require('@supabase/supabase-js');

// The app signs in straight to Supabase with the email exactly as typed, so the
// address saved at sign-up must be the address the person typed. The default
// normalizeEmail() also removed dots and "+tags" (jane.doe@gmail.com was saved
// as janedoe@gmail.com), which made the account impossible to sign in to.
// Lower-casing only — nothing else is rewritten.
const KEEP_EMAIL_AS_TYPED = {
  gmail_remove_dots: false,
  gmail_remove_subaddress: false,
  gmail_convert_googlemaildotcom: false,
  outlookdotcom_remove_subaddress: false,
  yahoo_remove_subaddress: false,
  icloud_remove_subaddress: false,
  yandex_convert_yandexru: false,
};

// Strict rate limiter for credential endpoints — 10 attempts per 15 minutes per IP
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  skipSuccessfulRequests: false,
});

// Sign-up has its own count. It used to share the limiter above with sign-in and
// password reset, so ten new accounts from one network (a boutique's shop wifi,
// a launch event) locked everyone on that network out of signing in for 15
// minutes — and a few mistyped passwords blocked new sign-ups. Same size, kept
// separately; the wording no longer says "login" to someone creating an account.
const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-up attempts from this network. Please try again in 15 minutes.' },
  skipSuccessfulRequests: false,
});

/**
 * Public Supabase client — used for sign-up / sign-in.
 * The anon key is safe to use here; JWT is returned to the client.
 */
const supabasePublic = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

// ── Registration ──────────────────────────────────────────────────────────

/**
 * POST /api/v1/auth/register
 * Creates a Supabase Auth user and the corresponding profile record.
 * `role` must be one of: shopper | boutique | driver
 * Shopper body may also include OPTIONAL demographic fields persisted to the
 * profile: date_of_birth (ISO date; 13–120 yrs validated ONLY when provided —
 * registration succeeds without it, Apple 5.1.1(v)) and gender.
 */
router.post(
  '/register',
  registerLimiter,
  [
    body('email').isEmail().normalizeEmail(KEEP_EMAIL_AS_TYPED).withMessage('Valid email is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
    body('role').isIn(['shopper', 'boutique', 'driver']).withMessage('role must be shopper, boutique, or driver'),
    body('full_name').notEmpty().withMessage('full_name is required'),
    // values:'falsy' skips validation when absent, null, OR '' — DOB is fully
    // optional; the 13+/120 age check below runs only when a real value arrives.
    body('date_of_birth').optional({ values: 'falsy' }).isISO8601().withMessage('date_of_birth must be YYYY-MM-DD')
      .custom((v) => {
        const dob = new Date(v);
        if (isNaN(dob.getTime())) throw new Error('invalid date');
        const now = new Date();
        let age = now.getFullYear() - dob.getFullYear();
        const m = now.getMonth() - dob.getMonth();
        if (m < 0 || (m === 0 && now.getDate() < dob.getDate())) age--;
        if (age < 13) throw new Error('You must be at least 13 to use DapperDriver');
        if (age > 120) throw new Error('Please enter a valid date of birth');
        return true;
      }),
    body('gender').optional({ nullable: true }).isString().isLength({ max: 40 }),
    validate,
  ],
  asyncHandler(async (req, res) => {
    const { email, password, role, full_name, phone, date_of_birth, gender } = req.body;

    // 1. Create Supabase Auth user WITHOUT role in metadata first.
    //    A DB trigger on auth.users fires on INSERT and tries to create
    //    a profile row based on the role — but it fails for boutique/driver
    //    because those tables have different schemas. So we create the user
    //    with no role, let the trigger create a default shoppers row,
    //    then handle the profile ourselves.
    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name },
    });

    if (authError) {
      return res.status(400).json({ error: authError.message });
    }

    const userId = authData.user.id;

    // 2. Update user metadata to include the real role.
    //    app_metadata is the authoritative copy — users can self-edit
    //    user_metadata via the auth API, so role checks must not trust it.
    await supabaseAdmin.auth.admin.updateUserById(userId, {
      user_metadata: { role, full_name },
      app_metadata: { role },
    });

    // 3. The trigger may have auto-created a shoppers row.
    //    For non-shopper roles, delete it and create the correct profile.
    if (role !== 'shopper') {
      // Remove the auto-created shoppers row (if trigger created one)
      await supabaseAdmin.from('shoppers').delete().eq('user_id', userId);

      const profileTable = role === 'boutique' ? 'boutiques' : 'drivers';
      const profileData = {
        email,
        phone: phone || null,
        created_at: new Date().toISOString(),
      };

      if (role === 'boutique') {
        profileData.user_id    = userId;
        profileData.owner_name = full_name;
        profileData.name       = req.body.boutique_name || full_name;
      } else {
        // driver
        profileData.user_id   = userId;
        profileData.full_name = full_name;
      }

      const { error: profileError } = await supabaseAdmin.from(profileTable).insert(profileData);
      if (profileError) {
        await supabaseAdmin.auth.admin.deleteUser(userId);
        return res.status(400).json({ error: profileError.message });
      }

      // (The owner's sign-up notice — admin inbox + email — is sent for every role
      // just before the 201 below, once nothing can fail any more.)
    } else {
      // Shopper: upsert the profile row.
      // The DB trigger may have auto-created the row with user_id = userId.
      // We upsert on user_id so this is idempotent whether or not the trigger fired.
      const baseRow = { user_id: userId, display_name: full_name, email, phone: phone || null };
      let { error: updateError } = await supabaseAdmin.from('shoppers')
        .upsert(
          { ...baseRow, date_of_birth: date_of_birth || null, gender: gender || null },
          { onConflict: 'user_id' }
        );

      // If the demographic columns aren't there yet (migrations 027/028 pending),
      // don't fail registration — retry the upsert without the missing column(s).
      if (updateError && /(date_of_birth|gender)/.test(updateError.message || '')) {
        const retryRow = { ...baseRow };
        if (!/gender/.test(updateError.message || '')) retryRow.date_of_birth = date_of_birth || null;
        if (!/date_of_birth/.test(updateError.message || '')) retryRow.gender = gender || null;
        ({ error: updateError } = await supabaseAdmin.from('shoppers')
          .upsert(retryRow, { onConflict: 'user_id' }));
        // Final fallback: base columns only.
        if (updateError && /(date_of_birth|gender)/.test(updateError.message || '')) {
          ({ error: updateError } = await supabaseAdmin.from('shoppers')
            .upsert(baseRow, { onConflict: 'user_id' }));
        }
      }

      if (updateError) {
        await supabaseAdmin.auth.admin.deleteUser(userId);
        return res.status(400).json({ error: updateError.message });
      }

      // Persist the delivery address + onboarding survey HERE, server-side (admin
      // client, no session needed), so they're never lost when the post-register
      // client sign-in hiccups (it previously gated these saves and silently dropped
      // them on a transient failure). Both best-effort — must NOT fail registration.
      const addr = req.body.address;
      if (addr && (addr.street || addr.zip)) {
        const { error: addrErr } = await supabaseAdmin.from('shopper_addresses').insert({
          shopper_id: userId,
          street: addr.street || null, city: addr.city || null,
          state: addr.state ? (require('../utils/usStates').normalizeState(addr.state) || String(addr.state).trim().toUpperCase()) : null, zip: addr.zip || null,
          label: addr.label || 'Home', is_default: true,
        });
        if (addrErr) console.warn('[REGISTER] address save failed (non-fatal):', addrErr.message);
      }
      const survey = {};
      for (const k of ['size_tops', 'size_bottoms', 'size_shoes', 'size_dresses', 'style_preferences', 'category_prefs', 'shopping_occasions', 'price_tier']) {
        if (req.body[k] != null) survey[k] = req.body[k];
      }
      if (Object.keys(survey).length) {
        const { error: svErr } = await supabaseAdmin.from('shoppers').update(survey).eq('user_id', userId);
        if (svErr) console.warn('[REGISTER] survey save failed (non-fatal):', svErr.message);
      }
    }

    // Tell the owner (admin inbox + email). Fire-and-forget: it can never fail or
    // slow down a sign-up. A real boutique signed up Oct 27 2026 unnoticed; since
    // Dec 10 2026 shoppers are announced too.
    try {
      require('../utils/ownerSignupEmail').emailOwnerNewSignup({
        role, userId, name: full_name, email,
        boutiqueName: req.body.boutique_name,
        city: req.body.address && req.body.address.city,
        state: req.body.address && req.body.address.state,
      });
    } catch (e) {
      console.warn('[REGISTER] sign-up notice failed (non-fatal):', e.message);
    }

    res.status(201).json({
      message: 'Account created successfully.',
      user_id: userId,
      role,
    });
  })
);

// ── Login ─────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/auth/login
 * Returns Supabase JWT access_token and refresh_token.
 */
router.post(
  '/login',
  authLimiter,
  [
    body('email').isEmail().normalizeEmail(KEEP_EMAIL_AS_TYPED),
    body('password').notEmpty(),
    validate,
  ],
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;

    const { data, error } = await supabasePublic.auth.signInWithPassword({ email, password });

    if (error) return res.status(401).json({ error: error.message });

    res.json({
      access_token:  data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_in:    data.session.expires_in,
      user: {
        id:   data.user.id,
        email: data.user.email,
        // Routing role for the apps (shopper/boutique/driver screens).
        // Authorization is enforced server-side from app_metadata; an admin's
        // personal account still routes as its user_metadata role here.
        role: data.user.user_metadata?.role || data.user.app_metadata?.role,
      },
    });
  })
);

// ── Token Refresh ─────────────────────────────────────────────────────────

/**
 * POST /api/v1/auth/refresh
 */
router.post(
  '/refresh',
  [body('refresh_token').notEmpty(), validate],
  asyncHandler(async (req, res) => {
    const { data, error } = await supabasePublic.auth.refreshSession({
      refresh_token: req.body.refresh_token,
    });

    if (error) return res.status(401).json({ error: error.message });

    res.json({
      access_token:  data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_in:    data.session.expires_in,
    });
  })
);

// ── Logout ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/auth/logout
 */
router.post('/logout', authenticate, asyncHandler(async (req, res) => {
  // Revoke session server-side
  await supabaseAdmin.auth.admin.signOut(req.userId);
  res.json({ message: 'Logged out.' });
}));

// ── Password Reset ────────────────────────────────────────────────────────

/**
 * POST /api/v1/auth/forgot-password
 */
router.post(
  '/forgot-password',
  authLimiter,
  [body('email').isEmail().normalizeEmail(KEEP_EMAIL_AS_TYPED), validate],
  asyncHandler(async (req, res) => {
    // H9: FRONTEND_URL was unset/localhost in prod, dead-ending the reset link.
    // Default to the hosted reset page (web/reset-password.html on dapperdriver.com).
    const frontendUrl = process.env.FRONTEND_URL && !process.env.FRONTEND_URL.includes('localhost')
      ? process.env.FRONTEND_URL
      : 'https://dapperdriver.com';
    await supabasePublic.auth.resetPasswordForEmail(req.body.email, {
      redirectTo: `${frontendUrl}/reset-password`,
    });
    // Always return 200 to prevent email enumeration
    res.json({ message: 'If that email exists, a reset link has been sent.' });
  })
);

/**
 * POST /api/v1/auth/reset-password
 */
router.post(
  '/reset-password',
  authenticate,
  [body('password').isLength({ min: 8 }), validate],
  asyncHandler(async (req, res) => {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(req.userId, {
      password: req.body.password,
    });
    if (error) return res.status(400).json({ error: error.message });
    res.json({ message: 'Password updated successfully.' });
  })
);

module.exports = router;
