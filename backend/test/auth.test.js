const test = require('node:test');
const assert = require('node:assert');
const { createAuth, isOriginAllowed, COOKIE_NAME } = require('../utils/auth');

const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

test('auth disabled when username or password is missing', () => {
  assert.strictEqual(createAuth({}).enabled, false);
  assert.strictEqual(createAuth({ username: 'a' }).enabled, false);
  assert.strictEqual(createAuth({}).isAuthorized({ headers: {} }), true);
});

test('Basic header: right credentials pass, anything else fails', () => {
  const auth = createAuth({ username: 'admin', password: 'p:ss' });
  assert.strictEqual(auth.isAuthorized({ headers: { authorization: basic('admin', 'p:ss') } }), true);
  assert.strictEqual(auth.isAuthorized({ headers: { authorization: basic('admin', 'wrong') } }), false);
  assert.strictEqual(auth.isAuthorized({ headers: { authorization: basic('root', 'p:ss') } }), false);
  assert.strictEqual(auth.isAuthorized({ headers: { authorization: 'Bearer x' } }), false);
  assert.strictEqual(auth.isAuthorized({ headers: {} }), false);
});

test('issued cookie authorizes; a forged one does not', () => {
  const auth = createAuth({ username: 'admin', password: 'secret' });
  const headers = {};
  const res = { append: (k, v) => { headers[k] = v; } };
  auth.issueCookie({ headers: {}, secure: false }, res, () => {});
  const cookie = headers['Set-Cookie'];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const pair = cookie.split(';')[0];
  assert.strictEqual(auth.isAuthorized({ headers: { cookie: `other=1; ${pair}` } }), true);
  assert.strictEqual(auth.isAuthorized({ headers: { cookie: `${COOKIE_NAME}=deadbeef` } }), false);
  // Changing the password invalidates old cookies.
  const rotated = createAuth({ username: 'admin', password: 'new' });
  assert.strictEqual(rotated.isAuthorized({ headers: { cookie: pair } }), false);
});

test('cookie gets Secure behind an https proxy', () => {
  const auth = createAuth({ username: 'a', password: 'b' });
  let c = '';
  auth.issueCookie({ headers: { 'x-forwarded-proto': 'https' } }, { append: (_, v) => { c = v; } }, () => {});
  assert.match(c, /; Secure/);
});

test('origin: same-origin by default, allowlist when configured', () => {
  const req = (origin, host, xfh) => ({ headers: { origin, host, 'x-forwarded-host': xfh } });
  assert.strictEqual(isOriginAllowed(req(undefined, 'a.com'), null), true);
  assert.strictEqual(isOriginAllowed(req('https://a.com', 'a.com'), null), true);
  assert.strictEqual(isOriginAllowed(req('https://evil.com', 'a.com'), null), false);
  assert.strictEqual(isOriginAllowed(req('https://a.com', 'internal:3001', 'a.com'), null), true);
  assert.strictEqual(isOriginAllowed(req('null', 'a.com'), null), false);
  assert.strictEqual(isOriginAllowed(req('https://b.com', 'a.com'), ['https://b.com']), true);
  assert.strictEqual(isOriginAllowed(req('https://a.com', 'a.com'), ['https://b.com']), false);
  assert.strictEqual(isOriginAllowed(req('https://evil.com', 'a.com'), ['*']), true);
});
