// node --test test/  — checks the Hub token and session pass logic in api/_session.js
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
process.env.SSO_SHARED_SECRET = 'test-secret';
const { verifyHubToken, mintSession, verifySession } = require('../api/_session');

const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function hubToken(claims, key = 'test-secret', alg = 'HS256') {
  const hp = b({ alg, typ: 'JWT' }) + '.' + b(claims);
  return hp + '.' + crypto.createHmac('sha256', key).update(hp).digest('base64url');
}
const future = Math.floor(Date.now() / 1000) + 60;

test('accepts a valid Hub token', () => {
  assert.equal(verifyHubToken(hubToken({ email: 'a@x.com', iss: 'sar-systems-hub', exp: future })).email, 'a@x.com');
});
test('rejects wrong secret, issuer, expiry and alg', () => {
  assert.equal(verifyHubToken(hubToken({ email: 'a@x.com', iss: 'sar-systems-hub', exp: future }, 'other')), null);
  assert.equal(verifyHubToken(hubToken({ email: 'a@x.com', iss: 'someone', exp: future })), null);
  assert.equal(verifyHubToken(hubToken({ email: 'a@x.com', iss: 'sar-systems-hub', exp: 1 })), null);
  assert.equal(verifyHubToken(hubToken({ email: 'a@x.com', iss: 'sar-systems-hub', exp: future }, 'test-secret', 'none')), null);
  assert.equal(verifyHubToken('garbage'), null);
});
test('session pass round-trips and resists tampering', () => {
  const pass = mintSession('A@X.com');
  assert.deepEqual(verifySession(pass), { email: 'a@x.com' });
  const [tag, , sig] = pass.split('.');
  assert.equal(verifySession([tag, b({ email: 'boss@x.com', exp: Date.now() + 1e6 }), sig].join('.')), null);
  // a Hub token is not a session pass
  assert.equal(verifySession(hubToken({ email: 'a@x.com', iss: 'sar-systems-hub', exp: future })), null);
});
