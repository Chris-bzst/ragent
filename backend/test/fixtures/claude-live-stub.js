#!/usr/bin/env node
// Stands in for a Claude Code that stays up (-p --input-format stream-json).
// What it does is written in the message. Calls are noted in $HOME/live-calls.jsonl.
//   SLEEP:<ms>   work that long          SAY:<text>  end with this text (~ is a space)
//   DIE          crash at once           LOGIN       answer as a CLI that is not logged in
//   COST:<usd>   this turn costs that    TASK        leave a background task running
//   PEER:<id>:<w>  SendMessage           ENV:<name>  say an environment variable
// $HOME/live-die: crash at start with this file's text on stderr.
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const home = process.env.HOME;
const arg = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const note = (o) => fs.appendFileSync(path.join(home, 'live-calls.jsonl'), JSON.stringify({ name: arg('--name'), pid: process.pid, cwd: process.cwd(), ...o }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
note({ start: args });
const dieFile = path.join(home, 'live-die');
if (fs.existsSync(dieFile)) { process.stderr.write(fs.readFileSync(dieFile, 'utf8')); process.exit(1); }
const sessions = path.join(home, 'live-sessions');
fs.mkdirSync(sessions, { recursive: true });
const sid = arg('--resume') || arg('--session-id');
const has = fs.existsSync(path.join(sessions, sid));
if (arg('--resume') && !has) { process.stderr.write(`No conversation found with session ID: ${sid}\n`); process.exit(1); }
if (arg('--session-id') && has) { process.stderr.write(`Error: Session ID ${sid} is already in use.\n`); process.exit(1); }
let total = 0;
const queue = [];
let current = null;
async function pump() {
  if (current || !queue.length) return;
  const text = queue.shift();
  current = { text, stop: false };
  fs.writeFileSync(path.join(sessions, sid), '');
  out({ type: 'system', subtype: 'init', session_id: sid });
  out({ type: 'user', isReplay: true, message: { role: 'user', content: text } });
  note({ got: text });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'look around' } }] } });
  if (/\bDIE\b/.test(text)) process.exit(1);
  let m;
  if ((m = text.match(/PEER:(\S+?):(\S+)/))) out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SendMessage', input: { to: m[1], message: m[2] } }] } });
  if (/\bTASK\b/.test(text)) out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', description: 'a long build' }] });
  const until = Date.now() + Number((text.match(/SLEEP:(\d+)/) || [0, 5])[1]);
  while (Date.now() < until && !current.stop) await new Promise((r) => setTimeout(r, 20));
  total += Number((text.match(/COST:([\d.]+)/) || [0, 0.01])[1]);
  let result = 'ok';
  if ((m = text.match(/SAY:(\S+)/))) result = m[1].replace(/~/g, ' ');
  if ((m = text.match(/ENV:(\w+)/))) result = `${m[1]}=${process.env[m[1]] || ''}`;
  if (/\bLOGIN\b/.test(text)) result = 'Not logged in · Please run /login';
  if (current.stop) out({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: total });
  else {
    const line = Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', is_error: /\bLOGIN\b/.test(text), result, total_cost_usd: total }) + '\n');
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
