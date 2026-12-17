const test = require('node:test');
const assert = require('node:assert');
const { StreamParser, summarizeTool } = require('../conversations/stream');

test('stream-json: tool calls and text become events; the result is the reply', () => {
  const events = [];
  const p = new StreamParser((e) => events.push(e));
  const lines = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.js', old_string: 'x' } }] } },
    { type: 'result', subtype: 'success', result: 'Done: fixed it.' },
  ].map((l) => JSON.stringify(l) + '\n').join('');
  // Arrives in arbitrary chunks, split mid-line.
  for (let i = 0; i < lines.length; i += 7) p.push(lines.slice(i, i + 7));
  p.end();
  assert.deepStrictEqual(events, [
    { kind: 'say', text: 'Let me look.' },
    { kind: 'tool', tool: 'Bash', detail: 'npm test' },
    { kind: 'tool', tool: 'Edit', detail: 'src/a.js' },
  ]);
  assert.strictEqual(p.output(), 'Done: fixed it.');
});

test('plain output (older CLI) is the reply as is', () => {
  const p = new StreamParser();
  p.push('Here is my answer.\n{not json\n');
  p.end();
  assert.strictEqual(p.output(), 'Here is my answer.\n{not json\n');
});

test('stream-json without a result yields an empty reply, not raw JSON', () => {
  const p = new StreamParser();
  p.push(JSON.stringify({ type: 'system', subtype: 'init' }) + '\n');
  p.end();
  assert.strictEqual(p.output(), '');
});

test('tool summaries are short and single-line', () => {
  assert.strictEqual(summarizeTool('Read', { file_path: 'a/b.js' }), 'a/b.js');
  assert.strictEqual(summarizeTool('Grep', { pattern: 'foo\nbar' }), 'foo bar');
  assert.ok(summarizeTool('X', { blob: 'y'.repeat(500) }).length <= 160);
});

test('not asked for stream-json: JSON-looking lines are just text', () => {
  const p = new StreamParser(null, { streaming: false });
  p.push('Set this in package.json:\n{"type": "module"}\n');
  p.end();
  assert.strictEqual(p.output(), 'Set this in package.json:\n{"type": "module"}\n');
});
