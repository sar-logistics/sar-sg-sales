// POST from the SAR Systems Hub (form field sso_token). Signs the person in if they are an
// active user of this dashboard, then hands the page a session pass and opens the dashboard.
const { MongoClient } = require('mongodb');
const { verifyHubToken, mintSession } = require('./_session');

let clientPromise = null;
function getDb() {
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('MONGODB_URI (or MONGO_URI) is not set');
  if (!clientPromise) {
    clientPromise = new MongoClient(uri, { maxPoolSize: 5 }).connect()
      .catch((e) => { clientPromise = null; throw e; });
  }
  return clientPromise.then((c) => c.db(process.env.MONGODB_DB || undefined));
}

const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><title>Signing in…</title></head><body>${body}</body></html>`;
const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).send('Method not allowed');
  const token = req.body && req.body.sso_token;
  if (!token) return res.status(400).send('Missing sso_token');
  if (!process.env.SSO_SHARED_SECRET) {
    console.error('sso-verify: SSO_SHARED_SECRET is not set');
    return res.status(500).send('Sign-in is temporarily unavailable. Please try again later.');
  }

  const claims = verifyHubToken(token);
  if (!claims) {
    console.error('sso-verify: bad signature, wrong issuer or expired token');
    return res.status(401).send('Invalid or expired sign-in link. Please return to the Hub and try again.');
  }
  const email = String(claims.email || '').toLowerCase().trim();
  if (!email) return res.status(400).send('Token missing email');

  try {
    const db = await getDb();
    const user = await db.collection('users').findOne({ email });
    if (!user || user.active === false) {
      return res.status(403).send('Access denied. Your account is not registered in this dashboard. Contact your administrator.');
    }
    const profile = { email, name: user.name || email.split('@')[0], picture: null };
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(page(`<p>Signing you in…</p><script>
try {
  sessionStorage.setItem('sarOAuthToken', ${json(mintSession(email))});
  sessionStorage.setItem('sarSsoProfile', ${json(JSON.stringify(profile))});
} catch (e) {}
location.replace('/');
</script>`));
  } catch (e) {
    console.error('sso-verify error', e);
    return res.status(500).send('Something went wrong signing you in. Please try again from the Hub.');
  }
};
