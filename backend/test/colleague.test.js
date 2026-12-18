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
