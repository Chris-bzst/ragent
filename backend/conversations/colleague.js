const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// The colleague: one identity for all the operator's repositories, and its
// memory of the operator (see docs/design/engineer-colleague.md).
//
//   <dir>/colleague.json          { "name": "...", "persona": "..." }
//   <dir>/memory.md               what the operator confirmed it should remember
//   <dir>/memory-proposals.json   what it asked to remember, awaiting the operator
//
// The agent only ever proposes; the operator accepts (possibly edited),
// rejects, or edits the memory through Ragent. Emits 'change' on any of it.
//
// Agents run as the same OS user and could write these files themselves.
// So what reaches the agent is the confirmed copy — kept beside the files
// (memory.confirmed.md, colleague.confirmed.json) so it survives restarts,
// and replaced only through these methods. A file changed behind the
// server's back is reported (drift()) and ignored until the operator adopts
// or restores it; meanwhile writes are refused, so nothing overwrites a
// hand edit. (Not a hard boundary: a process of the same user can rewrite
// both copies. Separate OS users would be.)

const DEFAULT_NAME = 'Ragent';
const MAX_PENDING = 30;
const MAX_FACT = 300;
const MEMORY_MAX = 16 * 1024;

const tooBig = () => Object.assign(new Error(`the memory is full (${MEMORY_MAX / 1024} KB): edit it to make room first`), { status: 413 });

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const norm = (t) => String(t || '').replace(/^\s*[-*]\s+/, '').replace(/\s+/g, ' ').trim();

class Colleague extends EventEmitter {
  constructor(dir) {
    super();
    this.setMaxListeners(0);
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.identityPath = path.join(dir, 'colleague.json');
    this.memoryPath = path.join(dir, 'memory.md');
    this.proposalsPath = path.join(dir, 'memory-proposals.json');
    this.confirmedMemoryPath = path.join(dir, 'memory.confirmed.md');
    this.confirmedIdentityPath = path.join(dir, 'colleague.confirmed.json');
    // First boot (or an instance from before confirmed copies): the files as
    // they are become the confirmed version.
    let memory, identity;
    try { memory = fs.readFileSync(this.confirmedMemoryPath, 'utf8'); } catch (_) { memory = this._diskMemory(); }
    try { identity = JSON.parse(fs.readFileSync(this.confirmedIdentityPath, 'utf8')); } catch (_) { identity = null; }
    if (!identity || typeof identity.name !== 'string') identity = this._diskIdentity();
    this.confirmed = { memory, identity };
    this._saveConfirmed();
  }

  _saveConfirmed() {
    writeAtomic(this.confirmedMemoryPath, this.confirmed.memory);
    writeAtomic(this.confirmedIdentityPath, JSON.stringify(this.confirmed.identity, null, 2) + '\n');
  }

  _refuseOverDrift() {
    const d = this.drift();
    if (d.memory || d.identity) {
      throw Object.assign(new Error(`${[d.memory && 'memory.md', d.identity && 'colleague.json'].filter(Boolean).join(' and ')} changed outside Ragent: adopt or restore that change first, so it is not overwritten`), { status: 409 });
    }
  }

  _diskMemory() {
    try { return fs.readFileSync(this.memoryPath, 'utf8'); } catch (_) { return ''; }
  }

  _diskIdentity() {
    let j = {};
    try { j = JSON.parse(fs.readFileSync(this.identityPath, 'utf8')) || {}; } catch (_) {}
    const name = typeof j.name === 'string' && validName(j.name) ? j.name.trim() : DEFAULT_NAME;
    return { name, persona: typeof j.persona === 'string' ? j.persona : '' };
  }

  identity() {
    return { ...this.confirmed.identity };
  }

  // Changes to the files that did not come through the server.
  drift() {
    const disk = this._diskIdentity();
    return {
      memory: this._diskMemory() !== this.confirmed.memory,
      identity: disk.name !== this.confirmed.identity.name || disk.persona !== this.confirmed.identity.persona,
    };
  }

  // The operator takes the files as they are now…
  adopt() {
    const mem = this._diskMemory();
    if (mem.length > MEMORY_MAX) throw tooBig();
    this.confirmed = { memory: mem, identity: this._diskIdentity() };
    this._saveConfirmed();
    this.emit('change');
  }

  // …or puts the confirmed copy back.
  restore() {
    writeAtomic(this.memoryPath, this.confirmed.memory);
    writeAtomic(this.identityPath, JSON.stringify(this.confirmed.identity, null, 2) + '\n');
    this.emit('change');
  }

  // A short fingerprint of the confirmed memory, to refuse saving over a
  // newer version.
  version() {
    return crypto.createHash('sha1').update(this.confirmed.memory).digest('hex').slice(0, 12);
  }

  setIdentity({ name, persona }) {
    const n = String(name || '').trim() || DEFAULT_NAME;
    if (!validName(n)) throw Object.assign(new Error('a name is 1-40 characters, on one line, without [ ]'), { status: 400 });
    this._refuseOverDrift();
    const identity = { name: n, persona: String(persona || '') };
    writeAtomic(this.identityPath, JSON.stringify(identity, null, 2) + '\n');
    this.confirmed.identity = identity;
    this._saveConfirmed();
    this.emit('change');
    return this.identity();
  }

  // How replies are signed. Always contains "🤖 Ragent": the webhook's
  // self-reply filter matches on it.
  signature() {
    const { name } = this.identity();
    return name === DEFAULT_NAME ? 'Ragent' : `Ragent[${name}]`;
  }

  memory() {
    return this.confirmed.memory;
  }

  // `version`, when given, must match: the operator saves what they loaded,
  // not over something accepted meanwhile.
  setMemory(text, { version } = {}) {
    if (version !== undefined && version !== this.version()) {
      throw Object.assign(new Error('the memory changed since you loaded it: reload, then make your edit again'), { status: 409 });
    }
    this._refuseOverDrift();
    const t = String(text || '');
    if (t.length > MEMORY_MAX) throw tooBig();
    writeAtomic(this.memoryPath, t);
    this.confirmed.memory = t;
    this._saveConfirmed();
    this.emit('change');
  }

  proposals() {
    let list;
    try { list = JSON.parse(fs.readFileSync(this.proposalsPath, 'utf8')); } catch (_) { return []; }
    // Anyone with the OS user can write this file: take only well-formed entries.
    return Array.isArray(list)
      ? list.filter((p) => p && typeof p.id === 'string' && typeof p.text === 'string')
      : [];
  }

  _saveProposals(list) {
    writeAtomic(this.proposalsPath, JSON.stringify(list, null, 2) + '\n');
    this.emit('change');
  }

  // One fact per line; returns the ones newly added (not already remembered
  // or pending). The oldest pending ones give way past MAX_PENDING.
  propose(text, source = {}) {
    const known = new Set([
      ...this.memory().split('\n').map(norm).filter(Boolean).map((l) => l.toLowerCase()),
      ...this.proposals().map((p) => norm(p.text).toLowerCase()),
    ]);
    const added = [];
    for (const line of String(text || '').split('\n')) {
      const fact = norm(line).slice(0, MAX_FACT);
      if (!fact || known.has(fact.toLowerCase())) continue;
      known.add(fact.toLowerCase());
      added.push({ id: crypto.randomBytes(3).toString('hex'), text: fact, at: new Date().toISOString(), ...source });
    }
    if (added.length) this._saveProposals([...this.proposals(), ...added].slice(-MAX_PENDING));
    return added;
  }

  accept(id, editedText) {
    const list = this.proposals();
    const p = list.find((x) => x.id === id);
    if (!p) return null;
    const fact = norm(editedText !== undefined && editedText !== null && String(editedText).trim() ? editedText : p.text);
    const mem = this.memory().replace(/\s*$/, '');
    this.setMemory(`${mem ? `${mem}\n` : ''}- ${fact}\n`); // refuses (and keeps the proposal) when full
    this._saveProposals(list.filter((x) => x.id !== id));
    return { ...p, text: fact };
  }

  reject(id) {
    const list = this.proposals();
    if (!list.some((x) => x.id === id)) return false;
    this._saveProposals(list.filter((x) => x.id !== id));
    return true;
  }
}

function validName(n) {
  const s = String(n).trim();
  return s.length >= 1 && s.length <= 40 && !/[\n\r[\]]/.test(s);
}

module.exports = { Colleague, DEFAULT_NAME, MEMORY_MAX };
