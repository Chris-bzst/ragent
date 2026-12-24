// One colleague: a Claude Code process that stays up, in a home directory of
// its own. This only keeps it online, hands messages in and records what it
// says; what to do is the colleague's business (docs/design/team.md).
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { summarizeTool } = require('../conversations/stream');

// As an error; and as the CLI says it when it does not call it one.
const LOGIN = /not logged in|please run \/login|invalid api key|authentication_error|oauth token (has )?expired|API Error: 401/i;
const LOGIN_ONLY = /^(not logged in|invalid api key)\s*·\s*please run \/login\.?$/i;
const TRIES = 5; // how often a message is handed in before giving up on it
// Trouble that passes by itself: waited out, however long it takes.
const PASSING = /overloaded|rate.?limit|(usage|hour|daily|weekly|session) limit|hit your limit|API Error: (408|429|5\d\d)|connection (error|refused|reset|closed)|fetch failed|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN/i;
const passing = (text) => PASSING.test(text) && !/API Error: 4(?!08|29)\d\d|context (limit|window|length)/i.test(text);
const FAILED_TURN = '[ragent] Your last turn failed before you could finish it. Check where things stand and carry on.';
const LOG_MAX = 2 * 1024 * 1024; // past this, the older part of the log is dropped
const today = () => new Date().toISOString().slice(0, 10);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// End everything started with this mark in its environment. The CLI runs
// commands in process groups of their own, so killing its group misses them.
function endMarked(mark) {
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)); } catch (_) { return; } // not Linux
  for (const pid of pids) {
    try { if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(mark)) process.kill(Number(pid), 'SIGKILL'); } catch (_) {}
  }
}

class Member extends EventEmitter {
  // home: the colleague's own directory; stateDir: what Ragent keeps about it.
  constructor({ id, home, stateDir, bin = 'claude', env = () => process.env, onSpawn, onExit, scrub = (s) => s, backoffMs = 2000, retryMs = 60000, credentials = () => '', account = () => 'login', told = () => '', stale = () => false }) {
    super();
    this.scrub = (s) => { const t = scrub(String(s)); return this.usedCredentials ? t.split(this.usedCredentials).join('***') : t; };
    Object.assign(this, { id, home, stateDir, bin, envOf: env, onSpawn, onExit, backoffMs, retryMs, credentials, account, told, stale });
    this.stateFile = path.join(stateDir, 'state.json');
    this._recognize();
    this.logFile = path.join(stateDir, 'log.jsonl');
    // pending: messages handed in and not yet dealt with. They are sent
    // again if the process dies first.
    this.state = { session: null, started: false, pending: [], working: false, spend: { day: today(), usd: 0 }, ...readJson(this.stateFile, {}), mark: this.mark };
    this.activity = [];
    this.tasks = [];      // sub-agents and commands running in the background
    this.child = null;
    this.failures = 0;
    this.errors = 0;      // failed turns in a row
    this.wanted = false;  // should it be online?
    this.trouble = null;  // why it is not, for the web view
    const log = this.log();
    this.seq = log.reduce((n, e) => Math.max(n, e.seq), 0);
    this.latest = null;   // the last thing said here, for the web view
    for (const e of log) this._heard(e);
  }

  // The mark in its home says whose state this is: a new directory under the
  // same name is someone new, who starts afresh.
  _recognize() {
    const file = path.join(this.home, '.ragent-id');
    try { this.mark = fs.readFileSync(file, 'utf8').trim(); } catch (_) { this.mark = ''; }
    const known = readJson(this.stateFile, null);
    if (this.mark && (!known || known.mark === this.mark)) return;
    if (known) { try { fs.renameSync(this.stateDir, `${this.stateDir}.left-${Date.now()}`); } catch (e) { console.error(`[team] ${this.id}: ${e.message}`); } }
    if (!this.mark) {
      this.mark = crypto.randomUUID();
      try { fs.writeFileSync(file, this.mark + '\n'); } catch (e) { console.error(`[team] ${this.id}: ${e.message}`); }
    }
  }

  // Is the directory still theirs?
  sameHome() {
    try { return fs.readFileSync(path.join(this.home, '.ragent-id'), 'utf8').trim() === this.mark; } catch (_) { return false; }
  }

  // ── what it is ──────────────────────────────────────────────────────────
  config() {
    let c = {};
    this.badConfig = null;
    try { c = JSON.parse(fs.readFileSync(path.join(this.home, 'member.json'), 'utf8')) || {}; } catch (e) {
      if (e.code !== 'ENOENT') { c = this.state.config || {}; this.badConfig = `member.json cannot be read (${e.message}); what it said before still counts`; }
    }
    // Kept with its state: it must hold over a restart too.
    if (!this.badConfig && JSON.stringify(c) !== JSON.stringify(this.state.config || {})) this.save({ config: c });
    return { name: String(c.name || this.id), lead: !!c.lead, paused: !!c.paused, repos: (Array.isArray(c.repos) ? c.repos : []).map(String) };
  }

  spentToday() {
    return this.state.spend.day === today() ? this.state.spend.usd : 0;
  }

  status() {
    if (!this.child) return this.wanted ? 'restarting' : 'offline';
    if (this.state.working) return 'working';
    return this.tasks.length ? 'background' : 'idle';
  }

  summary() {
    const c = this.config();
    return {
      id: this.id, mark: this.mark, ...c, status: this.status(), trouble: this.trouble || this.badConfig, waiting: this.state.pending.length,
      background: this.tasks, latest: this.latest, doing: this.state.working ? this.activity[this.activity.length - 1] || null : null, spentToday: Math.round(this.spentToday() * 100) / 100, seq: this.seq,
    };
  }

  // ── the record of what was said ─────────────────────────────────────────
  log() {
    let raw = '';
    try { raw = fs.readFileSync(this.logFile, 'utf8'); } catch (_) { return []; }
    return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  }

  _heard({ seq, ts, kind, text, silent }) {
    if (silent || !['said', 'notice', 'operator'].includes(kind)) return;
    // A question with its answers to choose from (see `told` in server.js) stays open until the operator says something.
    const asks = kind !== 'operator' && ((kind === 'said' && /^\[options\]/im.test(text)) || !!(this.latest && this.latest.asks));
    this.latest = { seq, ts, kind, text: text.slice(0, 200), asks };
  }

  // What the page shows: the last `max` entries that are meant to be seen.
  shown(max = 200) {
    return this.log().filter((e) => !e.silent).slice(-max);
  }

  record(kind, text, extra = {}) {
    const e = { seq: ++this.seq, ts: new Date().toISOString(), kind, text: this.scrub(text).slice(0, 20000), ...extra };
    if (this.gone) return e; // what is there now is someone else's
    this._heard(e);
    // A full disk must not take the server (and the terminal to fix it) down.
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.appendFileSync(this.logFile, JSON.stringify(e) + '\n');
      if (fs.statSync(this.logFile).size > LOG_MAX) {
        let lines = this.log().map((x) => JSON.stringify(x) + '\n');
        let size = 0;
        lines = lines.reverse().filter((l) => (size += l.length) < LOG_MAX / 2).reverse();
        fs.writeFileSync(this.logFile, lines.join(''));
      }
    } catch (err) { console.error(`[team] ${this.id}: could not write its log: ${err.message}`); }
    this.emit('change');
    return e;
  }

  save(patch = {}) {
    Object.assign(this.state, patch);
    if (this.gone) return;
    try { writeJson(this.stateFile, this.state); } catch (err) { console.error(`[team] ${this.id}: could not save its state: ${err.message}`); }
    this.emit('change');
  }

  // ── online ──────────────────────────────────────────────────────────────
  start() {
    this.wanted = true;
    if (this.child || this.restartTimer) return;
    this._spawn();
  }

  stop(why = null) {
    this.wanted = false;
    this.trouble = why;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this._kill();
    this.emit('change');
  }

  restart() {
    this.failures = 0;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.wanted = true;
    if (this.child) this._kill(); else this._spawn(); // on exit it comes back
  }

  _kill() {
    if (!this.child) return;
    this.stopping = true; // what it reports from now on is about being stopped
    // It leads its own process group: whatever it started goes with it.
    try { process.kill(-this.child.pid, 'SIGTERM'); } catch (_) {}
    const c = this.child;
    setTimeout(() => { if (this.child === c) { try { process.kill(-c.pid, 'SIGKILL'); } catch (_) {} } }, 3000).unref();
  }

  _spawn() {
    this.restartTimer = null;
    clearTimeout(this.retryTimer);
    this.stopping = false;
    this.interrupted = false;
    if (!this.state.session) this.save({ session: crypto.randomUUID(), started: false, reported: 0 });
    this.usedCredentials = this.credentials();
    this.usedAccount = this.account(this);
    const told = this.told(this);
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
      '--dangerously-skip-permissions', '--name', this.id, ...(told ? ['--append-system-prompt', told] : []),
      this.state.started ? '--resume' : '--session-id', this.state.session];
    const nonce = crypto.randomUUID();
    const child = spawn(this.bin, args, { cwd: this.home, env: { ...this.envOf(this), RAGENT_MEMBER: nonce }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.fresh = true; // no result yet from this process
    this.needsLogin = false;
    this.upSince = Date.now();
    let err = '';
    let buf = '';
    // Decoded as streams, so a character split across two chunks stays whole.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let m = null;
        try { m = JSON.parse(line); } catch (_) { err = (err + line + '\n').slice(-2000); }
        try { if (m) this._event(m); } catch (e) { console.error(`[team] ${this.id}: ${e.stack}`); }
      }
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.stdin.on('error', () => {}); // it went away: what was sent is still pending
    let gone = false;
    const exited = (code) => {
      if (gone) return;
      gone = true;
      if (child.pid && this.onExit) this.onExit(child.pid);
      this._exited(code, err);
    };
    child.on('error', (e) => { err += e.message; exited(null); });
    // Whatever it had started goes with it: an orphan would run on beside
    // the next process, and would no longer be known as a colleague's.
    child.on('exit', () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {} endMarked(`RAGENT_MEMBER=${nonce}`); });
    child.on('close', exited);
    if (child.pid && this.onSpawn) this.onSpawn(child.pid);
    setTimeout(() => { if (this.child === child && this.trouble && !this.needsLogin) { this.trouble = null; this.emit('change'); } }, 15000).unref();
    // Cut off in the middle of something: say so, and hand over again what it had not dealt with.
    const lost = this.state.working || this.state.lostTasks;
    this.tasks = [];
    if (this.state.started && lost) {
      const again = this._waiting();
      const text = `[ragent] You were restarted in the middle of your work. Your conversation, memory and reminders are kept; sub-agents and background commands that were running are gone. Check where things stand and carry on.${again.length ? ' What you had not finished with is handed to you again; you may have seen it.' : ''}`;
      this.save({ pending: [{ text, notice: true }, ...again], working: false, lostTasks: false });
    } else this.save({ pending: [...this.state.pending.filter((p) => p.notice).slice(0, 1).map((p) => ({ text: p.text, notice: true })), ...this._waiting()], // told before, but not heard yet
      working: false, lostTasks: false });
    for (const m of this.state.pending) this._write(m);
    this.emit('change');
  }

  // What is to be handed in, without what Ragent itself had to say about it.
  _waiting() {
    return this.state.pending.filter((m) => !m.notice).map((m) => ({ text: m.text, tries: m.tries || 0 }));
  }

  // Messages it was at work on when something went wrong: one try more, and
  // no more after TRIES.
  _tried(pending) {
    const all = pending.map((p) => (p.taken ? { ...p, tries: (p.tries || 0) + 1 } : p));
    for (const p of all) if (p.tries >= TRIES) this.record('notice', `Given up after ${TRIES} tries: ${p.text.slice(0, 200)}`);
    return all.filter((p) => !(p.tries >= TRIES));
  }

  _exited(code, err) {
    this.child = null;
    this.activity = [];
    // It crashed: perhaps over what it was given.
    if (this.wanted && !this.stopping) this.save({ pending: this._tried(this.state.pending) });
    if (!this.wanted) { this.emit('change'); return; }
    if (this.stopping) { this.trouble = null; this._spawn(); return; } // a restart that was asked for: no trouble, no waiting
    const said = err.trim();
    // The session it was to resume is gone, or was created just before a crash.
    if (/no conversation found/i.test(said)) {
      this.save({ session: null, started: false, reported: 0 });
      this.record('notice', 'Its earlier session could not be found, so it starts a new one. Its memory and files are kept.');
    } else if (/already in use/i.test(said)) this.save({ started: true });
    if (Date.now() - this.upSince > 10 * 60000) this.failures = 0;
    this.failures++;
    this.trouble = this.scrub(said.split('\n').pop() || `exited with code ${code}`).slice(0, 300);
    if (this.failures === 3) this.record('notice', `It cannot stay online: ${this.trouble}\nRagent keeps trying.${/unknown option/i.test(said) ? ' Claude Code is probably too old: run `claude update` in the terminal.' : ''}`);
    this.restartTimer = setTimeout(() => this._spawn(), Math.min(this.backoffMs * 2 ** (this.failures - 1), 5 * 60000));
    this.emit('change');
  }

  // ── messages in ─────────────────────────────────────────────────────────
  deliver(text) {
    const m = { text: String(text) };
    this.save({ pending: [...this.state.pending, m] });
    if (this.needsLogin && this.child) return this.restart(); // pick up a login made meanwhile
    if (this.child) this._write(m);
    return undefined;
  }

  _write(m) {
    this.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: m.text } }) + '\n');
  }

  interrupt() {
    if (!this.child || !this.state.working) return false;
    this.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } }) + '\n');
    this.interrupted = true;
    return true;
  }

  // ── what it does and says ───────────────────────────────────────────────
  _event(m) {
    if (m.type === 'system' && m.subtype === 'init') {
      // `/clear` goes on in a new session, whose costs count from zero.
      if (m.session_id && m.session_id !== this.state.session) this.save({ session: m.session_id, started: true, ...(this.fresh ? {} : { reported: 0 }) });
      else if (!this.state.started) this.save({ started: true });
    }
    if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
      this.tasks = (m.tasks || []).map((t) => String(t.description || t.task_type || 'task').slice(0, 120));
      // Being stopped, it ends its tasks and reports none: they are lost all the same.
      if (!this.stopping) this.save({ lostTasks: this.tasks.length > 0 });
    }
    if (m.type === 'user' && m.isReplay) this._taken(m);
    if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) this._doing(m);
    if (m.type === 'result') this._result(m);
  }

  // The CLI hands our messages to the model (possibly in the middle of a
  // turn). Several that were waiting come as one, joined by newlines.
  _taken(m) {
    const c = m.message && m.message.content;
    let text = typeof c === 'string' ? c : (c || []).map((p) => p.text || '').join('\n');
    const waiting = this.state.pending.filter((x) => !x.taken && !x.failed);
    const next = () => waiting.find((x) => !x.taken && x.text && text.startsWith(x.text)); // not always in our order
    let p = next();
    if (!p && waiting[0]) waiting[0].taken = true;
    for (; p; p = next()) {
      p.taken = true;
      text = text.slice(p.text.length).replace(/^\n+/, '');
    }
    if (waiting.length) this.save({ working: true });
  }

  _doing(m) {
    // A sub-agent in the background does not make its colleague busy.
    if (!m.parent_tool_use_id && !this.state.working) { this.activity = []; this.save({ working: true }); }
    for (const part of m.message.content) {
      if (part.type === 'tool_use') {
        const i = part.input || {};
        if (part.name === 'SendMessage' && !m.parent_tool_use_id) this.record('peer', i.message || i.summary || '', { to: this.nameOf ? this.nameOf(String(i.to || '')) : String(i.to || '') });
        this._act({ kind: 'tool', tool: part.name, detail: this.scrub(part.name === 'Bash' && i.description ? String(i.description).slice(0, 160) : summarizeTool(part.name, i)), sub: !!m.parent_tool_use_id });
      } else if (part.type === 'text' && part.text.trim()) {
        this._act({ kind: 'say', text: this.scrub(part.text.trim().slice(0, 300)), sub: !!m.parent_tool_use_id });
      }
    }
  }

  _act(ev) {
    this.activity.push(ev);
    if (this.activity.length > 100) this.activity.shift();
    this.emit('activity', ev);
  }

  _result(m) {
    // The CLI reports a running total. A resumed session goes on from its
    // earlier total, or from zero if that was not saved (a hard kill).
    const total = Number(m.total_cost_usd) || 0;
    const before = this.state.reported || 0;
    const spent = this.fresh && total < before ? total : Math.max(0, total - before);
    const reported = this.fresh ? total : Math.max(total, before); // a dying CLI may report 0
    this.fresh = false;
    if (this.stopping && m.is_error) { // cut off by being stopped: it is told, and gets its messages, when it is back
      this.save({ reported, spend: { day: today(), usd: this.spentToday() + spent } });
      if (spent) this.emit('spent', spent);
      return;
    }
    const text = String(m.result || '').trim();
    const stopped = this.interrupted && (m.is_error || !text);
    const login = m.is_error ? LOGIN.test(text) : LOGIN_ONLY.test(text);
    const failed = !stopped && (m.is_error || login);
    this.interrupted = false;
    // Dealt with; or, if the turn failed, to be handed in again.
    let pending = this.state.pending;
    if (failed) {
      // A turn of its own (a reminder, a sub-agent that finished) had no message.
      if (!pending.some((p) => p.taken || p.text === FAILED_TURN)) pending = [...pending, { text: FAILED_TURN, taken: true }];
      if (!login && !passing(text)) pending = this._tried(pending);
      pending = pending.map(({ taken, ...p }) => (taken ? { ...p, failed: true } : p));
    } else {
      // Commands like /clear are dealt with by the CLI, which does not hand them back.
      const command = pending.some((p) => p.taken) ? null : pending.find((p) => !p.failed && /^\/[\w:-]+(\s|$)/.test(p.text));
      pending = pending.filter((p) => !p.taken && p !== command);
    }
    this.save({ working: false, pending, reported, spend: { day: today(), usd: this.spentToday() + spent } });
    if (stopped) this.record('notice', 'Stopped. It is waiting for you.');
    else if (failed) {
      const was = this.trouble;
      this.needsLogin = login;
      this.trouble = login ? (this.usedAccount === 'account' ? 'The API key was refused' : 'Claude Code is not logged in') : this.scrub(text || m.subtype || 'error').slice(0, 300);
      if (login) {
        this.emit('loggedout', this.usedAccount);
        const now = this.account(this);
        // There is another way in (the lead has the API key): on with that.
        if ((now !== this.usedAccount && now !== 'none') || this.stale(this)) { this.trouble = null; this.restart(); if (spent) this.emit('spent', spent); return; }
      }
      if (this.trouble !== was) {
        this.record('notice', login && this.usedAccount === 'account'
          ? 'The API key (or endpoint) this place uses for Claude was refused. Correct CLAUDE_API_KEY or CLAUDE_BASE_URL where Ragent is deployed, and restart it. What reached me meanwhile is kept.'
          : login ? 'Claude is not logged in here, so I cannot work yet. Log in at the top of this page. What reached me meanwhile is kept, and I carry on by myself.'
          : `This turn failed: ${this.trouble}\nIt is tried again by itself.`);
      }
      if (!pending.some((p) => p.failed)) this.errors = 0; // nothing left to wait for
      else if (!login) this._retryLater();
    } else {
      this.trouble = null;
      this.failures = 0;
      this.errors = 0;
      if (spent) this.emit('answered', this.usedAccount);
      if (text) this.record('said', text.replace(/^\[silent\]\s*/i, ''), /^\[silent\]/i.test(text) ? { silent: true } : {});
      this._retry(); // it works again: what had failed goes in now
    }
    if (spent) this.emit('spent', spent);
  }

  _retry() {
    clearTimeout(this.retryTimer);
    if (!this.child || this.stopping) return;
    const again = this.state.pending.filter((p) => p.failed);
    if (!again.length) return;
    for (const p of again) p.failed = false;
    this.save();
    for (const p of again) this._write(p);
  }

  _retryLater() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._retry(), Math.min(this.retryMs * 2 ** this.errors++, 30 * 60000));
    this.retryTimer.unref();
  }
}

module.exports = { LOGIN, LOGIN_ONLY, Member, readJson, writeJson };
