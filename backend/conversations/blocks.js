// Structured blocks an agent appends to its final message, read and removed
// by the server before the reply is posted:
//
//   ```ragent-notes       the project's notes (full replacement)
//   ```ragent-worknotes   this conversation's work notes (full replacement)
//   ```ragent-status      status / waiting for / wake / wake reason
//   ```ragent-request     a cross-repo request (JSON)
//   ```ragent:open-issue  a spin-off issue (TITLE:/BODY:)
//   ```ragent-remember    facts about the operator, for them to confirm
//
// They are peeled off the END of the message, in any order. Peeling from the
// end lets notes contain fenced code of their own: a block runs from its
// header to the message's final fence.

const KINDS = ['notes', 'worknotes', 'status', 'request', 'open-issue', 'remember'];
const FENCE_INSIDE = /^\s*```/m;

function peelTrailingBlocks(message) {
  let rest = String(message || '').replace(/\s+$/, '');
  const blocks = [];
  for (let guard = 0; guard < 10 && rest.endsWith('```'); guard++) {
    const header = /(^|\n)```ragent(?:-(notes|worknotes|status|request|remember)|:(open-issue))[ \t]*\n/g;
    let m, last = null;
    while ((m = header.exec(rest))) last = m;
    if (!last) break;
    const start = last.index + last[1].length;
    const body = rest.slice(last.index + last[0].length, rest.length - 3).replace(/\n$/, '');
    // Only notes may hold fences; anything else with one inside is not a
    // trailing block of ours (say, a reply ending in a code sample).
    const kind = last[2] || last[3];
    if (!['notes', 'worknotes'].includes(kind) && FENCE_INSIDE.test(body)) break;
    blocks.unshift({ kind, body });
    rest = rest.slice(0, start).replace(/\s+$/, '');
  }
  return { text: rest, blocks };
}

// "2h", "30m", "1d", "90s", "in 2 hours", or an ISO date → epoch ms (null if unreadable).
function parseWake(value, now = Date.now()) {
  const v = String(value || '').trim().toLowerCase().replace(/^in\s+/, '');
  if (!v) return null;
  const rel = v.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2][0];
    const ms = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit];
    return now + n * ms;
  }
  // Dates only in ISO form: Date.parse also takes a bare "3" (as 2001-03-01).
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(value).trim())) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

// `key: value` lines → { stage, waitingFor, wake, wakeReason } (keys are lenient).
function parseStatus(body, now = Date.now()) {
  const out = { stage: null, waitingFor: null, wakeAt: null, wakeReason: null, wakeUnreadable: null };
  for (const line of String(body || '').split('\n')) {
    const m = line.match(/^\s*([a-z _-]+?)\s*:\s*(.*?)\s*$/i);
    if (!m) continue;
    const key = m[1].toLowerCase().replace(/[\s_-]+/g, ' ');
    const val = m[2];
    if (key === 'status' || key === 'stage') {
      const s = val.toLowerCase();
      out.stage = s.startsWith('wait') ? 'waiting' : s.startsWith('done') || s.startsWith('complete') ? 'done'
        : s.startsWith('abandon') || s.startsWith('gave up') ? 'abandoned' : 'active';
    } else if (key === 'waiting for' || key === 'waiting on') {
      out.waitingFor = val || null;
    } else if (key === 'wake' || key === 'wake at' || key === 'wake in') {
      out.wakeAt = parseWake(val, now);
      if (out.wakeAt === null && val) out.wakeUnreadable = val;
    } else if (key === 'wake reason' || key === 'reason') {
      out.wakeReason = val || null;
    }
  }
  return out;
}

module.exports = { peelTrailingBlocks, parseStatus, parseWake, KINDS };
