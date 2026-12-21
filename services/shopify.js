// services/shopify.js — Shopify Admin API Client
// Handles: OAuth token management, adding "Verified" tag, sequential verified number
//
// IMPORTANT (2026): Shopify deprecated static shpat_ tokens in January 2026.
// Apps created in the Dev Dashboard now use the client credentials grant:
//   POST https://{shop}.myshopify.com/admin/oauth/access_token
//   grant_type=client_credentials&client_id=...&client_secret=...
// Tokens expire every 24 hours and are refreshed automatically.

import { URLSearchParams } from 'node:url';
import fetch from 'node-fetch';

// ─── Configuration ───────────────────────────────────────────────
const VERIFIED_TAG = 'Verified';
const NOT_VERIFIED_TAG = 'Not Verified';
const METAFIELD_NAMESPACE = 'custom';
const METAFIELD_KEY = 'verified_number';
const METAFIELD_PROFILE_COMPLETE = 'profile_complete';   // 'true' once form submitted
const METAFIELD_CONSENT_SENT = 'consent_sent';           // 'true' once consent email sent
// If no verified customers exist yet, the first number assigned will be this:
const STARTING_NUMBER = 300;

// ─── Token Management ────────────────────────────────────────────
// In-memory cache for the short-lived access token
let cachedToken = null;
let tokenExpiresAt = 0;

// Two credential sets are supported so the app can be replaced without downtime:
//   SHOPIFY_CLIENT_ID_NEW / SHOPIFY_CLIENT_SECRET_NEW  (new Dev Dashboard app, tried first)
//   SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET          (current app, fallback)
// If the new app's token request fails, the server keeps working with the old one.
let activeCreds = null;

function credentialSets() {
  return [
    { name: 'nueva', id: process.env.SHOPIFY_CLIENT_ID_NEW, secret: process.env.SHOPIFY_CLIENT_SECRET_NEW },
    { name: 'actual', id: process.env.SHOPIFY_CLIENT_ID, secret: process.env.SHOPIFY_CLIENT_SECRET },
  ].filter(c => c.id && c.secret);
}

// Which credential set produced the current token ('nueva' or 'actual').
export function activeCredentialName() { return activeCreds; }

async function requestToken(shop, creds) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: creds.id, client_secret: creds.secret }),
  });
  if (!res.ok) throw new Error(`Shopify token request failed (${res.status}): ${await res.text()}`);
  return res.json();
}

// Before trusting the new app, check it can do what verification needs:
// edit customers and read their protected data (email, phone). If not, fall back.
async function probeNewApp(shop, data) {
  const scopes = String(data.scope || '').split(',');
  if (!scopes.includes('write_customers')) throw new Error(`la app nueva no tiene write_customers (tiene: ${data.scope})`);
  const res = await fetch(`https://${shop}/admin/api/2024-01/graphql.json`, {
    method: 'POST',
    headers: { 'X-Shopify-Access-Token': data.access_token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: '{ customers(first: 1) { nodes { id email phone } } }' }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.errors?.length) throw new Error(`la app nueva no puede leer datos de clientes: ${JSON.stringify(json.errors || res.status)}`);
}

async function getAccessToken() {
  // Return cached token if still valid (with 60s buffer)
  if (cachedToken && Date.now() < tokenExpiresAt - 60_000) {
    return cachedToken;
  }

  const shop = process.env.SHOPIFY_STORE_URL; // connabis.myshopify.com
  const sets = credentialSets();
  if (!shop || !sets.length) {
    throw new Error(
      'Missing Shopify credentials. Set SHOPIFY_STORE_URL, SHOPIFY_CLIENT_ID, and SHOPIFY_CLIENT_SECRET.'
    );
  }

  let lastErr = null;
  for (const creds of sets) {
    try {
      console.log(`[Shopify Auth] Requesting new access token (app ${creds.name}) via client credentials grant...`);
      const data = await requestToken(shop, creds);
      if (creds.name === 'nueva') await probeNewApp(shop, data);
      // Response: { access_token, scope, expires_in: 86399 }
      cachedToken = data.access_token;
      tokenExpiresAt = Date.now() + data.expires_in * 1000;
      activeCreds = creds.name;
      console.log('[Shopify Auth] Token obtained, expires in', data.expires_in, 'seconds');
      console.log(`[Shopify Auth] App ${creds.name}. Scopes:`, data.scope);
      return cachedToken;
    } catch (err) {
      lastErr = err;
      console.error(`[Shopify Auth] App ${creds.name} failed: ${err.message}`);
    }
  }
  throw lastErr;
}

// ─── API Helpers ─────────────────────────────────────────────────

// Make authenticated REST request to Shopify Admin API
export async function shopifyAdminFetch(endpoint, options = {}) {
  const shop = process.env.SHOPIFY_STORE_URL;
  const token = await getAccessToken();

  const url = `https://${shop}/admin/api/2024-01${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'X-Shopify-Access-Token': token,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Shopify REST ${res.status}: ${body}`);
  }
  return res.json();
}

// Make authenticated GraphQL request to Shopify Admin API
export async function shopifyGraphQL(query, variables = {}) {
  const shop = process.env.SHOPIFY_STORE_URL;
  const token = await getAccessToken();

  const url = `https://${shop}/admin/api/2024-01/graphql.json`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'X-Shopify-Access-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Shopify GraphQL ${res.status}: ${body}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`Shopify GraphQL error: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

// ─── Sequential Number ───────────────────────────────────────────
// Serialized number assignment: only one assignment runs at a time.
// Without this lock, concurrent verifications (race condition) produce
// duplicate numbers — both read the same max before either writes.
let _numberLockChain = Promise.resolve();

async function getNextVerifiedNumber() {
  console.log('[Shopify] Querying highest verified_number via GraphQL...');

  let maxNumber = STARTING_NUMBER - 1; // so first assigned = STARTING_NUMBER
  let hasNextPage = true;
  let cursor = null;

  while (hasNextPage) {
    const afterClause = cursor ? `, after: "${cursor}"` : '';
    const query = `{
      customers(first: 100, query: "tag:Verified"${afterClause}) {
        edges {
          cursor
          node {
            metafield(namespace: "${METAFIELD_NAMESPACE}", key: "${METAFIELD_KEY}") {
              value
            }
          }
        }
        pageInfo {
          hasNextPage
        }
      }
    }`;

    const data = await shopifyGraphQL(query);
    if (!data?.customers) break;

    for (const edge of data.customers.edges) {
      const val = edge.node.metafield?.value;
      if (val != null) {
        const num = parseInt(val, 10);
        if (!isNaN(num) && num > maxNumber) {
          maxNumber = num;
        }
      }
      cursor = edge.cursor;
    }

    hasNextPage = data.customers.pageInfo.hasNextPage;
  }

  const next = maxNumber + 1;
  console.log(`[Shopify] Highest verified_number found: ${maxNumber}, next: ${next}`);
  return next;
}

// ─── Public API ──────────────────────────────────────────────────

// Check if a customer is already verified (has the 'Verified' tag)
// Create a new customer in Shopify
export async function createCustomer(fields) {
  return shopifyAdminFetch('/customers.json', {
    method: 'POST',
    body: JSON.stringify({ customer: fields })
  });
}

export async function isCustomerAlreadyVerified(customerId) {
  console.log('[Shopify] Checking if customer', customerId, 'is already verified...');
  try {
    // True verification = has the verified_number metafield (set by our system after SUMA scan)
    // Do NOT rely on the Verified tag alone — Advanced Registration assigns it automatically
    const verifiedNumber = await getCustomerMetafield(customerId, 'verified_number');
    const verified = !!verifiedNumber;
    console.log('[Shopify] Customer', customerId, 'verified_number metafield:', verifiedNumber, '| truly verified:', verified);
    return verified;
  } catch (error) {
    console.error('[Shopify] Failed to check verification status:', error.message);
    return false;
  }
}

// Check if a customer is already verified by email
export async function isEmailAlreadyVerified(email) {
  console.log('[Shopify] Checking if email', email, 'is already verified...');
  try {
    const data = await shopifyGraphQL(`{
      customers(first: 5, query: "email:${email}") {
        edges {
          node {
            id
            legacyResourceId
            email
          }
        }
      }
    }`);

    for (const edge of (data?.customers?.edges || [])) {
      const cid = edge.node.legacyResourceId;
      // True verification = has verified_number metafield set by our system
      // Do NOT use the Verified tag — Advanced Registration assigns it automatically
      const verifiedNumber = await getCustomerMetafield(cid, 'verified_number');
      if (verifiedNumber) {
        console.log('[Shopify] Email', email, 'already has a verified account:', edge.node.id);
        return true;
      }
    }

    console.log('[Shopify] Email', email, 'has no verified accounts');
    return false;
  } catch (error) {
    console.error('[Shopify] Failed to check email verification status:', error.message);
    return false;
  }
}

// Search for a Shopify customer by email — returns the customer ID or null
export async function searchCustomerByEmail(email) {
  console.log('[Shopify] Searching for customer by email:', email);

  const data = await shopifyGraphQL(`{
    customers(first: 1, query: "email:${email}") {
      edges {
        node {
          id
          email
          firstName
          lastName
        }
      }
    }
  }`);

  const customer = data?.customers?.edges?.[0]?.node;
  if (!customer) {
    console.log('[Shopify] No customer found for email:', email);
    return null;
  }

  // GraphQL IDs are like "gid://shopify/Customer/12345" — extract the numeric part
  const numericId = customer.id.replace('gid://shopify/Customer/', '');
  console.log('[Shopify] Found customer:', numericId, '|', customer.firstName, customer.lastName, '|', customer.email);
  return { id: numericId, email: customer.email, firstName: customer.firstName, lastName: customer.lastName };
}

// Add "Verified" tag and remove "Not Verified" tag in one atomic PUT
export async function addVerifiedTag(customerId) {
  console.log('[Shopify] Setting Verified tag (removing Not Verified) for customer:', customerId);

  const { customer } = await shopifyAdminFetch(`/customers/${customerId}.json`);
  const tagsArray = (customer?.tags || '').split(',').map(t => t.trim()).filter(Boolean);

  // Strip Not Verified + all existing Verified (including duplicates), then add once
  const cleaned = tagsArray.filter(
    t => t.toLowerCase() !== VERIFIED_TAG.toLowerCase() &&
         t.toLowerCase() !== NOT_VERIFIED_TAG.toLowerCase()
  );
  // Deduplicate the rest, then append Verified exactly once
  const deduped = [...new Set(cleaned.map(t => t.trim()).filter(Boolean))];
  const newTags = [...deduped, VERIFIED_TAG].join(', ');

  const data = await shopifyAdminFetch(`/customers/${customerId}.json`, {
    method: 'PUT',
    body: JSON.stringify({ customer: { id: customerId, tags: newTags } }),
  });

  console.log('[Shopify] Tags updated — Verified added, Not Verified removed. Final:', newTags);
  return data;
}

// Set the verified number metafield on a customer
// Uses GraphQL metafieldsSet mutation — bypasses REST ownership restriction
export async function setVerifiedNumber(customerId, verifiedNumber) {
  console.log('[Shopify] Setting verified number for customer:', customerId, '→', verifiedNumber);

  const gid = `gid://shopify/Customer/${customerId}`;
  const mutation = `
    mutation metafieldsSet($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { key namespace value }
        userErrors { field message }
      }
    }
  `;
  const variables = {
    metafields: [{
      ownerId: gid,
      namespace: METAFIELD_NAMESPACE,
      key: METAFIELD_KEY,
      value: String(verifiedNumber),
      type: 'number_integer',
    }],
  };

  const data = await shopifyGraphQL(mutation, variables);
  const errors = data?.metafieldsSet?.userErrors;
  if (errors && errors.length > 0) {
    throw new Error(`metafieldsSet error: ${JSON.stringify(errors)}`);
  }

  console.log('[Shopify] Verified number metafield set via GraphQL successfully');
  return data;
}

// Add a tag to a customer (without removing existing tags)
export async function addTag(customerId, tag) {
  const { customer } = await shopifyAdminFetch(`/customers/${customerId}.json`);
  const current = (customer?.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  if (current.some(t => t.toLowerCase() === tag.toLowerCase())) return; // already has it
  // Deduplicate existing tags before appending to avoid accumulation of duplicates
  const deduped = [...new Set(current.map(t => t.trim()).filter(Boolean))];
  const newTags = [...deduped, tag].join(', ');
  await shopifyAdminFetch(`/customers/${customerId}.json`, {
    method: 'PUT',
    body: JSON.stringify({ customer: { id: customerId, tags: newTags } }),
  });
  console.log(`[Shopify] Tag '${tag}' added to customer ${customerId}`);
}

// Remove a specific tag from a customer
export async function removeTag(customerId, tag) {
  const { customer } = await shopifyAdminFetch(`/customers/${customerId}.json`);
  const current = (customer?.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  const filtered = current.filter(t => t.toLowerCase() !== tag.toLowerCase());
  if (filtered.length === current.length) return; // tag wasn't there
  await shopifyAdminFetch(`/customers/${customerId}.json`, {
    method: 'PUT',
    body: JSON.stringify({ customer: { id: customerId, tags: filtered.join(', ') } }),
  });
  console.log(`[Shopify] Tag '${tag}' removed from customer ${customerId}`);
}

// Get a single customer's full data (tags, phone, company, metafields)
export async function getCustomer(customerId) {
  const { customer } = await shopifyAdminFetch(`/customers/${customerId}.json`);
  return customer;
}

// Update customer profile fields (phone, company=ID, address etc.)
export async function updateCustomerProfile(customerId, fields) {
  console.log('[Shopify] Updating profile for customer:', customerId);
  const data = await shopifyAdminFetch(`/customers/${customerId}.json`, {
    method: 'PUT',
    body: JSON.stringify({ customer: { id: customerId, ...fields } }),
  });
  console.log('[Shopify] Profile updated');
  return data.customer;
}

// Update customer name + shipping address name to match the ID document
// Called after successful VeriDoc verification
export async function syncNameFromDocument(customerId, firstName, lastName) {
  if (!firstName && !lastName) return;
  const first = (firstName || '').trim();
  const last  = (lastName  || '').trim();
  if (!first && !last) return;

  console.log('[Shopify] Syncing name from document for customer:', customerId, '|', first, last);
  try {
    // 1. Update account name
    const updated = await shopifyAdminFetch(`/customers/${customerId}.json`, {
      method: 'PUT',
      body: JSON.stringify({
        customer: {
          id: customerId,
          ...(first && { first_name: first }),
          ...(last  && { last_name:  last  }),
        },
      }),
    });

    // 2. Update default address name if it exists
    const addressId = updated?.customer?.default_address?.id;
    if (addressId) {
      await shopifyAdminFetch(`/customers/${customerId}/addresses/${addressId}.json`, {
        method: 'PUT',
        body: JSON.stringify({
          address: {
            ...(first && { first_name: first }),
            ...(last  && { last_name:  last  }),
          },
        }),
      }).catch(e => console.warn('[Shopify] Address name sync failed (non-critical):', e.message));
    }

    console.log('[Shopify] Name synced from document:', first, last);
  } catch (e) {
    console.error('[Shopify] syncNameFromDocument failed:', e.message);
  }
}

// Extract first/last name from a VeriDocID results payload
// VeriDocID can return names in several fields depending on document type
export function extractNameFromVeriDocResults(results) {
  if (!results) return { firstName: null, lastName: null };

  // Priority order of known VeriDocID name fields
  const d = results.documentData || results.document_data || results;

  const firstName =
    d.firstName   || d.first_name   ||
    d.Names       || d.names        ||
    d.givenName   || d.given_name   ||
    d.primerNombre|| d.nombre       ||
    results.firstName || results.first_name || null;

  const lastName =
    d.lastName    || d.last_name    ||
    d.LastNames   || d.lastNames    || d.last_names ||
    d.Surnames    || d.surnames     ||
    d.primerApellido || d.apellido  ||
    results.lastName || results.last_name || null;

  // Some providers return a single fullName — split on first space
  if (!firstName && !lastName) {
    const full = d.fullName || d.full_name || d.name || results.fullName || results.name;
    if (full && typeof full === 'string') {
      const parts = full.trim().split(/\s+/);
      return { firstName: parts[0] || null, lastName: parts.slice(1).join(' ') || null };
    }
  }

  return {
    firstName: typeof firstName === 'string' ? firstName.trim() : null,
    lastName:  typeof lastName  === 'string' ? lastName.trim()  : null,
  };
}

// Set a metafield on a customer
export async function setCustomerMetafield(customerId, key, value) {
  return shopifyAdminFetch(`/customers/${customerId}/metafields.json`, {
    method: 'POST',
    body: JSON.stringify({
      metafield: {
        namespace: METAFIELD_NAMESPACE,
        key,
        value: String(value),
        type: 'single_line_text_field',
      },
    }),
  });
}

// Get a specific metafield value for a customer (uses GraphQL — bypasses REST ownership restriction)
export async function getCustomerMetafield(customerId, key) {
  try {
    const gid = `gid://shopify/Customer/${customerId}`;
    const query = `{
      customer(id: "${gid}") {
        metafield(namespace: "${METAFIELD_NAMESPACE}", key: "${key}") {
          value
        }
      }
    }`;
    const data = await shopifyGraphQL(query);
    return data?.customer?.metafield?.value || null;
  } catch { return null; }
}

// Add a note to a customer (appends, doesn't overwrite existing note)
export async function addCustomerNote(customerId, noteText) {
  console.log('[Shopify] Adding note to customer:', customerId);
  const { customer } = await shopifyAdminFetch(`/customers/${customerId}.json`);
  const existing = customer?.note || '';
  const newNote = existing ? `${existing}\n${noteText}` : noteText;
  await shopifyAdminFetch(`/customers/${customerId}.json`, {
    method: 'PUT',
    body: JSON.stringify({ customer: { id: customerId, note: newNote } }),
  });
  console.log('[Shopify] Note added');
}

// Check if a customer profile is complete (has phone + company/ID)
export function isProfileComplete(customer) {
  const company = customer?.company || customer?.default_address?.company;
  return !!(customer?.phone && company);
}

// Check if all 3 conditions for full approval are met:
// 1. Has 'Verified' tag (VeriDoc passed)
// 2. Profile complete (phone + company)
// 3. Consent sent (we sent the Adobe link — best proxy without Adobe API)
export async function checkFullApproval(customerId) {
  try {
    const customer = await getCustomer(customerId);
    const tags = (customer?.tags || '').split(',').map(t => t.trim().toLowerCase());
    const hasVerified = tags.includes('verified');
    const profileComplete = isProfileComplete(customer);
    // Check metafield for consent sent
    const consentSent = await getCustomerMetafield(customerId, METAFIELD_CONSENT_SENT);
    return { hasVerified, profileComplete, consentSent: consentSent === 'true', customer };
  } catch (err) {
    console.error('[Shopify] checkFullApproval error:', err.message);
    return { hasVerified: false, profileComplete: false, consentSent: false, customer: null };
  }
}

// Main entry point: Mark a customer as verified
// Number assignment is serialized via _numberLockChain to prevent race conditions.
export async function markCustomerVerified(customerId) {
  console.log('[Shopify] Marking customer', customerId, 'as verified');

  // Passing VeriDoc = full verification: drop the restrictive 'Solo Hongos' tag
  // (the theme gate limits 'Solo Hongos' customers to hongos-only carts).
  await removeTag(customerId, 'Solo Hongos').catch(() => {});

  // Step 0: Check if already has a verified_number — do not assign a new one
  // This check runs OUTSIDE the lock (fast path)
  try {
    const existing = await getCustomerMetafield(customerId, 'verified_number');
    if (existing) {
      console.log('[Shopify] Customer', customerId, 'already has verified_number:', existing, '— skipping duplicate assignment');
      await addVerifiedTag(customerId).catch(() => {});
      try {
        const customerData = await shopifyAdminFetch(`/customers/${customerId}.json?fields=id,company,default_address,note,tags`)
          .then(r => r.customer).catch(() => null);
        const existingTags = (customerData?.tags || '').split(',').map(t => t.trim());
        const currentNote = customerData?.note || '';
        if (!existingTags.includes('Solo Hongos') && !currentNote.includes('Verified Number:')) {
          const idNumber = customerData?.company ||
            customerData?.default_address?.company ||
            (await getCustomerMetafield(customerId, 'id_number').catch(() => null)) ||
            'N/A';
          const noteText = `CC ${idNumber} - Verified Number: ${existing} - Verified Automatically by Motas`;
          await addCustomerNote(customerId, noteText);
        }
      } catch (noteErr) {
        console.warn('[Shopify] Could not update note on re-verify:', noteErr.message);
      }
      return { verifiedNumber: existing, customerId };
    }
  } catch (e) {
    console.warn('[Shopify] Could not check existing verified_number:', e.message);
  }

  // Steps 1-3 run inside a serial lock — only one customer gets a number at a time.
  // This prevents two concurrent verifications from reading the same max and
  // assigning the same number (the root cause of duplicates).
  let verifiedNumber;
  const result = await new Promise((resolve, reject) => {
    _numberLockChain = _numberLockChain.then(async () => {
      try {
        // Step 0b: Re-check inside lock in case a concurrent call just wrote a number
        const doubleCheck = await getCustomerMetafield(customerId, 'verified_number').catch(() => null);
        if (doubleCheck) {
          console.log('[Shopify] Customer', customerId, 'got a number from concurrent call:', doubleCheck);
          resolve({ verifiedNumber: doubleCheck, customerId });
          return;
        }

        // Step 1: Get next sequential number
        verifiedNumber = await getNextVerifiedNumber();

        // Step 2: Write metafield IMMEDIATELY. The metafield is unique, so if the number is
        // already taken by a customer we didn't scan (e.g. support removed their tags),
        // bump and retry instead of failing the verification.
        for (let attempt = 0; ; attempt++) {
          try {
            await setVerifiedNumber(customerId, verifiedNumber);
            break;
          } catch (e) {
            if (attempt < 200 && /already assigned|unique/i.test(e.message)) {
              console.warn('[Shopify] verified_number', verifiedNumber, 'taken — trying', verifiedNumber + 1);
              verifiedNumber += 1;
              continue;
            }
            throw e;
          }
        }
        console.log('[Shopify] Verified number', verifiedNumber, 'locked in for customer', customerId);

        resolve({ verifiedNumber, customerId });
      } catch (err) {
        reject(err);
      }
    });
  });

  verifiedNumber = result.verifiedNumber;

  // Step 3: Add "Verified" tag (outside the lock — doesn't affect number assignment)
  try {
    await addVerifiedTag(customerId);
  } catch (error) {
    console.error('[Shopify] Failed to add Verified tag:', error.message);
  }

  // Step 4: Add verification note
  // Skip for Solo Hongos customers
  try {
    const customer = await shopifyAdminFetch(`/customers/${customerId}.json?fields=id,company,default_address,tags`)
      .then(r => r.customer).catch(() => null);

    const tags = (customer?.tags || '').split(',').map(t => t.trim());
    if (tags.includes('Solo Hongos')) {
      console.log('[Shopify] Solo Hongos customer — skipping verification note');
    } else {
      const idNumber = customer?.company ||
        customer?.default_address?.company ||
        (await getCustomerMetafield(customerId, 'id_number').catch(() => null)) ||
        'N/A';
      console.log('[Shopify] ID number for note:', idNumber);
      const noteText = `CC ${idNumber} - Verified Number: ${verifiedNumber} - Verified Automatically by Motas`;
      await addCustomerNote(customerId, noteText);
    }
  } catch (error) {
    console.error('[Shopify] Failed to add verification note:', error.message);
  }

  return { verifiedNumber, customerId };
}
