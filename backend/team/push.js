// The way to the operator when the page is closed: Web Push to the browsers
// that asked for it. The words are encrypted for that browser; the push
// service in between (Google, Apple, Mozilla) cannot read them.
const webpush = require('web-push');
const { readJson, writeJson } = require('./member');

const plain = (text) => String(text).replace(/```[\s\S]*?(```|$)/g, ' ').replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1').replace(/^[ \t]*(#{1,6}|[-*+>])[ \t]+/gm, '').replace(/[*`|]/g, '').replace(/\s+/g, ' ').trim();

class Push {
  constructor({ file, send = webpush.sendNotification, retryMs = [5000, 30000, 180000] }) {
    Object.assign(this, { file, _send: send, retryMs });
  }

  _state() {
    const s = readJson(this.file, null);
    if (s && s.publicKey) return s;
    const fresh = { ...webpush.generateVAPIDKeys(), browsers: [] };
    writeJson(this.file, fresh);
    return fresh;
  }

  key() { return this._state().publicKey; }

  // `site`: where this browser found us; push services want an address to turn to.
  add(sub, site) {
    if (!sub || !/^https:\/\//.test(String(sub.endpoint)) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return false;
    const s = this._state();
    const { endpoint, keys: { p256dh, auth } } = sub;
    const browsers = s.browsers.filter((b) => b.endpoint !== endpoint);
    writeJson(this.file, { ...s, browsers: [...browsers, { endpoint, keys: { p256dh, auth }, site: /^https:\/\//.test(site || '') ? site : 'https://localhost' }] });
    return true;
  }

  async say(title, text) {
    const s = this._state();
    const body = JSON.stringify({ title, body: [...plain(text)].slice(0, 240).join('') });
    const gone = [];
    this.last = body;
    await Promise.all(s.browsers.map(async (b) => {
      for (let n = 0; ; n++) {
        try {
          await this._send(b, body, { vapidDetails: { subject: b.site, publicKey: s.publicKey, privateKey: s.privateKey }, TTL: 24 * 3600, urgency: 'high', timeout: 15000 });
          return;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) { gone.push(b.endpoint); return; } // switched off there
          console.error(`[push] ${new URL(b.endpoint).host}: ${e.statusCode || e.message}`);
          const passing = !e.statusCode || e.statusCode === 429 || e.statusCode >= 500;
          if (!passing || n >= this.retryMs.length) return;
          await new Promise((r) => { setTimeout(r, this.retryMs[n]); });
          if (this.last !== body) return; // there is newer to say, and only the newest is shown
        }
      }
    }));
    if (gone.length) { const now = this._state(); writeJson(this.file, { ...now, browsers: now.browsers.filter((b) => !gone.includes(b.endpoint)) }); }
  }
}

module.exports = { Push };
