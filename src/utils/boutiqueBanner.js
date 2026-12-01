/**
 * Shopper-facing banner for a boutique card.
 *
 * `boutiques.logo_bg` is the boutique's card banner, and the app loads whatever
 * is in it as an IMAGE. Rows that never uploaded a banner still hold legacy CSS
 * text ("linear-gradient(135deg,#1E66CA,#0A3A8A)"), which is not an image: app
 * builds up to 1.0.0 (117) fail to load it and fall back to a bundled stock
 * photo that has nothing to do with the boutique.
 *
 * For shopper-facing lists we therefore only ever send a real image address:
 *   - the boutique's own banner when it is a web address;
 *   - otherwise nothing, if it has a logo (the app prefers the logo then);
 *   - otherwise the neutral DapperDriver brand banner.
 *
 * Owner-facing routes (/boutiques/me) are NOT passed through this — the owner
 * must keep seeing their real stored value.
 */
const DEFAULT_BANNER_PATH = '/storage/v1/object/public/boutique-assets/defaults/banner-default-v1.jpg';

const isWebAddress = (v) => typeof v === 'string' && /^https?:\/\/\S+$/i.test(v.trim());

function defaultBannerUrl() {
  if (process.env.DEFAULT_BOUTIQUE_BANNER_URL) return process.env.DEFAULT_BOUTIQUE_BANNER_URL;
  const base = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}${DEFAULT_BANNER_PATH}` : null;
}

function publicBanner(logoBg, logoUrl) {
  if (isWebAddress(logoBg)) return logoBg.trim();
  if (isWebAddress(logoUrl)) return null;
  return defaultBannerUrl();
}

/** Copy of a boutique row with `logo_bg` safe for the app to load as an image. */
function withPublicBanner(boutique) {
  if (!boutique || typeof boutique !== 'object' || !('logo_bg' in boutique)) return boutique;
  return { ...boutique, logo_bg: publicBanner(boutique.logo_bg, boutique.logo_url) };
}

module.exports = { publicBanner, withPublicBanner, defaultBannerUrl, DEFAULT_BANNER_PATH };
