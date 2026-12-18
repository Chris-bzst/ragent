const test = require('node:test');
const assert = require('node:assert');
const { peelTrailingBlocks, parseStatus, parseWake } = require('../conversations/blocks');

const fence = '```';

test('peels trailing blocks in any order, notes with inner fences intact', () => {
  const msg = [
    'Here is what I did.',
    '',
    `${fence}ragent-status`, 'status: waiting', 'waiting for: chris to pick A or B', fence,
    `${fence}ragent-worknotes`, '# Plan', '1. migrate', `${fence}js`, 'const x = 1;', fence, '2. test', fence,
    `${fence}ragent-notes`, 'Build: npm ci', fence,
  ].join('\n');
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, 'Here is what I did.');
  assert.deepStrictEqual(r.blocks.map((b) => b.kind), ['status', 'worknotes', 'notes']);
  assert.strictEqual(r.blocks[1].body, `# Plan\n1. migrate\n${fence}js\nconst x = 1;\n${fence}\n2. test`);
  assert.strictEqual(r.blocks[2].body, 'Build: npm ci');
});

test('a reply that ends with an ordinary code sample keeps it', () => {
  const msg = `Run this:\n\n${fence}bash\nnpm test\n${fence}`;
  assert.deepStrictEqual(peelTrailingBlocks(msg), { text: msg, blocks: [] });
});

test('a mid-text request followed by a code sample is not swallowed', () => {
  const msg = `${fence}ragent-request\n{"repo":"o/b"}\n${fence}\n\nThen:\n${fence}bash\nls\n${fence}`;
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, msg);
  assert.strictEqual(r.blocks.length, 0);
});

test('status lines', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  assert.deepStrictEqual(parseStatus('status: waiting\nwaiting for: chris\nwake: 2h\nwake reason: ask again', now),
    { stage: 'waiting', waitingFor: 'chris', wakeAt: now + 7200000, wakeReason: 'ask again', wakeUnreadable: null });
  assert.strictEqual(parseStatus('Status: Done').stage, 'done');
  assert.strictEqual(parseStatus('status: abandoned').stage, 'abandoned');
  assert.strictEqual(parseStatus('status: working').stage, 'active');
  assert.strictEqual(parseStatus('wake: someday').wakeUnreadable, 'someday');
});

test('wake times', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  assert.strictEqual(parseWake('30m', now), now + 1800000);
  assert.strictEqual(parseWake('in 1 day', now), now + 86400000);
  assert.strictEqual(parseWake('90s', now), now + 90000);
  assert.strictEqual(parseWake('2026-12-18T09:00:00Z', now), Date.parse('2026-12-18T09:00:00Z'));
  assert.strictEqual(parseWake('soon', now), null);
});

test('a spin-off issue block peels with the others, in any order', () => {
  const msg = ['Done.', `${fence}ragent-worknotes`, 'plan', fence, `${fence}ragent-status`, 'status: done', fence,
    `${fence}ragent:open-issue`, 'TITLE: next', 'BODY: do it', fence].join('\n');
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, 'Done.');
  assert.deepStrictEqual(r.blocks.map((b) => b.kind), ['worknotes', 'status', 'open-issue']);
  assert.strictEqual(r.blocks[2].body, 'TITLE: next\nBODY: do it');
});

test('a bare number is not a wake time', () => {
  assert.strictEqual(parseWake('3'), null);
  assert.strictEqual(parseWake('0'), null);
  assert.strictEqual(parseStatus('wake: 3').wakeUnreadable, '3');
});

test('work notes followed by prose and code are left alone, the prose kept', () => {
  const msg = `${fence}ragent-worknotes\nplan\n${fence}\n\nHere is the patch:\n${fence}diff\n+x\n${fence}`;
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, msg, 'nothing swallowed');
  assert.strictEqual(r.blocks.length, 0);
});

test('a spin-off body with a code sample peels, and the blocks before it too', () => {
  const msg = [`ok`, `${fence}ragent-status`, 'status: done', fence,
    `${fence}ragent:open-issue`, 'TITLE: x', 'BODY: add', `${fence}js`, 'foo()', fence, fence].join('\n');
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, 'ok');
  assert.deepStrictEqual(r.blocks.map((b) => b.kind), ['status', 'open-issue']);
  assert.strictEqual(r.blocks[1].body, `TITLE: x\nBODY: add\n${fence}js\nfoo()\n${fence}`);
});

test('remember and status blocks mid-text are taken out too', () => {
  const msg = `I noticed you use pnpm.\n${fence}ragent-remember\nUses pnpm\n${fence}\nHere is the fix: done.`;
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, 'I noticed you use pnpm.\n\nHere is the fix: done.');
  assert.deepStrictEqual(r.blocks, [{ kind: 'remember', body: 'Uses pnpm' }]);
});

test('notes holding a bare-fenced code block peel (the way Markdown pairs fences)', () => {
  const msg = ['Done.', `${fence}ragent-notes`, '# Build', 'Run:', fence, 'npm ci', fence, fence,
    `${fence}ragent-status`, 'status: done', fence].join('\n');
  const r = peelTrailingBlocks(msg);
  assert.strictEqual(r.text, 'Done.');
  assert.deepStrictEqual(r.blocks.map((b) => b.kind), ['notes', 'status']);
  assert.strictEqual(r.blocks[0].body, `# Build\nRun:\n${fence}\nnpm ci\n${fence}`);
});

test('mid-text blocks may hold inline code', () => {
  const r = peelTrailingBlocks(`Done.\n${fence}ragent-remember\nprefers \`pnpm\` over npm\n${fence}\nMore prose.`);
  assert.deepStrictEqual(r.blocks, [{ kind: 'remember', body: 'prefers `pnpm` over npm' }]);
  assert.doesNotMatch(r.text, /ragent-remember|pnpm/);
});
