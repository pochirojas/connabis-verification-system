// routes/register.js — Custom registration form (AR replacement)
// Accessible at /register — AR stays untouched until this is approved
import express from 'express';
import { logEvent } from '../services/logger.js';
import { addTag, addVerifiedTag, setCustomerMetafield, createCustomer, shopifyAdminFetch } from '../services/shopify.js';
import { syncBirthdayToBloyInBackground } from '../services/bloy.js';
import { startVerificationFlow } from './shopify.js';
import { sendVerificationEmail } from '../services/email.js';

const router = express.Router();

// ─── Auto-detect Shopify customer accounts version ──────────────────────────
// Legacy: /account/login renders the theme (200). New customer accounts: 302 → shopify.com/authentication/...
// Cached 5 min so the switch in Shopify admin takes effect without a redeploy.
let _acctMode = { value: 'classic', at: 0 };
export async function storeUsesNewAccounts() {
  if (Date.now() - _acctMode.at < 5 * 60 * 1000) return _acctMode.value === 'new';
  try {
    const r = await fetch('https://connabis.com.co/account/login', { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 ConnabisVerification' } });
    const loc = r.headers.get('location') || '';
    // New accounts redirect off the theme (e.g. iniciarsesion.connabis.com.co/..., shopify.com/<id>/account, /customer_authentication/...)
    const isNew = r.status >= 300 && r.status < 400 && !!loc && !/^(https?:\/\/(www\.)?connabis\.com\.co)?\/(account|password|challenge)/i.test(loc);
    _acctMode = { value: isNew ? 'new' : 'classic', at: Date.now() };
    console.log('[Register] customer accounts mode:', _acctMode.value, r.status, loc.slice(0, 80));
  } catch (e) {
    console.error('[Register] accounts mode detection failed:', e.message);
    _acctMode.at = Date.now() - 4 * 60 * 1000; // retry in ~1 min, keep last value
  }
  return _acctMode.value === 'new';
}
storeUsesNewAccounts();

// Parse form bodies for this router (belt-and-suspenders in case global middleware hasn't run)
router.use(express.urlencoded({ extended: true }));

// ─── GET /register — Show the form ───────────────────────────────────────────
router.get('/', async (req, res) => {
  const error = req.query.error || null;
  const mode = (req.query.mode === 'new' || await storeUsesNewAccounts()) ? 'new' : 'classic';
  res.send(registerPage({ error, mode }));
});

// ─── POST /register — Handle submission ──────────────────────────────────────
router.post('/', async (req, res) => {
  const {
    first_name, last_name, email, password, password_confirm,
    phone, id_type: id_type_raw, id_type_otro,
    id_number, birth_date, purchase_intent,
    address, address2, city, province, zip,
    privacy_policy
  } = req.body;
  // mode=new → Shopify "new customer accounts" (passwordless, one-time code). No password collected.
  const isNewAccounts = req.body.mode === 'new' || await storeUsesNewAccounts();

  // Resolve "Otro" to the custom text value
  const id_type = id_type_raw === 'OTRO' ? (id_type_otro?.trim() || 'OTRO') : id_type_raw;

  // Normalize phone: strip whitespace/dashes, prepend +57 if not already international
  const normalizePhone = (p = '') => {
    let d = p.replace(/[\s\-().]/g, '');
    if (!d.startsWith('+')) d = '+57' + d.replace(/^0+/, '').replace(/^57/, '');
    return d;
  };
  const normalizedPhone = normalizePhone(phone);

  // Basic server-side validation — list missing fields explicitly
  const missing = [];
  if (!first_name?.trim()) missing.push('Nombre');
  if (!last_name?.trim()) missing.push('Apellido');
  if (!email?.trim()) missing.push('Correo');
  if (!isNewAccounts && !password) missing.push('Contraseña');
  if (!id_type_raw) missing.push('Tipo de documento');
  if (id_type_raw === 'OTRO' && !id_type_otro?.trim()) missing.push('Especifica el tipo de documento');
  if (!id_number?.trim()) missing.push('Número de documento');
  if (!birth_date) missing.push('Fecha de nacimiento');
  if (!normalizedPhone || normalizedPhone === '+57') missing.push('Celular');
  if (!address?.trim()) missing.push('Dirección');
  if (!city?.trim()) missing.push('Ciudad');
  if (!province) missing.push('Departamento');
  if (!privacy_policy) missing.push('Política de privacidad');

  if (missing.length > 0) {
    return res.send(registerPage({ error: `Por favor completa los siguientes campos: ${missing.join(', ')}.`, prefill: req.body }));
  }

  if (!isNewAccounts && password.length < 8) {
    return res.send(registerPage({ error: 'La contraseña debe tener al menos 8 caracteres.', prefill: req.body }));
  }

  if (!isNewAccounts && password !== password_confirm) {
    return res.send(registerPage({ error: 'Las contraseñas no coinciden.', prefill: req.body }));
  }

  // Age check (must be 18+)
  const dob = new Date(birth_date);
  const age = Math.floor((Date.now() - dob.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
  if (isNaN(age) || age < 18) {
    return res.send(registerPage({ error: 'Debes tener al menos 18 años para registrarte.', prefill: req.body }));
  }

  const isHongosOnly = (purchase_intent || '').toLowerCase().includes('hongos');

  try {
    // Create customer in Shopify
    // Tags are set AT CREATION so the customers/create webhook already sees them
    // (prevents the webhook from sending the VeriDoc email to Solo Hongos customers)
    const data = await createCustomer({
      first_name: first_name.trim(),
      last_name: last_name.trim(),
      email: email.trim().toLowerCase(),
      ...(isNewAccounts ? {} : { password, password_confirmation: password }),
      phone: normalizedPhone,
      company: id_number.trim(), // customer-level
      tags: isHongosOnly ? 'Verified, Solo Hongos' : 'Not Verified',
      verified_email: true,
      send_email_welcome: false,
      addresses: [{
        company: id_number.trim(), // default_address.company — where Shopify/AR actually reads it
        first_name: first_name.trim(),
        last_name: last_name.trim(),
        phone: normalizedPhone,
        address1: address.trim(),
        address2: address2?.trim() || '',
        city: city.trim(),
        province: province.trim(),
        zip: zip?.trim() || '',
        country: 'Colombia',
        country_code: 'CO'
      }]
    });

    // Shopify 422 validation errors
    if (data.errors) {
      let msg;
      if (data.errors.email?.[0]?.includes('taken')) {
        msg = 'Ya existe una cuenta con ese correo electrónico. <a href="https://connabis.com.co/account/login" target="_top">Inicia sesión aquí</a>.';
      } else if (data.errors.phone?.[0]?.includes('taken')) {
        msg = 'Ese número de celular ya está registrado en otra cuenta. Si ya tienes cuenta <a href="https://connabis.com.co/account/login" target="_top">inicia sesión aquí</a>, o usa un número diferente.';
      } else if (data.errors.phone?.[0]?.includes('invalid')) {
        msg = 'El formato del número de celular no es válido. Verifica e intenta de nuevo.';
      } else {
        msg = 'Error al crear la cuenta: ' + JSON.stringify(data.errors);
      }
      return res.send(registerPage({ error: msg, prefill: req.body }));
    }

    const customer = data.customer;
    const id = String(customer.id);

    // Store extra fields as metafields
    await Promise.allSettled([
      setCustomerMetafield(id, 'id_type', id_type),
      setCustomerMetafield(id, 'birth_date', birth_date),
      setCustomerMetafield(id, 'purchase_intent', purchase_intent || 'No especificado'),
    ]);
    // Send the birthday to BLOY too, so the birthday ConnaPoints arrive (runs in background)
    syncBirthdayToBloyInBackground(id, birth_date);

    logEvent({ type: 'webhook', status: 'ok', detail: 'New customer registered via custom form', customerId: id, email: customer.email });

    if (isHongosOnly) {
      // ── HONGOS-ONLY FLOW ──────────────────────────────────────────────────
      // Tags 'Verified, Solo Hongos' were set at creation. No VeriDoc email, no note.
      console.log('[Register] Hongos-only customer created with Verified + Solo Hongos:', id);
      logEvent({ type: 'webhook', status: 'ok', detail: 'Hongos-only customer — Verified + Solo Hongos at creation (no VeriDoc email)', customerId: id, email: customer.email });
    }

    // Auto-login: submit Shopify's classic login form at top level so the customer
    // lands on the store already signed in (instead of an empty login page).
    const returnUrl = isHongosOnly ? '/account' : '/pages/verificacion-requerida';
    if (isNewAccounts) {
      res.send(newAccountsDonePage({ email: customer.email, returnUrl }));
    } else {
      res.send(autoLoginPage({ email: customer.email, password, returnUrl }));
    }

  } catch (err) {
    console.error('[Register] Error:', err.message);
    logEvent({ type: 'error', status: 'error', detail: `Registration failed: ${err.message}`, email });

    let userMsg = 'Error inesperado. Por favor intenta de nuevo en unos momentos.';
    if (err.message.includes('phone') && err.message.includes('taken')) {
      userMsg = 'Ese número de celular ya está registrado en otra cuenta. Si ya tienes cuenta <a href="https://connabis.com.co/account/login" target="_top">inicia sesión aquí</a>, o usa un número diferente.';
    } else if (err.message.includes('email') && err.message.includes('taken')) {
      userMsg = 'Ya existe una cuenta con ese correo electrónico. <a href="https://connabis.com.co/account/login" target="_top">Inicia sesión aquí</a> o usa "¿Olvidaste tu contraseña?" si no la recuerdas.';
      if (isNewAccounts) {
        userMsg = 'Ya existe una cuenta con ese correo. <a href="https://connabis.com.co/account/login" target="_top">Inicia sesión aquí</a> con tu correo: te enviaremos un código de 6 dígitos (no necesitas contraseña).';
      }
      // Accounts created by Google / BLOY / checkout have NO password (state=disabled):
      // they can't log in and can't re-register. Send Shopify's activation email so they can set one.
      try {
        const cleanEmail = (email || '').trim().toLowerCase();
        const found = await shopifyAdminFetch(`/customers/search.json?query=${encodeURIComponent('email:' + cleanEmail)}&fields=id,email,state`);
        const existing = (found?.customers || []).find(c => (c.email || '').toLowerCase() === cleanEmail);
        if (!isNewAccounts && existing && existing.state !== 'enabled') {
          await shopifyAdminFetch(`/customers/${existing.id}/send_invite.json`, { method: 'POST', body: JSON.stringify({ customer_invite: {} }) });
          logEvent({ type: 'email', status: 'ok', detail: `Activation invite sent (existing account state=${existing.state})`, customerId: existing.id, email: cleanEmail });
          userMsg = `Ya existe una cuenta con <strong>${escHtml(cleanEmail)}</strong>, pero todavía no tiene contraseña (se creó con Google o en una compra). Te acabamos de enviar un correo para <strong>activarla y crear tu contraseña</strong>. Revisa también spam. Si te registraste con Google, también puedes entrar con el botón de Google en <a href="https://connabis.com.co/account/login" target="_top">Iniciar sesión</a>.`;
        }
      } catch (inviteErr) {
        console.error('[Register] Activation invite failed:', inviteErr.message);
      }
    } else if (err.message.includes('404')) {
      userMsg = 'Error de conexión con el servidor. Por favor espera unos segundos e intenta de nuevo.';
    }
    res.send(registerPage({ error: userMsg, prefill: req.body }));
  }
});

// ─── GET /register/success ────────────────────────────────────────────────────
router.get('/success', (req, res) => {
  res.send(successPage());
});

// New customer accounts: no password → send them to Shopify's code login
function newAccountsDonePage({ email, returnUrl }) {
  const loginUrl = 'https://connabis.com.co/account/login?return_url=' + encodeURIComponent(returnUrl);
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font-family:'Segoe UI',sans-serif;text-align:center;padding:40px 20px;color:#222">
  <h2 style="color:#32965d">¡Cuenta creada!</h2>
  <p>Ahora inicia sesión con <strong>${escHtml(email)}</strong>.<br>Te enviaremos un código de 6 dígitos a tu correo (no necesitas contraseña).</p>
  <p><a href="${loginUrl}" target="_top" style="display:inline-block;background:#32965d;color:#fff;padding:14px 28px;border-radius:50px;text-decoration:none;font-weight:600">Iniciar sesión</a></p>
  <script>setTimeout(function(){ window.top.location.href = ${JSON.stringify(loginUrl)}; }, 3000);<\/script>
</body></html>`;
}

// Auto-login page: POSTs credentials to Shopify /account/login in the top window
function autoLoginPage({ email, password, returnUrl }) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head>
<body style="font-family:sans-serif;text-align:center;padding:40px;color:#333">
  <p>Cuenta creada. Iniciando sesión…</p>
  <form id="f" method="post" action="https://connabis.com.co/account/login" target="_top" accept-charset="UTF-8">
    <input type="hidden" name="form_type" value="customer_login">
    <input type="hidden" name="utf8" value="✓">
    <input type="hidden" name="customer[email]" value="${escHtml(email)}">
    <input type="hidden" name="customer[password]" value="${escHtml(password)}">
    <input type="hidden" name="return_url" value="${escHtml(returnUrl)}">
    <noscript><button type="submit">Continuar</button></noscript>
  </form>
  <script>document.getElementById('f').submit();<\/script>
</body></html>`;
}

// ─── HTML ─────────────────────────────────────────────────────────────────────
function registerPage({ error = null, prefill = {}, mode = null } = {}) {
  mode = mode || (prefill.mode === 'new' ? 'new' : 'classic');
  const v = (field) => prefill[field] ? `value="${escHtml(prefill[field])}"` : '';
  const sel = (field, val) => prefill[field] === val ? 'selected' : '';

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Crear Cuenta - Connabis</title>
  <style>
    /* Reset iframe document — only affects this iframe, never leaks to parent */
    html, body { margin: 0; padding: 0; overflow-x: hidden; }

    /* Scoped to #cnreg — no styles leak into parent Shopify page */
    #cnreg, #cnreg *, #cnreg *::before, #cnreg *::after { box-sizing: border-box; }

    #cnreg {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      width: 100%; max-width: 680px; margin: 0 auto; padding: 32px 24px 60px;
    }

    #cnreg .card { background: transparent; border: none; overflow: visible; }

    #cnreg .card-body { padding: 0; }

    #cnreg .intro {
      text-align: center; margin-bottom: 28px;
      padding-bottom: 24px; border-bottom: 1px solid #f0f0f0;
    }
    #cnreg .intro h2 {
      font-size: 22px; font-weight: 800; color: #111;
      margin-bottom: 12px; line-height: 1.3;
    }
    #cnreg .intro p { font-size: 14px; color: #555; line-height: 1.7; }

    #cnreg .error-box {
      background: #fdf0f0; border: 1px solid #f5c6c6; border-radius: 4px;
      padding: 12px 16px; margin-bottom: 24px;
      font-size: 14px; color: #c0392b; line-height: 1.5;
    }
    #cnreg .error-box a { color: #c0392b; }

    #cnreg .section-title {
      font-size: 11px; font-weight: 700; color: #2d6a4f;
      text-transform: uppercase; letter-spacing: 1px;
      margin: 28px 0 16px; padding-bottom: 8px;
      border-bottom: 2px solid #e8f5e9; display: block;
    }
    #cnreg .section-title:first-of-type { margin-top: 0; }

    #cnreg .field { margin-bottom: 18px; }

    #cnreg label {
      display: block; font-size: 12px; font-weight: 700; color: #444;
      text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 7px;
    }
    #cnreg .req { color: #c0392b; margin-left: 1px; }
    #cnreg .opt { color: #aaa; font-weight: 400; text-transform: none; font-size: 11px; letter-spacing: 0; }

    #cnreg input[type="text"],
    #cnreg input[type="email"],
    #cnreg input[type="password"],
    #cnreg input[type="tel"],
    #cnreg input[type="date"],
    #cnreg select {
      width: 100%; padding: 12px 14px; border: 1px solid #d5d5d5;
      border-radius: 4px; font-size: 15px; color: #111; background: #fff;
      -webkit-appearance: none; appearance: none;
      transition: border-color 0.15s, box-shadow 0.15s;
      line-height: 1.4;
    }
    #cnreg input:focus, #cnreg select:focus {
      outline: none; border-color: #2d6a4f;
      box-shadow: 0 0 0 3px rgba(45,106,79,0.1);
    }
    #cnreg input[type="date"] { color: #111; }

    #cnreg .select-wrap { position: relative; }
    #cnreg .select-wrap::after {
      content: ''; position: absolute; right: 14px; top: 50%;
      transform: translateY(-50%); width: 0; height: 0;
      border-left: 5px solid transparent; border-right: 5px solid transparent;
      border-top: 6px solid #888; pointer-events: none;
    }

    #cnreg .row { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    @media (max-width: 480px) { #cnreg .row { grid-template-columns: 1fr; } }

    #cnreg .hint { font-size: 11px; color: #999; margin-top: 5px; }

    #cnreg .pwd-wrap { position: relative; }
    #cnreg .pwd-toggle {
      position: absolute; right: 12px; top: 50%; transform: translateY(-50%);
      background: none; border: none; cursor: pointer; color: #888;
      font-size: 13px; padding: 4px;
    }

    #cnreg .checkbox-wrap {
      display: flex; align-items: flex-start; gap: 12px;
      padding: 14px; background: #f9f9f9; border: 1px solid #e8e8e8;
      border-radius: 4px; cursor: pointer;
    }
    #cnreg .checkbox-wrap input[type="checkbox"] {
      width: 18px; height: 18px; min-width: 18px; margin-top: 1px;
      accent-color: #2d6a4f; cursor: pointer;
    }
    #cnreg .checkbox-wrap label {
      font-size: 13px; font-weight: 400; color: #444;
      text-transform: none; letter-spacing: 0; cursor: pointer; margin: 0;
    }
    #cnreg .checkbox-wrap a { color: #2d6a4f; }

    #cnreg .submit-btn {
      width: 100%; background: #2d6a4f; color: #fff; border: none;
      padding: 15px; border-radius: 50px; font-size: 15px; font-weight: 700;
      letter-spacing: 0.3px; cursor: pointer; margin-top: 24px;
      transition: background 0.2s;
    }
    #cnreg .submit-btn:hover { background: #1b4332; }
    #cnreg .submit-btn:disabled { background: #aaa; cursor: not-allowed; }

    #cnreg .login-link {
      text-align: center; font-size: 13px; color: #888; margin-top: 20px;
    }
    #cnreg .login-link a { color: #2d6a4f; font-weight: 600; text-decoration: none; }

    #cnreg .privacy {
      text-align: center; font-size: 12px; color: #aaa;
      margin-top: 16px; line-height: 1.6;
    }
  </style>
</head>
<body>

  <div id="cnreg">
    <div class="card">
      <div class="card-body">

        <div class="intro">
          <h2>¡Vuélvete miembro Connábico!</h2>
          <p>
            Si deseas comprar <strong>exclusivamente hongos medicinales,</strong> NO requerimos
            una foto de tu documento, pero sí es necesario que completes tu información en el
            siguiente formulario.
          </p>
        </div>

        ${error ? `<div class="error-box">${error}</div>` : ''}

        <form method="POST" action="https://connabis-verification-system.onrender.com/register" autocomplete="on" id="regForm" target="_top">
          ${mode === 'new' ? `<input type="hidden" name="mode" value="new">
          <script>document.addEventListener('DOMContentLoaded',function(){document.querySelectorAll('#pwdInput,#pwdConfirm').forEach(function(i){i.required=false;i.removeAttribute('minlength');var f=i.closest('.field');if(f)f.style.display='none';});});<\/script>` : ''}

          <p class="section-title">Información Personal</p>

          <div class="row">
            <div class="field">
              <label>Nombre <span class="req">*</span></label>
              <input type="text" name="first_name" placeholder="Juan" required
                     autocomplete="given-name" ${v('first_name')}>
            </div>
            <div class="field">
              <label>Apellido <span class="req">*</span></label>
              <input type="text" name="last_name" placeholder="Pérez" required
                     autocomplete="family-name" ${v('last_name')}>
            </div>
          </div>

          <div class="field">
            <label>Correo Electrónico <span class="req">*</span></label>
            <input type="email" name="email" placeholder="juan@correo.com" required
                   autocomplete="email" inputmode="email" ${v('email')}>
          </div>

          <div class="field">
            <label>Contraseña <span class="req">*</span></label>
            <div class="pwd-wrap">
              <input type="password" name="password" id="pwdInput"
                     placeholder="Mínimo 8 caracteres" required
                     autocomplete="new-password" minlength="8">
              <button type="button" class="pwd-toggle" onclick="togglePwd('pwdInput')" aria-label="Mostrar contraseña">
                👁
              </button>
            </div>
            <p class="hint">Mínimo 8 caracteres</p>
          </div>

          <div class="field">
            <label>Volver a Introducir Contraseña <span class="req">*</span></label>
            <div class="pwd-wrap">
              <input type="password" name="password_confirm" id="pwdConfirm"
                     placeholder="Repite tu contraseña" required
                     autocomplete="new-password" minlength="8">
              <button type="button" class="pwd-toggle" onclick="togglePwd('pwdConfirm')" aria-label="Mostrar contraseña">
                👁
              </button>
            </div>
          </div>

          <div class="field">
            <label>Fecha de Nacimiento <span class="req">*</span></label>
            <input type="date" name="birth_date" required
                   max="${new Date(Date.now() - 18*365.25*24*60*60*1000).toISOString().split('T')[0]}"
                   min="1900-01-01" ${v('birth_date')}>
            <p class="hint">Debes tener 18 años o más</p>
          </div>

          <p class="section-title">Documento de Identidad</p>

          <div class="row">
            <div class="field">
              <label>Tipo de Doc. <span class="req">*</span></label>
              <div class="select-wrap">
                <select name="id_type" required id="id_type_select"
                  onchange="document.getElementById('id_type_otro_wrap').style.display=this.value==='OTRO'?'block':'none';document.getElementById('id_type_otro_input').required=this.value==='OTRO';">
                  <option value="">Seleccionar</option>
                  <option value="CC" ${sel('id_type','CC')}>C.C. — Cédula Ciudadanía</option>
                  <option value="CE" ${sel('id_type','CE')}>C.E. — Cédula Extranjería</option>
                  <option value="PA" ${sel('id_type','PA')}>PA — Pasaporte</option>
                  <option value="OTRO" ${sel('id_type','OTRO')}>Otro</option>
                </select>
                <div id="id_type_otro_wrap" style="display:${prefill?.id_type==='OTRO'?'block':'none'};margin-top:0.6rem;">
                  <input type="text" id="id_type_otro_input" name="id_type_otro" placeholder="Especifica el tipo de documento"
                    value="${prefill?.id_type_otro||''}"
                    ${prefill?.id_type==='OTRO'?'required':''}
                    style="width:100%;box-sizing:border-box;">
                </div>
              </div>
            </div>
            <div class="field">
              <label>Número de Doc. <span class="req">*</span></label>
              <input type="text" name="id_number" placeholder="Ej: 1005289529"
                     required pattern="[0-9A-Za-z\\-]+" minlength="5"
                     inputmode="numeric" ${v('id_number')}>
              <p class="hint">Sin puntos ni espacios</p>
            </div>
          </div>

          <p class="section-title">Contacto</p>

          <div class="field">
            <label>Celular <span class="req">*</span></label>
            <div style="display:flex;gap:0;">
              <span style="display:flex;align-items:center;padding:12px 14px;background:#f0f0f0;
                           border:1px solid #d5d5d5;border-right:none;border-radius:4px 0 0 4px;
                           font-size:15px;color:#444;white-space:nowrap;font-weight:600;">+57</span>
              <input type="tel" name="phone" id="phoneInput"
                     placeholder="300 123 4567"
                     required autocomplete="tel"
                     inputmode="numeric"
                     style="border-radius:0 4px 4px 0;flex:1;"
                     ${v('phone')}>
            </div>
            <p class="hint">Solo dígitos, sin el código de país</p>
          </div>

          <div class="field">
            <label>Dirección <span class="req">*</span></label>
            <input type="text" name="address" placeholder="Calle 123 # 45-67"
                   required autocomplete="address-line1" ${v('address')}>
          </div>

          <div class="field">
            <label>Apartamento, Casa, Oficina <span class="opt">(opcional)</span></label>
            <input type="text" name="address2" placeholder="Apto 301, Casa 5, etc."
                   autocomplete="address-line2" ${v('address2')}>
          </div>

          <div class="row">
            <div class="field">
              <label>Ciudad <span class="req">*</span></label>
              <input type="text" name="city" placeholder="Bogotá"
                     required autocomplete="address-level2" ${v('city')}>
            </div>
            <div class="field">
              <label>Código Postal <span class="opt">(opcional)</span></label>
              <input type="text" name="zip" placeholder="Ej: 110111"
                     maxlength="10" inputmode="numeric" ${v('zip')}>
            </div>
          </div>

          <div class="field">
            <label>Departamento <span class="req">*</span></label>
            <div class="select-wrap">
              <select name="province" required>
                <option value="">Seleccionar</option>
                ${['Amazonas','Antioquia','Arauca','Atlántico','Bolívar','Boyacá','Caldas','Caquetá','Casanare','Cauca','Cesar','Chocó','Córdoba','Cundinamarca','Guainía','Guaviare','Huila','La Guajira','Magdalena','Meta','Nariño','Norte de Santander','Putumayo','Quindío','Risaralda','San Andrés y Providencia','Santander','Sucre','Tolima','Valle del Cauca','Vaupés','Vichada','Bogotá D.C.'].map(d => `<option value="${d}" ${sel('province', d)}>${d}</option>`).join('')}
              </select>
            </div>
          </div>

          <p class="section-title">Tu Interés</p>

          <div class="field">
            <label>¿Qué productos te interesan? <span class="req">*</span></label>
            <div class="select-wrap">
              <select name="purchase_intent" required>
                <option value="">Seleccionar</option>
                <option value="Adquirir todos los productos" ${sel('purchase_intent','Adquirir todos los productos')}>
                  Todos los productos (cannábicos + hongos)
                </option>
                <option value="Adquirir exclusivamente hongos" ${sel('purchase_intent','Adquirir exclusivamente hongos')}>
                  Solo hongos funcionales
                </option>
              </select>
            </div>
          </div>

          <p class="section-title">Términos y Condiciones</p>

          <div class="field">
            <label class="checkbox-wrap">
              <input type="checkbox" name="privacy_policy" value="true" required>
              <span>He leído y acepto la
                <a href="https://connabis.com.co/policies/privacy-policy" target="_blank">Política de Privacidad</a>
                y los
                <a href="https://connabis.com.co/policies/terms-of-service" target="_blank">Términos de Servicio</a>
                de Connabis. Confirmo que tengo 18 años o más.
              </span>
            </label>
          </div>

          <button type="submit" class="submit-btn" id="submitBtn">
            Crear Cuenta
          </button>

        </form>

        <p class="login-link">
          ¿Ya tienes cuenta? <a href="https://connabis.com.co/account/login" target="_top">Inicia sesión aquí</a>
        </p>

        <p class="privacy">
          Tu información está protegida y solo se usa para verificar tu membresía.
        </p>
      </div>
    </div>
  </div><!-- #cnreg -->

  <script>
    function togglePwd(id) {
      const input = document.getElementById(id);
      input.type = input.type === 'password' ? 'text' : 'password';
    }

    // Prevent double submit
    document.getElementById('regForm').addEventListener('submit', function() {
      const btn = document.getElementById('submitBtn');
      btn.disabled = true;
      btn.textContent = 'Creando cuenta...';
    });

    // Send height to parent iframe so Shopify page resizes correctly
    function sendHeight() {
      const h = document.body.scrollHeight;
      if (window.parent !== window) {
        window.parent.postMessage({ height: h }, 'https://connabis.com.co');
      }
    }
    sendHeight();
    new ResizeObserver(sendHeight).observe(document.body);
  </script>

</body>
</html>`;
}

function successPage() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>¡Cuenta Creada! - Connabis</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
      background: #f7f7f7; min-height: 100vh; display: flex; flex-direction: column; align-items: center; }
    .site-header { width: 100%; background: #fff; border-bottom: 1px solid #e8e8e8;
      padding: 16px 20px; text-align: center; }
    .site-header img { height: 70px; width: auto; }
    .page-wrap { width: 100%; max-width: 520px; padding: 48px 16px 60px;
      display: flex; align-items: flex-start; justify-content: center; flex: 1; }
    .card { background: #fff; border: 1px solid #e0e0e0; border-radius: 4px;
      width: 100%; padding: 48px 40px; text-align: center; }
    .icon { font-size: 56px; margin-bottom: 20px; }
    h2 { color: #2d6a4f; font-size: 22px; font-weight: 700; margin-bottom: 12px; }
    p { color: #555; font-size: 15px; line-height: 1.7; margin-bottom: 10px; }
    .steps { background: #f0f7f4; border-radius: 4px; padding: 16px 20px;
      text-align: left; margin: 20px 0 28px; }
    .step { display: flex; gap: 12px; align-items: flex-start;
      font-size: 14px; color: #333; line-height: 1.5; margin-bottom: 10px; }
    .step:last-child { margin-bottom: 0; }
    .step-num { background: #2d6a4f; color: #fff; border-radius: 50%;
      width: 22px; height: 22px; min-width: 22px; font-size: 12px;
      font-weight: 700; display: flex; align-items: center; justify-content: center; }
    a.btn { display: inline-block; background: #2d6a4f; color: #fff; padding: 13px 32px;
      text-decoration: none; border-radius: 50px; font-weight: 700; font-size: 15px; }
  </style>
</head>
<body>
  <header class="site-header">
    <a href="https://connabis.com.co">
      <img src="https://connabis-verification-system.onrender.com/public/logo-color.jpg" alt="Connabis">
    </a>
  </header>
  <div class="page-wrap">
    <div class="card">
      <div class="icon">🎉</div>
      <h2>¡Cuenta creada!</h2>
      <p>Te hemos enviado un correo con los pasos para verificar tu identidad y completar tu membresía.</p>
      <div class="steps">
        <div class="step">
          <span class="step-num">1</span>
          <span>Revisa tu correo y haz clic en el enlace de verificación de identidad.</span>
        </div>
        <div class="step">
          <span class="step-num">2</span>
          <span>Firma el consentimiento de membresía incluido en el mismo correo.</span>
        </div>
        <div class="step">
          <span class="step-num">3</span>
          <span>Una vez completados, tu cuenta se activa automáticamente. ✅</span>
        </div>
      </div>
      <a href="https://connabis.com.co" class="btn">Ir a la Tienda</a>
    </div>
  </div>
</body>
</html>`;
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export default router;
