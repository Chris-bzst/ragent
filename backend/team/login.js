// Is Claude Code logged in here, and logging it in from the web page:
// `claude auth login` gives a link and takes the code the person gets there.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

class Login extends EventEmitter {
  // token(): one given at deployment (CLAUDE_CODE_OAUTH_TOKEN), if any.
  // memo: a file to remember in which token a login on the page replaced.
  constructor({ bin, env = () => process.env, checkMs = 30000, token = () => '', memo = null }) {
    super();
    Object.assign(this, { bin, env, checkMs, token, memo });
    this.news = 0;         // what was learned otherwise: an answer of `status` from before it is old
    this.since = 0;        // when the newest login was made: a refusal of a process older than that is not about it
    this.tokenRefused = false; // tried again after a restart, or when someone is written to: a 401 may pass
    this.badToken = null;  // replaced by a login on the page, for good
    try { if (memo) this.badToken = fs.readFileSync(memo, 'utf8').trim(); } catch (_) { /* none */ }
    this.refused = null;   // the saved login that was refused, though `status` still counts it
    this.loggedIn = null; // not known (yet, or to an older CLI)
    this.url = null;      // where to go, while a login is under way
    this.error = null;
  }

  state() {
    return { loggedIn: this.loggedIn, url: this.url, error: this.error };
  }

  // Look now, and again while not known to be logged in (it may be done in the terminal).
  start() {
    this.timer = setInterval(() => { if (this.loggedIn !== true) this.check(); }, this.checkMs);
    this.timer.unref();
    return this.check();
  }

  stop() {
    clearInterval(this.timer);
    this.cancel();
  }

  usesToken() {
    return !this.tokenRefused && this.hasToken();
  }

  hasToken() {
    return !!this.token() && this._hash() !== this.badToken;
  }

  _hash() {
    return crypto.createHash('sha256').update(this.token()).digest('hex');
  }

  _dropToken() {
    if (!this.hasToken()) return;
    this.badToken = this._hash();
    try { if (this.memo) { fs.mkdirSync(path.dirname(this.memo), { recursive: true }); fs.writeFileSync(this.memo, `${this.badToken}\n`); } } catch (e) { console.error(`[login] ${e.message}`); }
  }

  _set(loggedIn) {
    const was = this.loggedIn;
    this.loggedIn = loggedIn;
    if (was !== loggedIn) this.emit('change');
    if (was === false && loggedIn) { this.since = Date.now(); this.emit('in'); }
  }

  _saved() {
    try { return fs.readFileSync(path.join(this.env().HOME || '', '.claude', '.credentials.json'), 'utf8'); } catch (_) { return ''; }
  }

  // `status` only looks at what is stored, not whether it still works.
  check() {
    const { news } = this;
    const token = this.usesToken();
    const saved = this._saved();
    return new Promise((done) => {
      execFile(this.bin, ['auth', 'status'], { env: this.env(), timeout: 15000 }, (err, out) => {
        if (news !== this.news) { done(this.check()); return; }
        const refused = !token && this.refused !== null && saved === this.refused;
        let now = null;
        try { now = !!JSON.parse(out).loggedIn; } catch (_) { // an older CLI: a new login shows in the file
          if (this.refused !== null && saved && !refused) now = true;
        }
        if (now !== null && !(now && refused)) { this.refused = null; this._set(now); }
        done(this.loggedIn);
      });
    });
  }

  // Someone running on `used`, up since `start`, was told it is not logged in: that counts,
  // whatever `status` says. Resolves when it is known whether there is another.
  async out(used, start = Infinity) {
    if (used === 'token') {
      if (!this.usesToken()) return;
      this.news++;
      this.tokenRefused = true;
      this._set(false);
      await this.check(); // there may be a saved login as well
    } else if (used === 'login' && this.loggedIn !== false && start >= this.since) {
      this.news++;
      this.refused = this._saved();
      this._set(false);
    }
  }

  // Someone running on `used` got an answer: it works (again).
  ok(used) {
    if (used === 'token' ? !this.usesToken() : !['login', 'none'].includes(used)) return;
    if (this.loggedIn === false && this.refused === null && !(this.tokenRefused && this.hasToken())) return; // logged out since
    if (this.loggedIn !== true) this.news++;
    if (this.loggedIn === false) this.tokenRefused = false; // it was the token that worked
    this.refused = null;
    this._set(true);
  }

  // Resolves once there is a link (or it failed).
  begin() {
    this.cancel();
    this.error = null;
    return new Promise((done) => {
      // No browser here: the person opens the link in theirs.
      const child = spawn(this.bin, ['auth', 'login'], { env: { ...this.env(), BROWSER: '/bin/true' }, stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child;
      let said = '';
      const heard = (d) => {
        if (this.child !== child) return;
        said += d;
        const m = said.match(/https:\/\/\S+(?=\s)/);
        if (m && !this.url) { [this.url] = m; this.emit('change'); done(this.state()); }
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', heard);
      child.stderr.on('data', (d) => { heard(d); if (this.child === child && d.trim()) { this.error = d.trim().slice(0, 400); setTimeout(() => this.emit('answer'), 700).unref(); } }); // it may be about to give up: then that is the answer
      child.stdin.on('error', () => {});
      const over = (code) => {
        if (this.child !== child) { done(this.state()); return; }
        this.child = null;
        this.url = null;
        clearTimeout(this.limit);
        if (code === 0) { // the newest login is the one to use
          this.news++;
          this.error = null;
          this.refused = null;
          this._dropToken();
          const was = this.loggedIn;
          this._set(true);
          if (was !== false) { this.since = Date.now(); this.emit('in'); }
        } else if (!this.error) this.error = 'It did not work. Try again, or run `claude` in the terminal.';
        this.emit('change');
        this.emit('answer');
        done(this.state());
      };
      child.on('error', (e) => { this.error = e.message; over(1); });
      child.on('close', over);
      this.limit = setTimeout(() => { this.cancel(); this.emit('change'); }, 10 * 60000);
      this.limit.unref();
    });
  }

  // The code from the page; resolves with how it went.
  code(text) {
    if (!this.child) return Promise.resolve({ ...this.state(), error: this.error || 'Start again: this sign-in is over.' });
    this.error = null;
    return new Promise((done) => {
      const answer = () => { clearTimeout(t); this.off('answer', answer); done(this.state()); };
      const t = setTimeout(answer, 30000);
      this.on('answer', answer);
      this.child.stdin.write(`${String(text).replace(/\s+/g, '')}\n`);
    });
  }

  cancel() {
    clearTimeout(this.limit);
    if (this.child) this.child.kill();
    this.child = null;
    this.url = null;
  }
}

module.exports = { Login };
