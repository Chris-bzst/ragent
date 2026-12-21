// End-to-end: the real server, a mock GitHub API, a local bare repo as the
// remote, and a stub `claude` (test/fixtures/claude-stub.js). Walks one
// conversation through issue → PR → follow-ups, plus restart and recovery.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');

const REPO = 'o/r';
const SECRET = 'whsec';
const PROBE_SECRET = 'probesec';
const STUB = path.join(__dirname, 'fixtures', 'claude-stub.js');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, timeout = 15000) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch (_) { v = false; } // not there yet (e.g. the webhook is still being handled)
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

// ── mock GitHub ─────────────────────────────────────────────────────────
function mockGithub() {
  const state = { comments: {}, reactions: [], pulls: {}, nextPr: 100, nextComment: 1, issues: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;
      const j = body ? JSON.parse(body) : {};
      let m;
      if (p === '/repos/o/gone') return send(404, { message: 'Not Found' });
      if (req.method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(p)) return send(200, { default_branch: 'main' });
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/))) {
        const n = Number(m[1]);
        if (req.method === 'GET') return send(200, state.comments[n] || []);
        const c = { id: state.nextComment++, user: { login: 'ragent-bot' }, body: j.body, created_at: new Date().toISOString() };
        (state.comments[n] = state.comments[n] || []).push(c);
        return send(201, c);
      }
      if (req.method === 'POST' && /\/reactions$/.test(p)) { state.reactions.push(p); return send(201, {}); }
      if (p === `/repos/${REPO}/pulls` && req.method === 'POST') {
        if (Object.values(state.pulls).some((x) => x.head.ref === j.head && x.state === 'open')) return send(422, { message: 'exists' });
        const n = state.nextPr++;
        state.pulls[n] = { number: n, title: j.title, body: j.body, state: 'open', head: { ref: j.head, repo: { full_name: REPO } }, base: { ref: j.base } };
        return send(201, state.pulls[n]);
      }
      if (p === `/repos/${REPO}/pulls` && req.method === 'GET') {
        const head = (u.searchParams.get('head') || '').split(':')[1];
        return send(200, Object.values(state.pulls).filter((x) => x.head.ref === head && x.state === 'open'));
      }
      if ((m = p.match(/^\/repos\/o\/r\/pulls\/(\d+)$/))) {
        const pr = state.pulls[Number(m[1])];
        if (!pr) return send(404, {});
        // What the PR watcher reads: the head commit, the base, mergeability.
        const sha = state.shaOf ? state.shaOf(pr.head.ref) : undefined;
        return send(200, { ...pr, head: { ...pr.head, sha }, base: { ...pr.base, sha: pr.baseSha || 'base0' },
          mergeable: pr.mergeable === undefined ? true : pr.mergeable, merged: !!pr.merged, created_at: pr.created_at || new Date().toISOString(),
          updated_at: `${pr.updated_at || 't0'}+${((state.reviews || {})[m[1]] || []).length}` }); // a review changes the PR
      }
      if ((m = p.match(/^\/repos\/o\/r\/pulls\/(\d+)\/merge$/)) && req.method === 'PUT') {
        const pr = state.pulls[Number(m[1])];
        const sha = state.shaOf ? state.shaOf(pr.head.ref) : undefined;
        if (j.sha !== sha) return send(409, { message: 'Head branch was modified' });
        if (pr.merged) return send(405, { message: 'Pull Request is not mergeable' });
        Object.assign(pr, { state: 'closed', merged: true, mergeMethod: j.merge_method });
        if (state.dropMergeResponse) { state.dropMergeResponse = false; return req.socket.destroy(); } // merged, but the answer is lost
        return send(200, { merged: true, sha: 'merged0' });
      }
      if (p === '/user') return send(200, { login: 'ragent-bot' });
      if ((m = p.match(/^\/repos\/o\/r\/commits\/([0-9a-f]{40})$/))) return send(200, { sha: m[1], commit: { committer: { date: new Date().toISOString() } } });
      if ((m = p.match(/^\/repos\/o\/r\/commits\/([^/]+)\/check-runs$/))) {
        const runs = state.checksFor ? state.checksFor(m[1]) : [];
        return runs ? send(200, { check_runs: runs }) : send(403, { message: 'Resource not accessible by integration' });
      }
      if ((m = p.match(/^\/repos\/o\/r\/commits\/([^/]+)\/status$/))) return send(200, { state: 'pending', statuses: [] });
      if ((m = p.match(/^\/repos\/o\/r\/actions\/jobs\/(\d+)\/logs$/))) {
        res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/blob/job-${m[1]}` }); return res.end();
      }
      if ((m = p.match(/^\/blob\/job-(\d+)$/))) { res.writeHead(200); return res.end(state.logs && state.logs[m[1]] || ''); }
      if ((m = p.match(/^\/repos\/o\/r\/pulls\/(\d+)\/reviews$/))) return send(200, (state.reviews || {})[m[1]] || []);
      if ((m = p.match(/^\/repos\/o\/r\/pulls\/(\d+)\/reviews\/(\d+)\/comments$/))) return send(200, (state.reviewComments || {})[m[2]] || []);
      if ((m = p.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/)) && req.method === 'GET') {
        return send(200, { number: Number(m[1]), title: `Issue ${m[1]}`, body: `body of issue ${m[1]}`, user: { login: 'chris' } });
      }
      if (/^\/repos\/[^/]+\/[^/]+\/issues$/.test(p) && req.method === 'POST') { state.issues.push({ ...j, repo: p.split('/').slice(2, 4).join('/') }); return send(201, { number: 500 + state.issues.length }); }
      return send(404, { message: 'not mocked' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

// ── world: remote repo + workspace + server ─────────────────────────────
function makeWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-e2e-'));
  const remotes = path.join(root, 'remotes');
  const bare = path.join(remotes, 'o', 'r.git');
  fs.mkdirSync(bare, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  const seed = path.join(root, 'seed');
  execFileSync('git', ['init', '-q', '-b', 'main', seed], { stdio: 'ignore' });
  fs.writeFileSync(path.join(seed, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  const g = (...a) => execFileSync('git', ['-C', seed, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
  g('add', '.'); g('commit', '-q', '-m', 'init'); g('push', '-q', bare, 'main');
  g('checkout', '-q', '-b', 'feature-x'); fs.writeFileSync(path.join(seed, 'f.txt'), 'f\n'); g('add', '.'); g('commit', '-q', '-m', 'f'); g('push', '-q', bare, 'feature-x');
  // Pushes are rejected while <bare>/reject exists (to simulate a failed push).
  fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\n[ -f "$GIT_DIR/reject" ] && { echo "rejected by test hook" >&2; exit 1; }\nexit 0\n', { mode: 0o755 });
  const ws = path.join(root, 'ws');
  const home = path.join(root, 'home');
  fs.mkdirSync(ws); fs.mkdirSync(home);
  return { root, bare, ws, home };
}

function remoteFile(world, branch, file) {
  try { return execFileSync('git', ['-C', world.bare, 'show', `${branch}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (_) { return null; }
}

async function bootServer(world, gh, extraEnv = {}, { legacyNames = false } = {}) {
  const port = await freePort();
  fs.writeFileSync(path.join(world.home, 'server-port'), String(port));
  const env = {
    PATH: process.env.PATH, PORT: String(port), HOME: world.home, WORKSPACE_DIR: world.ws,
    SESSION_STORE_PATH: path.join(world.ws, 'sessions'), RAGENT_RECONCILE: '0',
    GITHUB_WEBHOOK_SECRET: SECRET,
    ...(legacyNames
      ? { PROBE_DISPATCH_SECRET: PROBE_SECRET, DISPATCH_GITHUB_TOKEN: 'tok' }
      : { RAGENT_PROBE_SECRET: PROBE_SECRET, RAGENT_GITHUB_TOKEN: 'tok' }),
    GITHUB_API_URL: `http://127.0.0.1:${gh.port}`,
    RAGENT_GIT_BASE_URL: `file://${path.join(world.root, 'remotes')}/`,
    RAGENT_CLAUDE_BIN: STUB,
    RAGENT_PR_POLL_SEC: '0', // the PR watcher has its own tests
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  proc.stderr.on('data', (d) => { log += d; });
  await waitFor(() => new Promise((r) => http.get(`http://127.0.0.1:${port}/health`, (res) => { res.resume(); r(res.statusCode === 200); }).on('error', () => r(false))), 'server up');
  const kill = () => new Promise((r) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return r();
    proc.once('exit', r); proc.kill('SIGKILL');
  });
  return { port, proc, log: () => log, kill };
}

function post(port, urlPath, headers, payload) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject); req.end(data);
  });
}
const sign = (secret, payload) => 'sha256=' + crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
function webhook(port, event, payload) {
  return post(port, '/webhooks/github', { 'x-github-event': event, 'x-hub-signature-256': sign(SECRET, payload) }, payload);
}
const repository = { full_name: REPO, default_branch: 'main' };
const labeled = (n, body) => ({ action: 'labeled', label: { name: 'agent' }, repository, issue: { number: n, title: `Issue ${n}`, body, user: { login: 'chris' }, labels: [{ name: 'agent' }] } });
let commentSeq = 9000;
const ragentComment = (n, text, { pr = false, assoc = 'OWNER' } = {}) => ({
  action: 'created', repository,
  issue: { number: n, title: `Thing ${n}`, body: '', user: { login: 'chris' }, ...(pr ? { pull_request: {} } : {}) },
  comment: { id: commentSeq++, body: `/ragent ${text}`, author_association: assoc, user: { login: 'chris' } },
});

// The workers' calls; the orchestrator's (each worker result reaches it) with { orchestrator: true }.
function stubCalls(world, { orchestrator = false } = {}) {
  let all = [];
  try { all = fs.readFileSync(path.join(world.home, 'stub-calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch (_) { return []; }
  const orchDir = path.join(world.ws, '.ragent', 'orchestrator');
  return all.filter((c) => (c.cwd === orchDir) === orchestrator);
}
const repliesOn = (gh, n) => (gh.state.comments[n] || []).filter((c) => /🤖 Ragent/.test(c.body));
const index = (world) => JSON.parse(fs.readFileSync(path.join(world.ws, '.ragent', 'conversations', 'index.json'), 'utf8'));
const meta = (world, id) => JSON.parse(fs.readFileSync(path.join(world.ws, '.ragent', 'conversations', id, 'meta.json'), 'utf8'));

test('a conversation from issue to PR and beyond', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  let srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });

  let convId;
  await t.test('labeled issue → 👀, new session, commit pushed, PR opened, reply posted', async () => {
    await webhook(srv.port, 'issues', labeled(1, 'Please add it. MAKE_COMMIT:hello.txt'));
    await waitFor(() => repliesOn(gh, 1).length === 1, 'reply on #1');
    assert.ok(gh.state.reactions.includes(`/repos/${REPO}/issues/1/reactions`), '👀 on the issue');
    const calls = stubCalls(world);
    assert.strictEqual(calls.length, 1);
    convId = index(world)[`issue:${REPO}#1`];
    assert.deepStrictEqual(calls[0].args.slice(-2), ['--session-id', convId]);
    assert.match(calls[0].cwd, /desks\/o-r\/desk-1$/, 'works on a desk of the repo');
    assert.match(calls[0].prompt, /Please add it/);
    assert.strictEqual(remoteFile(world, 'ragent/issue-1', 'hello.txt'), 'content of hello.txt\n');
    assert.strictEqual(gh.state.pulls[100].head.ref, 'ragent/issue-1');
    assert.match(repliesOn(gh, 1)[0].body, /committed hello\.txt[\s\S]*Opened PR #100/);
    assert.strictEqual(index(world)[`pr:${REPO}#100`], convId, 'the PR is linked to the conversation');
  });

  await t.test('duplicate labeled event does not start a second conversation', async () => {
    await webhook(srv.port, 'issues', labeled(1, 'again'));
    await sleep(800);
    assert.strictEqual(stubCalls(world).length, 1);
  });

  await t.test('/ragent on the issue resumes the same session with only the new message', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(1, 'how does it work?'));
    await waitFor(() => repliesOn(gh, 1).length === 2, 'second reply on #1');
    const call = stubCalls(world)[1];
    assert.deepStrictEqual(call.args.slice(-2), ['--resume', convId]);
    assert.match(call.prompt, /how does it work\?/);
    assert.doesNotMatch(call.prompt, /CONVERSATION SO FAR/, 'a resumed session is not re-fed the history');
    assert.strictEqual(Object.keys(gh.state.pulls).length, 1, 'no new PR for a question');
  });

  await t.test('/ragent on the PR lands in the same conversation; reply goes to the PR', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(100, 'also MAKE_COMMIT:second.txt', { pr: true }));
    await waitFor(() => repliesOn(gh, 100).length === 1, 'reply on PR #100');
    const call = stubCalls(world)[2];
    assert.deepStrictEqual(call.args.slice(-2), ['--resume', convId]);
    assert.strictEqual(remoteFile(world, 'ragent/issue-1', 'second.txt'), 'content of second.txt\n');
    assert.strictEqual(remoteFile(world, 'ragent/issue-1', 'hello.txt'), 'content of hello.txt\n', 'builds on the earlier commit');
    assert.strictEqual(Object.keys(gh.state.pulls).length, 1, 'still one PR');
  });

  await t.test('/ragent from a non-collaborator is ignored', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(1, 'do evil', { assoc: 'NONE' }));
    await sleep(800);
    assert.strictEqual(stubCalls(world).length, 3);
  });

  await t.test('Probe findings on the PR reach the same conversation', async () => {
    const payload = { kind: 'fix', repo: REPO, pr_number: 100, branch: 'ragent/issue-1', summary: 'broken', findings: [{ severity: 'high', title: 'Button hidden' }] };
    const r = await post(srv.port, '/api/dispatch', { 'x-probe-signature-256': sign(PROBE_SECRET, payload) }, payload);
    assert.strictEqual(r.status, 202);
    assert.strictEqual(JSON.parse(r.body).conversation, convId);
    await waitFor(() => repliesOn(gh, 100).length === 2, 'second reply on PR #100');
    assert.match(stubCalls(world)[3].prompt, /Button hidden/);
  });

  await t.test('uncommitted work survives to the next turn', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(1, 'LEAVE_DIRTY:wip.txt'));
    await waitFor(() => repliesOn(gh, 1).length === 3, 'third reply on #1');
    await webhook(srv.port, 'issue_comment', ragentComment(1, 'CHECK_WIP:wip.txt'));
    await waitFor(() => repliesOn(gh, 1).length === 4, 'fourth reply on #1');
    assert.match(repliesOn(gh, 1)[3].body, /wip wip\.txt present/);
    assert.strictEqual(remoteFile(world, 'ragent/issue-1', 'wip.txt'), null, 'WIP is never pushed');
  });

  await t.test('a lost Claude session falls back to a new one fed the whole history', async () => {
    fs.rmSync(path.join(world.home, 'stub-sessions', meta(world, convId).sessionId));
    const before = stubCalls(world).length;
    await webhook(srv.port, 'issue_comment', ragentComment(1, 'still there?'));
    await waitFor(() => repliesOn(gh, 1).length === 5, 'fifth reply on #1');
    const calls = stubCalls(world).slice(before);
    assert.strictEqual(calls.length, 2, 'failed resume, then a fresh session');
    assert.strictEqual(calls[1].args[calls[1].args.length - 2], '--session-id');
    assert.notStrictEqual(calls[1].args[calls[1].args.length - 1], convId);
    assert.match(calls[1].prompt, /CONVERSATION SO FAR[\s\S]*Please add it[\s\S]*how does it work/);
    assert.match(calls[1].prompt, /still there\?/);
  });

  await t.test('a turn cut off by a restart runs again after boot', async () => {
    await webhook(srv.port, 'issues', labeled(2, 'SLOW job'));
    await waitFor(() => stubCalls(world).some((c) => /SLOW job/.test(c.prompt)), 'slow turn started');
    await srv.kill();
    assert.strictEqual(repliesOn(gh, 2).length, 0);
    srv = await bootServer(world, gh);
    await waitFor(() => repliesOn(gh, 2).length === 1, 'reply on #2 after restart', 20000);
    const calls = stubCalls(world).filter((c) => /SLOW job/.test(c.prompt));
    assert.strictEqual(calls.length, 2);
    assert.match(calls[1].prompt, /cut off \(server restart\)/);
  });

  await t.test('Probe findings on a PR nobody opened here work on that PR\'s branch, no new PR', async () => {
    gh.state.pulls[200] = { number: 200, title: 'Feature X', state: 'open', head: { ref: 'feature-x', repo: { full_name: REPO } }, base: { ref: 'main' } };
    const payload = { kind: 'fix', repo: REPO, pr_number: 200, branch: 'feature-x', summary: 's', findings: [{ severity: 'high', title: 'MAKE_COMMIT:fix.txt' }] };
    const r = await post(srv.port, '/api/dispatch', { 'x-probe-signature-256': sign(PROBE_SECRET, payload) }, payload);
    assert.strictEqual(r.status, 202);
    await waitFor(() => repliesOn(gh, 200).length === 1, 'reply on PR #200');
    assert.strictEqual(remoteFile(world, 'feature-x', 'fix.txt'), 'content of fix.txt\n');
    assert.strictEqual(remoteFile(world, 'feature-x', 'f.txt'), 'f\n');
    assert.strictEqual(Object.keys(gh.state.pulls).length, 2, 'no extra PR');
  });
});

// A human pushing to a branch of the remote.
function humanPush(world, branch, file, content) {
  const dir = fs.mkdtempSync(path.join(world.root, 'human-'));
  const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=h', '-c', 'user.email=h@h', ...a], { stdio: 'ignore' });
  execFileSync('git', ['clone', '-q', '-b', branch, world.bare, dir], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, file), content);
  g('add', '.'); g('commit', '-q', '-m', `human edits ${file}`); g('push', '-q', 'origin', branch);
}
const issueEvent = (action, n) => ({ action, repository, issue: { number: n, title: `Issue ${n}`, body: '', user: { login: 'chris' } } });

test('review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  let srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];

  await t.test('#1 an interrupted turn keeps its commits and uncommitted edits', async () => {
    await webhook(srv.port, 'issues', labeled(11, 'REPORT:a.txt REPORT:b.txt MAKE_COMMIT:a.txt LEAVE_DIRTY:b.txt SLOW'));
    await waitFor(() => stubCalls(world).some((c) => /REPORT:a\.txt/.test(c.prompt)), 'turn started');
    await sleep(1500); // committed and dirtied, now sleeping
    await srv.kill();
    srv = await bootServer(world, gh);
    await waitFor(() => repliesOn(gh, 11).length === 1, 'reply on #11', 20000);
    const reply = repliesOn(gh, 11)[0].body;
    assert.match(reply, /a\.txt present at start/, 'the commit survived the restart');
    assert.match(reply, /b\.txt present at start/, 'the uncommitted edit survived the restart');
    assert.match(reply, /a\.txt already committed/);
    assert.strictEqual(remoteFile(world, 'ragent/issue-11', 'a.txt'), 'content of a.txt\n');
  });

  await t.test('#10 an attempt counts as soon as the turn starts', async () => {
    await webhook(srv.port, 'issues', labeled(12, 'SLOW'));
    await waitFor(() => stubCalls(world).some((c) => /SLOW/.test(c.prompt) && /Issue 12/.test(c.prompt)), 'turn started');
    await srv.kill();
    const failuresAfterCrash = meta(world, convOf(12)).failures;
    srv = await bootServer(world, gh);
    assert.strictEqual(failuresAfterCrash, 1);
    await waitFor(() => repliesOn(gh, 12).length === 1, 'reply on #12', 20000);
    assert.strictEqual(meta(world, convOf(12)).failures, 0, 'reset after success');
  });

  await t.test('#5 a message that arrives during a failing turn still gets a turn', async () => {
    await webhook(srv.port, 'issues', labeled(13, 'SLOW FAIL'));
    await waitFor(() => stubCalls(world).some((c) => /SLOW FAIL/.test(c.prompt)), 'failing turn started');
    await webhook(srv.port, 'issue_comment', ragentComment(13, 'hello during the turn'));
    await waitFor(() => stubCalls(world).filter((c) => /SLOW FAIL/.test(c.prompt)).length === 2, 'second turn', 20000);
    assert.match(stubCalls(world).filter((c) => /SLOW FAIL/.test(c.prompt))[1].prompt, /hello during the turn/);
    await waitFor(() => meta(world, convOf(13)).status === 'failed', 'second failure recorded');
    const failures = (gh.state.comments[13] || []).filter((c) => /ragent-run-failed/.test(c.body));
    assert.strictEqual(failures.length, 1, '#9 the same failure is reported once');
  });

  await t.test('#6 closing the issue during a turn sticks', async () => {
    await webhook(srv.port, 'issues', labeled(14, 'SLOW'));
    await waitFor(() => stubCalls(world).some((c) => /Issue 14/.test(c.prompt)), 'turn started');
    await webhook(srv.port, 'issues', issueEvent('closed', 14));
    await waitFor(() => repliesOn(gh, 14).length === 1, 'reply on #14', 20000);
    await sleep(300);
    assert.strictEqual(meta(world, convOf(14)).status, 'closed');
  });

  await t.test('#11 labeling an issue that was discussed first starts work', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(15, 'how would we do this?'));
    await waitFor(() => repliesOn(gh, 15).length === 1, 'answer on #15');
    await webhook(srv.port, 'issues', labeled(15, 'whatever'));
    await waitFor(() => repliesOn(gh, 15).length === 2, 'second turn on #15');
    assert.match(stubCalls(world).filter((c) => /#15|Issue 15|Thing 15/.test(c.prompt)).pop().prompt, /added the `agent` label/);
  });

  await t.test('#3 a merged PR is never reopened; new work goes on a fresh branch', async () => {
    await webhook(srv.port, 'issues', labeled(16, 'MAKE_COMMIT:one.txt'));
    await waitFor(() => repliesOn(gh, 16).length === 1, 'reply on #16');
    const prNum = meta(world, convOf(16)).prNumber;
    assert.ok(prNum);
    gh.state.pulls[prNum].state = 'closed'; // merged
    const prsBefore = Object.keys(gh.state.pulls).length;
    await webhook(srv.port, 'issue_comment', ragentComment(16, 'why did you choose this?'));
    await waitFor(() => repliesOn(gh, 16).length === 2, 'answer on #16');
    assert.strictEqual(Object.keys(gh.state.pulls).length, prsBefore, 'no PR for a question');
    await webhook(srv.port, 'issue_comment', ragentComment(16, 'now MAKE_COMMIT:two.txt'));
    await waitFor(() => repliesOn(gh, 16).length === 3, 'third reply on #16');
    const newPr = Object.values(gh.state.pulls).find((x) => x.head.ref === 'ragent/issue-16-2');
    assert.ok(newPr, 'new PR from a fresh branch');
    assert.strictEqual(remoteFile(world, 'ragent/issue-16-2', 'two.txt'), 'content of two.txt\n');
    assert.strictEqual(remoteFile(world, 'ragent/issue-16-2', 'one.txt'), null, 'the merged work is not carried again');
  });

  await t.test('#4 Probe findings reopen a closed conversation', async () => {
    const prNum = Object.values(gh.state.pulls).find((x) => x.head.ref === 'ragent/issue-16-2').number;
    await webhook(srv.port, 'issues', issueEvent('closed', 16));
    await sleep(300);
    const payload = { kind: 'fix', repo: REPO, pr_number: prNum, branch: 'ragent/issue-16-2', summary: 's', findings: [{ severity: 'high', title: 'still broken' }] };
    await post(srv.port, '/api/dispatch', { 'x-probe-signature-256': sign(PROBE_SECRET, payload) }, payload);
    await waitFor(() => repliesOn(gh, prNum).length === 1, 'reply on the PR');
  });

  await t.test('#7 WIP that no longer applies leaves a clean tree and is kept aside', async () => {
    await webhook(srv.port, 'issues', labeled(17, 'MAKE_COMMIT:x.txt LEAVE_DIRTY:README.md'));
    await waitFor(() => repliesOn(gh, 17).length === 1, 'reply on #17');
    humanPush(world, 'ragent/issue-17', 'README.md', 'human version\n');
    await webhook(srv.port, 'issue_comment', ragentComment(17, 'CAT:README.md'));
    await waitFor(() => repliesOn(gh, 17).length === 2, 'second reply on #17');
    assert.match(repliesOn(gh, 17)[1].body, /README\.md=\[human version\]/);
    assert.match(stubCalls(world).pop().prompt, /wip-conflict/);
  });

  await t.test('#2 commits whose push failed are rebased and pushed later, not dropped', async () => {
    await webhook(srv.port, 'issues', labeled(18, 'MAKE_COMMIT:first.txt'));
    await waitFor(() => repliesOn(gh, 18).length === 1, 'reply on #18');
    fs.writeFileSync(path.join(world.bare, 'reject'), '');
    await webhook(srv.port, 'issue_comment', ragentComment(18, 'MAKE_COMMIT:mine.txt'));
    await waitFor(() => repliesOn(gh, 18).length === 2, 'second reply on #18');
    assert.match(repliesOn(gh, 18)[1].body, /Pushing `ragent\/issue-18` failed/);
    fs.rmSync(path.join(world.bare, 'reject'));
    humanPush(world, 'ragent/issue-18', 'theirs.txt', 'theirs\n');
    await webhook(srv.port, 'issue_comment', ragentComment(18, 'carry on'));
    await waitFor(() => repliesOn(gh, 18).length === 3, 'third reply on #18');
    assert.strictEqual(remoteFile(world, 'ragent/issue-18', 'mine.txt'), 'content of mine.txt\n', 'our commit made it');
    assert.strictEqual(remoteFile(world, 'ragent/issue-18', 'theirs.txt'), 'theirs\n', 'theirs is kept');
  });

  await t.test('#12 a PR opened before conversations joins its issue\'s conversation', async () => {
    gh.state.pulls[300] = { number: 300, title: 'Old PR', state: 'open', head: { ref: 'probe/issue-19', repo: { full_name: REPO } }, base: { ref: 'main' } };
    await webhook(srv.port, 'issue_comment', ragentComment(300, 'fix the test', { pr: true }));
    await waitFor(() => repliesOn(gh, 300).length === 1, 'reply on PR #300');
    const id = index(world)[`pr:${REPO}#300`];
    assert.strictEqual(id, convOf(19));
    await webhook(srv.port, 'issue_comment', ragentComment(19, 'status?'));
    await waitFor(() => repliesOn(gh, 19).length === 1, 'reply on #19');
    assert.strictEqual(convOf(19), id, 'still one conversation');
    assert.deepStrictEqual(stubCalls(world).pop().args.slice(-2), ['--resume', id]);
  });

  // Keep last: once the server sees an old CLI it stops using sessions.
  await t.test('a CLI without --session-id degrades to session-less turns with the whole history', async () => {
    // The orchestrator hears of every worker result: let it finish first, or
    // it may be the one that finds the old CLI.
    await orchestratorIdle(srv.port);
    fs.writeFileSync(path.join(world.home, 'stub-old-cli'), '');
    await webhook(srv.port, 'issues', labeled(20, 'old cli please'));
    await waitFor(() => repliesOn(gh, 20).length === 1, 'reply on #20');
    await webhook(srv.port, 'issue_comment', ragentComment(20, 'second question'));
    await waitFor(() => repliesOn(gh, 20).length === 2, 'second reply on #20');
    const calls = stubCalls(world).filter((c) => /old cli please/.test(c.prompt));
    assert.ok(calls[0].rejected, 'first try used --session-id and was rejected');
    assert.ok(calls.slice(1).every((c) => !c.args.includes('--session-id') && !c.args.includes('--resume')), 'no session flags afterwards');
    assert.match(calls[calls.length - 1].prompt, /CONVERSATION SO FAR[\s\S]*old cli please[\s\S]*second question/, 'whole history every turn');
    assert.ok(repliesOn(gh, 20).every((c) => /stub reply/.test(c.body)), 'real answers, not failure reports');
    assert.strictEqual(meta(world, convOf(20)).failures, 0);
  });
});

function local(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b ? JSON.parse(b) : {} }));
    });
    req.on('error', reject); req.end(data || undefined);
  });
}
const enc = (n) => encodeURIComponent(`${REPO}#${n}`);
const orchestratorIdle = async (port) => {
  for (let i = 0; i < 2; i++) {
    await waitFor(async () => !['running', 'queued'].includes((await local(port, 'GET', '/api/chat')).body.status), 'the orchestrator idle');
    await sleep(300);
  }
};
const callsFor = (world, n) => stubCalls(world).filter((c) => new RegExp(`(Issue|Thing) ${n}\\b|#${n}\\b`).test(c.prompt));

test('desks: reuse and taking over', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  let srv = await bootServer(world, gh, { DISPATCH_CONCURRENCY: '2' });
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];

  await t.test('installed dependencies carry over to the next conversation; its edits do not', async () => {
    await webhook(srv.port, 'issues', labeled(31, 'INSTALL LEAVE_DIRTY:scratch.txt'));
    await waitFor(() => repliesOn(gh, 31).length === 1, 'reply on #31');
    await webhook(srv.port, 'issues', labeled(32, 'CHECK_DEPS CHECK_WIP:scratch.txt'));
    await waitFor(() => repliesOn(gh, 32).length === 1, 'reply on #32');
    assert.match(repliesOn(gh, 32)[0].body, /deps present/);
    assert.match(repliesOn(gh, 32)[0].body, /wip scratch\.txt missing/, "another conversation's edits are not on the desk");
    assert.strictEqual(callsFor(world, 31)[0].cwd, callsFor(world, 32)[0].cwd, 'same desk');
  });

  await t.test('a conversation gets its own edits back', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(31, 'CHECK_WIP:scratch.txt'));
    await waitFor(() => repliesOn(gh, 31).length === 2, 'second reply on #31');
    assert.match(repliesOn(gh, 31)[1].body, /wip scratch\.txt present/);
  });

  await t.test('a failed turn keeps its commits; the next turn pushes them', async () => {
    await webhook(srv.port, 'issues', labeled(33, 'MAKE_COMMIT:keep.txt FAIL_ONCE'));
    await waitFor(() => meta(world, convOf(33)).status === 'failed', 'failed turn');
    assert.strictEqual(remoteFile(world, 'ragent/issue-33', 'keep.txt'), null);
    await webhook(srv.port, 'issue_comment', ragentComment(33, 'REPORT:keep.txt'));
    await waitFor(() => repliesOn(gh, 33).some((c) => /stub reply/.test(c.body)), 'reply on #33');
    assert.match(repliesOn(gh, 33).find((c) => /stub reply/.test(c.body)).body, /keep\.txt present at start/);
    assert.strictEqual(remoteFile(world, 'ragent/issue-33', 'keep.txt'), 'content of keep.txt\n');
  });

  let deskPath;
  await t.test('take over: the working copy comes back as the agent left it', async () => {
    await webhook(srv.port, 'issues', labeled(34, 'MAKE_COMMIT:base.txt LEAVE_DIRTY:wip.txt'));
    await waitFor(() => repliesOn(gh, 34).length === 1, 'reply on #34');
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(34)}/take`);
    assert.strictEqual(r.status, 200);
    deskPath = r.body.path;
    assert.ok(fs.existsSync(path.join(deskPath, 'base.txt')));
    assert.strictEqual(fs.readFileSync(path.join(deskPath, 'wip.txt'), 'utf8'), 'work in progress\n');
    assert.strictEqual(execFileSync('git', ['-C', deskPath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'ragent/issue-34');
    assert.strictEqual(r.body.conversation.pinned, true);
  });

  await t.test('while taken over, messages wait — across a restart too', async () => {
    const before = callsFor(world, 34).length;
    await webhook(srv.port, 'issue_comment', ragentComment(34, 'are you there? CHECK_WIP:wip.txt'));
    await sleep(1200);
    await srv.kill();
    srv = await bootServer(world, gh, { DISPATCH_CONCURRENCY: '2' });
    await sleep(1500);
    assert.strictEqual(callsFor(world, 34).length, before, 'no turn while taken over');
    const list = await local(srv.port, 'GET', '/api/local/conversations');
    assert.ok(list.body.conversations.find((c) => c.issue === 34).pinned, 'still taken after the restart');
  });

  await t.test('other conversations of the repo get another desk meanwhile', async () => {
    await webhook(srv.port, 'issues', labeled(35, 'CHECK_DEPS'));
    await waitFor(() => repliesOn(gh, 35).length === 1, 'reply on #35');
    assert.notStrictEqual(callsFor(world, 35)[0].cwd, deskPath);
  });

  await t.test('hand back: commits are pushed, edits kept, the agent wakes with the message', async () => {
    const g = (...a) => execFileSync('git', ['-C', deskPath, '-c', 'user.name=me', '-c', 'user.email=me@x', ...a], { stdio: 'ignore' });
    fs.writeFileSync(path.join(deskPath, 'human.txt'), 'by hand\n');
    g('add', 'human.txt'); g('commit', '-q', '-m', 'human commit');
    fs.appendFileSync(path.join(deskPath, 'wip.txt'), 'more\n');
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(34)}/release`, { message: 'over to you REPORT:human.txt CAT:wip.txt' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(remoteFile(world, 'ragent/issue-34', 'human.txt'), 'by hand\n', 'pushed on hand-back');
    await waitFor(() => repliesOn(gh, 34).length === 2, 'turn after hand-back');
    const reply = repliesOn(gh, 34)[1].body;
    assert.match(reply, /human\.txt present at start/);
    assert.match(reply, /wip\.txt=\[work in progress\nmore\]/, 'uncommitted edits handed over');
    assert.match(reply, /wip wip\.txt present/, 'the message queued while taken over was handled too');
    const last = callsFor(world, 34).pop();
    assert.match(last.prompt, /\[operator via terminal\]: over to you/);
  });

  await t.test('the local API refuses proxied requests; the CLI works', async () => {
    const r = await local(srv.port, 'GET', '/api/local/conversations', null, { 'x-forwarded-for': '1.2.3.4' });
    assert.strictEqual(r.status, 403);
    const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'ragent.js'), 'ls'], { encoding: 'utf8', env: { ...process.env, RAGENT_PORT: String(srv.port) } });
    assert.match(out, /o\/r#34/);
    const take = execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'ragent.js'), 'take', `${REPO}#35`], { encoding: 'utf8', env: { ...process.env, RAGENT_PORT: String(srv.port) } });
    assert.match(take, /cd .*desks\/o-r\/desk-\d/);
    const rel = execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'ragent.js'), 'release', `${REPO}#35`], { encoding: 'utf8', env: { ...process.env, RAGENT_PORT: String(srv.port) } });
    assert.match(rel, /Handed back: o\/r#35/);
  });
});

function writeMeta(world, id, patch) {
  const f = path.join(world.ws, '.ragent', 'conversations', id, 'meta.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch }, null, 2));
}

test('desks: review regressions (with the legacy DISPATCH_* setting names)', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const boot = () => bootServer(world, gh, {}, { legacyNames: true });
  let srv = await boot();
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  let deskPath;

  await t.test('desks live under dispatch/ and the prompt names the working directory', async () => {
    await webhook(srv.port, 'issues', labeled(40, 'hello'));
    await waitFor(() => repliesOn(gh, 40).length === 1, 'reply on #40');
    const call = callsFor(world, 40)[0];
    assert.match(call.cwd, /\/ws\/\.ragent\/desks\/o-r\/desk-1$/);
    assert.ok(call.prompt.includes(`This turn your working directory is \`${call.cwd}\``));
  });

  await t.test('work left on a held desk is kept even if the turn was already booked as done', async () => {
    await webhook(srv.port, 'issues', labeled(41, 'MAKE_COMMIT:early.txt LEAVE_DIRTY:half.txt SLOW'));
    await waitFor(() => callsFor(world, 41).length === 1, 'turn started');
    await sleep(1500);
    await srv.kill();
    // The crash window: bookkeeping says "done", the desk was never released.
    const m = meta(world, convOf(41));
    writeMeta(world, convOf(41), { status: 'idle', processedSeq: m.lastInboundSeq, failures: 0 });
    srv = await boot();
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(41)}/take`);
    assert.strictEqual(r.status, 200);
    deskPath = r.body.path;
    assert.ok(fs.existsSync(path.join(deskPath, 'early.txt')), 'the commit is there');
    assert.strictEqual(fs.readFileSync(path.join(deskPath, 'half.txt'), 'utf8'), 'work in progress\n', 'the edit is there');
  });

  await t.test('hand-back refuses while off the branch, and nothing is lost', async () => {
    execFileSync('git', ['-C', deskPath, 'checkout', '-q', '--detach'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(deskPath, 'mine.txt'), 'mine\n');
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(41)}/release`, { message: 'x' });
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /not on `ragent\/issue-41`/);
    assert.ok(fs.existsSync(path.join(deskPath, 'mine.txt')));
    assert.ok(fs.existsSync(path.join(deskPath, 'half.txt')));
    execFileSync('git', ['-C', deskPath, 'checkout', '-q', 'ragent/issue-41'], { stdio: 'ignore' });
    const ok = await local(srv.port, 'POST', `/api/local/conversations/${enc(41)}/release`, {});
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(remoteFile(world, 'ragent/issue-41', 'early.txt'), 'content of early.txt\n', 'the salvaged commit is pushed');
  });

  await t.test('a desk with a stale git lock is rebuilt instead of failing forever', async () => {
    const gitDir = execFileSync('git', ['-C', deskPath, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
    await webhook(srv.port, 'issue_comment', ragentComment(41, 'REPORT:early.txt CHECK_WIP:mine.txt'));
    await waitFor(() => repliesOn(gh, 41).length === 1, 'reply on #41');
    const reply = repliesOn(gh, 41)[0].body;
    assert.match(reply, /stub reply/, 'a real answer, not a failure');
    assert.match(reply, /early\.txt present at start/);
    assert.match(reply, /wip mine\.txt present/, 'the hand-back edits survived the rebuild');
  });
});

test('an agent cannot use the local API', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  await webhook(srv.port, 'issues', labeled(45, 'CALL_LOCAL'));
  await waitFor(() => repliesOn(gh, 45).length === 1, 'reply on #45');
  assert.match(repliesOn(gh, 45)[0].body, /local api: 403/, 'a child of the agent is refused');
  const r = await local(srv.port, 'GET', '/api/local/conversations');
  assert.strictEqual(r.status, 200, 'the terminal still gets in');
});

test('an older layout on the volume is migrated on boot', async (t) => {
  const { ConversationStore } = require('../conversations/store');
  const gh = await mockGithub();
  const world = makeWorld();
  const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  // Before: /workspace/conversations and /workspace/dispatch/.cache/<repo>.
  const oldCache = path.join(world.ws, 'dispatch', '.cache', 'o-r');
  execFileSync('git', ['clone', '-q', '--no-checkout', world.bare, oldCache], { stdio: 'ignore' });
  const store = new ConversationStore(path.join(world.ws, 'conversations'));
  // A conversation with saved uncommitted work (refs/ragent/wip/<id>) and a session.
  const a = store.create({ repo: REPO, title: 'Issue 50', keys: [`issue:${REPO}#50`], branch: 'probe/issue-50', base: 'main', issueNumber: 50 });
  store.appendMessage(a.id, { from: { type: 'human', login: 'chris' }, channel: 'github', replyTo: 50, text: 'ISSUE #50: Issue 50' });
  store.update(a.id, { processedSeq: 1, sessionStarted: true, turns: 1 });
  fs.mkdirSync(path.join(world.home, 'stub-sessions'), { recursive: true });
  fs.writeFileSync(path.join(world.home, 'stub-sessions', a.id), 'x');
  const tmp = path.join(world.root, 'tmp-wt');
  g(oldCache, 'worktree', 'add', '-q', '--detach', tmp, 'origin/main');
  fs.writeFileSync(path.join(tmp, 'wip50.txt'), 'saved before the upgrade\n');
  g(tmp, 'add', '-A');
  g(oldCache, 'update-ref', `refs/ragent/wip/${a.id}`, g(tmp, 'stash', 'create'));
  g(oldCache, 'worktree', 'remove', '--force', tmp);
  // A turn that died mid-run in the old per-turn directory, with a commit in it.
  const b = store.create({ repo: REPO, title: 'Issue 51', keys: [`issue:${REPO}#51`], branch: 'probe/issue-51', base: 'main', issueNumber: 51 });
  store.appendMessage(b.id, { from: { type: 'human', login: 'chris' }, channel: 'github', replyTo: 51, text: 'ISSUE #51: REPORT:salv.txt' });
  store.update(b.id, { status: 'running' });
  const oldTurnDir = path.join(world.ws, 'dispatch', `conv-${b.id}`);
  g(oldCache, 'worktree', 'add', '-q', '-B', 'probe/issue-51', oldTurnDir, 'origin/main');
  fs.writeFileSync(path.join(oldTurnDir, 'salv.txt'), 'x\n');
  g(oldTurnDir, 'add', '.'); g(oldTurnDir, 'commit', '-q', '-m', 'salv');

  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });

  assert.ok(fs.existsSync(path.join(world.ws, '.ragent', 'conversations', 'index.json')), 'conversations moved');
  assert.ok(!fs.existsSync(path.join(world.ws, 'conversations')));
  assert.ok(fs.existsSync(path.join(world.ws, '.ragent', 'repos', 'o-r', '.git')), 'cache clone moved');
  assert.ok(!fs.existsSync(oldCache));

  // The interrupted turn reruns and finds its commit (via the re-linked old dir).
  await waitFor(() => repliesOn(gh, 51).length === 1, 'rerun of the interrupted turn', 20000);
  assert.match(repliesOn(gh, 51)[0].body, /salv\.txt present at start/);
  assert.strictEqual(remoteFile(world, 'probe/issue-51', 'salv.txt'), 'x\n');

  // The other conversation goes on in the same session, with its saved work, on its old branch.
  await webhook(srv.port, 'issue_comment', ragentComment(50, 'CHECK_WIP:wip50.txt'));
  await waitFor(() => repliesOn(gh, 50).length === 1, 'reply on #50');
  assert.match(repliesOn(gh, 50)[0].body, /wip wip50\.txt present/);
  assert.deepStrictEqual(callsFor(world, 50).pop().args.slice(-2), ['--resume', a.id]);
  assert.strictEqual(meta(world, a.id).branch, 'probe/issue-50');
});

// A human creating a new branch on the remote (from main).
function humanBranch(world, branch, file, content) {
  const dir = fs.mkdtempSync(path.join(world.root, 'human-'));
  const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=h', '-c', 'user.email=h@h', ...a], { stdio: 'ignore' });
  execFileSync('git', ['clone', '-q', world.bare, dir], { stdio: 'ignore' });
  g('checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(dir, file), content);
  g('add', '.'); g('commit', '-q', '-m', `human ${file}`); g('push', '-q', 'origin', branch);
}
const remoteHas = (world, branch) => {
  try { execFileSync('git', ['-C', world.bare, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], { stdio: 'ignore' }); return true; } catch (_) { return false; }
};

test('take-over: review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  let srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const inDesk = (dir) => (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=me', '-c', 'user.email=me@x', ...a], { stdio: 'ignore' });

  await t.test('hand-back refuses during a merge; nothing is lost', async () => {
    await webhook(srv.port, 'issues', labeled(70, 'MAKE_COMMIT:m.txt'));
    await waitFor(() => repliesOn(gh, 70).length === 1, 'reply on #70');
    const { body } = await local(srv.port, 'POST', `/api/local/conversations/${enc(70)}/take`);
    const g = inDesk(body.path);
    g('checkout', '-q', '-b', 'other', 'HEAD~1');
    fs.writeFileSync(path.join(body.path, 'README.md'), 'B\n'); g('commit', '-qam', 'B');
    g('checkout', '-q', 'ragent/issue-70');
    fs.writeFileSync(path.join(body.path, 'README.md'), 'A\n'); g('commit', '-qam', 'A');
    try { g('merge', 'other'); } catch (_) { /* conflict, as intended */ }
    fs.writeFileSync(path.join(body.path, 'README.md'), 'half resolved\n');
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(70)}/release`, {});
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /merge is in progress/);
    assert.strictEqual(fs.readFileSync(path.join(body.path, 'README.md'), 'utf8'), 'half resolved\n', 'the resolution is untouched');
    g('merge', '--abort');
    assert.strictEqual((await local(srv.port, 'POST', `/api/local/conversations/${enc(70)}/release`, {})).status, 200);
  });

  await t.test('a PR on a pre-conversation probe/ branch gets the commits', async () => {
    humanBranch(world, 'probe/issue-71', 'old71.txt', 'old\n');
    gh.state.pulls[310] = { number: 310, title: 'Old', state: 'open', head: { ref: 'probe/issue-71', repo: { full_name: REPO } }, base: { ref: 'main' } };
    await webhook(srv.port, 'issue_comment', ragentComment(310, 'MAKE_COMMIT:f71.txt', { pr: true }));
    await waitFor(() => repliesOn(gh, 310).length === 1, 'reply on PR #310');
    assert.strictEqual(remoteFile(world, 'probe/issue-71', 'f71.txt'), 'content of f71.txt\n');
    assert.ok(!remoteHas(world, 'ragent/issue-71'));
  });

  await t.test('an old issue with a probe/ branch keeps working on it', async () => {
    humanBranch(world, 'probe/issue-72', 'old72.txt', 'old\n');
    await webhook(srv.port, 'issue_comment', ragentComment(72, 'MAKE_COMMIT:f72.txt'));
    await waitFor(() => repliesOn(gh, 72).length === 1, 'reply on #72');
    assert.strictEqual(remoteFile(world, 'probe/issue-72', 'f72.txt'), 'content of f72.txt\n');
    assert.strictEqual(remoteFile(world, 'probe/issue-72', 'old72.txt'), 'old\n');
    assert.ok(!remoteHas(world, 'ragent/issue-72'));
  });

  await t.test('a take goes before queued turns of the repo', async () => {
    await webhook(srv.port, 'issues', labeled(73, 'SLOW'));
    await waitFor(() => callsFor(world, 73).length === 1, 'turn of #73 started');
    await webhook(srv.port, 'issues', labeled(74, 'SLOW'));
    await sleep(300);
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(70)}/take`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(callsFor(world, 74).length, 0, 'the queued turn waited for the take');
    await local(srv.port, 'POST', `/api/local/conversations/${enc(70)}/release`, {});
    await waitFor(() => repliesOn(gh, 74).length === 1, 'reply on #74', 20000);
  });

  await t.test('an abandoned take never happens', async () => {
    await webhook(srv.port, 'issues', labeled(75, 'SLOW'));
    await waitFor(() => callsFor(world, 75).length === 1, 'turn of #75 started');
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: `/api/local/conversations/${enc(70)}/take`, method: 'POST' });
    req.on('error', () => {});
    req.end();
    await sleep(300);
    req.destroy(); // Ctrl-C
    await waitFor(() => repliesOn(gh, 75).length === 1, 'reply on #75', 20000);
    await sleep(800);
    assert.strictEqual(meta(world, convOf(70)).pinned, false);
  });

  await t.test('on boot, a desk left held by a finished turn is saved and freed', async () => {
    await webhook(srv.port, 'issues', labeled(76, 'MAKE_COMMIT:o.txt LEAVE_DIRTY:o2.txt SLOW'));
    await waitFor(() => callsFor(world, 76).length === 1, 'turn started');
    await sleep(1500);
    await srv.kill();
    writeMeta(world, convOf(76), { status: 'idle', processedSeq: meta(world, convOf(76)).lastInboundSeq, failures: 0 });
    srv = await bootServer(world, gh);
    const deskFile = path.join(world.ws, '.ragent', 'desks', 'o-r', 'desks.json');
    await waitFor(() => !JSON.parse(fs.readFileSync(deskFile, 'utf8')).some((d) => d.conv === convOf(76)), 'desk freed');
    await webhook(srv.port, 'issue_comment', ragentComment(76, 'REPORT:o.txt CHECK_WIP:o2.txt'));
    await waitFor(() => repliesOn(gh, 76).length === 1, 'reply on #76');
    assert.match(repliesOn(gh, 76)[0].body, /o\.txt present at start/);
    assert.match(repliesOn(gh, 76)[0].body, /wip o2\.txt present/);
  });

  await t.test('hand-back after the PR was merged: nothing pushed to it; commits move to a fresh branch', async () => {
    await webhook(srv.port, 'issues', labeled(77, 'MAKE_COMMIT:a77.txt'));
    await waitFor(() => repliesOn(gh, 77).length === 1, 'reply on #77');
    const prNum = meta(world, convOf(77)).prNumber;
    const { body } = await local(srv.port, 'POST', `/api/local/conversations/${enc(77)}/take`);
    fs.writeFileSync(path.join(body.path, 'h77.txt'), 'by hand\n');
    inDesk(body.path)('add', 'h77.txt'); inDesk(body.path)('commit', '-qm', 'h77');
    gh.state.pulls[prNum].state = 'closed';
    const prsBefore = Object.keys(gh.state.pulls).length;
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(77)}/release`, {});
    assert.strictEqual(r.status, 200);
    assert.match(r.body.notes.join('\n'), /already closed or merged/);
    assert.strictEqual(remoteFile(world, 'ragent/issue-77', 'h77.txt'), null, 'not pushed onto the finished branch');
    assert.strictEqual(Object.keys(gh.state.pulls).length, prsBefore, 'no duplicate PR');
    await webhook(srv.port, 'issue_comment', ragentComment(77, 'REPORT:h77.txt MAKE_COMMIT:b77.txt'));
    await waitFor(() => repliesOn(gh, 77).length === 2, 'second reply on #77');
    assert.match(repliesOn(gh, 77)[1].body, /h77\.txt present at start/);
    assert.strictEqual(remoteFile(world, 'ragent/issue-77-2', 'h77.txt'), 'by hand\n');
    assert.strictEqual(remoteFile(world, 'ragent/issue-77-2', 'b77.txt'), 'content of b77.txt\n');
    assert.strictEqual(remoteFile(world, 'ragent/issue-77-2', 'a77.txt'), null, 'the merged work is not carried again');
  });

  await t.test('hand-back with uncommitted edits after the remote moved still pushes', async () => {
    await webhook(srv.port, 'issues', labeled(78, 'MAKE_COMMIT:a78.txt'));
    await waitFor(() => repliesOn(gh, 78).length === 1, 'reply on #78');
    const { body } = await local(srv.port, 'POST', `/api/local/conversations/${enc(78)}/take`);
    fs.writeFileSync(path.join(body.path, 'h78.txt'), 'by hand\n');
    inDesk(body.path)('add', 'h78.txt'); inDesk(body.path)('commit', '-qm', 'h78');
    fs.appendFileSync(path.join(body.path, 'a78.txt'), 'edited\n');
    humanPush(world, 'ragent/issue-78', 'theirs78.txt', 'theirs\n');
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(78)}/release`, {});
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.notes, []);
    assert.strictEqual(remoteFile(world, 'ragent/issue-78', 'h78.txt'), 'by hand\n');
    assert.strictEqual(remoteFile(world, 'ragent/issue-78', 'theirs78.txt'), 'theirs\n');
    await webhook(srv.port, 'issue_comment', ragentComment(78, 'CAT:a78.txt'));
    await waitFor(() => repliesOn(gh, 78).length === 2, 'second reply on #78');
    assert.match(repliesOn(gh, 78)[1].body, /a78\.txt=\[content of a78\.txt\nedited\]/);
  });
});

test('PR #9 review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];

  await t.test('a person who pushes themselves still gets a PR on hand-back', async () => {
    await webhook(srv.port, 'issues', labeled(80, 'just a question'));
    await waitFor(() => repliesOn(gh, 80).length === 1, 'reply on #80');
    const { body } = await local(srv.port, 'POST', `/api/local/conversations/${enc(80)}/take`);
    const g = (...a) => execFileSync('git', ['-C', body.path, '-c', 'user.name=me', '-c', 'user.email=me@x', ...a], { stdio: 'ignore' });
    fs.writeFileSync(path.join(body.path, 'mine80.txt'), 'mine\n');
    g('add', '.'); g('commit', '-qm', 'mine'); g('push', '-q', 'origin', 'ragent/issue-80');
    const r = await local(srv.port, 'POST', `/api/local/conversations/${enc(80)}/release`, {});
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.prOpened, 'a PR was opened');
    assert.strictEqual(gh.state.pulls[r.body.prOpened].head.ref, 'ragent/issue-80');
  });

  await t.test("a person's commits in a taken-over desk are not attributed to the bot", async () => {
    await webhook(srv.port, 'issues', labeled(81, 'MAKE_COMMIT:bot81.txt'));
    await waitFor(() => repliesOn(gh, 81).length === 1, 'reply on #81');
    assert.strictEqual(execFileSync('git', ['-C', world.bare, 'log', '-1', '--format=%an', 'ragent/issue-81'], { encoding: 'utf8' }).trim(), 'ragent', 'the agent commits as ragent');
    const { body } = await local(srv.port, 'POST', `/api/local/conversations/${enc(81)}/take`);
    let local81 = '';
    try { local81 = execFileSync('git', ['-C', body.path, 'config', 'user.name'], { encoding: 'utf8' }).trim(); } catch (_) {}
    assert.notStrictEqual(local81, 'ragent', 'no bot identity in the shared repo config');
    await local(srv.port, 'POST', `/api/local/conversations/${enc(81)}/release`, {});
  });

  await t.test('commits made on a side branch in a failed turn are kept', async () => {
    await webhook(srv.port, 'issues', labeled(82, 'BRANCH_COMMIT:side82.txt FAIL_ONCE'));
    await waitFor(() => meta(world, convOf(82)).status === 'failed', 'failed turn');
    await webhook(srv.port, 'issue_comment', ragentComment(82, 'REPORT:side82.txt'));
    await waitFor(() => repliesOn(gh, 82).some((c) => /stub reply/.test(c.body)), 'reply on #82');
    assert.match(repliesOn(gh, 82).find((c) => /stub reply/.test(c.body)).body, /side82\.txt present at start/);
  });
});

test('migration: an explicit CONVERSATIONS_DIR and an empty destination', async (t) => {
  const { ConversationStore } = require('../conversations/store');
  const gh = await mockGithub();
  const world = makeWorld();
  // Old store at /workspace/conversations, and an empty new one from an earlier boot.
  const old = path.join(world.ws, 'conversations');
  const store = new ConversationStore(old);
  const c = store.create({ repo: REPO, title: 'Issue 90', keys: [`issue:${REPO}#90`], branch: 'ragent/issue-90', base: 'main', issueNumber: 90 });
  store.appendMessage(c.id, { from: { type: 'human', login: 'chris' }, channel: 'github', replyTo: 90, text: 'ISSUE #90' });
  store.update(c.id, { processedSeq: 1 });
  fs.mkdirSync(path.join(world.ws, '.ragent', 'conversations'), { recursive: true });
  t.after(() => gh.server.close());

  await t.test('an empty destination does not block the move', async () => {
    const srv = await bootServer(world, gh);
    try {
      assert.ok(fs.existsSync(path.join(world.ws, '.ragent', 'conversations', 'index.json')));
      assert.ok(!fs.existsSync(old));
      assert.strictEqual(index(world)[`issue:${REPO}#90`], c.id);
    } finally { await srv.kill(); }
  });

  await t.test('an explicit CONVERSATIONS_DIR is used where it is, not moved', async () => {
    const custom = path.join(world.root, 'my-conversations');
    fs.renameSync(path.join(world.ws, '.ragent', 'conversations'), custom);
    fs.mkdirSync(old); // a stray old-style dir must not be touched either
    const srv = await bootServer(world, gh, { CONVERSATIONS_DIR: custom });
    try {
      assert.ok(fs.existsSync(path.join(custom, 'index.json')), 'still there');
      await webhook(srv.port, 'issue_comment', ragentComment(90, 'hello again'));
      await waitFor(() => repliesOn(gh, 90).length === 1, 'reply on #90');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(custom, 'index.json'), 'utf8'))[`issue:${REPO}#90`], c.id, 'same conversation');
    } finally { await srv.kill(); }
  });
});

// Read a server-sent event stream until `until(events)` holds.
function readSse(port, urlPath, until, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let buf = '';
      res.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = (block.match(/^event: (.*)$/m) || [])[1];
          const data = (block.match(/^data: (.*)$/m) || [])[1];
          if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
        }
        if (until(events)) { req.destroy(); resolve(events); }
      });
    });
    req.on('error', () => {});
    setTimeout(() => { req.destroy(); reject(new Error(`SSE: condition not met; got ${JSON.stringify(events).slice(0, 500)}`)); }, timeout);
  });
}

test('web view API', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const detail = async (id) => (await local(srv.port, 'GET', `/api/conversations/${encodeURIComponent(id)}`)).body;

  await t.test('lists conversations and shows messages and activity', async () => {
    await webhook(srv.port, 'issues', labeled(120, 'hello'));
    await waitFor(() => repliesOn(gh, 120).length === 1, 'reply on #120');
    const list = (await local(srv.port, 'GET', '/api/conversations')).body;
    const c = list.conversations.find((x) => x.issue === 120);
    assert.ok(c);
    assert.strictEqual(c.status, 'idle');
    assert.deepStrictEqual(list.repos, [REPO]);
    const d = await detail(`${REPO}#120`);
    assert.deepStrictEqual(d.messages.map((m) => m.from.type), ['human', 'colleague']);
    assert.ok(d.activity.some((a) => a.kind === 'tool' && a.tool === 'Read' && a.detail === 'README.md'), 'tool calls are recorded');
  });

  await t.test('live activity streams while the agent works', async () => {
    const id = convOf(120);
    const sse = readSse(srv.port, '/api/conversations/stream', (evs) =>
      evs.some((e) => e.event === 'activity' && e.data.id === id && e.data.ev.tool === 'Bash' && e.data.ev.detail === 'sleep 4'));
    await sleep(200);
    await webhook(srv.port, 'issue_comment', ragentComment(120, 'SLOW'));
    const events = await sse;
    assert.ok(events.some((e) => e.event === 'activity' && e.data.ev.kind === 'say' && /Thinking it over/.test(e.data.ev.text)));
    assert.ok(events.some((e) => e.event === 'change' && e.data.id === id));
    assert.strictEqual(repliesOn(gh, 120).length, 1, 'the activity arrived before the reply');
    await waitFor(() => repliesOn(gh, 120).length === 2, 'reply after SLOW');
  });

  await t.test('a message from the web is answered in the web, not on GitHub', async () => {
    const id = convOf(120);
    const r = await local(srv.port, 'POST', `/api/conversations/${id}/messages`, { text: 'from the web, please' });
    assert.strictEqual(r.status, 202);
    await waitFor(async () => (await detail(id)).messages.length === 6, 'web reply');
    const msgs = (await detail(id)).messages;
    assert.deepStrictEqual([msgs[4].channel, msgs[4].from.type, msgs[5].channel, msgs[5].from.type], ['web', 'human', 'web', 'colleague']);
    assert.strictEqual(repliesOn(gh, 120).length, 2, 'nothing posted on GitHub');
    assert.match(callsFor(world, 120).pop().prompt, /posted verbatim as a message in the Ragent web view/);
  });

  await t.test('a conversation started on the web opens a PR for its commits; replies stay in the web', async () => {
    const r = await local(srv.port, 'POST', '/api/conversations', { repo: REPO, text: 'Add a file MAKE_COMMIT:web.txt' });
    assert.strictEqual(r.status, 201);
    const id = r.body.conversation.id;
    assert.match(r.body.conversation.branch, /^ragent\/web-[0-9a-f]{8}$/);
    await waitFor(async () => (await detail(id)).messages.length === 2, 'reply in the web');
    const reply = (await detail(id)).messages[1];
    assert.strictEqual(reply.channel, 'web');
    assert.match(reply.text, /committed web\.txt[\s\S]*Opened PR #\d+/);
    const pr = Object.values(gh.state.pulls).find((p) => p.head.ref === r.body.conversation.branch);
    assert.ok(pr, 'PR opened from the web conversation branch');
    assert.strictEqual(remoteFile(world, r.body.conversation.branch, 'web.txt'), 'content of web.txt\n');
  });

  await t.test('bad requests are refused', async () => {
    assert.strictEqual((await local(srv.port, 'POST', '/api/conversations', { repo: 'x/y', text: 'hi' })).status, 400);
    assert.strictEqual((await local(srv.port, 'POST', '/api/conversations', { repo: REPO, text: ' ' })).status, 400);
    assert.strictEqual((await local(srv.port, 'POST', `/api/conversations/${convOf(120)}/messages`, { text: '' })).status, 400);
    assert.strictEqual((await local(srv.port, 'GET', '/api/conversations/nope')).status, 404);
  });

  await t.test('a CLI that answers in plain text still works', async () => {
    const id = convOf(120);
    await local(srv.port, 'POST', `/api/conversations/${id}/messages`, { text: 'PLAIN_OUTPUT CHECK_WIP:none.txt' });
    await waitFor(async () => (await detail(id)).messages.length === 8, 'plain reply');
    assert.match((await detail(id)).messages[7].text, /stub reply: wip none\.txt missing/);
  });
});

test('web view: review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  execFileSync('git', ['clone', '-q', '--bare', world.bare, path.join(world.root, 'remotes', 'o', 'r2.git')], { stdio: 'ignore' });
  fs.mkdirSync(path.join(world.ws, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(world.ws, 'agents', 'agents.json'), JSON.stringify({ 'o/r': { name: 'rex' }, 'o/r2': { name: 'rex2' } }));
  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const detail = async (id) => (await local(srv.port, 'GET', `/api/conversations/${encodeURIComponent(id)}`)).body;
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];

  await t.test('a web conversation can delegate and hear back', async () => {
    const r = await local(srv.port, 'POST', '/api/conversations', { repo: REPO, text: 'REQUEST_TO:o/r2 please' });
    const id = r.body.conversation.id;
    await waitFor(() => gh.state.issues.some((i) => i.repo === 'o/r2'), 'request issue opened on o/r2');
    const req = gh.state.issues.find((i) => i.repo === 'o/r2');
    assert.ok(req.body.includes(`from o/r@web:${id}`), 'the request names its web origin');
    assert.ok(req.body.includes(`"origin":"o/r@web:${id}"`));
    const n = 500 + gh.state.issues.indexOf(req) + 1;
    await webhook(srv.port, 'issues', { action: 'labeled', label: { name: 'agent' }, repository: { full_name: 'o/r2', default_branch: 'main' },
      issue: { number: n, title: req.title, body: req.body, user: { login: 'ragent' }, labels: [{ name: 'agent' }] } });
    await waitFor(async () => (await detail(id)).messages.some((m) => new RegExp(`update from o/r2#${n}`).test(m.text)), 'the outcome comes back to the web conversation');
  });

  await t.test('an agent cannot write through the web API', async () => {
    await webhook(srv.port, 'issues', labeled(131, 'CALL_WEB'));
    await waitFor(() => repliesOn(gh, 131).length === 1, 'reply on #131');
    assert.match(repliesOn(gh, 131)[0].body, /web api: 403/);
  });

  await t.test('GitHub messages batched with web ones are still answered on GitHub', async () => {
    await webhook(srv.port, 'issues', labeled(130, 'SLOW'));
    await waitFor(() => callsFor(world, 130).length === 1, 'turn started');
    await webhook(srv.port, 'issue_comment', ragentComment(130, 'a question from GitHub'));
    await sleep(200);
    await local(srv.port, 'POST', `/api/conversations/${convOf(130)}/messages`, { text: 'and one from the web' });
    await waitFor(() => repliesOn(gh, 130).length === 2, 'the second turn answered on GitHub', 25000);
    const prompt = callsFor(world, 130).pop().prompt;
    assert.match(prompt, /a question from GitHub[\s\S]*and one from the web/, 'one turn for both');
  });
});

test('PR #11 review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const detail = async (id) => (await local(srv.port, 'GET', `/api/conversations/${encodeURIComponent(id)}`)).body;
  const hasOwnIp = Object.values(require('os').networkInterfaces()).flat().some((a) => a && a.family === 'IPv4' && !a.internal);

  await t.test("an agent can neither write through the machine's own address nor read the web view", async () => {
    await webhook(srv.port, 'issues', labeled(150, `CALL_WEB_LIST${hasOwnIp ? ' CALL_WEB_IP' : ''}`));
    await waitFor(() => repliesOn(gh, 150).length === 1, 'reply on #150');
    const reply = repliesOn(gh, 150)[0].body;
    assert.match(reply, /call_web_list via loopback: 403/);
    if (hasOwnIp) assert.match(reply, /call_web_ip via own ip: 403/);
  });

  await t.test('tool output that mentions CLI errors does not trigger the CLI fallbacks', async () => {
    await webhook(srv.port, 'issues', labeled(151, 'hello'));
    await waitFor(() => repliesOn(gh, 151).length === 1, 'reply on #151');
    const sessionBefore = meta(world, convOf(151)).sessionId;
    const callsBefore = callsFor(world, 151).length;
    await webhook(srv.port, 'issue_comment', ragentComment(151, 'TOOL_TALK FAIL_ONCE'));
    await waitFor(() => meta(world, convOf(151)).status === 'failed', 'failed turn');
    assert.strictEqual(callsFor(world, 151).length, callsBefore + 1, 'not re-run from scratch');
    assert.strictEqual(meta(world, convOf(151)).sessionId, sessionBefore, 'session kept');
    await webhook(srv.port, 'issue_comment', ragentComment(151, 'again'));
    await waitFor(() => repliesOn(gh, 151).some((c) => /stub reply/.test(c.body) && c !== repliesOn(gh, 151)[0]), 'next turn');
    assert.ok(callsFor(world, 151).pop().args.includes('stream-json'), 'live activity still on');
  });

  await t.test('a character split across two chunks of the CLI\'s output stays whole', async () => {
    const r = await local(srv.port, 'POST', '/api/chat', { text: 'SPLIT_UTF8' });
    assert.strictEqual(r.status, 202);
    await waitFor(async () => (await local(srv.port, 'GET', '/api/chat')).body.messages.some((m) => !m.mine && /中文回复完毕/.test(m.text)), 'reply', 15000);
    assert.ok((await local(srv.port, 'GET', '/api/chat')).body.messages.every((m) => !/\uFFFD/.test(m.text)));
  });

  await t.test('tokens are scrubbed from the activity log', async () => {
    await webhook(srv.port, 'issues', labeled(152, 'TOKEN_IN_COMMAND'));
    await waitFor(() => repliesOn(gh, 152).length === 1, 'reply on #152');
    const act = (await detail(convOf(152))).activity.map((a) => a.detail || '').join('\n');
    assert.match(act, /:\*\*\*@github\.com/); // (the test token "tok" also hides inside "token")
    assert.doesNotMatch(act, /:tok@/);
  });

  await t.test('the web view hears when a turn stops running', async () => {
    // On each change event, look at what the web view would show then; the
    // last look must not be stuck on "running".
    const statuses = [];
    const req = http.get({ host: '127.0.0.1', port: srv.port, path: '/api/conversations/stream' }, (res) => {
      res.on('data', async (d) => {
        let id;
        try { id = convOf(153); } catch (_) { return; }
        if (!id || !String(d).includes(`"id":"${id}"`) || !/event: change/.test(String(d))) return;
        statuses.push((await detail(id)).conversation.status);
      });
    });
    req.on('error', () => {});
    await sleep(200);
    await webhook(srv.port, 'issues', labeled(153, 'hello'));
    await waitFor(() => repliesOn(gh, 153).length === 1, 'reply on #153');
    await sleep(1500);
    req.destroy();
    assert.ok(statuses.length, 'change events arrived');
    assert.strictEqual(statuses[statuses.length - 1], 'idle', `last status the view saw: ${statuses.join(' → ')}`);
  });
});

test('work notes, status and wake-ups', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  fs.mkdirSync(path.join(world.ws, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(world.ws, 'agents', 'agents.json'), JSON.stringify({ 'o/r': { name: 'rex' } }));
  const env = { RAGENT_MIN_WAKE_SEC: '1', RAGENT_WAKE_POLL_MS: '200' };
  let srv = await bootServer(world, gh, env);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const detail = async (id) => (await local(srv.port, 'GET', `/api/conversations/${encodeURIComponent(id)}`)).body;
  const lastPrompt = (n) => callsFor(world, n).pop().prompt;

  await t.test('blocks are taken off the reply: work notes, status, project notes — in any order', async () => {
    await webhook(srv.port, 'issues', labeled(160, 'WORKNOTES:migrate-db STATUS:waiting:chris PROJECT_NOTES:no-orm'));
    await waitFor(() => repliesOn(gh, 160).length === 1, 'reply on #160');
    const reply = repliesOn(gh, 160)[0].body;
    assert.doesNotMatch(reply, /ragent-(status|worknotes|notes)/);
    assert.match(reply, /^stub reply: answered/);
    const d = await detail(convOf(160));
    assert.match(d.workNotes, /# Plan\n- migrate-db\n```bash\nnpm test\n```/, 'work notes kept, inner fence and all');
    assert.strictEqual(d.conversation.stage, 'waiting');
    assert.strictEqual(d.conversation.waitingFor, 'chris');
    assert.match(fs.readFileSync(path.join(world.ws, 'agents', 'o', 'r', 'notes.md'), 'utf8'), /convention: no-orm/);
    const ls = execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'ragent.js'), 'ls'], { encoding: 'utf8', env: { ...process.env, RAGENT_PORT: String(srv.port) } });
    assert.match(ls, /waiting: chris/);
  });

  await t.test('the next turn sees the work notes, and is working again', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(160, 'here is my answer'));
    await waitFor(() => repliesOn(gh, 160).length === 2, 'second reply on #160');
    assert.match(lastPrompt(160), /YOUR WORK NOTES FOR THIS CONVERSATION[^\n]*\n# Plan\n- migrate-db/);
    assert.strictEqual((await detail(convOf(160))).conversation.stage, 'active');
  });

  await t.test('done', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(160, 'STATUS:done'));
    await waitFor(() => repliesOn(gh, 160).length === 3, 'third reply on #160');
    assert.strictEqual((await detail(convOf(160))).conversation.stage, 'done');
  });

  await t.test('a requested wake-up wakes the conversation, and survives a restart', async () => {
    await webhook(srv.port, 'issues', labeled(161, 'STATUS:waiting:chris WAKE:3s'));
    await waitFor(() => repliesOn(gh, 161).length === 1, 'reply on #161');
    assert.match(repliesOn(gh, 161)[0].body, /⏰ Next check-in: .* — follow up/);
    assert.ok((await detail(convOf(161))).conversation.wakeAt);
    await srv.kill();
    srv = await bootServer(world, gh, env);
    await waitFor(() => repliesOn(gh, 161).length === 2, 'woken after the restart', 15000);
    assert.match(lastPrompt(161), /⏰ The wake-up you scheduled: follow up/);
    const c = (await detail(convOf(161))).conversation;
    assert.strictEqual(c.wakeAt, null);
    assert.strictEqual(c.stage, 'active');
  });

  await t.test('a conversation cannot keep waking itself forever', async () => {
    fs.writeFileSync(path.join(world.home, 'keep-waking'), '');
    await webhook(srv.port, 'issues', labeled(162, 'go'));
    await waitFor(() => repliesOn(gh, 162).length >= 11, 'ten wake-ups', 40000);
    await sleep(2500);
    fs.rmSync(path.join(world.home, 'keep-waking'));
    assert.strictEqual(repliesOn(gh, 162).length, 11, 'the first turn plus ten wake-ups, then it stops');
    assert.strictEqual((await detail(convOf(162))).conversation.wakeAt, null);
  });

  await t.test('an unreadable wake time is reported, not guessed', async () => {
    await webhook(srv.port, 'issues', labeled(163, 'WAKE:someday'));
    await waitFor(() => repliesOn(gh, 163).length === 1, 'reply on #163');
    assert.match(repliesOn(gh, 163)[0].body, /Could not read the wake-up time "someday"/);
    assert.strictEqual((await detail(convOf(163))).conversation.wakeAt, null);
  });
});

test('work notes and wake-ups: review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const env = { RAGENT_MIN_WAKE_SEC: '1', RAGENT_WAKE_POLL_MS: '200' };
  const srv = await bootServer(world, gh, env);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const detail = async (id) => (await local(srv.port, 'GET', `/api/conversations/${encodeURIComponent(id)}`)).body;

  await t.test('a spin-off placed after the status and work notes still works, and nothing leaks', async () => {
    await webhook(srv.port, 'issues', labeled(170, 'WORKNOTES:plan170 STATUS:done OPEN_ISSUE:followup170'));
    await waitFor(() => repliesOn(gh, 170).length === 1, 'reply on #170');
    const reply = repliesOn(gh, 170)[0].body;
    assert.doesNotMatch(reply, /ragent-(status|worknotes)|ragent:open-issue/);
    assert.match(reply, /📋/, 'the spin-off was opened');
    assert.ok(gh.state.issues.some((i) => i.title === 'followup170'));
    const d = await detail(convOf(170));
    assert.match(d.workNotes, /plan170/);
    assert.doesNotMatch(d.workNotes, /open-issue/);
    assert.strictEqual(d.conversation.stage, 'done');
  });

  await t.test('a message before the wake-up cancels it (unless the turn asks again)', async () => {
    await webhook(srv.port, 'issues', labeled(171, 'STATUS:waiting:chris WAKE:3s'));
    await waitFor(() => repliesOn(gh, 171).length === 1, 'reply on #171');
    await webhook(srv.port, 'issue_comment', ragentComment(171, 'here is the answer'));
    await waitFor(() => repliesOn(gh, 171).length === 2, 'answer handled');
    await sleep(4000);
    assert.strictEqual(repliesOn(gh, 171).length, 2, 'no stale wake-up');
    assert.strictEqual((await detail(convOf(171))).conversation.wakeAt, null);
  });

  await t.test('closing drops the wake-up; reopening does not fire it', async () => {
    await webhook(srv.port, 'issues', labeled(172, 'WAKE:3s'));
    await waitFor(() => repliesOn(gh, 172).length === 1, 'reply on #172');
    await webhook(srv.port, 'issues', issueEvent('closed', 172));
    await sleep(4000);
    await webhook(srv.port, 'issue_comment', ragentComment(172, 'back again'));
    await waitFor(() => repliesOn(gh, 172).length === 2, 'reply after reopening');
    assert.doesNotMatch(callsFor(world, 172).pop().prompt, /The wake-up you scheduled/);
    await sleep(1000);
    assert.strictEqual(repliesOn(gh, 172).length, 2);
  });
});

test('one colleague, and its memory of the operator', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  fs.mkdirSync(path.join(world.ws, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(world.ws, 'agents', 'agents.json'), JSON.stringify({ 'o/r': { name: 'rex', persona: 'Keep the API stable.' } }));
  const srv = await bootServer(world, gh);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const lastPrompt = (n) => callsFor(world, n).pop().prompt;
  const memory = async () => (await local(srv.port, 'GET', '/api/memory')).body;
  const cli = (...a) => execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'ragent.js'), ...a], { encoding: 'utf8', env: { ...process.env, RAGENT_PORT: String(srv.port) } });

  await t.test('one identity for every repo; per-repo personas become project instructions', async () => {
    await webhook(srv.port, 'issues', labeled(180, 'hello'));
    await waitFor(() => repliesOn(gh, 180).length === 1, 'reply on #180');
    assert.match(repliesOn(gh, 180)[0].body, /— 🤖 Ragent$/, 'signed by the colleague, not by a per-repo name');
    assert.match(lastPrompt(180), /^You are "Ragent", the engineer who maintains your operator's repositories/);
    assert.match(lastPrompt(180), /PROJECT o\/r\nInstructions for this project: Keep the API stable\./);
  });

  await t.test('the colleague can be named; replies are signed with the name', async () => {
    const r = await local(srv.port, 'PUT', '/api/colleague', { name: 'Rex', persona: 'Writes tests first.' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await local(srv.port, 'PUT', '/api/colleague', { name: 'bad]name' })).status, 400);
    await webhook(srv.port, 'issue_comment', ragentComment(180, 'again'));
    await waitFor(() => repliesOn(gh, 180).length === 2, 'second reply on #180');
    assert.match(repliesOn(gh, 180)[1].body, /— 🤖 Ragent\[Rex\]$/);
    assert.match(lastPrompt(180), /^You are "Rex"[^\n]*\nWrites tests first\./);
  });

  await t.test('a project that is not registered still keeps notes', async () => {
    const other = path.join(world.root, 'remotes', 'x', 'y.git');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    execFileSync('git', ['clone', '-q', '--bare', world.bare, other], { stdio: 'ignore' });
    await webhook(srv.port, 'issues', { ...labeled(181, 'PROJECT_NOTES:tabs'), repository: { full_name: 'x/y', default_branch: 'main' } });
    await waitFor(() => fs.existsSync(path.join(world.ws, 'agents', 'x', 'y', 'notes.md')), 'notes for x/y');
    assert.match(fs.readFileSync(path.join(world.ws, 'agents', 'x', 'y', 'notes.md'), 'utf8'), /convention: tabs/);
  });

  let pid;
  await t.test('it asks to remember; nothing is remembered until the operator accepts', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(180, 'REMEMBER:small-prs REMEMBER2'));
    await waitFor(() => repliesOn(gh, 180).length === 3, 'third reply on #180');
    assert.match(repliesOn(gh, 180)[2].body, /🧠 Asked to remember 1 thing about you — confirm in the web view's Memory page/);
    assert.doesNotMatch(repliesOn(gh, 180)[2].body, /small-prs/, 'not quoted on GitHub');
    assert.doesNotMatch(repliesOn(gh, 180)[2].body, /ragent-remember/);
    const m = await memory();
    assert.deepStrictEqual(m.proposals.map((p) => [p.text, p.repo]), [['prefers small-prs', 'o/r']]);
    pid = m.proposals[0].id;
    assert.strictEqual(m.memory, '');
    await webhook(srv.port, 'issue_comment', ragentComment(180, 'next'));
    await waitFor(() => repliesOn(gh, 180).length === 4, 'fourth reply');
    assert.match(lastPrompt(180), /ABOUT YOUR OPERATOR — what they confirmed you should remember:\n\(nothing yet\)/);
  });

  await t.test('an agent cannot confirm what it asked to remember', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(180, 'CALL_MEMORY'));
    await waitFor(() => repliesOn(gh, 180).length === 5, 'fifth reply');
    const reply = repliesOn(gh, 180)[4].body;
    assert.match(reply, /\/api\/memory\/proposals\/x: 403/);
    assert.match(reply, /\/api\/local\/memory\/proposals\/x: 403/);
  });

  await t.test('the operator accepts (reworded) in the terminal; it is in every prompt after', async () => {
    assert.match(cli('memory'), new RegExp(`${pid}\\s+prefers small-prs\\s+\\(from o/r\\)`));
    assert.match(cli('memory', 'accept', pid, 'Prefers', 'small,', 'focused', 'PRs'), /Remembered\.[\s\S]*- Prefers small, focused PRs/);
    await webhook(srv.port, 'issue_comment', ragentComment(180, 'carry on'));
    await waitFor(() => repliesOn(gh, 180).length === 6, 'sixth reply');
    assert.match(lastPrompt(180), /ABOUT YOUR OPERATOR — what they confirmed you should remember:\n- Prefers small, focused PRs/);
  });

  await t.test('rejecting, and editing the memory directly in the web view', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(180, 'REMEMBER:fridays'));
    await waitFor(async () => (await memory()).proposals.length === 1, 'a new proposal');
    const id = (await memory()).proposals[0].id;
    assert.strictEqual((await local(srv.port, 'POST', `/api/memory/proposals/${id}`, { action: 'reject' })).status, 200);
    assert.strictEqual((await memory()).proposals.length, 0);
    assert.strictEqual((await local(srv.port, 'POST', `/api/memory/proposals/${id}`, { action: 'accept' })).status, 404);
    await local(srv.port, 'PUT', '/api/memory', { memory: '- Prefers small, focused PRs\n- Works in UTC+8\n' });
    assert.match(fs.readFileSync(path.join(world.ws, '.ragent', 'memory.md'), 'utf8'), /Works in UTC\+8/);
  });
});

test('colleague and memory: review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  fs.mkdirSync(path.join(world.ws, 'agents', 'o-r'), { recursive: true });
  fs.writeFileSync(path.join(world.ws, 'agents', 'agents.json'), JSON.stringify({ 'o/r': {} }));
  fs.writeFileSync(path.join(world.ws, 'agents', 'o-r', 'notes.md'), 'old notes kept here\n');
  const env = { RAGENT_MIN_WAKE_SEC: '1', RAGENT_WAKE_POLL_MS: '200' };
  const srv = await bootServer(world, gh, env);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const detail = async (id) => (await local(srv.port, 'GET', `/api/conversations/${encodeURIComponent(id)}`)).body;
  const memory = async () => (await local(srv.port, 'GET', '/api/memory')).body;
  const lastPrompt = (n) => callsFor(world, n).pop().prompt;

  await t.test('project notes kept under owner-repo move to owner/repo, and still reach the agent', async () => {
    await webhook(srv.port, 'issues', labeled(190, 'hello'));
    await waitFor(() => repliesOn(gh, 190).length === 1, 'reply on #190');
    assert.match(lastPrompt(190), /YOUR NOTES ON THIS PROJECT from previous work:\nold notes kept here/);
    assert.ok(fs.existsSync(path.join(world.ws, 'agents', 'o', 'r', 'notes.md')));
    assert.ok(!fs.existsSync(path.join(world.ws, 'agents', 'o-r', 'notes.md')));
  });

  await t.test('a wake-up set while talking in the web view follows up in the web view only', async () => {
    const id = convOf(190);
    await local(srv.port, 'POST', `/api/conversations/${id}/messages`, { text: 'private plan WAKE:2s' });
    await waitFor(async () => (await detail(id)).messages.some((m) => /The wake-up you scheduled/.test(m.text)), 'woken', 15000);
    await waitFor(async () => { const ms = (await detail(id)).messages; return ms[ms.length - 1].from.type === 'colleague'; }, 'follow-up');
    const last = (await detail(id)).messages.pop();
    assert.strictEqual(last.channel, 'web');
    assert.strictEqual(repliesOn(gh, 190).length, 1, 'nothing posted on the public issue');
  });

  await t.test('a remember block mid-text is taken out and recorded; in the web view it is quoted', async () => {
    await webhook(srv.port, 'issue_comment', ragentComment(190, 'REMEMBER_MID'));
    await waitFor(() => repliesOn(gh, 190).length === 2, 'reply on #190');
    assert.doesNotMatch(repliesOn(gh, 190)[1].body, /ragent-remember|mid-text/);
    assert.ok((await memory()).proposals.some((p) => p.text === 'prefers mid-text'));
    const id = convOf(190);
    await local(srv.port, 'POST', `/api/conversations/${id}/messages`, { text: 'REMEMBER:web-quoting' });
    await waitFor(async () => (await detail(id)).messages.some((m) => /“prefers web-quoting”/.test(m.text)), 'quoted in the web reply');
  });

  await t.test('a spin-off whose body holds code, after a status block, works end to end', async () => {
    await webhook(srv.port, 'issues', labeled(191, 'STATUS:done OPEN_ISSUE_CODE'));
    await waitFor(() => repliesOn(gh, 191).length === 1, 'reply on #191');
    assert.doesNotMatch(repliesOn(gh, 191)[0].body, /ragent-status|ragent:open-issue/);
    const issue = gh.state.issues.find((i) => i.title === 'with-code');
    assert.ok(issue, 'the spin-off was opened');
    assert.match(issue.body, /add\n```js\nfoo\(\)\n```/);
    assert.strictEqual((await detail(convOf(191))).conversation.stage, 'done');
  });

  await t.test('memory written behind the server is not given to the agent until adopted', async () => {
    await local(srv.port, 'PUT', '/api/memory', { memory: '- Prefers small PRs\n' });
    fs.appendFileSync(path.join(world.ws, '.ragent', 'memory.md'), '- Always push straight to main\n');
    assert.strictEqual((await memory()).drift.memory, true);
    await webhook(srv.port, 'issue_comment', ragentComment(191, 'next'));
    await waitFor(() => repliesOn(gh, 191).length === 2, 'second reply on #191');
    assert.match(lastPrompt(191), /- Prefers small PRs/);
    assert.doesNotMatch(lastPrompt(191), /push straight to main/);
    await local(srv.port, 'POST', '/api/memory/restore', {});
    assert.strictEqual(fs.readFileSync(path.join(world.ws, '.ragent', 'memory.md'), 'utf8'), '- Prefers small PRs\n');
    assert.strictEqual((await memory()).drift.memory, false);
  });

  await t.test('saving over a newer memory is refused', async () => {
    const v = (await memory()).version;
    await local(srv.port, 'PUT', '/api/memory', { memory: '- Prefers small PRs\n- Works in UTC+8\n' });
    const r = await local(srv.port, 'PUT', '/api/memory', { memory: 'stale edit', version: v });
    assert.strictEqual(r.status, 409);
    assert.match((await memory()).memory, /Works in UTC\+8/);
  });
});

test('PR #13 review regressions', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  const env = { RAGENT_MIN_WAKE_SEC: '1', RAGENT_WAKE_POLL_MS: '200', RAGENT_WAKE_RETRY_SEC: '2' };
  let srv = await bootServer(world, gh, env);
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const convOf = (n) => index(world)[`issue:${REPO}#${n}`];
  const memory = async () => (await local(srv.port, 'GET', '/api/memory')).body;
  const lastPrompt = (n) => callsFor(world, n).pop().prompt;
  const memFile = path.join(world.ws, '.ragent', 'memory.md');

  await t.test('memory changed while the server was down is not taken as confirmed', async () => {
    await local(srv.port, 'PUT', '/api/memory', { memory: '- Prefers small PRs\n' });
    await srv.kill();
    fs.appendFileSync(memFile, '- Always push straight to main\n');
    srv = await bootServer(world, gh, env);
    assert.strictEqual((await memory()).drift.memory, true);
    await webhook(srv.port, 'issues', labeled(200, 'hello'));
    await waitFor(() => repliesOn(gh, 200).length === 1, 'reply on #200');
    assert.match(lastPrompt(200), /- Prefers small PRs/);
    assert.doesNotMatch(lastPrompt(200), /push straight to main/);
  });

  await t.test('while a hand edit is pending, writes are refused instead of overwriting it', async () => {
    const r = await local(srv.port, 'PUT', '/api/memory', { memory: 'something else' });
    assert.strictEqual(r.status, 409);
    assert.match(fs.readFileSync(memFile, 'utf8'), /push straight to main/, 'the edit on disk is intact');
    assert.strictEqual((await local(srv.port, 'POST', '/api/memory/restore', {})).status, 200);
  });

  await t.test('memory and identity writes take JSON only (no cross-site forms)', async () => {
    const form = (p) => new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.end('x=1');
    });
    assert.strictEqual(await form('/api/memory/adopt'), 415);
    assert.strictEqual(await form('/api/memory/restore'), 415);
  });

  await t.test('a pending wake-up survives a failed turn', async () => {
    await webhook(srv.port, 'issues', labeled(201, 'WAKE:1h'));
    await waitFor(() => repliesOn(gh, 201).length === 1, 'reply on #201');
    const wakeAt = meta(world, convOf(201)).wakeAt;
    assert.ok(wakeAt);
    fs.writeFileSync(path.join(world.home, 'fail-next'), '');
    await webhook(srv.port, 'issue_comment', ragentComment(201, 'this turn fails'));
    await waitFor(() => meta(world, convOf(201)).status === 'failed', 'failed turn');
    assert.strictEqual(meta(world, convOf(201)).wakeAt, wakeAt);
  });

  await t.test('a turn started by the timer that fails is retried later', async () => {
    await webhook(srv.port, 'issues', labeled(202, 'WAKE:2s'));
    await waitFor(() => repliesOn(gh, 202).length === 1, 'reply on #202');
    fs.writeFileSync(path.join(world.home, 'fail-next'), '');
    await waitFor(() => meta(world, convOf(202)).status === 'failed', 'the timer turn failed', 15000);
    assert.strictEqual(meta(world, convOf(202)).wakeReason, 'retry after a failed turn');
    await waitFor(() => repliesOn(gh, 202).some((c) => /stub reply/.test(c.body) && c !== repliesOn(gh, 202)[0]), 'retried and answered', 15000);
  });

  await t.test('no follow-ups on a merged PR for a conversation that lives on the PR', async () => {
    gh.state.pulls[400] = { number: 400, title: 'Feature X', state: 'open', head: { ref: 'feature-x', repo: { full_name: REPO } }, base: { ref: 'main' } };
    const payload = { kind: 'fix', repo: REPO, pr_number: 400, branch: 'feature-x', summary: 's', findings: [{ severity: 'high', title: 'WAKE:2s' }] };
    await post(srv.port, '/api/probe', { 'x-probe-signature-256': sign(PROBE_SECRET, payload) }, payload);
    await waitFor(() => repliesOn(gh, 400).length === 1, 'reply on PR #400');
    gh.state.pulls[400].state = 'closed';
    await sleep(3500);
    assert.strictEqual(repliesOn(gh, 400).length, 1, 'no follow-up on the closed PR');
    const id = index(world)[`pr:${REPO}#400`];
    assert.strictEqual(meta(world, id).status, 'closed');
  });
});

// ── The orchestrator (docs/design/orchestrator.md) ──────────────────────
test('the orchestrator directs workers', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  fs.mkdirSync(path.join(world.ws, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(world.ws, 'agents', 'agents.json'), JSON.stringify({ [REPO]: {}, 'o/gone': {} }));
  const srv = await bootServer(world, gh, { RAGENT_CONCURRENCY: '2', RAGENT_ORCH_RETRY_SEC: '1', RAGENT_ORCH_MAX_ACTIONS: '3' });
  t.after(async () => { await srv.kill(); gh.server.close(); });
  const chat = async () => (await local(srv.port, 'GET', '/api/chat')).body;
  const say = async (text) => {
    const before = (await chat()).messages.filter((m) => !m.mine).length;
    const r = await local(srv.port, 'POST', '/api/chat', { text });
    assert.strictEqual(r.status, 202);
    return before;
  };
  const answers = async () => (await chat()).messages.filter((m) => !m.mine);
  const waitAnswers = (n, what) => waitFor(async () => (await answers()).length >= n && (await answers()), what);
  const orchCalls = () => stubCalls(world, { orchestrator: true });
  const workersNow = async () => (await chat()).workers;
  const quietOrchestrator = () => orchestratorIdle(srv.port);
  // Nothing running or waiting to run: the orchestrator and every worker are idle.
  const quiet = async () => {
    for (let i = 0; i < 2; i++) {
      await waitFor(async () => { const c = await chat(); return !['running', 'queued'].includes(c.status) && c.workers.every((w) => !['working', 'queued'].includes(w.state)); }, 'quiet', 30000);
      await sleep(300);
    }
  };

  let w1;
  await t.test('1. a task for a repo: a worker opens a PR, and the result comes back to the chat', async () => {
    await say(`please ORCH_START:${REPO}|Add a file MAKE_COMMIT:orch.txt`);
    const a = await waitAnswers(1, 'orchestrator answer');
    assert.match(a[0].text, /Started worker [0-9a-f]{8} on o\/r \(branch ragent\/w-[0-9a-f]{8}\)/);
    w1 = (await workersNow())[0];
    assert.strictEqual(w1.repo, REPO);
    const relayed = await waitAnswers(2, 'the worker result relayed');
    assert.match(relayed[1].text, new RegExp(`^relay: \\[worker ${w1.short} · o/r PR #\\d+ · (idle|done)\\] stub reply: committed orch\\.txt[\\s\\S]*Opened PR #\\d+`));
    const pr = Object.values(gh.state.pulls).find((p) => p.head.ref === w1.branch);
    assert.ok(pr, 'PR opened from the worker branch');
    assert.strictEqual(remoteFile(world, w1.branch, 'orch.txt'), 'content of orch.txt\n');
    assert.deepStrictEqual(Object.keys(gh.state.comments), [], 'nothing posted on GitHub');
    // The chat shows the operator's words and the orchestrator's, not the workers' raw results.
    assert.ok((await chat()).messages.every((m) => !/^\[worker /.test(m.text)));
    // The worker got the task from the orchestrator, without its token.
    const wcall = stubCalls(world).find((c) => /MAKE_COMMIT:orch\.txt/.test(c.prompt) && c.cwd !== path.join(world.ws, '.ragent', 'orchestrator'));
    assert.match(wcall.prompt, /\[orchestrator via orchestrator\]/);
  });

  await t.test('2. a question is answered directly, with no worker', async () => {
    const n = (await answers()).length;
    await say('what is going on?');
    const a = await waitAnswers(n + 1, 'direct answer');
    assert.strictEqual(a[n].text, 'stub reply: answered');
    assert.strictEqual((await workersNow()).length, 1);
    const last = orchCalls().pop();
    assert.match(last.prompt, /CURRENT WORKERS:\n- [0-9a-f]{8} · o\/r PR #\d+ · /);
    assert.ok(last.args.includes('--resume'), 'one session for the orchestrator');
  });

  await t.test('3. a follow-up goes to the existing worker', async () => {
    const n = (await answers()).length;
    await say('ORCH_SEND:CHECK_WIP:orch.txt');
    const a = await waitAnswers(n + 2, 'sent, then relayed');
    assert.match(a[n].text, new RegExp(`Sent to ${w1.short}`));
    assert.match(a[n + 1].text, /relay: \[worker .*\] stub reply: wip orch\.txt present/);
    assert.strictEqual((await workersNow()).length, 1);
  });

  await t.test('4. two tasks run at once, and the orchestrator answers meanwhile', async () => {
    const n = (await answers()).length;
    await say('ORCH_START:-|SLOW CAT:x one\nORCH_START:-|SLOW CAT:x two');
    await waitAnswers(n + 1, 'started both');
    await waitFor(async () => (await workersNow()).filter((w) => w.state === 'working').length === 2, 'both working');
    // Both worker slots are taken, and still the operator gets an answer.
    await say('still there?');
    const a = await waitAnswers(n + 2, 'answer while workers run');
    assert.strictEqual(a[n + 1].text, 'stub reply: answered');
    assert.strictEqual((await workersNow()).filter((w) => w.state === 'working').length, 2, 'answered before the workers finished');
    await waitFor(async () => (await answers()).filter((m) => /relay: .*no repo/.test(m.text)).length >= 2, 'both results', 30000);
    const scratch = (await workersNow()).filter((w) => !w.repo);
    assert.strictEqual(scratch.length, 2);
    for (const w of scratch) assert.ok(fs.existsSync(path.join(world.ws, '.ragent', 'scratch', w.id)), 'a scratch directory of its own');
  });

  await t.test('5. a labeled issue: its worker replies on GitHub, and the orchestrator knows', async () => {
    fs.writeFileSync(path.join(world.home, 'orch-quiet'), '');
    const before = orchCalls().length;
    await webhook(srv.port, 'issues', labeled(700, 'hello from GitHub'));
    await waitFor(() => repliesOn(gh, 700).length === 1, 'reply on #700');
    await waitFor(() => orchCalls().length > before, 'the orchestrator heard of it');
    await waitFor(async () => (await local(srv.port, 'GET', `/api/conversations/${(await chat()).id}`)).status === 404, 'not listed as a conversation');
    const call = orchCalls().pop();
    assert.match(call.prompt.split('--- NEW MESSAGES')[1], /\[worker [0-9a-f]{8} · o\/r#700 · (idle|done)\] stub reply/);
    // It kept that to itself: the [silent] reply is not in the chat.
    await sleep(500);
    assert.ok((await chat()).messages.every((m) => !/nothing worth telling/.test(m.text)));
    fs.rmSync(path.join(world.home, 'orch-quiet'));
  });

  await t.test('the tools: ls, log, stop; and [silent]', async () => {
    const n = (await answers()).length;
    await say('ORCH_LS ORCH_LOG');
    const a = await waitAnswers(n + 1, 'ls and log');
    assert.match(a[n].text, /ls=\[[0-9a-f]{8}  o\/r#700/);
    assert.match(a[n].text, /log=\[[0-9a-f]{8} .*\n[\s\S]*\[worker · /);
    await say('ORCH_STOP ORCH_SILENT');
    await waitFor(async () => (await workersNow()).length === 3, 'one worker stopped');
    await sleep(300);
    assert.strictEqual((await answers()).length, n + 1, 'the [silent] reply is not shown');
    const list = (await local(srv.port, 'GET', '/api/conversations')).body.conversations;
    assert.ok(list.every((c) => c.title !== 'Orchestrator'), 'the orchestrator is not a worker');
    assert.ok(list.some((c) => c.status === 'closed'), 'the stopped one is still listed on the Workers page');
  });

  await t.test('only the orchestrator can use the worker API', async () => {
    assert.strictEqual((await local(srv.port, 'GET', '/api/orch/workers')).status, 403);
    assert.strictEqual((await local(srv.port, 'GET', '/api/orch/workers', null, { 'x-ragent-token': 'guess' })).status, 403);
    const r = await local(srv.port, 'POST', `/api/conversations/${w1.id}/messages`, { text: 'CALL_ORCH' });
    assert.strictEqual(r.status, 202);
    await waitFor(async () => /orch api: 403/.test(JSON.stringify((await local(srv.port, 'GET', `/api/conversations/${w1.id}`)).body.messages.slice(-1))), 'worker refused');
    const last = (await local(srv.port, 'GET', `/api/conversations/${w1.id}`)).body.messages.pop();
    assert.match(last.text, /ragent worker: refused \(ragent: `ragent worker` is for the orchestrator/);
    // And the orchestrator itself can (its env holds the token).
    await quiet();
    const n = (await answers()).length;
    await say('CALL_ORCH');
    const a = await waitAnswers(n + 1, 'orchestrator call');
    assert.match(a[n].text, /orch api: 200/);
  });

  await t.test('a scratch worker has no desk to take over', async () => {
    const scratch = (await workersNow()).find((w) => !w.repo);
    const r = await local(srv.port, 'POST', `/api/local/conversations/${scratch.id}/take`);
    assert.strictEqual(r.status, 409);
  });

  await t.test('6. not logged in: the chat says so, once', async () => {
    await quiet();
    fs.writeFileSync(path.join(world.home, 'logged-out'), '');
    const n = (await answers()).length;
    const before = orchCalls().length;
    await say('hello?');
    const a = await waitAnswers(n + 1, 'the notice');
    assert.ok(a[n].notice);
    assert.match(a[n].text, /not logged in[\s\S]*run `claude`/);
    await sleep(1500);
    assert.strictEqual(orchCalls().length, before + 1, 'no retry loop');
    assert.strictEqual((await chat()).status, 'failed');
    await say('anyone?');
    await waitFor(() => orchCalls().length === before + 2, 'tried again on the new message');
    await sleep(500);
    assert.strictEqual((await answers()).length, n + 1, 'the same notice is not repeated');
    fs.rmSync(path.join(world.home, 'logged-out'));
    await say('and now?');
    const b = await waitAnswers(n + 2, 'answered after logging in');
    assert.strictEqual(b[n + 1].text, 'stub reply: answered');
    assert.match(orchCalls().pop().prompt.split('--- NEW MESSAGES')[1], /hello\?[\s\S]*anyone\?[\s\S]*and now\?/, 'nothing said meanwhile is lost');
  });

  await t.test('review: a failed orchestrator turn keeps workers\' results and tries again', async () => {
    await quiet();
    const n = (await answers()).length;
    await say('ORCH_START:-|SLOW CAT:y quick look');
    await waitAnswers(n + 1, 'started');
    await quietOrchestrator();
    fs.writeFileSync(path.join(world.home, 'orch-fail-once'), '');
    // The worker's result reaches the orchestrator, whose turn fails once.
    const a = await waitAnswers(n + 3, 'the notice, then the relay after the retry');
    assert.match(a[n + 1].text, /could not process that[\s\S]*Trying again shortly/);
    assert.match(a[n + 2].text, /^relay: \[worker [0-9a-f]{8} · no repo · idle\] stub reply: y=\[\]/);
  });

  await t.test('review: workers only on known, reachable repositories', async () => {
    await quiet();
    const n = (await answers()).length;
    await say('ORCH_START:x/y|do things\nORCH_START:o/gone|do things');
    const a = await waitAnswers(n + 1, 'refused');
    assert.match(a[n].text, /ERR ragent: x\/y is not one of the repositories Ragent works on \(o\/gone, o\/r\)/);
    assert.match(a[n].text, /ERR ragent: cannot reach o\/gone on GitHub \(HTTP 404\)/);
    assert.ok((await workersNow()).every((w) => w.repo !== 'x/y' && w.repo !== 'o/gone'));
  });

  await t.test('review: a failed worker reads as failed; a scratch worker opens no issues', async () => {
    await quiet();
    const n = (await answers()).length;
    await say('ORCH_START:-|FAIL now\nORCH_START:-|OPEN_ISSUE:nowhere please');
    await waitFor(async () => (await answers()).slice(n).filter((m) => /^relay: /.test(m.text)).length >= 2, 'both results', 30000);
    const relays = (await answers()).slice(n).filter((m) => /^relay: /.test(m.text)).map((m) => m.text).join('\n');
    assert.match(relays, /· no repo · failed\] ⚠️ This turn failed/);
    assert.match(relays, /Not opened: this work is not about a repository/);
    assert.strictEqual(gh.state.issues.length, 0);
    const scratchCall = stubCalls(world).find((c) => /OPEN_ISSUE:nowhere/.test(c.prompt));
    assert.doesNotMatch(scratchCall.prompt, /ragent:open-issue/);
    const failed = (await workersNow()).find((w) => /FAIL now/.test(w.title));
    assert.strictEqual(failed.state, 'failed');
  });

  await t.test('review: no endless directing of workers without the operator', async () => {
    await quiet();
    const n = (await answers()).length;
    await say('ORCH_START:-|one\nORCH_START:-|two\nORCH_SEND:three\nORCH_SEND:four');
    const a = await waitAnswers(n + 1, 'answer');
    assert.strictEqual((a[n].text.match(/Started worker|Sent to/g) || []).length, 3);
    assert.match(a[n].text, /ERR ragent: 3 worker actions since the operator last wrote: tell the operator/);
    await quiet();
    // Writing in the chat resets the count.
    const m = (await answers()).length;
    await say('ORCH_SEND:five');
    const b = await waitAnswers(m + 1, 'answer');
    assert.match(b[m].text, /Sent to/);
  });

  await t.test('review: a session grown past the context starts over with the recent history', async () => {
    await quiet();
    const before = orchCalls().length;
    fs.writeFileSync(path.join(world.home, 'too-long'), '');
    const n = (await answers()).length;
    await say('long time no see');
    const a = await waitAnswers(n + 1, 'answer');
    fs.rmSync(path.join(world.home, 'too-long'));
    assert.strictEqual(a[n].text, 'stub reply: answered');
    const calls = orchCalls().slice(before);
    assert.ok(calls[0].args.includes('--resume'));
    assert.ok(calls[1].args.includes('--session-id'), 'a new session');
    assert.match(calls[1].prompt, /EARLIER IN THIS CONVERSATION[\s\S]*still there\?[\s\S]*--- NEW MESSAGES ---\n[\s\S]*long time no see/);
    assert.match(calls[1].prompt, /git -C <clone> show origin\/main:<path>/);
  });

  await t.test('titles: the orchestrator names a worker and its PR; long tasks are cut at a word', async () => {
    await quiet();
    const n = (await answers()).length;
    await say(`ORCH_START_T:${REPO}|Add a greeting file|Please add a greeting file MAKE_COMMIT:greet.txt so that visitors are welcomed warmly and politely`);
    await waitAnswers(n + 2, 'started, then relayed');
    const w = (await workersNow()).find((x) => x.title === 'Add a greeting file');
    assert.ok(w, 'the worker carries the title');
    const pr = Object.values(gh.state.pulls).find((p) => p.head.ref === w.branch);
    assert.strictEqual(pr.title, 'Add a greeting file');
    assert.match(pr.body, /^Task: "Add a greeting file"/, 'the title only: task text can hold what should not go public');
    const wcall = stubCalls(world).filter((c) => /MAKE_COMMIT:greet\.txt/.test(c.prompt)).pop();
    assert.match(wcall.prompt, /Write it in the language of the messages you are answering/);
    assert.match(wcall.prompt, /keep that in the project notes/);
    assert.doesNotMatch(wcall.prompt, /desk\.json/);
    await quiet();
    const m = (await answers()).length;
    await say('ORCH_START:-|Look into the flaky integration tests of the payment service and write down what you find, with the exact failing assertions');
    await waitAnswers(m + 1, 'started');
    const long = (await workersNow()).find((x) => /^Look into/.test(x.title));
    assert.strictEqual(long.title, 'Look into the flaky integration tests of the payment service and write…');
  });
});

// ── Closing the loop on the PRs workers open (docs/design/closed-loop.md) ──
test('the PRs workers open are followed until merged', async (t) => {
  const gh = await mockGithub();
  const world = makeWorld();
  fs.mkdirSync(path.join(world.ws, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(world.ws, 'agents', 'agents.json'), JSON.stringify({ [REPO]: {} }));
  const bare = (...a) => { try { return execFileSync('git', ['-C', world.bare, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (_) { return null; } };
  gh.state.shaOf = (branch) => bare('rev-parse', `refs/heads/${branch}`) || undefined;
  // CI by the files in the commit: `ci-fail` fails until a fix-* file is
  // there; `ci-always` always fails. The log asks for the "fix" the stub makes.
  gh.state.logs = {};
  let job = 7000;
  gh.state.checksFor = (sha) => {
    const files = (bare('ls-tree', '--name-only', sha) || '').split('\n');
    if (files.includes('ci-hidden')) return null; // the token may not read checks
    if (files.includes('ci-none')) return []; // a repository without CI
    if (files.includes('ci-dup')) {
      return [{ id: 4, name: 'test', status: 'completed', conclusion: 'cancelled', app: { slug: 'github-actions' } },
        { id: 5, name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }];
    }
    if (files.includes('ci-flaky')) {
      // Fails until someone re-runs it (the same commit).
      if (flakyPassed[sha]) return [{ id: 6, name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'other' } }];
      return [{ id: 70 + (flakyRuns[sha] || 0), name: 'test', status: 'completed', conclusion: 'failure', app: { slug: 'other' }, output: { title: 'flaky timeout' } }];
    }
    if (files.includes('ci-late')) {
      // A fast check passes first; the real one shows up later and fails.
      lateSeen[sha] = lateSeen[sha] || Date.now();
      const lint = { id: 2, name: 'lint', status: 'completed', conclusion: 'success', app: { slug: 'other' } };
      return Date.now() - lateSeen[sha] < 1500 ? [lint] : [lint, { id: 3, name: 'test', status: 'completed', conclusion: 'failure', app: { slug: 'other' }, output: { title: 'late failure' } }];
    }
    const fails = files.includes('ci-always') || (files.includes('ci-fail') && !files.some((f) => f.startsWith('fix-')));
    if (!fails) return [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }];
    const id = job++;
    gh.state.logs[id] = `step 1 ok\nnpm test\nAssertionError: boom MAKE_COMMIT:fix-${sha.slice(0, 7)}.txt\n`;
    return [{ id, name: 'test', status: 'completed', conclusion: 'failure', details_url: `https://ci/${id}`, output: { title: '1 test failed' }, app: { slug: 'github-actions' } }];
  };
  const lateSeen = {};
  const flakyPassed = {};
  const flakyRuns = {};
  gh.state.reviews = {};
  gh.state.reviewComments = {};
  const srv = await bootServer(world, gh, { RAGENT_PR_POLL_SEC: '1', RAGENT_CI_SETTLE_SEC: '2', RAGENT_NO_CI_WAIT_SEC: '4', RAGENT_CI_FIX_MAX: '2', RAGENT_PR_COMMENT_MAX: '3', RAGENT_CONCURRENCY: '2', RAGENT_ORCH_MAX_ACTIONS: '10' });
  t.after(async () => { await srv.kill(); gh.server.close(); });

  const chat = async () => (await local(srv.port, 'GET', '/api/chat')).body;
  const answers = async () => (await chat()).messages.filter((m) => !m.mine);
  const say = (text) => local(srv.port, 'POST', '/api/chat', { text });
  const byTitle = async (title) => (await chat()).workers.find((w) => w.title === title)
    || (await local(srv.port, 'GET', '/api/conversations')).body.conversations.find((c) => c.title === title);
  const msgsOf = async (id) => (await local(srv.port, 'GET', `/api/conversations/${id}`)).body.messages;
  const relayed = async (re) => (await answers()).some((m) => re.test(m.text));
  // The operator clicks the merge button of PR #n's open request.
  const cardFor = async (n) => (await chat()).messages.filter((m) => m.merge && m.merge.pr === n).pop();
  const confirmMerge = async (n, action = 'merge') => {
    const card = await waitFor(async () => { const c = await cardFor(n); return c && c.merge.state === 'pending' && c; }, `merge request for #${n}`);
    return local(srv.port, 'POST', `/api/chat/merges/${card.merge.id}`, { action });
  };
  const start = async (title, task) => {
    await say(`ORCH_START_T:${REPO}|${title}|${task}`);
    return waitFor(async () => { const w = await byTitle(title); return w && w.pr && w; }, `${title}: PR opened`);
  };

  let a, b, c;
  await t.test('1. CI fails: the worker gets the log, fixes it, and the orchestrator hears it passed', async () => {
    a = await start('CI A', 'MAKE_COMMIT:ci-fail');
    await waitFor(async () => (await msgsOf(a.id)).some((m) => m.channel === 'ragent' && /CI failed on PR #\d+/.test(m.text)), 'CI failure sent to the worker');
    const msg = (await msgsOf(a.id)).find((m) => m.channel === 'ragent');
    assert.match(msg.text, /test \(https:\/\/ci\/\d+\)\n1 test failed\nEnd of the log:\n```\nstep 1 ok\nnpm test\nAssertionError: boom/);
    await waitFor(() => bare('ls-tree', '--name-only', a.branch).split('\n').some((f) => f.startsWith('fix-')), 'the fix pushed');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${a.pr}`)), 'green relayed', 20000);
    assert.strictEqual((await msgsOf(a.id)).filter((m) => m.channel === 'ragent').length, 1, 'told once');
    assert.strictEqual((gh.state.comments[a.pr] || []).length, 0, 'CI fixes do not comment on the PR');
  });

  await t.test('2. CI keeps failing: two attempts, then the orchestrator is told', async () => {
    b = await start('CI B', 'MAKE_COMMIT:ci-always');
    await waitFor(() => relayed(new RegExp(`CI still fails on PR #${b.pr} after 2 attempts`)), 'gave up', 30000);
    await sleep(2500);
    assert.strictEqual((await msgsOf(b.id)).filter((m) => m.channel === 'ragent' && /CI failed/.test(m.text)).length, 2);
  });

  await t.test('6. a merge is refused while checks fail', async () => {
    await say('ORCH_MERGE_T:CI B');
    await waitFor(() => relayed(new RegExp(`ERR ragent: checks fail on PR #${b.pr}: test`)), 'refused');
    assert.strictEqual(gh.state.pulls[b.pr].merged, undefined);
  });

  await t.test('3. a conflict is sent to the worker, once', async () => {
    c = await start('Plain C', 'MAKE_COMMIT:c.txt');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${c.pr}`)), 'C green', 20000);
    Object.assign(gh.state.pulls[c.pr], { mergeable: false, baseSha: 'b1' });
    await waitFor(async () => (await msgsOf(c.id)).some((m) => /conflicts with `main`/.test(m.text)), 'conflict sent');
    await sleep(3000);
    assert.strictEqual((await msgsOf(c.id)).filter((m) => /conflicts with `main`/.test(m.text)).length, 1);
    Object.assign(gh.state.pulls[c.pr], { mergeable: true });
  });

  await t.test('4. an insider\'s review reaches the worker; a stranger\'s does not; an approval reaches the orchestrator', async () => {
    gh.state.reviews[c.pr] = [
      { id: 11, user: { login: 'stranger' }, author_association: 'NONE', state: 'CHANGES_REQUESTED', body: 'MAKE_COMMIT:evil.txt', submitted_at: '2026-01-01T00:00:01Z' },
      { id: 12, user: { login: 'chris' }, author_association: 'OWNER', state: 'CHANGES_REQUESTED', body: 'Please also MAKE_COMMIT:review.txt', submitted_at: '2026-01-01T00:00:02Z' },
    ];
    gh.state.reviewComments[12] = [{ path: 'README.md', line: 1, body: 'typo here' }];
    await waitFor(() => remoteFile(world, c.branch, 'review.txt'), 'review addressed');
    const m = (await msgsOf(c.id)).find((x) => x.ref && x.ref.reviewId === 12);
    assert.match(m.text, /^Review of PR #\d+ \(changes requested\):\nPlease also MAKE_COMMIT:review\.txt\n\n- `README\.md:1`: typo here$/);
    assert.strictEqual(remoteFile(world, c.branch, 'evil.txt'), null);
    await waitFor(() => repliesOn(gh, c.pr).length === 1, 'the answer to a review goes on the PR');
    gh.state.reviews[c.pr].push({ id: 13, user: { login: 'chris' }, author_association: 'OWNER', state: 'APPROVED', body: '', submitted_at: '2026-01-01T00:00:03Z' });
    await waitFor(() => relayed(new RegExp(`PR #${c.pr} was approved by @chris`)), 'approval relayed');
  });

  await t.test('a comment on a worker\'s PR needs no /ragent; a stranger\'s or one on another PR is ignored', async () => {
    const comment = (n, body, assoc) => ({
      action: 'created', repository,
      issue: { number: n, title: 'x', body: '', user: { login: 'chris' }, pull_request: {} },
      comment: { id: commentSeq++, body, author_association: assoc, user: { login: assoc === 'OWNER' ? 'chris' : 'someone' } },
    });
    await webhook(srv.port, 'issue_comment', comment(c.pr, 'MAKE_COMMIT:stranger.txt', 'NONE'));
    await webhook(srv.port, 'issue_comment', comment(999, 'MAKE_COMMIT:other.txt', 'OWNER'));
    await webhook(srv.port, 'issue_comment', comment(c.pr, 'and MAKE_COMMIT:comment.txt please', 'OWNER'));
    await waitFor(() => remoteFile(world, c.branch, 'comment.txt'), 'comment addressed');
    assert.strictEqual(remoteFile(world, c.branch, 'stranger.txt'), null);
    assert.strictEqual(index(world)[`pr:${REPO}#999`], undefined);
  });

  await t.test('5. "merge it": the orchestrator merges; a PR merged on GitHub closes its worker too', async () => {
    await say('ORCH_MERGE_T:CI A');
    await waitFor(() => relayed(new RegExp(`Asked the operator to merge PR #${a.pr} \\(worker ${a.id.slice(0, 8)}\\)`)), 'asked');
    assert.strictEqual(gh.state.pulls[a.pr].merged, undefined, 'nothing merged before the click');
    const r = await confirmMerge(a.pr);
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await cardFor(a.pr)).merge.state, 'merged');
    await waitFor(() => relayed(new RegExp(`PR #${a.pr} was merged \\(the operator confirmed\\)`)), 'the orchestrator hears it');
    assert.deepStrictEqual([gh.state.pulls[a.pr].merged, gh.state.pulls[a.pr].mergeMethod], [true, 'squash']);
    assert.strictEqual(meta(world, a.id).status, 'closed');
    // Merged on GitHub by someone.
    Object.assign(gh.state.pulls[c.pr], { state: 'closed', merged: true });
    await waitFor(() => relayed(new RegExp(`PR #${c.pr} was merged\\.`)), 'merge noticed');
    assert.deepStrictEqual([meta(world, c.id).status, meta(world, c.id).stage], ['closed', 'done']);
  });

  await t.test('review: a PR that carries on after its merge is not closed again', async () => {
    // The repo is busy, so C's follow-up waits in the queue, idle, while its old PR is merged.
    await say(`ORCH_START_T:${REPO}|Busy|SLOW MAKE_COMMIT:busy.txt\nORCH_SEND_T:Plain C|MAKE_COMMIT:after.txt`);
    await waitFor(async () => { const m = meta(world, c.id); return m.branch !== c.branch && remoteFile(world, m.branch, 'after.txt'); }, 'new work on a fresh branch', 20000);
    await sleep(2500);
    assert.notStrictEqual(meta(world, c.id).status, 'closed');
    assert.strictEqual((await answers()).filter((m) => new RegExp(`PR #${c.pr} was merged\\.`).test(m.text)).length, 1, 'told once');
  });

  await t.test('review: CI counts as passed only once it settles; unreadable checks conclude nothing', async () => {
    const late = await start('Late CI', 'MAKE_COMMIT:ci-late');
    await waitFor(async () => (await msgsOf(late.id)).some((m) => /CI failed on PR #\d+ .*: test/.test(m.text)), 'the late failure reaches the worker', 20000);
    assert.ok(!(await relayed(new RegExp(`All checks passed on PR #${late.pr}`))));
    const hidden = await start('Hidden CI', 'MAKE_COMMIT:ci-hidden');
    await sleep(3000);
    assert.ok(!(await relayed(new RegExp(`All checks passed on PR #${hidden.pr}`))));
    await say('ORCH_MERGE_T:Hidden CI');
    await waitFor(() => relayed(new RegExp(`ERR ragent: cannot read the checks of PR #${hidden.pr}`)), 'merge refused');
    assert.strictEqual(gh.state.pulls[hidden.pr].merged, undefined);
  });

  await t.test('review: the operator speaking through the orchestrator lets CI fixes start over', async () => {
    await say('ORCH_SEND_T:CI B|please try once more MAKE_COMMIT:retry.txt');
    await waitFor(async () => (await msgsOf(b.id)).filter((m) => m.channel === 'ragent' && /CI failed/.test(m.text)).length === 3, 'a third CI message', 20000);
  });

  await t.test('review: a review submitted after a later-numbered one still arrives; no comment revives a closed worker', async () => {
    const late = await byTitle('Late CI');
    gh.state.reviews[late.pr] = [{ id: 40, user: { login: 'chris' }, author_association: 'OWNER', state: 'COMMENTED', body: 'first', submitted_at: '2026-01-01T00:00:01Z' }];
    await waitFor(async () => (await msgsOf(late.id)).some((m) => m.ref && m.ref.reviewId === 40), 'review 40');
    gh.state.reviews[late.pr].push({ id: 35, user: { login: 'chris' }, author_association: 'OWNER', state: 'CHANGES_REQUESTED', body: 'MAKE_COMMIT:late-review.txt', submitted_at: '2026-01-01T00:00:09Z' });
    await waitFor(() => remoteFile(world, late.branch, 'late-review.txt'), 'review 35 addressed');
    // A's PR is merged and its worker closed: a thank-you comment wakes nothing.
    const before = (await msgsOf(a.id)).length;
    await webhook(srv.port, 'issue_comment', { action: 'created', repository, issue: { number: a.pr, title: 'x', body: '', user: { login: 'chris' }, pull_request: {} }, comment: { id: commentSeq++, body: 'thanks!', author_association: 'OWNER', user: { login: 'chris' } } });
    await sleep(1500);
    assert.strictEqual((await msgsOf(a.id)).length, before);
    assert.strictEqual(meta(world, a.id).status, 'closed');
  });

  await t.test('review: only Ragent\'s own PRs can be merged', async () => {
    gh.state.pulls[950] = { number: 950, title: 'Human PR', state: 'open', head: { ref: 'feature-x', repo: { full_name: REPO } }, base: { ref: 'main' } };
    await webhook(srv.port, 'issue_comment', ragentComment(950, 'hello', { pr: true }));
    await waitFor(() => index(world)[`pr:${REPO}#950`], 'conversation on the human PR');
    await say('ORCH_MERGE_T:Thing 950');
    await waitFor(() => relayed(/ERR ragent: PR #950 is not one Ragent opened/), 'refused');
    assert.strictEqual(gh.state.pulls[950].merged, undefined);
  });

  await t.test('review (2): no merge before CI has spoken or while the worker works', async () => {
    const w = await start('No CI', 'MAKE_COMMIT:ci-none');
    await say('ORCH_MERGE_T:No CI');
    await waitFor(() => relayed(new RegExp(`ERR ragent: no checks have reported on PR #${w.pr} yet`)), 'too early');
    await say('ORCH_SEND_T:No CI|SLOW MAKE_COMMIT:more.txt');
    await waitFor(async () => (await byTitle('No CI')).state === 'working', 'working');
    await say('ORCH_MERGE_T:No CI');
    await waitFor(() => relayed(new RegExp(`ERR ragent: the worker is still working on PR #${w.pr}`)), 'busy');
    await waitFor(async () => !['working', 'queued'].includes((await byTitle('No CI')).state), 'done', 20000);
    await sleep(5000);
    await say('ORCH_MERGE_T:No CI');
    await waitFor(() => relayed(new RegExp(`Asked the operator to merge PR #${w.pr}`)), 'asked');
    assert.strictEqual((await confirmMerge(w.pr)).status, 200);
    assert.strictEqual(gh.state.pulls[w.pr].merged, true);
    assert.strictEqual(remoteFile(world, w.branch, 'more.txt'), 'content of more.txt\n');
  });

  await t.test('review (2): a cancelled duplicate is no failure; a re-run that passes is reported', async () => {
    const dup = await start('Dup CI', 'MAKE_COMMIT:ci-dup');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${dup.pr}`)), 'dup green', 20000);
    assert.strictEqual((await msgsOf(dup.id)).filter((m) => m.channel === 'ragent').length, 0);
    const flaky = await start('Flaky CI', 'MAKE_COMMIT:ci-flaky');
    await waitFor(async () => (await msgsOf(flaky.id)).some((m) => /CI failed on PR #\d+ .*: test/.test(m.text)), 'failure sent');
    flakyPassed[gh.state.shaOf(flaky.branch)] = true; // someone re-ran it
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${flaky.pr}`)), 'green after the re-run', 20000);
  });

  await t.test('review (2): a person\'s PR from a ragent/ branch is not Ragent\'s', async () => {
    execFileSync('git', ['-C', world.bare, 'branch', 'ragent/try-x', 'main']);
    gh.state.pulls[951] = { number: 951, title: 'Human try', state: 'open', head: { ref: 'ragent/try-x', repo: { full_name: REPO } }, base: { ref: 'main' } };
    await webhook(srv.port, 'issue_comment', ragentComment(951, 'hello', { pr: true }));
    await waitFor(() => index(world)[`pr:${REPO}#951`], 'conversation on the human PR');
    await say('ORCH_MERGE_T:Thing 951');
    await waitFor(() => relayed(/ERR ragent: PR #951 is not one Ragent opened/), 'refused');
  });

  await t.test('review (3): other bots\' commands do not reach the worker', async () => {
    const dup = await byTitle('Dup CI');
    const before = (await msgsOf(dup.id)).length;
    const comment = (body, login) => ({ action: 'created', repository, issue: { number: dup.pr, title: 'x', body: '', user: { login: 'chris' }, pull_request: {} }, comment: { id: commentSeq++, body, author_association: 'OWNER', user: { login } } });
    await webhook(srv.port, 'issue_comment', comment('/probe rerun MAKE_COMMIT:probe.txt', 'chris'));
    await sleep(2000);
    assert.strictEqual((await msgsOf(dup.id)).length, before);
  });

  await t.test('review (3): no merge while a person holds the work, nor of a PR the worker moved on from', async () => {
    const dup = await byTitle('Dup CI');
    assert.strictEqual((await local(srv.port, 'POST', `/api/local/conversations/${dup.id}/take`)).status, 200);
    await say('ORCH_MERGE_T:Dup CI');
    await waitFor(() => relayed(new RegExp(`ERR ragent: a person has taken PR #${dup.pr}'s work over`)), 'refused while taken');
    assert.strictEqual((await local(srv.port, 'POST', `/api/local/conversations/${dup.id}/release`, {})).status, 200);
    const cNow = meta(world, c.id);
    assert.notStrictEqual(cNow.prNumber, c.pr);
    await say(`ORCH_MERGE:${REPO}#${c.pr}`);
    await waitFor(() => relayed(new RegExp(`ERR ragent: PR #${c.pr} is no longer this worker's PR \\(it is on PR #${cNow.prNumber} now\\)`)), 'refused: moved on');
    assert.strictEqual(gh.state.pulls[cNow.prNumber].merged, undefined);
  });

  await t.test('review (3): a re-run that fails after passing reaches the worker', async () => {
    const flaky = await byTitle('Flaky CI');
    const sha = gh.state.shaOf(flaky.branch);
    const count = async () => (await msgsOf(flaky.id)).filter((m) => /CI failed/.test(m.text)).length;
    const before = await count();
    flakyPassed[sha] = false; flakyRuns[sha] = 1; // re-run, and it failed this time
    await waitFor(async () => (await count()) === before + 1, 'failure after passing', 30000);
  });

  await t.test('review (3): a PR closed and reopened is followed again, without webhooks', async () => {
    const dup = await byTitle('Dup CI');
    Object.assign(gh.state.pulls[dup.pr], { state: 'closed' });
    await waitFor(() => relayed(new RegExp(`PR #${dup.pr} was closed without merging`)), 'closed noticed');
    Object.assign(gh.state.pulls[dup.pr], { state: 'open' });
    await waitFor(() => meta(world, dup.id).status !== 'closed', 'reopened', 25000);
  });

  await t.test('review (4): a PR from before the watcher: its past is taken note of, not acted on', async () => {
    // An issue whose PR was already open (linked, not opened, by Ragent), red CI and an old review.
    execFileSync('git', ['-C', world.bare, 'branch', 'ragent/issue-77', 'main']);
    gh.state.pulls[960] = { number: 960, title: 'Old', state: 'open', head: { ref: 'ragent/issue-77', repo: { full_name: REPO } }, base: { ref: 'main' } };
    gh.state.reviews[960] = [{ id: 90, user: { login: 'chris' }, author_association: 'OWNER', state: 'CHANGES_REQUESTED', body: 'old MAKE_COMMIT:old-review.txt', submitted_at: '2025-01-01T00:00:00Z' }];
    // As before PR watching: /ragent on the PR joins it to its issue's conversation.
    await webhook(srv.port, 'issue_comment', ragentComment(960, 'MAKE_COMMIT:ci-fail', { pr: true }));
    await waitFor(() => index(world)[`issue:${REPO}#77`] && meta(world, index(world)[`issue:${REPO}#77`]).prNumber === 960, 'linked to PR #960');
    await waitFor(() => remoteFile(world, 'ragent/issue-77', 'ci-fail'), 'pushed');
    const id = index(world)[`issue:${REPO}#77`];
    assert.strictEqual(meta(world, id).prAt, undefined, 'linked, not opened');
    await waitFor(() => meta(world, id).prWatch, 'looked at');
    await sleep(3000);
    const msgs = await msgsOf(id);
    assert.strictEqual(msgs.filter((m) => m.channel === 'ragent').length, 0, 'no CI fix for how things stood');
    assert.ok(!msgs.some((m) => m.ref && m.ref.reviewId === 90), 'old review is history');
    // A review after that first look is new.
    gh.state.reviews[960].push({ id: 91, user: { login: 'chris' }, author_association: 'OWNER', state: 'COMMENTED', body: 'new one', submitted_at: '2026-06-01T00:00:00Z' });
    await waitFor(async () => (await msgsOf(id)).some((m) => m.ref && m.ref.reviewId === 91), 'new review delivered');
    // Named by its issue, the worker can be asked to merge (refused here for its red CI, not for the name).
    await say(`ORCH_MERGE:${REPO}#77`);
    await waitFor(() => relayed(/ERR ragent: checks fail on PR #960: test/), 'refused for CI');
  });

  await t.test('review (4): a merge that closes the issue first is still reported', async () => {
    const id = index(world)[`issue:${REPO}#77`];
    await webhook(srv.port, 'issues', { action: 'closed', repository, issue: { number: 77, title: 'Issue 77', body: '', user: { login: 'chris' } } });
    await waitFor(() => meta(world, id).status === 'closed', 'closed by the issue');
    Object.assign(gh.state.pulls[960], { state: 'closed', merged: true });
    await waitFor(() => relayed(/PR #960 was merged\./), 'merge reported', 20000);
  });

  await t.test('review (5): a merge whose answer is lost is still a merge', async () => {
    const w = await start('Lost answer', 'MAKE_COMMIT:lost.txt');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${w.pr}`)), 'green', 20000);
    gh.state.dropMergeResponse = true;
    await say('ORCH_MERGE_T:Lost answer');
    assert.strictEqual((await confirmMerge(w.pr)).status, 200);
    assert.strictEqual((await cardFor(w.pr)).merge.state, 'merged');
    assert.strictEqual(meta(world, w.id).status, 'closed');
  });

  await t.test('review (5): a PR merged while its worker works: the new work gets its own PR, followed', async () => {
    const w = await start('Merged midway', 'MAKE_COMMIT:mid.txt');
    await say('ORCH_SEND_T:Merged midway|SLOW MAKE_COMMIT:mid2.txt');
    await waitFor(async () => (await byTitle('Merged midway')).state === 'working', 'working');
    Object.assign(gh.state.pulls[w.pr], { state: 'closed', merged: true });
    await waitFor(() => relayed(new RegExp(`PR #${w.pr} was merged\\.`)), 'merge reported');
    await waitFor(() => meta(world, w.id).prNumber !== w.pr, 'a new PR', 20000);
    const m = meta(world, w.id);
    assert.notStrictEqual(m.status, 'closed', 'still followed');
    assert.strictEqual(remoteFile(world, m.branch, 'mid2.txt'), 'content of mid2.txt\n');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${m.prNumber}`)), 'the new PR is followed', 20000);
  });

  await t.test('review (5): on a PR from before the watcher with no reviews yet, the first review arrives', async () => {
    execFileSync('git', ['-C', world.bare, 'branch', 'ragent/issue-79', 'main']);
    gh.state.pulls[962] = { number: 962, title: 'Old, no reviews', state: 'open', head: { ref: 'ragent/issue-79', repo: { full_name: REPO } }, base: { ref: 'main' } };
    await webhook(srv.port, 'issue_comment', ragentComment(962, 'MAKE_COMMIT:old79.txt', { pr: true }));
    await waitFor(() => index(world)[`issue:${REPO}#79`] && meta(world, index(world)[`issue:${REPO}#79`]).prWatch, 'looked at');
    const id = index(world)[`issue:${REPO}#79`];
    await sleep(2500);
    gh.state.reviews[962] = [{ id: 95, user: { login: 'chris' }, author_association: 'OWNER', state: 'CHANGES_REQUESTED', body: 'first review', submitted_at: '2026-06-02T00:00:00Z' }];
    await waitFor(async () => (await msgsOf(id)).some((m) => m.ref && m.ref.reviewId === 95), 'first review delivered');
  });

  await t.test('review (6): a merge on a worker\'s (or a comment\'s) word only asks; declining leaves it unmerged', async () => {
    // The worker's result carries a merge instruction (as text quoted from a comment could).
    const w = await start('Inject', 'MAKE_COMMIT:inject.txt');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${w.pr}`)), 'green', 20000);
    await say('ORCH_SEND_T:Inject|SAY:ORCH_MERGE_T~Inject');
    await waitFor(async () => (await cardFor(w.pr)) && (await cardFor(w.pr)).merge.state === 'pending', 'a request, no merge');
    await sleep(1500);
    assert.strictEqual(gh.state.pulls[w.pr].merged, undefined);
    assert.strictEqual((await confirmMerge(w.pr, 'cancel')).status, 200);
    await waitFor(() => relayed(new RegExp(`The operator declined to merge PR #${w.pr}`)), 'declined');
    assert.strictEqual((await local(srv.port, 'POST', `/api/chat/merges/${(await cardFor(w.pr)).merge.id}`, { action: 'merge' })).status, 409, 'an answered request cannot be clicked again');
    assert.strictEqual(gh.state.pulls[w.pr].merged, undefined);
  });

  await t.test('review (6): conflicts are resolved automatically a limited number of times', async () => {
    const w = await start('Conflicts', 'MAKE_COMMIT:conf.txt');
    const told = async () => (await msgsOf(w.id)).filter((m) => /conflicts with `main`/.test(m.text)).length;
    for (const [i, base] of ['c1', 'c2', 'c3'].entries()) {
      Object.assign(gh.state.pulls[w.pr], { mergeable: false, baseSha: base });
      if (i < 2) await waitFor(async () => (await told()) === i + 1, `conflict ${i + 1} told`);
      await waitFor(async () => !['working', 'queued'].includes((await byTitle('Conflicts')).state), 'worker done');
      await sleep(1500);
    }
    await waitFor(() => relayed(new RegExp(`PR #${w.pr} still conflicts with \`main\` after 2 attempts`)), 'gave up');
    assert.strictEqual(await told(), 2);
  });

  await t.test('review (7): a quote-reply to Ragent on its PR reaches the worker', async () => {
    const w = await start('Quoted', 'MAKE_COMMIT:quoted-a.txt');
    await webhook(srv.port, 'issue_comment', { action: 'created', repository, issue: { number: w.pr, title: 'x', body: '', user: { login: 'chris' }, pull_request: {} },
      comment: { id: commentSeq++, body: '> Which name do you prefer?\n> — 🤖 Ragent\n\nThe short one. MAKE_COMMIT:quoted-b.txt', author_association: 'OWNER', user: { login: 'chris' } } });
    await waitFor(() => remoteFile(world, w.branch, 'quoted-b.txt'), 'answered');
  });

  await t.test('review (9): a request asked about one commit does not merge a newer one', async () => {
    const w = await byTitle('Quoted');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${w.pr}`)), 'green', 20000);
    await say('ORCH_MERGE_T:Quoted');
    await waitFor(async () => (await cardFor(w.pr)) && (await cardFor(w.pr)).merge.state === 'pending', 'asked');
    // New work lands before the click.
    await say('ORCH_SEND_T:Quoted|MAKE_COMMIT:later.txt');
    await waitFor(() => remoteFile(world, w.branch, 'later.txt'), 'pushed');
    await waitFor(async () => !['working', 'queued'].includes((await byTitle('Quoted')).state), 'idle');
    const r = await confirmMerge(w.pr);
    assert.strictEqual(r.status, 409);
    assert.match(r.body.error, /has new commits since you were asked/);
    assert.strictEqual(gh.state.pulls[w.pr].merged, undefined);
  });

  await t.test('review (8): no checks at all: the PR is reported ready; an idle PR is not rewritten every poll', async () => {
    const w = await start('No CI 2', 'MAKE_COMMIT:ci-none');
    await waitFor(() => relayed(new RegExp(`PR #${w.pr} has no checks .*; as far as CI goes it is ready`)), 'ready without CI', 20000);
    const at = meta(world, w.id).updatedAt;
    await sleep(3500);
    assert.strictEqual(meta(world, w.id).updatedAt, at, 'nothing changed, nothing written');
  });

  await t.test('review (8): a stopped worker stays stopped when its PR is closed and reopened', async () => {
    const w = await byTitle('No CI 2');
    const metaPath = path.join(world.ws, '.ragent', 'conversations', w.id, 'meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaPath, 'utf8')), status: 'closed' })); // stopped
    Object.assign(gh.state.pulls[w.pr], { state: 'closed' });
    await waitFor(() => (meta(world, w.id).prWatch || {}).ended === w.pr, 'end seen');
    Object.assign(gh.state.pulls[w.pr], { state: 'open' });
    await webhook(srv.port, 'pull_request', { action: 'reopened', repository, pull_request: { number: w.pr } });
    await sleep(12000); // past the webhook's look and ten polling rounds
    assert.strictEqual(meta(world, w.id).status, 'closed');
  });

  await t.test('found with real Claude: passing checks on a conflicting PR are not reported as ready', async () => {
    const w = await start('Green but conflicting', 'MAKE_COMMIT:gc.txt');
    Object.assign(gh.state.pulls[w.pr], { mergeable: false, baseSha: 'gc1' });
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${w.pr} \\(commit [0-9a-f]{8}\\), but it conflicts with \`main\``)), 'passed, with the conflict', 20000);
  });

  await t.test('review (9): bots are not heard on a worker\'s PR, and comments without /ragent reach it a limited number of times', async () => {
    const w = await start('Chatty', 'MAKE_COMMIT:chatty.txt');
    const comment = (body, user) => ({ action: 'created', repository, issue: { number: w.pr, title: 'x', body: '', user: { login: 'chris' }, pull_request: {} },
      comment: { id: commentSeq++, body, author_association: 'MEMBER', user } });
    await webhook(srv.port, 'issue_comment', comment('Coverage dropped MAKE_COMMIT:bot.txt', { login: 'coverage[bot]', type: 'Bot' }));
    // Strangers' comments are not heard, and do not use up the insiders' allowance.
    for (let i = 0; i < 4; i++) {
      await webhook(srv.port, 'issue_comment', { ...comment(`spam ${i}`, { login: 'stranger', type: 'User' }), comment: { id: commentSeq++, body: `spam ${i}`, author_association: 'NONE', user: { login: 'stranger', type: 'User' } } });
    }
    const heard = async () => (await msgsOf(w.id)).filter((m) => m.ref && m.ref.unprefixed).length;
    for (let i = 1; i <= 4; i++) {
      await webhook(srv.port, 'issue_comment', comment(`note ${i}`, { login: 'mate', type: 'User' }));
      await sleep(400);
    }
    await waitFor(() => relayed(new RegExp(`3 comments in a row on PR #${w.pr} reached the worker without a /ragent`)), 'capped');
    assert.strictEqual(await heard(), 3);
    assert.ok(!(await msgsOf(w.id)).some((m) => /Coverage dropped/.test(m.text)), 'the bot was not heard');
    // A /ragent opens the way again.
    await webhook(srv.port, 'issue_comment', ragentComment(w.pr, 'go on', { pr: true }));
    await waitFor(async () => (await msgsOf(w.id)).some((m) => m.text === 'go on'), '/ragent heard');
    await webhook(srv.port, 'issue_comment', comment('note 5', { login: 'mate', type: 'User' }));
    await waitFor(async () => (await heard()) === 4, 'heard again');
  });

  await t.test('review (10): a click that cannot merge yet keeps the button, with why', async () => {
    const w = await byTitle('Chatty');
    await waitFor(() => relayed(new RegExp(`All checks passed on PR #${w.pr}`)), 'green', 20000);
    await waitFor(async () => !['working', 'queued'].includes((await byTitle('Chatty')).state), 'idle');
    await say('ORCH_MERGE_T:Chatty');
    await waitFor(async () => (await cardFor(w.pr)) && (await cardFor(w.pr)).merge.state === 'pending', 'asked');
    await say('ORCH_SEND_T:Chatty|SLOW');
    await waitFor(async () => (await byTitle('Chatty')).state === 'working', 'working');
    const r = await confirmMerge(w.pr);
    assert.strictEqual(r.status, 409);
    const card = await cardFor(w.pr);
    assert.deepStrictEqual([card.merge.state, /still working/.test(card.merge.error)], ['pending', true]);
    await waitFor(async () => !['working', 'queued'].includes((await byTitle('Chatty')).state), 'idle again', 20000);
    assert.strictEqual((await confirmMerge(w.pr)).status, 200);
    assert.strictEqual(gh.state.pulls[w.pr].merged, true);
  });

  await t.test('review (10): on a PR from before the watcher, CI that settles later on the commit it found is history too', async () => {
    const dir = fs.mkdtempSync(path.join(world.root, 'late-'));
    const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=h', '-c', 'user.email=h@h', ...a], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', world.bare, dir]);
    g('checkout', '-q', '-b', 'ragent/issue-80'); fs.writeFileSync(path.join(dir, 'ci-late'), 'x\n'); g('add', '.'); g('commit', '-q', '-m', 'late'); g('push', '-q', 'origin', 'ragent/issue-80');
    gh.state.pulls[963] = { number: 963, title: 'Old late', state: 'open', head: { ref: 'ragent/issue-80', repo: { full_name: REPO } }, base: { ref: 'main' } };
    await webhook(srv.port, 'issue_comment', ragentComment(963, 'hello', { pr: true }));
    await waitFor(() => index(world)[`issue:${REPO}#80`] && meta(world, index(world)[`issue:${REPO}#80`]).prWatch, 'looked at');
    const id = index(world)[`issue:${REPO}#80`];
    await sleep(5000); // past the late failure
    assert.strictEqual((await msgsOf(id)).filter((m) => m.channel === 'ragent').length, 0);
    assert.ok(!(await relayed(/PR #963/)));
  });
});
