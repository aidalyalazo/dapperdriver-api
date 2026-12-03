/**
 * Shopify Integration Service
 *
 * Handles OAuth, product import, and inventory sync for Shopify stores.
 *
 * Auth flow:
 *   1. Boutique clicks "Connect Shopify" → GET /api/v1/integrations/shopify/auth?boutique_id=...
 *   2. Redirected to Shopify OAuth → boutique grants access
 *   3. Shopify redirects to /api/v1/integrations/shopify/callback?code=...&shop=...
 *   4. We exchange code for permanent access_token, store in boutique_integrations
 *   5. Trigger initial product sync
 */

const { supabaseAdmin } = require('../config/supabase');
const https = require('https');

const SHOPIFY_API_VERSION = '2024-01';
const SHOPIFY_SCOPE = 'read_products,read_inventory,write_inventory';

// ── OAuth ──────────────────────────────────────────────────────────────────────

/**
 * Generate Shopify OAuth install URL.
 * boutique_id is passed as state so we can link the callback to the boutique.
 */
function buildInstallUrl(shopDomain, boutiqueId, extraState = {}) {
  // Per-store custom-distribution app when the domain is mapped in
  // SHOPIFY_APPS; platform-wide app otherwise.
  const { getAppForShop } = require('../utils/shopifyApps');
  const apiKey = getAppForShop(shopDomain).clientId;
  if (!apiKey) throw new Error(`No Shopify app configured for ${shopDomain}`);
  const redirectUri = encodeURIComponent(`${process.env.API_BASE_URL}/api/v1/integrations/shopify/callback`);
  const { signState } = require('../utils/oauthState');
  // aud + shop make the state single-purpose: the callback rejects states
  // minted by other flows or for a different store.
  const state = signState({ ...extraState, aud: 'shopify-connect', boutique_id: boutiqueId, shop: shopDomain });
  const scope = encodeURIComponent(SHOPIFY_SCOPE);
  return `https://${shopDomain}/admin/oauth/authorize?client_id=${apiKey}&scope=${scope}&redirect_uri=${redirectUri}&state=${state}`;
}

/**
 * Exchange authorization code for permanent access token.
 */
async function exchangeToken(shopDomain, code) {
  const { getAppForShop } = require('../utils/shopifyApps');
  const app = getAppForShop(shopDomain);
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code,
    });
    const options = {
      hostname: shopDomain,
      path: '/admin/oauth/access_token',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { reject(new Error('Invalid Shopify token response')); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Shopify REST helpers ───────────────────────────────────────────────────────

// No Shopify call may wait forever: a stalled connection would otherwise hold
// a sync (and the scheduled re-sync behind it) open until the server restarts.
const REQUEST_TIMEOUT_MS = 30000;

function shopifyRequestRaw(shopDomain, accessToken, path, method = 'GET', body = null, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const bodyStr = body == null ? null : JSON.stringify(body);
    const options = {
      hostname: shopDomain,
      path: `/admin/api/${SHOPIFY_API_VERSION}${path}`,
      method,
      headers: {
        'X-Shopify-Access-Token': accessToken,
        'Content-Type': 'application/json',
        ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
      },
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: data }));
    });
    req.on('error', reject);
    if (timeoutMs > 0) {
      // A request that never answers must not hang its caller forever. The
      // error is marked so callers can tell "no answer" from "Shopify said no".
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(new Error(`Shopify ${method} ${path} timed out after ${timeoutMs} ms`), { noResponse: true }));
      });
    }
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

/**
 * GET returning { body, link }. Rejects on any non-2xx status with Shopify's
 * error body in the message — an error response must never read as an empty
 * result (that is how the page-pagination 400 silently synced zero products).
 */
async function shopifyGetWithLink(shopDomain, accessToken, path) {
  const { status, headers, raw } = await shopifyRequestRaw(shopDomain, accessToken, path, 'GET', null, REQUEST_TIMEOUT_MS);
  if (status < 200 || status >= 300) {
    throw new Error(`Shopify GET ${path} failed: HTTP ${status} ${String(raw).slice(0, 300)}`);
  }
  let body;
  try { body = JSON.parse(raw); }
  catch { throw new Error(`Shopify GET ${path}: invalid JSON response`); }
  return { body, link: headers.link || null };
}

/** POST (JSON body), rejecting on non-2xx. */
async function shopifyPost(shopDomain, accessToken, path, body) {
  const { status, raw } = await shopifyRequestRaw(shopDomain, accessToken, path, 'POST', body, REQUEST_TIMEOUT_MS);
  if (status < 200 || status >= 300) {
    throw new Error(`Shopify POST ${path} failed: HTTP ${status} ${String(raw).slice(0, 300)}`);
  }
  try { return JSON.parse(raw); }
  catch { throw new Error(`Shopify POST ${path}: invalid JSON response`); }
}

async function shopifyGet(shopDomain, accessToken, path) {
  return (await shopifyGetWithLink(shopDomain, accessToken, path)).body;
}

/**
 * Cursor pagination (REST `page=` was removed by Shopify: passing it is an HTTP
 * 400). The Link header's rel="next" URL carries an opaque page_info cursor;
 * a page_info request may carry no other filters (they are baked into the
 * cursor), so only limit is re-sent.
 */
function nextPathFromLink(linkHeader) {
  if (!linkHeader) return null;
  const m = String(linkHeader).match(/<([^>]+)>\s*;\s*rel="?next"?/i);
  if (!m) return null;
  // The page_info cursor is OPAQUE: splice its key=value pair through verbatim.
  // Decoding and re-encoding it (URL/searchParams) corrupts a literal '+' to
  // %20, sending Shopify a cursor it never issued.
  const query = m[1].split('?')[1] || '';
  const pairs = query.split('&');
  const pageInfoPair = pairs.find((p) => p.startsWith('page_info='));
  if (!pageInfoPair || pageInfoPair === 'page_info=') return null;
  const limitPair = pairs.find((p) => p.startsWith('limit=')) || 'limit=250';
  return `/products.json?${limitPair}&${pageInfoPair}`;
}

// ── Product mapping ────────────────────────────────────────────────────────────
// Option NAMES decide which Shopify option is the size and which the colour, and
// categories come from type → title → tags, per store. See shopifyProductMapper.js.
const { mapShopifyProduct, assignCategories, resolveVariantKey } = require('./shopifyProductMapper');

// ── Product sync ───────────────────────────────────────────────────────────────

/**
 * Fetch all Shopify products and upsert into DapperDriver.
 * Returns { imported, skipped, errors }.
 *
 * Concurrent calls for the same integration are deduped onto one in-flight run
 * (the OAuth callback auto-fires a sync; a manual re-sync racing it would
 * double-import — the map's unique index would orphan the losers' product rows).
 */
const syncsInFlight = new Map();

function syncProducts(integrationId) {
  const inFlight = syncsInFlight.get(integrationId);
  if (inFlight) return inFlight;
  const run = _syncProducts(integrationId).finally(() => syncsInFlight.delete(integrationId));
  syncsInFlight.set(integrationId, run);
  return run;
}

async function _syncProducts(integrationId) {
  const { data: integration } = await supabaseAdmin
    .from('boutique_integrations')
    .select('boutique_id, shop_domain, access_token')
    .eq('id', integrationId)
    .single();

  if (!integration) throw new Error('Integration not found');

  const { shop_domain, boutique_id } = integration;
  const access_token = require('../utils/tokenCrypto').decrypt(integration.access_token);

  let imported = 0, skipped = 0, errors = 0;
  const tally = { soldOutNotListed: 0, colorsWithoutPhoto: 0, retired: 0, retireHeldBack: 0, deletedByAdmin: 0 };

  try {
    // Read the whole published catalog first (cursor-paginated via the Link
    // header's rel="next"; filters ride only on the first request — page_info
    // cursors carry them). Categories are assigned per STORE, so every product
    // has to be seen before any is written.
    const catalog = [];
    const readStartedAt = new Date();
    let path = '/products.json?limit=250&published_status=published';
    let pages = 0;
    while (path) {
      if (++pages > 400) throw new Error('Pagination runaway: more than 400 pages — aborting sync');
      const { body: result, link } = await shopifyGetWithLink(shop_domain, access_token, path);
      if (!result || !Array.isArray(result.products)) {
        throw new Error('Shopify returned a catalog page without a products list');
      }
      catalog.push(...result.products);
      path = result.products.length ? nextPathFromLink(link) : null;
    }

    const products = [];
    const unmappedProductIds = new Set();
    // Leftover photos of colours a listing does not sell, checked by eye.
    const hiddenPhotos = require('../utils/shopifyPhotoOverrides').hiddenPhotosForShop(shop_domain);
    for (const sp of catalog) {
      try {
        const m = mapShopifyProduct(sp, { hiddenPhotos });
        if (m.skip) {
          console.log(`[Shopify sync] Skipping product ${sp.id} (${sp.title}): ${m.skip}`);
          continue;
        }
        tally.colorsWithoutPhoto += m.excludedColors.length;
        products.push(m);
      } catch (e) {
        console.error('[Shopify sync] Mapping error:', sp && sp.id, e.message);
        if (sp && sp.id != null) unmappedProductIds.add(String(sp.id));
        errors++;
      }
    }
    const categories = assignCategories(products);

    // Every mapping this integration already has, read once.
    const existingByExternalId = new Map();
    for (let from = 0; ; from += 1000) {
      const { data: rows, error: readErr } = await supabaseAdmin
        .from('integration_product_map')
        .select('external_product_id, dapper_product_id, products(status, stock, variant_stock, source, images, price, compare_price, keep_own_photos)')
        .eq('integration_id', integrationId)
        .order('id')
        .range(from, from + 999);
      if (readErr) throw new Error(`Could not read existing mappings: ${readErr.message}`);
      if (!rows || rows.length === 0) break;
      for (const r of rows) existingByExternalId.set(r.external_product_id, r);
    }

    // DapperDriver sales the store's numbers may not include yet (queued,
    // failed or only just applied stock reductions). They are taken off what we
    // save, so a re-sync never hands back a unit an order already sold.
    const stockSync = require('./integrationStockSync');
    // If that ledger cannot be read (migration 039 not run, or a database
    // hiccup) we do not know what has been sold, so this run may only LOWER an
    // existing listing's stock, never raise it.
    let ledgerReadable = true;
    const loadUnconfirmed = async () => {
      try { return await stockSync.unconfirmedByProduct(integrationId, readStartedAt); }
      catch (e) {
        ledgerReadable = false;
        console.warn('[Shopify sync] sales ledger unreadable — stock will not be raised this run:', e.message);
        return new Map();
      }
    };
    const unconfirmed = await loadUnconfirmed();
    const listingByProductId = new Map();

    const { importSyncedProduct } = require('./integrationProducts');
    const seen = new Set();
    for (let i = 0; i < products.length; i++) {
      for (const l of products[i].listings) {
        seen.add(l.externalProductId);
        try {
          // Shopify is the source of truth for what can be bought: sizes and
          // per-size stock are rewritten on every sync, so a stale local
          // variant_stock can never outrank the store's real numbers. Synced
          // listings never use `colors` (one listing per colour).
          const existing = existingByExternalId.get(l.externalProductId);
          if (existing && !existing.dapper_product_id) {
            // The mapping outlived its product (hard-deleted in the admin
            // panel): that removal was deliberate, so leave it removed.
            tally.deletedByAdmin++;
            continue;
          }

          // What we save for an existing listing = the store's numbers minus
          // DapperDriver sales the store has not confirmed yet.
          const held = existing ? unconfirmed.get(existing.dapper_product_id) : null;
          let eff = held ? stockSync.subtractUnconfirmed(l, held) : l;
          if (existing && !ledgerReadable) {
            eff = stockSync.capToCurrent(l, existing.products);
            tally.stockNotRaised = true;
          }
          if (existing) listingByProductId.set(existing.dapper_product_id, l);
          const variantFields = {
            stock: eff.stock,
            sizes: eff.sizes,
            colors: [],
            size_inventory: eff.sizeInventory,
            variant_stock: eff.variantStock,
            updated_at: new Date().toISOString(),
          };

          if (existing) {
            // Photos follow the store for listings that CAME from the store
            // (source 'shopify'): a photo the merchant adds, removes, reorders
            // or assigns to a colour shows up here on the next sync. A manual
            // listing that was linked to the store keeps its own curated photos.
            // So does any listing marked keep_own_photos (migration 041): its
            // photos were set by hand on our side and are left alone.
            const cur = existing.products || {};
            const freshImages = (l.fields && Array.isArray(l.fields.images)) ? l.fields.images : null;
            if (cur.source === 'shopify' && cur.keep_own_photos !== true && freshImages && freshImages.length
                && JSON.stringify(freshImages) !== JSON.stringify(cur.images || [])) {
              variantFields.images = freshImages;
              tally.photosRefreshed = (tally.photosRefreshed || 0) + 1;
            }
            // Prices follow the store as well, for the same listings: a price
            // or sale price the merchant changes in Shopify is what a shopper
            // is charged here from the next sync on (orders already placed keep
            // the price they were placed at). Skipped when Shopify gave no
            // usable price, so the 0.01 placeholder can never replace a real one,
            // and when the buyable sizes are priced differently (it would flip).
            if (cur.source === 'shopify' && l.priceKnown === true && l.priceUniform !== true) {
              tally.mixedPricesLeftAlone = (tally.mixedPricesLeftAlone || 0) + 1;
            } else if (cur.source === 'shopify' && l.priceKnown === true && cur.price != null) {
              const cents = (n) => (n == null ? null : Math.round(Number(n) * 100));
              const freshPrice = l.fields.price;
              const freshCompare = l.fields.compare_price == null ? null : l.fields.compare_price;
              if (cents(freshPrice) !== cents(cur.price) || cents(freshCompare) !== cents(cur.compare_price)) {
                variantFields.price = freshPrice;
                variantFields.compare_price = freshCompare;
                tally.pricesRefreshed = (tally.pricesRefreshed || 0) + 1;
              }
            }
            // Only ever move a listing between active and out_of_stock; one
            // the owner removed ('inactive') or drafted stays as they left it.
            const { error: updErr } = await supabaseAdmin
              .from('products').update(variantFields).eq('id', existing.dapper_product_id);
            if (updErr) throw new Error(updErr.message);
            const status = existing.products && existing.products.status;
            const wanted = eff.stock > 0 ? 'active' : 'out_of_stock';
            if ((status === 'active' || status === 'out_of_stock') && status !== wanted) {
              // Filtered on the row's CURRENT status, so a listing the owner
              // removed while this sync was running is left alone.
              const { error: statusErr } = await supabaseAdmin
                .from('products').update({ status: wanted })
                .eq('id', existing.dapper_product_id)
                .in('status', ['active', 'out_of_stock']);
              if (statusErr) throw new Error(statusErr.message);
            }
            const { error: mapErr } = await supabaseAdmin
              .from('integration_product_map')
              .update({
                variant_map: l.variantMap,
                external_variant_id: l.externalVariantId || null,
                last_stock_sync: new Date().toISOString(),
              })
              .eq('integration_id', integrationId)
              .eq('external_product_id', l.externalProductId);
            if (mapErr) throw new Error(mapErr.message);
            skipped++;
            continue;
          }

          // Not listed yet. A colour (or product) with nothing to sell is not
          // worth a listing; it is imported by a later sync once it has stock.
          if (l.stock <= 0) { tally.soldOutNotListed++; continue; }
          // No usable price in the store (missing or 0): `fields.price` is only
          // the 0.01 placeholder, and a NEW listing must never go on sale at one
          // cent. Left out; a later sync imports it once the store has a price.
          if (l.priceKnown !== true) { tally.noPriceNotListed = (tally.noPriceNotListed || 0) + 1; continue; }

          // Adopt a matching manual product if one exists (by SKU/name), else
          // insert. Prevents duplicate listings.
          const { productId, adopted } = await importSyncedProduct({
            boutiqueId: boutique_id,
            integrationId,
            source: 'shopify',
            externalProductId: l.externalProductId,
            externalVariantId: l.externalVariantId,
            variantMap: l.variantMap,
            sku: l.sku,
            stock: l.stock,
            fields: {
              ...l.fields,
              category: categories[i],
              sizes: l.sizes,
              colors: [],
              size_inventory: l.sizeInventory,
              variant_stock: l.variantStock,
            },
          });
          if (adopted) {
            // An adopted manual listing keeps its curated name, price and
            // photos, but from here on its stock comes from Shopify — so its
            // sizes and per-size stock must follow Shopify's variants too.
            const { error: adoptErr } = await supabaseAdmin
              .from('products').update(variantFields).eq('id', productId);
            if (adoptErr) throw new Error(adoptErr.message);
            skipped++;
          } else {
            imported++;
          }
        } catch (e) {
          console.error('[Shopify sync] Listing error:', l.externalProductId, e.message);
          errors++;
        }
      }
    }

    // Second look: an order placed while the loop above was writing would have
    // had its stock reduction overwritten by this run's (older) numbers. Re-read
    // the unconfirmed changes and re-save just the listings whose total moved.
    try {
      const latest = ledgerReadable ? await loadUnconfirmed() : new Map();
      const units = (m) => { let n = 0; if (m) for (const q of m.values()) n += q; return n; };
      for (const [productId, held] of latest) {
        if (units(held) === units(unconfirmed.get(productId))) continue;
        const l = listingByProductId.get(productId);
        if (!l) continue;
        const eff = stockSync.subtractUnconfirmed(l, held);
        const { error: lateErr } = await supabaseAdmin.from('products').update({
          stock: eff.stock, sizes: eff.sizes, size_inventory: eff.sizeInventory,
          variant_stock: eff.variantStock, updated_at: new Date().toISOString(),
        }).eq('id', productId);
        if (lateErr) { console.error('[Shopify sync] late stock correction failed:', productId, lateErr.message); continue; }
        await supabaseAdmin.from('products').update({ status: eff.stock > 0 ? 'active' : 'out_of_stock' })
          .eq('id', productId).in('status', ['active', 'out_of_stock']);
      }
    } catch (e) {
      console.warn('[Shopify sync] late stock correction skipped:', e.message);
    }

    // Retire listings this run did not produce: the product was unpublished or
    // deleted in Shopify, a colour was removed, or its photo was unassigned.
    // They are marked sold out (hidden from browsing, not orderable) rather
    // than deleted, and come back on a later sync if Shopify lists them again.
    // Only after a complete catalog read that found something — a failed or
    // empty read must never blank a store.
    if (catalog.length > 0) {
      const toRetire = [];
      let liveMapped = 0;
      for (const [externalId, row] of existingByExternalId) {
        if (!row.dapper_product_id) continue;
        const status = row.products && row.products.status;
        const stock = row.products ? Number(row.products.stock) || 0 : 0;
        if (status === 'active') liveMapped++;
        if (seen.has(externalId)) continue;
        if (unmappedProductIds.has(String(externalId).split('::')[0])) continue; // mapping failed, not gone
        if (status !== 'active' && status !== 'out_of_stock') continue;
        if (status === 'out_of_stock' && stock === 0) continue; // already retired
        toRetire.push({ externalId, id: row.dapper_product_id, live: status === 'active' });
      }
      // A store does not lose a third of its live listings between two syncs.
      // If this run says it did, something is wrong with the read or the
      // mapping: leave every listing as it is and say so on the row.
      const liveToRetire = toRetire.filter((r) => r.live).length;
      if (liveToRetire > 5 && liveToRetire > liveMapped * 0.3) {
        tally.retireHeldBack = toRetire.length;
        console.error(`[Shopify sync] ${shop_domain}: ${liveToRetire} of ${liveMapped} live listings were not in this catalog read — NOT retiring them`);
      } else {
        for (const r of toRetire) {
          const { error: retireErr } = await supabaseAdmin
            .from('products')
            .update({
              stock: 0, sizes: [], size_inventory: null, variant_stock: null,
              status: 'out_of_stock', updated_at: new Date().toISOString(),
            })
            .eq('id', r.id)
            .in('status', ['active', 'out_of_stock']);
          if (retireErr) { console.error('[Shopify sync] Retire error:', r.externalId, retireErr.message); errors++; }
          else tally.retired++;
        }
      }
    }
    console.log(`[Shopify sync] ${shop_domain}: ${imported} listed, ${skipped} updated, ${errors} errors; `
      + `${tally.soldOutNotListed} sold out (not listed), ${tally.colorsWithoutPhoto} colours without a photo (not listed), `
      + `${tally.retired} retired, ${tally.deletedByAdmin} previously deleted by an admin, `
      + `${tally.photosRefreshed || 0} photo sets refreshed, ${tally.pricesRefreshed || 0} prices refreshed`
      + (tally.mixedPricesLeftAlone ? `, ${tally.mixedPricesLeftAlone} with differently-priced sizes (price left alone)` : '')
      + (tally.noPriceNotListed ? `, ${tally.noPriceNotListed} with no price in the store (not listed)` : ''));
  } catch (e) {
    // A failed fetch must be LOUD: record it on the row (admin-visible, with
    // partial tallies so a half-populated catalog is explained) and rethrow —
    // it must never read as "synced, zero products". The recording write gets
    // its own guard so it can never mask the original error.
    try {
      const { error: recordError } = await supabaseAdmin
        .from('boutique_integrations')
        .update({
          status: 'error',
          sync_error: `Sync failed after ${imported} imported / ${skipped} updated: ${e.message}`.slice(0, 500),
        })
        .eq('id', integrationId);
      if (recordError) console.error('[Shopify sync] Could not record sync_error:', recordError.message);
    } catch (e2) {
      console.error('[Shopify sync] Could not record sync_error:', e2.message);
    }
    throw e;
  }

  // Update integration record
  await supabaseAdmin
    .from('boutique_integrations')
    .update({
      last_synced_at: new Date().toISOString(),
      product_count: imported + skipped,
      sync_error: [
        errors > 0 ? `${errors} products failed to sync` : null,
        tally.retireHeldBack > 0
          ? `${tally.retireHeldBack} listings were missing from Shopify's catalog and were left unchanged — check the store`
          : null,
        tally.stockNotRaised
          ? 'the sales ledger could not be read, so stock increases were not applied this run'
          : null,
      ].filter(Boolean).join('; ') || null,
      status: 'connected',
    })
    .eq('id', integrationId);

  return { imported, skipped, errors, ...tally };
}

/**
 * Get live stock for a specific DapperDriver product from Shopify.
 * Called when a shopper views or adds to cart.
 */
async function getLiveStock(dapperProductId) {
  const { data: mapping } = await supabaseAdmin
    .from('integration_product_map')
    .select('external_product_id, integration_id, boutique_integrations(shop_domain, access_token)')
    .eq('dapper_product_id', dapperProductId)
    .single();

  if (!mapping) return null;

  const { shop_domain } = mapping.boutique_integrations;
  const access_token = require('../utils/tokenCrypto').decrypt(mapping.boutique_integrations.access_token);
  const result = await shopifyGet(shop_domain, access_token,
    `/products/${String(mapping.external_product_id).split('::')[0]}.json?fields=id,variants`);

  const totalStock = (result.product?.variants || [])
    .reduce((s, v) => s + (parseInt(v.inventory_quantity || 0)), 0);

  // Update local stock
  await supabaseAdmin
    .from('products')
    .update({ stock: totalStock })
    .eq('id', dapperProductId);

  return totalStock;
}

/**
 * Change a product's stock in Shopify by `delta` units (negative = sold,
 * positive = given back) for the ordered size/colour.
 *
 * Returns { applied: true, ref } on success, where `ref` records the exact
 * place the change landed (location + inventory item) so a later restore can
 * go back to the same place via `opts.ref`. Returns { applied: false, reason }
 * when Shopify has nothing to adjust (unmapped product, untracked inventory).
 *
 * Shopify's adjust call is not repeat-safe. If it gets no answer (timeout or
 * dropped connection) we re-read the level and compare it with what we read
 * just before: moved by exactly `delta` → it did land; unchanged → it did not
 * (thrown as retryable); anything else → thrown with `ambiguous: true`, and
 * the caller must NOT retry blindly.
 */
async function adjustStock(dapperProductId, delta, size = null, color = null, opts = {}) {
  const amount = Math.trunc(Number(delta));
  if (!amount) return { applied: false, reason: 'zero adjustment' };
  const retryable = (msg, extra = {}) => Object.assign(new Error(msg), { retryable: true, ...extra });

  const { data: mapping, error: mapErr } = await supabaseAdmin
    .from('integration_product_map')
    .select('external_variant_id, variant_map, integration_id, boutique_integrations(shop_domain, access_token)')
    .eq('dapper_product_id', dapperProductId)
    .maybeSingle();
  // A failed read is NOT "this product has no store": retry, never drop the change.
  if (mapErr) throw retryable(`could not read the store link for product ${dapperProductId}: ${mapErr.message}`);
  if (!mapping || !mapping.boutique_integrations) return { applied: false, reason: 'product is not linked to a Shopify store' };

  const { shop_domain } = mapping.boutique_integrations;
  const access_token = require('../utils/tokenCrypto').decrypt(mapping.boutique_integrations.access_token);
  const TIMEOUT = 15000;
  const get = async (path) => {
    let res;
    try { res = await shopifyRequestRaw(shop_domain, access_token, path, 'GET', null, TIMEOUT); }
    catch (e) { throw retryable(`Shopify GET ${path} got no answer: ${e.message}`); }
    if (res.status < 200 || res.status >= 300) throw retryable(`Shopify GET ${path} failed: HTTP ${res.status} ${String(res.raw).slice(0, 300)}`);
    try { return JSON.parse(res.raw); } catch { throw retryable(`Shopify GET ${path}: invalid JSON response`); }
  };

  let inventoryItemId = (opts.ref && opts.ref.inventory_item_id) || (opts.verify && opts.verify.inventory_item_id);
  let locationId = (opts.ref && opts.ref.location_id) || (opts.verify && opts.verify.location_id);
  let variantId = opts.ref && opts.ref.variant_id;

  if (!inventoryItemId) {
    // Target the exact variant for the ordered size + colour (variant_map uses
    // the same "<size> / <colour>" keys as variant_stock). The stored first
    // variant is used ONLY when there is no size to match — never as a stand-in
    // for a size that is no longer in the map (that would change the wrong size).
    const map = mapping.variant_map && typeof mapping.variant_map === 'object' ? mapping.variant_map : null;
    const hasMap = !!map && Object.keys(map).length > 0;
    const key = resolveVariantKey(map, size, color);
    if (key && map[key]) variantId = map[key];
    else if (size && hasMap) return { applied: false, reason: `size "${size}" is no longer in the store's variants` };
    else variantId = mapping.external_variant_id;
    if (!variantId) return { applied: false, reason: 'no Shopify variant for this item' };
    const variant = (await get(`/variants/${variantId}.json?fields=id,inventory_item_id,inventory_management`)).variant;
    if (!variant) return { applied: false, reason: 'Shopify variant not found' };
    if (!variant.inventory_management) return { applied: false, reason: 'inventory is not tracked in Shopify for this item' };
    inventoryItemId = variant.inventory_item_id;
  }

  // Levels via inventory_levels (read_inventory scope; /locations.json would
  // need read_locations, which our apps don't request).
  const readLevels = async () => (await get(`/inventory_levels.json?inventory_item_ids=${inventoryItemId}`)).inventory_levels || [];
  const levels = await readLevels();
  let level = locationId ? levels.find((l) => String(l.location_id) === String(locationId)) : null;
  // Selling: take from a location that has stock. Giving back with no recorded
  // place: the first location.
  if (!level) level = (amount < 0 ? levels.find((l) => (l.available || 0) > 0) : null) || levels[0];
  if (!level) return { applied: false, reason: 'Shopify holds no stock level for this item' };
  locationId = level.location_id;
  const before = Number(level.available || 0);
  const makeRef = (b) => ({ variant_id: variantId ? String(variantId) : null, inventory_item_id: String(inventoryItemId), location_id: String(locationId), before: b, after: b + amount });

  // An earlier try got no clear answer and noted the level it saw. If the level
  // has since moved by exactly our amount, that try landed late: done, do not
  // send it again. If it moved by anything else we cannot tell — stop.
  if (opts.verify && String(opts.verify.location_id) === String(locationId)) {
    const seen = Number(opts.verify.before);
    if (before === seen + amount) {
      console.log(`[Shopify] earlier adjust landed late (${seen} → ${before}); not sending again`);
      return { applied: true, ref: makeRef(seen) };
    }
    if (before !== seen) {
      throw Object.assign(new Error(`Shopify level changed from ${seen} to ${before} after an unanswered adjust of ${amount}; cannot tell whether it landed`), { ambiguous: true });
    }
  }

  const ref = makeRef(before);
  const check = { inventory_item_id: String(inventoryItemId), location_id: String(locationId), before };
  // "Did it land?" — used when Shopify gave no answer or a server error, since
  // either can happen AFTER the change was made. Waits first: an immediate
  // re-read can miss a change that is still being applied.
  const settle = async (why) => {
    await new Promise((r) => setTimeout(r, 5000));
    let now = null;
    try {
      const after = (await readLevels()).find((l) => String(l.location_id) === String(locationId));
      now = after ? Number(after.available || 0) : null;
    } catch (_) { /* still unreachable */ }
    if (now === before + amount) {
      console.log(`[Shopify] adjust had no clear answer but the level moved ${before} → ${now}: treating as applied`);
      return { applied: true, ref };
    }
    // Unchanged (or unreadable): retry later, carrying what we saw so the next
    // try can spot a late landing instead of sending it twice.
    if (now === before || now === null) throw retryable(`Shopify adjust not confirmed (${why})`, { check });
    throw Object.assign(new Error(`Shopify adjust outcome unknown (${why}); level was ${before}, now ${now}`), { ambiguous: true });
  };

  let res;
  try {
    res = await shopifyRequestRaw(shop_domain, access_token, '/inventory_levels/adjust.json', 'POST', {
      location_id: locationId,
      inventory_item_id: inventoryItemId,
      available_adjustment: amount,
    }, TIMEOUT);
  } catch (e) {
    return settle(e.message);
  }
  if (res.status >= 500) return settle(`HTTP ${res.status}`);
  if (res.status < 200 || res.status >= 300) {
    // A 4xx is a refusal: nothing was changed.
    throw retryable(`Shopify adjust refused: HTTP ${res.status} ${String(res.raw).slice(0, 300)}`, { httpStatus: res.status });
  }
  console.log(`[Shopify] Adjusted ${amount > 0 ? '+' : ''}${amount} on inventory item ${inventoryItemId}${size ? ` (size ${size})` : ''}`);
  return { applied: true, ref };
}

/**
 * Decrement stock in Shopify (kept for the try-on / holds path).
 */
async function decrementStock(dapperProductId, quantity = 1, size = null, color = null) {
  const out = await adjustStock(dapperProductId, -Math.abs(quantity), size, color);
  if (!out.applied) console.log(`[Shopify] decrement skipped for ${dapperProductId}: ${out.reason}`);
}

module.exports = {
  buildInstallUrl, exchangeToken, syncProducts, getLiveStock, decrementStock, adjustStock,
  // internals exported for tests
  _internals: { shopifyGetWithLink, nextPathFromLink },
};
