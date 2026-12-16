const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ConversationStore } = require('../conversations/store');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ragent-store-'));
  return { store: new ConversationStore(dir), dir };
}

test('create, find by key, add a second key', () => {
  const { store } = tmpStore();
  const c = store.create({ repo: 'o/r', title: 't', keys: ['issue:o/r#1'], branch: 'b' });
  assert.match(c.id, /^[0-9a-f-]{36}$/);
  assert.strictEqual(c.sessionId, c.id);
  assert.deepStrictEqual(c.keys, ['issue:o/r#1']);
  assert.strictEqual(store.findByKey('issue:o/r#1').id, c.id);
  store.addKey(c.id, 'pr:o/r#7');
  assert.strictEqual(store.findByKey('pr:o/r#7').id, c.id);
  assert.deepStrictEqual(store.get(c.id).keys, ['issue:o/r#1', 'pr:o/r#7']);
  assert.strictEqual(store.findByKey('issue:o/r#2'), null);
});

test('inbound messages make a conversation pending; colleague replies do not', () => {
  const { store } = tmpStore();
  const c = store.create({ repo: 'o/r' });
  assert.strictEqual(store.pending().length, 0);
  store.appendMessage(c.id, { from: { type: 'human', login: 'u' }, text: 'hi' });
  assert.deepStrictEqual(store.pending().map((x) => x.id), [c.id]);
  store.update(c.id, { processedSeq: 1 });
  store.appendMessage(c.id, { from: { type: 'colleague' }, text: 'hello' });
  assert.strictEqual(store.pending().length, 0, 'own reply must not create work');
  const meta = store.get(c.id);
  assert.strictEqual(meta.lastSeq, 2);
  assert.strictEqual(meta.lastInboundSeq, 1);
  assert.deepStrictEqual(store.messages(c.id, { afterSeq: 1 }).map((m) => m.text), ['hello']);
});

test('a turn cut off mid-run is pending; closed and repeatedly failing ones are not', () => {
  const { store } = tmpStore();
  const running = store.create({ repo: 'o/r', status: 'running' });
  const closed = store.create({ repo: 'o/r' });
  store.appendMessage(closed.id, { from: { type: 'human' }, text: 'x' });
  store.update(closed.id, { status: 'closed' });
  const failing = store.create({ repo: 'o/r' });
  store.appendMessage(failing.id, { from: { type: 'human' }, text: 'x' });
  store.update(failing.id, { status: 'failed', failures: 3 });
  assert.deepStrictEqual(store.pending().map((x) => x.id), [running.id]);
  // A new message gives a failing conversation fresh retries.
  store.appendMessage(failing.id, { from: { type: 'human' }, text: 'again' });
  assert.ok(store.pending().some((x) => x.id === failing.id));
});

test('state survives a new store instance (restart)', () => {
  const { store, dir } = tmpStore();
  const c = store.create({ repo: 'o/r', keys: ['issue:o/r#9'] });
  store.appendMessage(c.id, { from: { type: 'human' }, text: 'persist me' });
  const again = new ConversationStore(dir);
  assert.strictEqual(again.findByKey('issue:o/r#9').id, c.id);
  assert.strictEqual(again.messages(c.id)[0].text, 'persist me');
  assert.strictEqual(again.pending().length, 1);
});

test('rejects ids that could escape the store directory', () => {
  const { store } = tmpStore();
  assert.strictEqual(store.get('../../etc'), null);
});
