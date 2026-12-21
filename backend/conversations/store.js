const fs = require('fs');
const { EventEmitter } = require('events');
const path = require('path');
const crypto = require('crypto');

// Persistent conversation store — the colleague's unit of work (see
// docs/design/engineer-colleague.md). Lives on the /workspace volume so a
// container restart (every watchtower deploy) loses nothing:
//
//   <root>/index.json              "issue:owner/repo#5" / "pr:owner/repo#7" → conversation id
//   <root>/<id>/meta.json          state of the conversation
//   <root>/<id>/messages.jsonl     append-only message log
//   <root>/<id>/activity.jsonl     what the agent did in its latest turn (tool calls)
//   <root>/<id>/worknotes.md       the agent's own notes for this work: plan, progress, decisions
//
// Messages from people and other agents are "inbound"; the colleague's own
// replies are logged too (from.type 'colleague') but never make work. A
// conversation is "pending" when it holds inbound messages no finished turn
// has seen (lastInboundSeq > processedSeq), or when a turn was running when
// the process died. The scheduler is in memory; this file is what makes it recoverable.
// Single Node process, so plain atomic writes (tmp + rename) are enough.

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

// Emits 'change' (id) whenever a conversation's state or messages change,
// and 'activity' (id, event) as the agent works — the web view listens.
class ConversationStore extends EventEmitter {
  constructor(root) {
    super();
    this.setMaxListeners(0);
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
    this.indexPath = path.join(root, 'index.json');
  }

  _dir(id) {
    if (!/^[0-9a-f-]{36}$/.test(String(id))) throw new Error(`bad conversation id: ${id}`);
    return path.join(this.root, id);
  }
  _index() { return readJson(this.indexPath, {}); }

  get(id) {
    try { return readJson(path.join(this._dir(id), 'meta.json'), null); } catch (_) { return null; }
  }

  findByKey(key) {
    const id = this._index()[key];
    return id ? this.get(id) : null;
  }

  addKey(id, key) {
    const idx = this._index();
    if (idx[key] === id) return;
    idx[key] = id;
    writeJsonAtomic(this.indexPath, idx);
    const meta = this.get(id);
    if (meta && !meta.keys.includes(key)) this.update(id, { keys: [...meta.keys, key] });
  }

  create(fields) {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const meta = {
      id,
      sessionId: id,          // Claude session id: --session-id on the first turn, --resume after
      sessionStarted: false,
      repo: '',
      title: '',
      keys: [],
      branch: '',
      base: 'main',
      prNumber: null,
      depth: 0,
      origin: null,
      status: 'idle',         // idle | running | failed | closed
      lastSeq: 0,             // seq of the newest message
      lastInboundSeq: 0,      // seq of the newest message not written by the colleague
      processedSeq: 0,        // inbound seq up to which a finished turn has handled everything
      turns: 0,
      failures: 0,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      ...fields,
    };
    meta.keys = [];
    fs.mkdirSync(this._dir(id), { recursive: true });
    writeJsonAtomic(path.join(this._dir(id), 'meta.json'), meta);
    for (const key of fields.keys || []) this.addKey(id, key);
    return this.get(id);
  }

  update(id, patch) {
    const meta = this.get(id);
    if (!meta) throw new Error(`conversation not found: ${id}`);
    const next = { ...meta, ...patch, id, updatedAt: new Date().toISOString() };
    writeJsonAtomic(path.join(this._dir(id), 'meta.json'), next);
    this.emit('change', id);
    return next;
  }

  // msg: { from: { type: 'human'|'agent'|'system'|'colleague', login? }, channel, text, replyTo?, ref? }
  appendMessage(id, msg) {
    const meta = this.get(id);
    if (!meta) throw new Error(`conversation not found: ${id}`);
    const seq = meta.lastSeq + 1;
    const record = { seq, ts: new Date().toISOString(), ...msg };
    fs.appendFileSync(path.join(this._dir(id), 'messages.jsonl'), JSON.stringify(record) + '\n');
    const patch = { lastSeq: seq };
    if (!msg.from || msg.from.type !== 'colleague') {
      patch.lastInboundSeq = seq;
      patch.failures = 0; // new input earns fresh retries
    }
    if (msg.from && (msg.from.type === 'human' || msg.from.type === 'agent')) patch.autoWakes = 0; // someone else spoke
    // A person spoke: automatic CI fixes and conflict resolutions may start over.
    // (The operator's words through the orchestrator reset them in the server.)
    // Not an unprefixed comment on a worker's PR: those can come from bots running as a member.
    // Nor a review (review bots run as members too).
    if (msg.from && msg.from.type === 'human' && !(msg.ref && (msg.ref.unprefixed || msg.ref.noReset))) {
      patch.ciFixes = 0; patch.conflictTells = 0; patch.prComments = 0; patch.prCommentsCapped = false;
    }
    this.update(id, patch);
    return record;
  }

  messages(id, { afterSeq = 0 } = {}) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(this._dir(id), 'messages.jsonl'), 'utf8'); } catch (_) { return []; }
    return raw.split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch (_) { return null; }
    }).filter((m) => m && m.seq > afterSeq);
  }

  workNotes(id) {
    try { return fs.readFileSync(path.join(this._dir(id), 'worknotes.md'), 'utf8'); } catch (_) { return ''; }
  }

  setWorkNotes(id, text) {
    fs.writeFileSync(path.join(this._dir(id), 'worknotes.md'), String(text || ''));
    this.emit('change', id);
  }

  // The latest turn's activity, kept to the last `max` events.
  resetActivity(id) {
    fs.writeFileSync(path.join(this._dir(id), 'activity.jsonl'), '');
  }

  appendActivity(id, ev) {
    const record = { ts: new Date().toISOString(), ...ev };
    fs.appendFileSync(path.join(this._dir(id), 'activity.jsonl'), JSON.stringify(record) + '\n');
    this.emit('activity', id, record);
    return record;
  }

  activity(id, max = 200) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(this._dir(id), 'activity.jsonl'), 'utf8'); } catch (_) { return []; }
    const all = raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    return all.slice(-max);
  }

  list() {
    let names = [];
    try { names = fs.readdirSync(this.root); } catch (_) { return []; }
    return names.filter((n) => /^[0-9a-f-]{36}$/.test(n)).map((n) => this.get(n)).filter(Boolean);
  }

  // Conversations that need a turn: unprocessed messages, or a turn that was
  // cut off mid-run (status still 'running' after a restart).
  pending({ maxFailures = 3 } = {}) {
    return this.list().filter((c) => c.status !== 'closed' &&
      (c.status === 'running' || (c.lastInboundSeq || 0) > c.processedSeq) &&
      (c.failures || 0) < maxFailures);
  }
}

module.exports = { ConversationStore };
