const { supabaseAdmin } = require('../config/supabase');

/**
 * Verifies the Supabase JWT from the Authorization header.
 * Attaches `req.user` (the Supabase user object) and `req.userId` on success.
 *
 * Usage:
 *   router.get('/profile', authenticate, handler)
 */
async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing or malformed Authorization header.' });
    }

    const token = authHeader.split(' ')[1];

    const {
      data: { user },
      error,
    } = await supabaseAdmin.auth.getUser(token);

    // The token check ITSELF failing is not "this token is bad": Supabase unreachable
    // (status 0 / none), a 5xx, or it being too busy to answer (408/429) says nothing
    // about the user. Answering 401 there made the app sign people out (it treats two
    // 401s in a row as signed-out). Only a real verdict on the token (4xx) is a 401.
    if (error && authCheckUnavailable(error)) {
      console.warn('[AUTH] token check unavailable:', error.status, error.message);
      return res.status(503).json({ error: 'Sign-in check is temporarily unavailable. Please try again.' });
    }

    if (error || !user) {
      return res.status(401).json({ error: 'Invalid or expired token.' });
    }

    req.user = user;
    req.userId = user.id;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * True when an auth error means "could not check", not "token rejected".
 * supabase-js reports a network failure as status 0, a gateway failure as 502-504,
 * and an unreadable answer with no status at all.
 */
function authCheckUnavailable(error) {
  const status = Number(error.status);
  if (!Number.isFinite(status) || status < 400 || status >= 500) return true;
  return status === 408 || status === 429;
}

/**
 * Best-effort identity on PUBLIC routes: attaches req.user/req.userId when a
 * valid Bearer token is present, continues anonymously otherwise — never 401s.
 * Used to attribute demand signals (e.g. search_logs.shopper_id) on routes the
 * app calls both logged-in and logged-out. NEVER use this to gate access.
 */
async function optionalAuth(req, _res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
      if (!error && user) {
        req.user = user;
        req.userId = user.id;
      }
    }
  } catch (_) { /* anonymous is fine */ }
  next();
}

/**
 * Role-based guard. Call AFTER authenticate.
 * app_metadata.role is authoritative (only writable server-side); falls back
 * to user_metadata.role for legacy accounts — EXCEPT for 'admin', which must
 * come from app_metadata because users can edit their own user_metadata via
 * the Supabase auth API.
 *
 * @param {...string} roles  — accepted roles, e.g. requireRole('boutique', 'admin')
 */
function requireRole(...roles) {
  return (req, res, next) => {
    const userRole = resolveRole(req);
    // Admin passes every role gate — the admin's personal account keeps
    // working in the shopper app.
    if (userRole === 'admin') return next();
    if (!userRole || !roles.includes(userRole)) {
      return res.status(403).json({
        error: `Access denied. Required role(s): ${roles.join(', ')}.`,
      });
    }
    next();
  };
}

/**
 * Canonical, trust-safe role for authorization decisions.
 *
 * app_metadata.role is authoritative (server-writable only). user_metadata is
 * self-editable via the Supabase auth API, so a user_metadata role of 'admin'
 * is IGNORED — otherwise any shopper could escalate to admin. Non-admin roles
 * (shopper/boutique/driver) may come from user_metadata for legacy accounts.
 *
 * Always use this — never read req.user.user_metadata.role directly — when
 * deciding what a request is allowed to do.
 *
 * @returns {'shopper'|'boutique'|'driver'|'admin'|null}
 */
function resolveRole(req) {
  const appRole = req.user?.app_metadata?.role;
  if (appRole) return appRole; // app_metadata authoritative (incl. admin)
  const umRole = req.user?.user_metadata?.role;
  if (umRole === 'admin') return null; // forgeable admin — never trusted
  return umRole || null;
}

module.exports = { authenticate, optionalAuth, requireRole, resolveRole };
