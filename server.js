// server.js — Entry Point
// CRITICAL: const app = express() MUST come before ANY route registration
// CRITICAL: MUST listen on process.env.PORT for Render
// NO business logic here — only app initialization

import express from 'express';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import shopifyRoutes from './routes/shopify.js';
import sumaRoutes from './routes/suma.js';
import profileRoutes from './routes/profile.js';
import adminRoutes from './routes/admin.js';
import registerRoutes from './routes/register.js';
import resendRoutes from './routes/resend.js';
import ordersRoutes, { checkOrder, sweepRecentOrders, ensureOrderWebhook } from './routes/orders.js';
import reviewsRoutes, { adminRouter as reviewsAdminRoutes, sweepPendingReviews, ensureReviewWebhook } from './routes/reviews.js';
import { birthdaysAdminRouter, scheduleDailyBirthdaySync, scheduleBootDryRun } from './routes/birthdays.js';
import { sendTestEmail } from './services/email.js';
import { logEvent } from './services/logger.js';
import { getCustomer, getCustomerMetafield } from './services/shopify.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();

// Serve static assets (e.g. email banner images)
app.use('/public', express.static(join(__dirname, 'public')));

// Middleware: Parse URL-encoded form bodies (register, profile forms)
app.use(express.urlencoded({ extended: true }));

// Middleware: Parse JSON and preserve raw body for HMAC verification
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

// ─── OAuth callback (used to upgrade app scopes) ───────────────────────────
// After visiting the install URL, Shopify redirects here with a `code`.
// We exchange it for a permanent access token and print the new scopes.
app.get('/auth/callback', async (req, res) => {
  const { code, shop } = req.query;
  if (!code || !shop) return res.send('Missing code or shop param');
  try {
    const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: process.env.SHOPIFY_CLIENT_ID,
        client_secret: process.env.SHOPIFY_CLIENT_SECRET,
        code
      })
    });
    const data = await tokenRes.json();
    console.log('[OAuth Callback] New token data:', JSON.stringify(data));
    res.send(`<pre>OAuth success!\nScope: ${data.scope}\nToken: ${data.access_token}\n\nSave the token if needed, then close this tab.</pre>`);
  } catch (err) {
    res.send('Error: ' + err.message);
  }
});

// Health check endpoint (required for Render)
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'connabis-verification-system',
    timestamp: new Date().toISOString()
  });
});

// Debug endpoint: runs full verification flow and streams logs back
app.get('/test/flow', async (req, res) => {
  const logs = [];
  const log = (msg) => { logs.push(msg); console.log('[TestFlow]', msg); };
  try {
    const { startVerificationFlow } = await import('./routes/shopify.js');
    log('Starting verification flow for srojasbon@gmail.com...');
    await startVerificationFlow({
      id: '8455601750093',
      email: 'srojasbon@gmail.com',
      first_name: 'Test',
      last_name: 'User'
    });
    log('Flow completed successfully');
    res.status(200).json({ success: true, logs });
  } catch (err) {
    log('FAILED: ' + err.message);
    res.status(500).json({ success: false, error: err.message, logs });
  }
});

// Test endpoint for email functionality
app.get('/test/email', async (req, res) => {
  try {
    const result = await sendTestEmail();
    console.log('[Test Email] Success:', JSON.stringify(result));
    res.status(200).json({ success: true, message: 'Test email sent' });
  } catch (error) {
    console.error('[Test Email] Error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Allow Shopify storefront to embed our pages in iframes
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'ALLOW-FROM https://connabis.com.co');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://connabis.com.co");
  next();
});

// ─── Cart Gate Redirect ────────────────────────────────────────────────────
// Locksmith redirects blocked cart visitors here.
// We check the customer's verified_number metafield server-side and either
// send them back to /cart (verified) or to /pages/verificacion-pendiente.
// GET /cart-redirect?cid=<shopify_customer_id>
app.get('/cart-redirect', async (req, res) => {
  const { cid } = req.query;
  if (!cid) {
    // Not logged in → send to registro
    return res.redirect('https://connabis.com.co/pages/registro');
  }
  try {
    const verifiedNumber = await getCustomerMetafield(cid, 'verified_number');
    if (verifiedNumber) {
      // Truly verified — send back to cart
      console.log(`[CartRedirect] Customer ${cid} verified (${verifiedNumber}) — allowing cart`);
      return res.redirect('https://connabis.com.co/cart');
    } else {
      console.log(`[CartRedirect] Customer ${cid} not verified — redirecting to verificacion-pendiente`);
      return res.redirect('https://connabis.com.co/pages/verificacion-pendiente');
    }
  } catch (err) {
    console.error('[CartRedirect] Error:', err.message);
    return res.redirect('https://connabis.com.co/pages/verificacion-pendiente');
  }
});

// ─── Cart Gate ─────────────────────────────────────────────────────────────
// Called by the storefront JS to check if the logged-in customer is verified.
// Returns JSON so the browser can redirect without a page load on our server.
// GET /cart-gate?cid=<shopify_customer_id>
app.get('/cart-gate', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', 'https://connabis.com.co');
  res.setHeader('Access-Control-Allow-Methods', 'GET');
  const { cid } = req.query;
  if (!cid) return res.json({ verified: false, reason: 'no_customer' });
  try {
    // IMPORTANT: check verified_number metafield, NOT just the Verified tag.
    // The tag can be added manually in Shopify admin — the metafield is only
    // set by our system after a successful VeriDocID scan.
    const verifiedNumber = await getCustomerMetafield(cid, 'verified_number');
    const verified = !!verifiedNumber;
    console.log(`[CartGate] Customer ${cid}: verified_number=${verifiedNumber} → verified=${verified}`);
    res.json({ verified });
  } catch (err) {
    console.error('[CartGate] Error:', err.message);
    res.json({ verified: false, reason: 'error' });
  }
});

// Mount route handlers
app.use('/webhooks/shopify', shopifyRoutes);
app.use('/suma', sumaRoutes);
app.use('/profile', profileRoutes);
app.use('/admin/reviews', reviewsAdminRoutes); // must be before /admin
app.use('/admin/birthdays', birthdaysAdminRouter); // must be before /admin
app.use('/admin', adminRoutes);
app.use('/register', registerRoutes);
app.use('/resend-verification', resendRoutes);
app.use('/webhooks/orders', ordersRoutes);
app.use('/webhooks/judgeme', reviewsRoutes);

// One-time setup: register orders/create webhook (key = OVERRIDE_SECRET-derived)
app.post('/admin/setup-order-webhook', async (req, res) => {
  const { createHmac } = await import('crypto');
  const key = createHmac('sha256', process.env.OVERRIDE_SECRET || 'connabis-override-secret-2026').update('setup-order-webhook').digest('hex').slice(0, 24);
  if (req.query.key !== key) return res.status(403).json({ error: 'forbidden' });
  try {
    const { shopifyAdminFetch } = await import('./services/shopify.js');
    const address = `${process.env.APP_BASE_URL || 'https://connabis-verification-system.onrender.com'}/webhooks/orders/create`;
    const list = await shopifyAdminFetch('/webhooks.json?topic=orders/create');
    if ((list.webhooks || []).some(w => w.address === address)) return res.json({ ok: true, already: true, webhooks: list.webhooks });
    const r = await shopifyAdminFetch('/webhooks.json', { method: 'POST', body: JSON.stringify({ webhook: { topic: 'orders/create', address, format: 'json' } }) });
    res.json({ ok: true, created: r.webhook });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Re-check a past order by id (same key) — dry run, no tagging
app.get('/admin/check-order', async (req, res) => {
  const { createHmac } = await import('crypto');
  const key = createHmac('sha256', process.env.OVERRIDE_SECRET || 'connabis-override-secret-2026').update('setup-order-webhook').digest('hex').slice(0, 24);
  if (req.query.key !== key) return res.status(403).json({ error: 'forbidden' });
  try {
    const { shopifyAdminFetch } = await import('./services/shopify.js');
    const { order } = await shopifyAdminFetch(`/orders/${req.query.id}.json`);
    const r = await checkOrder(order);
    res.json({ name: order.name, reason: r.reason, vn: r.vn, soloHongos: r.soloHongos, lines: r.lines });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Catch-all for unknown routes
app.use('*', (req, res) => {
  res.status(404).json({
    error: 'Not found',
    message: `Route ${req.method} ${req.originalUrl} does not exist`
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('[Global Error]', err.message);
  logEvent({ type: 'error', status: 'error', detail: `Unhandled error: ${err.message}` });
  res.status(500).json({ error: 'Internal server error' });
});

// Start server (MUST use process.env.PORT for Render)
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Server listening on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`Base URL: ${process.env.APP_BASE_URL || 'http://localhost:' + PORT}`);

  // Keep-alive: Ping own health endpoint every 10 minutes to prevent Render
  // free tier from sleeping the service. Sleeping causes 30s–60s cold start
  // delays on the next incoming webhook, which can delay emails significantly.
  const baseUrl = process.env.APP_BASE_URL || `http://localhost:${PORT}`;
  setInterval(async () => {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) {
        console.log('[Keep-Alive] Ping OK');
      } else {
        console.warn('[Keep-Alive] Ping returned:', res.status);
      }
    } catch (err) {
      console.warn('[Keep-Alive] Ping failed:', err.message);
    }
  }, 10 * 60 * 1000); // Every 10 minutes

  // BLOY birthday safety net (only with BLOY_API_KEY and BLOY_BIRTHDAY_AUTOSYNC=true)
  if (scheduleDailyBirthdaySync()) console.log('[BLOY Birthdays] Daily Shopify → BLOY birthday sync scheduled');
  else if (scheduleBootDryRun()) console.log('[BLOY Birthdays] Read-only dry run starts in 1 minute');

  // Order backstop sweep: hold any recent unfulfilled order from an unverified
  // customer that the orders/create webhook missed. First run 2 min after boot.
  const runOrderSweep = () => sweepRecentOrders()
    .then(r => (r.flagged || r.released) && console.log(`[Orders] Sweep checked ${r.checked}, flagged ${r.flagged}, released ${r.released}`))
    .catch(err => console.warn('[Orders] Sweep failed:', err.message));
  setTimeout(runOrderSweep, 2 * 60 * 1000);
  // Make sure the app whose credentials we use has its own orders/create webhook
  // here (idempotent). Duplicates from an older app's webhook are skipped by order id.
  ensureOrderWebhook()
    .then(r => console.log('[Orders] orders/create webhook:', JSON.stringify(r)))
    .catch(err => console.warn('[Orders] Webhook setup failed:', err.message));
  setInterval(runOrderSweep, 30 * 60 * 1000);

  // Review guard sweep: re-check pending Judge.me reviews every 30 minutes
  if (process.env.JUDGEME_API_TOKEN) {
    ensureReviewWebhook()
      .then(r => console.log('[ReviewGuard] Judge.me webhook:', JSON.stringify(r)))
      .catch(err => console.warn('[ReviewGuard] Webhook setup failed:', err.message));
    sweepPendingReviews()
      .then(r => console.log(`[ReviewGuard] Initial sweep checked ${r.checked} pending reviews`))
      .catch(err => console.warn('[ReviewGuard] Initial sweep failed:', err.message));
    setInterval(() => {
      sweepPendingReviews()
        .then(r => r.checked && console.log(`[ReviewGuard] Sweep checked ${r.checked} pending reviews`))
        .catch(err => console.warn('[ReviewGuard] Sweep failed:', err.message));
    }, 30 * 60 * 1000);
  }
});
