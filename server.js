// ============================================================
// Birthday Gift Payment Server — PayHero + Firebase Admin
// Deploy on Render. Set these environment variables:
//   PAYHERO_AUTH_TOKEN       → Basic auth token from PayHero dashboard
//   PAYHERO_CHANNEL_ID       → Your PayHero payment channel ID
//   PAYHERO_PROVIDER         → e.g. m-pesa
//   RENDER_URL               → Your Render URL (no trailing slash)
//   FIREBASE_SERVICE_ACCOUNT → JSON string of Firebase service account key
//   ADMIN_EMAILS              → Comma-separated Firebase Auth admin emails
// ============================================================

const express = require('express');
const cors    = require('cors');
const axios   = require('axios');
const path    = require('path');
const admin   = require('firebase-admin');
const fs      = require('fs');
const { GIFTS: DEFAULT_GIFTS, DEFAULT_CAROUSEL } = require('./gifts.js');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(['/data', '/serviceAccountKey.json'], (req, res) => res.status(404).end());
app.use(express.static(path.join(__dirname)));

// ── Firebase Admin SDK ────────────────────────────────────────
let db = null;
try {
  let serviceAccount;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    serviceAccount = require('./serviceAccountKey.json');
  }
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  db = admin.firestore();
  console.log('[Firebase] Admin SDK initialized');
} catch (e) {
  console.warn('[Firebase] NOT initialized:', e.message);
  console.warn('[Firebase] Set FIREBASE_SERVICE_ACCOUNT env var on Render');
}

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

// ── Admin auth (Firebase Auth ID tokens) + site config ────────
const DATA_DIR     = path.join(__dirname, 'data');
const CONFIG_FILE  = path.join(DATA_DIR, 'site-config.json');
const GIFT_IDS     = new Set(DEFAULT_GIFTS.map(g => g.id));
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
);

async function requireAdmin(req, res, next) {
  if (!db) {
    return res.status(503).json({ success: false, error: 'Firebase Admin is not configured' });
  }
  const match = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ success: false, error: 'Sign in with Firebase Auth first' });
  }
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    const email = String(decoded.email || '').toLowerCase();
    if (decoded.admin !== true && !ADMIN_EMAILS.has(email)) {
      return res.status(403).json({ success: false, error: 'This account is not an admin' });
    }
    req.adminUser = { uid: decoded.uid, email };
    next();
  } catch (e) {
    return res.status(401).json({ success: false, error: 'Invalid or expired login' });
  }
}

async function loadConfig() {
  const cfg = { carousel: DEFAULT_CAROUSEL.slice(), giftPrices: {}, giftRaised: {} };
  if (db) {
    try {
      const [mainSnap, ...slides] = await Promise.all([
        db.collection('siteConfig').doc('main').get(),
        ...[1, 2, 3].map(i => db.collection('carouselImages').doc('slide' + i).get()),
      ]);
      if (mainSnap.exists) {
        const main = mainSnap.data() || {};
        cfg.giftPrices = main.giftPrices || {};
        cfg.giftRaised = main.giftRaised || {};
      }
      slides.forEach((snap, i) => {
        const src = snap.exists && snap.data() && snap.data().src;
        if (src) cfg.carousel[i] = src;
      });
    } catch (e) {
      console.warn('[Config] Firestore read failed:', e.message);
    }
  } else {
    try {
      const disk = JSON.parse(await fs.promises.readFile(CONFIG_FILE, 'utf8'));
      if (disk.giftPrices) cfg.giftPrices = disk.giftPrices;
      if (disk.giftRaised) cfg.giftRaised = disk.giftRaised;
      if (Array.isArray(disk.carousel)) {
        disk.carousel.slice(0, 3).forEach((src, i) => { if (src) cfg.carousel[i] = src; });
      }
    } catch (e) { /* first run — defaults */ }
  }
  return cfg;
}

async function saveConfig(cfg) {
  if (db) {
    await db.collection('siteConfig').doc('main').set({
      giftPrices: cfg.giftPrices || {},
      giftRaised: cfg.giftRaised || {},
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    for (let i = 0; i < 3; i++) {
      await db.collection('carouselImages').doc('slide' + (i + 1)).set({
        src: cfg.carousel[i],
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
  } else {
    await fs.promises.mkdir(DATA_DIR, { recursive: true });
    await fs.promises.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2));
  }
}

// ── In-memory payment store ───────────────────────────────────
// WARNING: Resets on every Render restart.
// Firestore (pendingPayments) is the persistent source of truth.
const paymentStore = {};

// Payment timeout: PENDING > 2 minutes → auto FAILED
const PAYMENT_TIMEOUT_MS = 120000;

// ── Health check ──────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true, service: 'birthday-payment-api' }));

// ── Public site config (carousel + gift settings) ────────────
app.get('/api/site-config', async (req, res) => {
  try {
    res.json({ success: true, ...(await loadConfig()) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Admin: messages from the home wall ───────────────────────
app.get('/api/admin/messages', requireAdmin, async (req, res) => {
  if (!db) return res.json({ success: true, messages: [], demo: true });
  try {
    const snap = await db.collection('messages').orderBy('createdAt', 'desc').limit(200).get();
    res.json({
      success: true,
      messages: snap.docs.map(d => {
        const data = d.data() || {};
        const ts = data.createdAt && data.createdAt.toDate ? data.createdAt.toDate().toISOString() : null;
        return { id: d.id, name: data.name || '', text: data.text || '', createdAt: ts };
      }),
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.delete('/api/admin/messages/:id', requireAdmin, async (req, res) => {
  const id = req.params.id;
  if (!/^[A-Za-z0-9_-]{1,150}$/.test(id)) {
    return res.status(400).json({ success: false, error: 'Invalid message id' });
  }
  if (!db) return res.status(503).json({ success: false, error: 'Database not connected' });
  try {
    await db.collection('messages').doc(id).delete();
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Admin: three moving/carousel images ──────────────────────
app.post('/api/admin/carousel', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const index = Number(body.index);
  if (!Number.isInteger(index) || index < 0 || index > 2) {
    return res.status(400).json({ success: false, error: 'Slide must be 1, 2 or 3' });
  }
  let src = body.reset ? DEFAULT_CAROUSEL[index] : body.src;
  const validData = typeof src === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(src) && src.length < 950000;
  const validUrl  = typeof src === 'string' && /^https?:\/\/[^\s]+$/.test(src) && src.length < 2000;
  if (!validData && !validUrl) {
    return res.status(400).json({ success: false, error: 'Invalid image. Use JPG/PNG/WEBP under ~700KB.' });
  }
  try {
    const cfg = await loadConfig();
    cfg.carousel[index] = src;
    await saveConfig(cfg);
    res.json({ success: true, carousel: cfg.carousel });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── Admin: gift amounts + contributed progress ──────────────
app.get('/api/admin/gifts', requireAdmin, async (req, res) => {
  try {
    const cfg = await loadConfig();
    const contributed = {};
    if (db) {
      const snap = await db.collection('contributions').get();
      snap.forEach(d => {
        const c = d.data() || {};
        if (GIFT_IDS.has(c.giftId)) {
          contributed[c.giftId] = (contributed[c.giftId] || 0) + (Number(c.amount) || 0);
        }
      });
    }
    res.json({
      success: true,
      gifts: DEFAULT_GIFTS.map(g => {
        const priceOverride  = cfg.giftPrices[g.id];
        const raisedOverride = cfg.giftRaised[g.id];
        const hasRaised = raisedOverride !== undefined && raisedOverride !== null;
        return {
          ...g,
          defaultPrice: g.price,
          price: priceOverride === undefined ? g.price : Number(priceOverride),
          contributed: contributed[g.id] || 0,
          raisedOverride: hasRaised ? Number(raisedOverride) : null,
          raised: hasRaised ? Number(raisedOverride) : (contributed[g.id] || 0),
        };
      }),
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/admin/gifts', requireAdmin, async (req, res) => {
  try {
    const cfg = await loadConfig();
    const prices = (req.body && req.body.giftPrices) || {};
    const raised = (req.body && req.body.giftRaised) || {};
    Object.keys(prices).forEach(id => {
      if (!GIFT_IDS.has(id)) return;
      const n = Number(prices[id]);
      if (Number.isFinite(n) && n >= 0) cfg.giftPrices[id] = Math.round(n);
      else delete cfg.giftPrices[id];
    });
    Object.keys(raised).forEach(id => {
      if (!GIFT_IDS.has(id)) return;
      const raw = raised[id];
      if (raw === '' || raw === null || raw === undefined) delete cfg.giftRaised[id];
      else {
        const n = Number(raw);
        if (Number.isFinite(n) && n >= 0) cfg.giftRaised[id] = Math.round(n);
      }
    });
    await saveConfig(cfg);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /pay  — Initiate STK Push
// Body: { name, phone, amount, giftId, giftName }
// ─────────────────────────────────────────────────────────────
app.post('/pay', async (req, res) => {
  const { name, phone, amount, giftId, giftName } = req.body;

  if (!name || !phone || !amount || !giftId) {
    return res.status(400).json({ success: false, error: 'Missing required fields' });
  }

  // Normalise phone → 2547XXXXXXXX
  let tel = String(phone).replace(/\D/g, '');
  if (tel.startsWith('0'))  tel = '254' + tel.slice(1);
  if (tel.startsWith('+'))  tel = tel.slice(1);
  if (!/^2547\d{8}$/.test(tel)) {
    return res.status(400).json({ success: false, error: 'Enter a valid Safaricom number e.g. 0712345678' });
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

    // Store in memory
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

    // Write pending record to Firestore — survives Render restarts
    if (db) {
      db.collection('pendingPayments').doc(reference).set({
        name, giftId, giftName: giftName || giftId,
        amount:    parseInt(amount),
        phone:     tel,
        status:    'PENDING',
        reference: payheroRef || null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      }).catch(e => console.warn('[Pay] pendingPayments write failed:', e.message));
    }

    return res.json({
      success:   true,
      reference,
      payheroRef,
      message:   'STK push sent! Check your phone.',
    });

  } catch (err) {
    const errData = err.response ? err.response.data : err.message;
    console.error('[Pay] Error:', errData);
    return res.status(502).json({ success: false, error: (errData && (errData.error_message || errData.message)) || 'Payment initiation failed. Try again.' });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /status/:reference  — Poll transaction status
//
// Resolution order:
//   1. In-memory store          (fastest — works if server didn't restart)
//   2. Firestore contributions  (did callback already record the contribution?)
//   3. Firestore pendingPayments timeout detection (survives restarts)
//   4. PayHero transaction-status API (live fallback)
//   5. PENDING (default)
// ─────────────────────────────────────────────────────────────
app.get('/status/:reference', async (req, res) => {
  const { reference } = req.params;

  // ── 1. Direct in-memory lookup ──────────────────────────────
  let payment = paymentStore[reference];

  // Cross-ref: if frontend queries by payheroRef, find the extRef entry
  if (!payment || payment.status === 'PENDING') {
    for (const key of Object.keys(paymentStore)) {
      const e = paymentStore[key];
      if (e.payheroRef === reference && (e.status === 'SUCCESS' || e.status === 'FAILED')) {
        payment = e;
        console.log('[Status] cross-found in store:', key, '->', e.status);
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

  // ── 2 + 3. Firestore checks ─────────────────────────────────
  if (db) {
    try {
      let createdAt = payment && payment.createdAt;
      let name      = payment && payment.name;
      let giftId    = payment && payment.giftId;
      let giftName  = payment && payment.giftName;
      let amount    = payment && payment.amount;

      // Restore from pendingPayments if server restarted
      if (!payment) {
        const pendingDoc = await db.collection('pendingPayments').doc(reference).get();
        if (pendingDoc.exists) {
          const pd  = pendingDoc.data();
          createdAt = pd.createdAt && pd.createdAt.toMillis ? pd.createdAt.toMillis() : Date.now();
          name      = pd.name;
          giftId    = pd.giftId;
          giftName  = pd.giftName;
          amount    = pd.amount || 0;
          paymentStore[reference] = {
            status: 'PENDING', amount, name, giftId, giftName,
            payheroRef: pd.reference || null, createdAt,
          };
          payment = paymentStore[reference];
          console.log('[Status] Restored from Firestore pendingPayments:', reference);
        }
      }

      // Check if pendingPayments doc was deleted — means callback already ran & recorded contribution
      const pendingCheck = await db.collection('pendingPayments').doc(reference).get();
      if (!pendingCheck.exists && (name || giftId)) {
        // Contribution was already recorded — find it in contributions collection
        const contribsSnap = await db.collection('contributions')
          .where('extRef', '==', reference)
          .limit(1)
          .get();

        if (!contribsSnap.empty) {
          const contrib = contribsSnap.docs[0].data();
          console.log('[Status] pendingPayments deleted → SUCCESS for', reference);
          paymentStore[reference] = { status: 'SUCCESS', amount: contrib.amount, name: contrib.name, giftId: contrib.giftId, giftName: contrib.giftName, mpesaRef: contrib.mpesaRef || null, createdAt };
          return res.json({ success: true, status: 'SUCCESS', amount: contrib.amount, mpesaRef: contrib.mpesaRef || null, name: contrib.name, giftId: contrib.giftId, giftName: contrib.giftName });
        }

        // pendingPayments deleted but no contributions entry yet — still treat as pending briefly
        // unless we're past timeout
      }

      // Timeout: PENDING > 2 minutes → FAILED
      if (createdAt && (Date.now() - createdAt) > PAYMENT_TIMEOUT_MS) {
        console.log('[Status] TIMEOUT for', reference, '— marking FAILED');
        paymentStore[reference] = Object.assign({}, payment || {}, { status: 'FAILED' });
        db.collection('pendingPayments').doc(reference).delete().catch(() => {});
        return res.json({ success: true, status: 'FAILED', amount: amount || 0 });
      }

    } catch (fsErr) {
      console.warn('[Status] Firestore check error:', fsErr.message);
    }
  }

  // ── 4. PayHero transaction-status API (best-effort) ─────────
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
      console.log('[Status] PayHero transaction-status raw:', JSON.stringify(phData));

      // ResultCode: 0 = success. Use !== undefined because 0 is falsy.
      const resultCode   = phData.ResultCode !== undefined ? Number(phData.ResultCode) : null;
      const phStatusStr  = String(phData.Status || phData.status || phData.transaction_status || '').toLowerCase();
      const mpesaReceipt = phData.MpesaReceiptNumber || phData.MPESA_Reference || phData.mpesa_reference || '';
      const phAmount     = Number(phData.Amount || phData.amount || (payment && payment.amount) || 0);

      console.log('[Status] resultCode:', resultCode, '| status:', phStatusStr, '| mpesa:', mpesaReceipt);

      let resolvedStatus = 'PENDING';

      if (resultCode === 0 || mpesaReceipt || phStatusStr === 'success' || phStatusStr === 'complete' || phStatusStr === 'completed') {
        resolvedStatus = 'SUCCESS';
      }
      // Non-zero ResultCode = definite failure: 1032 cancelled, 1037 timeout, 2001 wrong PIN
      if ((resultCode !== null && resultCode !== 0) || ['failed','fail','cancelled','canceled','expired','timeout'].includes(phStatusStr)) {
        resolvedStatus = 'FAILED';
      }

      if (resolvedStatus !== 'PENDING') {
        const stored = paymentStore[reference] || {};
        paymentStore[reference] = {
          status:   resolvedStatus,
          amount:   phAmount,
          name:     stored.name || null,
          giftId:   stored.giftId || null,
          giftName: stored.giftName || null,
          mpesaRef: mpesaReceipt || null,
          createdAt: stored.createdAt || Date.now(),
        };

        if (resolvedStatus === 'SUCCESS') {
          // Write contribution to Firestore
          const s = paymentStore[reference];
          if (db && s.name && s.giftId && phAmount > 0) {
            writeContributionToFirestore(s.name, phAmount, s.giftId, s.giftName, mpesaReceipt || reference, reference)
              .catch(e => console.warn('[Status] Firestore contribution write failed:', e.message));
          }
        }
        db && db.collection('pendingPayments').doc(reference).delete().catch(() => {});

        return res.json({ success: true, status: resolvedStatus, amount: phAmount, mpesaRef: mpesaReceipt || null });
      }

    } catch (phErr) {
      console.warn('[Status] PayHero query failed:', phErr.message, phErr.response ? '| HTTP ' + phErr.response.status : '');
    }
  }

  // ── 5. Nothing resolved — still PENDING ─────────────────────
  console.log('[Status]', reference, '-> PENDING (no result from any source)');
  return res.json({ success: true, status: 'PENDING', amount: 0 });
});

// ── Shared Firestore contribution write ───────────────────────
async function writeContributionToFirestore(name, amount, giftId, giftName, mpesaRef, extRef) {
  if (!db) { console.warn('[Firebase] writeContribution skipped — db not initialized'); return; }

  const now     = new Date();
  const timeStr = now.toLocaleTimeString('en-KE', { hour: '2-digit', minute: '2-digit' })
                + ' ' + now.toLocaleDateString('en-KE', { day: '2-digit', month: 'short' });

  // Idempotency: don't double-write if callback already recorded it
  const existing = await db.collection('contributions')
    .where('extRef', '==', extRef)
    .limit(1)
    .get();
  if (!existing.empty) {
    console.log('[Firebase] Contribution already recorded for', extRef, '— skipping duplicate write');
    return;
  }

  await db.collection('contributions').add({
    name, amount, giftId, giftName,
    mpesaRef: mpesaRef || null,
    extRef:   extRef || null,
    time:     timeStr,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Update gift raised total in giftTotals collection (for real-time progress bar updates)
  const giftRef = db.collection('giftTotals').doc(giftId);
  await db.runTransaction(async t => {
    const doc = await t.get(giftRef);
    if (doc.exists) {
      t.update(giftRef, { raised: admin.firestore.FieldValue.increment(amount) });
    } else {
      t.set(giftRef, { giftId, raised: amount });
    }
  });

  console.log('[Firebase] Contribution recorded — KES', amount, 'for gift:', giftId, '| by:', name);
}

// ─────────────────────────────────────────────────────────────
// POST /callback  — PayHero webhook
//
// SUCCESS: { "status": true,  "response": { "ResultCode": 0,    "MpesaReceiptNumber": "SAE3Y...", "Amount": 10, "ExternalReference": "BDAY-...", ... } }
// FAILED:  { "status": false, "response": { "ResultCode": 1032, "ResultDesc": "Cancelled by user", "ExternalReference": "BDAY-...", ... } }
// ─────────────────────────────────────────────────────────────
app.post('/callback', async (req, res) => {
  console.log('[Callback] Received:', JSON.stringify(req.body));

  try {
    const body     = req.body;
    const response = body.response || body;

    const extRef      = response.ExternalReference || response.external_reference || response.User_Reference || '';
    const checkoutId  = response.CheckoutRequestID || response.checkout_request_id || '';
    const mpesaRef    = response.MpesaReceiptNumber || response.MPESA_Reference || response.mpesa_reference || '';

    // ResultCode is a NUMBER from PayHero/Safaricom — 0 = success
    // MUST use !== undefined, not ||, because 0 is falsy
    const resultCode = response.ResultCode !== undefined
      ? Number(response.ResultCode)
      : (body.ResultCode !== undefined ? Number(body.ResultCode) : null);

    const bodyStatusTrue = body.status === true;

    // Success: PayHero status:true AND ResultCode 0 (or absent on some successful callbacks)
    const isSuccess   = bodyStatusTrue && (resultCode === null || resultCode === 0);
    const finalStatus = isSuccess ? 'SUCCESS' : 'FAILED';

    // Recover existing store entries before parsing amount/name (needed as fallback)
    const existingByRef      = paymentStore[extRef]      || {};
    const existingByCheckout = paymentStore[checkoutId]  || {};

    // Amount: PayHero sometimes omits Amount in callback — recover from store
    let amount = Number(response.Amount || response.amount || 0);
    if (!amount || amount <= 0) {
      amount = existingByRef.amount || existingByCheckout.amount || 0;
      if (amount > 0) console.log('[Callback] Amount missing in callback — recovered from store:', amount);
    }

    // Recover name/giftId: store → Firestore pendingPayments
    let name     = existingByRef.name     || existingByCheckout.name     || null;
    let giftId   = existingByRef.giftId   || existingByCheckout.giftId   || null;
    let giftName = existingByRef.giftName || existingByCheckout.giftName || null;

    // If Render restarted and paymentStore is empty, recover from Firestore
    if ((!name || !giftId) && db && extRef) {
      try {
        const pendingDoc = await db.collection('pendingPayments').doc(extRef).get();
        if (pendingDoc.exists) {
          const pd = pendingDoc.data();
          name     = name     || pd.name;
          giftId   = giftId   || pd.giftId;
          giftName = giftName || pd.giftName;
          if ((!amount || amount <= 0) && pd.amount) {
            amount = pd.amount;
            console.log('[Callback] Amount recovered from pendingPayments:', amount);
          }
        }
      } catch(e) { /* ignore */ }
    }

    console.log('[Callback]',
      '| extRef:', extRef,
      '| checkoutId:', checkoutId,
      '| amount:', amount,
      '| ResultCode:', resultCode,
      '| body.status:', body.status,
      '| mpesa:', mpesaRef,
      '| name:', name,
      '| giftId:', giftId,
      '| => finalStatus:', finalStatus
    );

    const now = Date.now();
    if (extRef) {
      paymentStore[extRef] = {
        status: finalStatus, amount, name, giftId, giftName,
        mpesaRef: mpesaRef || null,
        createdAt: existingByRef.createdAt || now,
        payheroRef: existingByRef.payheroRef || checkoutId || null,
      };
    }
    if (checkoutId) {
      paymentStore[checkoutId] = {
        status: finalStatus, amount, name, giftId, giftName,
        mpesaRef: mpesaRef || null,
        createdAt: existingByCheckout.createdAt || now,
        payheroRef: checkoutId,
      };
    }

    if (isSuccess) {
      if (db && name && giftId && amount > 0) {
        writeContributionToFirestore(name, amount, giftId, giftName, 'MPESA: ' + (mpesaRef || extRef), extRef)
          .then(() => {
            if (extRef) db.collection('pendingPayments').doc(extRef).delete().catch(() => {});
          })
          .catch(e => console.error('[Firebase] Contribution write failed:', e.message));
      } else {
        // Payment succeeded but missing data — log for manual recovery
        console.error('[Callback] SUCCESS but COULD NOT RECORD — name:', name, '| giftId:', giftId, '| amount:', amount, '| extRef:', extRef, '| mpesa:', mpesaRef);
      }
    } else {
      console.log('[Callback] FAILED — ResultCode:', resultCode, '| name:', name);
      if (db && extRef) db.collection('pendingPayments').doc(extRef).delete().catch(() => {});
    }

  } catch (e) {
    console.error('[Callback] Parse error:', e.message);
  }

  res.json({ received: true });
});

app.listen(PORT, () => {
  console.log('[Server] Running on port', PORT);
  console.log('[Server] PayHero:', PAYHERO_AUTH_TOKEN ? 'Configured' : 'MISSING AUTH TOKEN');
  console.log('[Server] Firebase:', db ? 'Connected' : 'NOT connected');
  console.log('[Server] Admin emails:', ADMIN_EMAILS.size ? 'Configured' : 'Use admin custom claim');
});
