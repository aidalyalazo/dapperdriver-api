/**
 * categoryNormalizer.js
 *
 * Maps a freeform external category / product-type string (from Shopify
 * `product_type`/tags/title, Square category name, or any future POS) onto one
 * of DapperDriver's canonical shopper-facing categories:
 *
 *   Dresses · Jumpsuits · Sets · Tops · Bottoms · Outerwear · Shoes · Accessories
 *
 * Six of these are the chips the shipped shopper app filters by on Home/Search.
 * Sets and Jumpsuits have no Home chip in build 115, but a boutique's own page
 * builds its chips from its products' categories, and every category is
 * reachable through All and text search — so filing a co-ord under "Sets" is
 * findable today and correct once the app adds the chips, whereas filing it
 * under Accessories (the old default) hides it.
 *
 * Matching is case-insensitive and keyword based with word boundaries, so
 * "Women's Maxi Dresses" → Dresses and "Short Sleeve Tops" → Tops.
 *   - For a product TYPE or TAG string the first matching rule wins, in an order
 *     arranged to avoid collisions (a "dress shirt" is a Top, not a Dress).
 *   - For a product TITLE the right-most keyword wins, because the head noun of
 *     an English product title comes last ("Top Handle Bag" is a bag,
 *     "V-Neck Top & Pants Set" is a set).
 */

const CANONICAL_CATEGORIES = ['Dresses', 'Jumpsuits', 'Sets', 'Tops', 'Bottoms', 'Outerwear', 'Shoes', 'Accessories'];
const DEFAULT_CATEGORY = 'Accessories';

// Ordered [canonical, pattern, veto?]. Patterns use word boundaries so short
// keywords ("top", "short", "set") don't match inside unrelated words. English
// plus the Spanish terms Miami boutiques use in product types.
const ACCESSORY_WORDS = '\\b(accessor\\w*|bags?|purses?|handbags?|clutch(?:es)?|totes?|backpacks?|jewel\\w*|necklaces?|bracelets?|earrings?|rings?|hats?|caps?|beanies?|scarves|scarfs?|belts?|sunglasses|glasses|gloves?|wallets?|watch(?:es)?|socks?|ties?|scrunchies?|headbands?|keychains?|bolsos?|carteras?|aretes|collares|pulseras?|anillos?)\\b';

// Jewelry MATERIALS ("gold filled", "18K gold", "sterling silver"). A jeweller's
// "Forma 18K Gold Filled Set" names no item word at all, so without this it
// was filed as a clothing set (and its "Sets" tag said the same). A karat
// figure counts only next to "gold": "10K Running Set" is not jewelry.
const JEWELRY_MATERIAL = /\b(gold[\s-]?(?:filled|plated)|\d{1,2}\s?(?:k|kt|ct|karat|carat)\s+(?:(?:white|yellow|rose)\s+)?gold|sterling\s+silver|vermeil)\b/;

const RULES = [
  ['Jumpsuits', /\b(jumpsuits?|rompers?|playsuits?|onesies?|catsuits?|overalls?|enterizos?)\b/g],

  // A clothing set / co-ord — but not a jewelry, gift or beauty "set".
  ['Sets', /\b(sets?|co-?ords?|two[\s-]*piece|2[\s-]*(?:pc|piece)|three[\s-]*piece|3[\s-]*(?:pc|piece)|twinsets?|conjuntos?)\b/g,
    (t) => new RegExp(ACCESSORY_WORDS, '').test(t) || /\b(gift|makeup|brush(es)?|candles?|hair|nails?)\b/.test(t)
      || JEWELRY_MATERIAL.test(t)],

  // A "dress shirt" / "dress pant(s)" / "dress top" is NOT a dress.
  ['Dresses', /\b(dress(?:es|y)?|gowns?|vestidos?)\b/g,
    (t) => /\bdress\s*(shirt|pant|top|sock|shoe|boot)/.test(t) && !/\b(dresses|gowns?|vestidos?)\b/.test(t)],

  // Outerwear before Tops so "sweater jacket" lands as Outerwear; cardigans and
  // sweaters themselves are Tops (handled by the Tops rule below).
  ['Outerwear', /\b(outerwear|jackets?|coats?|parkas?|blazers?|overcoats?|trench(?:coat)?s?|puffers?|windbreakers?|anoraks?|ponchos?|capes?|vests?|fleeces?|shackets?|chaquetas?|abrigos?)\b/g],

  ['Shoes', /\b(shoes?|boots?|booties|sneakers?|heels?|footwear|sandals?|loafers?|flats?|pumps?|slippers?|mules?|espadrilles?|clogs?|oxfords?|wedges?|trainers?|stilettos?|slides?|slingbacks?|mary\s*janes?|zapatos?|sandalias?|botas?|tacones)\b/g],

  // Tops before Bottoms so "short sleeve top" → Tops (the word "short" would
  // otherwise pull it into Bottoms). Sweaters/knitwear/hoodies count as Tops.
  ['Tops', /\b(tops?|tees?|t-?shirts?|shirts?|blouses?|tanks?|camis(?:ole)?s?|bodysuits?|crop\s*tops?|polos?|tunics?|halters?|sweaters?|sweatshirts?|hoodies|hoody|knits?|knitwear|cardigans?|pullovers?|jumpers?|turtlenecks?|henleys?|flannels?|corsets?|bustiers?|bralettes?|blusas?|camisas?)\b/g],

  ['Bottoms', /\b(bottoms?|pants?|trousers?|jeans?|denim|chinos?|slacks?|leggings?|joggers?|sweatpants?|skirts?|skorts?|shorts?|culottes?|capris?|palazzos?|faldas?|pantalon(?:es)?)\b/g],

  // Accessories — explicit (also the fallback for anything unmatched above).
  ['Accessories', new RegExp(ACCESSORY_WORDS, 'g')],
];

function prep(raw) {
  if (raw == null) return '';
  return String(raw).toLowerCase().trim();
}

/** Every category whose rule matches, in rule order. */
function matchAll(t) {
  const out = [];
  for (const [category, pattern, veto] of RULES) {
    pattern.lastIndex = 0;
    if (pattern.test(t) && !(veto && veto(t))) out.push(category);
  }
  return out;
}

/**
 * The part of a title that names the item: "Maxi Dress with Belt" is a dress,
 * so anything after "with" / "w/" is a detail, and a fabric word such as
 * "denim" says what it is made of, not what it is.
 */
function titleCore(title) {
  return title.split(/\s(?:with|w\/)\s/)[0].replace(/\bdenim\b/g, ' ');
}

/** First matching rule wins (product types, tag strings, POS category names). */
function matchFirst(t) {
  for (const [category, pattern, veto] of RULES) {
    pattern.lastIndex = 0;
    if (pattern.test(t) && !(veto && veto(t))) return category;
  }
  return null;
}

/** Right-most keyword wins (product titles: the head noun comes last). */
function matchRightmost(t) {
  let best = null;
  let bestEnd = -1;
  for (const [category, pattern, veto] of RULES) {
    if (veto && veto(t)) continue;
    pattern.lastIndex = 0;
    let m;
    let end = -1;
    while ((m = pattern.exec(t)) !== null) {
      end = m.index + m[0].length;
      if (m[0].length === 0) pattern.lastIndex++;
    }
    if (end > bestEnd) { bestEnd = end; best = category; }
  }
  return best;
}

/**
 * Classify from the best available signal, in priority order: explicit product
 * type, then title, then tags. `matched: false` means nothing recognisable was
 * found and `category` is only the default — callers that know more (for
 * example the store's dominant category) can substitute a better fallback.
 *
 * @param {{ type?: string, title?: string, tags?: string|string[] }} signals
 * @returns {{ category: string, matched: boolean, via: 'type'|'title'|'tags'|null }}
 */
function classifyCategory({ type, title, tags } = {}) {
  const typeText = prep(type);
  const titleText = titleCore(prep(title));
  const titleCategory = titleText ? matchRightmost(titleText) : null;
  if (typeText) {
    const fromType = matchAll(typeText);
    // A combined type ("Dresses & Jumpsuits") names several categories: let
    // the title say which one this product is.
    if (fromType.length > 1 && titleCategory && fromType.includes(titleCategory)) {
      return { category: titleCategory, matched: true, via: 'type' };
    }
    if (fromType.length) return { category: fromType[0], matched: true, via: 'type' };
  }
  if (titleCategory) return { category: titleCategory, matched: true, via: 'title' };
  // A title that names a jewelry material and no clothing item is jewelry,
  // whatever its tags say ("Sets" on a necklace-and-earring set).
  if (titleText && JEWELRY_MATERIAL.test(titleText)) return { category: 'Accessories', matched: true, via: 'title' };
  const tagText = prep(Array.isArray(tags) ? tags.join(', ') : tags);
  if (tagText) {
    const c = matchFirst(tagText);
    if (c) return { category: c, matched: true, via: 'tags' };
  }
  return { category: DEFAULT_CATEGORY, matched: false, via: null };
}

/**
 * @param {string} raw - external category / product_type / tag string
 * @returns {string} one of CANONICAL_CATEGORIES (defaults to 'Accessories')
 */
function normalizeCategory(raw) {
  const t = prep(raw);
  if (!t) return DEFAULT_CATEGORY;
  return matchFirst(t) || DEFAULT_CATEGORY;
}

module.exports = { normalizeCategory, classifyCategory, CANONICAL_CATEGORIES, DEFAULT_CATEGORY };
