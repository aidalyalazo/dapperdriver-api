/**
 * Size filter for product lists (`GET /products?size=7,7.5,M`).
 *
 * `products.sizes` holds the sizes a listing has IN STOCK, as the boutique
 * labels them: shoe sizes are numbers ("7", "7.5"), clothing sizes letters
 * ("S", "XL", "2X"). A few listings use a range label ("6.5 - 7", "8 - 8.5"),
 * which counts as each size in the range.
 *
 * The database can only match whole labels, so a requested size is turned into
 * every label that stands for it.
 */
// More than every size the app can offer at once (13 shoe + 9 clothing).
const MAX_SIZES = 40;
const NUMBER = /^\d{1,2}(\.\d)?$/;
const LETTERS = /^[A-Za-z0-9]{1,5}$/;

const fmt = (n) => (Number.isInteger(n) ? String(n) : String(n));

/**
 * @param {string|string[]|undefined} raw  the `size` query value
 * @returns {string[]} labels to match with an array-overlap filter; [] = no filter
 */
function sizeLabelsFor(raw) {
  if (raw == null) return [];
  const parts = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean)
    .slice(0, MAX_SIZES);

  const out = new Set();
  for (const p of parts) {
    if (NUMBER.test(p)) {
      const n = Number(p);
      out.add(fmt(n));
      // Half-size range labels this size can sit in: "6.5 - 7" and "7 - 7.5".
      out.add(`${fmt(n - 0.5)} - ${fmt(n)}`);
      out.add(`${fmt(n)} - ${fmt(n + 0.5)}`);
    } else if (LETTERS.test(p)) {
      out.add(p.toUpperCase());
      out.add(p.toLowerCase());
      out.add(p);
    }
    // anything else (punctuation, long text) is ignored — never passed to the query
  }
  return [...out];
}

module.exports = { sizeLabelsFor };
