/**
 * Photo sizes for products whose photos live on Shopify's CDN.
 *
 * The import stores each photo address with `width=1000` — right for product
 * cards and lists. The product page shows the photo across the whole screen:
 * an iPhone Pro is 1206 pixels wide and a Pro Max 1320, so a 1000-pixel copy is
 * stretched and looks soft next to the boutique's own website (seen Dec 1 2026
 * on Shoes2You, whose originals are ~4000 px wide). The single-product endpoint
 * therefore asks the CDN for a wider copy.
 *
 * Shopify never enlarges past the original, so a small original stays as it is.
 * Addresses that are not on Shopify's CDN are returned untouched.
 */
const DETAIL_IMAGE_WIDTH = 1400;

function withShopifyWidth(src, width) {
  if (typeof src !== 'string' || !src) return src;
  try {
    const u = new URL(src);
    const shopifyCdn = u.hostname === 'cdn.shopify.com' || u.pathname.includes('/cdn/shop/');
    if (!shopifyCdn || !u.searchParams.has('width')) return src;
    // A photo stored on a whole-photo canvas (`height` + `pad_color`, see
    // shopifyProductMapper.resizedImage) keeps its shape at the new size.
    const oldWidth = Number(u.searchParams.get('width'));
    const oldHeight = Number(u.searchParams.get('height'));
    u.searchParams.set('width', String(width));
    if (oldWidth > 0 && oldHeight > 0) {
      u.searchParams.set('height', String(Math.round(oldHeight * width / oldWidth)));
    }
    return u.toString();
  } catch {
    return src;
  }
}

/**
 * The Saved screen's photo box is nearly square (0.967 wide per 1 tall) and
 * top-aligned. The stored 3:4 whole-photo canvas is taller than that box, so
 * the box would show a white band on top and cut the bottom of the photo. For
 * that screen the same photo is asked for on a canvas of the box's own shape.
 * Only addresses that already carry a canvas are changed.
 */
const SAVED_BOX_RATIO = 0.967;

function withCanvasRatio(src, ratio) {
  if (typeof src !== 'string' || !src || !(ratio > 0)) return src;
  try {
    const u = new URL(src);
    const shopifyCdn = u.hostname === 'cdn.shopify.com' || u.pathname.includes('/cdn/shop/');
    const width = Number(u.searchParams.get('width'));
    if (!shopifyCdn || !(width > 0) || !u.searchParams.has('height') || !u.searchParams.has('pad_color')) return src;
    u.searchParams.set('height', String(Math.round(width / ratio)));
    return u.toString();
  } catch {
    return src;
  }
}

/** Copy of a saved-items row list with photos shaped for the Saved screen. */
function withSavedScreenImages(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    const p = row && row.products;
    if (!p || !Array.isArray(p.images)) return row;
    return { ...row, products: { ...p, images: p.images.map((u) => withCanvasRatio(u, SAVED_BOX_RATIO)) } };
  });
}

/** Copy of a product row with page-sized photos. */
function withDetailImages(product) {
  if (!product || !Array.isArray(product.images)) return product;
  return { ...product, images: product.images.map((u) => withShopifyWidth(u, DETAIL_IMAGE_WIDTH)) };
}

module.exports = {
  withShopifyWidth, withDetailImages, DETAIL_IMAGE_WIDTH,
  withCanvasRatio, withSavedScreenImages, SAVED_BOX_RATIO,
};
