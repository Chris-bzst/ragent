#!/usr/bin/env node
// `ragent` — take over a conversation's working copy from this instance's
// terminal, and hand it back. Talks to the local server (loopback only).
//
//   ragent ls                              list conversations
//   ragent take <conversation>             check it out on a desk for you; prints the path
//   ragent release <conversation> [msg]    hand it back (pushes your commits); msg wakes the agent
//
// <conversation> is "owner/repo#N" (an issue or PR) or an id prefix from `ragent ls`.
const http = require('http');

const PORT = Number(process.env.RAGENT_PORT || process.env.PORT || 3001);

function call(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port: PORT, path, method,
      headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let b = '';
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

const label = (c) => `${c.repo}#${c.issue || c.pr || '?'}`;

async function main() {
  const [cmd, ref, ...rest] = process.argv.slice(2);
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
    if (r.test) console.log(`Tests: ${r.test}`);
    console.log(`When done:  ragent release ${ref} "what you want the agent to do next"`);
  } else if (cmd === 'release' && ref) {
    const message = rest.join(' ').trim();
    const r = await call('POST', `/api/local/conversations/${encodeURIComponent(ref)}/release`, { message });
    console.log(`Handed back: ${label(r.conversation)}${r.prOpened ? ` — opened PR #${r.prOpened}` : ''}`);
    for (const n of r.notes) console.log(n);
    if (!r.notes.length) console.log('Your commits are pushed; uncommitted edits are kept for the agent.');
    if (message) console.log('The agent picks up your message now.');
  } else {
    console.log('usage:\n  ragent ls\n  ragent take <owner/repo#N | id>\n  ragent release <owner/repo#N | id> [message for the agent]');
    process.exit(cmd ? 1 : 0);
  }
}

main().catch((e) => { console.error(`ragent: ${e.message}`); process.exit(1); });
