const { sendOpsAlert } = require('./opsAlerts');

/**
 * The owner's "someone just signed up" notice.
 *
 * Sent once per new account, right after POST /auth/register has fully succeeded
 * (login + profile row both created), for all three roles. Goes out through
 * sendOpsAlert, so it lands in the admin inbox and — when RESEND_API_KEY is set —
 * in the owner's email (OPS_ALERT_EMAIL, or the owner's login email by default).
 *
 * Never throws and is never awaited by registration: an email problem can never
 * slow down or fail a sign-up.
 */

const ROLE_TEXT = {
  shopper:  { title: '🎉 New shopper signed up',  what: 'a shopper',  next: 'Nothing for you to do. See them in the admin panel under Shoppers.' },
  boutique: { title: '🏬 New boutique signed up', what: 'a boutique', next: 'Review and approve them in the admin panel under Boutiques.' },
  driver:   { title: '🚗 New driver signed up',   what: 'a driver',   next: 'Review and approve them in the admin panel under Drivers.' },
};

const clean = (v, max = 120) => String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, max);

/** Pure: builds the subject and text. Exported for the test. */
function buildSignupNotice({ role, name, email, boutiqueName, city, state, now = new Date() }) {
  const t = ROLE_TEXT[role] || { title: 'New account signed up', what: 'a new account', next: 'See it in the admin panel.' };
  const who = clean(role === 'boutique' ? (boutiqueName || name) : name) || '(no name given)';
  const where = [clean(city, 60), clean(state, 20)].filter(Boolean).join(', ');
  const at = now.toLocaleString('en-US', { timeZone: 'America/New_York' });
  const body = [
    `${who} just created an account as ${t.what}.`,
    '',
    `Name: ${who}`,
    ...(role === 'boutique' && clean(name) && clean(name) !== who ? [`Owner: ${clean(name)}`] : []),
    `Email: ${clean(email, 200) || '(none)'}`,
    ...(where ? [`Delivery address is in: ${where}`] : []),
    `Time: ${at} ET`,
    '',
    t.next,
  ].join('\n');
  return { title: `${t.title} — ${who}`, body };
}

function emailOwnerNewSignup({ role, userId, name, email, boutiqueName, city, state }) {
  try {
    const { title, body } = buildSignupNotice({ role, name, email, boutiqueName, city, state });
    Promise.resolve(sendOpsAlert({ type: `${role}_registered`, title, body, data: { user_id: userId, role } })).catch(() => {});
  } catch (e) {
    console.error('[SIGNUP NOTICE] could not send:', e.message);
  }
}

module.exports = { emailOwnerNewSignup, buildSignupNotice };
