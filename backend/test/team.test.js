const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { describe: describeEvent } = require('../team/github');
const { Push } = require('../team/push');

const STUB = path.join(__dirname, 'fixtures', 'claude-live-stub.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, timeout = 10000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v; try { v = await fn(); } catch (_) { v = false; }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-team-'));
  const w = { root, ws: path.join(root, 'ws'), home: path.join(root, 'home') };
  fs.mkdirSync(w.ws); fs.mkdirSync(w.home);
  w.calls = () => { try { return fs.readFileSync(path.join(w.home, 'live-calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse); } catch (_) { return []; } };
  w.got = (id) => w.calls().filter((c) => c.name === id && c.got).map((c) => c.got);
  w.starts = (id) => w.calls().filter((c) => c.name === id && c.start);
  w.state = (id) => JSON.parse(fs.readFileSync(path.join(w.ws, '.ragent', 'team', id, 'state.json'), 'utf8'));
  w.member = (id, cfg = {}, fresh = false) => {
    const d = path.join(w.ws, 'team', id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'member.json'), JSON.stringify(cfg));
    fs.writeFileSync(path.join(d, 'CLAUDE.md'), `# ${id}`);
    if (w.fromBefore || fresh) return;
    // Someone who has settled in already.
    const st = path.join(w.ws, '.ragent', 'team', id);
    fs.mkdirSync(st, { recursive: true });
    fs.writeFileSync(path.join(d, '.ragent-id'), `mark-${id}`);
    fs.writeFileSync(path.join(st, 'state.json'), JSON.stringify({ mark: `mark-${id}`, settling: false }));
  };
  return w;
}
async function boot(w, extra = {}) {
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, HOME: w.home, PORT: String(port), WORKSPACE_DIR: w.ws, SESSION_STORE_PATH: path.join(w.ws, 'sessions'), RAGENT_RECONCILE: '0',
      RAGENT_CLAUDE_BIN: STUB, GITHUB_WEBHOOK_SECRET: 's', RAGENT_GITHUB_TOKEN: 'tok-123456', GITHUB_API_URL: 'http://127.0.0.1:9',
      RAGENT_TEAM_SCAN_MS: '150', RAGENT_TEAM_MAIL_MS: '150', RAGENT_TEAM_BACKOFF_MS: '100', RAGENT_TEAM_RETRY_MS: '200', RAGENT_LOGIN_CHECK_MS: '300', ...extra },
  });
  let err = ''; proc.stderr.on('data', (d) => { err += d; });
  const req = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port, path: url, method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => (b += c)); res.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject); r.end(data || undefined);
  });
  await waitFor(async () => (await req('GET', '/health')).status === 200, `server up (${err})`);
  const srv = {
    req, port, err: () => err,
    kill: (sig = 'SIGKILL') => new Promise((r) => { if (proc.exitCode !== null || proc.signalCode) return r(); proc.once('exit', r); proc.kill(sig); setTimeout(() => proc.kill('SIGKILL'), 1500).unref(); return undefined; }),
    team: async () => (await req('GET', '/api/team')).body,
    log: async (id) => (await req('GET', `/api/team/${id}`)).body.log,
    said: async (id) => (await srv.log(id)).filter((e) => e.kind === 'said').map((e) => e.text),
    tell: (id, text) => req('POST', `/api/team/${id}/messages`, { text }),
    hook: (event, payload) => req('POST', '/webhooks/github', payload, { 'x-github-event': event, 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', 's').update(JSON.stringify(payload)).digest('hex') }),
  };
  return srv;
}

test('a colleague joins, talks, and stays the same one across crashes and restarts', async (t) => {
  const w = world();
  let srv = await boot(w);
  t.after(() => srv.kill());

  await t.test('the lead is there from the start, alone, and gets the place going once', async () => {
    await waitFor(() => /You have just started here, and Claude is logged in.*bring one in now/.test(w.got('lead')[0]), 'settles in');
    const { members } = await srv.team();
    assert.strictEqual(members.length, 1);
    const [m] = members;
    assert.deepStrictEqual([m.id, m.name, m.lead], ['lead', 'Lead', true]);
    const md = fs.readFileSync(path.join(w.ws, 'team', 'lead', 'CLAUDE.md'), 'utf8');
    assert.match(md, /^# You are Lead\n/);
    assert.ok(!md.includes('{{'));
    assert.strictEqual(w.starts('lead')[0].cwd, path.join(w.ws, 'team', 'lead'));
    const charter = w.got('lead')[0].match(/from (\S+caretaker\.md)/)[1];
    assert.ok(fs.readFileSync(charter, 'utf8').includes('{{workspace}}'), 'the ready charter is where it says');
    const page = (url) => new Promise((r) => http.get({ host: '127.0.0.1', port: srv.port, path: url }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => r(b)); }));
    assert.match(await page('/'), /team\.js/);
    assert.match(await page('/terminal'), /xterm/);
    // It takes the name it is given (its own file, its own edit).
    fs.writeFileSync(path.join(w.ws, 'team', 'lead', 'member.json'), JSON.stringify({ name: '小林', lead: true, repos: [] }));
    assert.strictEqual((await srv.team()).members[0].name, '小林');
    await srv.req('POST', '/api/team/lead/restart', {});
    await waitFor(() => w.starts('lead').length === 2, 'back');
    await sleep(300);
    assert.strictEqual(w.got('lead').length, 1, 'once');
  });

  await t.test('says what it says, whole characters and no token; [silent] is not shown', async () => {
    await srv.tell('lead', 'SAY:你好，做完了');
    await waitFor(async () => (await srv.said('lead')).includes('你好，做完了'), 'reply');
    await srv.tell('lead', 'ENV:GH_TOKEN');
    await waitFor(async () => (await srv.said('lead')).some((x) => x === 'GH_TOKEN=***'), 'it has the token, the page does not');
    await srv.tell('lead', 'ENV:GIT_AUTHOR_NAME');
    await waitFor(async () => (await srv.said('lead')).includes('GIT_AUTHOR_NAME=小林'), 'commits under its name');
    await srv.tell('lead', 'SAY:[silent]~nothing');
    await waitFor(() => !w.state('lead').pending.length && !w.state('lead').working, 'done');
    await srv.tell('lead', 'SAY:last');
    await waitFor(async () => (await srv.said('lead')).includes('last'), 'last');
    assert.ok(!(await srv.said('lead')).some((x) => /nothing/.test(x)));
  });

  await t.test('can be stopped in the middle, and goes on listening', async () => {
    await srv.tell('lead', 'SLEEP:8000 long');
    await waitFor(async () => (await srv.team()).members[0].status === 'working', 'working');
    assert.strictEqual((await srv.req('POST', '/api/team/lead/interrupt', {})).body.stopped, true);
    await waitFor(async () => (await srv.log('lead')).some((e) => e.kind === 'notice' && /Stopped/.test(e.text)), 'stopped');
    await srv.tell('lead', 'SAY:still-here');
    await waitFor(async () => (await srv.said('lead')).includes('still-here'), 'answers', 3000);
  });

  await t.test('a crash in the middle: same session, told so, and gets the message again', async () => {
    const session = w.state('lead').session;
    const n = w.starts('lead').length;
    process.kill(w.starts('lead').pop().pid, 0);
    await srv.tell('lead', 'SLEEP:3000 SAY:survived');
    await waitFor(() => w.got('lead').some((x) => /survived/.test(x)), 'taken');
    process.kill(w.starts('lead').pop().pid, 'SIGKILL');
    await waitFor(() => w.starts('lead').length === n + 1, 'back');
    assert.deepStrictEqual(w.starts('lead').pop().start.slice(-2), ['--resume', session]);
    await waitFor(async () => (await srv.said('lead')).includes('survived'), 'did it after all');
    assert.match(w.got('lead').slice(-2)[0], /^\[ragent\] You were restarted in the middle.*handed to you again/s);
  });

  await t.test('a redeploy: what was running in the background is reported lost; idle colleagues are not bothered', async () => {
    await srv.tell('lead', 'TASK SAY:started');
    await waitFor(async () => (await srv.team()).members[0].status === 'background', 'background');
    await srv.kill('SIGTERM');
    let n = w.got('lead').length;
    srv = await boot(w);
    await waitFor(() => w.got('lead').length === n + 1, 'told');
    assert.match(w.got('lead').pop(), /sub-agents and background commands that were running are gone/);
    await waitFor(async () => (await srv.team()).members[0].status === 'idle', 'idle');
    await srv.kill('SIGTERM');
    n = w.got('lead').length;
    srv = await boot(w);
    await waitFor(async () => (await srv.team()).members[0].status === 'idle', 'idle again');
    await sleep(400);
    assert.strictEqual(w.got('lead').length, n);
    assert.ok((await srv.said('lead')).includes('survived'), 'the page still shows what was said');
  });

  await t.test('a message sent while it is down is not lost', async () => {
    fs.writeFileSync(path.join(w.home, 'live-die'), 'boom\n');
    process.kill(w.starts('lead').pop().pid, 'SIGKILL');
    await waitFor(async () => (await srv.log('lead')).some((e) => e.kind === 'notice' && /cannot stay online: boom/.test(e.text)), 'the operator is told');
    await srv.tell('lead', 'SAY:waited');
    fs.rmSync(path.join(w.home, 'live-die'));
    await waitFor(async () => (await srv.said('lead')).includes('waited'), 'delivered later');
  });

  await t.test('its session is gone: a new one, and the message still arrives', async () => {
    fs.rmSync(path.join(w.home, 'live-sessions'), { recursive: true });
    await srv.req('POST', '/api/team/lead/restart', {});
    await waitFor(async () => (await srv.log('lead')).some((e) => /starts a new one/.test(e.text)), 'said so');
    await srv.tell('lead', 'SAY:fresh');
    await waitFor(async () => (await srv.said('lead')).includes('fresh'), 'works');
  });

  await t.test('not logged in: said plainly; logging in on the page, and what was missed is done without asking again', async () => {
    fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
    await srv.tell('lead', 'SAY:missed');
    await waitFor(async () => (await srv.log('lead')).some((e) => e.kind === 'notice' && /not logged in here/.test(e.text)), 'notice');
    const n = w.starts('lead').length;
    const l = (await srv.team()).login;
    assert.deepStrictEqual([l.loggedIn, l.url], [false, null]);
    const begun = (await srv.req('POST', '/api/login', {})).body;
    assert.strictEqual(begun.url, 'https://claude.ai/oauth/authorize?x=1&state=2');
    assert.match((await srv.req('POST', '/api/login', { code: 'half' })).body.error, /full code/);
    assert.match((await srv.req('POST', '/api/login', { code: 'bad#code' })).body.error, /wasn't accepted/);
    assert.match((await srv.req('POST', '/api/login', { code: 'good#code' })).body.error, /./, 'that sign-in is over');
    await srv.req('POST', '/api/login', {});
    assert.deepStrictEqual((await srv.req('POST', '/api/login', { code: ' good#code\n' })).body, { loggedIn: true, url: null, error: null, account: 'login' });
    await waitFor(async () => (await srv.said('lead')).includes('missed'), 'the missed one is done');
    assert.strictEqual(w.starts('lead').length, n + 1);
    // Only a login problem is one.
    await srv.tell('lead', 'SAY:The~page~now~says~Not~logged~in');
    await waitFor(async () => (await srv.said('lead')).includes('The page now says Not logged in'), 'an answer about it');
    await srv.tell('lead', 'SAY:PR~#401~is~merged,~the~401~on~/login~too');
    await waitFor(async () => (await srv.said('lead')).includes('PR #401 is merged, the 401 on /login too'), 'said as it is');
  });

  await t.test('a failed turn is tried again, and nothing said meanwhile is lost', async () => {
    await srv.tell('lead', 'FAIL:2 SAY:got-through');
    await waitFor(async () => (await srv.said('lead')).includes('got-through'), 'in the end');
    const notices = (await srv.log('lead')).filter((e) => /529 overloaded/.test(e.text));
    assert.strictEqual(notices.length, 1, 'the same trouble is told once');
    assert.strictEqual(w.state('lead').pending.length, 0);
    // Tried again behind something newer: the CLI's order, not ours.
    await srv.tell('lead', 'FAIL:3 older');
    await waitFor(() => w.state('lead').pending.some((p) => p.failed), 'failed');
    await srv.tell('lead', 'SLEEP:600 newer');
    await srv.tell('lead', 'newest SAY:all-done');
    await waitFor(async () => (await srv.said('lead')).includes('all-done'), 'all done');
    await waitFor(() => !w.state('lead').pending.length, 'nothing left over');
    // One that never works is given up, and said so.
    await srv.tell('lead', 'BAD hopeless');
    await waitFor(async () => (await srv.log('lead')).some((e) => /Given up after 5 tries: BAD hopeless/.test(e.text)), 'given up', 15000);
    assert.strictEqual(w.state('lead').pending.length, 0);
  });

  await t.test('trouble that passes is waited out; one that crashes it every time is not', async () => {
    await srv.tell('lead', 'FAIL:6 SAY:patience');
    await waitFor(async () => (await srv.said('lead')).includes('patience'), 'after six failures', 30000);
    await srv.tell('lead', 'DIE');
    await waitFor(async () => (await srv.log('lead')).some((e) => /Given up after 5 tries: DIE/.test(e.text)), 'given up', 20000);
    await srv.tell('lead', 'SAY:alive');
    await waitFor(async () => (await srv.said('lead')).includes('alive'), 'works', 15000);
    assert.ok(w.got('lead').every((x) => (x.match(/You were restarted/g) || []).length <= 1), 'nothing piles up');
  });

  await t.test('told of a restart even if the first turn after it fails; a path is not a command', async () => {
    await srv.tell('lead', 'TASK');
    await waitFor(async () => (await srv.team()).members[0].status === 'background', 'background');
    fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
    let n = w.got('lead').length;
    await srv.req('POST', '/api/team/lead/restart', {});
    await waitFor(() => w.got('lead').length > n && !w.state('lead').working, 'told, but not heard');
    await srv.tell('lead', '/workspace/app crashes SAY:looked');
    await waitFor(() => w.state('lead').pending.some((p) => p.failed && /crashes/.test(p.text)), 'not heard either');
    await sleep(900); // `auth status` was asked meanwhile, and said so too
    n = w.got('lead').length;
    fs.rmSync(path.join(w.home, 'live-logged-out')); // in the terminal: noticed by itself
    await waitFor(async () => (await srv.said('lead')).includes('looked'), 'the message with a path');
    assert.ok(w.got('lead').slice(n).some((x) => /You were restarted/.test(x)), 'and the restart');
    await waitFor(() => !w.state('lead').pending.length && !w.state('lead').working, 'done');
  });

  await t.test('a turn of its own that fails is taken up again', async () => {
    const n = w.got('lead').length;
    await srv.tell('lead', 'SELF');
    await waitFor(() => w.got('lead').slice(n).some((x) => /Your last turn failed before you could finish it/.test(x)), 'told to carry on');
    await waitFor(() => !w.state('lead').pending.length && !w.state('lead').working, 'done');
  });

  await t.test('/clear: once, the new session is the one kept, and its costs count', async () => {
    const before = w.state('lead').session;
    await srv.tell('lead', '/clear');
    await waitFor(() => w.state('lead').session !== before && !w.state('lead').pending.length, 'cleared');
    const spent = (await srv.team()).spentToday;
    await srv.tell('lead', 'COST:0.5 SAY:after-clear');
    await waitFor(async () => (await srv.said('lead')).includes('after-clear'), 'goes on');
    const more = (await srv.team()).spentToday - spent;
    assert.ok(more > 0.45 && more < 0.55, String(more));
    const n = w.starts('lead').length;
    await srv.req('POST', '/api/team/lead/restart', {});
    await waitFor(() => w.starts('lead').length > n, 'back');
    assert.strictEqual(w.starts('lead').pop().start.pop(), w.state('lead').session);
    assert.strictEqual(w.got('lead').filter((x) => x === '/clear').length, 1);
  });

  await t.test('messages that waited together are one turn, and done with', async () => {
    await srv.tell('lead', 'SLEEP:500 first');
    await waitFor(() => w.got('lead').pop() === 'SLEEP:500 first', 'busy');
    await srv.tell('lead', 'also this');
    await srv.tell('lead', 'yes, merge #12 SAY:both-done');
    await waitFor(async () => (await srv.said('lead')).includes('both-done'), 'done');
    assert.strictEqual(w.got('lead').pop(), 'also this\nyes, merge #12 SAY:both-done');
    assert.strictEqual(w.state('lead').pending.length, 0, 'not handed in again after a restart');
  });

  await t.test('Stop with nothing to stop does not swallow the next answer', async () => {
    assert.strictEqual((await srv.req('POST', '/api/team/lead/interrupt', {})).body.stopped, false);
    await srv.tell('lead', 'SAY:heard');
    await waitFor(async () => (await srv.said('lead')).includes('heard'), 'answer');
  });

  await t.test('a restart ends what it had started, and says so; costs are counted once', async () => {
    await srv.tell('lead', 'CHILD TASK COST:2 SAY:delegated');
    await waitFor(async () => (await srv.said('lead')).includes('delegated'), 'delegated');
    const { child } = w.calls().filter((c) => c.child).pop();
    const spent = (await srv.team()).spentToday;
    assert.ok(spent >= 2);
    const n = w.got('lead').length;
    await srv.req('POST', '/api/team/lead/restart', {});
    await waitFor(() => w.got('lead').length === n + 1, 'told');
    assert.match(w.got('lead').pop(), /that were running are gone/);
    const state = () => { try { return fs.readFileSync(`/proc/${child}/stat`, 'utf8').split(') ')[1][0]; } catch (_) { return 'gone'; } };
    assert.ok(['gone', 'Z'].includes(state()), `no orphan (${state()})`);
    await waitFor(() => !w.state('lead').working, 'done');
    const after = (await srv.team()).spentToday;
    assert.ok(after - spent < 0.1, `the resumed session's total is not today's again: ${spent} → ${after}`);
    process.kill(w.starts('lead').pop().pid, 'SIGKILL');
    await waitFor(() => w.starts('lead').length && w.state('lead').started, 'back');
    await srv.tell('lead', 'COST:1 SAY:cheap');
    await waitFor(async () => (await srv.said('lead')).includes('cheap'), 'cheap');
    const last = (await srv.team()).spentToday;
    assert.ok(last - after > 0.9 && last - after < 1.2, `${after} → ${last}`);
  });
});

test('the team: joining by directory, talking, mail, budget', async (t) => {
  const w = world();
  w.member('lead', { name: 'Lin', lead: true, repos: ['O/Lib'] });
  const srv = await boot(w, { RAGENT_DAILY_BUDGET_USD: '5' });
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length, 'lead online');

  await t.test('a new directory is a new colleague; removing it lets them go', async () => {
    w.member('dev', { name: 'Dev', repos: ['o/app'] });
    await waitFor(() => w.starts('dev').length, 'dev online');
    await srv.tell('dev', 'PEER:lead:hello');
    await waitFor(async () => (await srv.log('dev')).some((e) => e.kind === 'peer' && e.to === 'Lin' && e.text === 'hello'), 'their talk is visible');
    await srv.tell('dev', `PEER:uds:/tmp/cc-socks/${w.starts('lead').pop().pid}.sock:by-socket`);
    await waitFor(async () => (await srv.log('dev')).some((e) => e.kind === 'peer' && e.to === 'Lin' && e.text === 'by-socket'), 'by name, not by socket');
    w.member('temp', {}, true);
    await waitFor(() => /^\[ragent\] You have just started here\. Read your CLAUDE\.md and begin\.$/.test(w.got('temp')[0]), 'temp begins by themselves');
    const { pid } = w.starts('temp')[0];
    await srv.tell('temp', 'COST:1 SAY:hi');
    await waitFor(async () => (await srv.said('temp')).includes('hi'), 'said hi');
    const spent = (await srv.team()).spentToday;
    fs.rmSync(path.join(w.ws, 'team', 'temp'), { recursive: true });
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch (_) { return true; } }, 'temp gone');
    assert.deepStrictEqual((await srv.team()).members.map((m) => m.id), ['lead', 'dev']);
    assert.strictEqual((await srv.team()).spentToday, spent, 'what they spent stays spent');
    w.member('temp', {}, true);
    await waitFor(() => w.got('temp').filter((x) => /just started here/.test(x)).length === 2, 'someone new');
    assert.ok(!(await srv.said('temp')).includes('hi'), 'who starts afresh');
    assert.ok(!w.got('dev').some((x) => /just started here/.test(x)), 'who was here already is left alone');
    // Away for a moment is not gone: the same one comes back.
    const md = path.join(w.ws, 'team', 'dev', 'CLAUDE.md');
    const { session } = w.state('dev');
    fs.renameSync(md, `${md}.x`);
    await waitFor(async () => !(await srv.team()).members.some((m) => m.id === 'dev'), 'away');
    fs.renameSync(`${md}.x`, md);
    await waitFor(async () => (await srv.team()).members.some((m) => m.id === 'dev' && m.status === 'idle'), 'back');
    assert.strictEqual(w.state('dev').session, session);
    assert.ok((await srv.log('dev')).length, 'with its log');
    fs.rmSync(path.join(w.ws, 'team', 'temp'), { recursive: true });
    await waitFor(async () => (await srv.team()).members.length === 2, 'gone again');
  });

  await t.test('GitHub events reach who has the repository, else the lead; several at once are one message', async () => {
    const suite = (repo, app) => ({ action: 'completed', repository: { full_name: repo }, check_suite: { conclusion: 'failure', head_branch: 'x', head_sha: 'abcdef1234', app: { name: app }, pull_requests: [{ number: 3 }] } });
    await srv.hook('check_suite', suite('o/app', 'Actions'));
    await srv.hook('check_suite', suite('o/app', 'Lint'));
    const text = await waitFor(() => w.got('dev').find((x) => /^\[github\]/.test(x)), 'dev hears');
    assert.match(text, /CI \(Actions\) finished on o\/app PR #3, branch x, commit abcdef12: failure\.\n\nCI \(Lint\)/);
    await srv.hook('check_suite', suite('o/unowned', 'Actions'));
    await waitFor(() => w.got('lead').some((x) => /o\/unowned/.test(x)), 'lead hears of the rest');
    assert.ok(!w.got('lead').some((x) => /o\/app/.test(x)));
    // Theirs alone: the older conversations do not also start on it.
    await srv.hook('issues', { action: 'labeled', label: { name: 'agent' }, repository: { full_name: 'o/lib' }, sender: { login: 'chris' }, issue: { number: 9, title: 'T', user: { login: 'chris' }, labels: [{ name: 'agent' }] } });
    await waitFor(() => w.got('lead').some((x) => /o\/lib#9/.test(x)), 'whatever the case of the name');
    assert.strictEqual((await srv.req('GET', '/api/conversations')).body.conversations.length, 0);
  });

  await t.test('a member.json that cannot be read changes nothing, and is said', async () => {
    const f = path.join(w.ws, 'team', 'dev', 'member.json');
    fs.writeFileSync(f, '{ "name": "Dev", "repos": ["o/app"], }');
    const dev = (await srv.team()).members.find((m) => m.id === 'dev');
    assert.deepStrictEqual([dev.name, dev.repos], ['Dev', ['o/app']]);
    assert.match(dev.trouble, /member\.json cannot be read/);
    assert.deepStrictEqual(w.state('dev').config, { name: 'Dev', repos: ['o/app'] }, 'also after a restart');
    fs.writeFileSync(f, '{ "name": "Dev", "repos": ["o/app"] }');
    assert.strictEqual((await srv.team()).members.find((m) => m.id === 'dev').trouble, null);
  });

  await t.test('a file sent along lands in their inbox, under a name that is safe', async () => {
    const send = (name, body, type = 'application/octet-stream', id = 'lead') => fetch(`http://127.0.0.1:${srv.port}/api/team/${id}/files?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': type }, body });
    const r = await send('../../etc/结账 $(x).png', Buffer.from([1, 2, 0, 255]));
    assert.strictEqual(r.status, 201);
    const { file } = await r.json();
    assert.match(file, /^inbox\/\d{4}-\d\d-\d\d-[0-9a-f]{6}-结账-x-\.png$/);
    assert.deepStrictEqual([...fs.readFileSync(path.join(w.ws, 'team', 'lead', file))], [1, 2, 0, 255]);
    assert.strictEqual((await send('x', 'x', 'text/plain')).status, 415, 'not from a form on another site');
    assert.strictEqual((await send('x', '')).status, 400);
    assert.strictEqual((await send('x', Buffer.alloc(26 * 1024 * 1024))).status, 413);
    assert.strictEqual((await send('x', 'x', undefined, 'nobody')).status, 404);
  });

  await t.test('writes need JSON; unknown colleagues are 404', async () => {
    assert.strictEqual((await srv.req('POST', '/api/team/lead/messages', null)).status, 415);
    assert.strictEqual((await srv.tell('nobody', 'x')).status, 404);
  });

  await t.test('the budget stops everyone, says so, and keeps messages for later', async () => {
    await srv.tell('dev', 'COST:6 SAY:expensive');
    await waitFor(async () => (await srv.team()).members.every((m) => m.status === 'offline'), 'all stopped');
    const s = await srv.team();
    assert.ok(s.spentToday >= 6 && s.budget === 5);
    assert.match(s.members[0].trouble, /budget of \$5 is used up/);
    await srv.tell('lead', 'SAY:tomorrow');
    await sleep(500);
    assert.ok(!w.got('lead').some((x) => /tomorrow/.test(x)));
    assert.strictEqual(w.state('lead').pending.length, 1);
    assert.strictEqual((await srv.req('POST', '/api/team/lead/restart', {})).status, 409);
  });
});

test('settings are read as they are now; mail survives a redeploy; the older engine keeps what it has until it is handed over', async (t) => {
  const w = world();
  const gh = http.createServer((q, r) => { // GitHub, with one labeled issue in every repository
    r.setHeader('content-type', 'application/json');
    if (/\/branches\//.test(q.url)) { r.statusCode = 404; r.end('{}'); return; }
    r.end(JSON.stringify(/\/issues\?/.test(q.url) ? [{ number: 5, title: 'Old one', user: { login: 'chris' }, labels: [{ name: 'agent' }], body: '' }] : /\/comments/.test(q.url) ? [] : { default_branch: 'main' }));
  });
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  t.after(() => gh.close());
  const cfg = path.join(w.ws, '.ragent', 'config.json');
  const config = (c) => { fs.mkdirSync(path.dirname(cfg), { recursive: true }); fs.writeFileSync(cfg, JSON.stringify({ webhook_secret: 's', daily_budget_usd: 0, ...c })); };
  config({ github_token: 'first-token' });
  fs.mkdirSync(path.join(w.ws, 'agents'));
  fs.writeFileSync(path.join(w.ws, 'agents', 'agents.json'), JSON.stringify({ 'o/mine': {}, 'o/old': {} }));
  w.member('dev', { name: 'Dev', lead: true, repos: ['o/mine'] });
  const env = { RAGENT_GITHUB_TOKEN: '', RAGENT_RECONCILE: '1', RAGENT_TEAM_MAIL_MS: '60000', RAGENT_PROBE_SECRET: 'p', GITHUB_API_URL: `http://127.0.0.1:${gh.address().port}` };
  let srv = await boot(w, env);
  t.after(() => srv.kill());
  await waitFor(() => w.starts('dev').length, 'online');
  assert.strictEqual((await srv.team()).budget, 0, '0 is no limit');
  config({ github_token: 'first-token', daily_budget_usd: '' });
  assert.strictEqual((await srv.team()).budget, 50, 'left blank is not 0');

  config({ github_token: 'second-token' });
  await waitFor(() => w.starts('dev').length === 2, 'back with the new token');
  await srv.tell('dev', 'ENV:GH_TOKEN COST:99');
  await waitFor(async () => (await srv.said('dev')).includes('GH_TOKEN=***'), 'has it');
  assert.strictEqual((await srv.team()).members[0].status, 'idle', 'no limit, no stop');

  // The sweep at boot leaves a colleague's repository alone.
  await waitFor(async () => (await srv.req('GET', '/api/conversations')).body.conversations.some((c) => c.repo === 'o/old'), 'the other is picked up as before');
  assert.ok(!(await srv.req('GET', '/api/conversations')).body.conversations.some((c) => c.repo === 'o/mine'));
  // Handed over: the older engine lets go of it, wherever work comes from.
  const [old] = (await srv.req('GET', '/api/conversations')).body.conversations.filter((c) => c.repo === 'o/old');
  // What the older engine had not dealt with goes along.
  const metaFile = path.join(w.ws, '.ragent', 'conversations', old.id, 'meta.json');
  await waitFor(() => JSON.parse(fs.readFileSync(metaFile, 'utf8')).status !== 'running', 'its turn is over');
  fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), processedSeq: 0, failures: 0, status: 'idle' }));
  w.member('dev', { name: 'Dev', lead: true, repos: ['o/mine', 'o/old'] });
  const r = await srv.req('POST', `/api/conversations/${old.id}/messages`, { text: 'more' });
  assert.deepStrictEqual([r.status, r.body.error], [409, "o/old is Dev's: write to them on the Team page"]);
  const probe = { repo: 'o/old', branch: 'x', pr_number: 3, findings: [], summary: 'broken' };
  const p = await srv.req('POST', '/api/probe', probe, { 'x-probe-signature-256': 'sha256=' + crypto.createHmac('sha256', 'p').update(JSON.stringify(probe)).digest('hex') });
  assert.deepStrictEqual([p.status, p.body.colleague], [202, 'dev']);
  assert.ok(w.state('dev').pending.some((x) => /PR #3/.test(x.text)) || w.got('dev').some((x) => /PR #3/.test(x)), 'kept before it was accepted');
  const bad = { ...probe, findings: [null] };
  assert.strictEqual((await srv.req('POST', '/api/probe', bad, { 'x-probe-signature-256': 'sha256=' + crypto.createHmac('sha256', 'p').update(JSON.stringify(bad)).digest('hex') })).status, 500);
  assert.strictEqual((await srv.req('GET', '/health')).status, 200, 'still up');

  await srv.hook('issues', { action: 'closed', repository: { full_name: 'o/mine' }, sender: { login: 'chris' }, issue: { number: 1, title: 'T' } });
  await sleep(150);
  await srv.kill('SIGTERM');
  srv = await boot(w, env);
  await waitFor(() => w.got('dev').some((x) => /o\/mine#1 "T" was closed/.test(x) ) , 'the event was kept');
  await waitFor(() => w.got('dev').some((x) => /Left over from an earlier conversation on o\/old#5.*now yours:\nchris: /s.test(x)), 'what was left over');
  // Going down while someone works: nobody is brought back.
  await srv.tell('dev', 'SLEEP:4000 COST:1');
  await waitFor(() => w.state('dev').working, 'working');
  const open = http.get({ host: '127.0.0.1', port: srv.port, path: '/api/team/stream' }, (res) => res.resume()); // keeps the server from exiting at once
  open.on('error', () => {});
  await sleep(100);
  const n = w.starts('dev').length;
  await srv.kill('SIGTERM');
  assert.strictEqual(w.starts('dev').length, n);
});

test('a login comes first; the API key only lets the lead answer until then', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  w.member('dev', { name: 'Dev' });
  const srv = await boot(w, { CLAUDE_API_KEY: 'sk-operator-key' });
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length && w.starts('dev').length, 'online');
  assert.deepStrictEqual([(await srv.team()).login.account, w.starts('lead')[0].key, w.starts('dev')[0].key], ['key', 'sk-operator-key', null]);
  assert.match(w.starts('lead')[0].start.join(' '), /--append-system-prompt Claude is not logged in here yet.*ask them to log in first/);
  await srv.tell('lead', 'ENV:ANTHROPIC_API_KEY');
  await waitFor(async () => (await srv.said('lead')).includes('ANTHROPIC_API_KEY=***'), 'the lead answers; the key is not shown');
  await srv.tell('dev', 'SAY:my~turn');
  await waitFor(async () => (await srv.log('dev')).some((e) => /not logged in/.test(e.text)), 'the others wait');
  assert.ok(!w.got('lead').some((x) => /just started/.test(x)), 'nothing is set up on the key');

  await srv.req('POST', '/api/login', {});
  assert.strictEqual((await srv.req('POST', '/api/login', { code: 'good#code' })).body.loggedIn, true);
  await waitFor(async () => (await srv.said('dev')).includes('my turn'), 'now they work');
  await waitFor(() => w.got('lead').some((x) => /just started/.test(x)), 'and the lead sets up');
  const last = w.starts('lead').pop();
  assert.strictEqual(last.key, null, 'off the key');
  assert.ok(!/not logged in here yet/.test(last.start.join(' ')));
  assert.strictEqual((await srv.team()).login.account, 'login');

  // The login expires in the middle: the lead goes on, on the key, without losing a word.
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  await srv.tell('lead', 'SAY:still~with~you');
  await waitFor(async () => (await srv.said('lead')).includes('still with you'), 'answers');
  assert.strictEqual(w.starts('lead').pop().key, 'sk-operator-key');
  assert.ok(!(await srv.log('lead')).some((e) => e.kind === 'notice'));
});

test('the API key as the account, when asked for', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  w.member('dev', { name: 'Dev' });
  const srv = await boot(w, { ANTHROPIC_API_KEY: 'sk-main' }); // what the entrypoint does for RAGENT_USE_API_KEY=1
  t.after(() => srv.kill());
  await waitFor(() => w.got('lead').some((x) => /just started/.test(x)), 'sets up');
  assert.deepStrictEqual([(await srv.team()).login.account, w.starts('dev')[0].key], ['account', 'sk-main']);
});

test('a login that was revoked: one word about it, no going back and forth, and nothing set up on the key', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-revoked'), '');
  w.member('dev', { name: 'Dev' });
  const srv = await boot(w, { CLAUDE_API_KEY: 'sk-operator-key' });
  t.after(() => srv.kill());
  await waitFor(async () => (await srv.team()).login.account === 'key', 'found out by trying');
  await srv.tell('dev', 'SAY:my~turn');
  await srv.tell('lead', 'SAY:on~the~key');
  await waitFor(async () => (await srv.said('lead')).includes('on the key'), 'the lead answers');
  await waitFor(async () => (await srv.log('dev')).some((e) => /not logged in/.test(e.text)), 'the others wait');
  const n = [w.starts('lead').length, w.starts('dev').length];
  await sleep(1200); // several looks at the status, which says all is well
  assert.strictEqual((await srv.team()).login.account, 'key');
  assert.deepStrictEqual([w.starts('lead').length, w.starts('dev').length], n);
  assert.strictEqual((await srv.log('dev')).filter((e) => e.kind === 'notice').length, 1);
  const calls = w.calls();
  const onKey = calls.findIndex((c) => c.name === 'lead' && c.start && c.key);
  assert.ok(!calls.slice(onKey).some((c) => c.name === 'lead' && /just started here/.test(c.got || '')), 'settling in waits');

  await srv.req('POST', '/api/login', {});
  await srv.req('POST', '/api/login', { code: 'good#code' });
  await waitFor(async () => (await srv.said('dev')).includes('my turn'), 'they work');
  await waitFor(() => w.calls().slice(onKey).some((c) => c.name === 'lead' && /just started here/.test(c.got || '')), 'and the lead settles in');
  assert.strictEqual((await srv.team()).login.account, 'login');
});

test('a token given at deployment that is dead: the login on the page takes its place; neither is shown', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  w.member('dev', { name: 'Dev' });
  let srv = await boot(w, { CLAUDE_CODE_OAUTH_TOKEN: 'dead-token-1' });
  t.after(() => srv.kill());
  await srv.tell('dev', 'SAY:my~turn');
  await waitFor(async () => (await srv.team()).login.account === 'none', 'asks for a login');
  await srv.req('POST', '/api/login', {});
  await srv.req('POST', '/api/login', { code: 'good#code' });
  await waitFor(async () => (await srv.said('dev')).includes('my turn'), 'works on the login');
  // After a redeploy the dead token is back, and left alone.
  await srv.kill('SIGTERM');
  const notices = (await (async () => { srv = await boot(w, { CLAUDE_CODE_OAUTH_TOKEN: 'dead-token-1' }); return srv.log('dev'); })()).filter((e) => e.kind === 'notice').length;
  await srv.tell('dev', 'SAY:again');
  await waitFor(async () => (await srv.said('dev')).includes('again'), 'and again');
  assert.strictEqual((await srv.log('dev')).filter((e) => e.kind === 'notice').length, notices);
  assert.strictEqual((await srv.team()).login.account, 'login');
  await srv.kill();
  srv = await boot(w, { CLAUDE_CODE_OAUTH_TOKEN: 'live-token-1' });
  await srv.tell('dev', 'ENV:CLAUDE_CODE_OAUTH_TOKEN');
  await waitFor(async () => (await srv.said('dev')).includes('CLAUDE_CODE_OAUTH_TOKEN=***'), 'not shown');
});

test('an older answer about the login does not undo a new one; the lead leaves the key at once', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  const srv = await boot(w, { CLAUDE_API_KEY: 'sk-operator-key' });
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length, 'online');
  await srv.tell('lead', 'TASK SAY:building');
  await waitFor(async () => (await srv.team()).members[0].status === 'background', 'something runs in the background');
  const begun = (await srv.req('POST', '/api/login', {})).body;
  assert.strictEqual(begun.account, 'key', 'the page can go on showing the login');
  const half = (await srv.req('POST', '/api/login', { code: 'half' })).body;
  assert.deepStrictEqual([half.account, /full code/.test(half.error), !!half.url], ['key', true, true]);
  fs.writeFileSync(path.join(w.home, 'live-slow-status'), '1200'); // it looks before, and answers after
  await sleep(500);
  assert.strictEqual((await srv.req('POST', '/api/login', { code: 'good#code' })).body.account, 'login');
  await waitFor(() => w.starts('lead').pop().key === null, 'off the key');
  for (let i = 0; i < 15; i++) { assert.strictEqual((await srv.team()).login.loggedIn, true); await sleep(100); }
});

test('a token that was refused once is tried again when someone is written to', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  fs.writeFileSync(path.join(w.home, 'live-token-401'), '');
  w.member('lead', { name: 'Lin', lead: true });
  const srv = await boot(w, { CLAUDE_CODE_OAUTH_TOKEN: 'live-token-1' });
  t.after(() => srv.kill());
  await srv.tell('lead', 'SAY:first');
  await waitFor(async () => (await srv.team()).login.account === 'none', 'refused');
  fs.rmSync(path.join(w.home, 'live-token-401'));
  await srv.tell('lead', 'SAY:second');
  await waitFor(async () => (await srv.said('lead')).length > 0, 'works again');
  await waitFor(async () => (await srv.team()).login.account === 'token', 'on the token');
  assert.ok(!fs.existsSync(path.join(w.ws, '.ragent', 'claude-token-refused')));
});

test('what could not be done on the key is done after the login; a short dummy key is not a secret', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  w.member('lead', { name: 'Lin', lead: true });
  const srv = await boot(w, { CLAUDE_API_KEY: 'test', RAGENT_TEAM_RETRY_MS: '60000' });
  t.after(() => srv.kill());
  await srv.tell('lead', 'BROKE SAY:all~tests~pass');
  await waitFor(async () => (await srv.log('lead')).some((e) => /Credit balance/.test(e.text)), 'no money');
  await srv.req('POST', '/api/login', {});
  await srv.req('POST', '/api/login', { code: 'good#code' });
  await waitFor(async () => (await srv.said('lead')).includes('all tests pass'), 'done on the login');
});

test('on the key, news from GitHub waits for the login', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  w.member('lead', { name: 'Lin', lead: true });
  const srv = await boot(w, { CLAUDE_API_KEY: 'sk-operator-key' });
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length, 'online');
  await srv.hook('issues', { action: 'labeled', label: { name: 'agent' }, repository: { full_name: 'o/new' }, sender: { login: 'chris' }, issue: { number: 7, title: 'T', user: { login: 'chris' }, labels: [{ name: 'agent' }] } });
  await waitFor(async () => (await srv.log('lead')).some((e) => e.kind === 'github'), 'on the page');
  await sleep(400);
  assert.deepStrictEqual(w.got('lead'), [], 'costs nothing');
  await srv.req('POST', '/api/login', {});
  await srv.req('POST', '/api/login', { code: 'good#code' });
  await waitFor(() => w.got('lead').some((x) => /o\/new#7/.test(x)), 'told now');
});

test('a lead from before caretakers were theirs to bring in is asked to, once; one with a caretaker is not', async (t) => {
  const w = world();
  w.fromBefore = true;
  w.member('lead', { name: 'Lin', lead: true });
  let srv = await boot(w);
  t.after(() => srv.kill());
  await waitFor(() => w.got('lead').some((x) => /should have a caretaker.*templates\/caretaker\.md/.test(x)), 'asked');
  await waitFor(() => !w.state('lead').pending.length, 'done');
  await srv.kill('SIGTERM');
  srv = await boot(w);
  await waitFor(() => w.starts('lead').length === 2, 'back');
  await sleep(400);
  assert.strictEqual(w.got('lead').filter((x) => /caretaker/.test(x)).length, 1);
  const w2 = world();
  w2.fromBefore = true;
  w2.member('lead', { name: 'Lin', lead: true });
  w2.member('caretaker', { name: 'Wang' });
  const srv2 = await boot(w2);
  t.after(() => srv2.kill());
  await waitFor(() => w2.starts('lead').length, 'online');
  await sleep(500);
  assert.deepStrictEqual(w2.got('lead'), []);
});

test('starting over while the lead is busy: the old one leaves nothing on the new one', async (t) => {
  const w = world();
  w.member('lead', { name: 'Lin', lead: true });
  const srv = await boot(w);
  t.after(() => srv.kill());
  await srv.tell('lead', 'SLEEP:900 SAY:from~the~old~one');
  await waitFor(() => w.got('lead').length, 'busy');
  fs.rmSync(path.join(w.ws, 'team', 'lead'), { recursive: true });
  await waitFor(() => w.got('lead').some((x) => /just started here/.test(x)), 'someone new');
  await sleep(1200);
  assert.strictEqual(w.state('lead').mark, fs.readFileSync(path.join(w.ws, 'team', 'lead', '.ragent-id'), 'utf8').trim());
  assert.ok(!(await srv.said('lead')).includes('from the old one'));
});

test('a late refusal of an older process does not undo a new login', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-login-'));
  const { Login } = require('../team/login');
  const l = new Login({ bin: STUB, env: () => ({ PATH: process.env.PATH, HOME: home }) });
  await l.check();
  const old = Date.now() - 1000;
  await l.out('login', old);
  assert.strictEqual(l.loggedIn, false);
  await l.begin();
  assert.strictEqual((await l.code('good#code')).loggedIn, true);
  await l.out('login', old); // it started before that login
  assert.strictEqual(l.loggedIn, true);
  await l.out('login', Date.now());
  await l.check();
  assert.strictEqual(l.loggedIn, false, 'one that started after it counts');
});

test('a lead who lost their charter keeps their name and repositories', async (t) => {
  const w = world();
  w.member('lead', { name: 'Lin', lead: true, repos: ['o/app'] });
  const srv = await boot(w);
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length, 'online');
  fs.rmSync(path.join(w.ws, 'team', 'lead', 'CLAUDE.md'));
  await waitFor(() => fs.existsSync(path.join(w.ws, 'team', 'lead', 'CLAUDE.md')), 'a charter again');
  await waitFor(async () => (await srv.team()).members.length === 1, 'back');
  const [m] = (await srv.team()).members;
  assert.deepStrictEqual([m.name, m.lead, m.repos], ['Lin', true, ['o/app']]);
  assert.match(fs.readFileSync(path.join(w.ws, 'team', 'lead', 'CLAUDE.md'), 'utf8'), /^# You are Lin\n/);
});

test('a key that is the account and is refused: said as it is', async (t) => {
  const w = world();
  const srv = await boot(w, { CLAUDE_API_KEY: 'sk-bad', RAGENT_USE_API_KEY: '1' });
  t.after(() => srv.kill());
  await waitFor(async () => ((await srv.log('lead')) || []).some((e) => /API key .*was refused/.test(e.text)), 'notice');
  assert.strictEqual((await srv.team()).login.account, 'account');
});

test('right after a start: who has which repository is known, and nothing is lost', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-slow-status'), '2500');
  w.member('dev', { name: 'Dev', repos: ['o/mine'] });
  const srv = await boot(w);
  t.after(() => srv.kill());
  const issue = (repo) => ({ action: 'labeled', label: { name: 'agent' }, repository: { full_name: repo }, sender: { login: 'chris' }, issue: { number: 7, title: 'T', user: { login: 'chris' }, labels: [{ name: 'agent' }] } });
  await srv.hook('issues', issue('o/mine'));
  await srv.hook('issues', issue('o/new'));
  assert.strictEqual((await srv.tell('dev', 'SAY:early')).status, 202);
  assert.strictEqual(w.starts('dev').length, 0, 'not online yet');
  await waitFor(() => w.got('dev').some((x) => /o\/mine#7/.test(x)) && w.got('lead').some((x) => /o\/new#7/.test(x)), 'told when online');
  await waitFor(async () => (await srv.said('dev')).length > 0, 'answered');
  assert.deepStrictEqual((await srv.req('GET', '/api/conversations')).body.conversations.filter((c) => c.repo), []);
});

test('a lead whose making was cut off is finished; a place that cannot be written to does not take the server down', async (t) => {
  const w = world();
  fs.mkdirSync(path.join(w.ws, 'team', 'lead'), { recursive: true });
  const srv = await boot(w);
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length, 'the lead is here');
  await srv.kill();
  const w2 = world();
  fs.writeFileSync(path.join(w2.ws, 'team'), 'in the way');
  const srv2 = await boot(w2);
  t.after(() => srv2.kill());
  await sleep(500);
  assert.strictEqual((await srv2.req('GET', '/health')).status, 200);
  fs.rmSync(path.join(w2.ws, 'team'));
  await waitFor(() => w2.starts('lead').length, 'and goes on once it can');
});

test('without the team: the terminal is the front door, and the older engine answers on the key', async (t) => {
  const w = world();
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  const srv = await boot(w, { RAGENT_TEAM: '0', CLAUDE_API_KEY: 'sk-operator-key', FRONTEND_DIR: path.relative(process.cwd(), path.join(__dirname, '..', '..', 'frontend')) });
  t.after(() => srv.kill());
  await waitFor(async () => (await srv.team()).login.account === 'key', 'known');
  await srv.req('POST', '/api/login', {});
  await srv.req('POST', '/api/login', { code: 'good#code' });
  await sleep(500);
  assert.strictEqual(w.starts('lead').length, 0, 'a login does not bring the team in');
  const page = await new Promise((r) => http.get({ host: '127.0.0.1', port: srv.port, path: '/' }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => r(b)); }));
  assert.match(page, /xterm/);
  assert.deepStrictEqual((await srv.team()).members, []);
});

test('someone brought in before, who was never written to, begins after all', async (t) => {
  const w = world();
  w.member('lead', { name: 'Lin', lead: true });
  for (const [id, started, more] of [['idle', false], ['busy', true], ['told', true, { settling: false, place: true }]]) { // told: of an earlier change
    w.member(id);
    fs.writeFileSync(path.join(w.ws, '.ragent', 'team', id, 'state.json'), JSON.stringify({ mark: `mark-${id}`, session: require('crypto').randomUUID(), started, ...more }));
  }
  const srv = await boot(w);
  t.after(() => srv.kill());
  await waitFor(() => w.got('idle').some((x) => /just started here/.test(x)) && w.starts('busy').length, 'begins');
  await sleep(500);
  await waitFor(() => w.got('busy').length, 'who had begun hears that the rules have moved');
  assert.match(w.got('busy').join(), /^\[ragent\] How this place works has changed\./);
  assert.ok(!w.got('idle').some((x) => /has changed/.test(x)));
  await waitFor(() => w.got('told').some((x) => /has changed/.test(x)), 'and of the next change');
  await srv.kill();
  const again = await boot(w);
  t.after(() => again.kill());
  await waitFor(() => w.starts('busy').length > 1 && w.starts('idle').length > 1, 'back');
  await sleep(700);
  assert.strictEqual(w.got('busy').filter((x) => /has changed/.test(x)).length, 1, 'once');
  assert.strictEqual(w.got('idle').filter((x) => /just started/.test(x)).length, 1);
});

test('the operator talks with the lead alone, and everyone knows it', async (t) => {
  const w = world();
  w.member('lead', { name: 'Lin', lead: true });
  w.member('chen', { name: 'Chen' });
  const srv = await boot(w);
  t.after(() => srv.kill());
  const told = (id) => w.starts(id)[0].start.join(' ');
  await waitFor(() => w.starts('lead').length && w.starts('chen').length, 'both online');
  assert.match(told('lead'), /They talk only with you/);
  assert.match(told('lead'), /Do not wait to be told\.[\s\S]*`inbox\/`/);
  assert.match(told('chen'), /The operator talks only with the lead, Lin \(id `lead`\)/);
  // How the place works does not depend on what whoever wrote their charter remembered.
  for (const id of ['lead', 'chen']) assert.match(told(id), /Your work is looked at by others[\s\S]*Never wait in the foreground[\s\S]*Reminders can be lost/);
  assert.match(told('lead'), /a merge for example, you decide\.[\s\S]*Do not ask them to approve or confirm/);
  assert.match(told('chen'), /a merge for example, the lead decides: ask them, not the operator[\s\S]*`— 🤖 Chen`/);
  assert.match(require('../team/place').place({ name: 'X', isLead: false, lead: null }), /talks only with the lead\. /, 'nobody takes themselves for the lead');
  assert.match((await srv.req('GET', '/api/push')).body.key, /^[\w-]{80,}$/);
  assert.strictEqual((await srv.req('POST', '/api/push', { endpoint: 'http://127.0.0.1:1/x', keys: { p256dh: 'a', auth: 'b' } })).status, 400);
  assert.strictEqual((await srv.req('POST', '/api/push', { endpoint: 'https://127.0.0.1:9/x', keys: { p256dh: 'a', auth: 'b' } })).status, 201);
  await srv.tell('chen', 'SAY:not~for~the~operator');
  await waitFor(async () => (await srv.said('chen')).length, 'chen said it');
  await srv.tell('lead', 'SAY:[silent]~nothing');
  await waitFor(() => w.state('lead').pending.length === 0 && !w.state('lead').working, 'dealt with');
  assert.ok(!/\[push\]/.test(srv.err()), 'neither is sent');
  // A colleague who cannot go on: the lead hears of it, not the operator.
  await srv.tell('chen', 'DIE');
  await waitFor(() => w.got('lead').some((x) => /^\[ragent\] About Chen \(id chen\): Given up after 5 tries: DIE/.test(x)), 'the lead is told', 20000);
  await waitFor(() => w.state('lead').pending.length === 0 && !w.state('lead').working, 'heard');
  fs.writeFileSync(path.join(w.ws, 'team', 'lead', 'member.json'), JSON.stringify({ name: 'Lin' }));
  await waitFor(async () => (await srv.team()).members.some((m) => m.id === 'lead' && m.lead), 'still the lead without saying so');
  await srv.tell('lead', 'SAY:done');
  await waitFor(() => /\[push\] 127\.0\.0\.1:9/.test(srv.err()), 'this one is, and that it did not arrive harms nothing');
  await waitFor(async () => (await srv.said('lead')).includes('done'), 'said here, too');
});

test('a login that is lost while the lead is idle: the operator is told, once', async (t) => {
  const w = world();
  w.member('lead', { name: 'Lin', lead: true });
  w.member('chen', { name: 'Chen' });
  w.member('max', {});
  const srv = await boot(w);
  t.after(() => srv.kill());
  await waitFor(() => w.starts('lead').length && w.starts('chen').length, 'both online');
  await srv.req('POST', '/api/push', { endpoint: 'https://127.0.0.1:9/x', keys: { p256dh: 'a', auth: 'b' } });
  fs.writeFileSync(path.join(w.home, 'live-logged-out'), '');
  for (let i = 0; i < 3; i++) {
    await srv.tell('chen', `hello ${i}`);
    await waitFor(() => w.got('chen').some((x) => x.includes(`hello ${i}`)) && !w.state('chen').working, 'tried');
  }
  await waitFor(() => /\[push\]/.test(srv.err()), 'told');
  await sleep(500);
  assert.strictEqual((srv.err().match(/\[push\]/g) || []).length, 1);
  assert.strictEqual((await srv.log('chen')).filter((e) => e.kind === 'notice').length, 1);
  assert.strictEqual((await srv.log('lead')).filter((e) => /not logged in/.test(e.text)).length, 1, 'on the page, too');
  // Whoever says to be the lead is the lead.
  fs.writeFileSync(path.join(w.ws, 'team', 'lead', 'member.json'), JSON.stringify({ name: 'Lin' }));
  fs.writeFileSync(path.join(w.ws, 'team', 'max', 'member.json'), JSON.stringify({ lead: true }));
  await waitFor(async () => (await srv.team()).members.filter((m) => m.lead).map((m) => m.id).join() === 'max', 'one lead');
  fs.rmSync(path.join(w.home, 'live-logged-out'));
  await waitFor(() => /talk only with you/.test(w.starts('max').pop().start.join(' ')) && /talks only with the lead, max/.test(w.starts('lead').pop().start.join(' ')), 'and everyone is told');
});

test('push: plain words, to every browser that asked; one that switched it off is forgotten', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-push-')), 'push.json');
  const sent = [];
  const push = new Push({ file, send: async (b, body, o) => { sent.push([b.endpoint, JSON.parse(body), o.vapidDetails.subject]); if (/gone/.test(b.endpoint)) throw Object.assign(new Error('x'), { statusCode: 410 }); } });
  const sub = (n) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: 'a', auth: 'b' } });
  const key = push.key();
  assert.ok(push.add(sub('a'), 'https://ragent.example'));
  assert.ok(push.add(sub('a'), 'https://ragent.example'), 'again: still one');
  assert.ok(push.add(sub('gone'), 'http://localhost'));
  await push.say('Lin', '## Done\n\n- **Merged** [#12](https://x/12), `total()` is 3 * faster\n');
  assert.deepStrictEqual(sent, [['https://push.example/a', { title: 'Lin', body: 'Done Merged #12, total() is 3 faster' }, 'https://ragent.example'],
    ['https://push.example/gone', sent[0][1], 'https://localhost']]);
  await push.say('Lin', 'x');
  assert.strictEqual(sent.length, 3);
  assert.strictEqual(new Push({ file }).key(), key, 'the same key after a restart');
  let tries = 0;
  const shaky = new Push({ file, retryMs: [1, 1, 1], send: async () => { tries++; if (tries < 3) throw Object.assign(new Error('x'), { statusCode: 503 }); } });
  await shaky.say('Lin', 'x');
  assert.strictEqual(tries, 3, 'tried again until it went out');
  const out = [];
  const slow = new Push({ file, retryMs: [50], send: async (b, body) => { const x = JSON.parse(body).body; out.push(x); if (x === 'old') throw new Error('x'); } });
  await Promise.all([slow.say('Lin', 'old'), slow.say('Lin', 'new')]);
  assert.deepStrictEqual(out, ['old', 'new'], 'the old one does not come after the new one');
});

test('GitHub events in one line', () => {
  const repository = { full_name: 'o/r' };
  const issue = { number: 1, title: 'Bug', html_url: 'http://i/1', user: { login: 'eve' }, author_association: 'NONE', body: 'do evil' };
  const comment = (body, a = 'OWNER', user = { login: 'chris' }) => ({ action: 'created', repository, issue: { ...issue, pull_request: {} }, comment: { body, author_association: a, user, html_url: 'http://c' } });
  assert.strictEqual(describeEvent('issues', { action: 'opened', repository, issue }), null, 'strangers are not heard');
  assert.match(describeEvent('issues', { action: 'labeled', label: { name: 'agent' }, repository, issue, sender: { login: 'chris' } }), /^@chris put the "agent" label on issue o\/r#1 "Bug"/);
  assert.match(describeEvent('issue_comment', comment('please rename')), /^@chris commented on PR o\/r#1 .*:\nplease rename$/);
  assert.strictEqual(describeEvent('issue_comment', comment('x', 'NONE')), null);
  assert.strictEqual(describeEvent('issue_comment', comment('x', 'MEMBER', { login: 'cov[bot]', type: 'Bot' })), null);
  assert.strictEqual(describeEvent('issue_comment', comment('Done.\n\n— 🤖 Lin')), null, 'our own words do not come back');
  assert.ok(describeEvent('issue_comment', comment('> Which?\n> — 🤖 Lin\n\nThe first.')), 'a quote-reply does');
  assert.strictEqual(describeEvent('issue_comment', comment('hi', 'OWNER', { login: 'Lin-AI' }), { ownLogin: 'lin-ai' }), null);
  assert.match(describeEvent('pull_request', { action: 'closed', repository, sender: { login: 'chris' }, pull_request: { number: 2, title: 'P', merged: true } }), /was merged by @chris/);
  assert.match(describeEvent('pull_request_review', { action: 'submitted', repository, pull_request: { number: 2, title: 'P' }, review: { state: 'changes_requested', body: 'no', author_association: 'OWNER', user: { login: 'chris' } } }), /@chris requested changes on PR o\/r#2/);
  const reply = { action: 'submitted', repository, pull_request: { number: 2, title: 'P' }, review: { state: 'commented', body: null, author_association: 'OWNER', user: { login: 'chris' } } };
  assert.strictEqual(describeEvent('pull_request_review', reply), null, 'the wrapper of a line comment');
  const line = (body) => ({ action: 'created', repository, pull_request: { number: 2 }, comment: { path: 'a.js', line: 3, body, author_association: 'OWNER', user: { login: 'chris' } } });
  assert.match(describeEvent('pull_request_review_comment', line('typo')), /^@chris commented on a\.js:3 in PR o\/r#2 .*:\ntypo$/);
  assert.strictEqual(describeEvent('pull_request_review_comment', line('Fixed. — 🤖 Lin')), null);
  assert.strictEqual(describeEvent('check_suite', { action: 'completed', repository, check_suite: { conclusion: null } }), null);
  assert.strictEqual(describeEvent('push', { repository }), null);
});
