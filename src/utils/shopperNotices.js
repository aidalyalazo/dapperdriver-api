/**
 * Shopper notices — short messages the owner switches on and off from the
 * admin panel ("Orders placed after 3 pm are delivered the next day").
 *
 * Stored as ONE platform_settings row:
 *   key   = 'shopper_notices'
 *   value = { notices: [{ id, text, active }] }
 *
 * The app only ever sees the notices that are switched on
 * (GET /api/v1/config/notices). These are words on the screen only: they do
 * not change how an order is timed, priced or accepted.
 */

const { supabaseAdmin } = require('../config/supabase');

const NOTICE_KEY = 'shopper_notices';
const NOTICE_MAX = 5;        // notices kept in the list
const NOTICE_MAX_LEN = 140;  // characters per notice
const ID_RE = /^[a-z0-9]{6,20}$/;

const newId = () => Math.random().toString(36).slice(2, 10).padEnd(8, '0');

// One line of plain text: no line breaks, no runs of spaces, no invisible
// characters (a notice made only of those would show as a blank strip).
const INVISIBLE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const tidyText = (t) => (typeof t === 'string' ? t.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim() : '');

// Cut to the limit without leaving half of an emoji at the end (a lone half
// can make the app's text drawing fail).
const cut = (t) => t.slice(0, NOTICE_MAX_LEN).replace(/[\uD800-\uDBFF]$/, '');

/**
 * Whatever is stored → a clean list. Never throws: a missing row, a hand-edited
 * value or a wrong shape all come back as an empty (or shortened) list.
 */
function readNoticeList(value) {
  const raw = value && typeof value === 'object' && Array.isArray(value.notices) ? value.notices : [];
  const out = [];
  const seen = new Set();
  for (const n of raw) {
    if (!n || typeof n !== 'object') continue;
    const text = cut(tidyText(n.text));
    if (!text) continue;
    let id = typeof n.id === 'string' && ID_RE.test(n.id) && !seen.has(n.id) ? n.id : newId();
    while (seen.has(id)) id = newId();
    seen.add(id);
    out.push({ id, text, active: n.active === true });
    if (out.length >= NOTICE_MAX) break;
  }
  return out;
}

/**
 * Checks a list sent by the admin panel. Strict, unlike readNoticeList:
 * anything wrong is refused with a plain message instead of being quietly
 * dropped, so the panel can never believe a notice was saved when it was not.
 * Returns { notices } or { error }.
 */
function checkNoticeList(input) {
  if (!Array.isArray(input)) return { error: 'notices must be a list' };
  if (input.length > NOTICE_MAX) return { error: `No more than ${NOTICE_MAX} notices` };
  const notices = [];
  const seen = new Set();
  for (const n of input) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return { error: 'Each notice needs its text and an on/off setting' };
    if (typeof n.text !== 'string') return { error: 'Each notice needs its text' };
    const text = tidyText(n.text);
    if (!text) return { error: 'A notice cannot be empty' };
    if (text.length > NOTICE_MAX_LEN) return { error: `A notice can be at most ${NOTICE_MAX_LEN} characters` };
    if (typeof n.active !== 'boolean') return { error: 'Each notice must be on or off' };
    let id = typeof n.id === 'string' && ID_RE.test(n.id) ? n.id : newId();
    while (seen.has(id)) id = newId();
    seen.add(id);
    notices.push({ id, text, active: n.active });
  }
  return { notices };
}

/**
 * The saved list, straight from the table (never from a cache).
 * THROWS when the database cannot be read — a failed read must never look
 * like "no notices".
 */
async function readStoredNotices() {
  const { data, error } = await supabaseAdmin
    .from('platform_settings')
    .select('value, updated_at')
    .eq('key', NOTICE_KEY)
    .maybeSingle();
  if (error) throw new Error(error.message);
  let value = data ? data.value : null;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch (e) { value = null; } }
  return { notices: readNoticeList(value), updated_at: data ? data.updated_at : null };
}

// ── What the app is served ────────────────────────────────────────────────────
// Kept for one minute. Unlike the general settings cache, a failed read is
// never remembered as "nothing to show": the last good list is served instead,
// and with no good list yet the caller gets an error (the app then keeps what
// it already had).
const LIVE_TTL_MS = 60 * 1000;
let live = null;      // { notices: [{ id, text }], at }
let liveVersion = 0;  // bumped on every save, so a slow older read cannot overwrite a newer list

const onlyLive = (notices) => notices.filter((n) => n.active).map((n) => ({ id: n.id, text: n.text }));

async function getLiveNotices() {
  if (live && Date.now() - live.at < LIVE_TTL_MS) return live.notices;
  const version = liveVersion;
  try {
    const { notices } = await readStoredNotices();
    const fresh = onlyLive(notices);
    if (version !== liveVersion) return live ? live.notices : fresh; // a save happened meanwhile — its list wins
    live = { notices: fresh, at: Date.now() };
    return fresh;
  } catch (e) {
    if (live) return live.notices;
    throw e;
  }
}

/** After a save: serve exactly this list from now on. */
function setLiveNotices(notices) {
  liveVersion += 1;
  live = { notices: onlyLive(notices), at: Date.now() };
}

/** After a save that could not be confirmed: read the table again next time. */
function forgetLiveNotices() {
  liveVersion += 1;
  live = null;
}

module.exports = {
  NOTICE_KEY, NOTICE_MAX, NOTICE_MAX_LEN, readNoticeList, checkNoticeList,
  readStoredNotices, getLiveNotices, setLiveNotices, forgetLiveNotices,
};
