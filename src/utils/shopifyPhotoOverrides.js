/**
 * Photos that Shopify sends for a listing but that show a colour the listing
 * does not sell.
 *
 * A Shopify product keeps ONE photo gallery for all its colours. The merchant
 * can assign one photo to each colour, and the import leads with that. Every
 * other photo is unassigned, so nothing in Shopify's data says which colour it
 * shows: the "Zoe Heel" was sold in Gold only yet still carried the photos of
 * its cream and black versions, and they appeared on the Gold listing.
 *
 * `src/data/shopifyPhotoOverrides.json` lists such photos per store and per
 * listing. Each entry was checked by eye against the listing's assigned photo;
 * only clear colour mismatches are listed (same colour from another angle,
 * group shots and close calls are left in). It is applied by the product sync.
 *
 * The lasting fix is in the store itself: delete a discontinued colour's photos
 * from the product, or put each colour's extra shots right after its assigned
 * photo. Photos the merchant adds later are shown until someone lists them here.
 */
let cache;

function load() {
  if (cache !== undefined) return cache;
  try {
    // eslint-disable-next-line global-require
    const data = require('../data/shopifyPhotoOverrides.json');
    cache = data && typeof data === 'object' && data.shops && typeof data.shops === 'object' ? data.shops : {};
  } catch (e) {
    console.warn('[Shopify photos] overrides file unreadable — no photo is hidden:', e.message);
    cache = {};
  }
  return cache;
}

/** { [listing external id]: [image id, ...] } for a store, or null. */
function hiddenPhotosForShop(shopDomain) {
  const shop = load()[String(shopDomain || '').toLowerCase()];
  return shop && shop.hide && typeof shop.hide === 'object' ? shop.hide : null;
}

module.exports = { hiddenPhotosForShop };
