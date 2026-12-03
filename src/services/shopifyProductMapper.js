/**
 * shopifyProductMapper.js — pure mapping from one Shopify Admin REST product to
 * DapperDriver listings. No network, no database: everything here can be run
 * against a saved catalog.
 *
 * Why this exists
 * ---------------
 * The sync used to treat Shopify's FIRST option as the size. Real stores list
 * Color first and Size second on most products, so colours landed in `sizes`
 * and the real size was dropped. Option NAMES decide the axes here, never
 * option position.
 *
 * One listing per colour
 * ----------------------
 * The shipped app shows colours as unnamed dots and can paint only a dozen
 * colour names, so a shopper cannot tell most colours apart. Each colour of a
 * Shopify product therefore becomes its OWN DapperDriver listing, named
 * "<title> - <colour>", with `colors` left empty and only its sizes to choose:
 *   - a product with one colour (or none) is a single listing;
 *   - a product with several colours yields one listing per colour, and ONLY
 *     for colours the merchant has given their own photo — a colour without a
 *     photo is left out until one is assigned in Shopify;
 *   - EXCEPT when no colour of the product has a photo of its own at all: then
 *     every colour is listed and they share the product's photos.
 * This also removes two hazards of a size × colour grid on one listing: a
 * combination Shopify does not sell being orderable against total stock, and
 * the app opening on a sold-out default pair.
 *
 * Storage contract (shared with manual products, the shopper app, the order
 * check `resolveVariantStock` and the SQL `fn_resolve_variant_key`):
 *   sizes          ['7','8']            only sizes that are IN STOCK, so the
 *                                       app's default (first size) is buyable
 *   colors         []                   never used for synced listings
 *   variant_stock  { '7': 3, '9': 0 }   every size of the colour, sold-out ones
 *                                       as 0 so a stale cart line resolves to 0
 *   size_inventory { '7': 3, '9': 0 }   same numbers (display)
 *   variant_map    { '7': '<id>' }      size → Shopify variant id
 * A listing with no size axis has none of the maps: total stock only, and its
 * single variant id is `externalVariantId`.
 */

const { htmlToText } = require('../utils/htmlToText');

// A variant Shopify does not track has no quantity to read. The merchant sells
// it without a count, so it is listed as available with a nominal stock rather
// than hidden; every sync resets it. Kept above the app's "Only N left"
// threshold (5) so it never shows a false scarcity warning.
const UNTRACKED_STOCK = 10;
const IMAGE_WIDTH = 1000;
// Whole-photo canvas for photos wider than the app's photo boxes (see resizedImage).
const CANVAS_RATIO = 3 / 4;       // canvas width / height
// Photos wider than this (width / height) get the canvas. The card box is 0.78
// wide per 1 tall, but a photo only slightly wider than that loses just a
// sliver at the sides when it fills the box, and the canvas would cost it more
// than that (white strips, a lower position on the product page) — so the
// canvas starts at 0.9, where the side cut passes ~13%.
const CANVAS_MIN_RATIO = 0.9;
const CANVAS_COLOR = 'ffffff';
// Separates the Shopify product id from the colour in a split listing's
// external id, e.g. "7719957135475::Gold".
const COLOR_ID_SEPARATOR = '::';

const SIZE_NAME = /\b(sizes?|tallas?|taille|tama[nñ]os?)\b/i;
const COLOR_NAME = /\b(colou?rs?|shades?|prints?|patterns?|finish(?:es)?|styles?|materials?|metals?)\b/i;
// Values that are plainly sizes, for options whose NAME says nothing useful.
const SIZE_VALUE = /^(?:x{0,3}s|m|x{0,3}l|[1-5]x(?:l)?|os|o\/s|one\s*size|free\s*size|[sml]\s*\/\s*[mlx]{1,3}|\d{1,2}(?:\.5)?(?:\s*(?:us|eu|uk|m|w))?|(?:us|eu|uk)\s*\d{1,2}(?:\.5)?|w?\d{2}(?:\s*x\s*\d{2})?|\d{2,3}[a-h]{1,3})$/i;
const GIFT_CARD = /^gift[\s_-]*cards?$/i;
// The title must END with "gift card": "Shoe Love Gift Card" is one, a
// "Gift Card Holder Wallet" is not.
const GIFT_CARD_TITLE = /\bgift[\s_-]*cards?$/i;

function clean(v) {
  return v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
}

/** Why a product must not be imported at all, or null when it should be. */
function skipReason(sp) {
  if (sp.gift_card === true) return 'gift card';
  if (GIFT_CARD.test(clean(sp.product_type))) return 'gift card';
  if (GIFT_CARD_TITLE.test(clean(sp.title))) return 'gift card';
  if ((sp.options || []).some((o) => /denomination/i.test(clean(o && o.name)))) return 'gift card';
  if (!Array.isArray(sp.variants) || sp.variants.length === 0) return 'no variants';
  return null;
}

/**
 * Decide which option position is the size axis and which positions make up
 * the colour axis. Returns 1-based positions (matching variant.option1..3).
 */
function classifyOptions(sp) {
  const options = (sp.options || [])
    .map((o, i) => ({
      position: Number(o.position) || i + 1,
      name: clean(o.name),
      values: (o.values || []).map(clean).filter(Boolean),
    }))
    // Shopify's placeholder for a product with no real options.
    .filter((o) => !(o.name.toLowerCase() === 'title' && o.values.length <= 1));

  let size = options.find((o) => SIZE_NAME.test(o.name)) || null;
  const named = new Set(options.filter((o) => COLOR_NAME.test(o.name)).map((o) => o.position));
  if (!size) {
    // No option is NAMED as a size: accept one whose values are all sizes,
    // unless its name already says it is a colour-type axis.
    size = options.find((o) => !named.has(o.position) && o.values.length > 0
      && o.values.every((v) => SIZE_VALUE.test(v))) || null;
  }
  const colorPositions = options.filter((o) => !size || o.position !== size.position).map((o) => o.position);
  // True when every option on the colour axis is NAMED as a colour-type option
  // (Color, Shade, Print …) — not just "whatever is not the size".
  const colorNamed = colorPositions.length > 0 && colorPositions.every((p) => named.has(p));
  return { sizePosition: size ? size.position : null, colorPositions, colorNamed };
}

function variantQuantity(v) {
  // inventory_management is null when Shopify does not track the variant.
  // (Absent field ⇒ assume tracked and trust inventory_quantity.)
  if (v.inventory_management === null) return UNTRACKED_STOCK;
  const q = parseInt(v.inventory_quantity, 10);
  return Number.isFinite(q) && q > 0 ? q : 0;
}

/**
 * The address stored for a photo: a 1000-wide copy from Shopify's image server.
 *
 * The app shows product photos in TALL boxes and fills them (cards are about
 * 0.78 wide per 1 tall, the product page 0.82; the Saved screen's box is nearly
 * square and gets its own canvas shape, see utils/productImages). A photo wider than its box is
 * zoomed until its height fits and the sides are cut off — a 500x271 shoe shot
 * showed as a close-up of two straps. So a photo wider than the box is asked
 * for on a 3:4 white canvas (`height` + `pad_color`): Shopify fits the WHOLE
 * photo inside it, and the app then has nothing to cut. Photos that are already
 * tall are left exactly as before. Needs the photo's size, which Shopify sends
 * with every image; without it the plain 1000-wide copy is used.
 */
function resizedImage(img) {
  const src = typeof img === 'string' ? img : (img && img.src);
  try {
    const u = new URL(src);
    const shopifyCdn = u.hostname === 'cdn.shopify.com' || u.pathname.includes('/cdn/shop/');
    if (!shopifyCdn) return src;
    u.searchParams.set('width', String(IMAGE_WIDTH));
    u.searchParams.delete('height');
    u.searchParams.delete('pad_color');
    u.searchParams.delete('crop');
    const w = img && typeof img === 'object' ? Number(img.width) : NaN;
    const h = img && typeof img === 'object' ? Number(img.height) : NaN;
    if (w > 0 && h > 0 && w / h > CANVAS_MIN_RATIO) {
      u.searchParams.set('height', String(Math.round(IMAGE_WIDTH / CANVAS_RATIO)));
      u.searchParams.set('pad_color', CANVAS_COLOR);
    }
    return u.toString();
  } catch {
    return src;
  }
}

function parseTags(tags) {
  if (Array.isArray(tags)) return tags.map(clean).filter(Boolean);
  if (typeof tags === 'string') return tags.split(',').map(clean).filter(Boolean);
  return [];
}

/** Case- and punctuation-insensitive identity of a colour label. */
function colorKey(color) {
  return clean(color).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * For each product photo (in gallery order): which colour it belongs to.
 *   tagged: true   the merchant assigned it to variants of exactly ONE colour —
 *                  that colour's "own" photo
 *   tagged: false  no single-colour assignment; `owner` is then either a colour
 *                  (a follow-up shot) or null (shared by every colour)
 * Merchants usually tag one hero photo per colour and leave the shots that
 * follow it untagged, so an untagged photo belongs to the tagged colour before
 * it. When all the tagged photos sit together with nothing between them, the
 * untagged ones cannot be attributed and stay shared. A photo tagged to
 * variants of several colours is shared too.
 */
function assignImageOwners(sp, images, groupOfVariant) {
  // image id → variant ids, from either API shape.
  const variantsOfImage = new Map();
  const add = (imageId, variantId) => {
    if (imageId == null || variantId == null) return;
    const k = String(imageId);
    if (!variantsOfImage.has(k)) variantsOfImage.set(k, new Set());
    variantsOfImage.get(k).add(String(variantId));
  };
  for (const img of images) for (const vid of img.variant_ids || []) add(img.id, vid);
  for (const v of sp.variants || []) {
    add(v.image_id, v.id);
    if (v.featured_image) add(v.featured_image.id, v.id);
  }

  const owners = images.map((img) => {
    const vids = variantsOfImage.get(String(img.id));
    if (!vids || !vids.size) return { tagged: false, owner: null };
    const colours = new Set([...vids].map((id) => groupOfVariant.get(id)).filter((c) => c !== undefined));
    if (colours.size === 1) return { tagged: true, owner: [...colours][0] };
    return { tagged: false, owner: null, multi: true, colours };
  });

  const taggedAt = owners.map((o, i) => (o.tagged ? i : -1)).filter((i) => i >= 0);
  if (taggedAt.length) {
    const first = taggedAt[0];
    const last = taggedAt[taggedAt.length - 1];
    const interleaved = owners.slice(first, last + 1).some((o) => !o.tagged && !o.multi);
    if (interleaved) {
      let current = null;
      owners.forEach((o) => {
        if (o.tagged) current = o.owner;
        else if (!o.multi && current !== null) o.owner = current;
      });
    }
  }
  return owners;
}

/** "<title> - <colour>", unless the title already names the colour. */
function listingName(title, color) {
  if (!color) return title;
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const t = ` ${norm(title)} `;
  const c = norm(color);
  if (c && t.includes(` ${c} `)) return title;
  return `${title} - ${color}`;
}

/**
 * @param {object} sp Shopify Admin REST product
 * @returns {{ skip: string } | {
 *   skip: null,
 *   categorySignals: { type: string, title: string, tags: string[] },
 *   listings: Array<object>,          one per importable colour (or a single one)
 *   excludedColors: string[]          colours left out for lack of their own photo
 * }}
 */
function mapShopifyProduct(sp, opts = {}) {
  // opts.hiddenPhotos: { [listing external id]: [Shopify image id, ...] } —
  // unassigned photos that were checked by eye and show a colour this listing
  // does not sell (see src/data/shopifyPhotoOverrides.json).
  const hiddenPhotos = (opts && opts.hiddenPhotos) || null;
  const reason = skipReason(sp);
  if (reason) return { skip: reason };

  const title = clean(sp.title);
  const tags = parseTags(sp.tags);
  const description = htmlToText(sp.body_html);
  const { sizePosition, colorPositions, colorNamed } = classifyOptions(sp);

  // Group variants by colour, in Shopify's order. Colours are matched on a
  // normalised key, so "Off White" / "Off white" / "BROWN." / "BROWN" are one
  // colour; the first spelling seen is the one shown.
  const groups = [];
  const byColor = new Map();
  for (const v of sp.variants) {
    const color = colorPositions.map((p) => clean(v[`option${p}`])).filter(Boolean).join(' - ');
    const key = colorKey(color);
    let g = byColor.get(key);
    if (!g) { g = { color, key, variants: [] }; byColor.set(key, g); groups.push(g); }
    g.variants.push(v);
  }
  const split = groups.length > 1;

  // Which colour each photo belongs to (null = shared by all colours).
  const allImages = (sp.images || []).filter((i) => i && i.src);
  const groupOfVariant = new Map();
  for (const g of groups) for (const v of g.variants) groupOfVariant.set(String(v.id), g.key);
  const imageOwners = assignImageOwners(sp, allImages, groupOfVariant);

  const listings = [];
  const excludedColors = [];
  // The merchant has not given ANY colour a photo of its own (no photo is
  // assigned to exactly one colour). Nothing tells the colours apart, so
  // instead of leaving the whole product out, every colour is listed and they
  // share the photos — a shopper may see another colour's photo on a listing
  // (owner's decision, Dec 3 2026). As soon as one colour gets its own photo in
  // Shopify the stricter rule below applies again to all of them. Only for an
  // axis the store itself NAMES as a colour: an unnamed axis could be a length
  // or a second size, which must not turn into separate listings this way.
  const noColourPhotos = split && colorNamed && !imageOwners.some((o) => o.tagged);

  for (const g of groups) {
    const externalProductId = g.key ? `${sp.id}${COLOR_ID_SEPARATOR}${g.key}` : String(sp.id);
    const hiddenList = hiddenPhotos && Array.isArray(hiddenPhotos[externalProductId]) ? hiddenPhotos[externalProductId] : null;
    const hidden = hiddenList && hiddenList.length ? new Set(hiddenList.map(String)) : null;
    // Only photos the merchant did NOT assign to this colour can be hidden; a
    // photo assigned to it is always shown.
    const visible = (list) => (hidden ? list.filter((img) => !hidden.has(String(img.id))) : list);
    let images;
    if (split) {
      // A colour is listed only when the merchant gave it a photo of its own:
      // one tagged to this colour and to no other.
      const own = allImages.filter((img, i) => imageOwners[i].tagged && imageOwners[i].owner === g.key);
      if (!own.length && !noColourPhotos) { excludedColors.push(g.color); continue; }
      // Its own photos first, then the follow-up shots that belong to it and
      // any photo shared by every colour — never another colour's photo.
      const rest = allImages.filter((img, i) => {
        const o = imageOwners[i];
        if (o.tagged) return false;
        if (o.multi) return o.colours.has(g.key); // shared by a few colours, this one included
        return o.owner === g.key || o.owner === null;
      });
      images = [...own, ...visible(rest)];
      // Still nothing to show (a product with no photos, or every photo hidden
      // or assigned to other colours): a colour is never listed without a photo.
      if (!images.length) { excludedColors.push(g.color); continue; }
    } else {
      // One colour: every photo is this listing's, but lead with the one(s) the
      // merchant assigned to its variants — that is the photo their own site
      // shows for it. Shopify's order can start with a leftover shot of a colour
      // that is no longer sold ("Zoe Heel" was Gold only, yet led with cream).
      const assigned = allImages.filter((img, i) => imageOwners[i].tagged);
      const others = allImages.filter((img, i) => !imageOwners[i].tagged);
      // With no assigned photo there is no reference for "this listing's
      // colour", so nothing is hidden (and a listing never loses every photo).
      images = assigned.length ? [...assigned, ...visible(others)] : [...others];
    }

    const sizeOrder = [];
    const sizeInventory = {};
    const variantMap = {};
    let stock = 0;
    const rows = g.variants.map((v) => ({
      v,
      size: sizePosition ? clean(v[`option${sizePosition}`]) : '',
      qty: variantQuantity(v),
    }));
    for (const { v, size, qty } of rows) {
      stock += qty;
      if (!size) continue;
      // Shopify's own order, kept in an array: object keys would put "6" and
      // "7" ahead of "5.5".
      if (!(size in sizeInventory)) sizeOrder.push(size);
      sizeInventory[size] = (sizeInventory[size] || 0) + qty;
      if (variantMap[size] == null && v.id != null) variantMap[size] = String(v.id);
    }
    const sizes = sizeOrder.filter((size) => sizeInventory[size] > 0);
    const hasSizes = sizeOrder.length > 0;

    // Price from the first variant a shopper can actually buy; a sold-out
    // first variant often carries a stale price.
    const priced = (rows.find((r) => r.qty > 0) || rows[0]).v;
    const price = parseFloat(priced.price);
    const compare = priced.compare_at_price != null ? parseFloat(priced.compare_at_price) : NaN;
    // A listing has ONE price. If the sizes a shopper can buy are priced
    // differently in the store, "the" price depends on which size happens to be
    // in stock first, and would flip as sizes sell and restock — so a re-sync
    // leaves such a listing's price alone (see priceKnown / priceUniform).
    const buyable = rows.some((r) => r.qty > 0) ? rows.filter((r) => r.qty > 0) : rows;
    const priceKey = (v) => `${parseFloat(v.price)}|${v.compare_at_price != null ? parseFloat(v.compare_at_price) : ''}`;
    const priceUniform = new Set(buyable.map((r) => priceKey(r.v))).size === 1;
    const first = g.variants[0];

    listings.push({
      // Keyed by the normalised colour whenever the product has a colour at
      // all, so the listing keeps its identity (saves, reviews, sales) when the
      // merchant fixes a colour's spelling or adds a second colour later.
      externalProductId,
      externalVariantId: String(first.id != null ? first.id : ''),
      color: g.color || null,
      sku: clean(first.sku) || null,
      // False when Shopify gave no usable price and `fields.price` is only the
      // 0.01 placeholder — a re-sync must never save that over a real price.
      priceKnown: Number.isFinite(price) && price > 0,
      priceUniform,
      stock,
      sizes,
      sizeInventory: hasSizes ? sizeInventory : null,
      variantStock: hasSizes ? { ...sizeInventory } : null,
      variantMap: hasSizes ? variantMap : null,
      fields: {
        name: listingName(title, g.color),
        description,
        price: Number.isFinite(price) && price > 0 ? price : 0.01,
        compare_price: Number.isFinite(compare) && Number.isFinite(price) && compare > price ? compare : null,
        images: images.map(resizedImage),
        tags,
      },
    });
  }

  return {
    skip: null,
    categorySignals: { type: clean(sp.product_type), title, tags },
    listings,
    excludedColors,
  };
}

/**
 * The key a size selection resolves to in a variant map, mirroring
 * `resolveVariantStock` / `fn_resolve_variant_key`: the exact size first, then
 * a '/'-split match (older rows keyed "<size> / <colour>"). Null when nothing
 * matches.
 */
function resolveVariantKey(map, size, color) {
  if (!map) return null;
  const s = clean(size);
  const c = clean(color);
  const candidates = [];
  if (s && c) candidates.push(`${s} / ${c}`, `${c} / ${s}`);
  if (s) candidates.push(s);
  for (const k of candidates) {
    if (map[k] != null) return k;
  }
  if (!s) return null;
  for (const k of Object.keys(map)) {
    const parts = k.split('/').map((p) => p.trim());
    if (parts.includes(s) && (!c || parts.includes(c))) return k;
  }
  return null;
}

const DOMINANT_SHARE = 0.6;
const DOMINANT_MIN_MATCHED = 10;
const DOMINANT_MIN_COVERAGE = 0.4;

/**
 * Category for every mapped PRODUCT of one store (its listings share it). A
 * product with no usable signal (blank type, a name like "Prema Portafino")
 * takes the store's dominant category when the store clearly has one — a shoe
 * store's untyped products are shoes — and only otherwise the generic default.
 * "Clearly" means: enough products were recognised at all, and one category
 * holds most of them.
 *
 * @param {Array<{ categorySignals: object }>} items mapped (non-skipped) products
 * @returns {string[]} one category per item, same order
 */
function assignCategories(items) {
  const { classifyCategory, DEFAULT_CATEGORY } = require('./categoryNormalizer');
  const results = items.map((it) => classifyCategory(it.categorySignals));
  const counts = {};
  let matched = 0;
  for (const r of results) {
    if (!r.matched) continue;
    matched++;
    counts[r.category] = (counts[r.category] || 0) + 1;
  }
  let dominant = null;
  const enough = matched >= DOMINANT_MIN_MATCHED && matched / Math.max(1, items.length) >= DOMINANT_MIN_COVERAGE;
  if (enough) {
    for (const [category, n] of Object.entries(counts)) {
      if (n / matched >= DOMINANT_SHARE) dominant = category;
    }
  }
  return results.map((r) => (r.matched ? r.category : (dominant || DEFAULT_CATEGORY)));
}

module.exports = {
  mapShopifyProduct, classifyOptions, resolveVariantKey, skipReason, assignCategories,
  UNTRACKED_STOCK, IMAGE_WIDTH, COLOR_ID_SEPARATOR,
};
