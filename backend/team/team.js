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

// Once, when Claude is logged in: the lead gets the place going, and whoever
// is brought in begins.
const CARETAKER = `if there is no caretaker yet (id caretaker, who looks after this place: disk, versions, logins, webhooks, Ragent itself), bring one in now. Their charter is ready: make their CLAUDE.md from ${path.join(__dirname, 'templates', 'caretaker.md')}, in one command, with what is in double braces already filled in (name: pick one, in the operator's language if you know it; workspace: the full path of the directory two levels above yours). They begin by themselves as soon as it is there.`;
const SETTLE = {
  new: `[ragent] You have just started here, and Claude is logged in. Read your CLAUDE.md, and ${CARETAKER} Then, unless the operator has already asked for something, see what is there, if anything, and come to them: they do not know you yet.`,
  old: `[ragent] Something new: this place should have a caretaker, and you bring them in: ${CARETAKER} Then finish with [silent], unless there is something the operator must know.`,
  hello: '[ragent] You have just started here. Read your CLAUDE.md and begin.',
  place: '[ragent] How this place works has changed. You are told it each time you start ("The place you work in" and what follows it), and it holds over your CLAUDE.md and over what you said before. Go through it again and act on what is new to you. Take out of your CLAUDE.md, and your memory, what it covers or contradicts; keep who you are, what you are responsible for and what you have learned. Then finish with [silent], unless there is something the operator should hear.',
};
const settling = (p) => Object.keys(SETTLE).find((k) => p.text.startsWith(SETTLE[k]));
// Raised when place.js changes in a way those already here should act on.
const PLACE = 2;

class Team extends EventEmitter {
  // budget(): dollars the whole team may spend a day (0: no limit).
  // newcomer(): { name, about } for a lead who is just starting.
  // language(): that of the operator's browser, if one was here.
  constructor({ home, stateDir, budget = () => 0, memberOptions = {}, scanMs = 5000, mailMs = 3000, github = () => ({}), newcomer = () => ({}), language = () => '', login = null }) {
    super();
    Object.assign(this, { home, stateDir, budget, memberOptions, scanMs, mailMs, github, newcomer, language, login });
    // Logged in: everyone who had to wait carries on.
    if (login) login.on('in', () => { if (!this.timer) return; for (const m of this.members.values()) if (m.needsLogin && m.wanted) m.restart(); this.scan(); });
    this.members = new Map();
    this.mail = new Map(); // id → GitHub lines collected for a moment
    this.setMaxListeners(0);
    // What the team spent today, whoever is still here.
    this.spendFile = path.join(stateDir, 'spend.json');
    this.spend = readJson(this.spendFile, null) || { day: today(), usd: 0 };
  }

  // Who works here is known from here on, and what is sent to them is kept;
  // they come online with start().
  open() {
    this._try(() => { this._meet(); this.ensure(); });
  }

  start() {
    if (this.closed) return;
    this.scan();
    this.timer = setInterval(() => this.scan(), this.scanMs);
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
    this._try(() => this._scan());
  }

  // A full disk, say, must not take the server (and the terminal to fix it) down.
  _try(f) {
    try { f(); this.problem = null; } catch (e) {
      if (this.problem !== e.message) console.error(`[team] ${e.stack}`);
      this.problem = e.message;
    }
  }

  _scan() {
    if (this.closed) return; // going down: nobody is brought back
    this._meet();
    this._try(() => this.ensure()); // those who are here come online all the same
    const over = this.overBudget();
    for (const m of this.members.values()) {
      const why = over ? `Today's budget of $${this.budget()} is used up; the team goes on tomorrow (UTC), or when RAGENT_DAILY_BUDGET_USD is raised.`
        : m.config().paused ? 'Paused (member.json).' : null;
      if (why && m.wanted) { m.stop(why); if (over) m.record('notice', why, m.config().lead ? { alarm: 'place' } : {}); } else if (why) m.trouble = why;
      else if (!m.wanted) { m.trouble = null; m.start(); }
      // A new GitHub token, a login instead of the API key, or someone else as
      // the lead reaches it with its next start: when it has nothing to lose.
      // The operator's key is left alone at once: whatever runs in the
      // background, and whatever could not be done on it.
      else if (m.child && !m.state.working && m.usedAccount === 'key' && m.account(m) !== 'key') m.restart();
      else if (m.status() === 'idle' && !m.state.pending.length && (m.usedCredentials !== m.credentials() || m.usedAccount !== m.account(m) || m.usedTold !== m.told(m))) m.restart();
      else if (m.state.settling && m.child && !m.needsLogin && this._loggedIn(m)) { const kind = m.state.settling; m.save({ settling: false }); m.deliver((SETTLE[kind] || SETTLE.new) + (m.config().lead && this.language() ? ` (The operator's browser is set to ${this.language()}.)` : '')); }
      if (m.state.held && m.state.held.length && m.account(m) !== 'key') { const { held } = m.state; m.save({ held: [] }); m.deliver(held.join('\n\n')); }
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
      m.gone = true;
      m.stop();
      this.members.delete(id);
      this.emit('change', id);
    }
    for (const id of ids) {
      if (this.members.has(id)) continue;
      const m = new Member({ id, home: path.join(this.home, id), stateDir: path.join(this.stateDir, id), ...this.memberOptions });
      m.on('change', () => this.emit('change', id));
      m.on('activity', (ev) => this.emit('activity', id, ev));
      m.otherLead = () => [...this.members.values()].some((x) => x !== m && x.state.config && x.state.config.lead === true);
      m.on('word', (e) => {
        const c = m.config();
        const lead = this.lead();
        if (e.alarm === 'place') this._raise(m, e);
        else if (c.lead) this.emit('word', m, e); // to the operator
        else if (e.alarm === 'stuck' && lead) this.give(lead, `[ragent] About ${c.name} (id ${id}): ${e.text}`);
      });
      m.nameOf = (to) => {
        const pid = Number((String(to).match(/^uds:.*\/(\d+)\.sock$/) || [])[1]);
        const other = [...this.members.values()].find((x) => x.id === to || (pid && x.child && x.child.pid === pid));
        return other ? other.config().name : to;
      };
      m.on('answered', (used) => { if (used !== 'key') this.raised = null; if (this.login) this.login.ok(used); });
      m.on('loggedout', (used) => {
        if (this.login) this.login.out(used, m.upSince);
        // Settling in has to wait for the login: it is not for the operator's key.
        if (['key', 'none'].includes(m.account(m)) && m.state.pending.some(settling)) m.save({ settling: settling(m.state.pending.find(settling)), pending: m.state.pending.filter((p) => !settling(p)) });
      });
      m.on('spent', (usd) => { this.addSpend(usd); this.scan(); });
      this.members.set(id, m);
      // (A lead from before settling in was a thing: ensure() comes first.)
      const { settling: due, started, place } = m.state;
      if (due === undefined && !started && !m.config().lead) m.save({ settling: 'hello', place: PLACE });
      else if (place !== PLACE && !due && !(m.config().lead && due === undefined && started)) m.save({ place: PLACE, ...(started ? { settling: 'place' } : {}) });
      this.emit('change', id);
    }
  }

  // Trouble of the whole place: once to the operator, whoever ran into it
  // first (the lead may be idle), until things work again. After a moment: a
  // refused token may turn out to have a login behind it.
  _raise(m, e) {
    if (this.raised === e.text) return;
    this.raised = e.text;
    setTimeout(() => {
      if (m.wanted && ['login', 'token'].includes(m.account(m))) { this.raised = null; return; }
      const lead = this.lead() || m;
      if (lead !== m && !lead.toldLogin) { lead.toldLogin = true; lead.record('notice', e.text); } // the page shows what the lead says
      this.emit('word', lead, e);
    }, 3000).unref();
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

  // The lead is there from the start, and again if their directory is removed
  // (starting over). Everyone else is brought in by them.
  ensure() {
    const dir = path.join(this.home, 'lead');
    const charter = path.join(dir, 'CLAUDE.md');
    const lead = this.lead();
    if (lead && lead.state.settling === undefined) { // from before leads did this
      let had = [];
      try { had = [...fs.readdirSync(this.home), ...fs.readdirSync(this.stateDir)]; } catch (_) { /* nobody yet */ }
      lead.save({ settling: had.some((n) => n.startsWith('caretaker')) ? false : 'old' });
    }
    if (lead || fs.existsSync(charter)) return;
    // Someone who only lost their charter keeps their name and repositories.
    const file = path.join(dir, 'member.json');
    const making = `${charter}.new`; // left behind if this is cut off
    const known = fs.existsSync(file) && !fs.existsSync(making);
    const { name = 'Lead', about = '' } = { ...this.newcomer(), ...(known ? { name: String((readJson(file, null) || {}).name || 'Lead') } : {}) };
    const text = fs.readFileSync(path.join(__dirname, 'templates', 'lead.md'), 'utf8')
      .replace(/\{\{name\}\}/g, () => name)
      .replace('{{about}}', () => String(about).trim() || '(nothing yet: write here what you learn)');
    fs.mkdirSync(dir, { recursive: true });
    const draft = known ? `${charter}.again` : making; // whole or not at all: the charter is what makes them exist
    fs.writeFileSync(draft, text);
    if (!known) writeJson(file, { name, lead: true, repos: [] });
    fs.renameSync(draft, charter);
    this._meet();
    if (!known) this.get('lead').save({ settling: 'new' });
  }

  // For certain: the lead's first act costs something.
  _loggedIn(m) {
    if (m.usedAccount !== m.account(m)) return false;
    return m.usedAccount === 'account' || (['login', 'token'].includes(m.usedAccount) && (!this.login || this.login.loggedIn === true));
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
    this.give(m, `[github]\n${lines.join('\n\n')}`);
  }

  // The operator's key is for answering them: anything else waits for the login.
  give(m, text) {
    if (m.account(m) === 'key') m.save({ held: [...(m.state.held || []), text] });
    else m.deliver(text);
  }
}

module.exports = { Team };
