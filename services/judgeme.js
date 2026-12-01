// services/judgeme.js — Judge.me API client (reviews + webhooks)
// Docs: https://judge.me/api  — auth via private api_token + shop_domain query params.
import fetch from 'node-fetch';

const BASE = 'https://judge.me/api/v1';

function creds() {
  const token = process.env.JUDGEME_API_TOKEN;
  const shop = process.env.JUDGEME_SHOP_DOMAIN || process.env.SHOPIFY_STORE_URL;
  if (!token || !shop) throw new Error('Missing JUDGEME_API_TOKEN / JUDGEME_SHOP_DOMAIN');
  return { token, shop };
}

export function judgemeEnabled() {
  return !!process.env.JUDGEME_API_TOKEN;
}

async function jm(path, { method = 'GET', query = {}, body } = {}) {
  const { token, shop } = creds();
  const qs = new URLSearchParams({ api_token: token, shop_domain: shop, ...query });
  const res = await fetch(`${BASE}${path}?${qs}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Judge.me ${method} ${path} ${res.status}: ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

export async function getReview(id) {
  const r = await jm(`/reviews/${id}`);
  return r.review || r;
}

// curated: 'ok' = publish (fires Judge.me → BLOY points webhook), 'spam' = hide
export async function setReviewCurated(id, curated) {
  return jm(`/reviews/${id}`, { method: 'PUT', body: { curated } });
}

export async function listReviews(query = {}) {
  const r = await jm('/reviews', { query: { per_page: '100', ...query } });
  return r.reviews || [];
}

export async function listWebhooks() {
  const r = await jm('/webhooks');
  return r.webhooks || [];
}

export async function createWebhook(key, url) {
  return jm('/webhooks', { method: 'POST', body: { webhook: { key, url } } });
}
