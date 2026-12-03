// Hub sign-in for this dashboard. The SAR Systems Hub sends a short-lived HS256 token signed with
// SSO_SHARED_SECRET; /api/sso-verify checks it and gives the page a 12-hour pass ("sso.<data>.<sig>"),
// which the API accepts in place of a Google token. Node crypto only, no extra package.
const crypto = require('crypto');

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const fromB64url = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

function secret() {
  const s = process.env.SSO_SHARED_SECRET;
  if (!s) throw new Error('SSO_SHARED_SECRET is not set');
  return s;
}
const sign = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
function sameBytes(a, b) { return a.length === b.length && crypto.timingSafeEqual(a, b); }

/** Checks the Hub's token (HS256, issuer sar-systems-hub, not expired). Returns its claims or null. */
function verifyHubToken(token) {
  const [h, p, s] = String(token || '').split('.');
  if (!h || !p || !s) return null;
  try {
    if (fromB64url(h).alg !== 'HS256') return null;
    if (!sameBytes(Buffer.from(s, 'base64url'), sign(secret(), h + '.' + p))) return null;
    const claims = fromB64url(p);
    if (claims.iss !== 'sar-systems-hub') return null;
    if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now()) return null;
    return claims;
  } catch (e) { return null; }
}

// Its own key, so a pass can never be passed off as a Hub token or the other way round.
const sessionKey = () => sign(secret(), 'sar-sg-sales session v1');
const SESSION_MS = 12 * 60 * 60 * 1000;

function mintSession(email) {
  const data = b64url(JSON.stringify({ email: String(email).toLowerCase(), exp: Date.now() + SESSION_MS }));
  return 'sso.' + data + '.' + b64url(sign(sessionKey(), data));
}

/** Returns { email } for a valid, unexpired pass, else null (same shape the Google check returns). */
function verifySession(token) {
  const [tag, data, s] = String(token || '').split('.');
  if (tag !== 'sso' || !data || !s) return null;
  try {
    if (!sameBytes(Buffer.from(s, 'base64url'), sign(sessionKey(), data))) return null;
    const { email, exp } = fromB64url(data);
    return email && exp > Date.now() ? { email } : null;
  } catch (e) { return null; }
}

module.exports = { verifyHubToken, mintSession, verifySession };
