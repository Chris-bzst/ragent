// End-to-end: boot the real server with Basic Auth on and prove the terminal
// WebSocket can no longer be opened without credentials (it used to be).
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const USER = 'admin';
const PASS = 'secret';
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function boot(extraEnv) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-test-'));
  const env = {
    PATH: process.env.PATH, PORT: String(port), RAGENT_TEAM: '0', HOME: dir, WORKSPACE_DIR: dir,
    SESSION_STORE_PATH: path.join(dir, 'sessions'), RAGENT_RECONCILE: '0', SHELL: '/bin/sh',
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    const up = await new Promise((r) => http.get(`http://127.0.0.1:${port}/health`, (res) => { res.resume(); r(res.statusCode === 200); }).on('error', () => r(false)));
    if (up) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return { port, stop: () => { proc.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } };
}

// Resolves 'open' or the HTTP status the handshake was refused with.
function tryWs(port, urlPath, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, { headers });
    ws.on('open', () => { ws.terminate(); resolve('open'); });
    ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
    ws.on('error', (e) => resolve(`error: ${e.message}`));
  });
}

function get(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => { res.resume(); resolve(res); }).on('error', reject);
  });
}

test('with Basic Auth configured', async (t) => {
  const srv = await boot({ AUTH_USERNAME: USER, AUTH_PASSWORD: PASS });
  t.after(srv.stop);

  await t.test('HTTP without credentials is refused', async () => {
    assert.strictEqual((await get(srv.port, '/')).statusCode, 401);
    assert.strictEqual((await get(srv.port, '/api/conversations')).statusCode, 401, 'the web view API too');
    assert.strictEqual((await get(srv.port, '/api/conversations/stream')).statusCode, 401);
  });
  await t.test('terminal WebSocket without credentials is refused', async () => {
    assert.strictEqual(await tryWs(srv.port, '/', {}), 401);
  });
  await t.test('terminal WebSocket with wrong password is refused', async () => {
    assert.strictEqual(await tryWs(srv.port, '/', { Authorization: basic(USER, 'nope') }), 401);
  });
  await t.test('preview WebSocket without credentials is refused', async () => {
    assert.strictEqual(await tryWs(srv.port, '/preview/5173/', {}), 401);
  });
  await t.test('terminal WebSocket with Basic credentials opens', async () => {
    assert.strictEqual(await tryWs(srv.port, '/', { Authorization: basic(USER, PASS) }), 'open');
  });
  await t.test('cookie from an authenticated page load opens the WebSocket', async () => {
    const res = await get(srv.port, '/', { Authorization: basic(USER, PASS) });
    assert.strictEqual(res.statusCode, 200);
    const cookie = String(res.headers['set-cookie'] || '').split(';')[0];
    assert.ok(cookie, 'expected a Set-Cookie on the authenticated response');
    assert.strictEqual(await tryWs(srv.port, '/', { Cookie: cookie }), 'open');
  });
  await t.test('cross-site Origin is refused even with credentials', async () => {
    assert.strictEqual(await tryWs(srv.port, '/', { Authorization: basic(USER, PASS), Origin: 'https://evil.example' }), 403);
  });
  await t.test('same-origin Origin is accepted', async () => {
    assert.strictEqual(await tryWs(srv.port, '/', { Authorization: basic(USER, PASS), Origin: `http://127.0.0.1:${srv.port}` }), 'open');
  });
});

test('without auth configured the terminal still opens (unchanged behaviour)', async (t) => {
  const srv = await boot({});
  t.after(srv.stop);
  assert.strictEqual(await tryWs(srv.port, '/', {}), 'open');
});
