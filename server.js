// Express backend for user authentication
require('dotenv').config();
const express = require('express');
const path = require('path');
const http = require('http');
const mysql = require('mysql2/promise');
const bcrypt = require('bcrypt');
const session = require('express-session');
const cors = require('cors');

const app = express();
const PORT = 3001;
const MANGA_API_BASE = process.env.MANGA_API_BASE || 'http://localhost:3000';

const nodemailer = require('nodemailer');
const https = require('https');
const fs = require('fs');
const multer = require('multer');
const unzipper = require('unzipper');
const { spawn } = require('child_process');
const crypto = require('crypto');

// Helper: fetch JSON over http or https with headers and robust parsing
function fetchJsonAny(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.request(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Aangimation/1.0 (+https://aangimation.local) Node.js',
        'Accept': 'application/json',
        ...extraHeaders
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 300) {
          return reject(new Error(`HTTP ${status} from ${url}: ${String(data).slice(0,200)}`));
        }
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error(`Invalid JSON from ${url}: ${String(data).slice(0,200)}`));
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// -------------------------------
// Billing read + disconnect (provider-agnostic, minimal)
// -------------------------------
app.get('/api/billing', async (req, res) => {
  try {
    const uid = req.session && (req.session.userId || req.session.user_id || req.session.uid);
    if (!uid) {
      // Not logged in: return safe defaults so UI can still render a Connect state
      return res.json({
        provider: null,
        status: 'none',
        ad_free: false,
        current_period_end: null,
        cancel_at_period_end: false,
        manage_url: null
      });
    }

    // Load user ad-free status and last subscription row
    const [[user]] = await db.query(
      'SELECT id, email, is_subscribed, subscription_expiry FROM users WHERE id = ? LIMIT 1',
      [uid]
    );
    const [subs] = await db.query(
      `SELECT provider, provider_customer_id, provider_subscription_id, status, current_period_end, cancel_at_period_end
       FROM subscriptions WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
      [uid]
    );
    const sub = subs && subs[0] ? subs[0] : null;

    const provider = sub ? sub.provider : (user && user.is_subscribed ? 'patreon' : null);
    const status = sub ? (sub.status || 'unknown') : (user && user.is_subscribed ? 'active' : 'none');
    const current_period_end = sub && sub.current_period_end ? sub.current_period_end : (user && user.subscription_expiry ? user.subscription_expiry : null);
    const cancel_at_period_end = sub ? !!sub.cancel_at_period_end : false;

    // Manage URL heuristics
    const manageUrl = provider === 'patreon'
      ? (process.env.PATRON_MANAGE_URL || 'https://www.patreon.com/pledges')
      : (provider === 'braintree' ? (process.env.BILLING_PORTAL_URL || null) : null);

    return res.json({
      provider,
      status,
      ad_free: !!(user && user.is_subscribed),
      current_period_end,
      cancel_at_period_end,
      manage_url: manageUrl
    });
  } catch (e) {
    console.error('[API /billing ERROR]', e);
    return res.status(500).json({ error: 'Failed to load billing' });
  }
});

app.post('/api/billing/disconnect', requireUserAuth, express.json(), async (req, res) => {
  try {
    const provider = (req.body && req.body.provider) || null;
    // If provider not specified, infer last
    let prov = provider;
    if (!prov) {
      const [rows] = await db.query(
        'SELECT provider FROM subscriptions WHERE user_id = ? ORDER BY id DESC LIMIT 1',
        [req.userId]
      );
      prov = rows && rows[0] ? rows[0].provider : null;
    }

    if (prov === 'braintree') {
      // Mark subs canceled locally (we do not call gateway here)
      await db.query(`UPDATE subscriptions SET status='canceled', cancel_at_period_end=0 WHERE user_id=? AND provider='braintree'`, [req.userId]);
    } else if (prov === 'patreon') {
      // Sever the link by marking sub canceled; user can re-link later
      await db.query(`UPDATE subscriptions SET status='canceled', cancel_at_period_end=0 WHERE user_id=? AND provider='patreon'`, [req.userId]);
    }
    // Revoke ad-free immediately
    await db.query('UPDATE users SET is_subscribed = 0, subscription_expiry = NULL WHERE id = ?', [req.userId]);
    return res.json({ ok: true });
  } catch (e) {
    console.error('[API /billing/disconnect ERROR]', e);
    return res.status(500).json({ error: 'Failed to disconnect billing' });
  }
});

// Content policy helpers (moved to top-level)
function parseCsvEnv(name, def) {
  const v = process.env[name];
  if (!v || !v.trim()) return def;
  return v.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}
const BLOCK_RATINGS = new Set(parseCsvEnv('BLOCK_RATINGS', ['erotica', 'pornographic']));
const BLOCK_TAGS = new Set(parseCsvEnv('BLOCK_TAGS', ['hentai', 'sexual content']));
const BLOCK_KEYWORDS = new Set(parseCsvEnv('BLOCK_KEYWORDS', ['hentai', 'porn', 'smut', 'ero']));
const ALLOW_ECCHI = (process.env.ALLOW_ECCHI || 'false').toLowerCase() === 'true';

// Optional mapping from your local seriesId (we reuse mal_id) to a specific Jikan manga ID
// Fill this with your known mappings, e.g.: { 'attack-on-titan': 23390 }
const SERIES_JIKAN_MAP = Object.create(null);
const SERIES_JIKAN_MAP_FILE = path.join(__dirname, 'data', 'series_jikan_map.json');
try {
  const raw = fs.readFileSync(SERIES_JIKAN_MAP_FILE, 'utf8');
  const obj = JSON.parse(raw);
  if (obj && typeof obj === 'object') Object.assign(SERIES_JIKAN_MAP, obj);
} catch {}
async function persistSeriesMap(){
  try {
    await fs.promises.mkdir(path.dirname(SERIES_JIKAN_MAP_FILE), { recursive: true });
    await fs.promises.writeFile(SERIES_JIKAN_MAP_FILE, JSON.stringify(SERIES_JIKAN_MAP, null, 2));
  } catch {}
}

async function fetchJikanMangaById(mangaId) {
  const url = `https://api.jikan.moe/v4/manga/${encodeURIComponent(String(mangaId))}`;
  return fetchJsonAny(url);
}

function containsBlockedKeyword(s) {
  const text = (s || '').toLowerCase();
  for (const k of BLOCK_KEYWORDS) { if (text.includes(k)) return true; }
  return false;
}

function evaluateBlockFromJikan(d) {
  try {
    const tags = [];
    (d.genres || []).forEach(g => g?.name && tags.push(String(g.name)));
    (d.explicit_genres || []).forEach(g => g?.name && tags.push(String(g.name)));
    const lower = tags.map(t => t.toLowerCase());
    if (!ALLOW_ECCHI && lower.includes('ecchi')) return true;
    if (lower.includes('hentai') || lower.includes('erotica')) return true;
    if (containsBlockedKeyword(d.title) || containsBlockedKeyword(d.title_english) || containsBlockedKeyword(d.synopsis)) return true;
    return false;
  } catch { return false; }
}

async function evaluateBlockFromMangaDex(mangaId) {
  try {
    if (!mangaId) return null;
    const url = `https://api.mangadex.org/manga/${encodeURIComponent(mangaId)}?includes%5B%5D=tags`;
    const json = await fetchJsonAny(url);
    const m = json && json.data ? json.data : null;
    if (!m || !m.attributes) return null;
    const cr = (m.attributes.contentRating || '').toLowerCase();
    if (BLOCK_RATINGS.has(cr)) return true;
    const tags = Array.isArray(m.attributes.tags) ? m.attributes.tags : [];
    const names = tags.map(t => (t.attributes?.name?.en || '').toLowerCase()).filter(Boolean);
    for (const n of names) {
      if (BLOCK_TAGS.has(n)) return true;
      if (!ALLOW_ECCHI && n === 'ecchi') return true;
    }
    return false;
  } catch { return null; }
}
// Core middlewares must be mounted BEFORE routes so req.session is available everywhere
app.use(cors({
  origin: ['http://127.0.0.1:5500', 'http://localhost:5500'],
  credentials: true
}));
// Webhook must use raw body BEFORE global JSON parser
app.use('/webhooks/braintree', express.raw({ type: '*/*' }));
app.use('/webhooks/patreon', express.raw({ type: '*/*' }));
app.use(express.json());
app.use(express.static(__dirname));
// Serve cached/local media under /static-cache from ./data/
app.use('/static-cache', express.static(path.join(__dirname, 'data'), { maxAge: '30d' }));
app.use(session({
  secret: 'aangimation_secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false,
    sameSite: 'lax'
  }
}));
// Upload temp directory for CBZ files
const uploadTmpDir = path.join(__dirname, 'uploads', 'cbz');
fs.mkdirSync(uploadTmpDir, { recursive: true });
const upload = multer({
  dest: uploadTmpDir,
  limits: { fileSize: 200 * 1024 * 1024 } // 200MB max
});
// Incoming CBZ auto-import root
const INCOMING_CBZ_DIR = path.join(__dirname, 'incoming-cbz');
fs.mkdirSync(INCOMING_CBZ_DIR, { recursive: true });
// Benny-Scraper configuration:
// - If BENNY_SCRAPER_CMD is set, we'll run it via shell with placeholders {out} and {toc}.
// - Otherwise we spawn the executable directly (no shell) to avoid cmd.exe issues.
const BENNY_CWD = process.env.BENNY_SCRAPER_CWD || 'C\\Users\\luizp\\Documents\\Aangimation 2.0\\external\\benny-scraper';
const BENNY_EXE = process.env.BENNY_SCRAPER_EXE || path.join(BENNY_CWD, 'publish', 'win-x64', 'Benny-Scraper.exe');
const BENNY_CMD_TEMPLATE = process.env.BENNY_SCRAPER_CMD || '';
// In-memory job registry
const bennyJobs = new Map(); // id -> { id, startedAt, malId, tocUrl, cmd, status, code, logs: [] }
let bennySeq = 0;
// MySQL connection config
const db = mysql.createPool({
  host: '127.0.0.1',
  user: 'root', // change if needed
  password: 'Nina', // change if needed
  database: 'Aangimation', // change if needed
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

// Ensure external IDs table exists (stores TMDB mapping so we can update later)
async function ensureExternalIdsTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS show_external_ids (
      id INT AUTO_INCREMENT PRIMARY KEY,
      show_id INT NOT NULL,
      source VARCHAR(24) NOT NULL,
      external_id VARCHAR(64) NOT NULL,
      UNIQUE KEY uniq_show_source (show_id, source),
      KEY idx_source_ext (source, external_id),
      FOREIGN KEY (show_id) REFERENCES shows(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
}
ensureExternalIdsTable().catch(e => console.warn('[EXT IDS INIT WARN]', e.message));

// Ensure local manga tables exist
async function ensureLocalMangaTables() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS chapters_local (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        mal_id VARCHAR(32) NOT NULL,
        chapter_key VARCHAR(128) NOT NULL,
        title VARCHAR(255) NULL,
        lang VARCHAR(8) NULL,
        pages INT NOT NULL DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_mal_ch (mal_id, chapter_key),
        KEY idx_mal (mal_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS chapter_pages_local (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        mal_id VARCHAR(32) NOT NULL,
        chapter_key VARCHAR(128) NOT NULL,
        page_index INT NOT NULL,
        file_path VARCHAR(512) NOT NULL,
        UNIQUE KEY uniq_page (mal_id, chapter_key, page_index),
        KEY idx_mal_ch (mal_id, chapter_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
  } catch (e) {
    console.warn('[LOCAL MANGA TABLES WARN]', e && e.message ? e.message : e);
  }
}
ensureLocalMangaTables();

// -------------------------------
// Subscription helpers (Braintree)
// -------------------------------
async function mirrorSubscriptionToUser(userId, status, currentPeriodEnd) {
  try {
    const active = ['active', 'trialing', 'SubscriptionWentActive', 'SubscriptionChargedSuccessfully'].includes(String(status));
    const expiry = currentPeriodEnd ? new Date(currentPeriodEnd) : null;
    if (active) {
      await db.query('UPDATE users SET is_subscribed = 1, subscription_expiry = ? WHERE id = ?', [expiry ? expiry : null, userId]);
    } else {
      // If a future end is provided, you may keep access until then; here we revoke immediately if not in future
      const now = new Date();
      if (expiry && expiry > now) {
        await db.query('UPDATE users SET is_subscribed = 1, subscription_expiry = ? WHERE id = ?', [expiry, userId]);
      } else {
        await db.query('UPDATE users SET is_subscribed = 0, subscription_expiry = NULL WHERE id = ?', [userId]);
      }
    }
  } catch (e) {
    console.warn('[SUB MIRROR WARN]', e && e.message ? e.message : e);
  }
}

async function upsertSubscriptionRow({ userId, provider, providerCustomerId, providerSubscriptionId, status, start, end, cancelAtPeriodEnd }) {
  const [rows] = await db.query(
    'SELECT id FROM subscriptions WHERE user_id = ? AND provider = ? AND provider_subscription_id = ? LIMIT 1',
    [userId, provider, providerSubscriptionId]
  );
  if (rows.length) {
    await db.query(
      `UPDATE subscriptions SET status = ?, current_period_start = ?, current_period_end = ?, cancel_at_period_end = ? WHERE id = ?`,
      [status, start || null, end || null, cancelAtPeriodEnd ? 1 : 0, rows[0].id]
    );
  } else {
    await db.query(
      `INSERT INTO subscriptions (user_id, provider, provider_customer_id, provider_subscription_id, status, current_period_start, current_period_end, cancel_at_period_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, provider, providerCustomerId || null, providerSubscriptionId || null, status, start || null, end || null, cancelAtPeriodEnd ? 1 : 0]
    );
  }
}

function requireUserAuth(req, res, next) {
  try {
    const uid = req.session && (req.session.userId || req.session.user_id || req.session.uid);
    if (!uid) return res.status(401).json({ error: 'Not authenticated' });
    req.userId = uid;
    next();
  } catch {
    return res.status(401).json({ error: 'Not authenticated' });
  }
}

// -------------------------------
// Minimal identity endpoint for frontend auth UI
// -------------------------------
app.get('/api/me', async (req, res) => {
  try {
    const uid = req.session && (req.session.userId || req.session.user_id || req.session.uid);
    if (!uid) return res.json({ loggedIn: false });
    const [[user]] = await db.query(
      'SELECT id, email, username, profile_image_url, is_subscribed, subscription_expiry FROM users WHERE id = ? LIMIT 1',
      [uid]
    );
    if (!user) return res.json({ loggedIn: false });
    return res.json({
      loggedIn: true,
      id: user.id,
      email: user.email || null,
      name: user.username || null,
      profile_image_url: user.profile_image_url || null,
      ad_free: !!user.is_subscribed,
      subscription_expiry: user.subscription_expiry || null
    });
  } catch (e) {
    console.warn('[API /me WARN]', e && e.message ? e.message : e);
    return res.json({ loggedIn: false });
  }
});

// -------------------------------
// Braintree client token (for Web SDK init + Google Pay)
// -------------------------------
app.get('/api/billing/braintree/client-token', requireUserAuth, async (req, res) => {
  try {
    const btRes = await gateway.clientToken.generate({
      customerId: null // optional; can pass existing customer id to vault cards per user
    });
    return res.json({ clientToken: btRes.clientToken });
  } catch (e) {
    console.error('[BT CLIENT TOKEN ERROR]', e);
    return res.status(500).json({ error: 'Failed to generate client token' });
  }
});

// -------------------------------
// Create/Resume subscription using Google Pay paymentMethodNonce
// -------------------------------
app.post('/api/billing/braintree/subscribe', requireUserAuth, express.json(), async (req, res) => {
  try {
    if (!BRAINTREE_PLAN_ID) return res.status(500).json({ error: 'Plan is not configured' });
    const { paymentMethodNonce } = req.body || {};
    if (!paymentMethodNonce) return res.status(400).json({ error: 'Missing paymentMethodNonce' });

    // 1) Load user
    const [[user]] = await db.query('SELECT id, email, braintree_customer_id FROM users WHERE id = ? LIMIT 1', [req.userId]);
    if (!user) return res.status(404).json({ error: 'User not found' });

    // 2) Ensure customer exists
    let customerId = user.braintree_customer_id;
    if (!customerId) {
      const result = await gateway.customer.create({
        email: user.email || undefined
      });
      if (!result.success) return res.status(500).json({ error: 'Failed to create Braintree customer' });
      customerId = result.customer.id;
      await db.query('UPDATE users SET braintree_customer_id = ? WHERE id = ?', [customerId, user.id]);
    }

    // 3) Create/attach payment method from Google Pay nonce
    const pmRes = await gateway.paymentMethod.create({
      customerId,
      paymentMethodNonce,
      options: { makeDefault: true }
    });
    if (!pmRes.success) return res.status(400).json({ error: 'Invalid payment method' });
    const paymentMethodToken = pmRes.paymentMethod && pmRes.paymentMethod.token;
    if (!paymentMethodToken) return res.status(500).json({ error: 'Missing payment method token' });

    // 4) Create subscription
    const subRes = await gateway.subscription.create({
      paymentMethodToken,
      planId: BRAINTREE_PLAN_ID
    });
    if (!subRes.success) {
      console.error('[BT SUB CREATE FAIL]', subRes);
      return res.status(400).json({ error: 'Subscription creation failed' });
    }

    const sub = subRes.subscription;
    const provider = 'braintree';
    const providerSubscriptionId = sub.id;
    const status = sub.status || 'active';
    const start = sub.billingPeriodStartDate ? new Date(sub.billingPeriodStartDate) : null;
    const end = sub.billingPeriodEndDate ? new Date(sub.billingPeriodEndDate) : null;
    await upsertSubscriptionRow({
      userId: user.id,
      provider,
      providerCustomerId: customerId,
      providerSubscriptionId,
      status,
      start,
      end,
      cancelAtPeriodEnd: false
    });
    await mirrorSubscriptionToUser(user.id, status, end);

    return res.json({ ok: true, subscriptionId: providerSubscriptionId, status, current_period_end: end });
  } catch (e) {
    console.error('[BT SUBSCRIBE ERROR]', e);
    return res.status(500).json({ error: 'Subscribe failed' });
  }
});

// -------------------------------
// Cancel subscription (immediate)
// -------------------------------
app.post('/api/billing/braintree/cancel', requireUserAuth, express.json(), async (req, res) => {
  try {
    // Find active braintree subscription for this user
    const [rows] = await db.query(
      `SELECT provider_subscription_id FROM subscriptions 
       WHERE user_id = ? AND provider = 'braintree' AND status IN ('Active','active','Trial','trialing') 
       ORDER BY id DESC LIMIT 1`,
      [req.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'No active subscription' });
    const subId = rows[0].provider_subscription_id;

    const result = await gateway.subscription.cancel(subId);
    if (!result.success) return res.status(400).json({ error: 'Cancel failed' });

    await db.query(`UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = 0 WHERE user_id = ? AND provider = 'braintree' AND provider_subscription_id = ?`, [req.userId, subId]);
    await db.query('UPDATE users SET is_subscribed = 0, subscription_expiry = NULL WHERE id = ?', [req.userId]);
    return res.json({ ok: true });
  } catch (e) {
    console.error('[BT CANCEL ERROR]', e);
    return res.status(500).json({ error: 'Cancel failed' });
  }
});

// -------------------------------
// Braintree Webhooks (renewals, cancellations, past_due)
// -------------------------------
// Challenge verification (GET)
app.get('/webhooks/braintree', async (req, res) => {
  try {
    const challenge = req.query && req.query.bt_challenge;
    if (!challenge) return res.status(400).send('Missing bt_challenge');
    const verification = await gateway.webhookNotification.verify(challenge);
    return res.send(verification);
  } catch (e) {
    console.error('[BT WH VERIFY ERROR]', e);
    return res.status(500).send('error');
  }
});

// -------------------------------
// Patreon OAuth + Webhooks
// -------------------------------
const PATRON_CLIENT_ID = process.env.PATRON_CLIENT_ID || '';
const PATRON_CLIENT_SECRET = process.env.PATRON_CLIENT_SECRET || '';
const PATRON_REDIRECT_URI = process.env.PATRON_REDIRECT_URI || '';
const PATRON_SCOPE = process.env.PATRON_SCOPE || 'identity identity.memberships';
const PATRON_CAMPAIGN_ID = process.env.PATRON_CAMPAIGN_ID || '';
const PATRON_WEBHOOK_SECRET = process.env.PATRON_WEBHOOK_SECRET || '';

function httpsPostForm(url, formObj) {
  return new Promise((resolve, reject) => {
    try {
      const u = new URL(url);
      const body = new URLSearchParams(formObj).toString();
      const opts = {
        method: 'POST',
        hostname: u.hostname,
        path: u.pathname + (u.search || ''),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body)
        }
      };
      const req = https.request(opts, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('Invalid JSON from token exchange')); }
        });
      });
      req.on('error', reject);
      req.write(body);
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

// Start OAuth: user must be logged in locally so we can link membership to their account
app.get('/api/auth/patreon/login', requireUserAuth, (req, res) => {
  try {
    const state = crypto.randomBytes(16).toString('hex');
    req.session.patreon_oauth_state = state;
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: PATRON_CLIENT_ID,
      redirect_uri: PATRON_REDIRECT_URI,
      scope: PATRON_SCOPE,
      state
    });
    const url = `https://www.patreon.com/oauth2/authorize?${params.toString()}`;
    res.redirect(url);
  } catch (e) {
    console.error('[PATREON LOGIN ERROR]', e);
    res.status(500).json({ error: 'Failed to start Patreon login' });
  }
});

// OAuth callback: exchange code -> tokens, fetch identity + memberships, upsert subscription
app.get('/api/auth/patreon/callback', requireUserAuth, async (req, res) => {
  try {
    const { code, state } = req.query || {};
    if (!code || !state || state !== req.session.patreon_oauth_state) {
      return res.status(400).send('Invalid OAuth state');
    }

    const tokenJson = await httpsPostForm('https://www.patreon.com/api/oauth2/token', {
      grant_type: 'authorization_code',
      code: String(code),
      client_id: PATRON_CLIENT_ID,
      client_secret: PATRON_CLIENT_SECRET,
      redirect_uri: PATRON_REDIRECT_URI
    });
    const accessToken = tokenJson && tokenJson.access_token;
    if (!accessToken) return res.status(400).send('Token exchange failed');

    // Fetch identity with memberships
    const headers = { Authorization: `Bearer ${accessToken}` };
    const ident = await fetchJsonAny('https://www.patreon.com/api/oauth2/v2/identity?include=memberships&fields%5Bmember%5D=patron_status,current_entitled_tiers,next_charge_date,pledge_relationship_start,campaign_lifetime_support_cents', headers);
    const me = ident && ident.data;
    const included = Array.isArray(ident && ident.included) ? ident.included : [];
    // Find membership for our campaign
    let membership = null;
    for (const inc of included) {
      if (inc && inc.type === 'member') {
        // Validate campaign relationship if present
        const cid = inc.relationships && inc.relationships.campaign && inc.relationships.campaign.data && inc.relationships.campaign.data.id;
        if (!PATRON_CAMPAIGN_ID || !cid || String(cid) === String(PATRON_CAMPAIGN_ID)) {
          membership = inc; break;
        }
      }
    }

    if (!membership) {
      // No membership for this campaign: treat as not subscribed
      await upsertSubscriptionRow({
        userId: req.userId,
        provider: 'patreon',
        providerCustomerId: me && me.id ? String(me.id) : null,
        providerSubscriptionId: null,
        status: 'none',
        start: null,
        end: null,
        cancelAtPeriodEnd: false
      });
      await mirrorSubscriptionToUser(req.userId, 'canceled', null);
      return res.redirect('/');
    }

    const patronStatus = membership.attributes && membership.attributes.patron_status; // active_patron|former_patron|declined_patron
    const nextCharge = membership.attributes && membership.attributes.next_charge_date ? new Date(membership.attributes.next_charge_date) : null;
    const memberId = membership.id;

    const isActive = String(patronStatus) === 'active_patron';
    const end = isActive ? (nextCharge || new Date(Date.now() + 29 * 24 * 3600 * 1000)) : null;

    await upsertSubscriptionRow({
      userId: req.userId,
      provider: 'patreon',
      providerCustomerId: me && me.id ? String(me.id) : null,
      providerSubscriptionId: memberId || null,
      status: isActive ? 'active' : 'canceled',
      start: null,
      end,
      cancelAtPeriodEnd: !isActive
    });
    await mirrorSubscriptionToUser(req.userId, isActive ? 'active' : 'canceled', end);

    // Redirect back to site (could be account page)
    return res.redirect('/');
  } catch (e) {
    console.error('[PATREON CALLBACK ERROR]', e);
    return res.status(500).send('Patreon callback failed');
  }
});

// Patreon webhook: verify signature and mirror membership changes
app.post('/webhooks/patreon', async (req, res) => {
  try {
    const signature = req.headers['x-patreon-signature'];
    if (!signature || !PATRON_WEBHOOK_SECRET) return res.status(401).send('unauthorized');
    const raw = req.body; // Buffer from express.raw middleware earlier
    const digest = crypto.createHmac('sha256', PATRON_WEBHOOK_SECRET).update(raw).digest('hex');
    if (digest !== signature) {
      return res.status(401).send('bad signature');
    }
    const evt = JSON.parse(raw.toString('utf8'));
    const member = evt && evt.data && evt.data.type === 'member' ? evt.data : null;
    if (!member) return res.sendStatus(200);

    // Ensure event is for our campaign if relationship present
    const relCampId = member.relationships && member.relationships.campaign && member.relationships.campaign.data && member.relationships.campaign.data.id;
    if (PATRON_CAMPAIGN_ID && relCampId && String(relCampId) !== String(PATRON_CAMPAIGN_ID)) {
      return res.sendStatus(200);
    }

    const patronStatus = member.attributes && member.attributes.patron_status;
    const nextCharge = member.attributes && member.attributes.next_charge_date ? new Date(member.attributes.next_charge_date) : null;
    const memberId = member.id;

    // Find linked user via subscriptions row
    const [rows] = await db.query(
      'SELECT user_id FROM subscriptions WHERE provider = ? AND provider_subscription_id = ? LIMIT 1',
      ['patreon', memberId]
    );
    if (!rows.length) return res.sendStatus(200);
    const userId = rows[0].user_id;

    const isActive = String(patronStatus) === 'active_patron';
    const end = isActive ? (nextCharge || new Date(Date.now() + 29 * 24 * 3600 * 1000)) : null;
    await upsertSubscriptionRow({
      userId,
      provider: 'patreon',
      providerCustomerId: null,
      providerSubscriptionId: memberId,
      status: isActive ? 'active' : 'canceled',
      start: null,
      end,
      cancelAtPeriodEnd: !isActive
    });
    await mirrorSubscriptionToUser(userId, isActive ? 'active' : 'canceled', end);

    return res.sendStatus(200);
  } catch (e) {
    console.error('[PATREON WEBHOOK ERROR]', e);
    return res.status(500).send('error');
  }
});

// Notification parsing (POST) requires raw body
app.post('/webhooks/braintree', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    const signature = req.body && req.body.toString ? req.body.toString() : req.body;
    // Braintree posts urlencoded: bt_signature & bt_payload. When using raw, parse manually
    const text = req.body.toString('utf8');
    const params = new URLSearchParams(text);
    const bt_signature = params.get('bt_signature');
    const bt_payload = params.get('bt_payload');
    if (!bt_signature || !bt_payload) {
      return res.status(400).send('Missing params');
    }
    const notification = await gateway.webhookNotification.parse(bt_signature, bt_payload);

    const kind = notification.kind;
    const sub = notification.subscription;
    if (sub && sub.id) {
      const provider = 'braintree';
      const providerSubscriptionId = sub.id;
      const status = sub.status || kind || 'active';
      const start = sub.billingPeriodStartDate ? new Date(sub.billingPeriodStartDate) : null;
      const end = sub.billingPeriodEndDate ? new Date(sub.billingPeriodEndDate) : null;

      // Find user by subscription row
      const [rows] = await db.query(
        'SELECT user_id FROM subscriptions WHERE provider = ? AND provider_subscription_id = ? LIMIT 1',
        [provider, providerSubscriptionId]
      );
      if (rows.length) {
        const userId = rows[0].user_id;
        await upsertSubscriptionRow({ userId, provider, providerCustomerId: null, providerSubscriptionId, status, start, end, cancelAtPeriodEnd: false });
        await mirrorSubscriptionToUser(userId, status, end);
      }
    }

    res.sendStatus(200);
  } catch (e) {
    console.error('[BT WH ERROR]', e);
    return res.status(500).send('error');
  }
});

// Admin: simple ping to validate admin key from GUI gate
app.get('/api/admin/ping', adminRateLimit, requireAdminKey, (req, res) => {
  res.json({ ok: true });
});

// Admin Ingest: URL list mode (ingest chapter by list of image URLs)
app.post('/api/admin/manga/:malId/ingest', adminRateLimit, requireAdminKey, async (req, res) => {
  try {
    const malId = String(req.params.malId);
    const { chapterKey, title, lang, images } = req.body || {};
    if (!malId || !chapterKey || !Array.isArray(images) || !images.length) {
      return res.status(400).json({ error: 'Missing malId/chapterKey/images' });
    }
    if (images.length > 300) return res.status(400).json({ error: 'Too many pages (max 300)' });
    const baseDir = path.join(__dirname, 'data', 'manga', malId, chapterKey);
    await fs.promises.mkdir(baseDir, { recursive: true });

    function pad(n, w = 3) { const s = String(n); return s.length >= w ? s : '0'.repeat(w - s.length) + s; }
    function extFromUrl(u) {
      try { const p = new URL(u).pathname; const m = p.match(/\.([a-zA-Z0-9]+)$/); return (m ? m[1] : 'jpg').toLowerCase(); } catch { return 'jpg'; }
    }
    async function downloadToFile(url, filePath) {
      return new Promise((resolve, reject) => {
        https.get(url, (r) => {
          if (r.statusCode && r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
            // redirect
            return downloadToFile(r.headers.location, filePath).then(resolve, reject);
          }
          if (r.statusCode !== 200) return reject(new Error('HTTP ' + r.statusCode));
          const ws = fs.createWriteStream(filePath);
          r.pipe(ws);
          ws.on('finish', () => ws.close(() => resolve()));
          ws.on('error', reject);
        }).on('error', reject);
      });
    }

    const filePaths = [];
    for (let i = 0; i < images.length; i++) {
      const url = images[i];
      const ext = extFromUrl(url);
      const fname = `${pad(i + 1)}.${ext}`;
      const fp = path.join(baseDir, fname);
      await downloadToFile(url, fp);
      filePaths.push({ file: fp, rel: path.join('manga', malId, chapterKey, fname), idx: i + 1 });
    }

    // Insert DB rows
    await db.query(
      'INSERT INTO chapters_local (mal_id, chapter_key, title, lang, pages) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE title = VALUES(title), lang = VALUES(lang), pages = VALUES(pages)',
      [malId, chapterKey, title || chapterKey, lang || null, images.length]
    );
    for (const p of filePaths) {
      await db.query(
        'INSERT INTO chapter_pages_local (mal_id, chapter_key, page_index, file_path) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE file_path = VALUES(file_path)',
        [malId, chapterKey, p.idx, p.rel.replace(/\\/g, '/')]
      );
    }

    return res.json({ ok: true, pages: images.length, chapterKey });
  } catch (e) {
    console.error('[ADMIN INGEST ERROR]', e);
    return res.status(500).json({ error: 'Ingest failed' });
  }
});

// Spotlight endpoint: returns up to 10 shows for the hero carousel
app.get('/api/home/spotlight', async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0,10);
    // 1) Pinned items first
    const [pins] = await db.query(
      `SELECT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres, s.release_year
       FROM spotlight_pins p
       JOIN shows s ON s.id = p.show_id
       WHERE (p.active_from IS NULL OR p.active_from <= ?)
         AND (p.active_to IS NULL OR p.active_to >= ?)
         AND s.backdrop_url IS NOT NULL
       ORDER BY p.rank ASC, p.id ASC
       LIMIT 10`, [today, today]
    );

    const picked = [...pins];
    const pickedIds = new Set(pins.map(r => r.id));
    const need = 10 - picked.length;
    if (need > 0) {
      // 2) Scored fallback based on engagement + freshness + recency
      const [rows] = await db.query(
        `SELECT 
            s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres, s.release_year,
            COUNT(DISTINCT cw.id) AS watch_count,
            COUNT(DISTINCT wl.id) AS wish_count,
            GREATEST(
              COALESCE(MAX(cw.last_watched_at), '1970-01-01'),
              COALESCE(MAX(wl.created_at), '1970-01-01')
            ) AS last_activity,
            TIMESTAMPDIFF(DAY, GREATEST(
              COALESCE(MAX(cw.last_watched_at), '1970-01-01'),
              COALESCE(MAX(wl.created_at), '1970-01-01')
            ), NOW()) AS days_since
         FROM shows s
         LEFT JOIN continue_watching cw ON cw.show_id = s.id AND cw.last_watched_at >= NOW() - INTERVAL 30 DAY
         LEFT JOIN watchlist wl ON wl.show_id = s.id AND wl.created_at >= NOW() - INTERVAL 30 DAY
         WHERE s.backdrop_url IS NOT NULL
           AND s.description IS NOT NULL AND LENGTH(s.description) >= 60
           ${pickedIds.size ? `AND s.id NOT IN (${Array.from(pickedIds).map(()=>'?').join(',')})` : ''}
         GROUP BY s.id
         ORDER BY 
           ((COUNT(DISTINCT cw.id) * 2) + COUNT(DISTINCT wl.id) +
            CASE WHEN TIMESTAMPDIFF(DAY, GREATEST(
                    COALESCE(MAX(cw.last_watched_at), '1970-01-01'),
                    COALESCE(MAX(wl.created_at), '1970-01-01')
                 ), NOW()) <= 3 THEN 6
                 WHEN TIMESTAMPDIFF(DAY, GREATEST(
                    COALESCE(MAX(cw.last_watched_at), '1970-01-01'),
                    COALESCE(MAX(wl.created_at), '1970-01-01')
                 ), NOW()) <= 7 THEN 4
                 WHEN TIMESTAMPDIFF(DAY, GREATEST(
                    COALESCE(MAX(cw.last_watched_at), '1970-01-01'),
                    COALESCE(MAX(wl.created_at), '1970-01-01')
                 ), NOW()) <= 14 THEN 2 ELSE 0 END +
            CASE WHEN COALESCE(s.release_year, 0) >= YEAR(NOW())-1 THEN 2
                 WHEN COALESCE(s.release_year, 0) >= YEAR(NOW())-3 THEN 1 ELSE 0 END)
           DESC,
           last_activity DESC
         LIMIT ${need}`,
         pickedIds.size ? Array.from(pickedIds) : []
      );
      for (const r of rows) if (!pickedIds.has(r.id)) picked.push(r);
    }

    // Diversity: cap 3 per first genre token if available
    const genreCount = new Map();
    const final = [];
    for (const it of picked) {
      if (final.length >= 10) break;
      const g = (it.genres || '').split(',')[0]?.trim() || '';
      const cnt = genreCount.get(g) || 0;
      if (g && cnt >= 3) continue;
      final.push(it);
      if (g) genreCount.set(g, cnt + 1);
    }

    res.json(final.slice(0,10));
  } catch (err) {
    console.error('[HOME SPOTLIGHT ERROR]', err);
    res.status(500).json({ error: 'Failed to load spotlight' });
  }
});

// Admin Ingest: CBZ upload mode (multipart/form-data)
// Field: file (CBZ), optional fields: chapterKey, title, lang
async function ingestCbzFromPath(malId, filePath, originalName, body = {}) {
  const orig = originalName || 'chapter.cbz';
  const base = orig.replace(/\.[^/.]+$/, '');
  const providedKey = body.chapterKey ? String(body.chapterKey).trim() : '';
  const providedTitle = body.title ? String(body.title).trim() : '';
  const lang = body.lang ? String(body.lang).trim() : null;
  // If filename like "001 - My Title", split
  let derivedKey = base;
  let derivedTitle = '';
  const dashIdx = base.indexOf(' - ');
  if (dashIdx > 0) { derivedKey = base.slice(0, dashIdx); derivedTitle = base.slice(dashIdx + 3); }
  function zeroPadKey(k) {
    const m = String(k || '').match(/^(\d+)$/);
    if (m) { const n = m[1]; return n.length >= 3 ? n : '0'.repeat(3 - n.length) + n; }
    return String(k || '').trim();
  }
  const chapterKeyFallback = zeroPadKey(providedKey || derivedKey);
  const titleFallback = providedTitle || derivedTitle || chapterKeyFallback;

  const directory = await unzipper.Open.file(filePath);
  let imgEntries = directory.files.filter(f => !f.path.endsWith('/') && /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.path));
  if (!imgEntries.length) throw new Error('CBZ contains no images');

  // Determine if archive contains multiple chapters by top-level folder
  const SEP = '/';
  const withFolders = imgEntries.filter(f => f.path.includes(SEP));
  const topLevels = new Set(withFolders.map(f => f.path.split(SEP)[0]).filter(Boolean));
  const isMulti = topLevels.size >= 2; // two or more distinct top-level folders indicates multi-chapter

  function pad(n, w = 3) { const s = String(n); return s.length >= w ? s : '0'.repeat(w - s.length) + s; }
  function extFromName(pth) { const m = String(pth).match(/\.([a-zA-Z0-9]+)$/); return (m ? m[1] : 'jpg').toLowerCase(); }

  // Helper to derive chapter key and title from folder name
  function deriveFromFolder(folder) {
    const raw = String(folder || '').trim();
    // Prefer patterns like "001 - Title" or numeric only
    const dash = raw.indexOf(' - ');
    if (dash > 0) {
      const k = zeroPadKey(raw.slice(0, dash));
      const t = raw.slice(dash + 3).trim() || k;
      return { key: k, title: t };
    }
    // Chapter 12, Ch 12 etc.
    const m1 = raw.match(/^(?:ch(?:apter)?\s*)?(\d{1,4})/i);
    if (m1) {
      const k = zeroPadKey(m1[1]);
      return { key: k, title: raw };
    }
    return { key: zeroPadKey(raw), title: raw };
  }

  const results = [];

  if (isMulti) {
    // Group entries by top-level folder
    const groups = new Map(); // folder -> entries[]
    for (const e of imgEntries) {
      const [folder, ...rest] = e.path.split(SEP);
      if (!folder || !rest.length) continue; // skip any root-level images
      if (!groups.has(folder)) groups.set(folder, []);
      groups.get(folder).push(e);
    }
    for (const [folder, entries] of groups) {
      // Sort and cap
      entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
      const files = entries.slice(0, 300);
      const { key, title } = deriveFromFolder(folder);
      const baseDir = path.join(__dirname, 'data', 'manga', malId, key);
      await fs.promises.mkdir(baseDir, { recursive: true });
      const written = [];
      let idx = 0;
      for (const entry of files) {
        idx += 1;
        const ext = extFromName(entry.path);
        const fname = `${pad(idx)}.${ext}`;
        const dest = path.join(baseDir, fname);
        const readStream = await entry.stream();
        await new Promise((resolve, reject) => {
          const ws = fs.createWriteStream(dest);
          readStream.pipe(ws);
          ws.on('finish', () => ws.close(resolve));
          ws.on('error', reject);
          readStream.on('error', reject);
        });
        written.push({ idx, rel: path.join('manga', malId, key, fname) });
      }
      await db.query(
        'INSERT INTO chapters_local (mal_id, chapter_key, title, lang, pages) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE title = VALUES(title), lang = VALUES(lang), pages = VALUES(pages)',
        [malId, key, title, lang, written.length]
      );
      for (const p of written) {
        await db.query(
          'INSERT INTO chapter_pages_local (mal_id, chapter_key, page_index, file_path) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE file_path = VALUES(file_path)',
          [malId, key, p.idx, p.rel.replace(/\\/g, '/')]
        );
      }
      results.push({ chapterKey: key, title, pages: written.length });
    }
    const total = results.reduce((a, b) => a + (b.pages || 0), 0);
    return { multi: true, pages: total, chapters: results };
  }

  // Single-chapter fallback (existing behavior)
  imgEntries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
  const files = imgEntries.slice(0, 300);
  const baseDir = path.join(__dirname, 'data', 'manga', malId, chapterKeyFallback);
  await fs.promises.mkdir(baseDir, { recursive: true });
  const written = [];
  let idx = 0;
  for (const entry of files) {
    idx += 1;
    const ext = extFromName(entry.path);
    const fname = `${pad(idx)}.${ext}`;
    const dest = path.join(baseDir, fname);
    const readStream = await entry.stream();
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(dest);
      readStream.pipe(ws);
      ws.on('finish', () => ws.close(resolve));
      ws.on('error', reject);
      readStream.on('error', reject);
    });
    written.push({ idx, rel: path.join('manga', malId, chapterKeyFallback, fname) });
  }
  await db.query(
    'INSERT INTO chapters_local (mal_id, chapter_key, title, lang, pages) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE title = VALUES(title), lang = VALUES(lang), pages = VALUES(pages)',
    [malId, chapterKeyFallback, titleFallback, lang, written.length]
  );
  for (const p of written) {
    await db.query(
      'INSERT INTO chapter_pages_local (mal_id, chapter_key, page_index, file_path) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE file_path = VALUES(file_path)',
      [malId, chapterKeyFallback, p.idx, p.rel.replace(/\\/g, '/')]
    );
  }
  return { pages: written.length, chapterKey: chapterKeyFallback, title: titleFallback };
}

app.post('/api/admin/manga/:malId/ingest-cbz', adminRateLimit, requireAdminKey, upload.single('file'), async (req, res) => {
  try {
    const malId = String(req.params.malId);
    if (!malId) return res.status(400).json({ error: 'Missing malId' });
    if (!req.file) return res.status(400).json({ error: 'Missing CBZ file (field name: file)' });
    const out = await ingestCbzFromPath(malId, req.file.path, req.file.originalname, req.body || {});
    try { await fs.promises.unlink(req.file.path); } catch {}
    return res.json({ ok: true, ...out });
  } catch (e) {
    console.error('[ADMIN INGEST CBZ ERROR]', e);
    return res.status(500).json({ error: 'CBZ ingest failed' });
  }
});

// Auto-import watcher: scans incoming-cbz/<malId> for .cbz and ingests automatically
setInterval(async () => {
  try {
    const entries = await fs.promises.readdir(INCOMING_CBZ_DIR, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const malId = ent.name;
      const dir = path.join(INCOMING_CBZ_DIR, malId);
      const importedDir = path.join(dir, '_imported');
      const failedDir = path.join(dir, '_failed');
      await fs.promises.mkdir(importedDir, { recursive: true });
      await fs.promises.mkdir(failedDir, { recursive: true });
      const files = await fs.promises.readdir(dir);
      for (const name of files) {
        if (!/\.cbz$/i.test(name)) continue;
        const full = path.join(dir, name);
        try {
          const out = await ingestCbzFromPath(String(malId), full, name, {});
          const dest = path.join(importedDir, name);
          await fs.promises.rename(full, dest);
          console.log(`[AUTO-IMPORT] Imported ${name} for MAL ${malId}:`, out.pages, 'pages');
        } catch (e) {
          console.warn('[AUTO-IMPORT ERROR]', name, e && e.message ? e.message : e);
          try { await fs.promises.rename(full, path.join(failedDir, name)); } catch {}
        }
      }
    }
  } catch (e) {
    // ignore
  }
}, 15000);

// Start a Benny-Scraper job which outputs CBZ files into incoming-cbz/<malId>
app.post('/api/admin/benny/scrape', adminRateLimit, requireAdminKey, express.json(), async (req, res) => {
  try {
    const { malId, tocUrl } = req.body || {};
    if (!malId || !tocUrl) return res.status(400).json({ error: 'Missing malId or tocUrl' });
    const outDir = path.join(INCOMING_CBZ_DIR, String(malId));
    await fs.promises.mkdir(outDir, { recursive: true });

    const id = String(++bennySeq);
    const job = { id, startedAt: Date.now(), malId: String(malId), tocUrl: String(tocUrl), cmd: '', status: 'running', code: null, logs: [] };
    bennyJobs.set(id, job);

    let child;
    if (BENNY_CMD_TEMPLATE) {
      // Shell mode using template
      const cmd = BENNY_CMD_TEMPLATE
        .replace('{out}', outDir.replace(/\\/g, '/'))
        .replace('{toc}', String(tocUrl));
      job.cmd = cmd;
      child = spawn(cmd, { shell: true, cwd: BENNY_CWD });
    } else {
      // Direct exe mode (no shell)
      if (!fs.existsSync(BENNY_EXE)) {
        job.status = 'error';
        job.logs.push('Executable not found: ' + BENNY_EXE + '\nSet BENNY_SCRAPER_EXE or BENNY_SCRAPER_CMD.');
        return res.status(500).json({ error: 'Benny executable not found', exe: BENNY_EXE });
      }
      const args = ['--manga-save-location', outDir, '--single-file', 'N', String(tocUrl)];
      job.cmd = [BENNY_EXE, ...args].join(' ');
      child = spawn(BENNY_EXE, args, { cwd: BENNY_CWD, windowsHide: true });
    }
    child.stdout.on('data', (d) => { const s = d.toString(); job.logs.push(s); if (job.logs.length > 500) job.logs.shift(); });
    child.stderr.on('data', (d) => { const s = d.toString(); job.logs.push(s); if (job.logs.length > 500) job.logs.shift(); });
    child.on('exit', (code) => { job.status = 'finished'; job.code = code; });
    child.on('error', (err) => { job.status = 'error'; job.logs.push(String(err)); });

    return res.json({ ok: true, jobId: id, cmd: job.cmd, outDir });
  } catch (e) {
    console.error('[BENNY SCRAPE ERROR]', e);
    return res.status(500).json({ error: 'Failed to start scraper' });
  }
});

// Get job status
app.get('/api/admin/benny/jobs/:id', adminRateLimit, requireAdminKey, async (req, res) => {
  const j = bennyJobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: 'Job not found' });
  return res.json({ id: j.id, status: j.status, code: j.code, startedAt: j.startedAt, malId: j.malId, tocUrl: j.tocUrl, logs: j.logs.slice(-200) });
});

// List jobs
app.get('/api/admin/benny/jobs', adminRateLimit, requireAdminKey, async (req, res) => {
  const items = Array.from(bennyJobs.values()).map(j => ({ id: j.id, status: j.status, code: j.code, startedAt: j.startedAt, malId: j.malId, tocUrl: j.tocUrl }));
  return res.json({ rows: items });
});

// Get show info (title, description, image, genres, release_year)
app.get('/api/shows/:showId', async (req, res, next) => {
  try {
    const showId = parseInt(req.params.showId, 10);
    if (!Number.isFinite(showId)) return next('route'); // allow '/api/shows/search' to match later
    if (!showId) return res.status(400).json({ error: 'Invalid showId' });
    const [[show]] = await db.query('SELECT id, title, slug, description, image_url, release_year, genres FROM shows WHERE id = ?', [showId]);
    if (!show) return res.status(404).json({ error: 'Show not found' });
    // Get genres as array
    const [genreRows] = await db.query(
      'SELECT g.name FROM show_genres sg JOIN genres g ON g.id = sg.genre_id WHERE sg.show_id = ?',
      [showId]
    );
    show.genres = genreRows.map(r => r.name);
    res.json(show);
  } catch (err) {
    console.error('[SHOW INFO ERROR]', err);
    res.status(500).json({ error: 'Failed to get show info' });
  }
});

// Public: Search shows by title or slug with optional remote TMDB TV search
// GET /api/shows/search?q=...&page=1&limit=24&onlyLocal=true|false
app.get('/api/shows/search', async (req, res) => {
  try {
    const qStr = (req.query.q || '').toString().trim();
    const page = Math.max(1, parseInt((req.query.page || '1').toString(), 10));
    const limit = Math.min(50, Math.max(1, parseInt((req.query.limit || '24').toString(), 10)));
    const onlyLocal = String(req.query.onlyLocal || '').toLowerCase() === '1' || String(req.query.onlyLocal || '').toLowerCase() === 'true';
    if (!qStr) return res.status(400).json({ error: 'Missing q' });

    // Helper: local DB search
    async function doLocalSearch() {
      const like = `%${qStr}%`;
      const offset = (page - 1) * limit;
      const [rows] = await db.query(
        `SELECT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.release_year
         FROM shows s
         WHERE s.title LIKE ? OR s.slug LIKE ?
         ORDER BY s.release_year DESC, s.id DESC
         LIMIT ? OFFSET ?`,
        [like, like, limit, offset]
      );
      return rows.map(r => ({
        id: r.id,
        slug: r.slug,
        title: r.title,
        image_url: r.image_url,
        backdrop_url: r.backdrop_url,
        release_year: r.release_year
      }));
    }
    async function doLocalCount() {
      const like = `%${qStr}%`;
      const [[row]] = await db.query(
        `SELECT COUNT(*) AS cnt
         FROM shows s
         WHERE s.title LIKE ? OR s.slug LIKE ?`,
        [like, like]
      );
      return Number(row?.cnt || 0);
    }

    if (onlyLocal) {
      const [results, total] = await Promise.all([doLocalSearch(), doLocalCount()]);
      console.log(`[SEARCH local] q="${qStr}" page=${page} limit=${limit} count=${results.length} total=${total}`);
      return res.json({ results, page, limit, total, onlyLocal: true });
    }

    // Remote search (TMDB TV) with graceful fallback
    try {
      const TMDB_API_KEY = '8403e92e3b399acad13613d17db5b3db';
      const TMDB_IMG = 'https://image.tmdb.org/t/p/w500';
      const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/original';
      const base = 'https://api.themoviedb.org/3/search/tv';
      const qs = new URLSearchParams({ api_key: TMDB_API_KEY, query: qStr, page: String(page), include_adult: 'false' }).toString();
      const url = `${base}?${qs}`;
      const json = await fetchJsonAny(url);
      const arr = Array.isArray(json && json.results) ? json.results : [];
      const results = arr.slice(0, limit).map(it => ({
        id: null,
        tmdbId: it.id,
        slug: null,
        title: it.name || 'Untitled',
        image_url: it.poster_path ? (TMDB_IMG + it.poster_path) : null,
        backdrop_url: it.backdrop_path ? ('https://image.tmdb.org/t/p/original' + it.backdrop_path) : null,
        release_year: it.first_air_date && it.first_air_date.slice(0,4) ? parseInt(it.first_air_date.slice(0,4), 10) : null
      }));
      const total = Number(json.total_results || 0);
      console.log(`[SEARCH tmdb] q="${qStr}" page=${page} limit=${limit} count=${results.length} total=${total}`);
      return res.json({ results, page, limit, total, onlyLocal: false });
    } catch (err) {
      console.warn('[TMDB SEARCH FALLBACK]', err?.message || err);
      const [results, total] = await Promise.all([doLocalSearch(), doLocalCount()]);
      console.log(`[SEARCH fallback-local] q="${qStr}" page=${page} limit=${limit} count=${results.length} total=${total}`);
      return res.json({ results, page, limit, total, onlyLocal: true, note: 'fallback-local' });
    }
  } catch (e) {
    console.error('[SHOWS SEARCH ERROR]', e);
    res.status(502).json({ error: 'Failed to search shows' });
  }
});

// Admin: List shows with optional type/search filters (for Admin UI)
// Query: type=all|tv|movie, page=1, limit=50, search=...
app.get('/api/admin/shows', adminRateLimit, requireAdminKey, async (req, res) => {
  try {
    const type = (req.query.type || 'all').toString();
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
    const offset = (page - 1) * limit;
    const search = (req.query.search || '').toString().trim();

    const where = [];
    const params = [];
    if (type === 'tv') {
      where.push("EXISTS (SELECT 1 FROM show_external_ids se WHERE se.show_id = s.id AND se.source = 'tmdb_tv')");
    } else if (type === 'movie') {
      where.push("EXISTS (SELECT 1 FROM show_external_ids se WHERE se.show_id = s.id AND se.source = 'tmdb_movie')");
    }
    if (search) {
      where.push('(s.title LIKE ? OR s.slug LIKE ?)');
      params.push(`%${search}%`, `%${search}%`);
    }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const [rows] = await db.query(
      `SELECT s.id, s.title, s.slug, s.image_url, s.release_year,
              (SELECT CASE WHEN se.source = 'tmdb_tv' THEN 'tv' WHEN se.source = 'tmdb_movie' THEN 'movie' ELSE NULL END
               FROM show_external_ids se WHERE se.show_id = s.id LIMIT 1) AS type
       FROM shows s
       ${whereSql}
       ORDER BY s.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ page, limit, rows });
  } catch (err) {
    console.error('[ADMIN LIST SHOWS ERROR]', err);
    res.status(500).json({ error: 'Failed to list shows' });
  }
});

// Internal helpers to update TV/Movie using same logic as seeding routes
// Vidsrc allowlist check (tv/movie TMDB IDs). Caches for 12h.
const _ALLOWLIST_CACHE = { tv: null, movie: null, ts: 0 };
async function _fetchAllowlist(kind) {
  const urls = {
    tv: 'https://vidsrc.me/ids/tv_tmdb.txt',
    movie: 'https://vidsrc.me/ids/mov_tmdb.txt',
  };
  const url = urls[kind];
  console.log(`[VIDSRC] Fetching allowlist: ${kind} -> ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch vidsrc ${kind} allowlist`);
  const text = await res.text();
  const set = new Set(
    text
      .split(/\r?\n/) 
      .map(l => l.trim())
      .filter(l => l && /^\d+$/.test(l))
  );
  console.log(`[VIDSRC] Loaded ${set.size} ${kind} ids`);
  return set;
}
async function isTmdbIdAllowed(kind, id) {
  const now = Date.now();
  const maxAgeMs = 12 * 60 * 60 * 1000; // 12h
  if (!_ALLOWLIST_CACHE.tv || !_ALLOWLIST_CACHE.movie || (now - _ALLOWLIST_CACHE.ts) > maxAgeMs) {
    try {
      const [tvSet, mvSet] = await Promise.all([
        _fetchAllowlist('tv'),
        _fetchAllowlist('movie')
      ]);
      _ALLOWLIST_CACHE.tv = tvSet;
      _ALLOWLIST_CACHE.movie = mvSet;
      _ALLOWLIST_CACHE.ts = now;
    } catch (e) {
      console.warn('[VIDSRC ALLOWLIST WARN]', e.message || e);
      // If allowlist cannot be fetched, be conservative and disallow to avoid broken embeds
      return false;
    }
  }
  const idStr = String(id);
  const allowed = kind === 'tv' ? _ALLOWLIST_CACHE.tv.has(idStr) : _ALLOWLIST_CACHE.movie.has(idStr);
  console.log(`[VIDSRC] Check ${kind} tmdb=${idStr} -> ${allowed ? 'ALLOWED' : 'DENY'}`);
  return allowed;
}
async function updateTvFromTmdb(tmdbShowId, showSlug, serverName = 'Server A', fallbackEpisodeImage = 'static/images/placeholders/episode-missing.png') {
  if (!(await isTmdbIdAllowed('tv', tmdbShowId))) {
    throw new Error('TMDB TV id not allowed by vidsrc list; skipped');
  }
  const TMDB_API_KEY = '8403e92e3b399acad13613d17db5b3db';
  const EMBED_BASE = 'https://vidsrc.me/embed';
  const PLAYER_COLOR = '15006D';
  const TMDB_IMG = 'https://image.tmdb.org/t/p/w500';
  const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/original';

  const showUrl = `https://api.themoviedb.org/3/tv/${tmdbShowId}?api_key=${TMDB_API_KEY}`;
  const showJson = await fetchJson(showUrl);
  if (!showJson || !showJson.name) throw new Error('TMDB show not found');
  const title = showJson.name;
  const description = showJson.overview || null;
  const genreNames = Array.isArray(showJson.genres) ? showJson.genres.map(g => g.name) : [];
  const genres = genreNames.length ? genreNames.join(',') : null;
  const image_url = showJson.poster_path ? (TMDB_IMG + showJson.poster_path) : null;
  const backdrop_url = showJson.backdrop_path ? (TMDB_BACKDROP + showJson.backdrop_path) : null;
  const release_year = (showJson.first_air_date && showJson.first_air_date.slice(0,4)) ? parseInt(showJson.first_air_date.slice(0,4), 10) : null;

  await db.query(
    `INSERT INTO shows (title, slug, description, genres, image_url, backdrop_url, release_year)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE title=VALUES(title), description=VALUES(description), genres=VALUES(genres), image_url=VALUES(image_url), backdrop_url=VALUES(backdrop_url), release_year=VALUES(release_year)`,
    [title, showSlug, description, genres, image_url, backdrop_url, release_year]
  );
  const [[showRow]] = await db.query('SELECT id FROM shows WHERE slug = ? LIMIT 1', [showSlug]);
  const showId = showRow.id;
  await mapAndInsertGenresForShow(showId, genreNames);
  await db.query('INSERT INTO show_external_ids (show_id, source, external_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE external_id = VALUES(external_id)', [showId, 'tmdb_tv', String(tmdbShowId)]);

  const seasons = Array.isArray(showJson.seasons) ? showJson.seasons : [];
  let episodesInserted = 0, episodesUpdated = 0, serversUpserted = 0;
  for (const s of seasons) {
    const seasonNumber = s.season_number;
    if (!Number.isInteger(seasonNumber) || seasonNumber <= 0) continue;
    const seasonUrl = `https://api.themoviedb.org/3/tv/${tmdbShowId}/season/${seasonNumber}?api_key=${TMDB_API_KEY}`;
    const seasonJson = await fetchJson(seasonUrl);
    const eps = Array.isArray(seasonJson.episodes) ? seasonJson.episodes : [];
    for (const ep of eps) {
      const epNum = ep.episode_number;
      if (!Number.isInteger(epNum)) continue;
      const epTitle = ep.name || `Episode ${epNum}`;
      const epImage = ep.still_path ? (TMDB_IMG + ep.still_path) : fallbackEpisodeImage;
      const [[existingEp]] = await db.query('SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?', [showId, seasonNumber, epNum]);
      if (existingEp) {
        await db.query('UPDATE episodes SET title = ?, image_url = ? WHERE id = ?', [epTitle, epImage, existingEp.id]);
        episodesUpdated++;
      } else {
        await db.query('INSERT INTO episodes (show_id, season_number, episode_number, title, image_url) VALUES (?, ?, ?, ?, ?)', [showId, seasonNumber, epNum, epTitle, epImage]);
        episodesInserted++;
      }
      const [[epRow]] = await db.query('SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?', [showId, seasonNumber, epNum]);
      const episodeId = epRow.id;
      const base = EMBED_BASE.replace(/\/$/, '');
      const q = new URLSearchParams({ tmdb: String(tmdbShowId), season: String(seasonNumber), episode: String(epNum) });
      const link = `${base}/tv?${q.toString()}`;
      const [[existingSrv]] = await db.query('SELECT id FROM episode_servers WHERE episode_id = ? AND server_name = ?', [episodeId, serverName]);
      if (!existingSrv) {
        await db.query('INSERT INTO episode_servers (episode_id, server_name, link) VALUES (?, ?, ?)', [episodeId, serverName, link]);
      } else {
        await db.query('UPDATE episode_servers SET link = ? WHERE id = ?', [link, existingSrv.id]);
      }
      serversUpserted++;
    }
  }
  return { showId, episodesInserted, episodesUpdated, serversUpserted };
}

async function updateMovieFromTmdb(tmdbMovieId, showSlug, serverName = 'Server A', fallbackEpisodeImage = 'static/images/placeholders/episode-missing.png') {
  if (!(await isTmdbIdAllowed('movie', tmdbMovieId))) {
    throw new Error('TMDB Movie id not allowed by vidsrc list; skipped');
  }
  const TMDB_API_KEY = '8403e92e3b399acad13613d17db5b3db';
  const EMBED_BASE = 'https://vidsrc.me/embed';
  const PLAYER_COLOR = '15006D';
  const TMDB_IMG = 'https://image.tmdb.org/t/p/w500';

  const movieUrl = `https://api.themoviedb.org/3/movie/${tmdbMovieId}?api_key=${TMDB_API_KEY}`;
  const movieJson = await fetchJson(movieUrl);
  if (!movieJson || !movieJson.title) throw new Error('TMDB movie not found');
  const title = movieJson.title;
  const description = movieJson.overview || null;
  const genreNames = Array.isArray(movieJson.genres) ? movieJson.genres.map(g => g.name) : [];
  const genres = genreNames.length ? genreNames.join(',') : null;
  const image_url = movieJson.poster_path ? (TMDB_IMG + movieJson.poster_path) : null;
  const backdrop_url = movieJson.backdrop_path ? (TMDB_BACKDROP + movieJson.backdrop_path) : null;
  const release_year = (movieJson.release_date && movieJson.release_date.slice(0,4)) ? parseInt(movieJson.release_date.slice(0,4), 10) : null;
  await db.query(
    `INSERT INTO shows (title, slug, description, genres, image_url, backdrop_url, release_year)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE title=VALUES(title), description=VALUES(description), genres=VALUES(genres), image_url=VALUES(image_url), backdrop_url=VALUES(backdrop_url), release_year=VALUES(release_year)`,
    [title, showSlug, description, genres, image_url, backdrop_url, release_year]
  );
  const [[showRow]] = await db.query('SELECT id FROM shows WHERE slug = ? LIMIT 1', [showSlug]);
  const showId = showRow.id;
  await mapAndInsertGenresForShow(showId, genreNames);
  await db.query('INSERT INTO show_external_ids (show_id, source, external_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE external_id = VALUES(external_id)', [showId, 'tmdb_movie', String(tmdbMovieId)]);
  const seasonNumber = 1, epNum = 1;
  const epTitle = title;
  const epImage = image_url || fallbackEpisodeImage;
  const [[existingEp]] = await db.query('SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?', [showId, seasonNumber, epNum]);
  if (existingEp) {
    await db.query('UPDATE episodes SET title = ?, image_url = ? WHERE id = ?', [epTitle, epImage, existingEp.id]);
  } else {
    await db.query('INSERT INTO episodes (show_id, season_number, episode_number, title, image_url) VALUES (?, ?, ?, ?, ?)', [showId, seasonNumber, epNum, epTitle, epImage]);
  }
  const [[epRow]] = await db.query('SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?', [showId, seasonNumber, epNum]);
  const episodeId = epRow.id;
  const base = EMBED_BASE.replace(/\/$/, '');
  const link = `${base}/movie?tmdb=${encodeURIComponent(tmdbMovieId)}`;
  const [[existingSrv]] = await db.query('SELECT id FROM episode_servers WHERE episode_id = ? AND server_name = ?', [episodeId, serverName]);
  if (!existingSrv) {
    await db.query('INSERT INTO episode_servers (episode_id, server_name, link) VALUES (?, ?, ?)', [episodeId, serverName, link]);
  } else {
    await db.query('UPDATE episode_servers SET link = ? WHERE id = ?', [link, existingSrv.id]);
  }
  return { showId };
}

// Admin: Bulk seed movies/shows
// Body: { items: [ { kind: 'tv'|'movie', tmdbId: number, slug: string, serverName?, fallbackEpisodeImage? } ] }
app.post('/api/admin/seed-bulk', adminRateLimit, requireAdminKey, async (req, res) => {
  try {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'items[] is required' });
    const results = [];
    for (const it of items) {
      const kind = (it.kind || 'tv').toLowerCase();
      const tmdbId = Number(it.tmdbId);
      const slug = it.slug;
      const serverName = it.serverName || 'Server A';
      const fallbackImage = it.fallbackEpisodeImage || 'static/images/placeholders/episode-missing.png';
      if (!tmdbId || !slug) { results.push({ ok: false, error: 'Missing tmdbId or slug', item: it }); continue; }

      // Skip duplicates: slug already exists
      const [[slugRow]] = await db.query('SELECT id FROM shows WHERE slug = ? LIMIT 1', [slug]);
      if (slugRow) { results.push({ ok: true, skipped: true, reason: 'Slug already exists', slug, item: it }); continue; }

      // Skip duplicates: external mapping already exists
      const source = kind === 'movie' ? 'tmdb_movie' : 'tmdb_tv';
      const [[mapRow]] = await db.query('SELECT show_id FROM show_external_ids WHERE source = ? AND external_id = ? LIMIT 1', [source, String(tmdbId)]);
      if (mapRow) { results.push({ ok: true, skipped: true, reason: 'TMDB already mapped', slug, tmdbId, item: it }); continue; }

      try {
        if (kind === 'movie') {
          const r = await updateMovieFromTmdb(tmdbId, slug, serverName, fallbackImage);
          results.push({ ok: true, kind, slug, ...r });
        } else {
          const r = await updateTvFromTmdb(tmdbId, slug, serverName, fallbackImage);
          results.push({ ok: true, kind, slug, ...r });
        }
      } catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        if (msg.includes('not allowed by vidsrc list; skipped')) {
          results.push({ ok: true, skipped: true, reason: 'Not in vidsrc allowlist', item: it });
        } else {
          results.push({ ok: false, error: msg, item: it });
        }
      }
    }
    res.json({ success: true, results });
  } catch (err) {
    console.error('[ADMIN BULK SEED ERROR]', err);
    res.status(500).json({ error: 'Failed bulk seeding' });
  }
});

// Admin: Update all shows using stored TMDB mappings
app.post('/api/admin/update-all', adminRateLimit, requireAdminKey, async (req, res) => {
  try {
    const [[countRow]] = await db.query('SELECT COUNT(*) AS c FROM show_external_ids');
    const total = countRow.c || 0;
    const [rows] = await db.query('SELECT se.show_id, se.source, se.external_id, s.slug FROM show_external_ids se JOIN shows s ON s.id = se.show_id ORDER BY se.show_id');
    const results = [];
    for (const r of rows) {
      try {
        if (r.source === 'tmdb_movie') {
          try {
            const mv = await updateMovieFromTmdb(Number(r.external_id), r.slug);
            results.push({ ok: true, type: 'movie', slug: r.slug, ...mv });
          } catch (e) {
            const msg = (e && e.message) ? e.message : String(e);
            if (msg.includes('not allowed by vidsrc list; skipped')) {
              results.push({ ok: true, skipped: true, type: 'movie', slug: r.slug, reason: 'Not in vidsrc allowlist' });
            } else {
              results.push({ ok: false, type: 'movie', slug: r.slug, error: msg });
            }
          }
        } else if (r.source === 'tmdb_tv') {
          try {
            const tv = await updateTvFromTmdb(Number(r.external_id), r.slug);
            results.push({ ok: true, type: 'tv', slug: r.slug, ...tv });
          } catch (e) {
            const msg = (e && e.message) ? e.message : String(e);
            if (msg.includes('not allowed by vidsrc list; skipped')) {
              results.push({ ok: true, skipped: true, type: 'tv', slug: r.slug, reason: 'Not in vidsrc allowlist' });
            } else {
              results.push({ ok: false, type: 'tv', slug: r.slug, error: msg });
            }
          }
        } else {
          results.push({ ok: false, slug: r.slug, error: 'Unknown source ' + r.source });
        }
      } catch (e) {
        const msg = (e && e.message) ? e.message : String(e);
        if (msg.includes('not allowed by vidsrc list; skipped')) {
          results.push({ ok: true, skipped: true, slug: r.slug, reason: 'Not in vidsrc allowlist' });
        } else {
          results.push({ ok: false, slug: r.slug, error: msg });
        }
      }
    }
    res.json({ success: true, total, updated: results.length, results });
  } catch (err) {
    console.error('[ADMIN UPDATE ALL ERROR]', err);
    res.status(500).json({ error: 'Failed to update all shows' });
  }
});

// Daily scheduler to run update-all at 05:00 server time
function scheduleDailyUpdate(hour = 5, minute = 0) {
  function msUntilNext() {
    const now = new Date();
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    return next - now;
  }
  async function runUpdate() {
    try {
      console.log(`[SCHEDULER] Running daily update at ${new Date().toISOString()}`);
      // Reuse the internal logic directly
      const [rows] = await db.query('SELECT se.show_id, se.source, se.external_id, s.slug FROM show_external_ids se JOIN shows s ON s.id = se.show_id');
      for (const r of rows) {
        try {
          if (r.source === 'tmdb_movie') await updateMovieFromTmdb(Number(r.external_id), r.slug);
          else if (r.source === 'tmdb_tv') await updateTvFromTmdb(Number(r.external_id), r.slug);
        } catch (e) {
          console.warn('[SCHEDULER UPDATE WARN]', r.slug, e.message);
        }
      }
    } catch (e) {
      console.error('[SCHEDULER ERROR]', e);
    } finally {
      setTimeout(runUpdate, msUntilNext());
    }
  }
  setTimeout(runUpdate, msUntilNext());
}
scheduleDailyUpdate(5, 0);

// Get all seasons and episodes for a show, grouped by season
app.get('/api/shows/:showId/seasons', async (req, res) => {
  try {
    const showId = parseInt(req.params.showId, 10);
    if (!showId) return res.status(400).json({ error: 'Invalid showId' });
    const [eps] = await db.query(
      'SELECT id, season_number, episode_number, title, image_url FROM episodes WHERE show_id = ? ORDER BY season_number, episode_number',
      [showId]
    );
    // Group by season_number
    const seasons = {};
    for (const ep of eps) {
      if (!seasons[ep.season_number]) seasons[ep.season_number] = [];
      seasons[ep.season_number].push(ep);
    }
    res.json(seasons);
  } catch (err) {
    console.error('[SHOW SEASONS ERROR]', err);
    res.status(500).json({ error: 'Failed to get seasons/episodes' });
  }
});

// Get all servers for an episode
app.get('/api/episodes/:episodeId/servers', async (req, res) => {
  try {
    const episodeId = parseInt(req.params.episodeId, 10);
    if (!episodeId) return res.status(400).json({ error: 'Invalid episodeId' });
    const [servers] = await db.query(
      'SELECT id, server_name, link FROM episode_servers WHERE episode_id = ?',
      [episodeId]
    );
    res.json(servers);
  } catch (err) {
    console.error('[EPISODE SERVERS ERROR]', err);
    res.status(500).json({ error: 'Failed to get episode servers' });
  }
});

// Upsert continue_watching (user progress) — supports per-episode if schema has columns
app.post('/api/continue_watching', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated.' });
  const show_id = Number(req.body.show_id);
  // Back-compat: accept either position_seconds or progress_seconds
  const progress_seconds = Number(
    typeof req.body.progress_seconds === 'number' ? req.body.progress_seconds : req.body.position_seconds
  );
  const season_number = req.body.season_number ? Number(req.body.season_number) : null;
  const episode_number = req.body.episode_number ? Number(req.body.episode_number) : null;
  const duration_seconds = req.body.duration_seconds ? Number(req.body.duration_seconds) : null;
  if (!show_id || !Number.isFinite(progress_seconds)) {
    return res.status(400).json({ error: 'Missing show_id or progress_seconds' });
  }
  try {
    // Try per-episode schema first (season_number, episode_number, duration_seconds)
    await db.query(
      `INSERT INTO continue_watching (user_id, show_id, season_number, episode_number, position_seconds, duration_seconds, last_watched_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE season_number = VALUES(season_number), episode_number = VALUES(episode_number), position_seconds = VALUES(position_seconds), duration_seconds = VALUES(duration_seconds), last_watched_at = NOW()`,
      [req.session.userId, show_id, season_number, episode_number, progress_seconds, duration_seconds]
    );
    return res.json({ success: true, mode: 'episode' });
  } catch (err) {
    // Fallback to legacy schema (no season/episode/duration columns)
    if (err && err.code === 'ER_BAD_FIELD_ERROR') {
      try {
        await db.query(
          `INSERT INTO continue_watching (user_id, show_id, position_seconds, last_watched_at)
           VALUES (?, ?, ?, NOW())
           ON DUPLICATE KEY UPDATE position_seconds = VALUES(position_seconds), last_watched_at = NOW()`,
          [req.session.userId, show_id, progress_seconds]
        );
        return res.json({ success: true, mode: 'legacy' });
      } catch (e2) {
        console.error('[CONTINUE WATCHING LEGACY ERROR]', e2);
        return res.status(500).json({ error: 'Failed to update progress' });
      }
    }
    console.error('[CONTINUE WATCHING ERROR]', err);
    res.status(500).json({ error: 'Failed to update progress' });
  }
});

// Aliases for dashed path (frontend may request /api/continue-watching)
app.get('/api/continue-watching', (req, res) => {
  res.redirect(307, '/api/continue_watching');
});
app.post('/api/continue-watching', (req, res) => {
  res.redirect(307, '/api/continue_watching');
});
app.delete('/api/continue-watching/:showId', (req, res) => {
  res.redirect(307, `/api/continue_watching/${encodeURIComponent(req.params.showId)}`);
});

// List continue_watching for current user (try per-episode fields; fallback legacy)
app.get('/api/continue_watching', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated.' });
  try {
    try {
      // Attempt to read episode-aware columns
      const [rows] = await db.query(
        `SELECT cw.show_id AS id, s.title, s.slug, s.image_url,
                cw.season_number, cw.episode_number, cw.position_seconds, cw.duration_seconds, cw.last_watched_at
         FROM (
           SELECT * FROM continue_watching WHERE user_id = ?
         ) cw
         JOIN (
           SELECT show_id, MAX(last_watched_at) AS max_ts
           FROM continue_watching WHERE user_id = ?
           GROUP BY show_id
         ) dedup ON dedup.show_id = cw.show_id AND dedup.max_ts = cw.last_watched_at
         JOIN shows s ON s.id = cw.show_id
         ORDER BY cw.last_watched_at DESC
         LIMIT 50`,
        [req.session.userId, req.session.userId]
      );
      return res.json({ items: rows });
    } catch (e1) {
      if (e1 && e1.code !== 'ER_BAD_FIELD_ERROR') throw e1;
      // Fallback legacy select
      const [rows] = await db.query(
        `SELECT cw.show_id AS id, s.title, s.slug, s.image_url,
                cw.position_seconds, cw.last_watched_at
         FROM (
           SELECT * FROM continue_watching WHERE user_id = ?
         ) cw
         JOIN (
           SELECT show_id, MAX(last_watched_at) AS max_ts
           FROM continue_watching WHERE user_id = ?
           GROUP BY show_id
         ) dedup ON dedup.show_id = cw.show_id AND dedup.max_ts = cw.last_watched_at
         JOIN shows s ON s.id = cw.show_id
         ORDER BY cw.last_watched_at DESC
         LIMIT 50`,
        [req.session.userId, req.session.userId]
      );
      return res.json({ items: rows });
    }
  } catch (err) {
    console.error('[CONTINUE WATCHING LIST ERROR]', err);
    res.status(500).json({ error: 'Failed to load continue watching' });
  }
});

// Delete a continue_watching entry for current user
app.delete('/api/continue_watching/:showId', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not authenticated.' });
  const showId = parseInt(req.params.showId, 10);
  if (!showId) return res.status(400).json({ error: 'Invalid showId' });
  try {
    const [result] = await db.query(
      'DELETE FROM continue_watching WHERE user_id = ? AND show_id = ? LIMIT 1',
      [req.session.userId, showId]
    );
    res.json({ success: true, removed: result.affectedRows });
  } catch (err) {
    console.error('[CONTINUE WATCHING DELETE ERROR]', err);
    res.status(500).json({ error: 'Failed to remove item' });
  }
});

// Home rows endpoint
app.get('/api/home/rows', async (req, res) => {
  try {
    const userId = req.session && req.session.userId ? req.session.userId : null;

    // 1) Recommended: personalized by user's top genres in last 30 days; fallback to newest
    let recommended = [];
    if (userId) {
      const [topGenreRows] = await db.query(
        `SELECT g.name, COUNT(*) AS cnt
         FROM continue_watching cw
         JOIN show_genres sg ON sg.show_id = cw.show_id
         JOIN genres g ON g.id = sg.genre_id
         WHERE cw.user_id = ? AND cw.last_watched_at >= NOW() - INTERVAL 30 DAY
         GROUP BY g.name
         ORDER BY cnt DESC
         LIMIT 3`,
        [userId]
      );
      const topGenres = topGenreRows.map(r => r.name);
      if (topGenres.length) {
        const inPlaceholders = topGenres.map(() => '?').join(',');
        const params = [...topGenres, userId, userId];
        const [rec] = await db.query(
          `SELECT DISTINCT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.release_year
           FROM shows s
           JOIN show_genres sg ON sg.show_id = s.id
           JOIN genres g ON g.id = sg.genre_id
           WHERE g.name IN (${inPlaceholders})
             AND s.id NOT IN (
               SELECT show_id FROM continue_watching WHERE user_id = ?
               UNION
               SELECT show_id FROM watchlist WHERE user_id = ?
             )
           ORDER BY COALESCE(s.release_year, 0) DESC, s.id DESC
           LIMIT 24`,
          params
        );
        recommended = rec;
      }
    }
    if (!recommended.length) {
      const [rec] = await db.query(
        `SELECT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres, s.release_year,
                MAX(e.id) AS last_ep_insert
         FROM shows s
         LEFT JOIN episodes e ON e.show_id = s.id
         WHERE s.image_url IS NOT NULL
         GROUP BY s.id
         ORDER BY last_ep_insert DESC, s.id DESC
         LIMIT 24`
      );
      recommended = rec;
    }

    // 2) Trending: activity in last 14 days; fallback to episode count
    let trending = [];
    const [trendActive] = await db.query(
      `SELECT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres,
              COUNT(cw.id) AS watch_count,
              COUNT(wl.id) AS wish_count,
              GREATEST(
                COALESCE(MAX(cw.last_watched_at), '1970-01-01'),
                COALESCE(MAX(wl.created_at), '1970-01-01')
              ) AS last_activity
       FROM shows s
       LEFT JOIN continue_watching cw
         ON cw.show_id = s.id
        AND cw.last_watched_at >= NOW() - INTERVAL 14 DAY
       LEFT JOIN watchlist wl
         ON wl.show_id = s.id
        AND wl.created_at >= NOW() - INTERVAL 14 DAY
       GROUP BY s.id
       HAVING watch_count > 0 OR wish_count > 0
       ORDER BY (watch_count * 2 + wish_count) DESC, last_activity DESC
       LIMIT 24`
    );
    trending = trendActive;
    if (!trending.length) {
      const [trendFallback] = await db.query(
        `SELECT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres, COUNT(e.id) AS ep_count
         FROM shows s
         LEFT JOIN episodes e ON e.show_id = s.id
         GROUP BY s.id
         ORDER BY ep_count DESC, s.id DESC
         LIMIT 24`
      );
      trending = trendFallback;
    }

    // 3) Newly added: order by latest inserted episode id per show (proxy for seeding recency)
    const [newReleases] = await db.query(
      `SELECT s.id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres, MAX(e.id) AS last_ep_insert
       FROM shows s
       LEFT JOIN episodes e ON e.show_id = s.id
       WHERE s.image_url IS NOT NULL
       GROUP BY s.id
       ORDER BY last_ep_insert DESC, s.id DESC
       LIMIT 24`
    );

    // 4) Continue Watching (user-specific)
    let continueWatching = [];
    if (userId) {
      try {
        const [cw] = await db.query(
          `SELECT cw.show_id AS id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres,
                  cw.season_number, cw.episode_number, cw.position_seconds, cw.duration_seconds, cw.last_watched_at
           FROM (
             SELECT * FROM continue_watching WHERE user_id = ?
           ) cw
           JOIN (
             SELECT show_id, MAX(last_watched_at) AS max_ts
             FROM continue_watching WHERE user_id = ?
             GROUP BY show_id
           ) dedup ON dedup.show_id = cw.show_id AND dedup.max_ts = cw.last_watched_at
           JOIN shows s ON s.id = cw.show_id
           ORDER BY cw.last_watched_at DESC
           LIMIT 20`,
          [userId, userId]
        );
        continueWatching = cw;
      } catch (e1) {
        if (!e1 || e1.code !== 'ER_BAD_FIELD_ERROR') throw e1;
        const [cw] = await db.query(
          `SELECT cw.show_id AS id, s.title, s.slug, s.image_url, s.backdrop_url, s.description, s.genres,
                  cw.position_seconds, cw.last_watched_at
           FROM (
             SELECT * FROM continue_watching WHERE user_id = ?
           ) cw
           JOIN (
             SELECT show_id, MAX(last_watched_at) AS max_ts
             FROM continue_watching WHERE user_id = ?
             GROUP BY show_id
           ) dedup ON dedup.show_id = cw.show_id AND dedup.max_ts = cw.last_watched_at
           JOIN shows s ON s.id = cw.show_id
           ORDER BY cw.last_watched_at DESC
           LIMIT 20`,
          [userId, userId]
        );
        continueWatching = cw;
      }
    }

    res.json({ recommended, continueWatching, trending, newReleases });
  } catch (err) {
    console.error('[HOME ROWS ERROR]', err);
    res.status(500).json({ error: 'Failed to load home rows' });
  }
});

// (moved middlewares to top)

// Watchlist endpoints (auth required)
app.get('/api/watchlist', async (req, res) => {
  try {
    const userId = req.session && req.session.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const [rows] = await db.query(
      `SELECT s.id, s.title, s.slug, s.image_url, s.genres, s.release_year, wl.created_at
       FROM watchlist wl
       JOIN shows s ON s.id = wl.show_id
       WHERE wl.user_id = ?
       ORDER BY wl.created_at DESC`,
      [userId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[WATCHLIST LIST ERROR]', err);
    res.status(500).json({ error: 'Failed to load watchlist' });
  }
});

app.get('/api/watchlist/:showId', async (req, res) => {
  try {
    const userId = req.session && req.session.userId;
    if (!userId) return res.status(200).json({ inWatchlist: false }); // not logged-in -> false
    const showId = parseInt(req.params.showId, 10);
    if (!Number.isInteger(showId)) return res.status(400).json({ error: 'Invalid showId' });
    const [rows] = await db.query('SELECT id FROM watchlist WHERE user_id = ? AND show_id = ? LIMIT 1', [userId, showId]);
    res.json({ inWatchlist: rows.length > 0 });
  } catch (err) {
    console.error('[WATCHLIST STATUS ERROR]', err);
    res.status(500).json({ error: 'Failed to load status' });
  }
});

app.post('/api/watchlist/:showId', async (req, res) => {
  try {
    const userId = req.session && req.session.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const showId = parseInt(req.params.showId, 10);
    if (!Number.isInteger(showId)) return res.status(400).json({ error: 'Invalid showId' });
    await db.query('INSERT IGNORE INTO watchlist (user_id, show_id) VALUES (?, ?)', [userId, showId]);
    res.json({ success: true });
  } catch (err) {
    console.error('[WATCHLIST ADD ERROR]', err);
    res.status(500).json({ error: 'Failed to add to watchlist' });
  }
});

app.delete('/api/watchlist/:showId', async (req, res) => {
  try {
    const userId = req.session && req.session.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });
    const showId = parseInt(req.params.showId, 10);
    if (!Number.isInteger(showId)) return res.status(400).json({ error: 'Invalid showId' });
    const [result] = await db.query('DELETE FROM watchlist WHERE user_id = ? AND show_id = ? LIMIT 1', [userId, showId]);
    res.json({ success: true, removed: result.affectedRows });
  } catch (err) {
    console.error('[WATCHLIST REMOVE ERROR]', err);
    res.status(500).json({ error: 'Failed to remove from watchlist' });
  }
});

// Home page: serve index.html at /home and redirect / to /home
app.get('/home', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/', (req, res) => {
  res.redirect(302, '/home');
});

// Manga page
app.get('/manga', (req, res) => {
  res.sendFile(path.join(__dirname, 'manga.html'));
});

// Proxy: Manga list (passthrough filters and page)
app.get('/api/manga/list', async (req, res) => {
  try {
    const page = Math.max(1, parseInt((req.query.page || '1').toString(), 10));
    const limit = Math.min(50, Math.max(1, parseInt((req.query.limit || '24').toString(), 10)));
    const onlyLocal = String(req.query.onlyLocal || '').toLowerCase() === '1' || String(req.query.onlyLocal || '').toLowerCase() === 'true';
    if (onlyLocal) {
      // Local-only mode: build cards from our local chapters without using MAL/Jikan.
      // We treat chapters_local.mal_id as a generic series key.
      const offset = (page - 1) * limit;
      const [idsRows] = await db.query(
        `SELECT mal_id AS series_id, MAX(created_at) AS last_added
         FROM chapters_local
         GROUP BY mal_id
         ORDER BY last_added DESC
         LIMIT ? OFFSET ?`,
        [limit, offset]
      );
      const mangaList = [];
      function humanizeId(id){
        const s = String(id || '').replace(/[\-_]+/g, ' ').trim();
        return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Manga';
      }
      function numKey(s){ const m = String(s||'').match(/(\d{1,6})/); return m? parseInt(m[1],10): Number.NaN; }
      for (const r of idsRows) {
        const seriesId = String(r.series_id);
        try {
          // Find chapter with highest numeric key for poster fallback
          const [chs] = await db.query(
            `SELECT cl.chapter_key, cl.title, cl.pages
             FROM chapters_local cl
             WHERE cl.mal_id = ?`,
            [seriesId]
          );
          if (!Array.isArray(chs) || chs.length === 0) { continue; }
          chs.sort((a,b)=>{
            const an = numKey(a.chapter_key), bn = numKey(b.chapter_key);
            if (!Number.isNaN(an) && !Number.isNaN(bn)) return bn - an; // desc numeric
            if (!Number.isNaN(an)) return -1;
            if (!Number.isNaN(bn)) return 1;
            return String(b.chapter_key).localeCompare(String(a.chapter_key), undefined, {numeric:true,sensitivity:'base'});
          });
          const ch = chs[0];
          const [[pg1]] = await db.query(
            `SELECT file_path FROM chapter_pages_local
             WHERE mal_id = ? AND chapter_key = ? AND page_index = 1
             LIMIT 1`,
            [seriesId, ch.chapter_key]
          );
          let image = pg1 ? (`/static-cache/${String(pg1.file_path).replace(/\\/g, '/').replace(/^\/+/, '')}`) : null;
          let title = humanizeId(seriesId);
          // Jikan enrichment for title/poster
          try {
            let cand = null;
            const mappedId = SERIES_JIKAN_MAP[seriesId];
            if (mappedId) {
              const jj = await fetchJikanMangaById(mappedId);
              cand = jj?.data || null;
            } else {
              const qs = new URLSearchParams({ q: title, limit: '1' }).toString();
              const jj = await fetchJsonAny(`https://api.jikan.moe/v4/manga?${qs}`);
              cand = Array.isArray(jj?.data) ? (jj.data.find(x=>!evaluateBlockFromJikan(x)) || jj.data[0]) : null;
            }
            if (cand) {
              const jimg = cand.images && (cand.images.webp?.image_url || cand.images.jpg?.image_url);
              if (jimg) image = jimg;
              title = cand.title || cand.title_english || cand.title_japanese || title;
            }
          } catch {}
          mangaList.push({ id: seriesId, image, title, chapter: ch.chapter_key || '', view: '', description: '' });
        } catch {}
      }
      return res.json({ mangaList, page, limit, onlyLocal: true });
    }
    // Use Jikan "popular" approximation: order_by=members&sort=desc
    const base = 'https://api.jikan.moe/v4/manga';
    const q = new URLSearchParams({ order_by: 'members', sort: 'desc', page: String(page) }).toString();
    const url = `${base}?${q}`;
    const json = await fetchJsonAny(url);
    const arr = Array.isArray(json && json.data) ? json.data : [];
    // Apply 18+ filtering based on Jikan metadata and keywords
    const safe = arr.filter((it) => !evaluateBlockFromJikan(it));
    const mangaList = safe.map((it) => ({
      id: it.mal_id,
      image: (it.images && (it.images.webp?.image_url || it.images.jpg?.image_url)) || null,
      title: it.title || it.title_english || it.title_japanese || 'Untitled',
      chapter: typeof it.chapters === 'number' ? `Ch. ${it.chapters}` : '',
      view: typeof it.members === 'number' ? `${it.members.toLocaleString()} members` : '',
      description: it.synopsis || ''
    }));
    res.json({ mangaList });
  } catch (e) {
    console.error('[MANGA LIST (JIKAN) ERROR]', e);
    res.status(502).json({ error: 'Failed to fetch manga list' });
  }
});

// Proxy: Manga search
// Usage: /api/manga/search?q=keyword&page=1
app.get('/api/manga/search', async (req, res) => {
  try {
    const qStr = (req.query.q || '').toString().trim();
    const page = Math.max(1, parseInt((req.query.page || '1').toString(), 10));
    const limit = Math.min(50, Math.max(1, parseInt((req.query.limit || '24').toString(), 10)));
    const onlyLocal = String(req.query.onlyLocal || '').toLowerCase() === '1' || String(req.query.onlyLocal || '').toLowerCase() === 'true';
    if (!qStr) return res.status(400).json({ error: 'Missing q' });
    if (onlyLocal) {
      // Local search: by series id or chapter title
      const like = `%${qStr}%`;
      const offset = (page - 1) * limit;
      const [rows] = await db.query(
        `SELECT DISTINCT cl.mal_id AS series_id
         FROM chapters_local cl
         WHERE cl.mal_id LIKE ? OR (cl.title IS NOT NULL AND cl.title LIKE ?)
         ORDER BY cl.mal_id
         LIMIT ? OFFSET ?`,
        [like, like, limit, offset]
      );
      const mangaList = [];
      for (const r of rows) {
        const seriesId = String(r.series_id);
        const [[ch]] = await db.query(
          `SELECT chapter_key, title FROM chapters_local WHERE mal_id = ? ORDER BY created_at DESC LIMIT 1`,
          [seriesId]
        );
        let image = null;
        if (ch) {
          const [[pg1]] = await db.query(
            `SELECT file_path FROM chapter_pages_local WHERE mal_id = ? AND chapter_key = ? AND page_index = 1 LIMIT 1`,
            [seriesId, ch.chapter_key]
          );
          image = pg1 ? (`/static-cache/${pg1.file_path.replace(/\\/g, '/')}`) : null;
        }
        mangaList.push({ id: seriesId, image, title: (ch && ch.title) || seriesId });
      }
      return res.json({ mangaList, page, limit, onlyLocal: true });
    }
    // Remote search using Jikan when not onlyLocal (with graceful fallback)
    try {
      const base = 'https://api.jikan.moe/v4/manga';
      const qs = new URLSearchParams({ q: qStr, order_by: 'score', sort: 'desc', page: String(page) }).toString();
      const url = `${base}?${qs}`;
      const json = await fetchJsonAny(url);
      let arr = Array.isArray(json && json.data) ? json.data : [];
      arr = arr.filter((it) => !evaluateBlockFromJikan(it));
      const mangaList = arr.slice(0, limit).map((it) => ({
        id: it.mal_id,
        image: (it.images && (it.images.webp?.image_url || it.images.jpg?.image_url)) || null,
        title: it.title || it.title_english || it.title_japanese || 'Untitled'
      }));
      return res.json({ mangaList, page, limit, onlyLocal: false });
    } catch (err) {
      console.warn('[JIKAN SEARCH FALLBACK]', err?.message || err);
      // Fallback to local search results (same as onlyLocal branch) but without 4xx/5xx
      const like = `%${qStr}%`;
      const offset = (page - 1) * limit;
      const [rows] = await db.query(
        `SELECT DISTINCT cl.mal_id AS series_id
         FROM chapters_local cl
         WHERE cl.mal_id LIKE ? OR (cl.title IS NOT NULL AND cl.title LIKE ?)
         ORDER BY cl.mal_id
         LIMIT ? OFFSET ?`,
        [like, like, limit, offset]
      );
      const mangaList = [];
      for (const r of rows) {
        const seriesId = String(r.series_id);
        let image = null;
        try {
          const [[ch]] = await db.query(
            `SELECT chapter_key FROM chapters_local WHERE mal_id = ? ORDER BY created_at DESC LIMIT 1`,
            [seriesId]
          );
          if (ch) {
            const [[pg1]] = await db.query(
              `SELECT file_path FROM chapter_pages_local WHERE mal_id = ? AND chapter_key = ? AND page_index = 1 LIMIT 1`,
              [seriesId, ch.chapter_key]
            );
            image = pg1 ? (`/static-cache/${String(pg1.file_path).replace(/\\/g, '/')}`) : null;
          }
        } catch {}
        mangaList.push({ id: seriesId, image, title: seriesId });
      }
      return res.json({ mangaList, page, limit, onlyLocal: true, note: 'fallback-local' });
    }
  } catch (e) {
    console.error('[MANGA SEARCH ERROR]', e);
    res.status(502).json({ error: 'Failed to search manga' });
  }
});

// Admin: manage Jikan mapping
// GET current mapping
app.get('/api/admin/jikan-map', (req, res) => {
  res.json({ map: SERIES_JIKAN_MAP });
});

// PUT/POST set or update mapping: body { seriesId: string, malId: number }
app.post('/api/admin/jikan-map', express.json(), async (req, res) => {
  const { seriesId, malId } = req.body || {};
  if (!seriesId || !malId) return res.status(400).json({ error: 'seriesId and malId are required' });
  SERIES_JIKAN_MAP[String(seriesId)] = Number(malId);
  await persistSeriesMap();
  res.json({ ok: true, map: SERIES_JIKAN_MAP });
});

// DELETE remove mapping by seriesId
app.delete('/api/admin/jikan-map/:seriesId', async (req, res) => {
  const key = String(req.params.seriesId);
  if (Object.prototype.hasOwnProperty.call(SERIES_JIKAN_MAP, key)) {
    delete SERIES_JIKAN_MAP[key];
    await persistSeriesMap();
  }
  res.json({ ok: true, map: SERIES_JIKAN_MAP });
});

// Proxy: Manga detail
app.get('/api/manga/:id', async (req, res) => {
  try {
    const id = String(req.params.id);
    // Build from local storage only
    const [rows] = await db.query(
      'SELECT chapter_key, title, lang, created_at FROM chapters_local WHERE mal_id = ?',
      [id]
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(404).json({ error: 'Manga not found locally' });
    }
    function numKey(s){ const m = String(s||'').match(/(\d{1,6})/); return m? parseInt(m[1],10): Number.NaN; }
    const chaptersAsc = rows.slice().sort((a,b)=>{
      const an = numKey(a.chapter_key), bn = numKey(b.chapter_key);
      if (!Number.isNaN(an) && !Number.isNaN(bn)) return an - bn; // asc numeric
      if (!Number.isNaN(an)) return -1;
      if (!Number.isNaN(bn)) return 1;
      return String(a.chapter_key).localeCompare(String(b.chapter_key), undefined, {numeric:true,sensitivity:'base'});
    });
    const chapterList = chaptersAsc.map(r => ({
      id: `local:${r.chapter_key}`,
      name: r.title || r.chapter_key,
      createdAt: r.created_at,
      view: ''
    }));

    // Poster: first page of the highest chapter numerically
    const latest = chaptersAsc[chaptersAsc.length - 1];
    let imageUrl = null;
    if (latest) {
      const [[pg1]] = await db.query(
        'SELECT file_path FROM chapter_pages_local WHERE mal_id = ? AND chapter_key = ? AND page_index = 1 LIMIT 1',
        [id, latest.chapter_key]
      );
      imageUrl = pg1 ? (`/static-cache/${String(pg1.file_path).replace(/^[\\/]+/, '').replace(/\\/g, '/')}`) : null;
    }

    // Minimal fields for the detail page
    function humanizeId(v){ const s = String(v||'').replace(/[\-_]+/g,' ').trim(); return s? s.charAt(0).toUpperCase()+s.slice(1): 'Manga'; }
    let name = humanizeId(id);
    const author = '';
    const status = '';
    const updated = '';
    const view = '';
    const genres = [];

    // Jikan enrichment for title/poster (best-effort, mapping preferred)
    try {
      let cand = null;
      const mappedId = SERIES_JIKAN_MAP[id];
      if (mappedId) {
        const jj = await fetchJikanMangaById(mappedId);
        cand = jj?.data || null;
      } else {
        const qs = new URLSearchParams({ q: name, limit: '1' }).toString();
        const jj = await fetchJsonAny(`https://api.jikan.moe/v4/manga?${qs}`);
        cand = Array.isArray(jj?.data) ? (jj.data.find(x=>!evaluateBlockFromJikan(x)) || jj.data[0]) : null;
      }
      if (cand) {
        const jimg = cand.images && (cand.images.webp?.image_url || cand.images.jpg?.image_url);
        if (!imageUrl && jimg) imageUrl = jimg;
        const t = cand.title || cand.title_english || cand.title_japanese;
        if (t) name = t;
        if (Array.isArray(cand.genres)) genres = cand.genres.map(g=>g.name).filter(Boolean);
      }
    } catch {}

    return res.json({ imageUrl, name, author, status, updated, view, genres, chapterList });
  } catch (e) {
    console.error('[MANGA DETAIL ERROR]', e);
    res.status(502).json({ error: 'Failed to fetch manga detail' });
  }
});

// Proxy: Manga chapter pages
app.get('/api/manga/:id/:ch', async (req, res) => {
  try {
    const chParam = req.params.ch;
    // Local chapter path
    if (chParam && chParam.startsWith('local:')) {
      const chapter_key = chParam.slice('local:'.length);
      const malId = String(req.params.id);
      const [rows] = await db.query('SELECT file_path FROM chapter_pages_local WHERE mal_id = ? AND chapter_key = ? ORDER BY page_index ASC', [malId, chapter_key]);
      const images = rows.map(r => ({ image: `/static-cache/${r.file_path.replace(/^\/+/, '')}` }));
      return res.json({ images, currentChapter: chParam });
    }
    // Non-local chapters are no longer supported
    return res.status(404).json({ error: 'Chapter not found' });
  } catch (e) {
    console.error('[LOCAL CHAPTER PAGES ERROR]', e);
    res.status(502).json({ error: 'Failed to load chapter pages' });
  }
});

// Pretty URL router for watch page: /:slug/:season/:episode
app.get('/:slug/:season/:episode', (req, res, next) => {
  const { slug, season, episode } = req.params;
  // Guard against colliding with real files or api
  if (slug === 'api' || slug === 'static' || slug === 'admin') return next();
  if (!/^\d+$/.test(season) || !/^\d+$/.test(episode)) return next();
  res.sendFile(path.join(__dirname, 'watch.html'));
});

// Resolve show by slug
app.get('/api/shows/slug/:slug', async (req, res) => {
  try {
    const slug = req.params.slug;
    if (!slug) return res.status(400).json({ error: 'Missing slug' });
    const [[show]] = await db.query(
      'SELECT id, title, slug, description, image_url, release_year FROM shows WHERE slug = ? LIMIT 1',
      [slug]
    );
    if (!show) return res.status(404).json({ error: 'Show not found' });
    // Get genres
    const [genreRows] = await db.query(
      'SELECT g.name FROM show_genres sg JOIN genres g ON g.id = sg.genre_id WHERE sg.show_id = ?',[show.id]
    );
    show.genres = genreRows.map(r=>r.name);
    res.json(show);
  } catch (err) {
    console.error('[SHOW BY SLUG ERROR]', err);
    res.status(500).json({ error: 'Failed to resolve slug' });
  }
});

// Utility: simple HTTPS JSON fetch
function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const json = JSON.parse(data || '{}');
            resolve(json);
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
  });
}

// Middleware: require admin key for protected admin endpoints
function requireAdminKey(req, res, next) {
  const provided = req.headers['x-admin-key'] || req.body && req.body.adminKey;
  const expected = process.env.ADMIN_SEED_KEY;
  if (!expected) {
    return res.status(500).json({ error: 'Server admin key not configured (ADMIN_SEED_KEY not set).' });
  }
  if (!provided || provided !== expected) {
    return res.status(403).json({ error: 'Invalid admin key' });
  }
  next();
}

// Middleware: basic rate limit per IP for admin endpoints
const adminRateMemory = new Map();
// windowMs = 10 minutes, max = 30 requests per window per IP
const ADMIN_WINDOW_MS = 10 * 60 * 1000;
const ADMIN_MAX = 30;
function adminRateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  const rec = adminRateMemory.get(ip) || { count: 0, reset: now + ADMIN_WINDOW_MS };
  if (now > rec.reset) {
    rec.count = 0;
    rec.reset = now + ADMIN_WINDOW_MS;
  }
  rec.count += 1;
  adminRateMemory.set(ip, rec);
  if (rec.count > ADMIN_MAX) {
    const retryAfter = Math.ceil((rec.reset - now) / 1000);
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }
  next();
}

// Helper: map TMDB genre names to site genres via DB-driven mapping (genre_aliases)
// - Unmapped TMDB names are ignored (e.g., Reality, Politics) by design for cartoons
async function mapAndInsertGenresForShow(showId, tmdbGenreNames = []) {
  try {
    const names = (Array.isArray(tmdbGenreNames) && tmdbGenreNames.length)
      ? tmdbGenreNames
      : ['__none__']; // avoid empty IN ()

    const [mapped] = await db.query(`
      SELECT DISTINCT g.id
      FROM genre_aliases a
      JOIN genres g ON g.id = a.target_genre_id
      WHERE a.source = 'tmdb' AND a.external_name IN (?)
    `, [names]);

    const genreIds = [...new Set(mapped.map(r => r.id))];
    if (!genreIds.length) return; // nothing to insert

    const values = genreIds.map(gid => [showId, gid]);
    await db.query('INSERT IGNORE INTO show_genres (show_id, genre_id) VALUES ?', [values]);
  } catch (e) {
    console.warn('[SEED GENRE MAP WARN]', e.message);
  }
}

// Admin: Seed a TV show from TMDB (metadata-only)
// Body: { tmdbShowId, showSlug, serverName?, fallbackEpisodeImage? }
app.post('/api/admin/seed-show', adminRateLimit, requireAdminKey, async (req, res) => {
  try {
    const {
      tmdbShowId,
      showSlug,
      serverName = 'Server A',
      fallbackEpisodeImage = 'static/images/placeholders/episode-missing.png'
    } = req.body || {};

    const TMDB_API_KEY = '8403e92e3b399acad13613d17db5b3db';
    const EMBED_BASE = 'https://vidsrc.me/embed';
    const PLAYER_COLOR = '15006D';

    if (!tmdbShowId || !showSlug) {
      return res.status(400).json({ error: 'tmdbShowId and showSlug are required' });
    }
    // Skip duplicates early: slug exists or external mapping exists
    const [[slugRow]] = await db.query('SELECT id FROM shows WHERE slug = ? LIMIT 1', [showSlug]);
    if (slugRow) {
      return res.json({ success: true, skipped: true, reason: 'Slug already exists' });
    }
    const [[mapRow]] = await db.query('SELECT show_id FROM show_external_ids WHERE source = ? AND external_id = ? LIMIT 1', ['tmdb_tv', String(tmdbShowId)]);
    if (mapRow) {
      return res.json({ success: true, skipped: true, reason: 'TMDB already mapped' });
    }

    // Skip if TMDB show id not in vidsrc allowlist
    try {
      const allowed = await isTmdbIdAllowed('tv', tmdbShowId);
      if (!allowed) {
        return res.json({ success: true, skipped: true, reason: 'Not in vidsrc allowlist' });
      }
    } catch (e) {
      // If allowlist fetch fails, be conservative and skip to avoid broken embeds
      return res.json({ success: true, skipped: true, reason: 'Allowlist fetch failed' });
    }

    const TMDB_IMG = 'https://image.tmdb.org/t/p/w500';
    const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/original';

    // 1) Fetch show details (to get title, overview, poster, genres, seasons)
    const showUrl = `https://api.themoviedb.org/3/tv/${tmdbShowId}?api_key=${TMDB_API_KEY}`;
    const showJson = await fetchJson(showUrl);
    if (!showJson || !showJson.name) {
      return res.status(404).json({ error: 'TMDB show not found' });
    }

    const title = showJson.name;
    const description = showJson.overview || null;
    const genreNames = Array.isArray(showJson.genres) ? showJson.genres.map(g => g.name) : [];
    const genres = genreNames.length ? genreNames.join(',') : null; // keep CSV for compatibility
    const image_url = showJson.poster_path ? (TMDB_IMG + showJson.poster_path) : null;
    const backdrop_url = showJson.backdrop_path ? (TMDB_BACKDROP + showJson.backdrop_path) : null;
    const release_year = (showJson.first_air_date && showJson.first_air_date.slice(0,4)) ? parseInt(showJson.first_air_date.slice(0,4), 10) : null;

    // 1b) Fetch external IDs to obtain IMDb ID for link format
    const externalUrl = `https://api.themoviedb.org/3/tv/${tmdbShowId}/external_ids?api_key=${TMDB_API_KEY}`;
    const externalJson = await fetchJson(externalUrl);
    const imdbId = externalJson && externalJson.imdb_id ? externalJson.imdb_id : null;

    // 2) Upsert show by slug
    await db.query(
      `INSERT INTO shows (title, slug, description, genres, image_url, backdrop_url, release_year)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE title=VALUES(title), description=VALUES(description), genres=VALUES(genres), image_url=VALUES(image_url), backdrop_url=VALUES(backdrop_url), release_year=VALUES(release_year)`,
      [title, showSlug, description, genres, image_url, backdrop_url, release_year]
    );
    const [[showRow]] = await db.query('SELECT id FROM shows WHERE slug = ?', [showSlug]);
    const showId = showRow.id;

    // 2b) Map TMDB genres to curated site genres via genre_aliases and insert into show_genres
    await mapAndInsertGenresForShow(showId, genreNames);

    // 2c) Save external mapping for updates
    try {
      await db.query('INSERT INTO show_external_ids (show_id, source, external_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE external_id = VALUES(external_id)', [showId, 'tmdb_tv', String(tmdbShowId)]);
    } catch (e) {
      console.warn('[EXT MAP TV WARN]', e.message);
    }

    // 3) Iterate seasons and episodes from TMDB
    const seasons = Array.isArray(showJson.seasons) ? showJson.seasons : [];
    let episodesInserted = 0;
    let episodesUpdated = 0;
    let serversInserted = 0;

    for (const s of seasons) {
      const seasonNumber = s.season_number;
      if (!Number.isInteger(seasonNumber) || seasonNumber <= 0) continue; // skip specials (0) by default

      const seasonUrl = `https://api.themoviedb.org/3/tv/${tmdbShowId}/season/${seasonNumber}?api_key=${TMDB_API_KEY}`;
      const seasonJson = await fetchJson(seasonUrl);
      const eps = Array.isArray(seasonJson.episodes) ? seasonJson.episodes : [];

      for (const ep of eps) {
        const epNum = ep.episode_number;
        if (!Number.isInteger(epNum)) continue;
        const epTitle = ep.name || `Episode ${epNum}`;
        const epImage = ep.still_path ? (TMDB_IMG + ep.still_path) : fallbackEpisodeImage;

        // Upsert episode: if exists (by show_id+season_number+episode_number) update title/image
        const [[existingEp]] = await db.query(
          'SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?',
          [showId, seasonNumber, epNum]
        );
        if (existingEp) {
          await db.query(
            'UPDATE episodes SET title = ?, image_url = ? WHERE id = ?',
            [epTitle, epImage, existingEp.id]
          );
          episodesUpdated++;
        } else {
          await db.query(
            'INSERT INTO episodes (show_id, season_number, episode_number, title, image_url) VALUES (?, ?, ?, ?, ?)',
            [showId, seasonNumber, epNum, epTitle, epImage]
          );
          episodesInserted++;
        }

        // Ensure episode server row exists
        const [[epRow]] = await db.query('SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?', [showId, seasonNumber, epNum]);
        const episodeId = epRow && epRow.id;
        // Build vidsrc TV embed link using TMDB id, season, episode, and color suffix
        const base = EMBED_BASE.replace(/\/$/, '');
        const q = new URLSearchParams({ tmdb: String(tmdbShowId), season: String(seasonNumber), episode: String(epNum) });
        const link = `${base}/tv?${q.toString()}`;

        const [[existingSrv]] = await db.query(
          'SELECT id FROM episode_servers WHERE episode_id = ? AND server_name = ?',
          [episodeId, serverName]
        );
        if (!existingSrv) {
          await db.query(
            'INSERT INTO episode_servers (episode_id, server_name, link) VALUES (?, ?, ?)',
            [episodeId, serverName, link]
          );
          serversInserted++;
        } else {
          await db.query('UPDATE episode_servers SET link = ? WHERE id = ?', [link, existingSrv.id]);
        }
      }
    }

    return res.json({
      success: true,
      show: { id: showId, title, slug: showSlug },
      counts: { episodesInserted, episodesUpdated, serversInserted }
    });
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    if (msg.includes('not allowed by vidsrc list; skipped')) {
      return res.json({ success: true, skipped: true, reason: 'Not in vidsrc allowlist' });
    }
    console.error('[ADMIN SEED SHOW ERROR]', err);
    res.status(500).json({ error: 'Failed to seed show from TMDB.' });
  }
});

// Admin: Seed a Movie from TMDB (stores as a show with a single S1E1)
// Body: { tmdbMovieId, showSlug, serverName?, fallbackEpisodeImage? }
app.post('/api/admin/seed-movie', adminRateLimit, requireAdminKey, async (req, res) => {
  try {
    const {
      tmdbMovieId,
      showSlug,
      serverName = 'Server A',
      fallbackEpisodeImage = 'static/images/placeholders/episode-missing.png'
    } = req.body || {};

    const TMDB_API_KEY = '8403e92e3b399acad13613d17db5b3db';
    const EMBED_BASE = 'https://vidsrc.me/embed';
    const PLAYER_COLOR = '15006D';

    if (!tmdbMovieId || !showSlug) {
      return res.status(400).json({ error: 'tmdbMovieId and showSlug are required' });
    }
    // Skip duplicates early: slug exists or external mapping exists
    const [[slugRow]] = await db.query('SELECT id FROM shows WHERE slug = ? LIMIT 1', [showSlug]);
    if (slugRow) {
      return res.json({ success: true, skipped: true, reason: 'Slug already exists' });
    }
    const [[mapRow]] = await db.query('SELECT show_id FROM show_external_ids WHERE source = ? AND external_id = ? LIMIT 1', ['tmdb_movie', String(tmdbMovieId)]);
    if (mapRow) {
      return res.json({ success: true, skipped: true, reason: 'TMDB already mapped' });
    }

    // Skip if TMDB movie id not in vidsrc allowlist
    try {
      const allowed = await isTmdbIdAllowed('movie', tmdbMovieId);
      if (!allowed) {
        return res.json({ success: true, skipped: true, reason: 'Not in vidsrc allowlist' });
      }
    } catch (e) {
      // If allowlist fetch fails, be conservative and skip to avoid broken embeds
      return res.json({ success: true, skipped: true, reason: 'Allowlist fetch failed' });
    }

    const TMDB_IMG = 'https://image.tmdb.org/t/p/w500';
    const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/original';
    // 1) Fetch movie details
    const movieUrl = `https://api.themoviedb.org/3/movie/${tmdbMovieId}?api_key=${TMDB_API_KEY}`;
    const movieJson = await fetchJson(movieUrl);
    if (!movieJson || !movieJson.title) {
      return res.status(404).json({ error: 'TMDB movie not found' });
    }

    const title = movieJson.title;
    const description = movieJson.overview || null;
    const genreNames = Array.isArray(movieJson.genres) ? movieJson.genres.map(g => g.name) : [];
    const genres = genreNames.length ? genreNames.join(',') : null;
    const image_url = movieJson.poster_path ? (TMDB_IMG + movieJson.poster_path) : null;
    const backdrop_url = movieJson.backdrop_path ? (TMDB_BACKDROP + movieJson.backdrop_path) : null;
    const release_year = (movieJson.release_date && movieJson.release_date.slice(0,4)) ? parseInt(movieJson.release_date.slice(0,4), 10) : null;

    // Upsert show by slug
    await db.query(
      `INSERT INTO shows (title, slug, description, genres, image_url, backdrop_url, release_year)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE title=VALUES(title), description=VALUES(description), genres=VALUES(genres), image_url=VALUES(image_url), backdrop_url=VALUES(backdrop_url), release_year=VALUES(release_year)`,
      [title, showSlug, description, genres, image_url, backdrop_url, release_year]
    );
    const [[showRow]] = await db.query('SELECT id FROM shows WHERE slug = ? LIMIT 1', [showSlug]);
    const showId = showRow.id;

    // Map and insert curated genres
    await mapAndInsertGenresForShow(showId, genreNames);

    // Save external mapping for updates
    try {
      await db.query('INSERT INTO show_external_ids (show_id, source, external_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE external_id = VALUES(external_id)', [showId, 'tmdb_movie', String(tmdbMovieId)]);
    } catch (e) {
      console.warn('[EXT MAP MOVIE WARN]', e.message);
    }

    // Create or update single episode S1E1
    const seasonNumber = 1;
    const epNum = 1;
    const epTitle = title;
    const epImage = image_url || fallbackEpisodeImage;
    const [[existingEp]] = await db.query(
      'SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?',
      [showId, seasonNumber, epNum]
    );
    if (existingEp) {
      await db.query('UPDATE episodes SET title = ?, image_url = ? WHERE id = ?', [epTitle, epImage, existingEp.id]);
    } else {
      await db.query('INSERT INTO episodes (show_id, season_number, episode_number, title, image_url) VALUES (?, ?, ?, ?, ?)', [showId, seasonNumber, epNum, epTitle, epImage]);
    }
    const [[epRow]] = await db.query('SELECT id FROM episodes WHERE show_id = ? AND season_number = ? AND episode_number = ?', [showId, seasonNumber, epNum]);
    const episodeId = epRow.id;

    // Build vidsrc MOVIE embed link
    const base = EMBED_BASE.replace(/\/$/, '');
    const link = `${base}/movie?tmdb=${encodeURIComponent(tmdbMovieId)}`;

    const [[existingSrv]] = await db.query('SELECT id FROM episode_servers WHERE episode_id = ? AND server_name = ?', [episodeId, serverName]);
    if (!existingSrv) {
      await db.query('INSERT INTO episode_servers (episode_id, server_name, link) VALUES (?, ?, ?)', [episodeId, serverName, link]);
    } else {
      await db.query('UPDATE episode_servers SET link = ? WHERE id = ?', [link, existingSrv.id]);
    }

    return res.json({ success: true, movie: { id: showId, title, slug: showSlug } });
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    if (msg.includes('not allowed by vidsrc list; skipped')) {
      return res.json({ success: true, skipped: true, reason: 'Not in vidsrc allowlist' });
    }
    console.error('[ADMIN SEED MOVIE ERROR]', err);
    res.status(500).json({ error: 'Failed to seed movie from TMDB.' });
  }
});

// Register endpoint
app.post('/api/register', async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'All fields are required.' });
  }
  try {
    // Check if email or username exists
    const [rows] = await db.query('SELECT id FROM users WHERE email = ? OR username = ?', [email, username]);
    if (rows.length > 0) {
      return res.status(409).json({ error: 'Email or username already in use.' });
    }
    const hash = await bcrypt.hash(password, 10);
    const verificationToken = Math.random().toString(36).substr(2, 10);
    // List of default avatars
const avatars = [
  'Aang-pfp.jpg',
  'Katara-pfp.jpg',
  'Sokka-pfp.jpg',
  'Toph-pfp.jpg',
  'Uncle-iroh-pfp.jpg',
  'Zuko-pfp.jpg'
];
const randomAvatar = avatars[Math.floor(Math.random() * avatars.length)];
await db.query('INSERT INTO users (username, email, password_hash, verification_token, profile_image_url) VALUES (?, ?, ?, ?, ?)', [username, email, hash, verificationToken, randomAvatar]);
    // Send verification email
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false, // or 'STARTTLS'
      auth: {
        user: 'aangimation@gmail.com',
        pass: 'yncb ukgn cdgu wzys'
      }
    });
    const baseUrl = process.env.PUBLIC_BASE_URL || ((req && req.get) ? `${req.protocol}://${req.get('host')}` : 'http://localhost:3001');
    const verifyUrl = `${baseUrl}/api/verify?token=${verificationToken}`;
    const mailOptions = {
      from: 'aangimation@gmail.com',
      to: email,
      subject: 'Verify your email for Aangimation',
      text: `Hi ${username},\n\nThanks for signing up for Aangimation!\n\nPlease verify your email by opening this link:\n${verifyUrl}\n\nIf you didn’t create this account, you can ignore this message.`,
      html: `
        <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#222;background:#f7f7fb;">
          <h2 style="margin:0 0 12px;font-weight:800;color:#111;">Verify your email</h2>
          <p style="line-height:1.5;margin:0 0 16px;">Hi ${username || 'there'},</p>
          <p style="line-height:1.5;margin:0 0 20px;">Thanks for signing up for <strong>Aangimation</strong>! Please confirm your email to finish creating your account.</p>
          <p style="margin:24px 0;">
            <a href="${verifyUrl}" style="display:inline-block;background:#6c5ce7;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700">Verify Email</a>
          </p>
          <p style="line-height:1.5;margin:16px 0 8px;color:#444;">Or copy and paste this link into your browser:</p>
          <p style="word-break:break-all;margin:0 0 24px;"><a href="${verifyUrl}" style="color:#6c5ce7;">${verifyUrl}</a></p>
          <p style="font-size:12px;color:#666;margin:0;">If you didn’t create this account, you can safely ignore this email.</p>
        </div>
      `
    };
    transporter.sendMail(mailOptions, (error, info) => {
      if (error) {
        console.log(error);
      } else {
        console.log('Email sent: ' + info.response);
      }
    });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Resend verification email endpoint
app.post('/api/resend-verification', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  try {
    const [rows] = await db.query('SELECT id, username, is_verified FROM users WHERE email = ?', [email]);
    if (rows.length === 0) return res.status(404).json({ error: 'No account with that email.' });
    const user = rows[0];
    if (user.is_verified) return res.status(400).json({ error: 'Account is already verified.' });
    // Generate new verification token
    const verificationToken = Math.random().toString(36).substr(2, 10);
    await db.query('UPDATE users SET verification_token = ? WHERE id = ?', [verificationToken, user.id]);
    // Send email
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      auth: {
        user: 'aangimation@gmail.com',
        pass: 'yncb ukgn cdgu wzys'
      }
    });
    const baseUrl2 = process.env.PUBLIC_BASE_URL || ((req && req.get) ? `${req.protocol}://${req.get('host')}` : 'http://localhost:3001');
    const verifyUrl2 = `${baseUrl2}/api/verify?token=${verificationToken}`;
    const mailOptions = {
      from: 'aangimation@gmail.com',
      to: email,
      subject: 'Verify your email for Aangimation',
      text: `Hi,\n\nPlease verify your Aangimation account by opening this link:\n${verifyUrl2}\n\nIf you didn’t request this, you can ignore this message.`,
      html: `
        <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#222;background:#f7f7fb;">
          <h2 style="margin:0 0 12px;font-weight:800;color:#111;">Verify your email</h2>
          <p style="line-height:1.5;margin:0 0 20px;">Please confirm your email to continue using <strong>Aangimation</strong>.</p>
          <p style="margin:24px 0;">
            <a href="${verifyUrl2}" style="display:inline-block;background:#6c5ce7;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700">Verify Email</a>
          </p>
          <p style="line-height:1.5;margin:16px 0 8px;color:#444;">Or copy and paste this link into your browser:</p>
          <p style="word-break:break-all;margin:0 0 24px;"><a href="${verifyUrl2}" style="color:#6c5ce7;">${verifyUrl2}</a></p>
          <p style="font-size:12px;color:#666;margin:0;">If you didn’t request this email, you can safely ignore it.</p>
        </div>
      `
    };
    transporter.sendMail(mailOptions, (error, info) => {
      if (error) {
        console.log(error);
        return res.status(500).json({ error: 'Failed to send email.' });
      } else {
        console.log('Verification email sent: ' + info.response);
        return res.json({ success: true, message: 'Verification email resent.' });
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Forgot password endpoint
app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  try {
    const [rows] = await db.query('SELECT id FROM users WHERE email = ?', [email]);
    if (rows.length === 0) return res.status(404).json({ error: 'No account with that email.' });
    const resetToken = Math.random().toString(36).substr(2, 10);
    await db.query('UPDATE users SET reset_token = ? WHERE id = ?', [resetToken, rows[0].id]);
    // Send reset email
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false,
      auth: {
        user: 'aangimation@gmail.com',
        pass: 'yncb ukgn cdgu wzys'
      }
    });
    const baseUrl3 = process.env.PUBLIC_BASE_URL || ((req && req.get) ? `${req.protocol}://${req.get('host')}` : 'http://localhost:3001');
    const resetUrl = `${baseUrl3}/reset-password.html?token=${resetToken}`;
    const mailOptions = {
      from: 'aangimation@gmail.com',
      to: email,
      subject: 'Reset your Aangimation password',
      text: `Hi,\n\nWe received a request to reset your Aangimation password.\nOpen this link to set a new password:\n${resetUrl}\n\nIf you didn’t request this, you can ignore this message.`,
      html: `
        <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#222;background:#f7f7fb;">
          <h2 style="margin:0 0 12px;font-weight:800;color:#111;">Reset your password</h2>
          <p style="line-height:1.5;margin:0 0 20px;">We received a request to reset your <strong>Aangimation</strong> password. Click the button below to set a new password.</p>
          <p style="margin:24px 0;">
            <a href="${resetUrl}" style="display:inline-block;background:#6c5ce7;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:700">Set New Password</a>
          </p>
          <p style="line-height:1.5;margin:16px 0 8px;color:#444;">Or copy and paste this link into your browser:</p>
          <p style="word-break:break-all;margin:0 0 24px;"><a href="${resetUrl}" style="color:#6c5ce7;">${resetUrl}</a></p>
          <p style="font-size:12px;color:#666;margin:0;">If you didn’t request a password reset, no action is needed.</p>
        </div>
      `
    };
    transporter.sendMail(mailOptions, (error, info) => {
      if (error) {
        console.log(error);
        return res.status(500).json({ error: 'Failed to send email.' });
      } else {
        console.log('Reset email sent: ' + info.response);
        return res.json({ success: true, message: 'Password reset email sent.' });
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Reset password endpoint
app.post('/api/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Invalid request.' });
  try {
    const [rows] = await db.query('SELECT id FROM users WHERE reset_token = ?', [token]);
    if (rows.length === 0) return res.status(400).json({ error: 'Invalid or expired token.' });
    const hash = await bcrypt.hash(password, 10);
    await db.query('UPDATE users SET password_hash = ?, reset_token = NULL WHERE id = ?', [hash, rows[0].id]);
    res.json({ success: true, message: 'Password reset successful. You can now log in.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Email verification endpoint
app.get('/api/verify', async (req, res) => {
  const { token } = req.query;
  if (!token) {
    return res.status(400).send('Invalid verification link.');
  }
  try {
    const [rows] = await db.query('SELECT id FROM users WHERE verification_token = ?', [token]);
    if (rows.length === 0) {
      return res.status(400).send('Invalid or expired verification link.');
    }
    await db.query('UPDATE users SET is_verified = 1, verification_token = NULL WHERE id = ?', [rows[0].id]);
    const baseUrlR = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    return res.redirect(`${baseUrlR}/login.html?verified=1`);
  } catch (err) {
    console.error(err);
    res.status(500).send('Server error.');
  }
});

// List curated site genres (A–Z) with optional show counts
app.get('/api/genres', async (req, res) => {
  try {
    const [rows] = await db.query(`
      SELECT g.id, g.name, g.slug, COUNT(sg.show_id) AS show_count
      FROM genres g
      LEFT JOIN show_genres sg ON sg.genre_id = g.id
      GROUP BY g.id
      ORDER BY g.name ASC
    `);
    res.json(rows);
  } catch (e) {
    console.error('[GENRES LIST ERROR]', e);
    res.status(500).json({ error: 'Failed to load genres' });
  }
});

// Shows by genre with sorting and pagination
// GET /api/genres/:slug/shows?sort=new|trending|title|year&order=asc|desc&page=1&limit=24
app.get('/api/genres/:slug/shows', async (req, res) => {
  const { slug } = req.params;
  const sort = (req.query.sort || 'new').toLowerCase();
  const order = (req.query.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const page = Math.max(parseInt(req.query.page || '1', 10), 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit || '24', 10), 1), 48);
  const offset = (page - 1) * limit;

  try {
    const [[genre]] = await db.query('SELECT id, name, slug FROM genres WHERE slug = ? LIMIT 1', [slug]);
    if (!genre) return res.status(404).json({ error: 'Genre not found' });

    let orderBy = 's.release_year DESC, s.id DESC';
    if (sort === 'title') orderBy = `s.title ${order}`;
    else if (sort === 'year') orderBy = `s.release_year ${order}, s.id ${order}`;
    else if (sort === 'trending') orderBy = 'watch_count DESC, last_watch DESC';

    const trendingJoins = sort === 'trending' ? 'LEFT JOIN continue_watching cw ON cw.show_id = s.id' : '';
    const trendingSelect = sort === 'trending'
      ? 'COUNT(cw.id) AS watch_count, MAX(cw.last_watched_at) AS last_watch,'
      : '0 AS watch_count, NULL AS last_watch,';

    const [rows] = await db.query(`
      SELECT s.id, s.title, s.slug, s.image_url, s.release_year,
             ${trendingSelect}
             g.name AS genre_name
      FROM shows s
      JOIN show_genres sg ON sg.show_id = s.id
      JOIN genres g ON g.id = sg.genre_id
      ${trendingJoins}
      WHERE g.id = ?
      GROUP BY s.id
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `, [genre.id, limit, offset]);

    const [[{ total }]] = await db.query(`
      SELECT COUNT(DISTINCT s.id) AS total
      FROM shows s
      JOIN show_genres sg ON sg.show_id = s.id
      WHERE sg.genre_id = ?
    `, [genre.id]);

    res.json({ genre: { id: genre.id, name: genre.name, slug: genre.slug }, page, limit, total, results: rows });
  } catch (e) {
    console.error('[GENRE SHOWS ERROR]', e);
    res.status(500).json({ error: 'Failed to load genre shows' });
  }
});

// Serve genre page (frontend will fetch /api/genres/:slug/shows)
app.get('/genre/:slug', (req, res) => {
  try {
    res.sendFile(path.join(__dirname, 'genre.html'));
  } catch (e) {
    res.status(404).send('genre.html not found');
  }
});

// Login endpoint
app.post('/api/login', async (req, res) => {
  console.log('[LOGIN ENDPOINT HIT]', req.body);
  const { identifier, password } = req.body; // identifier can be email or username
  if (!identifier || !password) {
    return res.status(400).json({ error: 'All fields are required.' });
  }
  try {
    console.log('[LOGIN ATTEMPT]', { identifier, password });
    const [rows] = await db.query('SELECT id, username, password_hash, is_verified FROM users WHERE email = ? OR username = ?', [identifier, identifier]);
    console.log('[LOGIN QUERY RESULT]', rows);
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    const user = rows[0];
    console.log('[LOGIN USER]', user);
    const match = await bcrypt.compare(password, user.password_hash);
    console.log('[BCRYPT COMPARE]', match);
    if (!match) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }
    if (!user.is_verified) {
      return res.status(401).json({ error: 'Please verify your email first.' });
    }
    // Set session
    req.session.userId = user.id;
    req.session.username = user.username;
    res.json({ success: true, username: user.username });
  } catch (err) {
    console.error('[LOGIN ERROR]', err.stack || err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Get current user endpoint
app.get('/api/me', async (req, res) => {
  if (req.session.userId) {
    // Include subscribe flags for UI gating
    try {
      const [rows] = await db.query('SELECT username, email, profile_image_url, is_subscribed AS is_subscribe, subscription_expiry FROM users WHERE id = ?', [req.session.userId]);
      if (rows.length > 0) {
        const user = rows[0];
        const now = new Date();
        const expiry = user.subscription_expiry ? new Date(user.subscription_expiry) : null;
        const isSub = (user.is_subscribe === 1) || (user.is_subscribe === true) || (user.is_subscribe === '1');
        const ad_free = !!(isSub && expiry && expiry > now);
        res.json({ loggedIn: true, username: user.username, email: user.email, profile_image_url: user.profile_image_url, ad_free });
      } else {
        res.json({ loggedIn: false });
      }
    } catch (err) {
      console.error('[API /api/me ERROR]', err);
      res.status(500).json({ error: 'Server error.' });
    }
  } else {
    res.json({ loggedIn: false });
  }
});

// Logout endpoint
app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('connect.sid', { path: '/' });
    res.json({ success: true });
  });
});

// Update profile endpoint
app.post('/api/me', async (req, res) => {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  const { username, profile_image_url } = req.body;
  // Validate username
  if (!username || typeof username !== 'string' || username.length < 2 || username.length > 32) {
    return res.status(400).json({ error: 'Invalid username.' });
  }
  // Validate avatar filename (must be one of allowed avatars)
  const allowedAvatars = [
    'Aang-pfp.jpg',
    'Katara-pfp.jpg',
    'Sokka-pfp.jpg',
    'Toph-pfp.jpg',
    'Uncle-iroh-pfp.jpg',
    'Zuko-pfp.jpg'
  ];
  if (!allowedAvatars.includes(profile_image_url)) {
    return res.status(400).json({ error: 'Invalid avatar selection.' });
  }
  try {
    // Check if username is already taken by another user
    const [rows] = await db.query('SELECT id FROM users WHERE username = ? AND id != ?', [username, req.session.userId]);
    if (rows.length > 0) {
      return res.status(409).json({ error: 'Username already in use.' });
    }
    // Update user
    await db.query('UPDATE users SET username = ?, profile_image_url = ? WHERE id = ?', [username, profile_image_url, req.session.userId]);
    req.session.username = username;
    res.json({ success: true, username, profile_image_url });
  } catch (err) {
    console.error('[PROFILE UPDATE ERROR]', err);
    res.status(500).json({ error: 'Server error.' });
  }
});

// Debug: return current DB schema (tables, columns, and DDL)
app.get('/api/debug/schema', async (req, res) => {
  try {
    const dbName = 'Aangimation';
    const [tablesRows] = await db.query(
      'SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [dbName]
    );
    const tableNames = tablesRows.map(r => r.TABLE_NAME);

    const [columns] = await db.query(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, ORDINAL_POSITION
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [dbName]
    );

    const ddl = {};
    for (const name of tableNames) {
      try {
        const [ddlRows] = await db.query(`SHOW CREATE TABLE \`${name}\``);
        if (ddlRows && ddlRows[0] && (ddlRows[0]['Create Table'] || ddlRows[0]['Create View'])) {
          ddl[name] = ddlRows[0]['Create Table'] || ddlRows[0]['Create View'];
        }
      } catch (e) {
        ddl[name] = `Error fetching DDL: ${e.message}`;
      }
    }

    res.json({ database: dbName, tables: tableNames, columns, ddl });
  } catch (err) {
    console.error('[DEBUG SCHEMA ERROR]', err);
    res.status(500).json({ error: 'Failed to fetch schema info.' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
