/**
 * Category tags a shopper-facing boutique list should carry.
 *
 * The app's Home chips (Dresses, Tops, Sets, …) filter boutiques on the device
 * by `category_tags` — tags a boutique sets for itself. Boutiques that never
 * set any (most of them) therefore vanish the moment a shopper taps a chip,
 * even when every product they sell is in that category.
 *
 * Here we add the categories of each boutique's ACTIVE products to the tags it
 * already has, so a boutique shows under a chip whenever it actually sells
 * something in that category. Nothing is written to the database: this only
 * shapes the list response, and works for app builds already in the store.
 *
 * - The boutique's own tags come first and are never removed or re-ordered.
 * - Product categories are matched case-insensitively ("tops" == "Tops") and
 *   sent in title case, most products first.
 * - The product read is cached for a few minutes; if it fails, boutiques are
 *   returned exactly as stored.
 */
const { supabaseAdmin } = require('../config/supabase');
const { fetchAllRows } = require('../utils/dbPaginate');
const { ACCESSORIES, isAccessorySubcategory } = require('../utils/categoryFamilies');

const TTL_MS = 5 * 60 * 1000;
let cache = { at: 0, map: null };
let inFlight = null;

const titleCase = (s) => String(s).trim().replace(/\s+/g, ' ').toLowerCase()
  .replace(/(^|[\s\-/&])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());

/** rows: [{ boutique_id, category }] → Map(boutique_id → [category, …] most products first) */
function buildCategoryMap(rows) {
  const counts = new Map();
  for (const r of rows || []) {
    if (!r || !r.boutique_id || typeof r.category !== 'string' || !r.category.trim()) continue;
    const label = titleCase(r.category);
    if (!counts.has(r.boutique_id)) counts.set(r.boutique_id, new Map());
    const m = counts.get(r.boutique_id);
    m.set(label, (m.get(label) || 0) + 1);
    // A ring, earring or necklace also counts as Accessories, so a jewellery
    // boutique still shows under the Accessories chip and search.
    if (isAccessorySubcategory(r.category)) m.set(ACCESSORIES, (m.get(ACCESSORIES) || 0) + 1);
  }
  const out = new Map();
  for (const [id, m] of counts) {
    out.set(id, [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([label]) => label));
  }
  return out;
}

async function loadCategoryMap() {
  const { data, error } = await fetchAllRows(() => supabaseAdmin
    .from('products')
    .select('id, boutique_id, category')
    .eq('status', 'active'));
  if (error) throw new Error(error.message);
  return buildCategoryMap(data);
}

/** Cached Map(boutique_id → product categories), or null when it cannot be read. */
async function getProductCategoryMap() {
  if (cache.map && Date.now() - cache.at < TTL_MS) return cache.map;
  if (!inFlight) {
    inFlight = loadCategoryMap()
      .then((map) => { cache = { at: Date.now(), map }; return map; })
      .catch((e) => {
        console.error('[BoutiqueCategoryTags] could not read product categories:', e.message);
        return cache.map; // stale is better than none; null on a cold failure
      })
      .finally(() => { inFlight = null; });
  }
  return inFlight;
}

/** Copy of a boutique row whose category_tags also cover what it sells. */
function withProductCategories(boutique, map) {
  if (!boutique || typeof boutique !== 'object' || !map) return boutique;
  const derived = map.get(boutique.id);
  if (!derived || derived.length === 0) return boutique;
  const own = Array.isArray(boutique.category_tags) ? boutique.category_tags.filter((t) => typeof t === 'string' && t.trim()) : [];
  const seen = new Set(own.map((t) => t.trim().toLowerCase()));
  if (typeof boutique.primary_category === 'string') seen.add(boutique.primary_category.trim().toLowerCase());
  const extra = derived.filter((t) => !seen.has(t.toLowerCase()));
  if (extra.length === 0) return boutique;
  return { ...boutique, category_tags: [...own, ...extra] };
}

/** Convenience for route handlers: enrich a list, never throw. */
async function addProductCategories(boutiques) {
  if (!Array.isArray(boutiques) || boutiques.length === 0) return boutiques;
  const map = await getProductCategoryMap();
  return map ? boutiques.map((b) => withProductCategories(b, map)) : boutiques;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Pure: ids of boutiques with a product category containing `term` (case-insensitive, 3+ letters). */
function idsSellingCategory(map, term) {
  const q = String(term || '').trim().toLowerCase();
  if (!map || q.length < 3) return [];
  const ids = [];
  for (const [id, labels] of map) {
    if (UUID.test(id) && labels.some((l) => l.toLowerCase().includes(q))) ids.push(id);
  }
  return ids;
}

/**
 * Boutiques that sell something in the category a shopper searched for (the
 * Home chips open a search for the chip's word). Never throws; [] when unknown.
 */
async function boutiqueIdsSellingCategory(term) {
  return idsSellingCategory(await getProductCategoryMap(), term);
}

module.exports = { addProductCategories, withProductCategories, buildCategoryMap, getProductCategoryMap, titleCase, idsSellingCategory, boutiqueIdsSellingCategory };
