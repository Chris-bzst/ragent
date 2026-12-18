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
// They are peeled off the END of the message, in any order. A block runs
// from its header to the message's final fence, so notes, work notes and
// spin-off bodies may hold fenced code — as long as those fences pair up
// (an opener carries a language: ```js … ```). A bare fence that closes
// nothing means the block ended earlier and prose follows it: then it is
// not a trailing block, and it is left in the reply rather than swallowing
// the prose. Simple blocks (status, remember) are also taken from mid-text.

const KINDS = ['notes', 'worknotes', 'status', 'request', 'open-issue', 'remember'];
const MAY_HOLD_CODE = ['notes', 'worknotes', 'open-issue'];
const FENCE_LINE = /^\s*```(.*)$/;

// Do the fences inside `body` pair up as code blocks (openers with a
// language, bare closers)?
function fencesPairUp(body) {
  let open = false;
  for (const line of body.split('\n')) {
    const m = line.match(FENCE_LINE);
    if (!m) continue;
    const info = m[1].trim();
    if (!open) {
      if (!info) return false; // a bare fence closing nothing: the block ended before it
      open = true;
    } else if (!info) {
      open = false;
    }
  }
  return !open;
}

function hasFence(body) {
  return body.split('\n').some((l) => FENCE_LINE.test(l));
}

function peelTrailingBlocks(message) {
  let rest = String(message || '').replace(/\s+$/, '');
  const blocks = [];
  for (let guard = 0; guard < 12 && rest.endsWith('```'); guard++) {
    const header = /(^|\n)```ragent(?:-(notes|worknotes|status|request|remember)|:(open-issue))[ \t]*\n/g;
    let m, last = null;
    while ((m = header.exec(rest))) last = m;
    if (!last) break;
    const start = last.index + last[1].length;
    const body = rest.slice(last.index + last[0].length, rest.length - 3).replace(/\n$/, '');
    const kind = last[2] || last[3];
    const ok = MAY_HOLD_CODE.includes(kind) ? fencesPairUp(body) : !hasFence(body);
    if (!ok) break;
    blocks.unshift({ kind, body });
    rest = rest.slice(0, start).replace(/\s+$/, '');
  }
  // Fence-free blocks the agent placed mid-text.
  const inline = /(^|\n)```ragent-(status|remember)[ \t]*\n([^`]*?)\n?```[ \t]*(?=\n|$)/g;
  rest = rest.replace(inline, (whole, lead, kind, body) => {
    if (hasFence(body)) return whole;
    blocks.push({ kind, body: body.replace(/\n$/, '') });
    return lead;
  }).replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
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
