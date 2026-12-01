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
    u.searchParams.set('width', String(width));
    return u.toString();
  } catch {
    return src;
  }
}

/** Copy of a product row with page-sized photos. */
function withDetailImages(product) {
  if (!product || !Array.isArray(product.images)) return product;
  return { ...product, images: product.images.map((u) => withShopifyWidth(u, DETAIL_IMAGE_WIDTH)) };
}

module.exports = { withShopifyWidth, withDetailImages, DETAIL_IMAGE_WIDTH };
