// ============================================================
// Birthday Gift Payment Server — PayHero only
// Deploy on Render. Set these environment variables:
//   PAYHERO_AUTH_TOKEN  → Basic auth token from PayHero dashboard
//   PAYHERO_CHANNEL_ID  → Your PayHero payment channel ID
//   PAYHERO_PROVIDER    → e.g. m-pesa
//   RENDER_URL          → Your Render URL (no trailing slash)
// Contributions are recorded directly in Firebase from the browser.
// ============================================================

const express = require('express');
const cors    = require('cors');
const axios   = require('axios');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
// Static site (used for local dev; production frontend is on Vercel).
// Never expose server source, package files, rules, or dotfiles.
const BLOCKED = /^\/(server\.js|package(-lock)?\.json|vercel\.json|firestore\.rules|node_modules(\/|$)|\.)/i;
app.use((req, res, next) => (BLOCKED.test(req.path) ? res.status(404).end() : next()));
app.use(express.static(path.join(__dirname), { dotfiles: 'deny' }));

// ── PayHero Config ────────────────────────────────────────────
const PAYHERO_AUTH_TOKEN = process.env.PAYHERO_AUTH_TOKEN;
const PAYHERO_CHANNEL    = process.env.PAYHERO_CHANNEL_ID;
const PAYHERO_BASE_URL   = 'https://backend.payhero.co.ke/api/v2';
const RENDER_URL         = (process.env.RENDER_URL || 'https://daughty.onrender.com').replace(/\/+$/, '');

if (!process.env.RENDER_URL) {
  console.warn('[PayHero] RENDER_URL not set — using https://daughty.onrender.com for callbacks');
}

function getAuthToken() {
  if (!PAYHERO_AUTH_TOKEN) throw new Error('PAYHERO_AUTH_TOKEN not set');
  return PAYHERO_AUTH_TOKEN.startsWith('Basic ') ? PAYHERO_AUTH_TOKEN : 'Basic ' + PAYHERO_AUTH_TOKEN;
}

console.log('[PayHero] Channel ID:', PAYHERO_CHANNEL);
console.log('[PayHero] Auth Token set:', PAYHERO_AUTH_TOKEN ? 'YES' : 'NO');

// ── In-memory payment store ───────────────────────────────────
// Resets on restart. The browser keeps the reference and records the
// contribution in Firestore once /status confirms SUCCESS.
const paymentStore = {};
const PAYMENT_TIMEOUT_MS = 120000;

// ── Minimum contribution (editable from the admin page) ──────
// Read from Firestore siteConfig/main via the public REST API (same doc the
// browser already reads), cached for 30s. Falls back to the last known value.
const FIREBASE_PROJECT_ID = 'birthday-2895d';
const DEFAULT_MIN_CONTRIBUTION = 50;
let minContribCache = { value: DEFAULT_MIN_CONTRIBUTION, fetchedAt: 0 };

async function getMinContribution() {
  if (Date.now() - minContribCache.fetchedAt < 30000) return minContribCache.value;
  try {
    const { data } = await axios.get(
      `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/siteConfig/main`,
      { timeout: 5000 }
    );
    const f = data && data.fields && data.fields.minContribution;
    const n = f ? Number(f.integerValue !== undefined ? f.integerValue : f.doubleValue) : NaN;
    minContribCache = { value: Number.isFinite(n) && n >= 1 ? n : DEFAULT_MIN_CONTRIBUTION, fetchedAt: Date.now() };
  } catch (e) {
    console.warn('[Config] Could not read minContribution, using', minContribCache.value, '-', e.message);
    minContribCache.fetchedAt = Date.now();
  }
  return minContribCache.value;
}

// ── Health check ──────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true, service: 'birthday-payment-api' }));

// ─────────────────────────────────────────────────────────────
// POST /pay — Initiate STK Push
// Body: { name, phone, amount, giftId, giftName }
// ─────────────────────────────────────────────────────────────
app.post('/pay', async (req, res) => {
  const { name, phone, amount, giftId, giftName } = req.body;

  if (!name || !phone || !amount || !giftId) {
    return res.status(400).json({ success: false, error: 'Missing required fields' });
  }
  const minContribution = await getMinContribution();
  if (Number(amount) < minContribution) {
    return res.status(400).json({ success: false, error: 'Minimum contribution is KES ' + minContribution });
  }

  let tel = String(phone).replace(/\D/g, '');
  if (tel.startsWith('0')) tel = '254' + tel.slice(1);
  if (!/^254[17]\d{8}$/.test(tel)) {
    return res.status(400).json({ success: false, error: 'Enter a valid Safaricom number e.g. 0712345678 or 0111234567' });
  }

  const reference   = 'BDAY-' + Date.now();
  const callbackUrl = `${RENDER_URL}/callback`;
  const channelId   = parseInt(PAYHERO_CHANNEL);
  const provider    = process.env.PAYHERO_PROVIDER || 'm-pesa';

  console.log('[Pay] KES', amount, 'from', tel, '| ref:', reference, '| gift:', giftId);

  try {
    const { data } = await axios.post(
      `${PAYHERO_BASE_URL}/payments`,
      {
        amount:             parseInt(amount),
        phone_number:       tel,
        channel_id:         channelId,
        provider:           provider,
        external_reference: reference,
        customer_name:      name,
        callback_url:       callbackUrl,
      },
      { headers: { 'Content-Type': 'application/json', Authorization: getAuthToken() } }
    );

    console.log('[Pay] PayHero response:', JSON.stringify(data));

    if (data.success === false) {
      return res.status(502).json({ success: false, error: data.error_message || data.message || 'STK push failed' });
    }

    const payheroRef = data.reference || data.CheckoutRequestID || data.id || data.transaction_id || null;

    const entry = {
      status:    'PENDING',
      amount:    parseInt(amount),
      name,
      giftId,
      giftName:  giftName || giftId,
      phone:     tel,
      payheroRef,
      mpesaRef:  null,
      createdAt: Date.now(),
    };
    paymentStore[reference] = Object.assign({}, entry);
    if (payheroRef) paymentStore[payheroRef] = Object.assign({}, entry, { extRef: reference });

    return res.json({ success: true, reference, payheroRef, message: 'STK push sent! Check your phone.' });

  } catch (err) {
    const errData = err.response ? err.response.data : err.message;
    console.error('[Pay] Error:', errData);
    return res.status(502).json({ success: false, error: (errData && (errData.error_message || errData.message)) || 'Payment initiation failed. Try again.' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /status/:reference — Poll transaction status
// 1. In-memory store  2. PayHero transaction-status API
// ─────────────────────────────────────────────────────────────
app.get('/status/:reference', async (req, res) => {
  const { reference } = req.params;

  let payment = paymentStore[reference];
  if (!payment || payment.status === 'PENDING') {
    for (const key of Object.keys(paymentStore)) {
      const e = paymentStore[key];
      if (e.payheroRef === reference && (e.status === 'SUCCESS' || e.status === 'FAILED')) {
        payment = e;
        break;
      }
    }
  }

  if (payment && payment.status === 'SUCCESS') {
    return res.json({ success: true, status: 'SUCCESS', amount: payment.amount, mpesaRef: payment.mpesaRef || null, name: payment.name, giftId: payment.giftId, giftName: payment.giftName });
  }
  if (payment && payment.status === 'FAILED') {
    return res.json({ success: true, status: 'FAILED', amount: payment.amount || 0 });
  }

  if (payment && payment.createdAt && (Date.now() - payment.createdAt) > PAYMENT_TIMEOUT_MS) {
    paymentStore[reference] = Object.assign({}, payment, { status: 'FAILED' });
    return res.json({ success: true, status: 'FAILED', amount: payment.amount || 0 });
  }

  if (PAYHERO_AUTH_TOKEN) {
    try {
      const queryRef = (payment && payment.payheroRef) || reference;
      const phRes = await axios.get(
        `${PAYHERO_BASE_URL}/transaction-status`,
        {
          params:  { reference: queryRef },
          headers: { Authorization: getAuthToken() },
          timeout: 8000,
        }
      );

      const phData       = phRes.data || {};
      const resultCode   = phData.ResultCode !== undefined ? Number(phData.ResultCode) : null;
      const phStatusStr  = String(phData.Status || phData.status || phData.transaction_status || '').toLowerCase();
      const mpesaReceipt = phData.MpesaReceiptNumber || phData.MPESA_Reference || phData.mpesa_reference || '';
      const phAmount     = Number(phData.Amount || phData.amount || (payment && payment.amount) || 0);

      let resolvedStatus = 'PENDING';
      if (resultCode === 0 || mpesaReceipt || ['success','complete','completed'].includes(phStatusStr)) {
        resolvedStatus = 'SUCCESS';
      }
      if ((resultCode !== null && resultCode !== 0) || ['failed','fail','cancelled','canceled','expired','timeout'].includes(phStatusStr)) {
        resolvedStatus = 'FAILED';
      }

      if (resolvedStatus !== 'PENDING') {
        paymentStore[reference] = Object.assign({}, payment || {}, {
          status: resolvedStatus,
          amount: phAmount,
          mpesaRef: mpesaReceipt || null,
        });
        return res.json({ success: true, status: resolvedStatus, amount: phAmount, mpesaRef: mpesaReceipt || null });
      }
    } catch (phErr) {
      console.warn('[Status] PayHero query failed:', phErr.message);
    }
  }

  return res.json({ success: true, status: 'PENDING', amount: 0 });
});

// ─────────────────────────────────────────────────────────────
// POST /callback — PayHero webhook (updates in-memory status only)
// ─────────────────────────────────────────────────────────────
app.post('/callback', async (req, res) => {
  try {
    const body     = req.body || {};
    const response = body.response || body;

    const extRef     = response.ExternalReference || response.external_reference || response.User_Reference || '';
    const checkoutId = response.CheckoutRequestID || response.checkout_request_id || '';
    const mpesaRef   = response.MpesaReceiptNumber || response.MPESA_Reference || response.mpesa_reference || '';

    const resultCode = response.ResultCode !== undefined
      ? Number(response.ResultCode)
      : (body.ResultCode !== undefined ? Number(body.ResultCode) : null);

    const isSuccess = body.status === true && (resultCode === null || resultCode === 0);
    const finalStatus = isSuccess ? 'SUCCESS' : 'FAILED';

    const existing = paymentStore[extRef] || {};
    let amount = Number(response.Amount || response.amount || 0);
    if (!amount || amount <= 0) amount = existing.amount || 0;

    const entry = {
      status: finalStatus,
      amount,
      name:     existing.name || null,
      giftId:   existing.giftId || null,
      giftName: existing.giftName || null,
      mpesaRef: mpesaRef || null,
      createdAt: existing.createdAt || Date.now(),
      payheroRef: existing.payheroRef || checkoutId || null,
    };

    if (extRef)     paymentStore[extRef] = entry;
    if (checkoutId) paymentStore[checkoutId] = Object.assign({}, entry, { payheroRef: checkoutId });

    console.log('[Callback]', extRef, '->', finalStatus, '| KES', amount, '| mpesa:', mpesaRef);
  } catch (e) {
    console.error('[Callback] Parse error:', e.message);
  }

  res.json({ received: true });
});

app.listen(PORT, () => {
  console.log('[Server] Running on port', PORT);
  console.log('[Server] PayHero:', PAYHERO_AUTH_TOKEN ? 'Configured' : 'MISSING AUTH TOKEN');
  console.log('[Server] Payments in memory; contributions recorded by the browser in Firestore');
});
