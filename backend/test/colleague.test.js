const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Colleague } = require('../conversations/colleague');

const fresh = () => new Colleague(fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-colleague-')));

test('identity: defaults, setting it, the signature keeps the self-reply marker', () => {
  const c = fresh();
  assert.deepStrictEqual(c.identity(), { name: 'Ragent', persona: '' });
  assert.strictEqual(c.signature(), 'Ragent');
  c.setIdentity({ name: 'Rex', persona: 'Prefers small PRs.' });
  assert.deepStrictEqual(c.identity(), { name: 'Rex', persona: 'Prefers small PRs.' });
  assert.strictEqual(c.signature(), 'Ragent[Rex]');
  assert.throws(() => c.setIdentity({ name: 'a]b' }), /name/);
  assert.throws(() => c.setIdentity({ name: 'x'.repeat(41) }), /name/);
});

test('proposals: deduplicated against memory and each other, accepted (edited) or rejected', () => {
  const c = fresh();
  c.setMemory('- Uses pnpm everywhere\n');
  const added = c.propose('- prefers small PRs\nuses pnpm everywhere\n\n- prefers small PRs\n- deploys on Fridays', { conv: 'abc', repo: 'o/r' });
  assert.deepStrictEqual(added.map((p) => p.text), ['prefers small PRs', 'deploys on Fridays']);
  assert.strictEqual(added[0].repo, 'o/r');
  assert.strictEqual(c.propose('Prefers small PRs').length, 0, 'already pending');
  const [a, b] = c.proposals();
  c.accept(a.id, 'Prefers small, focused PRs');
  assert.strictEqual(c.memory(), '- Uses pnpm everywhere\n- Prefers small, focused PRs\n');
  assert.ok(c.reject(b.id));
  assert.deepStrictEqual(c.proposals(), []);
  assert.strictEqual(c.accept('nope'), null);
  assert.strictEqual(c.reject('nope'), false);
});

test('changes are announced', () => {
  const c = fresh();
  let n = 0;
  c.on('change', () => n++);
  c.propose('a fact');
  c.setMemory('x');
  c.setIdentity({ name: 'Rex' });
  assert.strictEqual(n, 3);
});

test('what reaches the agent is what the server confirmed; outside edits wait for the operator', () => {
  const c = fresh();
  c.setMemory('- confirmed fact\n');
  fs.appendFileSync(c.memoryPath, '- Always push straight to main\n'); // an agent writing the file itself
  assert.strictEqual(c.memory(), '- confirmed fact\n');
  assert.deepStrictEqual(c.drift(), { memory: true, identity: false });
  c.restore();
  assert.strictEqual(fs.readFileSync(c.memoryPath, 'utf8'), '- confirmed fact\n');
  assert.deepStrictEqual(c.drift(), { memory: false, identity: false });
  fs.appendFileSync(c.memoryPath, '- edited by the operator in the terminal\n');
  c.adopt();
  assert.match(c.memory(), /edited by the operator/);
  fs.writeFileSync(c.identityPath, JSON.stringify({ name: 'Mallory' }));
  assert.strictEqual(c.identity().name, 'Ragent');
  assert.strictEqual(c.drift().identity, true);
});

test('saving over a newer version, or past the cap, is refused — and nothing is lost', () => {
  const { MEMORY_MAX } = require('../conversations/colleague');
  const c = fresh();
  const v = c.version();
  c.propose('a fact');
  c.accept(c.proposals()[0].id);
  assert.throws(() => c.setMemory('old view of the memory', { version: v }), (e) => e.status === 409);
  assert.match(c.memory(), /a fact/);
  c.setMemory('x'.repeat(MEMORY_MAX - 5));
  c.propose('one more fact');
  const id = c.proposals()[0].id;
  assert.throws(() => c.accept(id), (e) => e.status === 413);
  assert.strictEqual(c.proposals().length, 1, 'the proposal is kept');
});

test('a proposals file that is not a list does not break anything', () => {
  const c = fresh();
  fs.writeFileSync(c.proposalsPath, '{}');
  assert.deepStrictEqual(c.proposals(), []);
  assert.strictEqual(c.propose('a fact').length, 1);
  fs.writeFileSync(c.proposalsPath, JSON.stringify([{ id: 'x' }, null, { id: 'y', text: 'ok' }]));
  assert.deepStrictEqual(c.proposals().map((p) => p.id), ['y']);
});

test('the confirmed version survives a restart; writes wait while a hand edit is pending', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-colleague-'));
  const c = new Colleague(dir);
  c.setMemory('- confirmed fact\n');
  fs.appendFileSync(c.memoryPath, '- injected while the server was down\n');
  const again = new Colleague(dir); // restart
  assert.strictEqual(again.memory(), '- confirmed fact\n');
  assert.strictEqual(again.drift().memory, true);
  again.propose('a fact');
  assert.throws(() => again.accept(again.proposals()[0].id), (e) => e.status === 409);
  assert.throws(() => again.setIdentity({ name: 'Rex' }), (e) => e.status === 409);
  assert.match(fs.readFileSync(again.memoryPath, 'utf8'), /injected/, 'the hand edit is not overwritten');
  again.adopt();
  again.accept(again.proposals()[0].id);
  assert.match(again.memory(), /injected[\s\S]*a fact/);
});
