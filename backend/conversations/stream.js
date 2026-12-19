// Reading `claude -p --output-format stream-json --verbose` as it happens:
// one JSON message per line. Tool calls and the agent's interim text become
// activity events (what it is doing right now, for the web view); the final
// `result` message carries the reply. Output that is not stream-json at all
// (an older CLI, a stand-in in tests) is kept as plain text.

function oneLine(s, max) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

// What a tool call is about, in a few words.
function summarizeTool(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const pick = i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt;
  if (pick) return oneLine(pick, 160);
  try { return oneLine(JSON.stringify(i), 160); } catch (_) { return ''; }
}

class StreamParser {
  // streaming: whether claude was asked for stream-json. If not, the output
  // is plain text whatever it looks like (a line of it may well be JSON).
  constructor(onEvent, { streaming = true } = {}) {
    this.streaming = streaming;
    this.onEvent = onEvent || (() => {});
    this.buf = '';
    this.raw = '';
    this.sawJson = false;
    this.result = null;
    this.errorResult = '';
  }

  push(chunk) {
    const s = String(chunk);
    this.raw += s;
    if (this.raw.length > 64 * 1024 * 1024) this.raw = this.raw.slice(-64 * 1024 * 1024);
    this.buf += s;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      this._line(this.buf.slice(0, nl));
      this.buf = this.buf.slice(nl + 1);
    }
  }

  end() {
    if (this.buf.trim()) this._line(this.buf);
    this.buf = '';
  }

  _line(line) {
    if (!this.streaming) return;
    const t = line.trim();
    if (!t.startsWith('{')) return;
    let m;
    try { m = JSON.parse(t); } catch (_) { return; }
    if (!m || typeof m.type !== 'string') return;
    this.sawJson = true;
    if (m.type === 'result') {
      this.result = typeof m.result === 'string' ? m.result : '';
      // A failed run says why here (e.g. "Prompt is too long"), not on stderr.
      if (m.is_error) this.errorResult = this.result;
      return;
    }
    if (m.type !== 'assistant' || !m.message || !Array.isArray(m.message.content)) return;
    for (const part of m.message.content) {
      if (part && part.type === 'tool_use') {
        this.onEvent({ kind: 'tool', tool: String(part.name || 'tool'), detail: summarizeTool(part.name, part.input) });
      } else if (part && part.type === 'text' && part.text && part.text.trim()) {
        this.onEvent({ kind: 'say', text: oneLine(part.text, 300) });
      }
    }
  }

  // The agent's final message: the `result`, or the whole output when it
  // was not stream-json.
  output() {
    if (!this.streaming) return this.raw;
    if (this.result !== null) return this.result;
    return this.sawJson ? '' : this.raw;
  }
}

module.exports = { StreamParser, summarizeTool };
