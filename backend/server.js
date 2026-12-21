const express = require('express');
const basicAuth = require('express-basic-auth');
const WebSocket = require('ws');
const pty = require('node-pty');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync, execFileSync, exec, spawn } = require('child_process');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { detectOpenPorts, isValidPort, isBlockedPort } = require('./utils/port-detection');
const SessionStore = require('./utils/session-store');
const { createAuth, isOriginAllowed, rejectUpgrade } = require('./utils/auth');
const { ConversationStore } = require('./conversations/store');
const { DeskPool } = require('./conversations/desks');
const { peerChain } = require('./utils/peer');
const { StreamParser } = require('./conversations/stream');
const { peelTrailingBlocks, parseStatus } = require('./conversations/blocks');
const { Colleague } = require('./conversations/colleague');

// Agent SDK — lazy-loaded since it's an optional ESM module
let claudeQuery = null;
async function getClaudeQuery() {
  if (!claudeQuery) {
    try {
      const sdk = await import('@anthropic-ai/claude-code');
      claudeQuery = sdk.query;
    } catch (err) {
      console.error('Failed to load @anthropic-ai/claude-code:', err.message);
      throw new Error('Agent SDK not available');
    }
  }
  return claudeQuery;
}

// Track active chat abort controllers per session
const activeChatAborts = new Map();

// Shell path escaping to prevent command injection
function shellEscape(str) {
  return str.replace(/'/g, "'\\''");
}

const app = express();
const PORT = process.env.PORT || 3001;
const WORKSPACE_DIR = process.env.WORKSPACE_DIR ||
  (fs.existsSync('/workspace') ? '/workspace' : process.cwd());

// ── Instance configuration: env first, file fallback ────────────────────────
// Secrets can live in the persistent volume (like Claude's own credentials in
// ~/.claude) so an instance can be configured from its own terminal without
// touching platform env or redeploying. Env vars always win. The file is read
// lazily on every use, so edits take effect without a restart.
// Everything Ragent itself manages lives under one directory of the volume.
const RAGENT_STATE_DIR = path.join(WORKSPACE_DIR, '.ragent');
const RAGENT_CONFIG_PATH = path.join(RAGENT_STATE_DIR, 'config.json');
// Settings are RAGENT_*; the DISPATCH_* names of the one-shot-job era are
// still read, so existing deployments keep working unchanged.
function setting(name, legacyName, fallback) {
  return process.env[name] || (legacyName && process.env[legacyName]) || fallback;
}
function fileConfig() {
  try { return JSON.parse(fs.readFileSync(RAGENT_CONFIG_PATH, 'utf8')) || {}; }
  catch (_) { return {}; }
}
function ghToken() {
  return setting('RAGENT_GITHUB_TOKEN', 'DISPATCH_GITHUB_TOKEN', '') || String(fileConfig().github_token || '');
}
function webhookSecret() {
  return process.env.GITHUB_WEBHOOK_SECRET || String(fileConfig().webhook_secret || '');
}
// First boot with no secret anywhere → generate one into the config file, so
// onboarding never requires inventing a secret by hand (read it from the file
// when configuring the GitHub webhook).
(function ensureWebhookSecret() {
  if (webhookSecret()) return;
  try {
    fs.mkdirSync(path.dirname(RAGENT_CONFIG_PATH), { recursive: true });
    const cfg = fileConfig();
    cfg.webhook_secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(RAGENT_CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    console.log(`Webhook secret generated → ${RAGENT_CONFIG_PATH}`);
  } catch (e) {
    console.error('Could not generate webhook secret:', e.message);
  }
})();

// Health check endpoint (before auth middleware)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ── Local control API: the terminal's `ragent` command ────────────────────
// For the person at this instance's own terminal (see backend/bin/ragent.js).
// Loopback only, with no proxy in between; mounted before basic-auth, for
// which a CLI has no credentials. Agents run on the same machine as the same
// user, so loopback alone would let an agent (say, one steered by text in an
// issue) speak as the operator in another conversation: requests from inside
// a running turn's process tree are refused. Not a hard boundary: a process
// that leaves the tree is not caught — notably, an agent can reach the web
// terminal's tmux server (same user) and run commands from there. The real
// boundary is running agents as a separate OS user (see the design doc).
const agentProcessGroups = new Set(); // pgid of each running `claude -p` (it leads its own group)
function localRequestRefusal(req) {
  const a = (req.socket && req.socket.remoteAddress) || '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(a) || req.headers['x-forwarded-for']) return 'local only';
  if (!agentProcessGroups.size) return null; // no agent is running: nothing to tell apart
  const chain = peerChain(req.socket);
  if (chain === null) return null;           // no /proc (not Linux): cannot tell, as before
  if (!chain.length) return 'could not identify the calling process while an agent is running; retry';
  if (chain.some((p) => agentProcessGroups.has(p.pgrp) || agentProcessGroups.has(p.pid))) return 'not available to agents';
  return null;
}
app.use('/api/local', (req, res, next) => {
  const refusal = localRequestRefusal(req);
  if (!refusal) return next();
  if (refusal === 'not available to agents') console.error(`[local] refused ${req.method} ${req.originalUrl} from an agent turn`);
  res.status(403).json({ error: refusal });
});

function conversationSummary(c) {
  const held = desks.heldBy(c.repo, c.id);
  return {
    id: c.id, repo: c.repo, issue: c.issueNumber || null, pr: c.prNumber || null, title: c.title,
    branch: c.branch, status: c.status, pinned: !!c.pinned, desk: held ? held.path : null,
    stage: c.stage || 'active', waitingFor: c.waitingFor || null, wakeAt: c.wakeAt || null,
    pending: (c.lastInboundSeq || 0) > c.processedSeq, updatedAt: c.updatedAt,
  };
}

app.get('/api/local/conversations', (req, res) => {
  const list = workers({ includeStopped: true });
  res.json({ conversations: list.map(conversationSummary) });
});

// The colleague's memory, for the terminal: `ragent memory`.
function memoryState() {
  return {
    colleague: colleague.identity(), memory: colleague.memory(), version: colleague.version(),
    proposals: colleague.proposals(), drift: colleague.drift(),
  };
}
// The memory and proposal routes, shared by the web view and the terminal.
function memoryRoutes(prefix, ...guards) {
  const handle = (fn) => (req, res) => {
    try {
      const r = fn(req);
      if (r && r.status) return res.status(r.status).json({ error: r.error });
      res.json(memoryState());
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  };
  app.get(prefix, ...guards, (req, res) => res.json(memoryState()));
  app.post(`${prefix}/proposals/:id`, ...guards, handle((req) => {
    const { action, text } = req.body || {};
    if (!['accept', 'reject'].includes(action)) return { status: 400, error: 'action is accept or reject' };
    const r = action === 'accept' ? colleague.accept(req.params.id, text) : colleague.reject(req.params.id);
    if (!r) return { status: 404, error: `no pending proposal ${req.params.id}` };
    return null;
  }));
  // Files changed outside Ragent: take them as they are, or put the confirmed copy back.
  app.post(`${prefix}/adopt`, ...guards, handle(() => { colleague.adopt(); }));
  app.post(`${prefix}/restore`, ...guards, handle(() => { colleague.restore(); }));
  return handle;
}
memoryRoutes('/api/local/memory', express.json());

app.post('/api/local/conversations/:ref/take', async (req, res) => {
  const c = resolveConversation(req.params.ref);
  if (!c) return res.status(404).json({ error: `no conversation matches "${req.params.ref}"` });
  if (c.status === 'closed') return res.status(409).json({ error: 'the conversation is closed' });
  if (!c.repo) return res.status(409).json({ error: 'this worker is not about a repository: there is no desk to take over' });
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  try {
    const r = await takeConversation(c.id, ac.signal);
    res.json({ conversation: conversationSummary(r.conv), path: r.desk.path, already: !!r.already, notes: r.notes || [] });
  } catch (e) {
    console.error(`[conv] take ${c.id} failed: ${scrubToken(e.message)}`);
    if (!res.headersSent) res.status(e.status || 500).json({ error: scrubToken(e.message) });
  }
});

app.post('/api/local/conversations/:ref/release', express.json(), async (req, res) => {
  const c = resolveConversation(req.params.ref);
  if (!c) return res.status(404).json({ error: `no conversation matches "${req.params.ref}"` });
  if (!c.pinned) return res.status(409).json({ error: 'the conversation is not taken over' });
  try {
    const message = req.body && typeof req.body.message === 'string' ? req.body.message.trim() : '';
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const r = await releaseConversation(c.id, message, ac.signal);
    res.json({ conversation: conversationSummary(r.conv), prOpened: r.prOpened || null, notes: r.footer || [] });
  } catch (e) {
    console.error(`[conv] release ${c.id} failed: ${scrubToken(e.message)}`);
    if (!res.headersSent) res.status(e.status || 500).json({ error: scrubToken(e.message) });
  }
});

// ── Orchestrator API: the orchestrator's `ragent worker …` ─────────────
// Loopback, and the per-boot token that only the orchestrator's environment
// holds (workers and the terminal do not get it). Mounted before basic auth.
// Not a hard boundary: every agent runs as the same OS user, so a worker
// that went looking could read the token from the orchestrator's process.
function orchRefusal(req) {
  const a = (req.socket && req.socket.remoteAddress) || '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(a) || req.headers['x-forwarded-for']) return 'local only';
  const given = Buffer.from(String(req.headers['x-ragent-token'] || ''));
  const want = Buffer.from(ORCH_TOKEN);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return 'for the orchestrator only';
  return null;
}
app.use('/api/orch', (req, res, next) => {
  const refusal = orchRefusal(req);
  if (refusal) return res.status(403).json({ error: refusal });
  next();
});
const orchJson = express.json({ limit: '1mb' });

function workerSummary(c) {
  return {
    id: c.id, short: shortId(c), repo: c.repo || null, where: workerWhere(c), state: workerState(c),
    title: c.title, branch: c.branch || null, pr: c.prNumber || null, issue: c.issueNumber || null,
    lastError: c.lastError || null, updatedAt: c.updatedAt,
  };
}

// A title for a list or a PR: the given one, or the task's first line, cut
// at a word boundary.
function shortTitle(given, task) {
  const t = String(given || '').replace(/\s+/g, ' ').trim() || String(task || '').split('\n')[0].trim();
  if (t.length <= 72) return t;
  const cut = t.slice(0, 72);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > 40 ? cut.slice(0, sp) : cut).replace(/[\s,.;:(\-–—]+$/, '')}…`;
}

async function startWorker({ repo, task, title }) {
  repo = String(repo || '').trim();
  task = String(task || '').trim();
  if (!task) throw Object.assign(new Error('a task is required'), { status: 400 });
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Object.assign(new Error(`"${repo}" is not owner/repo`), { status: 400 });
  // Only repositories Ragent already works on: text in a worker's result
  // (which can quote anyone's comments) must not point a worker, with push
  // credentials, at a new one. The operator onboards new repositories.
  if (repo && !knownRepos().includes(repo)) {
    throw Object.assign(new Error(`${repo} is not one of the repositories Ragent works on (${knownRepos().join(', ') || 'none yet'}); ask the operator to onboard it from the terminal (it goes in /workspace/agents/agents.json)`), { status: 400 });
  }
  let base = '';
  if (repo) {
    const r = await githubGet(`/repos/${repo}`);
    if (!r.ok) throw Object.assign(new Error(`cannot reach ${repo} on GitHub (HTTP ${r.status})`), { status: 400 });
    try { base = JSON.parse(r.body).default_branch || 'main'; } catch (_) { base = 'main'; }
  }
  let conv = conversations.create({ repo, title: shortTitle(title, task), web: true, orchestrated: true, base, depth: 0, origin: null });
  if (repo) conv = conversations.update(conv.id, { branch: `ragent/w-${shortId(conv)}` });
  conversations.addKey(conv.id, `worker:${conv.id}`);
  conversations.appendMessage(conv.id, { from: { type: 'agent', login: 'orchestrator' }, channel: 'orchestrator', text: task });
  scheduleConversation(conv.id);
  return conversations.get(conv.id);
}

// Starting or messaging a worker is an action; the operator writing in the chat resets the count.
function countOrchestratorAction() {
  const o = orchestratorConversation();
  const n = (o.actionsSinceOperator || 0) + 1;
  if (n > ORCH_MAX_ACTIONS) {
    throw Object.assign(new Error(`${ORCH_MAX_ACTIONS} worker actions since the operator last wrote: tell the operator where things stand and ask before going on`), { status: 429 });
  }
  conversations.update(o.id, { actionsSinceOperator: n });
}

const orchHandle = (fn) => async (req, res) => {
  try {
    const out = await fn(req);
    res.status(out.status || 200).json(out.body);
  } catch (e) {
    res.status(e.status || 500).json({ error: scrubToken(e.message) });
  }
};
const workerOr404 = (ref) => {
  const c = resolveConversation(ref);
  if (!c) throw Object.assign(new Error(`no worker matches "${ref}"`), { status: 404 });
  return c;
};
app.get('/api/orch/workers', orchHandle(async (req) => ({
  body: { workers: workers({ includeStopped: req.query.all === '1' }).map(workerSummary) },
})));
app.post('/api/orch/workers', orchJson, orchHandle(async (req) => {
  countOrchestratorAction();
  const conv = await startWorker(req.body || {});
  return { status: 201, body: { worker: workerSummary(conv) } };
}));
app.get('/api/orch/workers/:ref', orchHandle(async (req) => {
  const c = workerOr404(req.params.ref);
  const msgs = conversations.messages(c.id).slice(-12).map((m) => ({
    seq: m.seq, ts: m.ts, from: m.from && m.from.type === 'colleague' ? 'worker' : ((m.from && m.from.login) || 'someone'),
    channel: m.channel, text: String(m.text || '').slice(0, 4000),
  }));
  const activity = conversations.activity(c.id, 30).map((ev) => ({ kind: ev.kind, text: ev.text || ev.detail || ev.tool || '' }));
  return { body: { worker: workerSummary(c), messages: msgs, activity, workNotes: conversations.workNotes(c.id) } };
}));
app.post('/api/orch/workers/:ref/messages', orchJson, orchHandle(async (req) => {
  const c = workerOr404(req.params.ref);
  const text = req.body && typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) return { status: 400, body: { error: 'empty message' } };
  countOrchestratorAction();
  if (c.status === 'closed') conversations.update(c.id, { status: 'idle' }); // more work reopens it
  conversations.appendMessage(c.id, { from: { type: 'agent', login: 'orchestrator' }, channel: 'orchestrator', text });
  // The operator's words passed on: automatic CI fixes and conflict
  // resolutions may start over. The orchestrator's own initiative does not.
  if (orchTurnFromOperator) conversations.update(c.id, { ciFixes: 0, conflictTells: 0, prComments: 0, prCommentsCapped: false });
  scheduleConversation(c.id);
  return { status: 202, body: { worker: workerSummary(conversations.get(c.id)) } };
}));
// The orchestrator never merges: it asks. The server checks the PR could be
// merged now, then puts a card in the chat; only the operator's click
// merges (POST /api/chat/merges/:id). Text that reaches the orchestrator
// (a worker's result quoting a comment) can at most make a card appear.
app.post('/api/orch/workers/:ref/merge', orchHandle(async (req) => {
  const c = workerOr404(req.params.ref);
  countOrchestratorAction();
  // owner/repo#N names a PR only when it is one (an issue's worker is named by its issue too).
  const named = String(req.params.ref).match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  const byPr = named && conversations.findByKey(prKey(named[1], Number(named[2])));
  const r = await mergeWorkerPr(c, { prNumber: byPr && byPr.id === c.id ? Number(named[2]) : null, dryRun: true });
  const ask = askToMerge(r.conv, r.number, r.sha, r.title);
  return { status: 202, body: { worker: workerSummary(r.conv), asked: ask.id, pr: r.number } };
}));
app.post('/api/orch/workers/:ref/stop', orchHandle(async (req) => {
  const c = workerOr404(req.params.ref);
  conversations.update(c.id, { status: 'closed', wakeAt: null, wakeReason: null, wakeTarget: null });
  return { body: { worker: workerSummary(conversations.get(c.id)), running: runningIds.has(c.id) } };
}));

// ── Probe endpoint (the "wake glue") ──────────────────────────────
// Probe (an acceptance agent) POSTs a signed message here — most often the
// findings of its acceptance run on a PR. Like every other input, it lands in
// a conversation (the PR's, or the one that opened the PR) and wakes it.
// Mounted before basic-auth: authenticated by HMAC signature, not credentials.
const PROBE_SECRET = setting('RAGENT_PROBE_SECRET', 'PROBE_DISPATCH_SECRET', '');
const GIT_AUTHOR_NAME = setting('RAGENT_GIT_AUTHOR_NAME', 'DISPATCH_GIT_AUTHOR_NAME', 'ragent');
const GIT_AUTHOR_EMAIL = setting('RAGENT_GIT_AUTHOR_EMAIL', 'DISPATCH_GIT_AUTHOR_EMAIL', 'ragent@users.noreply.github.com');

// /api/probe; /api/dispatch is the name Probe has always used, kept as is.
app.post(['/api/probe', '/api/dispatch'], express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  if (!PROBE_SECRET || !ghToken()) {
    return res.status(503).json({ error: 'Probe endpoint not configured (set RAGENT_PROBE_SECRET + a GitHub token via RAGENT_GITHUB_TOKEN or /workspace/.ragent/config.json)' });
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const sig = req.headers['x-probe-signature-256'];
  const expected = 'sha256=' + crypto.createHmac('sha256', PROBE_SECRET).update(raw).digest('hex');
  const ok = typeof sig === 'string' && sig.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!ok) return res.status(401).json({ error: 'invalid signature' });

  let p;
  try { p = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'invalid JSON' }); }
  if (!/^[\w.-]+\/[\w.-]+$/.test(p.repo || '')) {
    return res.status(400).json({ error: 'malformed payload (repo)' });
  }
  if (p.kind === 'implement') {
    if (!Number.isInteger(p.issue_number) || !/^[\w./-]+$/.test(p.base_branch || '')) {
      return res.status(400).json({ error: 'malformed implement payload (issue_number/base_branch)' });
    }
  } else if (p.kind === 'converse') {
    if (!Number.isInteger(p.issue_number)) {
      return res.status(400).json({ error: 'malformed converse payload (issue_number)' });
    }
  } else if (!/^[\w./-]+$/.test(p.branch || '') || !Number.isInteger(p.pr_number)) {
    return res.status(400).json({ error: 'malformed payload (repo/branch/pr_number)' });
  }

  try {
    const from = { type: 'agent', login: 'probe' };
    let conv;
    if (p.kind === 'implement' || p.kind === 'converse') {
      const issue = { number: p.issue_number, title: p.title || '', body: p.body || '', user: { login: 'probe' } };
      ({ conv } = issueConversation(p.repo, issue, p.base_branch || await repoDefaultBranch(p.repo)));
      if (p.kind === 'converse' && p.request) {
        conversations.appendMessage(conv.id, { from, channel: 'api', replyTo: p.issue_number, text: p.request });
      }
    } else {
      conv = await prConversation(p.repo, p.pr_number);
      if (!conv) return res.status(422).json({ error: `PR #${p.pr_number} not found or not in ${p.repo}` });
      conversations.appendMessage(conv.id, { from, channel: 'api', replyTo: p.pr_number, text: formatFindings(p) });
    }
    if (conv.status === 'closed') conversations.update(conv.id, { status: 'idle' }); // explicit work reopens it
    scheduleConversation(conv.id);
    res.status(202).json({ accepted: true, status: 'queued', conversation: conv.id });
  } catch (e) {
    console.error('[probe] ingest error:', scrubToken(e.message));
    res.status(500).json({ error: 'ingest failed' });
  }
});

function formatFindings(p) {
  const findings = (Array.isArray(p.findings) ? p.findings : [])
    .map((f, i) => `${i + 1}. [${f.severity}] ${f.title}\n   ${f.detail || ''}${f.repro_steps && f.repro_steps.length ? `\n   Repro: ${f.repro_steps.join(' → ')}` : ''}`)
    .join('\n');
  return `Probe (the acceptance agent) tested PR #${p.pr_number} on its preview deployment and found these issues:\n\n${findings || '(no findings listed)'}\n\nSummary: ${p.summary || ''}\n\nFix ONLY these reported issues; no unrelated changes.`;
}

// ── GitHub webhook: issues and comments are windows onto conversations ─────
// `issues` opened/labeled with the trigger label → a new conversation;
// `issue_comment` starting with "/ragent" → a message into the conversation of
// that issue — or, on a PR, of the conversation that opened the PR (else the
// PR's own). PR-comment `/probe` adjudication and deployment_status stay on
// Probe's own webhook.
const ISSUE_LABEL = setting('RAGENT_ISSUE_LABEL', 'DISPATCH_ISSUE_LABEL', 'agent');

app.post('/webhooks/github', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
  const secret = webhookSecret();
  if (!secret || !ghToken()) {
    return res.status(503).json({ error: 'webhook not configured (need a webhook secret + a GitHub token, via env or /workspace/.ragent/config.json)' });
  }
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const sig = req.headers['x-hub-signature-256'];
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const ok = typeof sig === 'string' && sig.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  if (!ok) return res.status(401).json({ error: 'invalid signature' });

  const event = req.headers['x-github-event'];
  let pl;
  try { pl = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'invalid JSON' }); }
  res.status(202).json({ accepted: true });

  handleGithubEvent(event, pl).catch((e) => console.error('[webhook] handler error:', scrubToken(e.message)));
});

// Ragent's own comment: its marker outside quoted lines (a person's
// quote-reply to Ragent carries the marker in a "> " line).
function isRagentComment(body) {
  return /🤖 Ragent/.test(String(body || '').split('\n').filter((l) => !/^\s*>/.test(l)).join('\n'));
}

async function handleGithubEvent(event, pl) {
  const repo = pl.repository && pl.repository.full_name;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) return;
  const defaultBranch = (pl.repository && pl.repository.default_branch) || 'main';

  if (event === 'issues') {
    const issue = pl.issue;
    if (!issue || issue.pull_request) return;            // PRs arrive as issues — not ours
    if (pl.action === 'closed' || pl.action === 'reopened') {
      const c = conversations.findByKey(issueKey(repo, issue.number));
      if (!c) return;
      conversations.update(c.id, pl.action === 'closed' ? { status: 'closed', wakeAt: null, wakeReason: null } : { status: 'idle' });
      if (pl.action === 'reopened') scheduleConversation(c.id);
      return;
    }
    if (pl.action !== 'opened' && pl.action !== 'labeled') return;
    const hasLabel = pl.action === 'labeled'
      ? (pl.label && pl.label.name === ISSUE_LABEL)
      : (issue.labels || []).some((l) => l && l.name === ISSUE_LABEL);
    if (!hasLabel) return;
    const { conv, created } = issueConversation(repo, issue, defaultBranch);
    if (!created) {
      // An issue created with the label fires both `opened` and `labeled`:
      // the second one finds a conversation holding nothing but the issue
      // itself, still to be handled → nothing to add. Otherwise (the issue
      // was discussed first, or its runs failed) the label is a new request.
      if (conv.lastInboundSeq <= 1 && conv.status !== 'failed' && conv.status !== 'closed') {
        console.error(`[webhook] ${repo}#${issue.number}: conversation exists, ignoring ${pl.action}`);
        return;
      }
      if (conv.status === 'closed') conversations.update(conv.id, { status: 'idle' });
      conversations.appendMessage(conv.id, {
        from: { type: 'human', login: (pl.sender && pl.sender.login) || 'unknown' }, channel: 'github', replyTo: issue.number,
        text: `(added the \`${ISSUE_LABEL}\` label to this issue: please implement it)`,
      });
    }
    react(repo, `/issues/${issue.number}/reactions`);
    scheduleConversation(conv.id);
  } else if (['pull_request', 'pull_request_review', 'pull_request_review_comment'].includes(event)) {
    if (pl.pull_request) pollPrSoon(repo, pl.pull_request.number, { reopened: event === 'pull_request' && pl.action === 'reopened' });
  } else if (event === 'check_suite' || event === 'check_run' || event === 'workflow_run') {
    const obj = pl[event] || {};
    for (const p of obj.pull_requests || []) pollPrSoon(repo, p.number);
  } else if (event === 'issue_comment') {
    if (pl.action !== 'created') return;
    const issue = pl.issue;
    if (!issue) return;
    const body = String((pl.comment && pl.comment.body) || '');
    if (isRagentComment(body)) return;                  // never answer our own reply
    let m = body.match(/^\s*\/ragent\b[ \t]*([\s\S]*)$/i);
    // On a PR Ragent opened, every comment is for its worker (as a
    // colleague reads everything on their own PR); elsewhere, only /ragent.
    let unprefixed = false;
    if (!m && issue.pull_request) {
      const ours = conversations.findByKey(prKey(repo, issue.number));
      // Not another bot's /command. (Ragent's own comments carry its marker, above.)
      const u = (pl.comment && pl.comment.user) || {};
      const bot = u.type === 'Bot' || /\[bot\]$/.test(u.login || '');
      const insider = INSIDERS.includes((pl.comment && pl.comment.author_association) || 'NONE');
      if (isOurPr(ours) && ours.status !== 'closed' && ours.prNumber === issue.number && !/^\s*\//.test(body) && !bot && insider) {
        // A limited number in a row: a bot running as a member must not drive the worker forever.
        if ((ours.prComments || 0) >= PR_COMMENT_MAX) {
          if (!ours.prCommentsCapped) { conversations.update(ours.id, { prCommentsCapped: true }); notifyOrchestrator(ours, `${PR_COMMENT_MAX} comments in a row on PR #${issue.number} reached the worker without a /ragent; further ones are ignored until someone writes /ragent there or the operator sends it something.`); }
          return;
        }
        conversations.update(ours.id, { prComments: (ours.prComments || 0) + 1 });
        m = [body, body]; unprefixed = true;
      }
    }
    if (!m) return;
    // Only repo insiders may drive the agent. On private repos this is
    // inert (every commenter is a collaborator); on public repos it is the
    // gate that keeps strangers' comments from reaching agent prompts.
    const assoc = (pl.comment && pl.comment.author_association) || 'NONE';
    const who = (pl.comment && pl.comment.user && pl.comment.user.login) || 'unknown';
    if (!['OWNER', 'MEMBER', 'COLLABORATOR'].includes(assoc)) {
      console.error(`[webhook] /ragent from @${who} (${assoc}) on ${repo}#${issue.number} ignored`);
      return;
    }
    const request = (m[1] || '').trim();
    const commentId = (pl.comment && pl.comment.id) || 0;
    let conv;
    if (issue.pull_request) {
      conv = await prConversation(repo, issue.number, issue.title);
      if (!conv) { console.error(`[webhook] PR #${issue.number}: could not resolve the PR`); return; }
    } else {
      ({ conv } = issueConversation(repo, issue, defaultBranch));
    }
    if (conv.status === 'closed') {
      if (unprefixed) return; // closed meanwhile: only an explicit /ragent reopens it
      conversations.update(conv.id, { status: 'idle' }); // an explicit /ragent reopens it
    }
    conversations.appendMessage(conv.id, {
      from: { type: 'human', login: who }, channel: 'github', replyTo: issue.number,
      ref: { commentId, ...(unprefixed ? { unprefixed: true } : {}) },
      text: request || (issue.pull_request ? 'Please fix the problems reported on this PR.' : '(see the thread)'),
    });
    if (commentId) react(repo, `/issues/comments/${commentId}/reactions`);
    scheduleConversation(conv.id);
  }
}

// ── Per-repo agents: registry + persistent notes (memory) ──────────────────
// /workspace/agents/agents.json maps "owner/repo" → { name, persona }. A
// registered repo gets a named agent identity and a notes file at
// /workspace/agents/<slug>/notes.md — its only memory across runs. Notes are
// injected into every prompt and updated ONLY by the server, from a
// ```ragent-notes``` block in the agent's output: agents never hold a write
// path to memory files (theirs or anyone else's), so one agent can't poison
// another's memory. Unregistered repos keep the anonymous default behavior.
const AGENTS_DIR = path.join(WORKSPACE_DIR, 'agents');
const NOTES_INJECT_MAX = 8 * 1024;   // prompt budget
const NOTES_STORE_MAX = 16 * 1024;   // on-disk cap
const WORKNOTES_MAX = 16 * 1024;     // a conversation's work notes, on disk and in the prompt

function agentRegistry() {
  try { return JSON.parse(fs.readFileSync(path.join(AGENTS_DIR, 'agents.json'), 'utf8')) || {}; }
  catch (_) { return {}; }
}

// A project: any repository the colleague works on. Registered ones (in
// agents.json) may also carry project instructions ("persona" there) and
// take part in cross-repo requests. Every project keeps its own notes.
function getAgent(repo) {
  const a = agentRegistry()[repo];
  const slug = repo.replace('/', '-');
  // owner/repo as two folders: "a-b/c" and "a/b-c" must not share notes.
  const [owner, name] = repo.split('/');
  const notesPath = path.join(AGENTS_DIR, owner, name, 'notes.md');
  const legacy = path.join(AGENTS_DIR, slug, 'notes.md'); // registered projects kept them here before
  if (a && !fs.existsSync(notesPath) && fs.existsSync(legacy)) {
    try { fs.mkdirSync(path.dirname(notesPath), { recursive: true }); fs.renameSync(legacy, notesPath); } catch (_) {}
  }
  return {
    repo, slug,
    registered: !!a,
    instructions: a && typeof a.persona === 'string' ? a.persona : '',
    notesPath,
  };
}

// Prepended to every prompt: who the colleague is, what it knows about the
// operator, and the project — its instructions, its notes, the other
// projects. `p` supplies the delegation depth of the current task.
function agentPreamble(agent, p) {
  const me = colleague.identity();
  if (!agent) agent = { repo: '', registered: false, instructions: '', notesPath: null };
  let notes = '';
  try { if (agent.notesPath) notes = fs.readFileSync(agent.notesPath, 'utf8').slice(0, NOTES_INJECT_MAX); } catch (_) {}
  const memory = colleague.memory().trim(); // capped (16 KB) where it is stored, never cut here
  const depth = Number((p && p.depth) || 0);
  const peers = agent.registered ? Object.keys(agentRegistry()).filter((r) => r !== agent.repo) : [];
  const peersBlock = peers.length ? `

OTHER PROJECTS you also maintain: ${peers.join(', ')}.
Work on another project happens in a conversation of that project, never from here: this working copy holds only ${agent.repo}. If this task genuinely needs a change there, file a work request — emit:
\`\`\`ragent-request
{"repo": "<one of those projects>", "title": "<concise title>", "body": "<self-contained spec, readable without this conversation>"}
\`\`\`
The server opens a labeled issue in that repo, which starts its conversation; the outcome will be reported back here.` : '';
  const depthNote = depth > 0
    ? `\nThis task was delegated from another conversation (delegation depth ${depth}/${MAX_REQUEST_DEPTH}).`
    : '';
  return `You are "${me.name}", the engineer who maintains your operator's repositories, working as their colleague. This conversation is about ${agent.repo || 'work outside any repository'}.${me.persona ? '\n' + me.persona : ''}${depthNote}

ABOUT YOUR OPERATOR — what they confirmed you should remember:
${memory || '(nothing yet)'}

If you learn something durable about the operator themselves — preferences, how they like to work, their environment across projects (not facts about this repository: those belong in the project notes) — propose it; they confirm before it is remembered. One fact per line, never secrets:
\`\`\`ragent-remember
<fact>
\`\`\`

${agent.repo ? `PROJECT ${agent.repo}${agent.instructions ? `\nInstructions for this project: ${agent.instructions}` : ''}

YOUR NOTES ON THIS PROJECT from previous work:
${notes.trim() || '(none yet)'}

If this work taught you something durable about the project (build quirks, conventions, pitfalls, in-flight work), end your final message with a fenced block containing the COMPLETE UPDATED notes — it replaces the whole file, so keep whatever above is still true and stay under ${NOTES_STORE_MAX} bytes:
\`\`\`ragent-notes
<full updated notes>
\`\`\`
Otherwise omit the block entirely.${peersBlock}` : 'NO PROJECT: this work is not tied to a repository.'}

--- THE TASK ---

`;
}

// Persist the project notes an agent hands back in a ```ragent-notes``` block
// (see conversations/blocks.js). Only the server writes notes files.
function saveProjectNotes(agent, text) {
  try {
    fs.mkdirSync(path.dirname(agent.notesPath), { recursive: true });
    fs.writeFileSync(agent.notesPath, String(text).slice(0, NOTES_STORE_MAX));
    console.error(`[project] ${agent.repo}: notes updated (${String(text).length}B)`);
  } catch (e) {
    console.error(`[project] ${agent.repo}: notes write failed: ${e.message}`);
  }
}

// ── Cross-repo requests: GitHub as the message bus ──────────────────────────
// An agent never touches another repo directly. Its only cross-repo action is
// emitting a ```ragent-request``` block, which the server turns into a labeled
// issue in the target repo — waking that repo's own agent, the only write path
// to it. Every such issue carries origin+depth metadata in an HTML comment;
// past MAX_REQUEST_DEPTH the server refuses to open further issues, so
// delegation chains terminate instead of looping.
const MAX_REQUEST_DEPTH = Number(process.env.RAGENT_MAX_DEPTH || 3);

function metaComment(origin, depth) {
  return `<!-- ragent-meta ${JSON.stringify({ origin, depth })} -->`;
}

// Read the LAST ragent-meta comment: the server always appends its own meta
// at the end of a body it composes, and agent-authored request text (which
// could embed a forged, lower-depth meta) is stripped in stripMeta — both are
// needed, or an injected agent could reset the depth counter and loop forever.
function parseMeta(body) {
  const all = [...String(body || '').matchAll(/<!--\s*ragent-meta\s*(\{[\s\S]*?\})\s*-->/g)];
  if (!all.length) return { origin: null, depth: 0 };
  try {
    const j = JSON.parse(all[all.length - 1][1]);
    return { origin: typeof j.origin === 'string' ? j.origin : null, depth: Number(j.depth) || 0 };
  } catch (_) { return { origin: null, depth: 0 }; }
}

function stripMeta(text) {
  return String(text || '').replace(/<!--\s*ragent-meta[\s\S]*?-->/g, '').trim();
}

// Extract ```ragent-request``` blocks from the agent's output; open a labeled
// issue in each valid target repo. Returns the output with blocks stripped and
// human-readable result lines to append to any posted reply. Requests are only
// honored from registered agents, toward registered peers, within the depth cap.
async function absorbRequests(agent, p, out) {
  let text = String(out || '');
  const blocks = [...text.matchAll(/```ragent-request\s*\n([\s\S]*?)```/gi)];
  const results = [];
  if (!blocks.length) return { text, results };
  const registry = agentRegistry();
  const srcRef = conversationRef(p);
  const depth = (Number(p.depth) || 0) + 1;
  for (const b of blocks.slice(0, 3)) { // hard cap on requests per run
    text = text.replace(b[0], '').trim();
    let req; try { req = JSON.parse(b[1]); } catch (_) { req = null; }
    const target = req ? String(req.repo || '') : '';
    if (!req || !/^[\w.-]+\/[\w.-]+$/.test(target)) { results.push('⚠️ malformed ragent-request (need JSON {repo,title,body})'); continue; }
    if (!agent || !agent.registered) { results.push(`⚠️ ragent-request refused: ${p.repo || 'this work'} is not a registered project`); continue; }
    if (target === p.repo) { results.push('⚠️ ragent-request to own repo ignored'); continue; }
    if (!registry[target]) { results.push(`⚠️ ragent-request to ${target} refused: not a registered project`); continue; }
    if (depth > MAX_REQUEST_DEPTH) {
      console.error(`[request] ${srcRef} → ${target} refused (delegation depth ${depth} > ${MAX_REQUEST_DEPTH})`);
      results.push(`⚠️ ragent-request to ${target} refused: delegation depth limit (${MAX_REQUEST_DEPTH}) reached`);
      continue;
    }
    const title = String(req.title || `Request from ${srcRef}`).slice(0, 200);
    const body = `${stripMeta(req.body)}\n\n— requested by 🤖 ${colleague.signature()} from ${srcRef}\n\n${metaComment(srcRef, depth)}`;
    const num = await openIssue(target, title, body, [ISSUE_LABEL]);
    results.push(num
      ? `📨 requested work from ${target}'s agent → ${target}#${num}`
      : `⚠️ ragent-request to ${target} failed (could not open issue)`);
  }
  return { text, results };
}

// Close the delegation loop: after handling a requested issue, report the
// outcome on the origin issue. The literal 🤖 Ragent marker keeps the origin
// repo's webhook from re-triggering on this comment (no comment ping-pong);
// the origin agent picks it up from the thread on its next run.
// How other conversations refer to this one: owner/repo#N for an issue or
// PR, owner/repo@web:<id> for one that lives only in the web view.
function conversationRef(p) {
  const n = p.issue_number || p.pr_number || p.issueNumber || p.prNumber;
  return n ? `${p.repo}#${n}` : `${p.repo}@web:${p.id}`;
}

async function notifyOrigin(p, message) {
  if (!p.origin) return;
  const w = String(p.origin).match(/^[\w.-]+\/[\w.-]+@web:([0-9a-f-]{36})$/);
  if (w) {
    // Shown in the web conversation, without waking it (like the GitHub case).
    if (conversations.get(w[1])) {
      conversations.appendMessage(w[1], { from: { type: 'colleague', login: 'ragent' }, channel: 'web', text: `${message}\n\n— update from ${p.repo}#${p.issue_number}` });
      console.error(`[request] notified origin ${p.origin}`);
    }
    return;
  }
  const m = String(p.origin).match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (!m) return;
  const payload = JSON.stringify({ body: `${message}\n\n— 🤖 Ragent (update from ${p.repo}#${p.issue_number})` });
  const r = await githubPost(`/repos/${m[1]}/issues/${m[2]}/comments`, payload);
  if (r.ok) console.error(`[request] notified origin ${p.origin}`);
  else console.error(`[request] notify ${p.origin} failed → ${r.status || r.error}: ${(r.body || '').slice(0, 200)}`);
}

// ── Conversations: the colleague's unit of work ────────────────────────────
// Every input — a labeled issue, a /ragent comment, Probe's findings — is a
// message in a persistent conversation (conversations/store.js). A turn takes
// the conversation's unprocessed messages, resumes the conversation's own
// Claude session (--session-id on the first turn, --resume after), and lets
// the agent decide: answer, ask, or change code. Commits land on the
// conversation's branch; the server pushes it and opens the PR, which then
// becomes another window onto the same conversation.
// Layout under RAGENT_STATE_DIR: conversations/, desks/<repo>/, repos/<repo>/
// (the cache clones, which also hold each conversation's saved commits and
// edits under refs/ragent/). Older instances kept these at /workspace/
// conversations and /workspace/dispatch/.cache; they are moved on boot.
const REPOS_DIR = path.join(RAGENT_STATE_DIR, 'repos');
// One colleague for all repositories: its identity and its memory of the operator.
const colleague = new Colleague(RAGENT_STATE_DIR);
// The orchestrator (docs/design/orchestrator.md): one Claude Code session
// that every signal reaches first; it directs workers through `ragent
// worker …`, which authenticate with this per-boot token (only its env has it).
const ORCH_DIR = path.join(RAGENT_STATE_DIR, 'orchestrator');
const ORCH_TOKEN = crypto.randomBytes(24).toString('hex');
const ORCH_MAX_RETRIES = 3; // a failing orchestrator turn is retried this many times before it waits for new input
const ORCH_RETRY_MS = Number(process.env.RAGENT_ORCH_RETRY_SEC || 30) * 1000;
const ORCH_SESSION_TURNS = Number(process.env.RAGENT_ORCH_SESSION_TURNS || 150);
// Workers started or messaged by the orchestrator since the operator last
// wrote: past this, it must ask the operator (no endless ping-pong with workers).
const ORCH_MAX_ACTIONS = Number(process.env.RAGENT_ORCH_MAX_ACTIONS || 30);
const layout = migrateLayout();
const CONVERSATIONS_DIR = process.env.CONVERSATIONS_DIR || layout.conversations;
const conversations = new ConversationStore(CONVERSATIONS_DIR);
const desks = new DeskPool(process.env.DESKS_DIR || path.join(RAGENT_STATE_DIR, 'desks'));

// Move the older layout into RAGENT_STATE_DIR. A move that does not happen
// (rename failed, e.g. across mounts) leaves the data where it was and the
// server keeps using it there — never an empty new directory over it. An
// empty destination (say, from an earlier boot) does not block the move.
// Locations given explicitly by env are left alone.
function migrateLayout() {
  const isEmptyDir = (p) => { try { return fs.readdirSync(p).length === 0; } catch (_) { return false; } };
  const move = (from, to) => {
    if (!fs.existsSync(from)) return true;
    if (fs.existsSync(to)) {
      if (!isEmptyDir(to)) return false;
      fs.rmdirSync(to);
    }
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
      console.error(`[migrate] ${from} → ${to}`);
      return true;
    } catch (e) {
      console.error(`[migrate] could not move ${from} (${e.message}); still using it there`);
      return false;
    }
  };
  const oldConversations = path.join(WORKSPACE_DIR, 'conversations');
  const newConversations = path.join(RAGENT_STATE_DIR, 'conversations');
  let conversationsDir = newConversations;
  if (!process.env.CONVERSATIONS_DIR && fs.existsSync(path.join(oldConversations, 'index.json')) &&
      !fs.existsSync(path.join(newConversations, 'index.json'))) {
    if (!move(oldConversations, newConversations)) conversationsDir = oldConversations;
  }
  if (!process.env.DESKS_DIR) move(path.join(WORKSPACE_DIR, 'dispatch', 'desks'), path.join(RAGENT_STATE_DIR, 'desks'));
  const oldCache = path.join(WORKSPACE_DIR, 'dispatch', '.cache');
  let slugs = [];
  try { slugs = fs.readdirSync(oldCache); } catch (_) {}
  const movedRepos = [];
  for (const slug of slugs) {
    const to = path.join(REPOS_DIR, slug);
    if (fs.existsSync(path.join(to, '.git'))) continue;
    if (move(path.join(oldCache, slug), to)) movedRepos.push(to);
  }
  // Worktrees still on disk (a turn's conv-<id> dir left by a crash, desks)
  // point at the old clone location: re-link both directions.
  for (const repoDir of movedRepos) {
    const wts = (tryGit(repoDir, 'worktree', 'list', '--porcelain') || '')
      .split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9))
      .map((p) => p.replace(path.join(WORKSPACE_DIR, 'dispatch', 'desks'), path.join(RAGENT_STATE_DIR, 'desks')))
      .filter((p) => p !== repoDir && fs.existsSync(p));
    if (wts.length) tryGit(repoDir, 'worktree', 'repair', ...wts);
    tryGit(repoDir, 'worktree', 'prune');
  }
  return { conversations: conversationsDir };
}

function issueKey(repo, n) { return `issue:${repo}#${n}`; }
function prKey(repo, n) { return `pr:${repo}#${n}`; }

// The conversation behind an issue, created on first contact with the issue
// itself as its opening message.
function issueConversation(repo, issue, baseBranch) {
  const key = issueKey(repo, issue.number);
  const existing = conversations.findByKey(key);
  if (existing) return { conv: existing, created: false };
  const meta = parseMeta(issue.body);
  const conv = conversations.create({
    repo, title: issue.title || `Issue #${issue.number}`, keys: [key],
    branch: `ragent/issue-${issue.number}`, base: baseBranch || 'main',
    issueNumber: issue.number, depth: meta.depth, origin: meta.origin,
  });
  conversations.appendMessage(conv.id, {
    from: { type: 'human', login: (issue.user && issue.user.login) || 'unknown' },
    channel: 'github', replyTo: issue.number,
    text: `ISSUE #${issue.number}: ${issue.title || ''}\n\n${stripMeta(issue.body) || '(no description provided)'}`,
  });
  return { conv: conversations.get(conv.id), created: true };
}

// The conversation behind a PR: the one that opened it (its pr: key was
// linked then), else a new conversation working on the PR's head branch.
async function prConversation(repo, prNumber, title) {
  const existing = conversations.findByKey(prKey(repo, prNumber));
  if (existing) return existing;
  const pr = await getPull(repo, prNumber);
  if (!pr) return null;
  if (pr.headRepo && pr.headRepo !== repo) {
    console.error(`[conv] ${repo}#${prNumber}: head is in ${pr.headRepo} (a fork) — cannot push there`);
    return null;
  }
  // A ragent/issue-N (earlier: probe/issue-N) branch is an issue's work (PRs opened before
  // conversations existed have no pr: key yet): join that issue's
  // conversation rather than starting a second one on the same branch.
  const m = pr.branch.match(/^(?:ragent|probe)\/issue-(\d+)$/);
  if (m) {
    const r = await githubGet(`/repos/${repo}/issues/${m[1]}`);
    let issue = null;
    try { issue = r.ok ? JSON.parse(r.body) : null; } catch (_) {}
    if (issue && issue.number) {
      const { conv } = issueConversation(repo, issue, pr.base);
      conversations.addKey(conv.id, prKey(repo, prNumber));
      // The PR's branch is where this issue's work is, unless the
      // conversation already pushed elsewhere.
      const branch = conv.branch !== pr.branch && !conv.pushedHead ? { branch: pr.branch, legacyBranchChecked: true } : {};
      return conversations.update(conv.id, { prNumber, ...branch });
    }
  }
  return conversations.create({
    repo, title: title || pr.title || `PR #${prNumber}`, keys: [prKey(repo, prNumber)],
    branch: pr.branch, base: pr.base || 'main', prNumber, depth: 0, origin: null,
  });
}

// ── Scheduler: in memory, rebuilt from the store on boot ───────────────────
// Default serial (RAGENT_CONCURRENCY=1): one small container + one shared
// Claude subscription rate limit, which the web terminal also uses. Turns of
// the same repo never overlap (they share the repo's cache clone); turns of
// one conversation never overlap (one Claude session).
const TURN_CONCURRENCY = Number(setting('RAGENT_CONCURRENCY', 'DISPATCH_CONCURRENCY', 1));
// ── Waking up: a conversation can ask to be woken later ───────────────────
// The agent's ragent-status block may name a time; when it comes, a timer
// message is added to the conversation, which runs a turn like any message.
// Kept in the conversation's meta, so restarts do not lose it. Chains of
// wake-ups with nobody else speaking are capped.
const WAKE_POLL_MS = Number(setting('RAGENT_WAKE_POLL_MS', null, 30000));
const MIN_WAKE_MS = Number(setting('RAGENT_MIN_WAKE_SEC', null, 60)) * 1000;
const MAX_WAKE_MS = 7 * 24 * 3600 * 1000;
const MAX_AUTO_WAKES = 10;
const WAKE_RETRY_MS = Number(setting('RAGENT_WAKE_RETRY_SEC', null, 1800)) * 1000; // after a failed timer turn

let checkingWakes = false;
async function checkWakes() {
  if (checkingWakes) return;
  checkingWakes = true;
  try { await checkWakesOnce(); } finally { checkingWakes = false; }
}
async function checkWakesOnce() {
  const now = Date.now();
  for (const c of conversations.list()) {
    if (!c.wakeAt || c.pinned) continue;
    if (c.status === 'closed') { conversations.update(c.id, { wakeAt: null, wakeReason: null }); continue; }
    if (Date.parse(c.wakeAt) > now) continue;
    // A conversation that lives only on a PR ends with it (no issue event
    // closes it): no follow-ups on a merged or closed PR.
    if (c.prNumber && !c.issueNumber) {
      const pr = await getPull(c.repo, c.prNumber);
      if (pr && pr.state !== 'open') {
        conversations.update(c.id, { status: 'closed', wakeAt: null, wakeReason: null, wakeTarget: null });
        console.error(`[wake] ${c.id}: PR #${c.prNumber} is ${pr.state}; closed instead of waking`);
        continue;
      }
    }
    if ((c.autoWakes || 0) >= MAX_AUTO_WAKES) {
      conversations.update(c.id, { wakeAt: null, wakeReason: null });
      console.error(`[wake] ${c.id}: ${MAX_AUTO_WAKES} wake-ups in a row with nobody else speaking; not waking again`);
      continue;
    }
    const reason = c.wakeReason || '(no reason given)';
    conversations.update(c.id, { wakeAt: null, wakeReason: null, wakeTarget: null, autoWakes: (c.autoWakes || 0) + 1 });
    // The follow-up goes where the turn that asked for it replied: the web
    // view stays private, an issue/PR thread stays that thread.
    const where = c.wakeTarget !== undefined && c.wakeTarget !== null ? c.wakeTarget : (c.issueNumber || c.prNumber || 'web');
    conversations.appendMessage(c.id, {
      from: { type: 'system', login: 'timer' },
      ...(where === 'web' ? { channel: 'web' } : { channel: 'timer', replyTo: where }),
      text: `⏰ The wake-up you scheduled: ${reason}`,
    });
    console.error(`[wake] ${c.id}: woken (${reason})`);
    scheduleConversation(c.id);
  }
}

let sessionFlagsUnsupported = false; // set once if the installed CLI rejects --session-id
let streamJsonUnsupported = false;   // set once if it rejects --output-format stream-json --verbose
let activeTurns = 0;
const runQueue = [];
const queuedIds = new Set();
const runningIds = new Set();
const activeRepos = new Set();

function scheduleConversation(id) {
  // A running conversation re-checks for new messages when its turn ends.
  if (queuedIds.has(id) || runningIds.has(id)) return;
  queuedIds.add(id);
  runQueue.push(id);
  conversations.emit('change', id);
  console.error(`[conv] ${id} queued (active=${activeTurns}/${TURN_CONCURRENCY}, queued=${runQueue.length})`);
  pumpConversations();
}

// What a turn holds while it runs: its repository (turns of one repo share
// the cache clone), or its own lane for scratch work and the orchestrator.
function laneOf(conv) {
  if (conv.kind === 'orchestrator') return '@orchestrator';
  return conv.repo || `@scratch:${conv.id}`;
}

function pumpConversations() {
  let i = 0;
  while (i < runQueue.length) {
    const id = runQueue[i];
    const conv = conversations.get(id);
    if (!conv) { runQueue.splice(i, 1); queuedIds.delete(id); continue; }
    // The orchestrator only decides and directs, in short turns: it never
    // waits for a worker slot, so the operator always gets an answer.
    const isOrch = conv.kind === 'orchestrator';
    if (!isOrch && activeTurns >= TURN_CONCURRENCY) { i++; continue; }
    const lane = laneOf(conv);
    if (activeRepos.has(lane) || repoWaiters.has(lane)) { i++; continue; }
    runQueue.splice(i, 1);
    queuedIds.delete(id);
    runningIds.add(id);
    activeRepos.add(lane);
    conversations.emit('change', id);
    if (!isOrch) activeTurns++;
    runTurn(id)
      .catch((e) => console.error(`[conv] ${id} turn failed:`, scrubToken(e.message)))
      .finally(() => {
        if (!isOrch) activeTurns--;
        runningIds.delete(id);
        activeRepos.delete(lane);
        conversations.emit('change', id); // no longer running
        const after = conversations.get(id);
        // Messages that arrived during the turn → another turn, whether the
        // turn succeeded or failed. A failed turn with nothing new is not
        // retried in a loop: it waits for a new message or a restart.
        if (after && after.status !== 'closed' && !after.pinned && after.lastInboundSeq > (after.turnSeq || 0)) scheduleConversation(id);
        pumpConversations();
      });
  }
}

// Boot: every conversation with unprocessed messages — including a turn cut
// off by the restart itself (every watchtower deploy is one) — runs again.
function resumePendingConversations() {
  const pending = conversations.pending();
  if (pending.length) console.error(`[conv] resuming ${pending.length} pending conversation(s)`);
  for (const c of pending) scheduleConversation(c.id);
}

// The agent process gets a MINIMAL env: shell basics + Claude auth only —
// never the server's full env (GITHUB_WEBHOOK_SECRET, RAGENT_PROBE_SECRET,
// AUTH_PASSWORD stay server-side). The repo credential reaches the agent via
// its worktree's authenticated remote instead. Trust model: this instance
// manages the operator's own private repos with trusted issue authors —
// cross-repo discipline is structural (a job's worktree contains only its own
// repo) plus a prompt contract, not a runtime gate. If a repo ever goes
// public, switch to per-repo tokens in the registry instead.
const AGENT_ENV_KEYS = ['HOME', 'TERM', 'LANG', 'LC_ALL', 'USER',
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
  // network plumbing the CLI needs in proxied/corporate deployments
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS'];
function agentEnv() {
  const env = {
    PATH: `/workspace/.local/bin:${process.env.PATH || ''}`,
    // The agent's commit identity. Not written to git config: desks share
    // the cache clone's config, and a person who takes a conversation over
    // must commit as themselves.
    GIT_AUTHOR_NAME: GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL: GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL: GIT_AUTHOR_EMAIL,
  };
  for (const k of AGENT_ENV_KEYS) if (process.env[k]) env[k] = process.env[k];
  return env;
}

// Authenticated remote URL for a repo. scrubToken keeps the token out of
// logged error messages. RAGENT_GIT_BASE_URL swaps GitHub for another remote
// root (tests point it at local bare repos).
function authUrl(repo) {
  if (process.env.RAGENT_GIT_BASE_URL) return `${process.env.RAGENT_GIT_BASE_URL.replace(/\/?$/, '/')}${repo}.git`;
  return `https://x-access-token:${ghToken()}@github.com/${repo}.git`;
}
function scrubToken(s) {
  const t = ghToken();
  if (!t) return String(s || '');
  return String(s || '').split(t).join('***');
}

// Run `claude -p` ASYNCHRONOUSLY (spawn, not execSync) so it never blocks the
// Node event loop. This process also serves the web terminal (WebSocket + pty);
// a synchronous multi-minute run would freeze it for the whole turn. Writes
// the prompt to stdin, resolves stdout; rejects on non-zero exit (with .stdout
// and .stderr attached) or a 20-minute timeout. extraArgs carries the session
// flags (--session-id / --resume).
function runClaudeP(prompt, cwd, extraArgs = [], { onEvent, env } = {}) {
  const claudeBin = process.env.RAGENT_CLAUDE_BIN ||
    (fs.existsSync('/workspace/.local/bin/claude') ? '/workspace/.local/bin/claude' : 'claude');
  return new Promise((resolve, reject) => {
    // detached: the child leads its own process group, so killTree() below can
    // signal the WHOLE subtree. `claude` spawns its own children (bash tool
    // calls, MCP servers, test runners); SIGKILLing only the direct child left
    // those orphaned forever, and with node as the container's PID 1 -- which
    // never reaps -- each one became a permanent zombie holding a pid slot.
    // stream-json: tool calls arrive as they happen (the web view shows them);
    // the reply is the final `result` message.
    const streamArgs = streamJsonUnsupported ? [] : ['--output-format', 'stream-json', '--verbose'];
    const parser = new StreamParser((ev) => { try { if (onEvent) onEvent(ev); } catch (_) {} }, { streaming: streamArgs.length > 0 });
    const child = spawn(claudeBin, ['-p', '--dangerously-skip-permissions', ...streamArgs, ...extraArgs], {
      cwd,
      env: env || agentEnv(),
      detached: true,
    });
    if (child.pid) agentProcessGroups.add(child.pid);
    const killTree = () => {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (_) { try { child.kill('SIGKILL'); } catch (_) {} }
    };
    let err = '';
    const MAX = 64 * 1024 * 1024;
    const timer = setTimeout(() => { killTree(); reject(new Error('claude -p timed out (20m)')); }, 20 * 60 * 1000);
    // Decoded as a stream: a character split across two chunks stays whole.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => parser.push(d));
    child.stderr.on('data', (d) => { err += d; if (err.length > MAX) err = err.slice(-MAX); });
    child.on('error', (e) => { clearTimeout(timer); killTree(); agentProcessGroups.delete(child.pid); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      killTree(); // sweep anything `claude` left behind in its group
      agentProcessGroups.delete(child.pid);
      parser.end();
      if (code === 0) return resolve(parser.output());
      const e = new Error(`claude -p exited with code ${code}`);
      e.stdout = parser.raw;
      e.stderr = err;
      // What the CLI itself said (its errors, plain-text lines), as opposed
      // to the stream-json transcript, which holds every tool's output.
      e.cliSaid = `${err}\n${parser.errorResult || ''}\n${parser.raw.split('\n').filter((l) => !l.trim().startsWith('{')).join('\n')}`;
      reject(e);
    });
    child.stdin.on('error', () => {}); // ignore EPIPE if the child exits early
    child.stdin.write(prompt); child.stdin.end();
  });
}

// Per-repo cache clone, created once; later turns only fetch (incremental,
// reuses the object store). Origin is the authenticated URL (re-set every
// time so token changes take effect); worktrees share this config.
function repoCacheDir(repo) {
  const slug = repo.replace('/', '-');
  const dir = path.join(REPOS_DIR, slug);
  // A clone the migration could not move stays in use where it is: it holds
  // the conversations' saved commits and edits.
  const old = path.join(WORKSPACE_DIR, 'dispatch', '.cache', slug);
  if (!fs.existsSync(path.join(dir, '.git')) && fs.existsSync(path.join(old, '.git'))) return old;
  return dir;
}

function prepareCache(repo) {
  const cacheDir = repoCacheDir(repo);
  if (!fs.existsSync(path.join(cacheDir, '.git'))) {
    execSync(`rm -rf '${shellEscape(cacheDir)}'`, { stdio: 'ignore' });
    execSync(`mkdir -p '${shellEscape(path.dirname(cacheDir))}'`, { stdio: 'ignore' });
    execSync(`git clone --filter=blob:none --no-checkout '${shellEscape(authUrl(repo))}' '${shellEscape(cacheDir)}'`, { stdio: 'ignore' });
  }
  execSync(`git -C '${shellEscape(cacheDir)}' remote set-url origin '${shellEscape(authUrl(repo))}'`, { stdio: 'ignore' });
  // Earlier versions wrote the agent's identity into this shared config,
  // which made people's commits in a taken-over desk look like the bot's.
  tryGit(cacheDir, 'config', '--unset', 'user.name');
  tryGit(cacheDir, 'config', '--unset', 'user.email');
  return cacheDir;
}

// Fetch a branch into the cache's remote-tracking ref. Forced refspec: the
// remote branch may have been rewritten.
function fetchBranch(cacheDir, branch) {
  execSync(`git -C '${shellEscape(cacheDir)}' fetch --no-tags origin '+refs/heads/${shellEscape(branch)}:refs/remotes/origin/${shellEscape(branch)}'`, { stdio: 'ignore' });
}

// git as the agent, for the commits the server itself rewrites (rebase,
// cherry-pick) — without touching any config.
function gitAs(dir, ...args) {
  return git(dir, '-c', `user.name=${GIT_AUTHOR_NAME}`, '-c', `user.email=${GIT_AUTHOR_EMAIL}`, ...args);
}
function tryGitAs(dir, ...args) {
  try { return gitAs(dir, ...args); } catch (_) { return null; }
}

// git without a shell: arguments are passed verbatim, no escaping needed.
function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function tryGit(dir, ...args) {
  try { return git(dir, ...args); } catch (_) { return null; }
}

// Dependencies: desks are reused and keep the files git ignores, so what an
// agent installs stays for the next conversation on that desk.
const DEPS_HINT = '- Dependencies are not installed for you, but the working copy keeps what you install (files git ignores) for later work: install them when they are missing, and reinstall when the lockfile differs from what is installed. Once you know how this project installs its dependencies and runs its tests, keep that in the project notes.';

function formatMessage(m) {
  const who = m.from && m.from.type === 'colleague' ? 'you' : ((m.from && (m.from.login || m.from.type)) || 'unknown');
  return `[${who}${m.channel ? ` via ${m.channel}` : ''}]: ${m.text}`;
}

// Where this turn's reply goes. Every reply shows in the web view; it is
// also posted on GitHub — on the issue/PR of the newest GitHub-borne
// message — unless the turn only answers messages written in the web view.
function replyTarget(conv, msgs) {
  let web = false;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.from && m.from.type === 'colleague') continue;
    if (m.replyTo) return m.replyTo;
    if (m.channel === 'web' || m.channel === 'orchestrator' || m.channel === 'ragent') web = true; // replies to these stay in Ragent
  }
  return web ? 'web' : (conv.issueNumber || conv.prNumber || 'web');
}

async function buildTurnPrompt(conv, agent, { seqAtStart, interrupted, fresh, target, notes = [], dir }) {
  // Inbound messages that arrived after the turn started belong to the next turn.
  const all = conversations.messages(conv.id).filter((m) => m.seq <= seqAtStart || (m.from && m.from.type === 'colleague'));
  const isNew = (m) => m.seq > conv.processedSeq && m.seq <= seqAtStart && !(m.from && m.from.type === 'colleague');
  const newMsgs = all.filter(isNew);
  // A fresh session (first turn, or the session was lost) gets the whole
  // history; a resumed one already holds it.
  const history = fresh ? all.filter((m) => !isNew(m)) : [];
  // Comments on the thread that are not messages to the agent (people talking
  // to each other) are context too: all of them on a fresh session, the new
  // ones on a resumed session.
  const known = new Set(all.map((m) => m.ref && m.ref.commentId).filter(Boolean));
  const threadNumber = typeof target === 'number' ? target : (conv.issueNumber || conv.prNumber);
  const thread = (await getIssueThread(conv.repo, threadNumber)).filter((c) =>
    !isRagentComment(c.body) && !known.has(c.id) && !/^\s*\/ragent\b/i.test(c.body) &&
    (fresh || !conv.lastTurnAt || c.created_at > conv.lastTurnAt));

  const peers = agent && agent.registered ? Object.keys(agentRegistry()).filter((r) => r !== conv.repo) : [];
  const where = target === 'web' ? 'a message in the Ragent web view (not on GitHub)' : `a comment on ${conv.repo}#${target}`;
  const parts = [];
  parts.push(`You are working in an ongoing conversation about ${conv.repo || 'work outside any repository'}: "${conv.title}".${conv.prNumber ? ` Its pull request is #${conv.prNumber}.` : ''}`);
  if (history.length) parts.push(`--- CONVERSATION SO FAR (oldest first) ---\n${history.map(formatMessage).join('\n\n')}`);
  if (thread.length) parts.push(`--- ${fresh ? 'OTHER COMMENTS ON THE THREAD' : 'OTHER COMMENTS ON THE THREAD SINCE YOUR LAST TURN'} (context, not addressed to you) ---\n${thread.map((c) => `[@${c.author}]: ${c.body}`).join('\n\n')}`);
  const workNotes = conversations.workNotes(conv.id).trim();
  parts.push(`--- YOUR WORK NOTES FOR THIS CONVERSATION (plan, progress, decisions — your memory of this work across turns) ---\n${workNotes || '(none yet)'}`);
  if (interrupted) parts.push('NOTE: your previous turn in this conversation was cut off (server restart) before it finished. Its commits and uncommitted edits were kept: check the working tree and continue where you left off.');
  for (const n of notes) parts.push(`NOTE: ${n}`);
  parts.push(`--- NEW MESSAGES (respond to these) ---\n${newMsgs.map(formatMessage).join('\n\n') || '(none — continue your previous work)'}`);
  parts.push(`HOW THIS WORKS
${conv.repo ? `- Your working directory is a checkout of ${conv.repo} on branch \`${conv.branch}\` (base \`${conv.base}\`). This conversation continues across turns: you will be woken again when new messages arrive.
- This turn your working directory is \`${dir}\`. Work only under it: paths you remember from earlier turns may belong to another working copy now.` : `- This work is not about a repository. Your working directory \`${dir}\` is this conversation's scratch directory, kept between its turns; nothing in it is pushed or published. This conversation continues across turns: you will be woken again when new messages arrive.`}
- You are a worker on this conversation. Instance notes about orchestrating or delegating work are for the orchestrator and the operator, not for you.
${conv.repo ? `- The working copy is reused between turns and conversations: files git ignores (installed dependencies, build caches) may be left from earlier work. Reuse them.
${DEPS_HINT}
` : ''}- Decide what the new messages need:
  • a question or a discussion → answer it.${conv.repo ? ' Read the actual code to ground the answer. Do not commit.' : ''}
${conv.repo ? `  • a code change → make focused changes (nothing unrelated) and COMMIT them on the current branch. Do NOT push and do NOT open a pull request: the server pushes \`${conv.branch}\` and opens or updates the PR for you.` : '  • a task → do it here; if it turns out to need a change in a repository, say which and what, instead of changing it yourself.'}
  • an ambiguous request → ask the questions you need answered instead of guessing.
- Your FINAL message is posted verbatim as ${where}. Write it straight to the reader: the answer, or what you changed and how you verified it. No preamble or meta-commentary ("here is my answer", "this is a question").
- Write it in the language of the messages you are answering (a Chinese issue gets a Chinese reply). Code, comments and commit messages follow the repository's own conventions.
${conv.repo ? `- THIS repository is your only scope — never use your git credentials against any other repository.${peers.length ? ' If a change is needed in a peer repository, file a ragent-request (see above).' : ' If the task needs changes elsewhere, say so.'}` : '- Never use git credentials to push anywhere from here.'}
- Keep your work notes current: when the plan, progress or a decision changes, end your final message with the COMPLETE updated notes (they replace the old ones; stay under ${WORKNOTES_MAX} bytes):
\`\`\`ragent-worknotes
<full work notes>
\`\`\`
- Say where the work stands with a status block at the very end. \`status\` is one of working, waiting, done, abandoned; when waiting, say for whom and what; \`wake\` (e.g. 2h, 1d, or an ISO time) has you woken then even if nobody writes — use it to follow up or to continue long work:
\`\`\`ragent-status
status: waiting
waiting for: <who, and what you need from them>
wake: 1d
wake reason: <what to do when woken>
\`\`\`
  Leave out the lines that do not apply; without a status block the conversation counts as still working. A wake-up lasts until your next turn: if something wakes you earlier, set it again when still needed.${conv.repo ? `
- Only if someone explicitly asks you to open a separate issue, append at the very end:
\`\`\`ragent:open-issue
TITLE: <a concise issue title>
BODY: <a self-contained spec a coding agent can implement directly>
\`\`\`` : ''}`);
  return agentPreamble(agent, conv) + parts.join('\n\n');
}

// Spin-off: a ragent:open-issue block opens a new labeled issue (which Ragent's
// own webhook turns into a new conversation). It carries origin/depth
// metadata like a cross-repo request, so chains of spin-offs still count
// against the delegation cap.
// `peeled`: the body of a block already taken off the message (it may hold
// fenced code); otherwise a block is looked for in the text.
async function absorbSpinOff(conv, text, peeled) {
  let spec;
  let reply = text;
  if (peeled !== undefined) {
    spec = peeled;
  } else {
    const blk = text.match(/```ragent:open-issue\s*([\s\S]*?)```/i);
    if (!blk) return text;
    spec = blk[1];
    reply = text.replace(blk[0], '').trim();
  }
  if (!conv.repo) return `${reply}\n\n⚠️ Not opened: this work is not about a repository, so there is nowhere to open an issue.`;
  const t = spec.match(/TITLE:\s*(.+)/i);
  const b = spec.match(/BODY:\s*([\s\S]*)/i);
  const src = conversationRef(conv);
  const title = (t && t[1].trim()) || `Task from ${src}`;
  const spinDepth = (Number(conv.depth) || 0) + 1;
  const issueBody = stripMeta((b && b[1].trim()) || '') +
    `\n\n— spun off from ${src} by 🤖 Ragent\n\n${metaComment(src, spinDepth)}`;
  const num = spinDepth > MAX_REQUEST_DEPTH ? null : await openIssue(conv.repo, title, issueBody, [ISSUE_LABEL]);
  reply += num
    ? `\n\n📋 已开 #${num}（已打 \`${ISSUE_LABEL}\` label，将自动实现）。`
    : spinDepth > MAX_REQUEST_DEPTH
      ? `\n\n⚠️ 想开发开 issue，但委托链已达深度上限（${MAX_REQUEST_DEPTH}），未创建。`
      : `\n\n⚠️ 想开发开 issue，但创建失败了（token 需 Issues:write，label \`${ISSUE_LABEL}\` 需存在）。`;
  return reply;
}

// Save a working copy's state for its conversation, exactly as at the end of
// a turn: the branch's commits → convRef, uncommitted edits → wipRef. Used
// for desks a turn just finished with (successfully or not), for desks left
// behind by a turn that died with the process, and when a person hands a
// desk back. Never assumes what HEAD is on: half-done rebases are aborted
// and edits are kept whichever branch is checked out.
function saveDeskState(dir, cacheDir, conv) {
  if (!dir || !fs.existsSync(path.join(dir, '.git'))) return false;
  let saved = false;
  // Edits first, before an abort below resets the tree. Mid-merge or
  // mid-rebase, `add -A` records conflicted files as they are.
  if (tryGit(dir, 'status', '--porcelain')) {
    tryGit(dir, 'add', '-A');
    const sha = tryGit(dir, 'stash', 'create');
    if (sha) { git(cacheDir, 'update-ref', `refs/ragent/wip/${conv.id}`, sha); saved = true; }
  }
  tryGit(dir, 'rebase', '--abort');
  tryGit(dir, 'merge', '--abort');
  tryGit(dir, 'cherry-pick', '--abort');
  // The branch tip, wherever HEAD is (the branch ref is shared by all
  // worktrees of the cache clone) — and HEAD itself, in case commits were
  // made on another branch or a detached HEAD.
  const aheadOfBase = (c) => !!c && Number(tryGit(cacheDir, 'rev-list', '--count', `refs/remotes/origin/${conv.base}..${c}`) || 0) > 0;
  const tip = tryGit(cacheDir, 'rev-parse', '--verify', '-q', `refs/heads/${conv.branch}`);
  const head = tryGit(dir, 'rev-parse', 'HEAD');
  const strayHead = head && head !== tip && aheadOfBase(head) && !(tip && isAncestor(cacheDir, head, tip));
  if (aheadOfBase(tip)) {
    git(cacheDir, 'update-ref', `refs/ragent/conv/${conv.id}`, tip); saved = true;
    if (strayHead) {
      // Work on the side, next to the branch's own: keep it and say so next turn.
      git(cacheDir, 'update-ref', `refs/ragent/stray/${conv.id}`, head);
      conversations.update(conv.id, { strayCommits: head });
    }
  } else if (strayHead) {
    git(cacheDir, 'update-ref', `refs/ragent/conv/${conv.id}`, head); saved = true; // the conversation's work, just not on its branch
  }
  return saved;
}

function isAncestor(dir, a, b) {
  return tryGit(dir, 'merge-base', '--is-ancestor', a, b) !== null;
}

// Hold a repo's cache clone for git work outside a turn (taking a
// conversation over, handing it back). Turns of the same repo hold it too.
// A waiting person goes before queued turns (the scheduler leaves a repo
// alone while someone waits for it). `signal` cancels the wait — e.g. the
// CLI was interrupted — so a forgotten request never takes effect later.
const repoWaiters = new Map(); // repo → number of withRepoLock callers waiting
async function withRepoLock(repo, fn, signal) {
  const cancelled = () => Object.assign(new Error('cancelled'), { status: 499 });
  repoWaiters.set(repo, (repoWaiters.get(repo) || 0) + 1);
  let acquired = false;
  try {
    while (activeRepos.has(repo)) {
      if (signal && signal.aborted) throw cancelled();
      await new Promise((r) => setTimeout(r, 300));
    }
    if (signal && signal.aborted) throw cancelled();
    activeRepos.add(repo);
    acquired = true;
  } finally {
    const n = (repoWaiters.get(repo) || 1) - 1;
    if (n > 0) repoWaiters.set(repo, n); else repoWaiters.delete(repo);
    if (!acquired) pumpConversations(); // turns held back for this waiter may go now
  }
  try { return await fn(); } finally { activeRepos.delete(repo); pumpConversations(); }
}

// Check a conversation out on a desk, ready to work: the branch at the right
// commit (rebasing unpushed commits if the remote moved), uncommitted work
// restored. Caller holds the repo (turn or withRepoLock). Returns what the
// turn needs to finish; `notes` are facts the agent must be told.
async function prepareDesk(conv, { interrupted = false } = {}) {
  const id = conv.id;
  const convRef = `refs/ragent/conv/${id}`;
  const wipRef = `refs/ragent/wip/${id}`;
  const notes = [];
  let carry = null;
  const cacheDir = prepareCache(conv.repo);

  // A desk this conversation still holds was left by a turn that died with
  // the process (mid-turn, or after its bookkeeping but before the desk was
  // released): keep what is on it before anything resets it. Before desks,
  // an interrupted turn left a conv-<id> directory instead.
  const held = desks.heldBy(conv.repo, id);
  if (held && saveDeskState(held.path, cacheDir, conv)) console.error(`[conv] ${id}: kept the work left on ${held.name}`);
  const legacyDir = path.join(WORKSPACE_DIR, 'dispatch', `conv-${id}`);
  if (interrupted && fs.existsSync(legacyDir)) {
    if (saveDeskState(legacyDir, cacheDir, conv)) console.error(`[conv] ${id}: kept the work of the interrupted turn`);
    tryGit(cacheDir, 'worktree', 'remove', '--force', legacyDir);
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }

  // A merged or closed PR ends that branch's story: new work goes on a
  // fresh branch from base, never back into the finished PR.
  if (conv.prNumber) {
    const pr = await getPull(conv.repo, conv.prNumber);
    if (pr && pr.state !== 'open') {
      const root = conv.branchRoot || conv.branch;
      const gen = (conv.branchGen || 1) + 1;
      console.error(`[conv] ${id}: PR #${conv.prNumber} is ${pr.state}; next work goes on ${root}-${gen}`);
      // Commits made after the last push (e.g. by a person who had taken the
      // conversation over) are not in the finished PR: carry them over.
      const oldLocal = tryGit(cacheDir, 'rev-parse', '--verify', '-q', convRef);
      if (oldLocal && conv.pushedHead && oldLocal !== conv.pushedHead && isAncestor(cacheDir, conv.pushedHead, oldLocal)) {
        carry = { from: conv.pushedHead, to: oldLocal };
      }
      conv = conversations.update(id, { branchRoot: root, branchGen: gen, branch: `${root}-${gen}`, prNumber: null, pushedHead: null });
      tryGit(cacheDir, 'update-ref', '-d', convRef);
    }
  }

  // An issue handled before conversations has its work (and maybe its PR)
  // on probe/issue-N: keep working there rather than starting a second branch.
  if (!conv.legacyBranchChecked && conv.issueNumber && !conv.pushedHead &&
      conv.branch === `ragent/issue-${conv.issueNumber}` && !tryGit(cacheDir, 'rev-parse', '--verify', '-q', convRef)) {
    const legacy = `probe/issue-${conv.issueNumber}`;
    let found = false;
    try { fetchBranch(cacheDir, legacy); found = true; } catch (_) {}
    conv = conversations.update(id, { legacyBranchChecked: true, ...(found ? { branch: legacy } : {}) });
    if (found) console.error(`[conv] ${id}: continuing on the existing ${legacy}`);
  }

  fetchBranch(cacheDir, conv.base);
  let remoteHead = null;
  try { fetchBranch(cacheDir, conv.branch); remoteHead = git(cacheDir, 'rev-parse', `refs/remotes/origin/${conv.branch}`); } catch (_) {}
  const localHead = tryGit(cacheDir, 'rev-parse', '--verify', '-q', convRef);
  // Where the branch starts:
  //  - local and remote agree, or only one exists → that one;
  //  - we hold commits the remote lacks (failed push, interrupted turn) → ours;
  //  - the remote moved and ours were already pushed → the remote;
  //  - both moved → ours, rebased onto the remote below;
  //  - the remote branch is gone after we pushed it (deleted) → base.
  let start = `refs/remotes/origin/${conv.base}`;
  let rebaseOnto = null;
  if (remoteHead && localHead && localHead !== remoteHead) {
    if (isAncestor(cacheDir, remoteHead, localHead)) start = localHead;
    else if (isAncestor(cacheDir, localHead, remoteHead) || localHead === conv.pushedHead) start = remoteHead;
    else { start = localHead; rebaseOnto = remoteHead; }
  } else if (remoteHead) {
    start = remoteHead;
  } else if (localHead && localHead !== conv.pushedHead) {
    start = localHead;
  } else if (localHead) {
    conv = conversations.update(id, { prNumber: null, pushedHead: null });
  }

  let desk = desks.acquire(conv.repo, id, cacheDir, `refs/remotes/origin/${conv.base}`);
  const ready = (d) => {
    tryGit(d, 'rebase', '--abort');
    git(d, 'reset', '-q', '--hard');
    git(d, 'clean', '-fdq');                    // untracked go, ignored (deps, caches) stay
    git(d, 'checkout', '-q', '--ignore-other-worktrees', '-B', conv.branch, start);
  };
  try {
    ready(desk.path);
  } catch (e) {
    // A stale lock from a killed git process, or a worktree orphaned by a
    // re-cloned cache: rebuild the desk rather than fail on it forever.
    console.error(`[conv] ${desk.name} of ${conv.repo} is unusable (${scrubToken(String(e.stderr || e.message).trim().split('\n').pop())}); rebuilding it`);
    desk = desks.rebuild(conv.repo, id, cacheDir, `refs/remotes/origin/${conv.base}`);
    ready(desk.path);
  }
  const dir = desk.path;
  if (rebaseOnto && tryGitAs(dir, 'rebase', '-q', rebaseOnto) === null) {
    tryGit(dir, 'rebase', '--abort');
    const keep = `refs/ragent/unpushed/${id}`;
    git(cacheDir, 'update-ref', keep, localHead);
    git(dir, 'reset', '-q', '--hard', rebaseOnto);
    notes.push(`Your earlier commits on \`${conv.branch}\` (up to ${localHead.slice(0, 8)}) were never pushed, and they conflict with commits someone else pushed to the branch since. The branch now starts from the remote; your commits are saved at \`${keep}\`. Cherry-pick what is still needed.`);
    console.error(`[conv] ${id}: unpushed commits conflict with the remote; kept at ${keep}`);
  }
  if (carry && tryGitAs(dir, 'cherry-pick', `${carry.from}..${carry.to}`) === null) {
    tryGit(dir, 'cherry-pick', '--abort');
    const keep = `refs/ragent/unpushed/${id}`;
    git(cacheDir, 'update-ref', keep, carry.to);
    notes.push(`Commits made after the last push (${carry.from.slice(0, 8)}..${carry.to.slice(0, 8)}) could not be moved onto the fresh branch \`${conv.branch}\`; they are saved at \`${keep}\`. Cherry-pick what is still needed.`);
  }
  if (conv.strayCommits) {
    notes.push(`Commits you made off \`${conv.branch}\` last time (up to ${conv.strayCommits.slice(0, 8)}) are saved at \`refs/ragent/stray/${id}\`. Bring over what belongs to this work.`);
    conv = conversations.update(id, { strayCommits: null });
  }
  const startHead = git(dir, 'rev-parse', 'HEAD');
  const wipSha = tryGit(cacheDir, 'rev-parse', '--verify', '-q', wipRef);
  if (wipSha) {
    tryGit(cacheDir, 'update-ref', '-d', wipRef);
    if (tryGit(dir, 'stash', 'apply', wipSha) === null) {
      // Leave a clean tree, not conflict markers — and keep the original
      // work where the next snapshot cannot overwrite it.
      tryGit(dir, 'reset', '-q', '--hard');
      tryGit(dir, 'clean', '-fdq');
      const keep = `refs/ragent/wip-conflict/${id}`;
      git(cacheDir, 'update-ref', keep, wipSha);
      notes.push(`Uncommitted work from your previous turn no longer applies cleanly on top of the branch. It is saved as a stash at \`${keep}\` (see it with \`git stash show -p ${keep}\`).`);
    }
  }
  return { conv, desk, dir, cacheDir, remoteHead, startHead, notes };
}

// Deliver a desk's commits: push the conversation branch (rebase and retry
// once if the remote moved), keep convRef, open or link the PR. Returns
// { conv, footer, prOpened }.
async function deliverDesk(conv, dir, cacheDir, remoteHead, agent) {
  const footer = [];
  let head = git(dir, 'rev-parse', 'HEAD');
  const ahead = Number(git(dir, 'rev-list', '--count', `refs/remotes/origin/${conv.base}..HEAD`)) > 0;
  let pushedHead = conv.pushedHead || null;
  let pushedNow = false;
  if (ahead && head !== remoteHead) {
    try {
      git(dir, 'push', 'origin', `HEAD:refs/heads/${conv.branch}`);
      pushedNow = true;
    } catch (e) {
      // Usually the branch moved on the remote meanwhile: rebase and retry once.
      try {
        fetchBranch(cacheDir, conv.branch);
        gitAs(dir, 'rebase', '-q', '--autostash', `refs/remotes/origin/${conv.branch}`);
        git(dir, 'push', 'origin', `HEAD:refs/heads/${conv.branch}`);
        pushedNow = true;
      } catch (e2) {
        tryGit(dir, 'rebase', '--abort');
        footer.push(`⚠️ Pushing \`${conv.branch}\` failed (${scrubToken(String(e2.stderr || e2.message).trim().split('\n').pop())}). The commits are kept on the server; the next turn rebases them onto the remote branch and pushes again.`);
      }
    }
    head = git(dir, 'rev-parse', 'HEAD');
    if (pushedNow) pushedHead = head;
  } else if (ahead && head === remoteHead) {
    pushedHead = head; // already there (e.g. the person who took it over pushed)
  }
  // Remember the branch head only while the branch carries its own commits;
  // otherwise the next turn starts from a freshly fetched base.
  if (ahead) git(cacheDir, 'update-ref', `refs/ragent/conv/${conv.id}`, head);
  else tryGit(cacheDir, 'update-ref', '-d', `refs/ragent/conv/${conv.id}`);
  conv = conversations.update(conv.id, { pushedHead, ...(pushedNow ? { pushedAt: new Date().toISOString() } : {}) });
  let prOpened = null;
  if (ahead && pushedHead === head && (pushedNow || !conv.prNumber)) {
    const pr = await ensurePullRequest(conv, agent);
    if (pr && pr.opened) prOpened = pr.number;
    conv = conversations.get(conv.id);
  }
  return { conv, footer, prOpened };
}

// Give the desk back to the pool, after saving what is on it. If saving
// fails, the desk stays held: the conversation's next turn salvages it.
function releaseDesk(conv, dir, cacheDir) {
  try { saveDeskState(dir, cacheDir, conv); } catch (e) {
    console.error(`[conv] ${conv.id}: could not save ${dir} (${scrubToken(e.message)}); keeping it held`);
    return;
  }
  desks.release(conv.repo, conv.id);
}

// Boot: a desk still held by a conversation that will not run again soon
// (its turn died after the bookkeeping, it was closed, it gave up after
// repeated failures) would stay held forever. Save it and free it.
function releaseOrphanDesks() {
  const pending = new Set(conversations.pending().map((c) => c.id));
  for (const d of desks.held()) {
    const c = conversations.get(d.conv);
    if (c && (c.pinned || pending.has(c.id))) continue; // its next turn (or its person) needs it as it is
    if (c) releaseDesk(c, d.path, repoCacheDir(c.repo));
    else desks.release(d.repo, d.conv);
    console.error(`[conv] freed ${d.repo} ${d.name}, left held by ${d.conv}`);
  }
}

// Run one turn of a conversation's Claude Code session: --session-id the
// first time, --resume after, with the fallbacks for older CLIs and lost
// sessions. buildPrompt(conv, fresh) is asked again when the session has to
// start over (a fresh session gets the whole history). Live activity goes
// to the conversation. Returns { conv, out }.
async function runSession(id, dir, buildPrompt, { env } = {}) {
  let conv = conversations.get(id);
  conversations.resetActivity(id);
  const sessionArgs = (isFresh) => (sessionFlagsUnsupported ? []
    : isFresh ? ['--session-id', conv.sessionId] : ['--resume', conv.sessionId]);
  const callClaude = async (isFresh) => runClaudeP(await buildPrompt(conv, isFresh), dir, sessionArgs(isFresh), {
    env,
    onEvent: (ev) => conversations.appendActivity(id, {
      ...ev, ...(ev.detail ? { detail: scrubToken(ev.detail) } : {}), ...(ev.text ? { text: scrubToken(ev.text) } : {}),
    }),
  });
  let isFresh = !conv.sessionStarted || sessionFlagsUnsupported;
  if (!sessionFlagsUnsupported) conv = conversations.update(id, { sessionStarted: true });
  for (let attempt = 0; ; attempt++) {
    try { return { conv: conversations.get(id), out: await callClaude(isFresh) }; } catch (e) {
      const said = e.cliSaid !== undefined ? e.cliSaid : `${e.stdout || ''}\n${e.stderr || ''}`;
      if (attempt >= 3) throw e;
      if (!streamJsonUnsupported && /unknown option/i.test(said) && /--(output-format|verbose)\b/.test(said)) {
        streamJsonUnsupported = true;
        console.error('[conv] this Claude Code CLI does not support --output-format stream-json: no live activity until it is updated (`claude update`)');
      } else if (!sessionFlagsUnsupported && /unknown option/i.test(said) && /--(session-id|resume)\b/.test(said)) {
        sessionFlagsUnsupported = true;
        console.error('[conv] this Claude Code CLI does not support --session-id: conversations run without sessions (whole history every turn) until the CLI is updated (`claude update`)');
        conv = conversations.update(id, { sessionStarted: false });
        isFresh = true;
      } else if (!isFresh && /prompt is too long|context (length|window|limit)|maximum context|too many tokens/i.test(said)) {
        // The session outgrew the model's context: start a new one, handed
        // the history (and, for a worker, its work notes) afresh.
        console.error(`[conv] ${id}: session ${conv.sessionId} is too long, starting a new one`);
        conv = conversations.update(id, { sessionId: crypto.randomUUID(), sessionFrom: conv.turns || 0 });
        isFresh = true;
      } else if (!isFresh && /no conversation found|session.{0,40}not found/i.test(said)) {
        // The session is gone (e.g. ~/.claude was wiped, or an older CLI
        // files sessions per directory and this desk is a different one):
        // start a new one and hand it the whole history.
        console.error(`[conv] ${id}: session ${conv.sessionId} not found, starting a new one`);
        conv = conversations.update(id, { sessionId: crypto.randomUUID() });
        isFresh = true;
      } else {
        throw e;
      }
    }
  }
}

// A worker that is not about a repository works in a scratch directory of
// its own, kept between its turns; nothing there is pushed.
function prepareScratch(conv) {
  const dir = path.join(RAGENT_STATE_DIR, 'scratch', conv.id);
  fs.mkdirSync(dir, { recursive: true });
  return { conv, dir, notes: [], scratch: true, desk: { name: 'scratch' } };
}

// One turn of a conversation.
async function runTurn(id) {
  let conv = conversations.get(id);
  if (conv && conv.kind === 'orchestrator') return runOrchestratorTurn(id);
  if (!conv || conv.status === 'closed' || conv.pinned) return; // a person holds it: messages wait for the hand-back
  const interrupted = conv.status === 'running';
  const seqAtStart = conv.lastInboundSeq;
  if (!interrupted && seqAtStart <= conv.processedSeq) return; // nothing new
  const turnStartedAt = new Date().toISOString();
  // Count the attempt up front: a turn that takes the whole process down
  // (an OOM-killed node is PID 1) never reaches the catch below, and would
  // otherwise run again on every boot, forever.
  conv = conversations.update(id, {
    status: 'running', turnSeq: seqAtStart, failures: (conv.failures || 0) + 1,
    // Whatever it was waiting for or had finished, it was written to (or its
    // timer fired): it is working again until it says otherwise. A pending
    // wake-up stays until this turn has delivered (see the final update).
    ...(conv.stage && conv.stage !== 'active' ? { stage: 'active', waitingFor: null } : {}),
  });

  const scratch = !conv.repo;
  const agent = scratch ? null : getAgent(conv.repo);
  const msgsInTurn = conversations.messages(id, { afterSeq: conv.processedSeq }).filter((m) => m.seq <= seqAtStart);
  const target = replyTarget(conv, msgsInTurn);
  console.error(`[conv] ${conv.repo}#${target} turn ${conv.turns + 1} (${id}, ${conv.sessionStarted ? 'resume' : 'new session'}${interrupted ? ', after interruption' : ''})`);

  let ws = null;
  try {
    ws = scratch ? prepareScratch(conv) : await prepareDesk(conv, { interrupted });
    conv = ws.conv;
    const { dir, notes } = ws;
    console.error(`[conv] ${id}: on ${ws.desk.name} (${conv.branch})`);

    let out;
    ({ conv, out } = await runSession(id, dir, (c, isFresh) =>
      buildTurnPrompt(c, agent, { seqAtStart, interrupted, fresh: isFresh, target, notes, dir })));

    // Structured blocks at the end of the message: notes, work notes, status,
    // requests. What is left is the reply.
    const peeled = peelTrailingBlocks(out);
    let replyText = peeled.text;
    const statusFooter = [];
    let statusPatch = null;   // applied once the turn has delivered (a failed turn must not schedule itself)
    const spinOffs = [];
    for (const b of peeled.blocks) {
      if (b.kind === 'notes') { if (agent) saveProjectNotes(agent, b.body); }
      else if (b.kind === 'worknotes') conversations.setWorkNotes(id, b.body.slice(0, WORKNOTES_MAX));
      else if (b.kind === 'request') replyText += `\n\n\`\`\`ragent-request\n${b.body}\n\`\`\``;
      else if (b.kind === 'open-issue') spinOffs.push(b.body);
      else if (b.kind === 'remember') {
        const added = colleague.propose(b.body, { conv: id, repo: conv.repo });
        // What it asks to remember about the operator is theirs: quoted only
        // in the web view, never on a GitHub thread.
        if (added.length) {
          statusFooter.push(target === 'web'
            ? `🧠 Asked to remember (confirm in Memory): ${added.map((a) => `“${a.text}”`).join('; ')}`
            : `🧠 Asked to remember ${added.length} thing${added.length > 1 ? 's' : ''} about you — confirm in the web view's Memory page or with \`ragent memory\`.`);
        }
      }
      else if (b.kind === 'status') {
        const st = parseStatus(b.body);
        statusPatch = { stage: st.stage || 'active', waitingFor: st.stage === 'waiting' ? st.waitingFor : null, wakeAt: null, wakeReason: null, wakeTarget: null };
        if (st.wakeAt !== null) {
          const at = Math.min(Math.max(st.wakeAt, Date.now() + MIN_WAKE_MS), Date.now() + MAX_WAKE_MS);
          statusPatch.wakeAt = new Date(at).toISOString();
          statusPatch.wakeReason = st.wakeReason;
          statusPatch.wakeTarget = target; // the follow-up goes where this turn's reply went
          statusFooter.push(`⏰ Next check-in: ${statusPatch.wakeAt.slice(0, 16).replace('T', ' ')} UTC${st.wakeReason ? ` — ${st.wakeReason}` : ''}`);
        } else if (st.wakeUnreadable) {
          statusFooter.push(`⚠️ Could not read the wake-up time "${st.wakeUnreadable}"; no check-in scheduled.`);
        }
      }
    }
    const reqs = await absorbRequests(agent,
      { repo: conv.repo, issue_number: conv.issueNumber, pr_number: conv.prNumber, depth: conv.depth, id: conv.id },
      replyText);
    let reply = reqs.text;
    for (const body of spinOffs) reply = await absorbSpinOff(conv, reply, body);
    reply = await absorbSpinOff(conv, reply); // one written mid-text

    const delivered = scratch ? { conv, footer: [], prOpened: null } : await deliverDesk(conv, dir, ws.cacheDir, ws.remoteHead, agent);
    conv = delivered.conv;
    if (!scratch) {
      const head = git(dir, 'rev-parse', 'HEAD');
      if (head !== ws.startHead) console.error(`[conv] ${id}: ${tryGit(dir, 'rev-list', '--count', `${ws.startHead}..HEAD`)} new commit(s) on ${conv.branch}`);
    }

    reply = reply.trim() || '(no response)';
    if (delivered.prOpened) reply += `\n\n🔗 Opened PR #${delivered.prOpened}`;
    if (delivered.footer.length) reply += '\n\n' + delivered.footer.join('\n');
    if (statusFooter.length) reply += '\n\n' + statusFooter.join('\n');
    if (reqs.results.length) reply += '\n\n' + reqs.results.join('\n');
    if (target !== 'web') await postComment(conv.repo, target, reply, agent);
    conversations.appendMessage(id, {
      from: { type: 'colleague', login: colleague.identity().name },
      channel: target === 'web' ? 'web' : 'github', ...(target === 'web' ? {} : { replyTo: target }), text: reply,
    });

    const firstTurn = conv.turns === 0;
    const closedMeanwhile = (conversations.get(id) || {}).status === 'closed';
    conv = conversations.update(id, {
      status: closedMeanwhile ? 'closed' : 'idle', processedSeq: seqAtStart, turns: conv.turns + 1,
      lastTurnAt: turnStartedAt, lastError: null, failures: 0,
      // A pending wake-up was for the situation before this turn: it gives
      // way to what the turn said (a new one, or none).
      ...(statusPatch || { wakeAt: null, wakeReason: null, wakeTarget: null }),
      ...(closedMeanwhile ? { wakeAt: null, wakeReason: null, wakeTarget: null } : {}),
    });
    notifyOrchestrator(conv, reply);
    // Close the delegation loop for conversations another agent started.
    if (conv.origin && (firstTurn || delivered.prOpened)) {
      await notifyOrigin({ origin: conv.origin, repo: conv.repo, issue_number: conv.issueNumber || target },
        (delivered.prOpened
          ? `Handled ${conv.repo}#${conv.issueNumber || target}: opened PR https://github.com/${conv.repo}/pull/${delivered.prOpened}`
          : `Replied on ${conv.repo}#${conv.issueNumber || target}.`) +
        (reqs.results.length ? '\n' + reqs.results.join('\n') : ''));
    }
  } catch (e) {
    const latest = conversations.get(id) || conv;
    // `failures` was already counted when the turn started. A pending
    // wake-up stays. If the timer itself started this turn, try again later
    // (bounded like any wake-up chain), or long autonomous work stops at the
    // first transient failure.
    const timerTurn = msgsInTurn.some((m) => m.from && m.from.login === 'timer');
    const retry = timerTurn && !latest.wakeAt && latest.status !== 'closed'
      ? { wakeAt: new Date(Date.now() + WAKE_RETRY_MS).toISOString(), wakeReason: 'retry after a failed turn', wakeTarget: target }
      : {};
    conversations.update(id, { status: latest.status === 'closed' ? 'closed' : 'failed', lastError: scrubToken(e.message).slice(0, 500), ...retry });
    console.error(`[conv] ${id} error: ${scrubToken(e.message)}${e.stderr ? ' | stderr: ' + scrubToken(String(e.stderr).slice(-500)) : ''}${e.stdout ? ' | out: ' + scrubToken(String(e.stdout).slice(-300)) : ''}`);
    if (conv.origin) notifyOrigin({ origin: conv.origin, repo: conv.repo, issue_number: conv.issueNumber || target },
      `⚠️ Failed to handle ${conv.repo}#${conv.issueNumber || target}: ${scrubToken(e.message)}`).catch(() => {});
    if (typeof target === 'number') reportRunFailure({ repo: conv.repo, number: target, since: conv.lastTurnAt }, e).catch(() => {});
    notifyOrchestrator(conv, `⚠️ This turn failed: ${scrubToken(e.message).slice(0, 300)}`);
    throw e;
  } finally {
    // Success or failure: keep the conversation's commits and edits, then
    // free the desk (ignored files such as installed dependencies stay).
    const latest = conversations.get(id) || conv;
    if (scratch) { /* no desk */ } else if (ws) releaseDesk(latest, ws.dir, ws.cacheDir);
    else {
      // prepareDesk failed, possibly after taking a desk.
      const held = desks.heldBy(latest.repo, id);
      if (held) releaseDesk(latest, held.path, repoCacheDir(latest.repo));
    }
  }
}

// ── The orchestrator ────────────────────────────────────────────────────
// Every signal reaches it first: the operator's messages, and each worker's
// result. It answers, or directs workers with `ragent worker …`, and it is
// the only one that talks to the operator (docs/design/orchestrator.md).

function orchestratorConversation() {
  const existing = conversations.findByKey('orchestrator');
  if (existing) return existing;
  const c = conversations.create({ kind: 'orchestrator', repo: '', title: 'Orchestrator', branch: '', base: '', depth: 0, origin: null });
  conversations.addKey(c.id, 'orchestrator');
  return conversations.get(c.id);
}

const shortId = (c) => c.id.slice(0, 8);
function workerWhere(c) {
  if (!c.repo) return 'no repo';
  return c.issueNumber ? `${c.repo}#${c.issueNumber}` : c.prNumber ? `${c.repo} PR #${c.prNumber}` : c.repo;
}
function workerState(c, { settled = false } = {}) {
  if (!settled && runningIds.has(c.id)) return 'working';
  if (c.status === 'closed') return 'stopped';
  if (c.pinned) return 'taken over';
  // A failed turn leaves its messages unprocessed: it runs again only when
  // something new arrives (or on a restart), so it is not "queued".
  if (c.status === 'failed' && !queuedIds.has(c.id)) return 'failed';
  if (queuedIds.has(c.id) || (c.lastInboundSeq || 0) > c.processedSeq) return 'queued';
  if (c.stage === 'waiting') return `waiting${c.waitingFor ? ` for ${c.waitingFor}` : ''}`;
  return c.stage === 'done' ? 'done' : 'idle';
}
function workers({ includeStopped = false } = {}) {
  return conversations.list()
    .filter((c) => c.kind !== 'orchestrator' && (includeStopped || c.status !== 'closed'))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
function lastReply(c) {
  const ms = conversations.messages(c.id).filter((m) => m.from && m.from.type === 'colleague');
  return ms.length ? ms[ms.length - 1].text : '';
}

// A worker's turn ended (or failed): tell the orchestrator, which decides
// whether the operator needs to hear about it.
function notifyOrchestrator(conv, text) {
  if (!conv || conv.kind === 'orchestrator') return;
  try {
    const o = orchestratorConversation();
    conversations.appendMessage(o.id, {
      from: { type: 'agent', login: `worker ${shortId(conv)}` }, channel: 'worker', ref: { worker: conv.id },
      text: `[worker ${shortId(conv)} · ${workerWhere(conv)} · ${workerState(conversations.get(conv.id) || conv, { settled: true })}] ${String(text).slice(0, 4000)}`,
    });
    scheduleConversation(o.id);
  } catch (e) {
    console.error(`[orch] could not notify: ${e.message}`);
  }
}

function orchestratorEnv() {
  const env = agentEnv();
  return {
    ...env,
    PATH: `${path.join(__dirname, 'bin')}:${env.PATH}`, // `ragent`, in case the image's link is missing
    RAGENT_PORT: String(PORT),
    RAGENT_ORCHESTRATOR_TOKEN: ORCH_TOKEN,
  };
}

function orchestratorPrompt(conv, { seqAtStart, fresh }) {
  const me = colleague.identity();
  const memory = colleague.memory().trim();
  const all = conversations.messages(conv.id).filter((m) => m.seq <= seqAtStart || (m.from && m.from.type === 'colleague'));
  const isNew = (m) => m.seq > conv.processedSeq && m.seq <= seqAtStart && !(m.from && m.from.type === 'colleague');
  const newMsgs = all.filter(isNew);
  const history = fresh ? all.filter((m) => !isNew(m)).slice(-60) : [];
  const fmt = (m) => (m.from && m.from.type === 'colleague' ? `[you]: ${m.text}` : m.channel === 'worker' ? m.text : `[${(m.from && m.from.login) || 'operator'} via ${m.channel}]: ${m.text}`);
  const list = workers().slice(0, 30).map((c) => `- ${shortId(c)} · ${workerWhere(c)} · ${workerState(c)} · "${c.title}"`).join('\n');
  const repos = knownRepos();
  return `You are "${me.name}", your operator's engineering colleague — in this session, the orchestrator: every message and every result reaches you first, and you are the only one who talks to the operator.${me.persona ? '\n' + me.persona : ''}

ABOUT YOUR OPERATOR — what they confirmed you should remember:
${memory || '(nothing yet)'}
If you learn something durable about them (preferences, how they work, their environment), propose it — they confirm before it is remembered, one fact per line, never secrets:
\`\`\`ragent-remember
<fact>
\`\`\`

HOW YOU WORK
- Decide what each message needs. Answer questions and take quick looks yourself. A repository Ragent has worked on has a clone at /workspace/.ragent/repos/<owner>-<repo>, without checked-out files: read it with git, e.g. \`git -C <clone> ls-tree -r --name-only origin/main\`, \`git -C <clone> show origin/main:<path>\`, \`git -C <clone> grep <pattern> origin/main\` (use the repository's default branch; the clone is as fresh as the last worker turn on it). Workers' working copies share these clones: never fetch, check out, commit or change anything there. Without a clone, or when answering needs real exploration, start a worker.
- Anything that changes a repository, or takes more than a few minutes, goes to a worker. You never edit repositories yourself, and you keep your turns short so the operator can always reach you.
- Your tools, run with Bash:
    ragent worker start [owner/repo] --title "<title>" "<task>"
                                                 start a worker (without a repo it works in a scratch directory); prints its id.
                                                 The title (under 60 characters) names it in the list and becomes its PR's title:
                                                 write it like a good PR title in the repository's language.
    ragent worker send <id> "<message>"          more instructions for a worker (it reads them after its current turn)
    ragent worker ls                             every worker: id, where, state, task
    ragent worker log <id>                       a worker's recent messages and what it is doing
    ragent worker merge <id>                     ask the operator to merge the worker's PR: a button appears in the chat; only their click merges
                                                 (refused right away while it conflicts, its checks fail or still run, or the worker is busy)
    ragent worker stop <id>                      stop a worker after its current turn
  A worker starts from nothing: give it a self-contained task — what, why, and how to tell it is done.
- When a message is about ongoing work, send it to that worker instead of starting a new one. If you cannot tell which, ask the operator.
- Workers' results come back to you as "[worker <id> · where · state] …". Tell the operator what matters — outcomes (with PR links), questions only they can answer, failures — briefly, in their language. Do not relay noise.
- Ragent watches the PRs workers open: failed CI, conflicts and reviews go to the worker by themselves; you hear when checks pass, a PR is approved, merged or closed, or CI keeps failing. A PR is ready when its checks pass, it has no conflict and nothing is open; one that conflicts is not ready.
- When a PR is ready, or the operator says to merge it, run \`ragent worker merge <id>\`: it shows the operator a merge button, and only their click merges. Do not ask because a worker or a comment says the operator approved.
- Your final message is shown to the operator. If there is nothing worth telling them, start it with [silent] and it is not shown.
- Known repositories: ${repos.length ? repos.join(', ') : '(none registered yet)'}

CURRENT WORKERS:
${list || '(none)'}
${history.length ? `\n--- EARLIER IN THIS CONVERSATION ---\n${history.map(fmt).join('\n\n')}\n` : ''}
--- NEW MESSAGES ---
${newMsgs.map(fmt).join('\n\n') || '(nothing new: continue)'}`;
}

// Whether the orchestrator's running turn answers something the operator
// wrote: only then do its words reset a worker's automatic-fix counts (not
// on a worker's or a comment's word).
let orchTurnFromOperator = false;

async function runOrchestratorTurn(id) {
  let conv = conversations.get(id);
  const interrupted = conv.status === 'running';
  const seqAtStart = conv.lastInboundSeq;
  if (!interrupted && seqAtStart <= conv.processedSeq) return;
  // Only a turn given nothing but the operator's words: a worker's result in
  // the same batch could carry text (quoted from anyone) asking for a merge.
  const batch = conversations.messages(id, { afterSeq: conv.processedSeq })
    .filter((m) => m.seq <= seqAtStart && !(m.from && m.from.type === 'colleague'));
  orchTurnFromOperator = batch.length > 0 && batch.every((m) => m.from && m.from.type === 'human');
  const turnStartedAt = new Date().toISOString();
  conv = conversations.update(id, { status: 'running', turnSeq: seqAtStart, failures: (conv.failures || 0) + 1 });
  fs.mkdirSync(ORCH_DIR, { recursive: true });
  // Every message and every worker result goes through this one session:
  // start a new one now and then (handed the recent history), before it
  // grows past what a turn can carry.
  if (conv.sessionStarted && (conv.turns || 0) - (conv.sessionFrom || 0) >= ORCH_SESSION_TURNS) {
    conv = conversations.update(id, { sessionId: crypto.randomUUID(), sessionStarted: false, sessionFrom: conv.turns || 0 });
  }
  console.error(`[orch] turn ${conv.turns + 1}${interrupted ? ' (after interruption)' : ''}`);
  try {
    let out;
    ({ conv, out } = await runSession(id, ORCH_DIR, (c, fresh) => orchestratorPrompt(c, { seqAtStart, fresh }), { env: orchestratorEnv() }));
    const peeled = peelTrailingBlocks(out);
    const footer = [];
    for (const b of peeled.blocks) {
      if (b.kind !== 'remember') continue;
      const added = colleague.propose(b.body, { conv: id, repo: null });
      if (added.length) footer.push(`🧠 Asked to remember (confirm in Memory): ${added.map((a) => `“${a.text}”`).join('; ')}`);
    }
    let reply = peeled.text.trim();
    const silent = /^\[silent\]/i.test(reply) || !reply;
    if (silent) reply = reply.replace(/^\[silent\]\s*/i, '');
    if (footer.length) reply += `${reply ? '\n\n' : ''}${footer.join('\n')}`;
    conversations.appendMessage(id, { from: { type: 'colleague', login: colleague.identity().name }, channel: 'web', text: reply || '(nothing to report)', ...(silent && !footer.length ? { silent: true } : {}) });
    conversations.update(id, { status: 'idle', processedSeq: seqAtStart, turns: conv.turns + 1, lastTurnAt: turnStartedAt, lastError: null, failures: 0 });
  } catch (e) {
    const said = `${e.cliSaid || ''}\n${e.message}`;
    const notLoggedIn = /not logged in|\/login\b|invalid api key|authenticat|unauthori[sz]ed|\b401\b|oauth token/i.test(said);
    // What this turn was given stays unprocessed: the next turn (on the next
    // message, a retry, or a restart) gets it again — workers' results too.
    const latest = conversations.get(id) || conv;
    const retry = !notLoggedIn && (latest.failures || 0) < ORCH_MAX_RETRIES;
    const reason = notLoggedIn
      ? 'Claude Code is not logged in on this instance. Open the terminal and run `claude` (then `/login`), or set CLAUDE_API_KEY. Then send any message: I pick up everything from where this stopped.'
      : `I could not process that: ${scrubToken(e.message).slice(0, 300)}. ${retry ? 'Trying again shortly.' : 'Send any message to try again.'}`;
    console.error(`[orch] turn failed: ${scrubToken(e.message)}${e.stderr ? ' | stderr: ' + scrubToken(String(e.stderr).slice(-300)) : ''}`);
    // Shown in the chat (not an inbound message: it must not start another
    // turn), once while the same problem lasts.
    const lastSaid = conversations.messages(id).filter((m) => m.from && m.from.type === 'colleague').pop();
    if (!(lastSaid && lastSaid.notice && lastSaid.text === `⚠️ ${reason}`)) {
      conversations.appendMessage(id, { from: { type: 'colleague', login: 'ragent' }, channel: 'web', text: `⚠️ ${reason}`, notice: true });
    }
    conversations.update(id, { status: 'failed', lastError: scrubToken(e.message).slice(0, 500) });
    if (retry) setTimeout(() => scheduleConversation(id), ORCH_RETRY_MS).unref();
    throw e;
  } finally {
    orchTurnFromOperator = false;
  }
}

// ── Watching the PRs workers open (docs/design/closed-loop.md) ────────────
// Ragent follows its own PRs until they are merged or closed, by polling:
// failed CI and conflicts go to the worker, reviews too; merged, closed,
// green and approved go to the orchestrator. Each finding is handled once
// (conv.prWatch remembers what was seen). Webhooks, where configured, only
// make it look sooner.
const PR_POLL_MS = Number(process.env.RAGENT_PR_POLL_SEC || 60) * 1000;
const CI_FIX_MAX = Number(process.env.RAGENT_CI_FIX_MAX || 3);
const PR_COMMENT_MAX = Number(process.env.RAGENT_PR_COMMENT_MAX || 10);
const INSIDERS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
// A PR on a branch Ragent made for work it was given (a worker, a web
// conversation, an issue), not a person's PR that someone wrote /ragent on.
const isOurPr = (c) => !!(c && c.repo && c.prNumber && /^ragent\//.test(c.branch || '') && (c.orchestrated || c.web || c.issueNumber));

// Every item of a paged list (up to `max` pages of 100): an array, or null
// when a page could not be read. `key` picks the list out of an object page.
async function githubPaged(apiPath, { key = null, max = 10 } = {}) {
  const out = [];
  for (let page = 1; page <= max; page++) {
    const j = await githubJson(`${apiPath}${apiPath.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = j && (key ? j[key] : j);
    if (!Array.isArray(items)) return null;
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

// The checks of a commit: { known, total, pending, failed: [{ name, summary,
// url, jobId }] }. `known` is false when GitHub would not tell (e.g. the
// token cannot read checks): then nothing about CI may be concluded.
async function commitChecks(repo, sha) {
  const runs = await githubPaged(`/repos/${repo}/commits/${sha}/check-runs`, { key: 'check_runs', max: 5 });
  const statuses = await githubPaged(`/repos/${repo}/commits/${sha}/status`, { key: 'statuses', max: 5 });
  if (!runs || !statuses) return { known: false, total: 0, pending: false, failed: [] };
  // Cancelled counts only when no run of that check passed (a duplicate run
  // cancelled by a concurrency group is no failure); action_required waits
  // for a person, like a run still going.
  const passedNames = new Set(runs.filter((r) => r.conclusion === 'success').map((r) => r.name));
  const isBad = (r) => r.status === 'completed' && (['failure', 'timed_out', 'startup_failure'].includes(r.conclusion) || (r.conclusion === 'cancelled' && !passedNames.has(r.name)));
  const failed = [
    ...runs.filter(isBad).map((r) => ({ id: r.id,
      name: r.name, url: r.details_url || r.html_url || '',
      summary: [r.output && r.output.title, r.output && r.output.summary, r.output && r.output.text].filter(Boolean).join('\n').slice(0, 1500),
      jobId: r.app && r.app.slug === 'github-actions' ? r.id : null,
    })),
    ...statuses.filter((x) => x.state === 'failure' || x.state === 'error').map((x) => ({ name: x.context, url: x.target_url || '', summary: x.description || '' })),
  ];
  const pending = runs.some((r) => r.status !== 'completed' || r.conclusion === 'action_required') || statuses.some((x) => x.state === 'pending');
  return { known: true, total: runs.length + statuses.length, pending, failed };
}

// The end of a GitHub Actions job's log (the API redirects to the file).
async function jobLogTail(repo, jobId, lines = 150) {
  const r = await githubGet(`/repos/${repo}/actions/jobs/${jobId}/logs`);
  let text = r.ok ? r.body : null;
  const loc = r.headers && r.headers.location;
  if (!text && loc && /^3\d\d$/.test(String(r.status))) {
    text = await new Promise((resolve) => {
      const u = new URL(loc);
      const req = (u.protocol === 'http:' ? require('http') : require('https')).get(u, (res) => {
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        res.setEncoding('utf8');
        let b = ''; res.on('data', (c) => { b += c; if (b.length > 4e6) b = b.slice(-2e6); });
        res.on('end', () => resolve(b));
        res.on('error', () => resolve(null));
        res.on('aborted', () => resolve(null));
        res.on('close', () => resolve(res.complete ? b : null));
      });
      req.setTimeout(30000, () => req.destroy());
      req.on('error', () => resolve(null));
      setTimeout(() => { req.destroy(); resolve(null); }, 120000).unref(); // a log is not worth more
    });
  }
  if (!text) return null;
  return scrubToken(text.split('\n').slice(-lines).join('\n')).slice(-8000);
}

function tellWorker(conv, text) {
  conversations.appendMessage(conv.id, { from: { type: 'system', login: 'ragent' }, channel: 'ragent', text });
  scheduleConversation(conv.id);
}

// CI counts as passed only when seen so twice, this long apart: checks
// that have not been created yet (a workflow still queuing) get their say.
const CI_SETTLE_MS = Number(process.env.RAGENT_CI_SETTLE_SEC || 30) * 1000;
const NO_CI_WAIT_MS = Number(process.env.RAGENT_NO_CI_WAIT_SEC || 120) * 1000;

// A PR Ragent was following before it watched PRs: linked without a prAt
// (a PR it opened, or linked anew, has one).
const quietPr = (conv) => !conv.prAt;

const pollingIds = new Set(); // one look at a PR at a time
const pollAgain = new Set(); // nudged while being looked at: one more full look after
async function pollPr(id, opts = {}) {
  if (pollingIds.has(id)) { if (opts.full) pollAgain.add(id); return; }
  pollingIds.add(id);
  try { await pollPrOnce(id, opts); } finally { pollingIds.delete(id); }
  if (pollAgain.delete(id)) await pollPr(id, { full: true });
}
async function pollPrOnce(id, { full = false } = {}) {
  let conv = conversations.get(id);
  if (!isOurPr(conv)) return;
  const n = conv.prNumber;
  if (conv.status === 'closed' && (conv.prWatch || {}).ended === n) return;
  const pr = await githubJson(`/repos/${conv.repo}/pulls/${n}`);
  if (!pr || !pr.head) return;
  const watch = { ...(conv.prWatch || {}) };
  // The first look at a PR Ragent was following before it watched PRs (no
  // prAt: not one it just opened) only takes note of how things stand.
  const quiet = !conv.prWatch && quietPr(conv);
  if (pr.state === 'closed') {
    // Once per PR: a conversation that carries on after its PR ended (new
    // work goes to a fresh branch and PR) is not closed again. One closed
    // by another path first (its issue closed by the merge) is still told.
    // While the worker works (or has something to work on), it stays open:
    // what it pushes goes to a fresh branch and PR, which is followed then.
    const busy = runningIds.has(id) || queuedIds.has(id) || (conv.lastInboundSeq || 0) > conv.processedSeq;
    const fresh = conversations.get(id) || conv; // a merge through Ragent may have recorded the end meanwhile
    if (watch.ended === n || (fresh.prWatch && fresh.prWatch.ended === n)) {
      if (!busy && fresh.status !== 'closed' && !(fresh.prWatch && fresh.prWatch.endedQuietly)) conversations.update(id, { status: 'closed', closedByPr: n, wakeAt: null, wakeReason: null, wakeTarget: null });
      return;
    }
    // Ended before Ragent watched: noted, and the conversation left as it is.
    if (quiet) { conversations.update(id, { prWatch: { ...watch, ended: n, endedMerged: !!pr.merged, endedAt: Date.now(), endedQuietly: true } }); return; }
    conversations.update(id, { prWatch: { ...(fresh.prWatch || watch), ended: n, endedMerged: !!pr.merged, endedAt: Date.now() } });
    if (conv.status !== 'closed' && !busy) conv = conversations.update(id, { status: 'closed', closedByPr: n, stage: pr.merged ? 'done' : (conv.stage || 'active'), wakeAt: null, wakeReason: null, wakeTarget: null });
    if (!quiet) notifyOrchestrator(conv, pr.merged ? `PR #${n} was merged.` : `PR #${n} was closed without merging.`);
    return;
  }
  if (conv.status === 'closed') return; // stopped, its PR still open: nothing to do for it
  const sha = pr.head.sha;
  const changed = watch.updatedAt !== pr.updated_at || watch.seenSha !== sha;
  if (changed) { watch.updatedAt = pr.updated_at; watch.lastChange = Date.now(); }
  const notes = [];
  // Saving keeps what was written meanwhile that ends the watch (a merge
  // through `ragent worker merge`): this look may have started before it.
  let saved = JSON.stringify(conv.prWatch || null);
  const save = () => {
    const now = conversations.get(id) || {};
    const ended = now.prWatch && now.prWatch.ended;
    const next = { ...watch, ...(ended ? { ended } : {}) };
    if (JSON.stringify(next) === saved) return; // unchanged: no write, no "updated"
    saved = JSON.stringify(next);
    conversations.update(id, { prWatch: next });
  };
  if (sha && watch.seenSha !== sha) { watch.seenSha = sha; watch.seenAt = Date.now(); }
  if (quiet) watch.baselineSha = sha;
  // CI results about the commit the quiet look found are how things stood, too.
  const quietCi = quiet || (sha && watch.baselineSha === sha);

  // CI, per commit: each failure once (a re-run that fails differently is
  // new), and passed once it has settled — also after an earlier failure
  // (a flaky check re-run).
  // Once a commit's CI has settled, it is looked at again only now and then
  // (or when a webhook says something happened): API quota.
  const ciSettled = watch.ciPassed === sha || watch.noCi === sha || String(watch.ciFailed || '').startsWith(`${sha}:`);
  if (sha && (!ciSettled || full)) {
    const ci = await commitChecks(conv.repo, sha);
    if (ci.known && ci.total && !ci.pending && ci.failed.length) {
      delete watch.green;
      if (watch.ciPassed === sha) delete watch.ciPassed; // a re-run failed after it passed
      const sig = `${sha}:${ci.failed.map((f) => f.id || f.name).sort().join(',')}`;
      if (watch.ciFailed !== sig && quietCi) {
        watch.ciFailed = sig; // how things stood before Ragent watched: nothing to tell
      } else if (watch.ciFailed !== sig) {
        // The message first (a log that cannot be fetched is left out), then
        // count it and tell: a failure is never recorded without being told.
        const parts = [];
        for (const f of ci.failed.slice(0, 5)) {
          const log = f.jobId ? await jobLogTail(conv.repo, f.jobId).catch(() => null) : null;
          parts.push(`### ${f.name}${f.url ? ` (${f.url})` : ''}\n${f.summary || ''}${log ? `\nEnd of the log:\n\`\`\`\n${log}\n\`\`\`` : ''}`.trim());
        }
        watch.ciFailed = sig; save();
        const fixes = (conversations.get(id) || conv).ciFixes || 0; // fresh: someone may just have reset it
        if (fixes < CI_FIX_MAX) {
          conv = conversations.update(id, { ciFixes: fixes + 1 });
          tellWorker(conv, `CI failed on PR #${n} (commit ${sha.slice(0, 8)}): ${ci.failed.map((f) => f.name).join(', ')}. Find the cause, fix it, and commit; the server pushes and CI runs again. If the failure is not caused by this change (flaky, or broken on the base too), say so instead of changing unrelated code.\n\n${parts.join('\n\n')}`);
        } else {
          notes.push(`CI still fails on PR #${n} after ${CI_FIX_MAX} attempts to fix it (${ci.failed.map((f) => f.name).join(', ')}); not trying again until someone says something.`);
        }
      }
    } else if (ci.known && ci.total && !ci.pending) {
      if (watch.ciPassed === sha) { /* already reported */ } else if (quietCi) { watch.ciPassed = sha; } else if (watch.green && watch.green.sha === sha && watch.green.total === ci.total && Date.now() - watch.green.at >= CI_SETTLE_MS) {
        watch.ciPassed = sha; delete watch.green;
        // Passing is not ready: say whether it can merge, too.
        notes.push(`All checks passed on PR #${n} (commit ${sha.slice(0, 8)})${pr.mergeable === false ? `, but it conflicts with \`${conv.base}\` (the worker is told to resolve it): not ready to merge yet` : ''}.`);
      } else if (!watch.green || watch.green.sha !== sha || watch.green.total !== ci.total) {
        watch.green = { sha, total: ci.total, at: Date.now() };
      }
    } else if (ci.known && !ci.total && watch.seenSha === sha && Date.now() - watch.seenAt >= NO_CI_WAIT_MS) {
      // No checks at all, long enough after the push: as ready as CI can say.
      watch.noCi = sha;
      if (!quietCi) notes.push(`PR #${n} has no checks (commit ${sha.slice(0, 8)}); as far as CI goes it is ready${pr.mergeable === false ? `, but it conflicts with \`${conv.base}\` (the worker is told to resolve it)` : ''}.`);
    } else if (watch.green) {
      delete watch.green; // something new is running
    }
  }

  // Conflicts: once per (head, base) pair. null means GitHub is still computing.
  const baseSha = pr.base && pr.base.sha;
  if (pr.mergeable === false && watch.conflict !== `${sha}:${baseSha}`) {
    watch.conflict = `${sha}:${baseSha}`;
    if (quiet) watch.conflictTold = watch.conflict; // how things stood before Ragent watched
    save();
  }
  if (pr.mergeable === false && watch.conflict === `${sha}:${baseSha}` && !quiet && watch.conflictTold !== watch.conflict) {
    watch.conflictTold = watch.conflict; save();
    const tells = (conversations.get(id) || conv).conflictTells || 0;
    if (tells >= CI_FIX_MAX) {
      notes.push(`PR #${n} still conflicts with \`${conv.base}\` after ${CI_FIX_MAX} attempts to resolve it; not trying again until someone says something.`);
    } else {
    conv = conversations.update(id, { conflictTells: tells + 1 });
    tellWorker(conv, `PR #${n} conflicts with \`${conv.base}\` (it moved on). Bring \`${conv.base}\` into the branch (merge it, do not rewrite pushed history), resolve the conflicts keeping both sides' intent, run the tests, and commit.`);
    }
  }

  // Reviews by insiders, each once, by when they were submitted (a review's
  // id is from when it was started). Read when the PR changed (a review
  // changes it), or now and then. Reviews from before Ragent read them
  // (a PR it did not just open, the first time) are history.
  if (changed || full || !watch.reviewsRead) {
    const reviews = await githubPaged(`/repos/${conv.repo}/pulls/${n}/reviews`);
    if (reviews) {
      const baseline = !watch.reviewsRead && quietPr(conv);
      if (!watch.reviewsRead) { watch.reviewsRead = true; watch.reviewsAt = ''; watch.reviewsAtIds = []; }
      const isNew = (r) => r.submitted_at && (r.submitted_at > watch.reviewsAt || (r.submitted_at === watch.reviewsAt && !watch.reviewsAtIds.includes(r.id)));
      for (const r of reviews.filter((x) => x.state !== 'PENDING' && isNew(x)).sort((x, y) => x.submitted_at.localeCompare(y.submitted_at) || x.id - y.id)) {
        const mark = () => {
          if (r.submitted_at > watch.reviewsAt) { watch.reviewsAt = r.submitted_at; watch.reviewsAtIds = []; }
          watch.reviewsAtIds.push(r.id);
          save();
        };
        if (baseline || !INSIDERS.includes(r.author_association) || !r.user) { mark(); continue; }
        const who = r.user.login;
        if (r.state === 'APPROVED') { mark(); notes.push(`PR #${n} was approved by @${who}${r.body ? `: ${r.body.slice(0, 500)}` : '.'}`); continue; }
        if (r.state !== 'CHANGES_REQUESTED' && r.state !== 'COMMENTED') { mark(); continue; }
        const inline = await githubPaged(`/repos/${conv.repo}/pulls/${n}/reviews/${r.id}/comments`, { max: 5 });
        if (!inline) break; // next time, in order
        mark();
        if (!String(r.body || '').trim() && !inline.length) continue;
        const lines = inline.map((c) => `- \`${c.path}${c.line || c.original_line ? `:${c.line || c.original_line}` : ''}\`: ${c.body}`);
        conversations.appendMessage(id, {
          from: { type: 'human', login: who }, channel: 'github', replyTo: n, ref: { reviewId: r.id, noReset: true },
          text: `Review of PR #${n} (${r.state === 'CHANGES_REQUESTED' ? 'changes requested' : 'comments'}):${r.body ? `\n${r.body}` : ''}${lines.length ? `\n\n${lines.join('\n')}` : ''}`,
        });
        scheduleConversation(id);
      }
    }
  }

  save();
  const now = conversations.get(id);
  if (now && now.status !== 'closed') for (const t of notes) notifyOrchestrator(now, t);
}

let pollingPrs = false;
let pollRound = 0;
async function pollPrs() {
  if (pollingPrs || !ghToken()) return;
  // Leave the rest of the hour's quota to replies, PRs and merges.
  if (githubQuota.remaining !== null && githubQuota.remaining < 300 && Date.now() < githubQuota.reset) return;
  pollingPrs = true;
  pollRound++;
  const full = pollRound % 10 === 0;
  try {
    for (const c of conversations.list()) {
      if (!isOurPr(c)) continue;
      const w0 = c.prWatch || {};
      if (c.status === 'closed' && w0.ended !== c.prNumber && Date.now() - Date.parse(c.updatedAt || 0) < 86400000) {
        // Closed another way (its issue closed by the PR's merge) before its PR's end was seen.
        try { await pollPr(c.id); } catch (e) { console.error(`[prs] ${c.repo}#${c.prNumber}: ${scrubToken(e.message)}`); }
        continue;
      }
      if (c.status === 'closed') {
        // A PR closed without merging can be reopened: look now and then
        // (every 10th round, for two weeks), webhooks or not.
        const w = c.prWatch || {};
        if (pollRound % 10 || w.ended !== c.prNumber || w.endedMerged || c.closedByPr !== c.prNumber || Date.now() - (w.endedAt || 0) > 14 * 86400000) continue;
        const pr = await githubJson(`/repos/${c.repo}/pulls/${c.prNumber}`);
        if (!pr || pr.state !== 'open') continue;
        pollPrSoon(c.repo, c.prNumber, { reopened: true });
        continue;
      }
      // A PR quiet for a day is looked at every 10th round.
      if (!full && w0.lastChange && Date.now() - w0.lastChange > 86400000) continue;
      try { await pollPr(c.id, { full }); } catch (e) { console.error(`[prs] ${c.repo}#${c.prNumber}: ${scrubToken(e.message)}`); }
    }
  } finally { pollingPrs = false; }
}
// A webhook about a PR: look at it now rather than at the next poll. A PR
// reopened on GitHub brings its conversation back.
const prPollSoon = new Map();
function pollPrSoon(repo, n, { reopened = false } = {}) {
  const c = conversations.findByKey(prKey(repo, n));
  if (!isOurPr(c)) return;
  // Only one its PR's closing closed: a stopped worker stays stopped.
  if (reopened && c.status === 'closed' && c.prNumber === n && c.closedByPr === n) {
    const w = { ...(c.prWatch || {}) }; delete w.ended;
    conversations.update(c.id, { status: 'idle', prWatch: w });
  }
  if (prPollSoon.has(c.id)) return;
  prPollSoon.set(c.id, setTimeout(() => { prPollSoon.delete(c.id); pollPr(c.id, { full: true }).catch((e) => console.error(`[prs] ${scrubToken(e.message)}`)); }, 3000));
}

// Merge a worker's PR (the orchestrator's `ragent worker merge`), after
// checking it is Ragent's own, open, conflict-free, and that its checks are
// readable and neither failing nor still running.
// dryRun: every check but the wait for checks to settle, and no merge (to
// ask the operator). expectSha: the commit the operator was asked about.
async function mergeWorkerPr(conv, { prNumber = null, dryRun = false, expectSha = null } = {}) {
  const fail = (msg, status = 409) => { throw Object.assign(new Error(msg), { status }); };
  const wait = (msg) => { throw Object.assign(new Error(msg), { status: 409, retry: true }); }; // may pass in a moment
  if (!conv.prNumber) fail('this worker has no PR');
  if (prNumber && prNumber !== conv.prNumber) fail(`PR #${prNumber} is no longer this worker's PR (it is on PR #${conv.prNumber} now): name the PR to merge`);
  if (!isOurPr(conv)) fail(`PR #${conv.prNumber} is not one Ragent opened: merging it is for its author`);
  const pr = await githubJson(`/repos/${conv.repo}/pulls/${conv.prNumber}`);
  if (!pr) fail(`cannot read PR #${conv.prNumber}`, 502);
  if (pr.state !== 'open') fail(`PR #${conv.prNumber} is ${pr.merged ? 'already merged' : 'closed'}`);
  if (pr.mergeable === false) fail(`PR #${conv.prNumber} has conflicts with ${conv.base}`);
  if (pr.mergeable == null) wait(`GitHub is still working out whether PR #${conv.prNumber} can be merged: try again in a minute`);
  if (expectSha && pr.head.sha !== expectSha) fail(`PR #${conv.prNumber} has new commits since you were asked: it needs asking again`);
  const assertIdle = () => {
  const live = conversations.get(conv.id) || conv;
  if (live.pinned) fail(`a person has taken PR #${conv.prNumber}'s work over in the terminal: merge once they hand it back`);
  if (runningIds.has(conv.id) || queuedIds.has(conv.id)) wait(`the worker is still working on PR #${conv.prNumber}: merge once it is done`);
  if ((live.lastInboundSeq || 0) > live.processedSeq) {
    if (live.status === 'failed') fail(`the worker's last turn on PR #${conv.prNumber} failed with messages still unhandled (${String(live.lastError || '').slice(0, 200)}): send it a message to try again, or ask the operator to merge on GitHub`);
    wait(`the worker has unread messages on PR #${conv.prNumber}: merge once it has handled them`);
  }
  return live;
  };
  const live = assertIdle();
  const ci = await commitChecks(conv.repo, pr.head.sha);
  if (!ci.known) fail(`cannot read the checks of PR #${conv.prNumber} (the token needs read access to Checks and Commit statuses)`, 502);
  if (ci.failed.length) fail(`checks fail on PR #${conv.prNumber}: ${ci.failed.map((f) => f.name).join(', ')}`);
  if (ci.pending) wait(`checks are still running on PR #${conv.prNumber}`);
  // Checks that have not been created yet must get their say: the commit
  // must have been seen passing (settled), or, with no checks at all, have
  // been around long enough for CI to have started.
  const w = live.prWatch || {};
  if (ci.total && w.ciPassed !== pr.head.sha && !dryRun) {
    // Not settled by the watcher (it may be off): look again after the settle time.
    await new Promise((r) => setTimeout(r, CI_SETTLE_MS));
    const again = await commitChecks(conv.repo, pr.head.sha);
    if (!again.known || again.pending || again.failed.length || again.total !== ci.total) {
      wait(`the checks of PR #${conv.prNumber} are still changing: try again in a minute`);
    }
    // Meanwhile the worker may have been given something, or pushed.
    assertIdle();
    const now = await githubJson(`/repos/${conv.repo}/pulls/${conv.prNumber}`);
    if (!now || !now.head || now.head.sha !== pr.head.sha) fail(`PR #${conv.prNumber} changed while its checks were looked at: try again`);
  }
  if (!ci.total) {
    // No checks: give CI time to start since the commit was pushed (as the
    // watcher saw it), or else since it was made.
    // Since it was pushed: as the watcher saw it, or as Ragent pushed it.
    const since = w.seenSha === pr.head.sha ? w.seenAt : (live.pushedHead === pr.head.sha ? Date.parse(live.pushedAt || 0) : 0);
    if (!since || Date.now() - since < NO_CI_WAIT_MS) {
      wait(`no checks have reported on PR #${conv.prNumber} yet: try again in a few minutes (a repository without CI can be merged ${Math.round(NO_CI_WAIT_MS / 60000)} min after the last push)`);
    }
  }
  if (dryRun) return { conv: live, number: conv.prNumber, sha: pr.head.sha, title: pr.title || conv.title };
  assertIdle(); // last look: nothing may have arrived for the worker meanwhile
  const r = await githubRequest('PUT', `/repos/${conv.repo}/pulls/${conv.prNumber}/merge`, JSON.stringify({ merge_method: 'squash', sha: pr.head.sha }));
  if (!r.ok) {
    // The answer may be lost while the merge went through: ask again.
    const after = await githubJson(`/repos/${conv.repo}/pulls/${conv.prNumber}`);
    if (!(after && after.merged)) {
      let msg = ''; try { msg = JSON.parse(r.body).message; } catch (_) {}
      fail(`GitHub refused to merge PR #${conv.prNumber}: ${msg || r.error || `HTTP ${r.status}`}`, 502);
    }
  }
  const fresh = conversations.get(conv.id) || conv;
  const watch = { ...(fresh.prWatch || {}), ended: conv.prNumber, endedMerged: true, endedAt: Date.now() };
  const busy = runningIds.has(conv.id) || queuedIds.has(conv.id) || (fresh.lastInboundSeq || 0) > fresh.processedSeq;
  const done = conversations.update(conv.id, { ...(busy ? {} : { status: 'closed', stage: 'done', wakeAt: null, wakeReason: null, wakeTarget: null }), prWatch: watch });
  return { conv: done, number: conv.prNumber };
}

// ── Taking a conversation over (the terminal's `ragent take|release`) ──────
// A person can step into a conversation's working copy: the desk is pinned
// to them, turns wait (new messages queue up), and on hand-back their
// commits are pushed like the agent's, their uncommitted edits are kept for
// the next turn, and an optional message wakes the agent.
function resolveConversation(ref) {
  const s = String(ref || '').trim();
  const m = s.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  if (m) return conversations.findByKey(issueKey(m[1], m[2])) || conversations.findByKey(prKey(m[1], m[2]));
  if (/^[0-9a-f-]{6,36}$/.test(s)) {
    const hits = conversations.list().filter((c) => c.id.startsWith(s) && c.kind !== 'orchestrator');
    return hits.length === 1 ? hits[0] : null;
  }
  return null;
}

async function takeConversation(id, signal) {
  const c0 = conversations.get(id);
  return withRepoLock(c0.repo, async () => {
    while (runningIds.has(id)) await new Promise((r) => setTimeout(r, 300));
    const conv = conversations.get(id);
    if (conv.pinned) {
      const held = desks.heldBy(conv.repo, id);
      if (held) return { conv, desk: held, already: true };
    }
    let ws;
    try {
      ws = await prepareDesk(conv);
    } catch (e) {
      const held = desks.heldBy(conv.repo, id);
      if (held) releaseDesk(conversations.get(id) || conv, held.path, repoCacheDir(conv.repo));
      throw e;
    }
    if (signal && signal.aborted) {
      // The person gave up while the copy was being prepared: do not pin.
      releaseDesk(ws.conv, ws.dir, ws.cacheDir);
      throw Object.assign(new Error('cancelled'), { status: 499 });
    }
    desks.setPinned(conv.repo, id, true);
    const pinnedConv = conversations.update(id, { pinned: true });
    console.error(`[conv] ${id}: taken over on ${ws.desk.name}`);
    return { conv: pinnedConv, desk: ws.desk, notes: ws.notes };
  }, signal);
}

async function releaseConversation(id, message, signal) {
  const c0 = conversations.get(id);
  return withRepoLock(c0.repo, async () => {
    let conv = conversations.get(id);
    const held = desks.heldBy(conv.repo, id);
    if (held && conv.pinned && fs.existsSync(path.join(held.path, '.git'))) {
      const inProgress = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD', 'REVERT_HEAD']
        .find((r) => tryGit(held.path, 'rev-parse', '-q', '--verify', r) !== null);
      const onBranch = tryGit(held.path, 'symbolic-ref', '-q', '--short', 'HEAD') === conv.branch;
      if (inProgress || !onBranch) {
        const why = inProgress ? `a ${inProgress.replace('_HEAD', '').toLowerCase().replace('_', '-')} is in progress` : `the working copy is not on \`${conv.branch}\``;
        const e = new Error(`${why}. Finish it (or abort it) and be on ${conv.branch}, then hand it back.`);
        e.status = 409;
        throw e;
      }
    }
    let delivered = { footer: [], prOpened: null };
    if (held && conv.pinned) {
      const cacheDir = prepareCache(conv.repo);
      let remoteHead = null;
      try { fetchBranch(cacheDir, conv.branch); remoteHead = git(cacheDir, 'rev-parse', `refs/remotes/origin/${conv.branch}`); } catch (_) {}
      const pr = conv.prNumber ? await getPull(conv.repo, conv.prNumber) : null;
      if (pr && pr.state !== 'open') {
        // Its branch is finished: the next turn moves these commits onto a
        // fresh branch (prepareDesk) instead.
        delivered.footer.push(`PR #${conv.prNumber} is already closed or merged, so nothing was pushed to \`${conv.branch}\`. Your commits are kept; the agent's next turn moves them onto a fresh branch${message ? '.' : ' (send it a message to wake it).'}`);
      } else if (fs.existsSync(path.join(held.path, '.git'))) {
        // Commits are delivered now; uncommitted edits are saved by releaseDesk.
        delivered = await deliverDesk(conv, held.path, cacheDir, remoteHead, getAgent(conv.repo));
        conv = delivered.conv;
      }
      releaseDesk(conv, held.path, cacheDir);
    }
    conv = conversations.update(id, { pinned: false });
    if (message) {
      conversations.appendMessage(id, {
        from: { type: 'human', login: 'operator' }, channel: 'terminal',
        replyTo: conv.issueNumber || conv.prNumber, text: message,
      });
    }
    console.error(`[conv] ${id}: handed back`);
    return { conv: conversations.get(id), ...delivered };
  }, signal).finally(() => {
    const after = conversations.get(id);
    if (after && after.status !== 'closed' && after.lastInboundSeq > after.processedSeq) scheduleConversation(id);
  });
}

// GitHub REST call with a small retry on transient network errors (EPIPE /
// ECONNRESET / socket hang up). GITHUB_API_URL swaps the endpoint (tests).
// Never rejects; returns { ok, status, body }.
function githubRequest(method, apiPath, payload, attempt = 1) {
  const base = new URL(process.env.GITHUB_API_URL || 'https://api.github.com');
  const mod = base.protocol === 'http:' ? require('http') : require('https');
  const MAX = 3;
  return new Promise((resolve) => {
    const headers = {
      Authorization: `Bearer ${ghToken()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ragent',
    };
    if (payload != null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = mod.request({
      hostname: base.hostname, port: base.port || undefined,
      path: base.pathname.replace(/\/$/, '') + apiPath, method, headers,
    }, (res) => {
      let b = '';
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        resolve(ok ? { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: b, headers: res.headers }
          : { ok: false, status: 0, body: '', error: 'the response broke off' });
      };
      res.setEncoding('utf8'); // whole characters across chunks
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        const left = Number(res.headers['x-ratelimit-remaining']);
        if (Number.isFinite(left)) { githubQuota.remaining = left; githubQuota.reset = Number(res.headers['x-ratelimit-reset']) * 1000 || 0; }
        finish(true);
      });
      res.on('error', () => finish(false));
      res.on('aborted', () => finish(false));
      res.on('close', () => finish(res.complete));
    });
    let sent = false; // the whole request went out: GitHub may have acted on it
    req.on('finish', () => { sent = true; });
    req.on('error', (e) => {
      // A write is retried only if it cannot have reached GitHub in full:
      // sending it again could post a comment twice, or fail a merge that went through.
      // A kept-alive socket the server had already closed fails at once
      // (ECONNRESET on a reused socket): nothing reached GitHub, so retry.
      const stale = req.reusedSocket && (e.code === 'ECONNRESET' || e.code === 'EPIPE');
      if (attempt < MAX && (method === 'GET' || !sent || stale || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(e.code))) {
        console.error(`[github] ${method} ${apiPath} ${e.code || e.message} — retry ${attempt + 1}/${MAX}`);
        setTimeout(() => resolve(githubRequest(method, apiPath, payload, attempt + 1)), attempt * 800);
      } else {
        resolve({ ok: false, status: 0, body: '', error: e.message });
      }
    });
    req.setTimeout(30000, () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    if (payload != null) req.write(payload);
    req.end();
  });
}
function githubPost(apiPath, payload) { return githubRequest('POST', apiPath, payload); }
function githubGet(apiPath) { return githubRequest('GET', apiPath, null); }
// What GitHub says is left of the token's hourly quota (from any response).
const githubQuota = { remaining: null, reset: 0 };
async function githubJson(apiPath) {
  const r = await githubGet(apiPath);
  if (!r.ok) return null;
  try { return JSON.parse(r.body); } catch (_) { return null; }
}

// 👀 on the issue/comment: "received" — the first thing a colleague does.
function react(repo, apiPath) {
  githubPost(`/repos/${repo}${apiPath}`, JSON.stringify({ content: 'eyes' }))
    .then((r) => { if (!r.ok) console.error(`[github] reaction ${apiPath} → ${r.status || r.error}`); });
}

// Post a reply on an issue or PR. The signature keeps the literal
// "🤖 Ragent" marker — the webhook's self-reply filter matches on it — and
// adds the agent's name for registered repos so humans can tell who speaks.
async function postComment(repo, number, body, agent) {
  const capped = body.length > 60000 ? body.slice(0, 60000) + '\n\n…(truncated)' : body;
  const who = colleague.signature();
  const r = await githubPost(`/repos/${repo}/issues/${number}/comments`, JSON.stringify({ body: `${capped}\n\n— 🤖 ${who}` }));
  if (r.ok) console.error(`[conv] ${repo}#${number} → posted reply`);
  else console.error(`[conv] ${repo}#${number} reply failed → ${r.status || r.error}: ${(r.body || '').slice(0, 200)}`);
}

// Report a failed turn (claude error, timeout, git/API throw) on the issue or
// PR it was answering — otherwise the person who asked waits forever with the
// failure only in server stderr. Skips posting if a
// `<!-- ragent-run-failed -->` comment is already there, so a repeatedly
// failing conversation doesn't collect one comment per retry. Never throws.
async function reportRunFailure({ repo, number, since }, e) {
  try {
    if (!number || !repo) return;
    // Conversations live long: only a failure already reported since the last
    // successful turn counts as a duplicate.
    const comments = await getIssueThread(repo, number);
    if (comments.some((c) => /<!--\s*ragent-run-failed\s*-->/.test(c.body) && (!since || c.created_at > since))) {
      console.error(`[conv] ${repo}#${number}: failure already reported, skipping duplicate comment`);
      return;
    }
    const who = colleague.signature();
    const reason = scrubToken((e && e.message) || String(e)).slice(0, 500);
    const body = `⚠️ Agent run failed: ${reason}. It is retried after the next server restart, or as soon as a new \`/ragent\` message arrives.\n\n<!-- ragent-run-failed -->\n\n— 🤖 ${who}`;
    const r = await githubPost(`/repos/${repo}/issues/${number}/comments`, JSON.stringify({ body }));
    if (r.ok) console.error(`[conv] ${repo}#${number}: posted run-failure comment`);
    else console.error(`[conv] ${repo}#${number}: run-failure comment failed → ${r.status || r.error}`);
  } catch (err) {
    console.error(`[conv] reportRunFailure itself failed: ${scrubToken(err.message)}`);
  }
}

// Make sure the conversation's branch has an open PR; link it to the
// conversation so comments on it come back here. Returns { number, opened }.
async function ensurePullRequest(conv, agent) {
  if (conv.prNumber) {
    const pr = await getPull(conv.repo, conv.prNumber);
    if (pr && pr.state === 'open') return { number: conv.prNumber, opened: false };
  }
  const who = colleague.signature();
  const payload = JSON.stringify({
    title: conv.title || `Changes from ${conv.repo}#${conv.issueNumber}`,
    head: conv.branch, base: conv.base,
    body: conv.issueNumber
      ? `Implements #${conv.issueNumber}.\n\nCloses #${conv.issueNumber}\n\n— generated by ${who} from the issue; Probe will verify the preview.`
      : `${conv.orchestrated ? `Task: "${conv.title}"\n\n` : conv.web ? `From a conversation in the Ragent web view: "${conv.title}"\n\n` : ''}— generated by ${who}.`,
  });
  const r = await githubPost(`/repos/${conv.repo}/pulls`, payload);
  let number = null;
  let opened = false;
  if (r.ok) {
    try { number = JSON.parse(r.body).number; } catch (_) {}
    opened = !!number;
  } else {
    // 422: a PR for this head already exists — find it and link it.
    const owner = conv.repo.split('/')[0];
    const q = await githubGet(`/repos/${conv.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${conv.branch}`)}`);
    try { const arr = JSON.parse(q.body); if (Array.isArray(arr) && arr[0]) number = arr[0].number; } catch (_) {}
    if (!number) console.error(`[conv] ${conv.repo}: open PR for ${conv.branch} → ${r.status || r.error}: ${(r.body || '').slice(0, 200)}`);
  }
  if (!number) return null;
  // prAt: when this conversation took this PR on (opened it, or linked one
  // it had not had before, e.g. after a POST that timed out). Re-linking the
  // same PR keeps it, so a PR from before the watcher stays one.
  // A new PR starts with a clean slate: its own watch and fix counts.
  conversations.update(conv.id, { prNumber: number, ...(conv.prNumber !== number ? { prAt: new Date().toISOString(), prWatch: null, ciFixes: 0, conflictTells: 0, prComments: 0, prCommentsCapped: false } : {}) });
  conversations.addKey(conv.id, prKey(conv.repo, number));
  if (opened) console.error(`[conv] ${conv.repo}: opened PR #${number} (${conv.branch} → ${conv.base})`);
  return { number, opened };
}

// Open a new issue (spin-off or cross-repo request). Labels are applied at
// creation so Ragent's own webhook picks it up. Returns the number.
async function openIssue(repo, title, body, labels) {
  const payload = JSON.stringify({ title, body, labels: labels || [] });
  const r = await githubPost(`/repos/${repo}/issues`, payload);
  if (r.ok) {
    let num; try { num = JSON.parse(r.body).number; } catch (_) {}
    console.error(`[conv] opened issue #${num} on ${repo} (labels: ${(labels || []).join(',')})`);
    return num;
  }
  console.error(`[conv] open issue failed → ${r.status || r.error}: ${(r.body || '').slice(0, 200)}`);
  return null;
}

// A PR's head/base and state. null when it can't be read.
async function getPull(repo, prNumber) {
  const r = await githubGet(`/repos/${repo}/pulls/${prNumber}`);
  if (!r.ok) return null;
  try {
    const pr = JSON.parse(r.body);
    if (!pr || !pr.head || !pr.head.ref) return null;
    return {
      branch: pr.head.ref, base: pr.base && pr.base.ref, title: pr.title, state: pr.state,
      headRepo: pr.head.repo && pr.head.repo.full_name,
    };
  } catch (_) { return null; }
}

// An issue's (or PR's) comment thread, oldest first. Follows pages (up to
// 1000 comments): long conversations outgrow the first page.
async function getIssueThread(repo, number) {
  if (!number) return [];
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const r = await githubGet(`/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!r.ok) break;
    let arr;
    try { arr = JSON.parse(r.body); } catch (_) { break; }
    if (!Array.isArray(arr)) break;
    for (const c of arr) all.push({ id: c.id, author: c.user && c.user.login, body: c.body || '', created_at: c.created_at || '' });
    if (arr.length < 100) break;
  }
  return all;
}

async function repoDefaultBranch(repo) {
  const r = await githubGet(`/repos/${repo}`);
  try { return (r.ok && JSON.parse(r.body).default_branch) || 'main'; } catch (_) { return 'main'; }
}

// ── Boot reconciliation sweep ────────────────────────────────────────────
// GitHub does not retry failed or missed webhook deliveries (for instance
// while the container restarts). On startup, find open labeled issues of
// registered repos that have no conversation yet — and no sign of having
// been handled before conversations existed (a probe branch or a reply) —
// and open their conversations exactly like the webhook would.
async function reconcileSweep() {
  if (String(process.env.RAGENT_RECONCILE) === '0') {
    console.error('[reconcile] disabled via RAGENT_RECONCILE=0');
    return;
  }
  if (!ghToken()) return;
  const repos = Object.keys(agentRegistry());
  if (!repos.length) return;

  for (const repo of repos) {
    try {
      const repoR = await githubGet(`/repos/${repo}`);
      if (!repoR.ok) {
        console.error(`[reconcile] ${repo}: repo lookup failed → ${repoR.status || repoR.error}`);
        continue;
      }
      let baseBranch = 'main';
      try { baseBranch = JSON.parse(repoR.body).default_branch || 'main'; } catch (_) {}

      const issuesR = await githubGet(`/repos/${repo}/issues?labels=${encodeURIComponent(ISSUE_LABEL)}&state=open&per_page=100`);
      if (!issuesR.ok) {
        console.error(`[reconcile] ${repo}: issue lookup failed → ${issuesR.status || issuesR.error}`);
        continue;
      }
      let issues;
      try { issues = JSON.parse(issuesR.body); } catch (_) { issues = []; }
      if (!Array.isArray(issues)) issues = [];
      issues = issues.filter((i) => i && !i.pull_request); // the endpoint also returns PRs

      let opened = 0;
      for (const issue of issues) {
        if (conversations.findByKey(issueKey(repo, issue.number))) continue; // known; pending ones resume on their own

        const branchR = await githubGet(`/repos/${repo}/branches/probe/issue-${issue.number}`);
        if (branchR.ok) continue; // handled before conversations existed (old branch name)

        const commentsR = await githubGet(`/repos/${repo}/issues/${issue.number}/comments?per_page=100`);
        let comments = [];
        if (commentsR.ok) { try { comments = JSON.parse(commentsR.body); } catch (_) { comments = []; } }
        // A `ragent-run-failed` comment means the previous attempt never actually
        // replied — don't let it count as "already handled".
        if (Array.isArray(comments) && comments.some((c) => /🤖 Ragent/.test(c.body || '') && !/<!--\s*ragent-run-failed\s*-->/.test(c.body || ''))) continue;

        const { conv } = issueConversation(repo, issue, baseBranch);
        scheduleConversation(conv.id);
        opened++;
      }
      console.error(`[reconcile] ${repo}: checked ${issues.length}, opened ${opened} conversation(s)`);
    } catch (e) {
      console.error(`[reconcile] ${repo}: sweep error — ${scrubToken(e.message)}`);
    }
  }
}

// HTTP Basic Authentication (Optional)
// The same credentials also guard every WebSocket upgrade (see the upgrade
// handler below) -- Express middleware never sees those.
const AUTH_USERNAME = process.env.AUTH_USERNAME;
const AUTH_PASSWORD = process.env.AUTH_PASSWORD;
const auth = createAuth({ username: AUTH_USERNAME, password: AUTH_PASSWORD });

if (auth.enabled) {
  console.log('HTTP Basic Authentication enabled');
  app.use(basicAuth({
    users: { [AUTH_USERNAME]: AUTH_PASSWORD },
    challenge: true,
    realm: 'Web Claude Code',
    unauthorizedResponse: (req) => {
      return 'Unauthorized. Please provide valid credentials.';
    }
  }));
  // Authenticated from here on: issue the cookie that lets browsers which
  // don't replay Basic credentials on WebSocket handshakes still connect.
  app.use(auth.issueCookie);
} else {
  console.log('HTTP Basic Authentication disabled (no AUTH_USERNAME/AUTH_PASSWORD set)');
}

// JSON body parser (8MB limit for base64 image uploads)
app.use(express.json({ limit: '8mb' }));

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (!req.path.startsWith('/preview/')) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }

  next();
});

// Static file serving
const staticCandidates = [
  process.env.FRONTEND_DIR,
  path.join(__dirname, '../frontend'),
  '/app/frontend',
  path.join(__dirname, 'public'),
].filter(Boolean);

const staticRoot = staticCandidates.find((candidate) => {
  try {
    return fs.existsSync(candidate);
  } catch (_) {
    return false;
  }
}) || path.join(__dirname, '../frontend');

app.use(express.static(staticRoot));

// ==================== Conversations (web view) ====================
// Behind basic auth, like everything here. The web view lists conversations,
// shows each one's messages and the agent's live activity, and lets you write
// into a conversation or start one; replies to web messages stay in the web
// view. Live updates arrive over one server-sent event stream.

function webSummary(c) {
  const msgs = conversations.messages(c.id);
  const last = msgs[msgs.length - 1];
  const held = desks.heldBy(c.repo, c.id);
  return {
    id: c.id, repo: c.repo, title: c.title, issue: c.issueNumber || null, pr: c.prNumber || null,
    web: !!c.web, branch: c.branch, status: runningIds.has(c.id) ? 'running' : c.status,
    queued: queuedIds.has(c.id), pending: (c.lastInboundSeq || 0) > c.processedSeq,
    pinned: !!c.pinned, desk: held ? held.name : null, lastError: c.lastError || null,
    stage: c.stage || 'active', waitingFor: c.waitingFor || null, wakeAt: c.wakeAt || null, wakeReason: c.wakeReason || null,
    updatedAt: c.updatedAt, createdAt: c.createdAt,
    last: last ? { who: last.from && last.from.type === 'colleague' ? 'colleague' : ((last.from && last.from.login) || 'someone'), text: String(last.text || '').slice(0, 160) } : null,
  };
}

function knownRepos() {
  return [...new Set([...Object.keys(agentRegistry()), ...conversations.list().map((c) => c.repo)])].filter(Boolean).sort();
}

// The web view is for people: writing there speaks as one, and reading it
// shows every repo's conversations. Requests from this machine (loopback or
// any of its own addresses — an agent can use either) are traced to their
// process; while a turn runs, those from its process tree, or that cannot
// be traced, are refused. Requests from elsewhere (the browser, through the
// proxy) pass on to basic auth. (Not a hard boundary; see localRequestRefusal.)
function ownAddresses() {
  const out = new Set(['127.0.0.1', '::1']);
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) out.add(a.address);
  }
  return out;
}
function refuseAgents(req, res, next) {
  if (!agentProcessGroups.size) return next();
  const a = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!ownAddresses().has(a)) return next();
  const chain = peerChain(req.socket);
  if (chain === null) return next(); // no /proc: cannot tell
  if (!chain.length || chain.some((p) => agentProcessGroups.has(p.pgrp) || agentProcessGroups.has(p.pid))) {
    console.error(`[web] refused ${req.method} ${req.originalUrl} from ${chain.length ? 'an agent turn' : 'an untraceable local process'}`);
    return res.status(403).json({ error: 'not available to agents' });
  }
  return next();
}
app.use(['/api/conversations', '/api/memory', '/api/colleague', '/api/chat'], refuseAgents);
// Writes take JSON only: a cross-site form (which a logged-in browser would
// send with its basic-auth credentials) cannot be application/json.
app.use(['/api/conversations', '/api/memory', '/api/colleague', '/api/chat'], (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.is('application/json')) return next();
  res.status(415).json({ error: 'send JSON' });
});

// The colleague's identity and memory of the operator. Only people decide
// what it remembers: these refuse agents like everything here.
const handleMemory = memoryRoutes('/api/memory');
app.put('/api/memory', handleMemory((req) => {
  const text = req.body && typeof req.body.memory === 'string' ? req.body.memory : null;
  if (text === null) return { status: 400, error: 'memory (text) is required' };
  colleague.setMemory(text, { version: req.body.version });
  return null;
}));
app.put('/api/colleague', (req, res) => {
  try {
    colleague.setIdentity(req.body || {});
    res.json(memoryState());
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/api/conversations', (req, res) => {
  const list = workers({ includeStopped: true });
  res.json({ conversations: list.map(webSummary), repos: knownRepos() });
});

app.get('/api/conversations/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  const onChange = (id) => res.write(`event: change\ndata: ${JSON.stringify({ id })}\n\n`);
  const onActivity = (id, ev) => res.write(`event: activity\ndata: ${JSON.stringify({ id, ev })}\n\n`);
  const onMemory = () => res.write('event: memory\ndata: {}\n\n');
  conversations.on('change', onChange);
  conversations.on('activity', onActivity);
  colleague.on('change', onMemory);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    conversations.off('change', onChange);
    conversations.off('activity', onActivity);
    colleague.off('change', onMemory);
  });
});

app.get('/api/conversations/:id', (req, res) => {
  const c = resolveConversation(req.params.id);
  if (!c) return res.status(404).json({ error: 'conversation not found' });
  res.json({ conversation: webSummary(c), messages: conversations.messages(c.id), activity: conversations.activity(c.id), workNotes: conversations.workNotes(c.id) });
});

const webAuthor = (req) => (req.auth && req.auth.user) || 'operator';



// The chat with the orchestrator: the home of the web view. Workers' own
// messages (channel "worker") are its input, not part of the chat; nor are
// replies it chose to keep to itself.
// Merge requests waiting for the operator: in the orchestrator's meta
// (merges[id] = { worker, repo, pr, sha, title, state, error? }), each shown
// by a message in the chat. One open request per PR.
function askToMerge(conv, number, sha, title) {
  const o = orchestratorConversation();
  const merges = { ...(o.merges || {}) };
  for (const [k, m] of Object.entries(merges)) {
    if (m.worker === conv.id && m.pr === number && m.state === 'pending') merges[k] = { ...m, state: 'replaced' };
  }
  const id = crypto.randomBytes(6).toString('hex');
  merges[id] = { worker: conv.id, repo: conv.repo, pr: number, sha, title, state: 'pending', at: new Date().toISOString() };
  conversations.update(o.id, { merges });
  conversations.appendMessage(o.id, { from: { type: 'colleague', login: 'ragent' }, channel: 'web', merge: id,
    text: `Merge PR #${number} of ${conv.repo} ("${title}") into ${conv.base}? Its checks pass and it has no conflicts.` });
  return { id };
}
function setMerge(id, patch) {
  const o = orchestratorConversation();
  const merges = { ...(o.merges || {}) };
  merges[id] = { ...merges[id], ...patch };
  conversations.update(o.id, { merges });
  return merges[id];
}

function chatState() {
  const o = orchestratorConversation();
  const messages = conversations.messages(o.id)
    .filter((m) => m.channel !== 'worker' && !m.silent)
    .map((m) => ({ seq: m.seq, ts: m.ts, mine: !(m.from && m.from.type === 'colleague'), notice: !!m.notice, text: m.text,
      ...(m.merge ? { merge: { id: m.merge, ...((o.merges || {})[m.merge] || { state: 'unknown' }) } } : {}) }));
  return {
    id: o.id, name: colleague.identity().name,
    // A failed turn leaves its input unprocessed until it is tried again: failed, not queued.
    status: runningIds.has(o.id) ? 'running' : queuedIds.has(o.id) ? 'queued' : o.status === 'failed' ? 'failed'
      : (o.lastInboundSeq || 0) > o.processedSeq ? 'queued' : o.status,
    messages: messages.slice(-200), activity: runningIds.has(o.id) ? conversations.activity(o.id) : [],
    workers: workers().map(workerSummary),
  };
}
app.get('/api/chat', (req, res) => res.json(chatState()));
// The operator answers a merge request: { action: 'merge' | 'cancel' }.
app.post('/api/chat/merges/:id', async (req, res) => {
  const o = orchestratorConversation();
  const m = (o.merges || {})[req.params.id];
  if (!m) return res.status(404).json({ error: 'no such merge request' });
  if (m.state !== 'pending') return res.status(409).json({ error: `this request is ${m.state}` });
  const action = req.body && req.body.action;
  if (action !== 'merge' && action !== 'cancel') return res.status(400).json({ error: 'action is merge or cancel' });
  const conv = conversations.get(m.worker);
  if (action === 'cancel') {
    setMerge(req.params.id, { state: 'cancelled' });
    if (conv) notifyOrchestrator(conv, `The operator declined to merge PR #${m.pr}.`);
    return res.json(chatState());
  }
  setMerge(req.params.id, { state: 'merging' });
  try {
    if (!conv) throw Object.assign(new Error('the worker is gone'), { status: 404 });
    const r = await mergeWorkerPr(conv, { prNumber: m.pr, expectSha: m.sha });
    setMerge(req.params.id, { state: 'merged' });
    notifyOrchestrator(r.conv, `PR #${r.number} was merged (the operator confirmed).`);
    res.json(chatState());
  } catch (e) {
    if (e.retry) {
      // Not yet, not never: the button stays, with why.
      setMerge(req.params.id, { state: 'pending', error: scrubToken(e.message).slice(0, 300) });
      return res.status(409).json({ error: scrubToken(e.message), ...chatState() });
    }
    setMerge(req.params.id, { state: 'failed', error: scrubToken(e.message).slice(0, 300) });
    if (conv) notifyOrchestrator(conv, `Merging PR #${m.pr} failed after the operator confirmed: ${scrubToken(e.message).slice(0, 300)}`);
    res.status(e.status || 500).json({ error: scrubToken(e.message), ...chatState() });
  }
});
app.post('/api/chat', (req, res) => {
  const text = req.body && typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'empty message' });
  const o = orchestratorConversation();
  conversations.appendMessage(o.id, { from: { type: 'human', login: webAuthor(req) }, channel: 'web', text });
  conversations.update(o.id, { actionsSinceOperator: 0 });
  scheduleConversation(o.id);
  res.status(202).json(chatState());
});

app.post('/api/conversations/:id/messages', (req, res) => {
  const c = resolveConversation(req.params.id);
  if (!c) return res.status(404).json({ error: 'conversation not found' });
  const text = req.body && typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'empty message' });
  if (c.status === 'closed') conversations.update(c.id, { status: 'idle' }); // writing to it reopens it
  conversations.appendMessage(c.id, { from: { type: 'human', login: webAuthor(req) }, channel: 'web', text });
  scheduleConversation(c.id);
  res.status(202).json({ conversation: webSummary(conversations.get(c.id)) });
});

app.post('/api/conversations', async (req, res) => {
  const repo = req.body && typeof req.body.repo === 'string' ? req.body.repo.trim() : '';
  const text = req.body && typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'empty message' });
  if (!knownRepos().includes(repo)) return res.status(400).json({ error: `unknown repository "${repo}" (register it in agents.json first)` });
  try {
    const base = await repoDefaultBranch(repo);
    let conv = conversations.create({ repo, title: text.split('\n')[0].slice(0, 80), web: true, base, depth: 0, origin: null });
    conv = conversations.update(conv.id, { branch: `ragent/web-${conv.id.slice(0, 8)}` });
    conversations.addKey(conv.id, `web:${conv.id}`);
    conversations.appendMessage(conv.id, { from: { type: 'human', login: webAuthor(req) }, channel: 'web', text });
    scheduleConversation(conv.id);
    res.status(201).json({ conversation: webSummary(conversations.get(conv.id)) });
  } catch (e) {
    res.status(500).json({ error: scrubToken(e.message) });
  }
});

// ==================== Image Paste API ====================

const PASTE_IMAGE_DIR = '/tmp';
const PASTE_IMAGE_PREFIX = 'ragent-paste-';
const PASTE_IMAGE_MAX_BYTES = 5 * 1024 * 1024; // 5MB raw (matches Claude Code's internal limit)

// Valid image magic bytes
const IMAGE_SIGNATURES = [
  { bytes: [0x89, 0x50, 0x4E, 0x47], ext: 'png' },  // PNG
  { bytes: [0xFF, 0xD8, 0xFF], ext: 'jpg' },          // JPEG
  { bytes: [0x47, 0x49, 0x46], ext: 'gif' },           // GIF
  { bytes: [0x42, 0x4D], ext: 'bmp' },                 // BMP
];

function detectImageType(buffer) {
  for (const sig of IMAGE_SIGNATURES) {
    if (sig.bytes.every((b, i) => buffer[i] === b)) return sig.ext;
  }
  // WebP: RIFF....WEBP
  if (buffer.length >= 12 &&
      buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
      buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
    return 'webp';
  }
  return null;
}

// Cleanup old paste images on startup
try {
  const files = fs.readdirSync(PASTE_IMAGE_DIR);
  for (const file of files) {
    if (file.startsWith(PASTE_IMAGE_PREFIX)) {
      fs.unlinkSync(path.join(PASTE_IMAGE_DIR, file));
    }
  }
} catch (_) {}

app.post('/api/paste-image', (req, res) => {
  const { data } = req.body || {};

  if (!data || typeof data !== 'string') {
    return res.status(400).json({ error: 'Missing base64 image data' });
  }

  let buffer;
  try {
    buffer = Buffer.from(data, 'base64');
  } catch {
    return res.status(400).json({ error: 'Invalid base64 data' });
  }

  if (buffer.length === 0) {
    return res.status(400).json({ error: 'Empty image data' });
  }

  if (buffer.length > PASTE_IMAGE_MAX_BYTES) {
    return res.status(413).json({ error: 'Image too large (max 5MB)' });
  }

  const ext = detectImageType(buffer);
  if (!ext) {
    return res.status(400).json({ error: 'Unsupported image format' });
  }

  const filename = `${PASTE_IMAGE_PREFIX}${crypto.randomUUID()}.${ext}`;
  const filepath = path.join(PASTE_IMAGE_DIR, filename);

  try {
    fs.writeFileSync(filepath, buffer);
    res.json({ path: filepath });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save image' });
  }
});

// ==================== Tmux Window Management API ====================

const TMUX_SESSION = process.env.TMUX_SESSION_NAME || 'claude-workspace';
const tmuxEnv = { ...process.env, TMPDIR: '/tmp', TMUX: '' };

app.get('/api/tmux/windows', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.json({ enabled: false, windows: [] });
  }

  try {
    const output = execSync(
      `tmux list-windows -t '${shellEscape(TMUX_SESSION)}' -F "#{window_index}:#{window_name}:#{window_active}"`,
      { env: tmuxEnv, encoding: 'utf-8' }
    );

    const windows = output.trim().split('\n').map(line => {
      const [index, name, active] = line.split(':');
      return { index: parseInt(index), name, active: active === '1' };
    });

    res.json({ enabled: true, windows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function getActivePaneCwdPath() {
  try {
    const panePath = execSync(
      `tmux display-message -t '${shellEscape(TMUX_SESSION)}' -p '#{pane_current_path}'`,
      { env: tmuxEnv, encoding: 'utf-8' }
    ).trim();
    return panePath || WORKSPACE_DIR;
  } catch (error) {
    return WORKSPACE_DIR;
  }
}

app.post('/api/tmux/window', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  try {
    const startPath = getActivePaneCwdPath();
    execSync(`tmux new-window -t '${shellEscape(TMUX_SESSION)}' -c '${shellEscape(startPath)}'`, { env: tmuxEnv });
    execSync(`tmux send-keys -t '${shellEscape(TMUX_SESSION)}' 'source /etc/profile.d/claude-env.sh 2>/dev/null; export PATH=/workspace/.local/bin:$' 'PATH' Enter`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/tmux/window/:index', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  const windowIndex = parseInt(req.params.index);
  if (isNaN(windowIndex)) {
    return res.status(400).json({ error: 'Invalid window index' });
  }

  const { name } = req.body || {};
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Window name cannot be empty' });
  }

  const safeName = name.replace(/['"\\:]/g, '').substring(0, 32);

  try {
    execSync(`tmux rename-window -t '${shellEscape(TMUX_SESSION)}':${windowIndex} '${shellEscape(safeName)}'`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/tmux/window/:index', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  const windowIndex = parseInt(req.params.index);
  if (isNaN(windowIndex)) {
    return res.status(400).json({ error: 'Invalid window index' });
  }

  try {
    const windowCount = execSync(
      `tmux display -t '${shellEscape(TMUX_SESSION)}' -p '#{session_windows}'`,
      { env: tmuxEnv, encoding: 'utf-8' }
    ).trim();

    if (parseInt(windowCount) <= 1) {
      return res.status(400).json({ error: 'Cannot close the last window' });
    }

    execSync(`tmux kill-window -t '${shellEscape(TMUX_SESSION)}':${windowIndex}`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/tmux/window/:index', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  const windowIndex = parseInt(req.params.index);
  if (isNaN(windowIndex)) {
    return res.status(400).json({ error: 'Invalid window index' });
  }

  try {
    execSync(`tmux select-window -t '${shellEscape(TMUX_SESSION)}':${windowIndex}`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/tmux/split', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  try {
    const paneCount = execSync(
      `tmux display -t '${shellEscape(TMUX_SESSION)}' -p '#{window_panes}'`,
      { env: tmuxEnv, encoding: 'utf-8' }
    ).trim();

    if (parseInt(paneCount) >= 2) {
      return res.status(400).json({ error: 'Maximum 2 panes per window' });
    }

    const { direction } = req.body || {};
    const flag = direction === 'horizontal' ? '-h' : '-v';
    const startPath = getActivePaneCwdPath();
    execSync(`tmux split-window -t '${shellEscape(TMUX_SESSION)}' ${flag} -c '${shellEscape(startPath)}'`, { env: tmuxEnv });
    execSync(`tmux send-keys -t '${shellEscape(TMUX_SESSION)}' 'source /etc/profile.d/claude-env.sh 2>/dev/null; export PATH=/workspace/.local/bin:$' 'PATH' Enter`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/tmux/panes', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.json({ enabled: false, count: 0, activeIndex: 0, panes: [] });
  }

  try {
    const output = execSync(
      `tmux list-panes -t '${shellEscape(TMUX_SESSION)}' -F "#{pane_index}:#{pane_active}"`,
      { env: tmuxEnv, encoding: 'utf-8' }
    );

    const panes = output.trim().split('\n').map(line => {
      const [index, active] = line.split(':');
      return { id: parseInt(index), active: active === '1' };
    });

    const activePane = panes.find(p => p.active);
    res.json({ enabled: true, count: panes.length, activeIndex: activePane ? activePane.id : 0, panes });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/tmux/pane/switch', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  try {
    const { direction } = req.body || {};
    const target = direction === 'prev' ? ':.-' : ':.+';
    execSync(`tmux select-pane -t '${shellEscape(TMUX_SESSION)}'${target}`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/tmux/pane/close', (req, res) => {
  if (!process.env.TMUX_SESSION_NAME) {
    return res.status(400).json({ error: 'Tmux mode not enabled' });
  }

  try {
    const paneCount = execSync(
      `tmux display -t '${shellEscape(TMUX_SESSION)}' -p '#{window_panes}'`,
      { env: tmuxEnv, encoding: 'utf-8' }
    ).trim();

    if (parseInt(paneCount) <= 1) {
      return res.status(400).json({ error: 'Cannot close the only pane' });
    }

    execSync(`tmux kill-pane -t '${shellEscape(TMUX_SESSION)}'`, { env: tmuxEnv });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== Session Management API ====================

const sessionStore = new SessionStore();

// List all sessions
app.get('/api/sessions', (req, res) => {
  try {
    const userId = req.query.userId || undefined;
    const sessions = sessionStore.listSessions(userId);
    res.json({ sessions });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get single session details
app.get('/api/sessions/:id', (req, res) => {
  try {
    const meta = sessionStore.getSessionMeta(req.params.id);
    if (!meta) return res.status(404).json({ error: 'Session not found' });
    res.json(meta);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create a new session
app.post('/api/sessions', (req, res) => {
  try {
    const { userId, title } = req.body || {};
    const meta = sessionStore.createSession(userId || 'default', title || '');
    res.status(201).json(meta);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Save (backup) a session from ~/.claude/ to persistent store
app.post('/api/sessions/:id/save', (req, res) => {
  try {
    const meta = sessionStore.getSessionMeta(req.params.id);
    if (!meta) return res.status(404).json({ error: 'Session not found' });

    // Allow updating title on save
    if (req.body && req.body.title) {
      sessionStore.updateSessionMeta(req.params.id, { title: req.body.title });
    }

    const saved = sessionStore.saveSession(req.params.id);
    if (!saved) return res.status(500).json({ error: 'Save failed' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Load (restore) a session from persistent store to ~/.claude/
app.post('/api/sessions/:id/load', (req, res) => {
  try {
    const meta = sessionStore.getSessionMeta(req.params.id);
    if (!meta) return res.status(404).json({ error: 'Session not found' });

    const loaded = sessionStore.loadSession(req.params.id);
    if (!loaded) return res.status(500).json({ error: 'Load failed' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a session
app.delete('/api/sessions/:id', (req, res) => {
  try {
    sessionStore.deleteSession(req.params.id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==================== Preview API ====================

app.get('/api/ports', async (req, res) => {
  try {
    const openPorts = await detectOpenPorts();
    res.json({ ports: openPorts, timestamp: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ error: 'Failed to detect ports', message: error.message });
  }
});

app.use('/preview/:port', (req, res, next) => {
  const port = parseInt(req.params.port);

  if (isNaN(port) || !isValidPort(port)) {
    return res.status(400).json({ error: 'Invalid port' });
  }

  if (isBlockedPort(port)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const proxy = createProxyMiddleware({
    target: `http://localhost:${port}`,
    changeOrigin: true,
    pathRewrite: (path) => path.replace(new RegExp(`^/preview/${port}`), ''),
    onError: (err, req, res) => {
      if (res && typeof res.status === 'function') {
        if (!res.headersSent) {
          res.status(502).json({ error: 'Bad Gateway', message: 'Unable to connect to the development server', port });
        }
      } else if (res && typeof res.end === 'function') {
        try { res.end(); } catch (_) {}
      }
    },
    onProxyReq: (proxyReq) => {
      proxyReq.removeHeader('accept-encoding');
    },
    onProxyRes: (proxyRes, req, res) => {
      const contentType = proxyRes.headers['content-type'] || '';
      if (contentType.includes('text/html')) {
        const _write = res.write;
        const _end = res.end;
        let body = '';
        delete proxyRes.headers['content-length'];
        delete proxyRes.headers['content-encoding'];

        res.write = function(chunk) { body += chunk.toString(); };
        res.end = function(chunk) {
          if (chunk) body += chunk.toString();
          body = body.replace(/src="\/(?!\/)/g, `src="/preview/${port}/`);
          body = body.replace(/href="\/(?!\/)/g, `href="/preview/${port}/`);
          body = body.replace(/from\s+["']\/(?!\/)/g, `from "/preview/${port}/`);
          body = body.replace(/import\s*\(\s*["']\/(?!\/)/g, `import("/preview/${port}/`);
          res.write = _write;
          res.end = _end;
          res.end(body);
        };
      }
    }
  });

  proxy(req, res, next);
});

// ==================== Server Start ====================

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Frontend: http://localhost:${PORT}`);
  console.log(`Health: http://localhost:${PORT}/health`);
  console.log(`Serving static assets from: ${staticRoot}`);
  try { releaseOrphanDesks(); } catch (e) { console.error(`[conv] freeing orphan desks failed: ${e.message}`); }
  resumePendingConversations();
  setInterval(() => { checkWakes().catch((e) => console.error(`[wake] ${e.message}`)); }, WAKE_POLL_MS);
  if (PR_POLL_MS > 0) setInterval(() => { pollPrs().catch((e) => console.error(`[prs] ${scrubToken(e.message)}`)); }, PR_POLL_MS);
  setTimeout(() => {
    reconcileSweep().catch((e) => console.error('[reconcile] sweep failed:', scrubToken(e.message)));
  }, 5000);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});

// ==================== Agent SDK Chat Handler ====================

async function handleChatMessage(ws, clientId, msg) {
  const { sessionId, prompt } = msg;
  if (!sessionId || !prompt) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat_error', sessionId, error: 'Missing sessionId or prompt' }));
    }
    return;
  }

  // Prevent concurrent queries on the same session
  if (activeChatAborts.has(sessionId)) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat_error', sessionId, error: 'Session is busy' }));
    }
    return;
  }

  const meta = sessionStore.getSessionMeta(sessionId);
  if (!meta) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat_error', sessionId, error: 'Session not found' }));
    }
    return;
  }

  // Restore session files so resume can find them
  const isResume = !!meta.sdkSessionId;
  if (isResume) {
    sessionStore.loadSession(sessionId);
  }

  const abortController = new AbortController();
  activeChatAborts.set(sessionId, { abortController, clientId });

  try {
    const query = await getClaudeQuery();

    const isRoot = process.getuid && process.getuid() === 0;
    const options = {
      abortController,
      cwd: WORKSPACE_DIR,
      // bypassPermissions is blocked when running as root; fall back to default mode
      ...(isRoot ? {} : { permissionMode: 'bypassPermissions' }),
      allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Agent', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch', 'NotebookEdit'],
      maxTurns: 30,
    };

    // Resume existing session using the SDK's session ID
    if (isResume) {
      options.resume = meta.sdkSessionId;
    }

    // SDK expects { prompt, options } as a single object argument
    const conversation = query({ prompt, options });

    for await (const event of conversation) {
      if (ws.readyState !== WebSocket.OPEN) break;

      // Capture SDK session ID from the first message that carries it
      if (event.session_id && !meta.sdkSessionId) {
        sessionStore.updateSessionMeta(sessionId, { sdkSessionId: event.session_id });
        meta.sdkSessionId = event.session_id;
      }

      ws.send(JSON.stringify({
        type: 'chat_message',
        sessionId,
        message: event,
      }));
    }

    // Conversation round ended — send completion signal
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat_end', sessionId }));
    }

    // Auto-save after round completes
    if (process.env.SESSION_AUTO_SAVE !== 'false') {
      try { sessionStore.saveSession(sessionId); } catch (e) {
        console.error(`Auto-save failed for session ${sessionId}:`, e.message);
      }
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'chat_end', sessionId, aborted: true }));
      }
    } else {
      console.error(`Chat error for session ${sessionId}:`, error.message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'chat_error', sessionId, error: error.message }));
      }
    }
  } finally {
    activeChatAborts.delete(sessionId);
  }
}

// WebSocket server for terminal connections. noServer: the single upgrade
// handler below decides who gets a socket at all. (Attaching it with
// `{ server }` made ws answer EVERY upgrade itself -- unauthenticated, and
// racing the preview proxy for /preview/* sockets.)
const wss = new WebSocket.Server({ noServer: true, perMessageDeflate: false, clientTracking: true });

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
  : null;

// The only entry point for WebSocket upgrades: authenticate, check origin,
// then route to the preview proxy (dev-server HMR) or the terminal.
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  if (!auth.isAuthorized(req)) return rejectUpgrade(socket, 401, 'Unauthorized');
  if (!isOriginAllowed(req, ALLOWED_ORIGINS)) return rejectUpgrade(socket, 403, 'Forbidden');

  const url = req.url || '/';
  if (url.startsWith('/preview/')) {
    const match = url.match(/^\/preview\/(\d+)/);
    const port = match ? parseInt(match[1]) : NaN;
    if (!match || !isValidPort(port) || isBlockedPort(port)) return rejectUpgrade(socket, 400, 'Bad Request');
    const proxy = createProxyMiddleware({
      target: `http://localhost:${port}`,
      ws: true,
      changeOrigin: true
    });
    try {
      proxy.upgrade(req, socket, head);
    } catch (error) {
      socket.destroy();
    }
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

const connections = new Map();
let activeClientId = null;

wss.on('connection', (ws, req) => {
  // Auth + origin were already enforced in the upgrade handler.
  const clientId = Math.random().toString(36).substring(7);
  console.log(`Client ${clientId} connected`);

  const TMUX_SESSION = process.env.TMUX_SESSION_NAME;
  let shell, shellArgs, cwd;

  if (TMUX_SESSION) {
    let sessionExists = false;
    try {
      execSync(`tmux has-session -t '${shellEscape(TMUX_SESSION)}' 2>/dev/null`, { env: tmuxEnv, stdio: 'ignore' });
      sessionExists = true;
    } catch (e) {
      sessionExists = false;
    }

    if (!sessionExists) {
      try {
        execSync(`tmux new-session -d -s '${shellEscape(TMUX_SESSION)}' -c '${shellEscape(WORKSPACE_DIR)}'`, { env: tmuxEnv });
        execSync(`tmux send-keys -t '${shellEscape(TMUX_SESSION)}' 'source /etc/profile.d/claude-env.sh 2>/dev/null; export PATH=/workspace/.local/bin:$' 'PATH' Enter`, { env: tmuxEnv });
      } catch (e) {
        console.error(`Failed to create tmux session: ${e.message}`);
      }
    }

    try {
      execSync(`tmux set-option -t '${shellEscape(TMUX_SESSION)}' status off`, { env: tmuxEnv, stdio: 'ignore' });
      execSync(`tmux set-window-option -t '${shellEscape(TMUX_SESSION)}' aggressive-resize on`, { env: tmuxEnv, stdio: 'ignore' });
      execSync(`tmux set-option -t '${shellEscape(TMUX_SESSION)}' mouse on`, { env: tmuxEnv, stdio: 'ignore' });
      execSync(`tmux set-option -t '${shellEscape(TMUX_SESSION)}' history-limit 10000`, { env: tmuxEnv, stdio: 'ignore' });
    } catch (e) {}

    shell = 'tmux';
    shellArgs = ['attach-session', '-t', TMUX_SESSION];
    cwd = process.cwd();
  } else {
    shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || 'bash');
    shellArgs = process.platform === 'win32' ? [] : ['-i'];
    cwd = WORKSPACE_DIR;
  }

  let ptyProcess;

  try {
    ptyProcess = pty.spawn(shell, shellArgs, {
      name: 'xterm-color',
      cols: 80,
      rows: 24,
      cwd: cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        LANG: process.env.LANG || 'C.UTF-8',
        LC_ALL: process.env.LC_ALL || 'C.UTF-8',
        ...(TMUX_SESSION ? {} : {
          ...(process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? { ANTHROPIC_AUTH_TOKEN: process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN } : {}),
          ...(process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY } : {}),
          ...(process.env.CLAUDE_BASE_URL || process.env.ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL: process.env.CLAUDE_BASE_URL || process.env.ANTHROPIC_BASE_URL } : {}),
        }),
        PATH: [
          `${WORKSPACE_DIR}/.local/bin`,
          `${process.env.HOME || ''}/.local/bin`,
          process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
        ].filter(Boolean).join(':')
      }
    });

    connections.set(clientId, { ws, ptyProcess });
  } catch (error) {
    console.error(`Failed to create PTY process for ${clientId}:`, error);
    ws.close(1011, 'Internal server error');
    return;
  }

  ptyProcess.onData((data) => {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'data', data })); } catch (error) {}
    }
  });

  ptyProcess.onExit(({ exitCode, signal }) => {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'exit', exitCode, signal })); } catch (error) {}
    }
  });

  ws.on('message', (message) => {
    try {
      if (message.length > 1024 * 1024) return;

      const parsed = JSON.parse(message);
      const { type, data } = parsed;

      switch (type) {
        case 'input':
          activeClientId = clientId;
          if (typeof data === 'string' && data.length <= 1000) {
            ptyProcess.write(data);
          }
          break;
        case 'resize':
          if (activeClientId && activeClientId !== clientId) break;
          if (data && typeof data.cols === 'number' && typeof data.rows === 'number' &&
              data.cols > 0 && data.cols <= 1000 && data.rows > 0 && data.rows <= 1000) {
            ptyProcess.resize(data.cols, data.rows);
            if (TMUX_SESSION) {
              try { exec(`tmux refresh-client -t '${shellEscape(TMUX_SESSION)}'`); } catch (e) {}
            }
          }
          break;
        case 'ping':
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
          break;
        case 'chat':
          handleChatMessage(ws, clientId, parsed);
          break;
        case 'chat_abort':
          if (parsed.sessionId) {
            const entry = activeChatAborts.get(parsed.sessionId);
            if (entry) { entry.abortController.abort(); activeChatAborts.delete(parsed.sessionId); }
          }
          break;
      }
    } catch (error) {}
  });

  ws.on('close', () => cleanup(clientId));
  ws.on('error', () => cleanup(clientId));

  function cleanup(id) {
    if (activeClientId === id) activeClientId = null;
    const connection = connections.get(id);
    if (connection) {
      // Abort only this client's active chat sessions
      for (const [sid, entry] of activeChatAborts) {
        if (entry.clientId === id) {
          entry.abortController.abort();
          activeChatAborts.delete(sid);
        }
      }

      // Always kill the pty. Under tmux the pty is only an `attach-session`
      // CLIENT -- the session itself is owned by the detached tmux server, so
      // killing the client is exactly a detach and the session survives.
      // Skipping it leaked one process + one pty per disconnect (tab close,
      // mobile reconnect, network flap); 152 of them accumulated over five
      // weeks and exhausted the container's pids cgroup, after which every
      // fork() -- new ptys, tmux, even host sshd sessions -- failed EAGAIN.
      try { if (connection.ptyProcess) connection.ptyProcess.kill(); } catch (error) {}
      connections.delete(id);
    }
  }
});

process.on('SIGINT', () => {
  for (const [clientId, connection] of connections) {
    try {
      if (connection.ptyProcess) connection.ptyProcess.kill();
      if (connection.ws && connection.ws.readyState === WebSocket.OPEN) {
        connection.ws.close(1001, 'Server shutdown');
      }
    } catch (error) {}
  }
  connections.clear();
  server.close(() => process.exit(0));
});
