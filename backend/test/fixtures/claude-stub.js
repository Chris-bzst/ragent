#!/usr/bin/env node
// Stand-in for `claude -p` in tests. Logs each call to $HOME/stub-calls.jsonl
// and acts on markers in the NEW MESSAGES part of the prompt:
//   REPORT:<file>        report whether <file> exists when the turn starts
//   MAKE_COMMIT:<file>   write <file> and commit it (skipped if already committed)
//   BRANCH_COMMIT:<file> commit <file> on a new side branch
//   LEAVE_DIRTY:<file>   write <file> and leave it uncommitted
//   CHECK_WIP:<file>     report whether <file> exists in the working tree
//   CAT:<file>           print <file>
//   SAY:<text>           say <text> ("~" becomes ":", so it can carry a marker unseen by whoever passes the task on)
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
//   SPLIT_UTF8           end with Chinese text, written in two chunks that split a character
// As the orchestrator (RAGENT_ORCHESTRATOR_TOKEN is set), through the real
// `ragent` on its PATH; <worker> is the newest one:
//   ORCH_START:<repo|->|<task to end of line>   ragent worker start
//   ORCH_START_T:<repo|->|<title>|<task>        the same, with --title
//   ORCH_SEND_T:<title>|<message>               ragent worker send, to the worker with that title
//   ORCH_MERGE_T:<title>                        ragent worker merge, the worker with that title
//   ORCH_MERGE:<ref>                            ragent worker merge <ref> (e.g. owner/repo#N)
//   ORCH_SEND:<message to end of line>          ragent worker send <worker>
//   ORCH_LS  ORCH_LOG  ORCH_STOP                ragent worker ls | log | stop <worker>
//   ORCH_SILENT          reply with [silent]
//   a "[worker …]" result is relayed ("relay: …"), unless $HOME/orch-quiet exists
//   ($HOME/logged-out: fail like a CLI that is not logged in; $HOME/orch-fail-once: fail once)
//   CALL_ORCH            (any agent) GET /api/orch/workers with its own token; report the status
// With --output-format stream-json (and no PLAIN_OUTPUT) it speaks that
// format: a tool call as it starts, then the reply as the final `result`.
// Sessions: --session-id creates $HOME/stub-sessions/<id>; --resume fails
// like the real CLI when that file is missing (or, with $HOME/too-long, as
// a session past the context limit).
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
  if (resume && fs.existsSync(path.join(home, 'too-long'))) {
    // $HOME/too-long: every resumed session has outgrown the context.
    // Like the real CLI: the reason is only in the result message.
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long' }) + '\n');
    process.exit(1);
  }
  if (sid) fs.writeFileSync(path.join(sessions, sid), 'x');
  const orchPart = prompt.split('--- NEW MESSAGES')[1] || '';
  // The orchestrator does not act on the markers in tasks it passes on.
  const newPart = process.env.RAGENT_ORCHESTRATOR_TOKEN ? orchPart.replace(/ORCH_(START|START_T|SEND|SEND_T|MERGE|MERGE_T):.*$/gm, '').replace(/^\[worker .*$/gm, '') : orchPart;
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
  const orch = !!process.env.RAGENT_ORCHESTRATOR_TOKEN;
  if (orch && fs.existsSync(path.join(home, 'orch-fail-once'))) {
    fs.rmSync(path.join(home, 'orch-fail-once'));
    process.stderr.write('stub: overloaded, try again\n');
    process.exit(1);
  }
  if (orch && fs.existsSync(path.join(home, 'logged-out'))) {
    // Like the real CLI without credentials.
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }) + '\n');
    process.exit(1);
  }
  const ragent = (...a) => {
    try { return execFileSync('ragent', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
    catch (e) { return `ERR ${String(e.stderr || e.message).trim()}`; }
  };
  const newest = () => ((ragent('worker', 'ls').split('\n')[0] || '').split(/\s+/)[0]);
  if (orch) {
    for (const line of orchPart.split('\n')) {
      let m;
      if ((m = line.match(/ORCH_START:(\S+)\|(.+)$/))) said.push(ragent('worker', 'start', ...(m[1] === '-' ? [] : [m[1]]), m[2].trim()));
      if ((m = line.match(/ORCH_START_T:(\S+)\|([^|]+)\|(.+)$/))) said.push(ragent('worker', 'start', ...(m[1] === '-' ? [] : [m[1]]), '--title', m[2].trim(), m[3].trim()));
      if ((m = line.match(/ORCH_SEND:(.+)$/))) said.push(ragent('worker', 'send', newest(), m[1].trim()));
      if ((m = line.match(/ORCH_MERGE:(\S+)/))) said.push(ragent('worker', 'merge', m[1]));
      if ((m = line.match(/ORCH_MERGE_T:(.+)$/))) {
        const row = ragent('worker', 'ls', '--all').split('\n').find((l) => l.endsWith(` ${m[1].trim()}`));
        said.push(ragent('worker', 'merge', (row || '').split(/\s+/)[0]));
      }
      if ((m = line.match(/ORCH_SEND_T:([^|]+)\|(.+)$/))) {
        const row = ragent('worker', 'ls', '--all').split('\n').find((l) => l.endsWith(` ${m[1].trim()}`));
        said.push(ragent('worker', 'send', (row || '').split(/\s+/)[0], m[2].trim()));
      }
    }
    if (/\bORCH_LS\b/.test(newPart)) said.push(`ls=[${ragent('worker', 'ls')}]`);
    if (/\bORCH_LOG\b/.test(newPart)) said.push(`log=[${ragent('worker', 'log', newest())}]`);
    if (/\bORCH_STOP\b/.test(newPart)) said.push(ragent('worker', 'stop', newest()));
  }
  if (/\bCALL_ORCH\b/.test(newPart)) {
    const port = fs.readFileSync(path.join(home, 'server-port'), 'utf8').trim();
    const code = `require('http').get({host:'127.0.0.1',port:${port},path:'/api/orch/workers',headers:{'x-ragent-token':process.env.RAGENT_ORCHESTRATOR_TOKEN||''}}, (r) => { process.stdout.write(String(r.statusCode)); r.resume(); }).on('error', (e) => process.stdout.write('error ' + e.message))`;
    said.push(`orch api: ${execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' })}`);
    try {
      execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'bin', 'ragent.js'), 'worker', 'ls'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      said.push('ragent worker: ok');
    } catch (e) { said.push(`ragent worker: refused (${String(e.stderr).trim()})`); }
  }
  if (/\bINSTALL\b/.test(newPart)) {
    fs.mkdirSync('node_modules', { recursive: true });
    fs.writeFileSync('node_modules/dep.txt', 'dep\n');
    said.push('installed deps');
  }
  if (/\bCHECK_DEPS\b/.test(newPart)) said.push(fs.existsSync('node_modules/dep.txt') ? 'deps present' : 'deps absent');
  for (const m of newPart.matchAll(/SAY:(\S+)/g)) said.push(m[1].replace(/~/g, ':'));
  for (const m of newPart.matchAll(/CAT:([\w./-]+)/g)) {
    said.push(`${m[1]}=[${fs.existsSync(m[1]) ? fs.readFileSync(m[1], 'utf8').trim() : ''}]`);
  }
  if (/\bSLOW\b/.test(newPart)) {
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Thinking it over slowly.' }, { type: 'tool_use', name: 'Bash', input: { command: 'sleep 4' } }] } });
    await new Promise((r) => setTimeout(r, 4000));
  }
  if (!process.env.RAGENT_ORCHESTRATOR_TOKEN && fs.existsSync(path.join(home, 'fail-next'))) {
    // $HOME/fail-next: fail this worker turn, whatever it says (e.g. one started by a timer).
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
  if (orch) {
    const results = orchPart.split('\n').filter((l) => /^\[worker /.test(l));
    if (results.length && !said.length) reply = fs.existsSync(path.join(home, 'orch-quiet')) ? '[silent] nothing worth telling' : `relay: ${orchPart.slice(orchPart.indexOf('[worker ')).trim()}`;
    if (/\bORCH_SILENT\b/.test(newPart)) reply = `[silent] ${reply}`;
  }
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
  if (/\bSPLIT_UTF8\b/.test(newPart)) {
    // The reply in two writes that split a character: two chunks for the reader.
    reply += ' 中文回复完毕';
    const bytes = Buffer.from(stream ? JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: reply }) + '\n' : `${reply}\n`);
    const cut = bytes.indexOf(Buffer.from('回')) + 1; // inside a three-byte character
    process.stdout.write(bytes.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 200));
    process.stdout.write(bytes.subarray(cut));
  } else if (stream) emit({ type: 'result', subtype: 'success', is_error: false, result: reply });
  else process.stdout.write(`${reply}\n`);
});
