// services/bloy.js — BLOY Loyalty public API client (birthday sync)
//
// Why this exists (Dec 2026): Connabis collects each customer's date of birth in
// its own sign-up forms (custom.birth_date, and adv_reg.FechaDeNacimiento from the
// older Advanced Registration app), but nothing ever sent it to BLOY. BLOY only
// knew a birthday when the customer typed it into BLOY's own widget, so most
// customers never got the "Celebrate a birthday" ConnaPoints.
//
// Docs: https://docs.bloy.io/en/article/authentication-1g2r6p8/
//       https://docs.bloy.io/en/article/customers-1e8ij40/
// Auth: Authorization: Bearer <BLOY_API_KEY> (BLOY → Settings → Public API → Copy)

import fetch from 'node-fetch';

const BASE = process.env.BLOY_API_BASE || 'https://api.bloy.io';

export function bloyEnabled() {
  return !!process.env.BLOY_API_KEY;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bloyFetch(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.BLOY_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok || json.success === false) {
    const err = new Error(`BLOY ${res.status}: ${json.message || text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Read a date of birth as stored in Shopify and return { year, month, day }.
// Accepts "1998-12-15" (custom.birth_date) and "1998-12-15T00:00:00.000-05:00"
// (adv_reg.FechaDeNacimiento). Only the date part is used, never new Date(),
// so a timezone can't move the birthday to the day before.
export function parseBirthDate(value) {
  if (!value) return null;
  const m = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Same rule as the sign-up forms: the store only serves adults, so a "birth date"
  // in the last 18 years (e.g. 2025-08-28) is a typo we must not send to BLOY.
  const thisYear = new Date().getUTCFullYear();
  if (year < 1900 || year > thisYear - 18) return null;
  return { year, month, day };
}

export function sameMonthDay(a, b) {
  return !!a && !!b && a.month === b.month && a.day === b.day;
}

// Get the BLOY member for a Shopify customer id (or null if BLOY doesn't have them yet).
export async function getBloyCustomer(shopifyCustomerId) {
  const id = String(shopifyCustomerId).replace(/\D/g, '');
  const json = await bloyFetch(`/rest-api/v1/customers?filter=${encodeURIComponent(id)}&page=1&pageSize=5`);
  const list = json.customers || json.data?.customers || [];
  return list.find((c) => String(c.shopifyCustomerId) === id) || null;
}

export async function setBloyBirthday(shopifyCustomerId, { year, month, day }) {
  return bloyFetch('/rest-api/v1/customers/updateBirthday', {
    method: 'POST',
    body: JSON.stringify({
      customerIdentifier: String(shopifyCustomerId).replace(/\D/g, ''),
      day, month, year,
    }),
  });
}

// Decide what to do for one customer, and do it unless dryRun.
// Policy:
//   - BLOY has no birthday            → set it from Shopify          ("set")
//   - same day+month, other year      → correct the year              ("fix_year")
//   - same date                       → nothing                       ("ok")
//   - different day or month          → leave it, report for review   ("conflict")
//     (the customer may have typed another date in the BLOY widget on purpose)
//   - customer not in BLOY yet        → report                        ("not_in_bloy")
export async function reconcileBirthday(shopifyCustomerId, shopifyBirthValue, { dryRun = true } = {}) {
  const dob = parseBirthDate(shopifyBirthValue);
  if (!dob) return { action: 'invalid_shopify_date', value: shopifyBirthValue || null };

  const member = await getBloyCustomer(shopifyCustomerId);
  if (!member) return { action: 'not_in_bloy', dob };

  const current = parseLooseBloyDate(member.birthday);
  let action;
  if (!current) action = 'set';
  else if (current.year === dob.year && sameMonthDay(current, dob)) action = 'ok';
  else if (sameMonthDay(current, dob)) action = 'fix_year';
  else action = 'conflict';

  if ((action === 'set' || action === 'fix_year') && !dryRun) {
    await setBloyBirthday(shopifyCustomerId, dob);
  }
  return { action, dob, bloyBirthday: member.birthday || null, email: member.email || null };
}

// BLOY returns "YYYY-MM-DD"; don't apply the adult check to what BLOY has
// (that's exactly the wrong-year case we want to detect, e.g. 2026-12-15).
function parseLooseBloyDate(value) {
  if (!value) return null;
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
}

// For the sign-up and profile forms: send the birthday to BLOY in the background.
// BLOY creates its member a little after Shopify's customers/create, so retry a few
// times before giving up. Never throws; the form must not fail because of BLOY.
export function syncBirthdayToBloyInBackground(shopifyCustomerId, birthDate, log = console) {
  if (!bloyEnabled()) return;
  const delays = [60_000, 5 * 60_000, 30 * 60_000];
  (async () => {
    for (let i = 0; i < delays.length; i++) {
      await sleep(delays[i]);
      try {
        const r = await reconcileBirthday(shopifyCustomerId, birthDate, { dryRun: false });
        if (r.action === 'not_in_bloy') continue;
        log.log?.(`[BLOY] Birthday sync for ${shopifyCustomerId}: ${r.action}`);
        return;
      } catch (err) {
        log.warn?.(`[BLOY] Birthday sync attempt ${i + 1} failed for ${shopifyCustomerId}: ${err.message}`);
      }
    }
    log.warn?.(`[BLOY] Gave up syncing birthday for ${shopifyCustomerId}; the daily reconcile will retry.`);
  })();
}

export { sleep };
