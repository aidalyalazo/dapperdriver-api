const router = require('express').Router();
const { authenticate, optionalAuth, requireRole } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const { supabaseAdmin } = require('../config/supabase');
// Required here, not inside the handler: a missing file must stop the server
// from starting, not turn every product list into a 500.
const { sizeLabelsFor } = require('../utils/sizeFilter');
const { isAccessoriesTerm, ACCESSORY_SUBCATEGORY_IN } = require('../utils/categoryFamilies');

/**
 * GET /api/v1/products
 * Public product listing with filters.
 * Filters: boutique_id, category, city_id, search, in_stock, source, page, limit,
 *          on_sale (true → fetch catalog and return only items with
 *          compare_price > price; note: bounded to the first 1000 rows).
 */
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const {
      boutique_id,
      category,
      city_id,
      search,
      in_stock,
      source,
      on_sale,
    } = req.query;

    // The shipped boutique storefront asks for one boutique's products with no
    // page or limit and never pages, so the default of 40 hid everything past a
    // boutique's 40 newest items. A request scoped to ONE boutique with no
    // explicit limit gets that boutique's whole catalog (bounded); everything
    // else keeps the page size it asked for.
    const BOUTIQUE_CATALOG_LIMIT = 1000;
    const MAX_LIMIT = 1000;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const requestedLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MAX_LIMIT)
      : (boutique_id ? BOUTIQUE_CATALOG_LIMIT : 40);

    // "Sale" is a computed condition (compare_price > price), not a real category.
    // PostgREST can't compare two columns in a filter, so when on_sale is requested we
    // skip server-side pagination and post-filter in JS (catalog is small).
    // Also treat an exact "sale" text search as the on-sale filter, so already-shipped
    // app builds (which send search=Sale for the Sale chip) work without a rebuild.
    const searchIsSale = typeof search === 'string' && search.trim().toLowerCase() === 'sale';
    const wantOnSale = on_sale === 'true' || on_sale === '1' || on_sale === true || searchIsSale;

    let query = supabaseAdmin
      .from('products')
      .select(
        `id, name, price, compare_price, images, category, colors, sizes, stock, size_inventory, status, source, boutique_id, description, tags, total_sold, material_composition, created_at,
         boutiques${boutique_id ? '' : '!inner'}(id, name, logo_url, logo_initials, city_id, style_tags)`,
        { count: 'exact' }
      )
      .eq('status', 'active')
      .order('created_at', { ascending: false });

    // Shopper feeds (Home, Search, For You — any list NOT scoped to one
    // boutique) show only boutiques that are live. A boutique still waiting for
    // approval (or suspended) can already add listings; they were shown to
    // shoppers here although an order from that boutique is refused. A list
    // scoped to ONE boutique is left as it was: the boutique's own lookbook
    // tagging screen loads its listings through this route.
    if (!boutique_id) query = query.eq('boutiques.status', 'active');

    if (wantOnSale) {
      query = query.range(0, 999); // fetch the full catalog, then JS-filter to on-sale
    } else {
      query = query.range((page - 1) * limit, page * limit - 1);
    }

    if (boutique_id) query = query.eq('boutique_id', boutique_id);
    // Rings / Earrings / Necklaces are filed under their own names but still
    // belong to Accessories (see utils/categoryFamilies).
    if (category) {
      query = isAccessoriesTerm(category)
        ? query.or(`category.ilike.%accessories%,${ACCESSORY_SUBCATEGORY_IN}`)
        : query.ilike('category', `%${category}%`);
    }
    if (search && !searchIsSale) {
      // Strip PostgREST metacharacters to prevent .or() filter injection.
      const safe = String(search).replace(/[^a-zA-Z0-9 &'\-]/g, '').trim();
      if (safe) {
        query = query.or(
          `name.ilike.%${safe}%,category.ilike.%${safe}%,description.ilike.%${safe}%` +
          (isAccessoriesTerm(safe) ? `,${ACCESSORY_SUBCATEGORY_IN}` : '')
        );
      }
    }
    if (source) query = query.eq('source', source);
    // Size filter (app 1.0.2+): listings with at least one of the sizes in
    // stock. Applied in the database, so it narrows the list before the page
    // cut-off (the city filter below still runs after it).
    const sizeLabels = sizeLabelsFor(req.query.size);
    if (sizeLabels.length) query = query.overlaps('sizes', sizeLabels);

    // Filter by city if provided (via boutique relationship)
    if (city_id) {
      // Since we can't filter on related table directly, we'll post-filter
      // For scalability, you might want to denormalize city_id to products table
    }

    const { data, error, count } = await query;

    if (error) throw new Error(error.message);

    // The on_sale path fetches range(0,999) then JS-filters; if we ever hit that
    // cap, on-sale items past row 1000 are silently dropped. Fine at current
    // catalog size — log it so the truncation is visible before it bites.
    if (wantOnSale && Array.isArray(data) && data.length >= 1000) {
      console.warn('[PRODUCTS] on_sale hit the 1000-row fetch cap — some sale items may be hidden; denormalize is_on_sale + paginate before the catalog grows.');
    }

    // Post-filter by city if needed
    let filtered = data;
    if (city_id) {
      filtered = filtered.filter((p) => p.boutiques?.city_id === city_id);
    }

    // Post-filter to on-sale items (compare_price strictly greater than price)
    if (wantOnSale) {
      filtered = filtered.filter(
        (p) => p.compare_price != null && Number(p.compare_price) > Number(p.price)
      );
    }

    // Demand-signal logging (fire-and-forget): the app searches via this endpoint,
    // so log real text searches here (the standalone /search route is unused by the
    // app). Zero-result queries are literal demand gaps for the admin Search board.
    // Skip the 'sale' shortcut and blank/category-chip traffic.
    // A size-narrowed search is not logged: "dress" in 3X finding nothing is
    // not a missing-dress signal, and each change of size would log the same
    // words again.
    if (search && !searchIsSale && String(search).trim() && !sizeLabels.length) {
      supabaseAdmin
        .from('search_logs')
        .insert({
          query: String(search).slice(0, 200),
          // Use the post-filtered length whenever a post-filter ran (city and/or
          // on-sale); `count` is the pre-filter all-cities total and would
          // overstate per-city demand for a city-scoped search.
          result_count: (city_id || wantOnSale) ? filtered.length : (count || 0),
          city_id: city_id || null,
          // optionalAuth: attributed when the app's Bearer token is present.
          shopper_id: req.userId ?? null,
        })
        .then(() => {}, () => {});
    }

    res.json({
      data: filtered,
      total: wantOnSale ? filtered.length : count,
      page: parseInt(page),
      limit: parseInt(limit),
    });
  })
);

/**
 * GET /api/v1/products/:id
 * Get a single product by ID.
 */
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { data, error } = await supabaseAdmin
      .from('products')
      // L9: explicit columns on this PUBLIC endpoint — excludes confidential wholesale `cost`.
      .select(
        `id, boutique_id, name, description, category, price, compare_price, stock, low_stock_threshold, sku, images, colors, sizes, tags, status, total_sold, created_at, updated_at, source, rating, review_count, available_sizes, style_tags, color_tags, is_on_sale, sale_price, size_inventory, material_composition, variant_stock, boutiques(id, name, logo_url, logo_initials, city_id, style_tags)`
      )
      .eq('id', req.params.id)
      .single();

    if (error) throw Object.assign(new Error('Product not found'), { status: 404 });
    // The product page shows photos full-screen: send page-sized copies (lists keep the lighter ones).
    res.json(require('../utils/productImages').withDetailImages(data));
  })
);

/**
 * POST /api/v1/products/:id/save
 * Shopper: save product to saved items
 */
router.post(
  '/:id/save',
  authenticate,
  requireRole('shopper'),
  asyncHandler(async (req, res) => {
    const { id: productId } = req.params;
    const shopperId = req.userId;

    const { error } = await supabaseAdmin.from('saved_items').insert({
      shopper_id: shopperId,
      product_id: productId,
    });

    if (error) {
      if (error.code === '23505') {
        // Unique constraint violation — already saved
        return res.json({ message: 'Already saved.' });
      }
      throw new Error(error.message);
    }

    res.status(201).json({ message: 'Product saved.' });
  })
);

/**
 * DELETE /api/v1/products/:id/save
 * Shopper: remove product from saved items
 */
router.delete(
  '/:id/save',
  authenticate,
  requireRole('shopper'),
  asyncHandler(async (req, res) => {
    const { id: productId } = req.params;
    const shopperId = req.userId;

    await supabaseAdmin
      .from('saved_items')
      .delete()
      .eq('shopper_id', shopperId)
      .eq('product_id', productId);

    res.json({ message: 'Product removed from saved items.' });
  })
);

module.exports = router;
