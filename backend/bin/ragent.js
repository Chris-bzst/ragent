#!/usr/bin/env node
// `ragent` — take over a conversation's working copy from this instance's
// terminal, and hand it back. Talks to the local server (loopback only).
//
//   ragent ls                              list conversations
//   ragent take <conversation>             check it out on a desk for you; prints the path
//   ragent release <conversation> [msg]    hand it back (pushes your commits); msg wakes the agent
//   ragent memory                          what the colleague remembers about you, and what it asks to
//   ragent memory accept <id> [edited]     remember a proposal (as proposed, or as you reword it)
//   ragent memory reject <id>              drop a proposal
//   ragent memory adopt | restore          after editing the files by hand: take them, or undo the change
//
// <conversation> is "owner/repo#N" (an issue or PR) or an id prefix from `ragent ls`.
//
// The orchestrator's tools (they need its token, RAGENT_ORCHESTRATOR_TOKEN):
//   ragent worker start [owner/repo] [--title "title"] "task"   start a worker; prints its id
//   ragent worker send <id> "message"         more instructions for a worker
//   ragent worker ls [--all]                  workers and what they are doing
//   ragent worker log <id>                    a worker's recent messages and activity
//   ragent worker merge <id>                  ask the operator (a button in the chat) to merge the worker's PR
//   ragent worker stop <id>                   stop a worker after its current turn
const http = require('http');

const PORT = Number(process.env.RAGENT_PORT || process.env.PORT || 3001);
const RAGENT_STATE_HINT = '/workspace/.ragent/memory.md — after editing it by hand, run `ragent memory adopt`';

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port: PORT, path, method,
      headers: {
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        ...(path.startsWith('/api/orch/') ? { 'x-ragent-token': process.env.RAGENT_ORCHESTRATOR_TOKEN || '' } : {}),
      },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(b); } catch (_) { j = { error: b }; }
        if (res.statusCode >= 300) return reject(new Error(j.error || `HTTP ${res.statusCode}`));
        resolve(j);
      });
    });
    req.on('error', (e) => reject(new Error(`cannot reach the Ragent server on port ${PORT}: ${e.message}`)));
    if (data) req.write(data);
    req.end();
  });
}

const label = (c) => (c.repo ? `${c.repo}${c.issue || c.pr ? `#${c.issue || c.pr}` : ''}` : '(no repo)');
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

async function worker(sub, args) {
  if (!process.env.RAGENT_ORCHESTRATOR_TOKEN) throw new Error('`ragent worker` is for the orchestrator: talk to it in the web view instead');
  const enc = encodeURIComponent;
  const line = (w) => `${w.short}  ${w.where.padEnd(28)} ${w.state.padEnd(20)} ${w.title}`;
  if (sub === 'start') {
    let title = '';
    const t = args.findIndex((a) => a === '--title' || a.startsWith('--title='));
    if (t >= 0) {
      title = args[t].startsWith('--title=') ? args[t].slice(8) : (args[t + 1] || '');
      args.splice(t, args[t].startsWith('--title=') ? 1 : 2);
    }
    const repo = args.length > 1 && REPO_RE.test(args[0]) ? args.shift() : '';
    const task = args.join(' ').trim();
    if (!task) throw new Error('usage: ragent worker start [owner/repo] [--title "title"] "task"');
    const { worker: w } = await call('POST', '/api/orch/workers', { repo, task, title });
    console.log(`Started worker ${w.short}${w.repo ? ` on ${w.repo} (branch ${w.branch})` : ' (no repo)'}. Its results come back to you.`);
  } else if (sub === 'send' && args.length >= 2) {
    const { worker: w } = await call('POST', `/api/orch/workers/${enc(args[0])}/messages`, { text: args.slice(1).join(' ') });
    console.log(`Sent to ${w.short} (${w.state}).`);
  } else if (sub === 'ls' || sub === 'list') {
    const { workers } = await call('GET', `/api/orch/workers${args.includes('--all') ? '?all=1' : ''}`);
    if (!workers.length) return console.log('No workers.');
    for (const w of workers) console.log(line(w));
  } else if (sub === 'log' && args[0]) {
    const r = await call('GET', `/api/orch/workers/${enc(args[0])}`);
    console.log(line(r.worker));
    if (r.worker.lastError) console.log(`last error: ${r.worker.lastError}`);
    for (const m of r.messages) console.log(`\n[${m.from} · ${m.ts.slice(0, 16).replace('T', ' ')}]\n${m.text}`);
    if (r.workNotes && r.workNotes.trim()) console.log(`\n--- its work notes ---\n${r.workNotes.trim()}`);
    if (r.worker.state === 'working' && r.activity.length) {
      console.log('\n--- doing now ---');
      for (const a of r.activity.slice(-10)) console.log(`${a.kind === 'tool' ? '▸' : '·'} ${a.text}`);
    }
  } else if (sub === 'merge' && args[0]) {
    const r = await call('POST', `/api/orch/workers/${enc(args[0])}/merge`);
    console.log(`Asked the operator to merge PR #${r.pr} (worker ${r.worker.short}): a button is in the chat; you hear when they answer.`);
  } else if (sub === 'stop' && args[0]) {
    const r = await call('POST', `/api/orch/workers/${enc(args[0])}/stop`);
    console.log(`Stopped ${r.worker.short}${r.running ? ' (its current turn finishes first)' : ''}.`);
  } else {
    throw new Error('usage: ragent worker start [owner/repo] [--title "title"] "task" | send <id> "message" | ls [--all] | log <id> | merge <id> | stop <id>');
  }
}

async function main() {
  const [cmd, ref, ...rest] = process.argv.slice(2);
  if (cmd === 'worker') return worker(ref, rest);
  if (cmd === 'ls' || cmd === 'list') {
    const { conversations } = await call('GET', '/api/local/conversations');
    if (!conversations.length) return console.log('No conversations yet.');
    for (const c of conversations) {
      const flags = [c.status, c.pinned ? 'TAKEN' : '', c.pending ? 'pending' : '',
        c.stage && c.stage !== 'active' ? (c.stage === 'waiting' && c.waitingFor ? `waiting: ${c.waitingFor}` : c.stage) : '',
        c.wakeAt ? `wakes ${c.wakeAt.slice(0, 16).replace('T', ' ')}` : ''].filter(Boolean).join(', ');
      console.log(`${c.id.slice(0, 8)}  ${label(c).padEnd(28)} ${flags.padEnd(32)} ${c.title}`);
    }
  } else if (cmd === 'take' && ref) {
    const r = await call('POST', `/api/local/conversations/${encodeURIComponent(ref)}/take`);
    console.log(`${r.already ? 'Already yours' : 'Taken over'}: ${label(r.conversation)} on branch ${r.conversation.branch}`);
    for (const n of r.notes) console.log(`note: ${n}`);
    console.log('The agent waits until you hand it back. Work here:');
    console.log(`  cd ${r.path}`);
    console.log(`When done:  ragent release ${ref} "what you want the agent to do next"`);
  } else if (cmd === 'release' && ref) {
    const message = rest.join(' ').trim();
    const r = await call('POST', `/api/local/conversations/${encodeURIComponent(ref)}/release`, { message });
    console.log(`Handed back: ${label(r.conversation)}${r.prOpened ? ` — opened PR #${r.prOpened}` : ''}`);
    for (const n of r.notes) console.log(n);
    if (!r.notes.length) console.log('Your commits are pushed; uncommitted edits are kept for the agent.');
    if (message) console.log('The agent picks up your message now.');
  } else if (cmd === 'memory') {
    const action = ref;
    let st;
    if (action === 'adopt' || action === 'restore') {
      st = await call('POST', `/api/local/memory/${action}`, {});
      console.log(action === 'adopt' ? 'Taken as they are now.' : 'Put back as last confirmed.');
    } else if (action === 'accept' || action === 'reject') {
      const id = rest[0];
      if (!id) throw new Error(`usage: ragent memory ${action} <id>${action === 'accept' ? ' [edited text]' : ''}`);
      st = await call('POST', `/api/local/memory/proposals/${encodeURIComponent(id)}`, { action, text: rest.slice(1).join(' ') || undefined });
      console.log(action === 'accept' ? 'Remembered.' : 'Dropped.');
    } else {
      st = await call('GET', '/api/local/memory');
    }
    if (st.drift && (st.drift.memory || st.drift.identity)) {
      console.log(`\n⚠️  ${[st.drift.memory && 'memory.md', st.drift.identity && 'colleague.json'].filter(Boolean).join(' and ')} changed outside Ragent.`);
      console.log('   The colleague keeps using the last confirmed version until you decide:');
      console.log('   ragent memory adopt    (take the files as they are)   |   ragent memory restore    (undo the change)');
    }
    console.log(`\nColleague: ${st.colleague.name}${st.colleague.persona ? ` — ${st.colleague.persona}` : ''}`);
    console.log(`\nWhat it remembers about you (${RAGENT_STATE_HINT}):\n${st.memory.trim() || '(nothing yet)'}`);
    if (st.proposals.length) {
      console.log('\nIt asks to remember:');
      for (const p of st.proposals) console.log(`  ${p.id}  ${p.text}${p.repo ? `   (from ${p.repo})` : ''}`);
      console.log('\n  ragent memory accept <id> [reworded]   |   ragent memory reject <id>');
    }
  } else {
    console.log('usage:\n  ragent ls\n  ragent take <owner/repo#N | id>\n  ragent release <owner/repo#N | id> [message for the agent]\n  ragent memory [accept <id> [reworded] | reject <id>]');
    process.exit(cmd ? 1 : 0);
  }
}

main().catch((e) => { console.error(`ragent: ${e.message}`); process.exit(1); });
