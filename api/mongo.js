// User / access endpoints used by the dashboard page (POST /api/mongo?action=...).
// ── Shared helpers (the same block is at the top of mongo.js and mongo-batch.js; keep them in sync)
const { MongoClient, ObjectId } = require('mongodb');
const { verifySession } = require('./_session');

let clientPromise = null;

function getDb() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI; // either name works
  if (!uri) throw new Error('MONGODB_URI (or MONGO_URI) is not set');
  if (!clientPromise) {
    clientPromise = new MongoClient(uri, { maxPoolSize: 5 }).connect()
      .catch((e) => { clientPromise = null; throw e; });
  }
  // MONGODB_DB if set, otherwise the database named in the URI (…mongodb.net/sar-sg-sales?…)
  return clientPromise.then((c) => c.db(process.env.MONGODB_DB || undefined));
}

// Collection names — same layout as the Thailand database (sar_thailand).
const DATA_COLLECTIONS = {
  shipments: 'shipments',
  generalJobs: 'general_jobs',
  targets: 'sales_targets',
  mappings: 'sales_mappings',
  tradelaneMappings: 'tradelane_mappings',
};
const META = '_meta';

const ROLES = {
  full: ['admin', 'hr', 'regional manager'],
  usage: ['admin', 'hr', 'regional manager', 'zonal manager'],
};

function roleOf(user) { return String((user && user.role) || '').trim().toLowerCase(); }
function hasRole(user, list) { return list.includes(roleOf(user)); }

function send(res, status, body) {
  res.status(status).setHeader('Cache-Control', 'no-store');
  res.json(body);
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch (e) { return {}; }
}

// ── Google sign-in: verify a Google access token and return its verified email.
// The dashboard page's tokens must come from GOOGLE_CLIENT_ID. The Apps Script sync uses the
// script owner's own token (other client id), so for that caller only the email is checked.
const tokenCache = new Map(); // token → { email, aud, exp }

async function tokenInfo(token) {
  const hit = tokenCache.get(token);
  if (hit && hit.exp > Date.now()) return hit;
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'access_token=' + encodeURIComponent(token),
  });
  if (!r.ok) return null;
  const info = await r.json();
  if (!info.email || String(info.email_verified) !== 'true') return null;
  const ttl = Math.min(300, Number(info.expires_in) || 0) * 1000;
  const entry = { email: info.email.toLowerCase(), aud: info.aud || info.azp || '', exp: Date.now() + ttl };
  if (tokenCache.size > 500) tokenCache.clear();
  tokenCache.set(token, entry);
  return entry;
}

function bearer(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return m ? m[1].trim() : '';
}

async function verifyGoogleToken(token) {
  if (token.startsWith('sso.')) return verifySession(token); // Hub sign-in pass (api/_session.js)
  const info = await tokenInfo(token);
  // Singapore's sign-in client (Google Cloud project sar-sg-sales); GOOGLE_CLIENT_ID overrides it
  const clientId = process.env.GOOGLE_CLIENT_ID || '825059280419-m3oq5kuo5k4e65032232vp2adptvn20u.apps.googleusercontent.com';
  return info && clientId && info.aud === clientId ? info : null;
}

function emailList(v) {
  return String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}
function adminEmails() { return emailList(process.env.ADMIN_EMAILS); }
// Google accounts allowed to run the Apps Script sync (SYNC_EMAILS, or ADMIN_EMAILS if not set)
function syncEmails() { return process.env.SYNC_EMAILS ? emailList(process.env.SYNC_EMAILS) : adminEmails(); }

/**
 * For the Apps Script sync: true if the request carries a Google token of an allowed account —
 * an active Admin in the users collection, or an email listed in SYNC_EMAILS / ADMIN_EMAILS.
 */
async function isSyncCaller(req) {
  const token = bearer(req);
  if (!token) return false;
  const info = await tokenInfo(token).catch(() => null);
  if (!info) return false;
  if (syncEmails().includes(info.email)) return true;
  const db = await getDb();
  const u = await db.collection('users').findOne({ email: info.email });
  return !!(u && u.active !== false && roleOf(u) === 'admin');
}

/**
 * Returns { email, user } for a signed-in, active user, or sends 401/403 and returns null.
 * Emails listed in ADMIN_EMAILS are created as Admin on first sign-in (bootstrap).
 */
async function requireUser(req, res) {
  const token = bearer(req);
  if (!token) { send(res, 401, { error: 'Not signed in' }); return null; }
  const who = await verifyGoogleToken(token).catch(() => null);
  if (!who) { send(res, 401, { error: 'Sign-in expired' }); return null; }
  const db = await getDb();
  let user = await db.collection('users').findOne({ email: who.email });
  if (!user && adminEmails().includes(who.email)) {
    const doc = { name: who.email.split('@')[0], email: who.email, role: 'Admin', active: true, reportingManager: null, createdAt: new Date() };
    const r = await db.collection('users').insertOne(doc);
    user = { ...doc, _id: r.insertedId };
  }
  if (!user || user.active === false) { send(res, 403, { error: 'No access' }); return null; }
  return { email: who.email, user, db };
}

function publicUser(u) {
  if (!u) return null;
  return {
    _id: String(u._id), name: u.name || '', email: u.email || '', phone: u.phone || '',
    role: u.role || '', active: u.active !== false,
    reportingManager: u.reportingManager ? String(u.reportingManager) : null,
    lastLogin: u.lastLogin || null,
  };
}

function toId(id) {
  try { return new ObjectId(String(id)); } catch (e) { return null; }
}
// ── End of shared helpers


const EDITABLE = ['name', 'email', 'phone', 'role', 'active', 'reportingManager'];
const VALID_ROLES = ['admin', 'hr', 'regional manager', 'zonal manager', 'sales rep'];

function cleanUser(input, actor) {
  const u = {};
  EDITABLE.forEach((k) => { if (input && input[k] !== undefined) u[k] = input[k]; });
  if (u.name !== undefined) u.name = String(u.name).trim().slice(0, 120);
  if (u.email !== undefined) u.email = String(u.email).trim().toLowerCase().slice(0, 200);
  if (u.phone !== undefined) u.phone = String(u.phone).trim().slice(0, 40);
  if (u.active !== undefined) u.active = u.active !== false && u.active !== 'false';
  if (u.reportingManager !== undefined) u.reportingManager = u.reportingManager ? String(u.reportingManager) : null;
  if (u.role !== undefined) {
    u.role = String(u.role).trim();
    if (!VALID_ROLES.includes(u.role.toLowerCase())) throw new Error('Invalid role');
    // Only an Admin can create or promote another Admin.
    if (u.role.toLowerCase() === 'admin' && roleOf(actor) !== 'admin') throw new Error('Only an Admin can grant the Admin role');
  }
  return u;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const body = readBody(req);
  const action = body.action || req.query.action;

  try {
    const ctx = await requireUser(req, res);
    if (!ctx) return;
    const { db, user, email } = ctx;
    const users = db.collection('users');

    switch (action) {
      case 'getUser': {
        if (body.email && String(body.email).toLowerCase() !== email) return send(res, 403, { error: 'No access' });
        return send(res, 200, { user: publicUser(user) });
      }

      case 'logLogin': {
        const now = new Date();
        await users.updateOne({ _id: user._id }, { $set: { lastLogin: now } });
        await db.collection('usage_logs').insertOne({ email, name: String(body.name || user.name || '').slice(0, 120), event: 'login', ts: now });
        return send(res, 200, { ok: true });
      }

      case 'getUserById': {
        const id = toId(body.id);
        const u = id && await users.findOne({ _id: id });
        if (!u) return send(res, 404, { error: 'Not found' });
        const p = publicUser(u);
        return send(res, 200, { user: { _id: p._id, name: p.name, email: p.email, role: p.role } });
      }

      case 'getTeam': {
        const managerId = String(body.managerId || '');
        if (managerId !== String(user._id) && !hasRole(user, ROLES.full)) return send(res, 403, { error: 'No access' });
        const members = await users.find({ reportingManager: managerId, active: { $ne: false } }).toArray();
        return send(res, 200, { members: members.map((m) => { const p = publicUser(m); return { _id: p._id, name: p.name, email: p.email, role: p.role }; }) });
      }

      case 'getUsers': {
        if (!hasRole(user, ROLES.usage)) return send(res, 403, { error: 'No access' });
        const all = await users.find({}).sort({ name: 1 }).toArray();
        return send(res, 200, { users: all.map(publicUser) });
      }

      case 'addUser': {
        if (!hasRole(user, ROLES.full)) return send(res, 403, { error: 'No access' });
        const doc = cleanUser(body.user, user);
        if (!doc.email || !doc.name || !doc.role) return send(res, 400, { error: 'Name, email and role are required' });
        if (await users.findOne({ email: doc.email })) return send(res, 409, { error: 'A user with this email already exists' });
        const r = await users.insertOne({ active: true, reportingManager: null, ...doc, createdAt: new Date() });
        return send(res, 200, { ok: true, id: String(r.insertedId) });
      }

      case 'updateUser': {
        if (!hasRole(user, ROLES.full)) return send(res, 403, { error: 'No access' });
        const id = toId(body.id);
        const target = id && await users.findOne({ _id: id });
        if (!target) return send(res, 404, { error: 'Not found' });
        if (roleOf(target) === 'admin' && roleOf(user) !== 'admin') return send(res, 403, { error: 'Only an Admin can edit an Admin' });
        const doc = cleanUser(body.user, user);
        if (doc.reportingManager === String(id)) doc.reportingManager = null;
        await users.updateOne({ _id: id }, { $set: { ...doc, updatedAt: new Date() } });
        return send(res, 200, { ok: true });
      }

      case 'deleteUser': {
        if (!hasRole(user, ROLES.full)) return send(res, 403, { error: 'No access' });
        const id = toId(body.id);
        const target = id && await users.findOne({ _id: id });
        if (!target) return send(res, 404, { error: 'Not found' });
        if (String(target._id) === String(user._id)) return send(res, 400, { error: 'You cannot remove yourself' });
        if (roleOf(target) === 'admin' && roleOf(user) !== 'admin') return send(res, 403, { error: 'Only an Admin can remove an Admin' });
        await users.deleteOne({ _id: id });
        await users.updateMany({ reportingManager: String(id) }, { $set: { reportingManager: null } });
        return send(res, 200, { ok: true });
      }

      default:
        return send(res, 400, { error: 'Unknown action' });
    }
  } catch (e) {
    console.error('[api/mongo]', action, e);
    return send(res, e.message && /role|Admin/.test(e.message) ? 400 : 500, { error: e.message || 'Server error' });
  }
};
