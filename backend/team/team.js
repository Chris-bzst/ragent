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

class Team extends EventEmitter {
  // budget(): dollars the whole team may spend a day (0: no limit).
  // newcomer(): { name, about } for a lead who is just starting.
  constructor({ home, stateDir, budget = () => 0, memberOptions = {}, scanMs = 5000, mailMs = 3000, github = () => ({}), newcomer = () => ({}), login = null }) {
    super();
    Object.assign(this, { home, stateDir, budget, memberOptions, scanMs, mailMs, github, newcomer, login });
    // Logged in: everyone who had to wait carries on.
    if (login) login.on('in', () => { for (const m of this.members.values()) if (m.needsLogin && m.wanted) m.restart(); });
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
    this.closed = true;
    clearInterval(this.timer);
    for (const id of [...this.mail.keys()]) this.handIn(id); // kept for the next start
    for (const m of this.members.values()) m.stop();
  }

  // Bring online who should be, let go who left, mind the budget.
  scan() {
    if (this.closed) return; // going down: nobody is brought back
    this._meet();
    this.ensure();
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

  // Who is here, by their directories.
  _meet() {
    let ids = [];
    try { ids = fs.readdirSync(this.home).filter((n) => ID.test(n) && fs.existsSync(path.join(this.home, n, 'CLAUDE.md'))); } catch (e) {
      if (e.code !== 'ENOENT') throw e; // cannot look right now: nobody has left
    }
    for (const [id, m] of this.members) {
      if (ids.includes(id) && m.sameHome()) continue;
      m.stop();
      this.members.delete(id);
      this.emit('change', id);
    }
    for (const id of ids) {
      if (this.members.has(id)) continue;
      const m = new Member({ id, home: path.join(this.home, id), stateDir: path.join(this.stateDir, id), ...this.memberOptions });
      m.on('change', () => this.emit('change', id));
      m.on('activity', (ev) => this.emit('activity', id, ev));
      m.nameOf = (to) => {
        const pid = Number((String(to).match(/^uds:.*\/(\d+)\.sock$/) || [])[1]);
        const other = [...this.members.values()].find((x) => x.id === to || (pid && x.child && x.child.pid === pid));
        return other ? other.config().name : to;
      };
      m.on('loggedout', () => { if (this.login) this.login.out(); });
      m.on('spent', (usd) => { this.addSpend(usd); this.scan(); });
      this.members.set(id, m);
      this.emit('change', id);
    }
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

  // Two are there from the start: the lead, and the caretaker who belongs to
  // the place. The lead brings in everyone else. If the lead's directory is
  // removed there is a new one (starting over); a caretaker who was let go
  // stays away.
  ensure() {
    if (!this.lead()) this._settle('lead', { lead: true, name: 'Lead', ...this.newcomer() });
    const once = path.join(this.stateDir, 'founded');
    if (fs.existsSync(once)) return;
    const { about } = this.newcomer();
    if (this._settle('caretaker', { name: 'Caretaker', about })) {
      this.get('caretaker').deliver('[ragent] You have just started here. Read your CLAUDE.md, look around briefly and do what it says to set up first. If all is well, finish with [silent].');
    }
    try { fs.mkdirSync(this.stateDir, { recursive: true }); fs.writeFileSync(once, ''); } catch (e) { console.error(`[team] ${e.message}`); }
  }

  _settle(id, { name, about = '', lead = false }) {
    const dir = path.join(this.home, id);
    if (fs.existsSync(dir)) return false;
    const text = fs.readFileSync(path.join(__dirname, 'templates', `${id}.md`), 'utf8')
      .replace(/\{\{name\}\}/g, () => name).replace(/\{\{workspace\}\}/g, () => path.dirname(this.home))
      .replace('{{about}}', () => String(about).trim() || '(nothing yet: write here what you learn)');
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, 'member.json'), { name, ...(lead ? { lead } : {}), repos: [] });
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), text);
    this._meet();
    return true;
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
    const text = describe(event, payload, this.github());
    if (text) this.post(m, text);
    return !!text;
  }

  post(m, text) {
    if (!this.mail.has(m.id)) {
      this.mail.set(m.id, []);
      setTimeout(() => this.handIn(m.id), this.mailMs);
    }
    this.mail.get(m.id).push(text);
    if (this.closed) this.handIn(m.id); // no later to wait for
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
