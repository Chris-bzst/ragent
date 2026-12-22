// The office: who works here, keeping them online, and the mail.
// A colleague is a directory with a CLAUDE.md under `home`; making one
// brings it online, removing it lets it go (docs/design/team.md).
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { Member, readJson, writeJson } = require('./member');
const { describe } = require('./github');

const today = () => new Date().toISOString().slice(0, 10);
const ID = /^[a-z0-9][a-z0-9-]{0,30}$/;
const TEMPLATES = { lead: 'lead.md', caretaker: 'caretaker.md' };

class Team extends EventEmitter {
  // budget(): dollars the whole team may spend a day (0: no limit).
  constructor({ home, stateDir, budget = () => 0, memberOptions = {}, scanMs = 5000, mailMs = 3000, github = {} }) {
    super();
    Object.assign(this, { home, stateDir, budget, memberOptions, scanMs, mailMs, github });
    this.members = new Map();
    this.mail = new Map(); // id → GitHub lines collected for a moment
    this.setMaxListeners(0);
    // What the team spent today, whoever is still here.
    this.spendFile = path.join(stateDir, 'spend.json');
    this.spend = readJson(this.spendFile, null) || { day: today(), usd: 0 };
  }

  start() {
    this.scan();
    this.timer = setInterval(() => { try { this.scan(); } catch (e) { console.error(`[team] ${e.stack}`); } }, this.scanMs);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    for (const id of [...this.mail.keys()]) this.handIn(id); // kept for the next start
    for (const m of this.members.values()) m.stop();
  }

  // Bring online who should be, let go who left, mind the budget.
  scan() {
    let ids = [];
    try { ids = fs.readdirSync(this.home).filter((n) => ID.test(n) && fs.existsSync(path.join(this.home, n, 'CLAUDE.md'))); } catch (_) {}
    for (const id of ids) {
      if (this.members.has(id)) continue;
      const m = new Member({ id, home: path.join(this.home, id), stateDir: path.join(this.stateDir, id), ...this.memberOptions });
      m.on('change', () => this.emit('change', id));
      m.on('activity', (ev) => this.emit('activity', id, ev));
      m.on('spent', (usd) => { this.addSpend(usd); this.scan(); });
      this.members.set(id, m);
      this.emit('change', id);
    }
    for (const [id, m] of this.members) {
      if (!ids.includes(id)) { m.stop(); this.members.delete(id); this.archive(id); this.emit('change', id); }
    }
    const over = this.overBudget();
    for (const m of this.members.values()) {
      const why = over ? `Today's budget of $${this.budget()} is used up; the team goes on tomorrow (UTC), or when RAGENT_DAILY_BUDGET_USD is raised.`
        : m.config().paused ? 'Paused (member.json).' : null;
      if (why && m.wanted) { m.stop(why); if (over) m.record('notice', why); } else if (why) m.trouble = why;
      else if (!m.wanted) { m.trouble = null; m.start(); }
      // A new GitHub token reaches it with its next start: when it has nothing to lose.
      else if (m.status() === 'idle' && !m.state.pending.length && m.usedCredentials !== m.credentials()) m.restart();
    }
  }

  // Someone who left takes nothing along: a successor under the same id starts afresh.
  archive(id) {
    const dir = path.join(this.stateDir, id);
    try { if (fs.existsSync(dir)) fs.renameSync(dir, `${dir}.left-${Date.now()}`); } catch (e) { console.error(`[team] ${id}: ${e.message}`); }
  }

  addSpend(usd) {
    this.spend = { day: today(), usd: this.spentToday() + usd };
    try { writeJson(this.spendFile, this.spend); } catch (e) { console.error(`[team] ${e.message}`); }
  }

  spentToday() {
    return this.spend.day === today() ? this.spend.usd : 0;
  }

  overBudget() {
    const b = Number(this.budget()) || 0;
    return b > 0 && this.spentToday() >= b;
  }

  get(id) { return this.members.get(id) || null; }

  list() {
    return [...this.members.values()].map((m) => m.summary()).sort((a, b) => Number(b.lead) - Number(a.lead) || a.id.localeCompare(b.id));
  }

  lead() {
    return [...this.members.values()].find((m) => m.config().lead) || null;
  }

  // ── joining ─────────────────────────────────────────────────────────────
  hire(kind, name, { about = '', language = '' } = {}) {
    const fail = (msg, status) => { throw Object.assign(new Error(msg), { status }); };
    if (!Object.hasOwn(TEMPLATES, kind)) fail('unknown kind of colleague', 400);
    const dir = path.join(this.home, kind);
    if (fs.existsSync(path.join(dir, 'CLAUDE.md'))) fail('already here', 409);
    const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!n) fail('a name is needed', 400);
    const text = fs.readFileSync(path.join(__dirname, 'templates', TEMPLATES[kind]), 'utf8')
      .replace(/\{\{name\}\}/g, () => n).replace('{{about}}', () => String(about).trim() || '(nothing yet: write here what you learn)');
    if (!this.members.has(kind)) this.archive(kind); // left while Ragent was down
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, 'member.json'), { name: n, lead: kind === 'lead', repos: [] });
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), text);
    this.scan();
    const m = this.get(kind);
    m.deliver('[ragent] You have just joined. Read your CLAUDE.md, look around briefly, do what it says to set up first, then introduce yourself to the operator in a few sentences.' +
      (/^[a-zA-Z-]{2,20}$/.test(language) ? ` Their browser is set to ${language}: write to them in that language.` : ''));
    return m;
  }

  // ── mail ────────────────────────────────────────────────────────────────
  say(id, text) {
    const m = this.get(id);
    if (!m) return null;
    m.record('operator', text);
    m.deliver(text);
    return m;
  }

  // The colleague who has this repository, if someone does.
  owner(repo) {
    const r = String(repo).toLowerCase();
    return [...this.members.values()].find((m) => m.config().repos.some((x) => x.toLowerCase() === r)) || null;
  }

  // A webhook for a member. Lines arriving together (CI finishes in several
  // suites) go in together.
  githubEvent(m, event, payload) {
    const text = describe(event, payload, this.github);
    if (!text) return false;
    if (!this.mail.has(m.id)) {
      this.mail.set(m.id, []);
      setTimeout(() => this.handIn(m.id), this.mailMs);
    }
    this.mail.get(m.id).push(text);
    return true;
  }

  handIn(id) {
    const lines = this.mail.get(id);
    this.mail.delete(id);
    const m = this.get(id);
    if (!m || !lines || !lines.length) return;
    m.record('github', lines.join('\n\n'));
    m.deliver(`[github]\n${lines.join('\n\n')}`);
  }
}

module.exports = { Team };
