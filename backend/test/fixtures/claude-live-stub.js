#!/usr/bin/env node
// Stands in for a Claude Code that stays up (-p --input-format stream-json).
// What it does is written in the message. Calls are noted in $HOME/live-calls.jsonl.
//   SLEEP:<ms>   work that long          SAY:<text>  end with this text (~ is a space)
//   DIE          crash at once
//   COST:<usd>   this turn costs that    TASK        leave a background task running
//   PEER:<id>:<w>  SendMessage           ENV:<name>  say an environment variable
//   SELF         soon after, a turn nobody asked for fails
//   CHILD        leave a process running in a group of its own, noted as { child: pid }
//   FAIL:<n>     an API error that passes, the first n times it is seen; BAD: one that does not
//   /clear       (alone) goes on in a new session, and is not handed back
// Like the real one: messages that were waiting come as one, joined by newlines; a
// session's cost goes on after a resume (not after a hard kill); on SIGTERM it ends its tasks first.
// $HOME/live-revoked: the same, but `auth status` still says logged in (a login that was revoked).
// $HOME/live-slow-status: `auth status` takes that many ms. A CLAUDE_CODE_OAUTH_TOKEN of dead… is refused.
// $HOME/live-logged-out: answer as a CLI that is not logged in; `auth login` with the code good#code removes it.
// $HOME/live-die: crash at start with this file's text on stderr.
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const home = process.env.HOME;
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const note = (o) => fs.appendFileSync(path.join(home, 'live-calls.jsonl'), JSON.stringify({ name: arg('--name'), pid: process.pid, cwd: process.cwd(), ...o }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (args[0] === 'auth') {
  const outFile = path.join(home, 'live-logged-out');
  if (args[1] === 'status') {
    const slow = path.join(home, 'live-slow-status');
    if (fs.existsSync(slow)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(fs.readFileSync(slow, 'utf8')));
    const l = !fs.existsSync(outFile) || !!process.env.ANTHROPIC_API_KEY || !!process.env.CLAUDE_CODE_OAUTH_TOKEN; out({ loggedIn: l }); process.exit(l ? 0 : 1); }
  process.stdout.write('Opening browser to sign in…\n');
  process.stdout.write("If the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?x=1&state=2\nPaste code here if prompted > ");
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    const c = d.trim();
    if (!c.includes('#')) { process.stderr.write("That doesn't look like the full code.\n"); return; }
    if (c !== 'good#code') { process.stderr.write("Couldn't log in: That code wasn't accepted.\n"); process.exit(1); }
    fs.rmSync(outFile, { force: true });
    fs.rmSync(path.join(home, 'live-revoked'), { force: true });
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), `new ${Date.now()}`);
    process.stdout.write('Login successful.\n'); process.exit(0);
  });
  return;
}
note({ start: args, key: process.env.ANTHROPIC_API_KEY || null });
const dieFile = path.join(home, 'live-die');
if (fs.existsSync(dieFile)) { process.stderr.write(fs.readFileSync(dieFile, 'utf8')); process.exit(1); }
const sessions = path.join(home, 'live-sessions');
fs.mkdirSync(sessions, { recursive: true });
let sid = arg('--resume') || arg('--session-id');
const has = fs.existsSync(path.join(sessions, sid));
if (arg('--resume') && !has) { process.stderr.write(`No conversation found with session ID: ${sid}\n`); process.exit(1); }
if (arg('--session-id') && has) { process.stderr.write(`Error: Session ID ${sid} is already in use.\n`); process.exit(1); }
let total = 0;
if (has) total = Number(fs.readFileSync(path.join(sessions, sid), 'utf8')) || 0;
process.on('SIGTERM', () => {
  out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  if (current) { total += 1; out({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: total }); }
  if (current || total) fs.writeFileSync(path.join(sessions, sid), String(total));
  setTimeout(() => process.exit(143), 30);
});
const queue = [];
let current = null;
async function pump() {
  if (current || !queue.length) return;
  if (queue[0] === '/clear') {
    queue.shift(); note({ got: '/clear' });
    sid = require('crypto').randomUUID(); total = 0;
    out({ type: 'system', subtype: 'init', session_id: sid });
    out({ type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0 });
    pump(); return;
  }
  const text = queue.splice(0).join('\n');
  current = { text, stop: false };
  if (!fs.existsSync(path.join(sessions, sid))) fs.writeFileSync(path.join(sessions, sid), '');
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
  note({ got: text });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'look around' } }] } });
  if (/\bDIE\b/.test(text)) process.exit(1);
  let m;
  if ((m = text.match(/PEER:(\S+):(\S+)/))) out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { to: m[1], message: m[2] } }] } });
  if (/\bCHILD\b/.test(text)) note({ child: require('child_process').spawn('sleep', ['300'], { stdio: 'ignore', detached: true }).pid });
  let failing = false;
  if ((m = text.match(/FAIL:(\d+)/))) failing = Number(m[1]) >= fs.readFileSync(path.join(home, 'live-calls.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"got":') && new RegExp(`${m[0]}\\b`).test(l)).length;
  if (/\bBAD\b/.test(text)) failing = true;
  if (/\bSELF\b/.test(text)) setTimeout(() => { // a turn of its own, that fails
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'a reminder' }] } });
    out({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', total_cost_usd: total });
  }, 200);
  if (/\bTASK\b/.test(text)) out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', description: 'a long build' }] });
  const until = Date.now() + Number((text.match(/SLEEP:(\d+)/) || [0, 5])[1]);
  while (Date.now() < until && !current.stop) await new Promise((r) => setTimeout(r, 20));
  total += Number((text.match(/COST:([\d.]+)/) || [0, 0.01])[1]);
  let result = 'ok';
  if ((m = text.match(/SAY:(\S+)/))) result = m[1].replace(/~/g, ' ').replace(/\\n/g, '\n');
  if ((m = text.match(/ENV:(\w+)/))) result = `${m[1]}=${process.env[m[1]] || ''}`;
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const badKey = process.env.ANTHROPIC_API_KEY === 'sk-bad';
  const loggedOut = badKey || (!process.env.ANTHROPIC_API_KEY && (token ? token.startsWith('dead') || fs.existsSync(path.join(home, 'live-token-401')) : fs.existsSync(path.join(home, 'live-logged-out')) || fs.existsSync(path.join(home, 'live-revoked'))));
  if (loggedOut) result = 'Not logged in · Please run /login';
  if (/\bBROKE\b/.test(text) && process.env.ANTHROPIC_API_KEY) out({ type: 'result', subtype: 'success', is_error: true, result: 'Credit balance is too low', total_cost_usd: total });
  else if (failing) out({ type: 'result', subtype: 'success', is_error: true, result: /\bBAD\b/.test(text) ? 'API Error: 400 invalid request' : 'API Error: 529 overloaded', total_cost_usd: total });
  else if (current.stop) out({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: total });
  else {
    const line = Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', is_error: loggedOut, result, total_cost_usd: total }) + '\n');
    const cut = line.findIndex((b) => b >= 0x80) + 1; // split a multi-byte character across two writes
    process.stdout.write(line.subarray(0, cut)); await new Promise((r) => setTimeout(r, 15)); process.stdout.write(line.subarray(cut));
  }
  current = null;
  pump();
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.type === 'control_request') { if (current) current.stop = true; } else { queue.push(m.message.content); pump(); }
  }
});
process.stdin.on('end', () => process.exit(0));
