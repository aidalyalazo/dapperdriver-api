/**
 * Jewellery listings are filed as Rings / Earrings / Necklaces so a boutique's
 * page offers those as filter chips (the app builds its chips from the
 * categories a boutique's listings carry). Shoppers must still find those
 * listings — and the boutique that sells them — under "Accessories".
 *
 * Constants only: nothing here is built from request input.
 */
const ACCESSORY_SUBCATEGORIES = ['Rings', 'Earrings', 'Necklaces'];
const ACCESSORIES = 'Accessories';

/** True when a searched/filtered word means the Accessories category as a whole. */
const isAccessoriesTerm = (term) => /^accessor(y|ies)$/i.test(String(term || '').trim());

/** True when a product's category is one of the Accessories sub-categories. */
const isAccessorySubcategory = (category) =>
  typeof category === 'string' &&
  ACCESSORY_SUBCATEGORIES.some((c) => c.toLowerCase() === category.trim().toLowerCase());

/** PostgREST `in` clause for the sub-categories, e.g. category.in.(Rings,Earrings,Necklaces) */
const ACCESSORY_SUBCATEGORY_IN = `category.in.(${ACCESSORY_SUBCATEGORIES.join(',')})`;

module.exports = { ACCESSORY_SUBCATEGORIES, ACCESSORIES, isAccessoriesTerm, isAccessorySubcategory, ACCESSORY_SUBCATEGORY_IN };
