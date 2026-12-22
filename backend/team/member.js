// One colleague: a Claude Code process that stays up, in a home directory of
// its own. This only keeps it online, hands messages in and records what it
// says; what to do is the colleague's business (docs/design/team.md).
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { summarizeTool } = require('../conversations/stream');

const LOGIN = /not logged in|please run \/login|invalid api key|authentication_error|oauth token (has )?expired|\b401\b/i;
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

class Member extends EventEmitter {
  // home: the colleague's own directory; stateDir: what Ragent keeps about it.
  constructor({ id, home, stateDir, bin = 'claude', env = () => process.env, onSpawn, onExit, scrub = (s) => s, backoffMs = 2000 }) {
    super();
    Object.assign(this, { id, home, stateDir, bin, envOf: env, onSpawn, onExit, scrub, backoffMs });
    this.stateFile = path.join(stateDir, 'state.json');
    this.logFile = path.join(stateDir, 'log.jsonl');
    // pending: messages handed in and not yet dealt with. They are sent
    // again if the process dies first.
    this.state = { session: null, started: false, pending: [], working: false, spend: { day: today(), usd: 0 }, ...readJson(this.stateFile, {}) };
    this.activity = [];
    this.tasks = [];      // sub-agents and commands running in the background
    this.child = null;
    this.failures = 0;
    this.wanted = false;  // should it be online?
    this.trouble = null;  // why it is not, for the web view
    this.seq = this.log(1).reduce((n, e) => Math.max(n, e.seq), 0);
  }

  // ── what it is ──────────────────────────────────────────────────────────
  config() {
    const c = readJson(path.join(this.home, 'member.json'), {}) || {};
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
      id: this.id, ...c, status: this.status(), trouble: this.trouble, waiting: this.state.pending.length,
      background: this.tasks, spentToday: Math.round(this.spentToday() * 100) / 100, seq: this.seq,
    };
  }

  // ── the record of what was said ─────────────────────────────────────────
  log(max = 200) {
    let raw = '';
    try { raw = fs.readFileSync(this.logFile, 'utf8'); } catch (_) { return []; }
    return raw.split('\n').filter(Boolean).slice(-max).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
  }

  record(kind, text, extra = {}) {
    const e = { seq: ++this.seq, ts: new Date().toISOString(), kind, text: this.scrub(String(text)), ...extra };
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.appendFileSync(this.logFile, JSON.stringify(e) + '\n');
    this.emit('change');
    return e;
  }

  save(patch = {}) {
    Object.assign(this.state, patch);
    writeJson(this.stateFile, this.state);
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
    // It leads its own process group: whatever it started goes with it.
    try { process.kill(-this.child.pid, 'SIGTERM'); } catch (_) {}
    const c = this.child;
    setTimeout(() => { if (this.child === c) { try { process.kill(-c.pid, 'SIGKILL'); } catch (_) {} } }, 3000).unref();
  }

  _spawn() {
    this.restartTimer = null;
    if (!this.state.session) this.save({ session: crypto.randomUUID(), started: false });
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
      '--dangerously-skip-permissions', '--name', this.id, this.state.started ? '--resume' : '--session-id', this.state.session];
    const child = spawn(this.bin, args, { cwd: this.home, env: this.envOf(this), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.cost = 0;      // the CLI reports the total since the process started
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
        if (m) this._event(m);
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
    child.on('close', exited);
    if (child.pid && this.onSpawn) this.onSpawn(child.pid);
    setTimeout(() => { if (this.child === child && this.trouble && !this.needsLogin) { this.trouble = null; this.emit('change'); } }, 15000).unref();
    // Cut off in the middle of something: say so, and hand over again what it had not dealt with.
    const lost = this.state.working || this.state.lostTasks;
    this.tasks = [];
    if (this.state.started && lost) {
      const again = this.state.pending.map((m) => m.text);
      const text = `[ragent] You were restarted in the middle of your work. Your conversation, memory and reminders are kept; sub-agents and background commands that were running are gone. Check where things stand and carry on.${again.length ? `\n\nNot dealt with yet (you may have seen it):\n\n${again.join('\n\n')}` : ''}`;
      this.save({ pending: [{ text }], working: false, lostTasks: false });
    } else if (this.state.working || this.state.lostTasks) this.save({ working: false, lostTasks: false });
    for (const m of this.state.pending) this._write(m);
    this.emit('change');
  }

  _exited(code, err) {
    this.child = null;
    this.activity = [];
    if (!this.wanted) { this.emit('change'); return; }
    const said = err.trim();
    // The session it was to resume is gone, or was created just before a crash.
    if (/no conversation found/i.test(said)) {
      this.save({ session: null, started: false });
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
    if (!this.child) return false;
    this.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } }) + '\n');
    this.interrupted = true;
    return true;
  }

  // ── what it does and says ───────────────────────────────────────────────
  _event(m) {
    if (m.type === 'system' && m.subtype === 'init' && !this.state.started) this.save({ started: true });
    if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
      this.tasks = (m.tasks || []).map((t) => String(t.description || t.task_type || 'task').slice(0, 120));
      this.save({ lostTasks: this.tasks.length > 0 });
    }
    if (m.type === 'user' && m.isReplay) this._taken(m);
    if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) this._doing(m);
    if (m.type === 'result') this._result(m);
  }

  // The CLI hands our message to the model (possibly in the middle of a turn).
  _taken(m) {
    const c = m.message && m.message.content;
    const text = typeof c === 'string' ? c : (c || []).map((p) => p.text || '').join('');
    const p = this.state.pending.find((x) => !x.taken && x.text === text) || this.state.pending.find((x) => !x.taken);
    if (p) { p.taken = true; this.save({ working: true }); }
  }

  _doing(m) {
    if (!this.state.working) { this.activity = []; this.save({ working: true }); }
    for (const part of m.message.content) {
      if (part.type === 'tool_use') {
        const i = part.input || {};
        if (part.name === 'SendMessage' && !m.parent_tool_use_id) this.record('peer', i.message || i.summary || '', { to: String(i.to || '') });
        this._act({ kind: 'tool', tool: part.name, detail: this.scrub(summarizeTool(part.name, i)), sub: !!m.parent_tool_use_id });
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
    const total = Number(m.total_cost_usd) || 0;
    const spent = Math.max(0, total - this.cost);
    this.cost = total;
    const spend = { day: today(), usd: this.spentToday() + spent };
    this.save({ working: false, spend, pending: this.state.pending.filter((p) => !p.taken) });
    const text = String(m.result || '').trim();
    if (LOGIN.test(text) && text.length < 400) {
      this.needsLogin = true;
      this.trouble = 'Claude Code is not logged in';
      this.record('notice', 'Claude Code is not logged in here. Open the terminal, run `claude` and log in (or set CLAUDE_API_KEY), then write to me again.');
    } else if (this.interrupted) {
      this.interrupted = false;
      this.record('notice', 'Stopped. It is waiting for you.');
    } else if (m.is_error) {
      this.trouble = this.scrub(text || m.subtype || 'error').slice(0, 300);
      this.record('notice', `This turn failed: ${this.trouble}`);
    } else {
      this.trouble = null;
      this.failures = 0;
      if (text) this.record('said', text.replace(/^\[silent\]\s*/i, ''), /^\[silent\]/i.test(text) ? { silent: true } : {});
    }
    if (spent) this.emit('spent');
  }
}

module.exports = { Member, readJson, writeJson };
