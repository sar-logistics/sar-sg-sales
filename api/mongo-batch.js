// POST /api/mongo-batch?action=...
//
// Two kinds of callers, same as the Thailand dashboard:
//  1. The dashboard page (Google sign-in token):  loadAll, getMappings, getAnalytics
//  2. The Apps Script sync (Google token of an Admin in the users collection, or SYNC_EMAILS / ADMIN_EMAILS):
//       upsertShipments, upsertGeneralJobs, upsertTargets, upsertMappings, upsertTradelaneMappings
//       finishSync  – after all batches of one collection: removes rows that are no longer in the sheet
//       checkTarget – first call of every sync: confirms the connected database before any write
//  3. GET ?action=lastUpdated – when data last arrived (no sign-in)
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


const HIDE = { projection: { _id: 0, _sync: 0 } };
const MAX_DOCS = 1000;

// action → target collection and the field(s) that identify a row
const UPSERTS = {
  upsertShipments:         { coll: DATA_COLLECTIONS.shipments,         key: ['shipmentId'] },
  upsertGeneralJobs:       { coll: DATA_COLLECTIONS.generalJobs,       key: ['jobNumber'] },
  upsertTargets:           { coll: DATA_COLLECTIONS.targets,           key: ['salesRep'] },
  upsertMappings:          { coll: DATA_COLLECTIONS.mappings,          key: ['type', 'rawName'] },
  upsertTradelaneMappings: { coll: DATA_COLLECTIONS.tradelaneMappings, key: ['countryCode'] },
};

function cleanDoc(d) {
  const o = {};
  Object.keys(d).forEach((k) => { if (!k.startsWith('$') && !k.includes('.') && k !== '_id' && k !== '_sync') o[k] = d[k]; });
  return o;
}

async function handleSync(req, res, body) {
  const { action, syncId, docs } = body;
  const db = await getDb();

  // Safety check: the Apps Script says which database it means to fill ("database").
  // If this deployment is connected to a different one (e.g. MONGO_URI copied from Thailand),
  // refuse before anything is written.
  if (!body.database || body.database !== db.databaseName) {
    return send(res, 409, {
      error: `Wrong database: this dashboard is connected to "${db.databaseName}", the sync expects "${body.database || '(not sent)'}". Nothing was written. Fix MONGO_URI in Vercel.`,
      connectedDatabase: db.databaseName,
    });
  }
  if (action === 'checkTarget') return send(res, 200, { ok: true, connectedDatabase: db.databaseName });

  if (!/^[0-9a-f-]{36}$/i.test(String(syncId || ''))) return send(res, 400, { error: 'Bad syncId' });

  if (action === 'finishSync') {
    const coll = Object.values(DATA_COLLECTIONS).includes(body.collection) ? body.collection : null;
    if (!coll) return send(res, 400, { error: 'Unknown collection' });
    const count = await db.collection(coll).countDocuments({ _sync: syncId });
    if (typeof body.expected === 'number' && count !== body.expected) {
      // Something went missing: keep the old rows rather than deleting data the sheet still has.
      return send(res, 409, { error: `Expected ${body.expected} rows, found ${count}; old rows kept` });
    }
    const del = await db.collection(coll).deleteMany({ _sync: { $ne: syncId } });
    await db.collection(META).updateOne(
      { _id: 'lastUpdated' },
      { $set: { value: new Date(), [`counts.${coll}`]: count } },
      { upsert: true },
    );
    return send(res, 200, { ok: true, count, removed: del.deletedCount });
  }

  const spec = UPSERTS[action];
  if (!spec) return send(res, 400, { error: 'Unknown action' });
  if (!Array.isArray(docs) || docs.length > MAX_DOCS) return send(res, 400, { error: 'docs must be an array of up to ' + MAX_DOCS });

  const ops = [];
  for (const raw of docs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const doc = cleanDoc(raw);
    const filter = {};
    if (spec.key.some((k) => { filter[k] = doc[k]; return doc[k] === undefined || doc[k] === null || doc[k] === ''; })) continue;
    ops.push({ updateOne: { filter, update: { $set: { ...doc, _sync: syncId } }, upsert: true } });
  }
  if (ops.length) await db.collection(spec.coll).bulkWrite(ops, { ordered: false });
  return send(res, 200, { ok: true, upserted: ops.length });
}

module.exports = async function handler(req, res) {
  // GET /api/mongo-batch?action=lastUpdated → { lastUpdated } (no sign-in; used for "Updated …" cards)
  if (req.method === 'GET' && (req.query || {}).action === 'lastUpdated') {
    try {
      const doc = await (await getDb()).collection(META).findOne({ _id: 'lastUpdated' });
      return send(res, 200, { lastUpdated: doc && doc.value ? new Date(doc.value).toISOString() : null });
    } catch (e) {
      console.error('[api/mongo-batch] lastUpdated', e);
      return send(res, 500, { lastUpdated: null });
    }
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
  const body = readBody(req);
  const action = body.action || req.query.action;
  body.action = action;

  try {
    if (UPSERTS[action] || action === 'finishSync' || action === 'checkTarget') {
      if (!(await isSyncCaller(req))) {
        return send(res, 401, { error: 'Sync must run as an Admin of this dashboard (users collection) or an account in SYNC_EMAILS' });
      }
      return await handleSync(req, res, body);
    }

    const ctx = await requireUser(req, res);
    if (!ctx) return;
    const { db, user } = ctx;

    switch (action) {
      case 'loadAll': {
        const [shipments, generalJobs, targets, mappings, tradelaneMappings] = await Promise.all([
          db.collection(DATA_COLLECTIONS.shipments).find({}, HIDE).toArray(),
          db.collection(DATA_COLLECTIONS.generalJobs).find({}, HIDE).toArray(),
          db.collection(DATA_COLLECTIONS.targets).find({}, HIDE).toArray(),
          db.collection(DATA_COLLECTIONS.mappings).find({}, HIDE).toArray(),
          db.collection(DATA_COLLECTIONS.tradelaneMappings).find({}, HIDE).toArray(),
        ]);
        return send(res, 200, { shipments, generalJobs, targets, mappings, tradelaneMappings });
      }

      case 'getMappings': {
        const mappings = await db.collection(DATA_COLLECTIONS.mappings).find({}, HIDE).toArray();
        return send(res, 200, { mappings });
      }

      case 'getAnalytics': {
        if (!hasRole(user, ROLES.usage)) return send(res, 403, { error: 'No access' });
        const [users, logs] = await Promise.all([
          db.collection('users').find({}).toArray(),
          db.collection('usage_logs').find({}, { projection: { _id: 0 } }).sort({ ts: -1 }).limit(5000).toArray(),
        ]);
        return send(res, 200, { users: users.map(publicUser), logs });
      }

      default:
        return send(res, 400, { error: 'Unknown action' });
    }
  } catch (e) {
    console.error('[api/mongo-batch]', action, e);
    return send(res, 500, { error: 'Server error' });
  }
};
