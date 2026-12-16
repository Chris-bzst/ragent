#!/usr/bin/env node
// Stand-in for `claude -p` in tests. Logs each call to $HOME/stub-calls.jsonl
// and acts on markers in the NEW MESSAGES part of the prompt:
//   MAKE_COMMIT:<file>   write <file> and commit it
//   LEAVE_DIRTY:<file>   write <file> and leave it uncommitted
//   CHECK_WIP:<file>     report whether <file> exists in the working tree
//   SLOW                 sleep 4s before answering (to kill the server mid-turn)
// Sessions: --session-id creates $HOME/stub-sessions/<id>; --resume fails
// like the real CLI when that file is missing.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
const home = process.env.HOME;
const sessions = path.join(home, 'stub-sessions');
fs.mkdirSync(sessions, { recursive: true });
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', async () => {
  const resume = arg('--resume');
  const sid = resume || arg('--session-id');
  fs.appendFileSync(path.join(home, 'stub-calls.jsonl'), JSON.stringify({ args, cwd: process.cwd(), prompt }) + '\n');
  if (resume && !fs.existsSync(path.join(sessions, resume))) {
    process.stderr.write(`No conversation found with session ID: ${resume}\n`);
    process.exit(1);
  }
  fs.writeFileSync(path.join(sessions, sid), 'x');
  const newPart = prompt.split('--- NEW MESSAGES')[1] || '';
  const said = [];
  if (/\bSLOW\b/.test(newPart)) await new Promise((r) => setTimeout(r, 4000));
  for (const m of newPart.matchAll(/MAKE_COMMIT:([\w.-]+)/g)) {
    fs.writeFileSync(m[1], `content of ${m[1]}\n`);
    execFileSync('git', ['add', m[1]]);
    execFileSync('git', ['commit', '-q', '-m', `Add ${m[1]}`]);
    said.push(`committed ${m[1]}`);
  }
  for (const m of newPart.matchAll(/LEAVE_DIRTY:([\w.-]+)/g)) {
    fs.writeFileSync(m[1], 'work in progress\n');
    said.push(`left ${m[1]} uncommitted`);
  }
  for (const m of newPart.matchAll(/CHECK_WIP:([\w.-]+)/g)) {
    said.push(fs.existsSync(m[1]) ? `wip ${m[1]} present` : `wip ${m[1]} missing`);
  }
  process.stdout.write(`stub reply: ${said.join(', ') || 'answered'}\n`);
});
