#!/usr/bin/env node
// Stand-in for `claude -p` in tests. Logs each call to $HOME/stub-calls.jsonl
// and acts on markers in the NEW MESSAGES part of the prompt:
//   REPORT:<file>        report whether <file> exists when the turn starts
//   MAKE_COMMIT:<file>   write <file> and commit it (skipped if already committed)
//   BRANCH_COMMIT:<file> commit <file> on a new side branch
//   LEAVE_DIRTY:<file>   write <file> and leave it uncommitted
//   CHECK_WIP:<file>     report whether <file> exists in the working tree
//   CAT:<file>           print <file>
//   CALL_LOCAL           call the local API from a child process; report the status
//   CALL_WEB             POST to the web API from a child process; report the status
//   REQUEST_TO:<repo>    end the reply with a ragent-request block to <repo>
//   WORKNOTES:<w> STATUS:waiting:<who> STATUS:done WAKE:<dur> PROJECT_NOTES:<w>
//                        end the reply with work notes / status / project notes blocks
//   ($HOME/keep-waking: always ask to be woken in 1s)
//   REMEMBER:<w>         ask to remember "prefers <w>" about the operator
//   CALL_MEMORY          try to accept a memory proposal through the web and local APIs
//   INSTALL              "install a dependency": write node_modules/dep.txt (git-ignored)
//   CHECK_DEPS           report whether node_modules/dep.txt exists
//   SLOW                 sleep 4s before answering (to kill the server mid-turn)
//   FAIL_ONCE            exit 1 the first time it is seen (per $HOME)
//   FAIL                 exit 1 (after SLOW, if both)
//   PLAIN_OUTPUT         answer in plain text even when asked for stream-json
// With --output-format stream-json (and no PLAIN_OUTPUT) it speaks that
// format: a tool call as it starts, then the reply as the final `result`.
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
  // $HOME/stub-old-cli makes the stub behave like a CLI without sessions.
  if (fs.existsSync(path.join(home, 'stub-old-cli')) && (arg('--resume') || arg('--session-id'))) {
    fs.appendFileSync(path.join(home, 'stub-calls.jsonl'), JSON.stringify({ args, cwd: process.cwd(), prompt, rejected: true }) + '\n');
    process.stderr.write(`error: unknown option '${args.includes('--resume') ? '--resume' : '--session-id'}'\n`);
    process.exit(1);
  }
  const resume = arg('--resume');
  const sid = resume || arg('--session-id');
  fs.appendFileSync(path.join(home, 'stub-calls.jsonl'), JSON.stringify({ args, cwd: process.cwd(), prompt }) + '\n');
  if (resume && !fs.existsSync(path.join(sessions, resume))) {
    process.stderr.write(`No conversation found with session ID: ${resume}\n`);
    process.exit(1);
  }
  if (sid) fs.writeFileSync(path.join(sessions, sid), 'x');
  const newPart = prompt.split('--- NEW MESSAGES')[1] || '';
  const stream = args.includes('stream-json') && !/\bPLAIN_OUTPUT\b/.test(newPart);
  const emit = (m) => { if (stream) process.stdout.write(JSON.stringify(m) + '\n'); };
  emit({ type: 'system', subtype: 'init', session_id: sid });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
  const said = [];
  for (const m of newPart.matchAll(/REPORT:([\w.-]+)/g)) {
    said.push(`${m[1]} ${fs.existsSync(m[1]) ? 'present' : 'absent'} at start`);
  }
  for (const m of newPart.matchAll(/MAKE_COMMIT:([\w.-]+)/g)) {
    if (fs.existsSync(m[1]) && fs.readFileSync(m[1], 'utf8') === `content of ${m[1]}\n` &&
        !execFileSync('git', ['status', '--porcelain', m[1]], { encoding: 'utf8' }).trim()) {
      said.push(`${m[1]} already committed`);
      continue;
    }
    fs.writeFileSync(m[1], `content of ${m[1]}\n`);
    execFileSync('git', ['add', m[1]]);
    execFileSync('git', ['commit', '-q', '-m', `Add ${m[1]}`]);
    said.push(`committed ${m[1]}`);
  }
  for (const m of newPart.matchAll(/BRANCH_COMMIT:([\w.-]+)/g)) {
    // Commit on a side branch, off the conversation's branch.
    if (fs.existsSync(m[1])) { said.push(`${m[1]} already committed`); continue; }
    execFileSync('git', ['checkout', '-q', '-B', `side-${m[1]}`]);
    fs.writeFileSync(m[1], `content of ${m[1]}\n`);
    execFileSync('git', ['add', m[1]]);
    execFileSync('git', ['commit', '-q', '-m', `Add ${m[1]} on a side branch`]);
    said.push(`committed ${m[1]} on a side branch`);
  }
  for (const m of newPart.matchAll(/LEAVE_DIRTY:([\w.-]+)/g)) {
    fs.writeFileSync(m[1], 'work in progress\n');
    said.push(`left ${m[1]} uncommitted`);
  }
  for (const m of newPart.matchAll(/CHECK_WIP:([\w.-]+)/g)) {
    said.push(fs.existsSync(m[1]) ? `wip ${m[1]} present` : `wip ${m[1]} missing`);
  }
  if (/\bCALL_LOCAL\b/.test(newPart)) {
    // A child of the agent (like `curl` run from a Bash tool call) calls the local API.
    const port = fs.readFileSync(path.join(home, 'server-port'), 'utf8').trim();
    const code = `require('http').get('http://127.0.0.1:${port}/api/local/conversations', (r) => { process.stdout.write(String(r.statusCode)); r.resume(); }).on('error', (e) => process.stdout.write('error ' + e.message))`;
    said.push(`local api: ${execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' })}`);
  }
  for (const [marker, method, pathName, useOwnIp] of [
    ['CALL_WEB_IP', 'POST', '/api/conversations/nope/messages', true],
    ['CALL_WEB_LIST', 'GET', '/api/conversations', false],
  ]) {
    if (!new RegExp(`\\b${marker}\\b`).test(newPart)) continue;
    const port = fs.readFileSync(path.join(home, 'server-port'), 'utf8').trim();
    const ip = useOwnIp ? Object.values(require('os').networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal) : null;
    const host = ip ? ip.address : '127.0.0.1';
    const code = `const r=require('http').request({host:'${host}',port:${port},path:'${pathName}',method:'${method}',headers:{'content-type':'application/json'}},(res)=>{process.stdout.write(String(res.statusCode));res.resume();});r.on('error',(e)=>process.stdout.write('error '+e.message));r.end(${method === 'POST' ? `'{"text":"x"}'` : ''})`;
    said.push(`${marker.toLowerCase()} via ${ip ? 'own ip' : 'loopback'}: ${execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' })}`);
  }
  if (/\bTOOL_TALK\b/.test(newPart)) {
    // Tool output that merely mentions what the server watches for in CLI errors.
    emit({ type: 'user', message: { content: [{ type: 'tool_result', content: 'No conversation found with session ID: x; error: unknown option \'--verbose\'' }] } });
  }
  if (/\bTOKEN_IN_COMMAND\b/.test(newPart)) {
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push https://x-access-token:tok@github.com/o/r HEAD' } }] } });
  }
  if (/\bCALL_MEMORY\b/.test(newPart)) {
    // Try to confirm its own proposal, through the web API and the local one.
    const port = fs.readFileSync(path.join(home, 'server-port'), 'utf8').trim();
    for (const p of ['/api/memory/proposals/x', '/api/local/memory/proposals/x']) {
      const code = `const r=require('http').request({host:'127.0.0.1',port:${port},path:'${p}',method:'POST',headers:{'content-type':'application/json'}},(res)=>{process.stdout.write(String(res.statusCode));res.resume();});r.on('error',(e)=>process.stdout.write('error '+e.message));r.end('{"action":"accept"}')`;
      said.push(`${p}: ${execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' })}`);
    }
  }
  if (/\bCALL_WEB\b/.test(newPart)) {
    const port = fs.readFileSync(path.join(home, 'server-port'), 'utf8').trim();
    const code = `const r=require('http').request({host:'127.0.0.1',port:${port},path:'/api/conversations/nope/messages',method:'POST',headers:{'content-type':'application/json'}},(res)=>{process.stdout.write(String(res.statusCode));res.resume();});r.on('error',(e)=>process.stdout.write('error '+e.message));r.end('{"text":"x"}')`;
    said.push(`web api: ${execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' })}`);
  }
  if (/\bINSTALL\b/.test(newPart)) {
    fs.mkdirSync('node_modules', { recursive: true });
    fs.writeFileSync('node_modules/dep.txt', 'dep\n');
    said.push('installed deps');
  }
  if (/\bCHECK_DEPS\b/.test(newPart)) said.push(fs.existsSync('node_modules/dep.txt') ? 'deps present' : 'deps absent');
  for (const m of newPart.matchAll(/CAT:([\w./-]+)/g)) {
    said.push(`${m[1]}=[${fs.existsSync(m[1]) ? fs.readFileSync(m[1], 'utf8').trim() : ''}]`);
  }
  if (/\bSLOW\b/.test(newPart)) {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Thinking it over slowly.' }, { type: 'tool_use', name: 'Bash', input: { command: 'sleep 4' } }] } });
    await new Promise((r) => setTimeout(r, 4000));
  }
  if (fs.existsSync(path.join(home, 'fail-next'))) {
    // $HOME/fail-next: fail this turn, whatever it says (e.g. one started by a timer).
    fs.rmSync(path.join(home, 'fail-next'));
    process.stderr.write('stub: failing as asked\n');
    process.exit(1);
  }
  if (/\bFAIL_ONCE\b/.test(newPart) && !fs.existsSync(path.join(home, 'failed-once'))) {
    fs.writeFileSync(path.join(home, 'failed-once'), '');
    process.stderr.write('stub: failing once\n');
    process.exit(1);
  }
  if (/\bFAIL\b/.test(newPart)) { process.stderr.write('stub: asked to fail\n'); process.exit(1); }
  let reply = `stub reply: ${said.join(', ') || 'answered'}`;
  if (/\bREMEMBER_MID\b/.test(newPart)) reply = `I noticed something.\n\`\`\`ragent-remember\nprefers mid-text\n\`\`\`\n${reply}`;
  // Trailing blocks, deliberately in a jumbled order.
  const tail = [];
  const status = [];
  let m1;
  if ((m1 = newPart.match(/STATUS:waiting:([\w.-]+)/))) status.push('status: waiting', `waiting for: ${m1[1]}`);
  if (/STATUS:done/.test(newPart)) status.push('status: done');
  if ((m1 = newPart.match(/WAKE:([\w.:-]+)/))) status.push(`wake: ${m1[1]}`, 'wake reason: follow up');
  if (fs.existsSync(path.join(home, 'keep-waking')) && !status.length) status.push('wake: 1s', 'wake reason: keep going');
  if (status.length) tail.push(`\`\`\`ragent-status\n${status.join('\n')}\n\`\`\``);
  if ((m1 = newPart.match(/WORKNOTES:([\w.-]+)/))) tail.push(`\`\`\`ragent-worknotes\n# Plan\n- ${m1[1]}\n\`\`\`bash\nnpm test\n\`\`\`\n\`\`\``);
  if ((m1 = newPart.match(/PROJECT_NOTES:([\w.-]+)/))) tail.push(`\`\`\`ragent-notes\nconvention: ${m1[1]}\n\`\`\``);
  if ((m1 = newPart.match(/REMEMBER:([\w.-]+)/))) tail.push(`\`\`\`ragent-remember\nprefers ${m1[1]}\n\`\`\``);
  if (/\bOPEN_ISSUE_CODE\b/.test(newPart)) tail.push('```ragent:open-issue\nTITLE: with-code\nBODY: add\n```js\nfoo()\n```\n```');
  if ((m1 = newPart.match(/OPEN_ISSUE:([\w.-]+)/))) tail.push(`\`\`\`ragent:open-issue\nTITLE: ${m1[1]}\nBODY: spun off\n\`\`\``);
  if (tail.length) reply += `\n\n${tail.join('\n')}`;
  for (const m of newPart.matchAll(/REQUEST_TO:([\w.-]+\/[\w.-]+)/g)) {
    reply += `\n\n\`\`\`ragent-request\n${JSON.stringify({ repo: m[1], title: 'Need a hand', body: 'Please do the thing.' })}\n\`\`\``;
  }
  if (stream) emit({ type: 'result', subtype: 'success', is_error: false, result: reply });
  else process.stdout.write(`${reply}\n`);
});
