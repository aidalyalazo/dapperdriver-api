/**
 * Sends the "We're live in Miami" email to the people who joined the website
 * list (support_tickets rows with subject "Waitlist signup (…)"), one separate
 * email per person, from the support address, through Resend.
 *
 * Safety rules this file keeps:
 *   - 'test' sends ONE email, to the owner only, and marks nothing.
 *   - 'send' emails only addresses that have NOT been emailed yet. Each address
 *     is marked on its own waitlist row(s) right after its email is accepted, so
 *     pressing the button twice — or again after a partial failure — never
 *     emails the same person twice. On top of that every real send carries an
 *     Idempotency-Key built from the address, so even a repeat the marker
 *     missed is dropped by the email service for 24 hours.
 *   - An address is never placed in To/Cc with another one.
 *   - Test entries (example.*, our own domain) and malformed addresses are skipped.
 *   - Only one run at a time.
 *   - Nothing is sent unless the footer's postal address is on file
 *     (platform_settings 'business_mailing_address' — required by US email law,
 *     and deliberately not written into this code).
 *
 * Everything it needs is passed in (db, fetch, env, sleep) so it can be tested
 * without a network or a database.
 */
const crypto = require('crypto');
const email = require('../emails/weAreLive');

const MARKER = '[launch-email sent';
const ADDRESS_KEY = 'business_mailing_address';
const PLACEHOLDER = '[MAILING ADDRESS]';
const DEFAULT_FROM_ADDRESS = 'support@dapperdriver.com';
const FROM_NAME = 'DapperDriver';
const PAUSE_MS = 650; // Resend allows 2 requests a second
const SEND_TIMEOUT_MS = 20000; // a stalled connection must not hold the run (and its lock) open
// The account the public waitlist form files its rows under (routes/support.js).
const WAITLIST_USER_ID = '1ec7604f-c633-4edb-a47f-615d3abaf104'; // waitlist@dapperdriver.com

const norm = (e) => String(e || '').trim().toLowerCase();
const isValid = (e) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[a-z]{2,}$/.test(e);
const isTest = (e) => /@example\.(com|org|net)$|@dapperdriver\.com$|^test@|\+test@/.test(e);
const mask = (e) => String(e).replace(/^(.).*(@.*)$/, '$1•••$2');
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The address inside "Name <address>", or the string itself. */
function addressOf(from) {
  const m = String(from || '').match(/<([^>]+)>/);
  const a = norm(m ? m[1] : from);
  return isValid(a) ? a : DEFAULT_FROM_ADDRESS;
}

/** The postal address for the footer, or '' when it is not on file. */
async function readMailingAddress(db) {
  const { data, error } = await db.from('platform_settings').select('value').eq('key', ADDRESS_KEY).maybeSingle();
  if (error) throw new Error(`could not read the mailing address: ${error.message}`);
  // Stored like every other setting, as JSON: { "address": "…" }. A text column would
  // hand the same thing back as a string, so that is parsed first; anything that is
  // not a plain line of text afterwards counts as "not on file" (never printed raw).
  let raw = data?.value;
  if (typeof raw === 'string' && /^\s*[{"]/.test(raw)) { try { raw = JSON.parse(raw); } catch (_) { return ''; } }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) raw = raw.address;
  if (typeof raw !== 'string') return '';
  const v = raw.replace(/\s+/g, ' ').trim();
  return v.length >= 10 && /\d/.test(v) && /[a-z]/i.test(v) && !/[\[\]{}"]/.test(v) ? v : '';
}

/** The email with the footer address filled in. Throws if a placeholder would be left. */
function buildEmail(mailingAddress) {
  const html = email.html.split(PLACEHOLDER).join(escapeHtml(mailingAddress));
  const text = email.text.split(PLACEHOLDER).join(mailingAddress);
  if (html.includes(PLACEHOLDER) || text.includes(PLACEHOLDER) || !html.includes(escapeHtml(mailingAddress)) || !text.includes(mailingAddress)) {
    throw new Error('the footer address could not be filled in');
  }
  return { subject: email.subject, html, text };
}

/** Waitlist people, one entry per address: { email, tickets, alreadySent }. */
async function listRecipients(db) {
  const { data, error } = await db
    .from('support_tickets')
    .select('id, user_email, admin_notes, created_at')
    .ilike('subject', 'Waitlist signup%')
    .eq('user_id', WAITLIST_USER_ID) // only rows the website form wrote — a ticket's subject is free text
    .order('created_at', { ascending: true })
    .limit(5000);
  if (error) throw new Error(`could not read the waitlist: ${error.message}`);
  const byEmail = new Map();
  for (const row of data || []) {
    const e = norm(row.user_email);
    if (!e || !isValid(e) || isTest(e)) continue;
    if (!byEmail.has(e)) byEmail.set(e, { email: e, tickets: [], alreadySent: false });
    const entry = byEmail.get(e);
    entry.tickets.push({ id: row.id, admin_notes: row.admin_notes || '' });
    if (String(row.admin_notes || '').includes(MARKER)) entry.alreadySent = true;
  }
  return [...byEmail.values()];
}

/** One email to one person. Resolves to 'sent' or 'failed: …' — never throws. */
async function sendOne({ to, message, apiKey, from, replyTo, fetchImpl, sleep, idempotencyKey }) {
  const payload = {
    from,
    to: [to],
    subject: message.subject,
    html: message.html,
    text: message.text,
    headers: { 'List-Unsubscribe': `<mailto:${addressOf(from)}?subject=unsubscribe>` },
  };
  if (replyTo) payload.reply_to = replyTo;
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetchImpl('https://api.resend.com/emails', { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (r.ok) return 'sent';
      const detail = await r.text().catch(() => '');
      if (r.status === 429 && attempt === 1) { await sleep(1500); continue; }
      return `failed: email service answered ${r.status} ${String(detail).slice(0, 160)}`;
    } catch (e) {
      // A network error leaves it unknown whether the email went out, so it is
      // NOT retried here; the person stays unmarked and a later press retries
      // them under the same Idempotency-Key.
      return `failed: ${e.message}`;
    }
  }
  return 'failed: email service is busy (429)';
}

let running = false;

/**
 * @param {{ mode: 'test'|'send', db: object, env?: object, fetchImpl?: Function,
 *           sleep?: Function, ownerEmail?: string, now?: Date }} opts
 */
async function runAnnouncement({ mode, db, env = process.env, fetchImpl = fetch, sleep, ownerEmail, now = new Date() }) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return { ok: false, mode, error: 'Email is not set up on the server (RESEND_API_KEY missing). Nothing was sent.' };
  if (mode !== 'test' && mode !== 'send') return { ok: false, mode, error: 'Unknown mode. Nothing was sent.' };
  const mailingAddress = await readMailingAddress(db);
  if (!mailingAddress) return { ok: false, mode, error: 'The business mailing address for the footer is not on file. Nothing was sent.' };
  const message = buildEmail(mailingAddress);
  const owner = norm(ownerEmail || env.OPS_ALERT_EMAIL || 'aidalyalazo@live.com');
  const from = `${FROM_NAME} <${addressOf(env.SUPPORT_FROM_EMAIL)}>`;
  const replyTo = env.SUPPORT_REPLY_TO || undefined;
  const send = (to, idempotencyKey) => sendOne({ to, message, apiKey, from, replyTo, fetchImpl, sleep: wait, idempotencyKey });
  const keyFor = (to) => `dd-live-miami-${crypto.createHash('sha256').update(to).digest('hex').slice(0, 40)}`;

  if (mode === 'test') {
    const r = await send(owner);
    return { ok: r === 'sent', mode, to: mask(owner), result: r };
  }

  if (running) return { ok: false, mode, error: 'A send is already running. Nothing new was started.' };
  running = true;
  try {
    const people = await listRecipients(db);
    const pending = people.filter((p) => !p.alreadySent);
    const ownerOnList = people.some((p) => p.email === owner);
    const out = { ok: true, mode, sent: 0, already_sent_before: people.length - pending.length, failed: [], not_marked: [], owner_copy: ownerOnList ? 'on_the_list' : 'not_sent' };
    const stamp = `${MARKER} ${now.toISOString()}]`;
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      if (i > 0) await wait(PAUSE_MS);
      const r = await send(p.email, keyFor(p.email));
      if (r !== 'sent') { out.failed.push({ to: mask(p.email), reason: r.replace(/^failed: /, '') }); continue; }
      out.sent++;
      // Mark every waitlist row of this address so it is never emailed again.
      let marked = 0;
      for (const t of p.tickets) {
        const notes = t.admin_notes ? `${t.admin_notes}\n${stamp}` : stamp;
        try {
          const { data, error } = await db.from('support_tickets').update({ admin_notes: notes }).eq('id', t.id).select('id');
          if (!error && Array.isArray(data) && data.length === 1) marked++;
        } catch (_) { /* counted below as not marked */ }
      }
      if (marked === 0) out.not_marked.push(mask(p.email));
    }
    // The owner's own copy — only on a run that actually emailed someone, and
    // only if the owner is not already on the list.
    if (out.sent > 0 && owner && !ownerOnList) {
      await wait(PAUSE_MS);
      out.owner_copy = await send(owner, keyFor(`owner-copy:${owner}`));
    }
    out.ok = out.failed.length === 0 && out.not_marked.length === 0;
    return out;
  } finally {
    running = false;
  }
}

/** Counts for the admin panel card. */
async function announcementStatus({ db, env = process.env }) {
  const [people, mailingAddress] = await Promise.all([listRecipients(db), readMailingAddress(db)]);
  return {
    email_configured: !!env.RESEND_API_KEY,
    mailing_address_on_file: !!mailingAddress,
    subject: email.subject,
    from: `${FROM_NAME} <${addressOf(env.SUPPORT_FROM_EMAIL)}>`,
    on_list: people.length,
    waiting: people.filter((p) => !p.alreadySent).length,
    already_sent: people.filter((p) => p.alreadySent).length,
  };
}

module.exports = { runAnnouncement, announcementStatus, listRecipients, readMailingAddress, buildEmail, addressOf, MARKER, ADDRESS_KEY };
