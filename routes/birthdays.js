// routes/birthdays.js — Shopify → BLOY birthday reconcile (backfill + daily safety net)
//
// Admin endpoints (key = HMAC of OVERRIDE_SECRET, see birthdaysKey(); closed if it isn't set):
//   POST /admin/birthdays/run?key=...            dry run: reads only, changes nothing
//   POST /admin/birthdays/run?key=...&apply=1    sends missing/wrong-year birthdays to BLOY
//   GET  /admin/birthdays/report?key=...         progress and result of the last run
//   GET  /admin/birthdays/check?key=...&id=123   dry check of one customer
//
// Daily: if BLOY_BIRTHDAY_AUTOSYNC=true, an apply run happens once a day, so a
// customer whose BLOY member was created late still gets their birthday saved.

import express from 'express';
import crypto from 'crypto';
import { shopifyGraphQL } from '../services/shopify.js';
import { bloyEnabled, reconcileBirthday, parseBirthDate, sleep } from '../services/bloy.js';

// No fallback secret on purpose: this repo is public, so a default would let anyone
// compute the key. Without OVERRIDE_SECRET set in Render, these endpoints stay closed.
export function birthdaysKey() {
  if (!process.env.OVERRIDE_SECRET) return null;
  return crypto.createHmac('sha256', process.env.OVERRIDE_SECRET)
    .update('bloy-birthdays').digest('hex').slice(0, 24);
}

// Newer custom form first, then the old Advanced Registration app's field.
const CUSTOMERS_PAGE = `query($after: String) {
  customers(first: 100, after: $after, sortKey: ID) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id email
      newForm: metafield(namespace: "custom", key: "birth_date") { value }
      oldForm: metafield(namespace: "adv_reg", key: "FechaDeNacimiento") { value }
    }
  }
}`;

let job = null; // last/current run, kept in memory (service is stateless)

function birthdayPassedThisYear(dob, now = new Date()) {
  // Bogotá is UTC-5 all year; compare month/day in Bogotá time.
  const bog = new Date(now.getTime() - 5 * 3600 * 1000);
  const m = bog.getUTCMonth() + 1;
  const d = bog.getUTCDate();
  return dob.month < m || (dob.month === m && dob.day < d);
}

export async function runBirthdayReconcile({ apply = false } = {}) {
  if (!bloyEnabled()) throw new Error('BLOY_API_KEY is not set');
  if (job?.running) return job;

  job = {
    running: true, apply, startedAt: new Date().toISOString(), finishedAt: null,
    counts: { customers: 0, with_birthday: 0, ok: 0, set: 0, fix_year: 0, conflict: 0,
      not_in_bloy: 0, invalid_shopify_date: 0, errors: 0 },
    // Customers whose birthday already passed this year while BLOY had no usable
    // birthday for them: they most likely missed this year's points.
    likely_missed_this_year: [],
    conflicts: [], invalid: [], errors: [],
  };
  const c = job.counts;

  (async () => {
    try {
      let after = null;
      do {
        const data = await shopifyGraphQL(CUSTOMERS_PAGE, { after });
        const page = data.customers;
        for (const node of page.nodes) {
          c.customers++;
          const raw = node.newForm?.value || node.oldForm?.value;
          if (!raw) continue;
          c.with_birthday++;
          const id = node.id.split('/').pop();
          try {
            const r = await reconcileBirthday(id, raw, { dryRun: !apply });
            c[r.action] = (c[r.action] || 0) + 1;
            if (r.action === 'conflict') job.conflicts.push({ id, email: node.email, shopify: raw.slice(0, 10), bloy: r.bloyBirthday });
            if (r.action === 'invalid_shopify_date') job.invalid.push({ id, email: node.email, value: raw });
            if ((r.action === 'set' || r.action === 'fix_year') && birthdayPassedThisYear(r.dob)) {
              job.likely_missed_this_year.push({ id, email: node.email, birthday: raw.slice(0, 10), bloy: r.bloyBirthday });
            }
          } catch (err) {
            c.errors++;
            if (job.errors.length < 50) job.errors.push({ id, error: err.message });
          }
          await sleep(250); // stay gentle with BLOY's API
        }
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
    } catch (err) {
      job.fatal = err.message;
    } finally {
      job.running = false;
      job.finishedAt = new Date().toISOString();
      console.log('[BLOY Birthdays] Reconcile finished:', JSON.stringify({ apply, ...job.counts, fatal: job.fatal }));
      // Ids and dates only (no emails) so the result can be read from Render's logs.
      console.log('[BLOY Birthdays] Likely missed this year:', JSON.stringify(job.likely_missed_this_year.map(x => [x.id, x.birthday, x.bloy])));
      if (job.conflicts.length) console.log('[BLOY Birthdays] Conflicts:', JSON.stringify(job.conflicts.map(x => [x.id, x.shopify, x.bloy])));
      if (job.errors.length) console.log('[BLOY Birthdays] Errors:', JSON.stringify(job.errors.slice(0, 10)));
    }
  })();

  return job;
}

export const birthdaysAdminRouter = express.Router();
birthdaysAdminRouter.use((req, res, next) => {
  const key = birthdaysKey();
  return key && req.query.key === key ? next() : res.status(403).json({ error: 'forbidden' });
});

birthdaysAdminRouter.post('/run', async (req, res) => {
  try {
    const j = await runBirthdayReconcile({ apply: req.query.apply === '1' });
    res.json({ started: true, apply: j.apply, startedAt: j.startedAt, report: '/admin/birthdays/report' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

birthdaysAdminRouter.get('/report', (req, res) => {
  res.json(job || { message: 'No run yet' });
});

birthdaysAdminRouter.get('/check', async (req, res) => {
  try {
    const gid = `gid://shopify/Customer/${String(req.query.id).replace(/\D/g, '')}`;
    const data = await shopifyGraphQL(`query($id: ID!) { customer(id: $id) {
      newForm: metafield(namespace: "custom", key: "birth_date") { value }
      oldForm: metafield(namespace: "adv_reg", key: "FechaDeNacimiento") { value } } }`, { id: gid });
    const raw = data.customer?.newForm?.value || data.customer?.oldForm?.value || null;
    res.json({ shopify: raw, parsed: parseBirthDate(raw), ...(await reconcileBirthday(req.query.id, raw, { dryRun: true })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// After each deploy: one read-only dry run, so the result shows in Render's logs.
export function scheduleBootDryRun() {
  if (!bloyEnabled() || process.env.BLOY_BIRTHDAY_BOOT_DRYRUN === 'false') return false;
  setTimeout(() => runBirthdayReconcile({ apply: false })
    .catch((err) => console.warn('[BLOY Birthdays] Boot dry run failed:', err.message)), 60 * 1000);
  return true;
}

// Daily safety net (opt-in). Runs ~10 minutes after boot, then every 24 hours.
export function scheduleDailyBirthdaySync() {
  if (!bloyEnabled() || process.env.BLOY_BIRTHDAY_AUTOSYNC !== 'true') return false;
  const run = () => runBirthdayReconcile({ apply: true })
    .catch((err) => console.warn('[BLOY Birthdays] Daily run failed:', err.message));
  setTimeout(run, 10 * 60 * 1000);
  setInterval(run, 24 * 60 * 60 * 1000);
  return true;
}
