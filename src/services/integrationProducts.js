/**
 * Integration product import with manual-product de-duplication.
 *
 * Problem: a sync used to insert a NEW product for every external item, even
 * when the boutique had already added that same item manually — leaving two
 * listings for one physical product with diverging stock. This adopts an
 * existing UNMAPPED product (the boutique's manual one) when it clearly refers
 * to the same item, instead of duplicating it.
 */
const { supabaseAdmin } = require('../config/supabase');

function normName(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Import one synced product. Called only when there is NO existing mapping for
 * (integration, externalProductId). Either adopts a matching unmapped product
 * (exact SKU, else exact normalized name) — keeping its curated name/price/
 * images and just syncing stock — or inserts a new one. Writes the mapping.
 *
 * @returns {Promise<{ productId: string, adopted: boolean }>}
 */
async function importSyncedProduct({
  boutiqueId, integrationId, source,
  externalProductId, externalVariantId, variantMap,
  sku, stock, fields,
}) {
  // 1. Find an adoptable existing product (manual / not yet integration-linked).
  // Only adopt products that aren't already integration-managed — never touch a
  // product another integration owns, and don't double-adopt within one sync.
  const isLinked = async (productId) => {
    const { data: m } = await supabaseAdmin.from('integration_product_map')
      .select('id').eq('dapper_product_id', productId).limit(1);
    return !!(m && m.length > 0);
  };
  let adopt = null;
  // The SKU's holder is already linked to another store item (stores reuse one
  // SKU across colours and products): it is not this item, so this item is
  // looked up by name instead and never takes that SKU.
  let skuTaken = false;
  if (sku) {
    const { data } = await supabaseAdmin.from('products')
      .select('id, sku').eq('boutique_id', boutiqueId).eq('sku', sku).limit(1);
    adopt = data?.[0] || null;
    if (adopt && await isLinked(adopt.id)) { adopt = null; skuTaken = true; }
  }
  if (!adopt && fields.name) {
    const { data } = await supabaseAdmin.from('products')
      .select('id, name').eq('boutique_id', boutiqueId);
    const target = normName(fields.name);
    // The first listing of that name that is not linked yet (two store items
    // can carry the same name).
    for (const p of (data || []).filter((x) => normName(x.name) === target)) {
      if (!(await isLinked(p.id))) { adopt = p; break; }
    }
  }

  let productId;
  let adopted = false;

  if (adopt) {
    // `source` is deliberately left as it was. It records where the listing's
    // name, price and photos come from: a hand-made listing that gets linked
    // stays 'manual' and keeps its curated price and photos (re-syncs only
    // refresh price/photos where source is the store), while a listing that was
    // imported earlier and is being re-linked after a reconnect is still
    // 'shopify' and keeps following the store. Stock follows the link, not this.
    await supabaseAdmin.from('products')
      .update({
        stock,
        sku: (sku && !skuTaken) ? sku : undefined,   // backfill SKU only if we have one that is free
        status: 'active',
        updated_at: new Date().toISOString(),
      })
      .eq('id', adopt.id);
    productId = adopt.id;
    adopted = true;
  } else {
    const row = {
      boutique_id: boutiqueId,
      source,
      sku: sku || null,
      stock,
      status: 'active',
      ...fields,
    };
    let { data: created, error } = await supabaseAdmin.from('products')
      .insert(row).select('id').single();
    // Stores reuse one SKU across colours and even across products, and a SKU
    // can only be held by one listing here. The SKU is not what links a listing
    // to the store (the mapping below is), so a listing whose SKU is already
    // taken is listed without it instead of failing on every sync.
    if (error && row.sku && error.code === '23505'
        && /sku/i.test(`${error.message || ''} ${error.details || ''}`)) {
      ({ data: created, error } = await supabaseAdmin.from('products')
        .insert({ ...row, sku: null }).select('id').single());
    }
    if (error) throw new Error(error.message);
    productId = created.id;
  }

  const { error: mapError } = await supabaseAdmin.from('integration_product_map').insert({
    integration_id:      integrationId,
    dapper_product_id:   productId,
    external_product_id: externalProductId,
    external_variant_id: externalVariantId || null,
    variant_map:         variantMap || null,   // { size: external_variant_id } for per-size decrement
    last_stock_sync:     new Date().toISOString(),
  });
  if (mapError) {
    // The map has UNIQUE(integration_id, external_product_id): a losing racer
    // (or any other insert failure) must not leave its just-created product
    // live and orphaned.
    if (!adopted) {
      const { error: cleanupError } = await supabaseAdmin
        .from('products').delete().eq('id', productId);
      if (cleanupError) {
        console.error(`[Integrations] Orphan cleanup failed for product ${productId}:`, cleanupError.message);
      }
    }
    throw new Error(`Product map insert failed for ${externalProductId}: ${mapError.message}`);
  }

  return { productId, adopted };
}

/**
 * Possible-duplicate groups for a boutique: products that share a normalized
 * name. Used by the boutique portal to review/merge leftovers the auto-adopt
 * (which requires an exact match at sync time) didn't catch.
 */
async function findDuplicateGroups(boutiqueId) {
  const { data: products } = await supabaseAdmin.from('products')
    .select('id, name, source, sku, stock, status, images, price')
    .eq('boutique_id', boutiqueId)
    .neq('status', 'inactive');

  const groups = {};
  for (const p of products || []) {
    const k = normName(p.name);
    if (!k) continue;
    (groups[k] = groups[k] || []).push(p);
  }
  return Object.values(groups)
    .filter((g) => g.length > 1)
    .map((g) => ({ name: g[0].name, products: g }));
}

module.exports = { importSyncedProduct, findDuplicateGroups, normName };
