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
// rejects, or edits memory.md directly. Emits 'change' on any of it.

const DEFAULT_NAME = 'Ragent';
const MAX_PENDING = 30;
const MAX_FACT = 300;
const MEMORY_MAX = 16 * 1024;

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
  }

  identity() {
    let j = {};
    try { j = JSON.parse(fs.readFileSync(this.identityPath, 'utf8')) || {}; } catch (_) {}
    const name = typeof j.name === 'string' && validName(j.name) ? j.name.trim() : DEFAULT_NAME;
    return { name, persona: typeof j.persona === 'string' ? j.persona : '' };
  }

  setIdentity({ name, persona }) {
    const n = String(name || '').trim() || DEFAULT_NAME;
    if (!validName(n)) throw Object.assign(new Error('a name is 1-40 characters, on one line, without [ ]'), { status: 400 });
    writeAtomic(this.identityPath, JSON.stringify({ name: n, persona: String(persona || '') }, null, 2) + '\n');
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
    try { return fs.readFileSync(this.memoryPath, 'utf8'); } catch (_) { return ''; }
  }

  setMemory(text) {
    writeAtomic(this.memoryPath, String(text || '').slice(0, MEMORY_MAX));
    this.emit('change');
  }

  proposals() {
    try { return JSON.parse(fs.readFileSync(this.proposalsPath, 'utf8')) || []; } catch (_) { return []; }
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
    this.setMemory(`${mem ? `${mem}\n` : ''}- ${fact}\n`);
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

module.exports = { Colleague, DEFAULT_NAME };
