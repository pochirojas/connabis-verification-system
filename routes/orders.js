// routes/orders.js — Backstop: hold orders from customers who are not allowed to buy.
// The storefront gate is theme JS and does not run inside Shopify's checkout, so a
// customer with a checkout link (abandoned-checkout email, old tab) can still pay.
// This catches every such order: it puts the order ON HOLD (fulfillment hold) so it
// cannot be prepared until someone reviews it by hand, tags it, notes it and emails.
//
// Needs these Shopify scopes on the app: write_orders and
// write_merchant_managed_fulfillment_orders (read_products for the Solo Hongos check).
// If any of them is missing the alert email says so plainly instead of claiming
// the order was tagged.
import express from 'express';
import crypto from 'crypto';
import { shopifyAdminFetch, shopifyGraphQL, getCustomer, getCustomerMetafield } from '../services/shopify.js';
import { sendOrderAlertEmail } from '../services/email.js';
import { logEvent } from '../services/logger.js';

const router = express.Router();
const HONGOS_TYPE = 'Suplementos';
export const ALERT_TAG = 'ALERTA NO VERIFICADO';
const HOLD_NOTE = 'Verificación de edad pendiente: revisar a mano antes de preparar';
const seen = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function hmacOk(req) {
  const h = req.headers['x-shopify-hmac-sha256'];
  if (!h || !req.rawBody) return false;
  for (const s of [process.env.SHOPIFY_WEBHOOK_SECRET, process.env.SHOPIFY_CLIENT_SECRET_NEW, process.env.SHOPIFY_CLIENT_SECRET].filter(Boolean)) {
    const d = crypto.createHmac('sha256', s).update(req.rawBody).digest('base64');
    if (d.length === h.length && crypto.timingSafeEqual(Buffer.from(d), Buffer.from(h))) return true;
  }
  return false;
}

export async function checkOrder(order) {
  const cid = order.customer?.id;
  const lines = (order.line_items || []).map(l => ({ title: l.title, variant: l.variant_title, product_id: l.product_id, qty: l.quantity }));
  let reason = null, customer = null, vn = null, soloHongos = false;
  if (!cid) reason = 'Pedido sin cliente (compra como invitado)';
  else {
    customer = await getCustomer(cid).catch(() => null);
    if (!customer) {
      // Fail closed: if we cannot read the customer we cannot prove they are verified.
      return { reason: 'No se pudo leer el cliente para comprobar su verificación', cid, vn, soloHongos, lines, customer };
    }
    vn = await getCustomerMetafield(cid, 'verified_number').catch(() => null);
    const tags = String(customer?.tags || '').split(',').map(t => t.trim().toLowerCase());
    soloHongos = tags.includes('solo hongos');
    if (tags.includes('not verified') || tags.includes('no verificado')) {
      reason = 'Cliente con etiqueta "Not Verified"';
    } else if (!tags.includes('verified')) {
      reason = 'Cliente sin etiqueta "Verified"' + (vn ? ` (tiene número ${vn}, pero la etiqueta fue retirada)` : '');
    } else if (!vn && soloHongos) {
      const nonHongos = [];
      for (const l of lines) {
        let type = null;
        if (l.product_id) {
          const p = await shopifyAdminFetch(`/products/${l.product_id}.json?fields=product_type`).catch(() => null);
          type = p?.product?.product_type || null;
        }
        if (type !== HONGOS_TYPE) nonHongos.push(l.title);
      }
      if (nonHongos.length) reason = `Cliente "Solo Hongos" (sin VeriDoc) compró productos que no son hongos: ${nonHongos.join(', ')}`;
    }
    const company = customer?.company || customer?.default_address?.company || order.shipping_address?.company || order.billing_address?.company;
    const phone = customer?.phone || order.phone || order.shipping_address?.phone || order.billing_address?.phone;
    if (!reason && (!company || !phone)) reason = `Faltan datos de facturación: ${!company ? 'cédula ' : ''}${!phone ? 'celular' : ''}`.trim();
  }
  return { reason, cid, vn, soloHongos, lines, customer };
}

// Put every open fulfillment order of this order on hold. Fulfillment orders can
// appear a few seconds after orders/create, so retry briefly.
export async function holdOrder(orderId, reason) {
  const gid = `gid://shopify/Order/${orderId}`;
  let fos = [];
  for (let i = 0; i < 4; i++) {
    const data = await shopifyGraphQL(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 20) { nodes { id status } } } }`, { id: gid });
    fos = data?.order?.fulfillmentOrders?.nodes || [];
    if (fos.length) break;
    await sleep(3000);
  }
  const open = fos.filter(f => ['OPEN', 'SCHEDULED'].includes(f.status));
  if (!fos.length) throw new Error('El pedido no tiene órdenes de preparación todavía');
  const held = fos.filter(f => f.status === 'ON_HOLD').length;
  for (const f of open) {
    const r = await shopifyGraphQL(`mutation($id: ID!, $h: FulfillmentOrderHoldInput!) {
      fulfillmentOrderHold(id: $id, fulfillmentHold: $h) { fulfillmentOrder { id status } userErrors { field message } }
    }`, { id: f.id, h: { reason: 'OTHER', reasonNotes: `${HOLD_NOTE}. ${reason}`.slice(0, 255), notifyMerchant: false } });
    const errs = r?.fulfillmentOrderHold?.userErrors || [];
    if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
  }
  return { heldNow: open.length, alreadyHeld: held };
}

// Hold + tag + note + email. Each step is tried on its own; the email reports
// exactly which ones worked so nobody trusts a hold that did not happen.
export async function flagOrder(order, r) {
  const result = { held: false, tagged: false, errors: [] };
  try { await holdOrder(order.id, r.reason); result.held = true; }
  catch (e) { result.errors.push(`Retener: ${e.message}`); console.error('[Orders] hold failed', e.message); }
  try {
    await shopifyAdminFetch(`/orders/${order.id}.json`, { method: 'PUT', body: JSON.stringify({ order: { id: order.id,
      tags: [order.tags, ALERT_TAG].filter(Boolean).join(', '),
      note: [order.note, `⚠️ ALERTA: ${r.reason}. NO DESPACHAR sin revisar.`].filter(Boolean).join('\n') } }) });
    result.tagged = true;
  } catch (e) { result.errors.push(`Etiquetar: ${e.message}`); console.error('[Orders] tag failed', e.message); }
  await sendOrderAlertEmail({ orderName: order.name, orderId: order.id, email: order.email, customerId: r.cid, reason: r.reason,
    lines: r.lines, total: order.total_price, currency: order.currency, held: result.held, tagged: result.tagged, errors: result.errors });
  logEvent({ type: 'order', status: result.held ? 'warn' : 'error',
    detail: `ALERTA pedido ${order.name}: ${r.reason} | retenido=${result.held} etiquetado=${result.tagged}${result.errors.length ? ' | ' + result.errors.join(' / ') : ''}`,
    customerId: r.cid, email: order.email });
  return result;
}

async function processOrder(order, source) {
  if (seen.has(order.id)) return null; seen.add(order.id);
  const r = await checkOrder(order);
  if (!r.reason) { logEvent({ type: 'order', status: 'ok', detail: `Pedido ${order.name} OK (${source})`, customerId: r.cid, email: order.email }); return null; }
  return flagOrder(order, r);
}

router.post('/create', async (req, res) => {
  if (!hmacOk(req)) return res.status(401).send('Unauthorized');
  res.status(200).send('ok');
  const order = req.body || {};
  try { await processOrder(order, 'webhook'); }
  catch (e) {
    console.error('[Orders] check failed', e.message);
    logEvent({ type: 'error', status: 'error', detail: `Order check failed ${order.name}: ${e.message}`, email: order.email });
  }
});

// Safety net for missed webhooks (service restart, Shopify retry gave up):
// every 30 min, re-check open unfulfilled orders from the last 3 days that were
// never flagged. Orders already tagged ALERTA are skipped, so a hold released by
// hand after review is never put back.
export async function sweepRecentOrders() {
  const since = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
  const { orders } = await shopifyAdminFetch(`/orders.json?status=open&fulfillment_status=unfulfilled&created_at_min=${encodeURIComponent(since)}&limit=100&fields=id,name,email,tags,note,customer,line_items,shipping_address,billing_address,phone,total_price,currency`);
  let flagged = 0, released = 0;
  for (const o of orders || []) {
    if (String(o.tags || '').toLowerCase().includes(ALERT_TAG.toLowerCase())) {
      // Held only for missing billing data (cédula/celular)? Re-check; if the data
      // is there now (customer completed it, or the app can now read it), release.
      if (String(o.note || '').includes('ALERTA: Faltan datos de facturación')) {
        try {
          const r = await checkOrder(o);
          if (!r.reason) { await releaseOrder(o, 'los datos de facturación ya están completos'); released++; }
        } catch (e) { console.error('[Orders] release check failed', o.name, e.message); }
      }
      continue;
    }
    try { if (await processOrder(o, 'barrido')) flagged++; }
    catch (e) { console.error('[Orders] sweep check failed', o.name, e.message); }
  }
  return { checked: (orders || []).length, flagged, released };
}

// Undo flagOrder for an order whose only problem is gone: release every hold,
// drop the ALERTA tag and leave a note line saying why.
export async function releaseOrder(order, why) {
  const gid = `gid://shopify/Order/${order.id}`;
  const data = await shopifyGraphQL(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 20) { nodes { id status } } } }`, { id: gid });
  for (const f of (data?.order?.fulfillmentOrders?.nodes || []).filter(f => f.status === 'ON_HOLD')) {
    const r = await shopifyGraphQL(`mutation($id: ID!) { fulfillmentOrderReleaseHold(id: $id) { fulfillmentOrder { id status } userErrors { field message } } }`, { id: f.id });
    const errs = r?.fulfillmentOrderReleaseHold?.userErrors || [];
    if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
  }
  const tags = String(order.tags || '').split(',').map(t => t.trim()).filter(t => t && t.toLowerCase() !== ALERT_TAG.toLowerCase()).join(', ');
  await shopifyAdminFetch(`/orders/${order.id}.json`, { method: 'PUT', body: JSON.stringify({ order: { id: order.id, tags,
    note: [order.note, `✅ Liberado automáticamente: ${why}.`].filter(Boolean).join('\n') } }) });
  logEvent({ type: 'order', status: 'ok', detail: `Pedido ${order.name} liberado: ${why}`, customerId: order.customer?.id, email: order.email });
}

// Make sure the app that issues our token has its own orders/create webhook here.
// Webhooks belong to the app that created them, so after switching to the new app
// this registers one for it. The old app's webhook keeps arriving too; duplicates
// are skipped by order id.
export async function ensureOrderWebhook() {
  const address = `${process.env.APP_BASE_URL || 'https://connabis-verification-system.onrender.com'}/webhooks/orders/create`;
  const list = await shopifyAdminFetch('/webhooks.json?topic=orders/create');
  if ((list.webhooks || []).some(w => w.address === address)) return { already: true };
  const r = await shopifyAdminFetch('/webhooks.json', { method: 'POST', body: JSON.stringify({ webhook: { topic: 'orders/create', address, format: 'json' } }) });
  return { created: r.webhook?.id || true };
}

export default router;
