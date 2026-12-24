// Is Claude Code logged in here, and logging it in from the web page:
// `claude auth login` gives a link and takes the code the person gets there.
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

class Login extends EventEmitter {
  constructor({ bin, env = () => process.env, checkMs = 30000 }) {
    super();
    Object.assign(this, { bin, env, checkMs });
    this.loggedIn = null; // not known (yet, or to an older CLI)
    this.url = null;      // where to go, while a login is under way
    this.error = null;
  }

  state() {
    return { loggedIn: this.loggedIn, url: this.url, error: this.error };
  }

  // Look now, and again while logged out (it may be done in the terminal).
  start() {
    this.timer = setInterval(() => { if (this.loggedIn === false) this.check(); }, this.checkMs);
    this.timer.unref();
    return this.check();
  }

  stop() {
    clearInterval(this.timer);
    this.cancel();
  }

  check() {
    return new Promise((done) => {
      execFile(this.bin, ['auth', 'status'], { env: this.env(), timeout: 15000 }, (err, out) => {
        let was = this.loggedIn;
        try { this.loggedIn = !!JSON.parse(out).loggedIn; } catch (_) { was = this.loggedIn; }
        if (was !== this.loggedIn) this.emit('change');
        if (was === false && this.loggedIn) this.emit('in');
        done(this.loggedIn);
      });
    });
  }

  // A colleague was told it is not logged in: that counts, whatever `status` says.
  out() {
    if (this.loggedIn === false) return;
    this.loggedIn = false;
    this.emit('change');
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
      child.stderr.on('data', (d) => { heard(d); if (this.child === child && d.trim()) { this.error = d.trim().slice(0, 400); this.emit('answer'); } });
      child.stdin.on('error', () => {});
      const over = async (code) => {
        if (this.child !== child) { done(this.state()); return; }
        this.child = null;
        this.url = null;
        clearTimeout(this.limit);
        if (code === 0) { this.error = null; await this.check(); if (this.loggedIn === null) this.loggedIn = true; } else if (!this.error) this.error = 'It did not work. Try again, or run `claude` in the terminal.';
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
