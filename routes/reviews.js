// routes/reviews.js — Review guard: only publish Judge.me reviews for products the
// reviewer actually bought, so BLOY only awards "Left a review" ConnaPoints for real purchases.
//
// How it works:
//   1. Judge.me is set to "Publish reviews manually" → new reviews stay pending, and BLOY
//      only grants points when a review is PUBLISHED (Judge.me → BLOY webhook).
//   2. Judge.me sends review/created here. We re-fetch the review from the Judge.me API
//      (never trust the payload), look up the reviewer's Shopify orders and:
//        - publish (curated=ok)  → bought the product in a paid, non-cancelled order
//        - hide    (curated=spam) → never bought it, or already has a published review of it
//        - wait                  → has an unpaid/pending order with the product (re-checked by sweep)
//   3. A sweep every 30 min re-checks pending reviews (missed webhooks, pending payments) and
//      hides anything still unverified before Judge.me's 14-day auto-publish kicks in.
import express from 'express';
import crypto from 'crypto';
import { shopifyGraphQL, searchCustomerByEmail, addTag } from '../services/shopify.js';
import { getReview, setReviewCurated, listReviews, listWebhooks, createWebhook, judgemeEnabled } from '../services/judgeme.js';
import { logEvent } from '../services/logger.js';

const router = express.Router();
const PAID = new Set(['PAID', 'PARTIALLY_PAID', 'PARTIALLY_REFUNDED']);
const WAITING = new Set(['PENDING', 'AUTHORIZED']);
const MAX_WAIT_DAYS = 12; // Judge.me auto-publishes pending reviews after 14 days
const FLAG_TAG = 'Reseña sin compra';
const inFlight = new Set();

const dryRun = () => String(process.env.REVIEW_GUARD_DRY_RUN || '').toLowerCase() === 'true';

export function reviewsKey() {
  return crypto.createHmac('sha256', process.env.OVERRIDE_SECRET || 'connabis-override-secret-2026')
    .update('review-guard').digest('hex').slice(0, 24);
}

// ─── Shopify: orders containing a product for an email ──────────────────────
async function purchasesOf(email, productId) {
  const safe = String(email).trim().toLowerCase();
  if (!/^[^\s"'\\]+@[^\s"'\\]+$/.test(safe)) return { paid: [], waiting: [] };
  const data = await shopifyGraphQL(`
    query($q: String!) {
      orders(first: 100, query: $q, sortKey: CREATED_AT, reverse: true) {
        edges { node {
          name cancelledAt displayFinancialStatus
          lineItems(first: 100) { edges { node { currentQuantity product { legacyResourceId } } } }
        } }
      }
    }`, { q: `email:"${safe}"` });

  const paid = [], waiting = [];
  for (const { node: o } of data?.orders?.edges || []) {
    if (o.cancelledAt) continue;
    const has = o.lineItems.edges.some(({ node: l }) =>
      String(l.product?.legacyResourceId) === String(productId) && (l.currentQuantity ?? 1) > 0);
    if (!has) continue;
    if (PAID.has(o.displayFinancialStatus)) paid.push(o.name);
    else if (WAITING.has(o.displayFinancialStatus)) waiting.push(o.name);
  }
  return { paid, waiting };
}

// ─── Decision ────────────────────────────────────────────────────────────────
export async function evaluateReview(review) {
  const productId = review.product_external_id;
  const email = review.reviewer?.email;
  const curated = review.curated;

  if (curated === 'ok' || curated === 'spam') return { action: 'skip', reason: `ya moderada (${curated})` };
  if (!productId) return { action: 'manual', reason: 'reseña de tienda (sin producto) — moderar a mano' };
  if (!email) return { action: 'hide', reason: 'reseña sin email' };

  const { paid, waiting } = await purchasesOf(email, productId);

  if (paid.length) {
    // One rewarded review per customer per product
    if (review.reviewer?.id) {
      const prior = await listReviews({ reviewer_id: String(review.reviewer.id) }).catch(() => []);
      const dup = prior.find(r => r.id !== review.id &&
        String(r.product_external_id) === String(productId) && r.curated === 'ok');
      if (dup) return { action: 'hide', reason: `ya tiene una reseña publicada de este producto (#${dup.id})` };
    }
    return { action: 'publish', reason: `compra verificada (${paid.join(', ')})` };
  }

  if (waiting.length) {
    const ageDays = (Date.now() - new Date(review.created_at || Date.now()).getTime()) / 86400000;
    if (ageDays < MAX_WAIT_DAYS) return { action: 'wait', reason: `pedido sin pagar (${waiting.join(', ')})` };
    return { action: 'hide', reason: `pedido sigue sin pagar tras ${MAX_WAIT_DAYS} días (${waiting.join(', ')})` };
  }

  return { action: 'hide', reason: 'no compró este producto', flag: true };
}

export async function processReview(reviewId, source = 'webhook') {
  if (inFlight.has(reviewId)) return { action: 'skip', reason: 'en proceso' };
  inFlight.add(reviewId);
  try {
    const review = await getReview(reviewId);
    const email = review.reviewer?.email;
    const d = await evaluateReview(review);
    const label = `Reseña #${reviewId} "${review.product_title || review.product_handle || 'tienda'}" → ${d.action}: ${d.reason}`;

    if (dryRun() && (d.action === 'publish' || d.action === 'hide')) {
      logEvent({ type: 'review', status: 'skipped', detail: `[DRY RUN] ${label}`, email });
      return { ...d, dryRun: true };
    }

    if (d.action === 'publish') {
      await setReviewCurated(reviewId, 'ok');
      logEvent({ type: 'review', status: 'ok', detail: label, email });
    } else if (d.action === 'hide') {
      await setReviewCurated(reviewId, 'spam');
      logEvent({ type: 'review', status: 'warn', detail: label, email });
      const c = d.flag && email ? await searchCustomerByEmail(email).catch(() => null) : null;
      if (d.flag && c?.id) await addTag(c.id, FLAG_TAG).catch(() => {});
    } else if (d.action !== 'skip') {
      logEvent({ type: 'review', status: 'skipped', detail: `${label} (${source})`, email });
    }
    return d;
  } finally {
    inFlight.delete(reviewId);
  }
}

// ─── Sweep: re-check pending reviews ─────────────────────────────────────────
export async function sweepPendingReviews() {
  if (!judgemeEnabled()) return { checked: 0 };
  let checked = 0;
  for (let page = 1; page <= 3; page++) {
    const reviews = await listReviews({ published: 'false', page: String(page) });
    for (const r of reviews) {
      if (r.curated === 'ok' || r.curated === 'spam') continue;
      checked++;
      await processReview(r.id, 'sweep').catch(e =>
        logEvent({ type: 'review', status: 'error', detail: `Sweep #${r.id}: ${e.message}` }));
    }
    if (reviews.length < 100) break;
  }
  return { checked };
}

// ─── Routes ──────────────────────────────────────────────────────────────────
// Judge.me webhook (review/created). URL carries ?key= since Judge.me doesn't sign payloads;
// the review is re-fetched from the API anyway, so a forged body can't publish anything.
router.post('/review', async (req, res) => {
  if (req.query.key !== reviewsKey()) return res.status(403).json({ error: 'forbidden' });
  const id = req.body?.review?.id || req.body?.id;
  res.status(200).json({ received: true }); // ack fast; Judge.me retries on slow responses
  if (!id || !judgemeEnabled()) return;
  processReview(id).catch(e =>
    logEvent({ type: 'review', status: 'error', detail: `Webhook reseña #${id}: ${e.message}` }));
});

export const adminRouter = express.Router();
adminRouter.use((req, res, next) =>
  req.query.key === reviewsKey() ? next() : res.status(403).json({ error: 'forbidden' }));

// Dry evaluation of one review: GET /admin/reviews/check?id=123&key=...
adminRouter.get('/check', async (req, res) => {
  try {
    const review = await getReview(req.query.id);
    res.json({ id: review.id, product: review.product_title, email: review.reviewer?.email,
      curated: review.curated, decision: await evaluateReview(review) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Run the sweep now: POST /admin/reviews/sweep?key=...
adminRouter.post('/sweep', async (req, res) => {
  try { res.json(await sweepPendingReviews()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ensure the Judge.me review/created webhook points here (runs on boot; idempotent)
export async function ensureReviewWebhook() {
  if (!judgemeEnabled()) return { skipped: 'no token' };
  const base = process.env.APP_BASE_URL || 'https://connabis-verification-system.onrender.com';
  const url = `${base}/webhooks/judgeme/review?key=${reviewsKey()}`;
  const existing = await listWebhooks();
  if (existing.some(w => w.key === 'review/created' && w.url === url)) return { already: true };
  return { created: await createWebhook('review/created', url) };
}

// Manual trigger: POST /admin/reviews/setup-webhook?key=...
adminRouter.post('/setup-webhook', async (req, res) => {
  try { res.json({ ok: true, ...(await ensureReviewWebhook()) }); } catch (e) { res.status(500).json({ error: e.message }); }
});

export default router;
