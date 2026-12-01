const cron = require('node-cron');
const { supabaseAdmin } = require('../config/supabase');
const { getPlatformSettingJson } = require('../utils/platformSettings');
const stockSync = require('../services/integrationStockSync');

/**
 * Keeps connected boutique stores (Shopify) and DapperDriver in step.
 *
 * Every minute:      apply / retry queued stock changes owed to the store
 *                    (a sale lowers its stock, a cancellation gives it back),
 *                    and flag any change that was interrupted mid-call.
 * Every N minutes:   re-read each connected store's catalog so sold-out sizes
 *                    disappear and new stock shows up without anyone pressing
 *                    SYNC NOW. One store at a time; a store that is already
 *                    syncing is not started twice (syncProducts de-duplicates).
 *
 * Admin switches (platform_settings):
 *   integration_stock_push = {"enabled": false}            stop telling stores about sales
 *   integration_auto_sync  = {"enabled": false}            stop the scheduled re-read
 *   integration_auto_sync  = {"enabled": true, "minutes": 30}   change how often (5–720)
 */
let pushing = false;
cron.schedule('* * * * *', async () => {
  if (pushing) return;
  pushing = true;
  try {
    await stockSync.flagStuck();
    const r = await stockSync.processDue({ limit: 25 });
    const n = r.done + r.retry + r.failed + r.void + r.unknown;
    if (n) console.log('[STOCK SYNC] store stock changes:', JSON.stringify(r));
  } catch (e) {
    console.error('[STOCK SYNC] push run failed:', e.message);
  } finally {
    pushing = false;
  }
});

let syncing = false;
let lastRunAt = 0;
async function autoSync() {
  if (syncing) return;
  let setting = { enabled: true, minutes: 15 };
  try { setting = { ...setting, ...(await getPlatformSettingJson('integration_auto_sync', setting)) }; } catch (_) { /* defaults */ }
  if (setting.enabled === false) return;
  const minutes = Math.min(720, Math.max(5, Number(setting.minutes) || 15));
  if (Date.now() - lastRunAt < minutes * 60 * 1000 - 5000) return;

  syncing = true;
  lastRunAt = Date.now();
  try {
    const { data: integrations, error } = await supabaseAdmin
      .from('boutique_integrations')
      .select('id, shop_domain')
      // 'error' too: a store whose last sync failed must keep being retried,
      // or one bad run would end its automatic sync for good.
      .eq('platform', 'shopify').in('status', ['connected', 'error']);
    if (error) throw new Error(error.message);
    const shopify = require('../services/shopifyService');
    for (const i of integrations || []) {
      try {
        const r = await shopify.syncProducts(i.id);
        console.log(`[AUTO SYNC] ${i.shop_domain}: ${JSON.stringify(r)}`);
      } catch (e) {
        // syncProducts records the failure on the integration row itself.
        console.error(`[AUTO SYNC] ${i.shop_domain} failed:`, e.message);
      }
    }
  } catch (e) {
    console.error('[AUTO SYNC] run failed:', e.message);
  } finally {
    syncing = false;
  }
}
// Checked every 5 minutes; actually runs when the configured interval has passed.
cron.schedule('*/5 * * * *', autoSync);

module.exports = { autoSync };
