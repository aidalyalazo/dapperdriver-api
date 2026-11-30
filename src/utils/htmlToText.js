/**
 * Convert a POS product description (HTML) to plain text for the app.
 *
 * Stripping tags alone glues paragraphs and list items together
 * ("...PLEATSMODEL IS WEARING SIZE M") and leaves entities raw ("GOLD &amp;
 * SILVER"). This keeps block boundaries as line breaks and decodes entities.
 */

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  ndash: '–', mdash: '—', hellip: '…', bull: '•',
  middot: '·', deg: '°', reg: '®', copy: '©', trade: '™',
  frac12: '½', frac14: '¼', frac34: '¾', times: '×',
  eacute: 'é', Eacute: 'É', aacute: 'á', iacute: 'í',
  oacute: 'ó', uacute: 'ú', ntilde: 'ñ', Ntilde: 'Ñ',
  uuml: 'ü', egrave: 'è', agrave: 'à', ccedil: 'ç',
};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try { return String.fromCodePoint(code); } catch { return whole; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED, body) ? NAMED[body] : whole;
  });
}

// A product description is a few KB. Bounding the input keeps the tag regexes
// (which backtrack on long runs of unclosed '<') from ever stalling a sync.
const MAX_HTML_LENGTH = 20000;
const BULLET = '\u0001';

function htmlToText(html) {
  if (html == null) return null;
  let s = String(html).slice(0, MAX_HTML_LENGTH);
  // Drop non-content blocks entirely.
  s = s.replace(/<(script|style|iframe|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  // Block boundaries become line breaks; a list item becomes a bullet marker
  // that is joined to its text below (Shopify's editor puts a newline or a
  // nested <p>/<span> right after <li>).
  s = s.replace(/<li\b[^>]*>/gi, `\n${BULLET}`);
  s = s.replace(/<br\b[^>]*>/gi, '\n');
  s = s.replace(/<\/(td|th)\s*>/gi, ' ');
  s = s.replace(/<\/(p|div|li|ul|ol|h[1-6]|tr|table|section|article|blockquote)\s*>/gi, '\n');
  s = s.replace(/<(p|div|ul|ol|h[1-6]|tr|table|section|article|blockquote)\b[^>]*>/gi, '\n');
  // Remaining tags vanish.
  s = s.replace(/<[^>]*>/g, '');
  s = decodeEntities(s);
  // Tidy whitespace: collapse runs within a line, trim lines, drop blank lines
  // inside a list, cap blank lines elsewhere.
  s = s.replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00A0]+/g, ' ').trim())
    .join('\n')
    .replace(new RegExp(`${BULLET}\\s*`, 'g'), BULLET)        // bullet joins its text
    .replace(new RegExp(`\\n+(?=${BULLET})`, 'g'), '\n')       // one line per bullet
    .replace(new RegExp(BULLET, 'g'), '- ')
    .replace(/^(?:- )+/gm, '- ')                               // nested list item
    .replace(/\n{3,}/g, '\n\n')
    .split('\n').filter((line) => line.trim() !== '-').join('\n') // a bullet with no text
    .trim();
  return s || null;
}

module.exports = { htmlToText, decodeEntities };
