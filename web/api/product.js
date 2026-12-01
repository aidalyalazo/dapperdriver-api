// dapperdriver.com/product/<id> — the page a shared product link lands on.
//
// The app's Share button sends https://dapperdriver.com/product/<product id>.
// This renders that product (photo, name, price, boutique) with:
//   - "Open in the app"  → dapperdriver:///product/<id>  (opens the product in the app)
//   - "Get the app"      → /app                           (App Store once released)
// and Open Graph tags so the link previews with the product photo in Messages,
// WhatsApp, etc. A product that does not exist or is not on sale sends the
// visitor to /app instead of a dead page.
//
// Runs as a Vercel function; vercel.json rewrites /product/:id to it.

const API = process.env.DAPPER_API_BASE || 'https://dapperdriver-api-production.up.railway.app';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const money = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  return '$' + (Number.isInteger(v) ? String(v) : v.toFixed(2));
};

const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : null);

function toApp(res) {
  res.statusCode = 302;
  res.setHeader('Location', '/app');
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

module.exports = async (req, res) => {
  const id = String((req.query && req.query.id) || '').trim();
  if (!UUID.test(id)) return toApp(res);

  let p = null;
  try {
    const r = await fetch(`${API}/api/v1/products/${id}`, { headers: { Accept: 'application/json' } });
    if (r.status === 404) return toApp(res);
    if (!r.ok) throw new Error(`API ${r.status}`);
    const j = await r.json();
    p = j && j.data ? j.data : j;
  } catch (e) {
    // The API is briefly unreachable: don't cache, don't show a broken page.
    return toApp(res);
  }
  if (!p || !p.name || (p.status && p.status !== 'active' && p.status !== 'out_of_stock')) return toApp(res);

  const name = String(p.name).trim();
  const boutique = p.boutiques && p.boutiques.name ? String(p.boutiques.name).trim() : '';
  const onSale = p.is_on_sale && Number(p.sale_price) > 0;
  const price = money(onSale ? p.sale_price : p.price);
  const was = onSale ? money(p.price) : (Number(p.compare_price) > Number(p.price) ? money(p.compare_price) : '');
  const image = httpsUrl(Array.isArray(p.images) ? p.images[0] : null);
  const soldOut = p.status === 'out_of_stock' || Number(p.stock) <= 0;
  const pageUrl = `https://dapperdriver.com/product/${id}`;
  const appUrl = `dapperdriver:///product/${id}`;
  const title = `${name}${price ? ' — ' + price : ''}`;
  const desc = boutique
    ? `${name} from ${boutique}. Boutique fashion, delivered the same day with DapperDriver.`
    : `${name}. Boutique fashion, delivered the same day with DapperDriver.`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)} · DapperDriver</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(pageUrl)}">
<meta property="og:type" content="product">
<meta property="og:site_name" content="DapperDriver">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(pageUrl)}">
${image ? `<meta property="og:image" content="${esc(image)}">\n<meta name="twitter:image" content="${esc(image)}">` : ''}
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="robots" content="noindex">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,300;0,400;1,400&family=Jost:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
  :root{--night:#0E0D0B;--ivory:#EDE7DB;--ivory-soft:#B7B0A2;--ivory-faint:#8B877C;--blue:#5E8FDC;--hair:rgba(237,231,219,.16);
    --serif:'Cormorant Garamond',Georgia,serif;--sans:'Jost',-apple-system,sans-serif}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--night);color:var(--ivory);font-family:var(--sans);font-weight:300;min-height:100svh;
    display:flex;flex-direction:column;align-items:center;padding:28px 20px 40px}
  .wordmark{font-family:var(--serif);font-size:14px;letter-spacing:.42em;text-transform:uppercase;color:var(--ivory-soft);
    text-decoration:none;margin-bottom:1.6rem}
  .wordmark span{color:var(--blue)}
  .card{width:100%;max-width:420px}
  .photo{width:100%;aspect-ratio:4/5;border-radius:14px;overflow:hidden;background:#17150f}
  .photo img{width:100%;height:100%;object-fit:cover;object-position:top center;display:block}
  .boutique{margin-top:1.4rem;font-size:11px;font-weight:500;letter-spacing:.28em;text-transform:uppercase;color:var(--blue)}
  h1{margin-top:.5rem;font-family:var(--serif);font-weight:300;font-size:clamp(2rem,8vw,2.6rem);line-height:1.1}
  .price{margin-top:.7rem;font-size:19px;font-weight:500}
  .price s{margin-left:.5rem;font-size:15px;font-weight:300;color:var(--ivory-faint)}
  .note{margin-top:.4rem;font-size:12.5px;color:var(--ivory-faint)}
  .actions{margin-top:1.8rem;display:flex;flex-direction:column;gap:.8rem}
  .actions a{display:flex;align-items:center;justify-content:center;border:1px solid var(--hair);border-radius:999px;
    padding:1.05em 1.6em .95em;color:var(--ivory);text-decoration:none;font-size:12px;font-weight:500;letter-spacing:.28em;
    text-transform:uppercase;transition:all .3s}
  .actions a.primary{background:var(--ivory);color:var(--night);border-color:var(--ivory)}
  .actions a:hover{border-color:var(--blue);color:var(--blue)}
  .actions a.primary:hover{background:var(--blue);border-color:var(--blue);color:#fff}
  .foot{margin-top:1.6rem;font-size:12.5px;line-height:1.7;color:var(--ivory-faint);text-align:center}
</style>
</head>
<body>
  <a class="wordmark" href="/">Dapper<span>Driver</span></a>
  <main class="card">
    ${image ? `<div class="photo"><img src="${esc(image)}" alt="${esc(name)}"></div>` : ''}
    ${boutique ? `<div class="boutique">${esc(boutique)}</div>` : ''}
    <h1>${esc(name)}</h1>
    ${price ? `<div class="price">${esc(price)}${was ? `<s>${esc(was)}</s>` : ''}</div>` : ''}
    ${soldOut ? '<div class="note">Currently sold out</div>' : ''}
    <div class="actions">
      <a class="primary" id="open" href="${esc(appUrl)}">Open in the app</a>
      <a href="/app">Get the app</a>
    </div>
    <p class="foot">Boutique fashion from your city, delivered the same day.</p>
  </main>
<script>
  // If the app is not installed, the app link does nothing — send the visitor
  // to the app page instead of leaving them on a button that seems broken.
  document.getElementById('open').addEventListener('click', function () {
    var t = setTimeout(function () { if (!document.hidden) location.href = '/app'; }, 1800);
    document.addEventListener('visibilitychange', function () { if (document.hidden) clearTimeout(t); });
  });
</script>
</body>
</html>`;

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Cache at the edge for 5 minutes so link previews and repeat opens do not each hit the API.
  res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=300, stale-while-revalidate=600');
  res.end(html);
};
