// Ragent web view: the chat with the orchestrator (home), the workers it
// directs with their messages and live activity, and the colleague's memory.
// Plain DOM, no dependencies; everything from the server is rendered as text.
(function () {
  const $ = (sel) => document.querySelector(sel);
  const state = { list: [], repos: [], current: null, detail: null, mode: 'chat', chat: null };

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : String(c));
    return e;
  }

  // Text with http(s) links made clickable; never HTML.
  function linkified(text) {
    const out = document.createDocumentFragment();
    const re = /https?:\/\/[^\s<>()]+/g;
    let last = 0, m;
    const s = String(text || '');
    while ((m = re.exec(s))) {
      out.append(s.slice(last, m.index));
      out.append(el('a', { href: m[0], target: '_blank', rel: 'noopener' }, m[0]));
      last = m.index + m[0].length;
    }
    out.append(s.slice(last));
    return out;
  }

  function ago(iso) {
    const d = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!isFinite(d)) return '';
    if (d < 60) return 'just now';
    if (d < 3600) return `${Math.floor(d / 60)}m ago`;
    if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
    return new Date(iso).toLocaleDateString();
  }

  function where(c) {
    if (!c.repo) return 'no repo';
    if (c.issue) return `${c.repo}#${c.issue}`;
    if (c.pr) return `${c.repo}#${c.pr}`;
    return c.repo;
  }

  function badge(c) {
    if (c.pinned) return el('span', { class: 'badge taken' }, 'taken over');
    if (c.status === 'running') return el('span', { class: 'badge running' }, 'working');
    if (c.queued || c.pending) return el('span', { class: 'badge waiting' }, 'queued');
    if (c.status === 'failed') return el('span', { class: 'badge failed' }, 'failed');
    if (c.status === 'closed') return el('span', { class: 'badge' }, 'closed');
    if (c.stage === 'waiting') return el('span', { class: 'badge waiting', title: c.waitingFor || '' }, c.waitingFor ? `waiting: ${c.waitingFor}` : 'waiting');
    if (c.stage === 'done') return el('span', { class: 'badge done' }, 'done');
    if (c.stage === 'abandoned') return el('span', { class: 'badge' }, 'abandoned');
    return el('span', { class: 'badge' }, 'idle');
  }

  function when(iso) {
    const d = new Date(iso);
    const mins = Math.round((d.getTime() - Date.now()) / 60000);
    if (mins < 1) return 'any moment';
    if (mins < 60) return `in ${mins}m`;
    if (mins < 1440) return `in ${Math.round(mins / 60)}h`;
    return d.toLocaleString();
  }

  async function api(method, path, body) {
    const r = await fetch(path, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin',
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  // ── list ──────────────────────────────────────────────────────────────
  async function loadList() {
    const j = await api('GET', '/api/conversations');
    state.list = j.conversations;
    state.repos = j.repos;
    renderList();
  }

  function renderList() {
    const list = $('#list');
    list.replaceChildren();
    const name = (state.chat && state.chat.name) || 'Ragent';
    list.append(el('div', { class: `item chat${state.mode === 'chat' ? ' sel' : ''}`, onclick: () => openChat() },
      el('div', { class: 'top' }, el('span', { class: 'title' }, `💬 ${name}`), state.chat ? chatBadge(state.chat) : null),
      el('div', { class: 'sub' }, 'Tell it what you need; it puts workers on it and reports back')));
    list.append(el('div', { class: 'group' }, 'Workers'));
    if (!state.list.length) {
      list.append(el('div', { class: 'empty' }, 'No workers yet. They start when you ask for something in the chat, label an issue, or comment /ragent.'));
      return;
    }
    for (const c of state.list) {
      const last = c.last ? `${c.last.who === 'colleague' ? 'Ragent' : c.last.who}: ${c.last.text}` : '';
      list.append(el('div', { class: `item${state.current === c.id ? ' sel' : ''}`, onclick: () => open(c.id) },
        el('div', { class: 'top' }, el('span', { class: 'title' }, c.title || where(c)), badge(c)),
        el('div', { class: 'sub' }, `${c.id.slice(0, 8)} · ${where(c)} · ${ago(c.updatedAt)}${c.wakeAt ? ` · ⏰ ${when(c.wakeAt)}` : ''}`),
        last ? el('div', { class: 'sub' }, last) : null));
    }
  }

  // ── one conversation ─────────────────────────────────────────────────
  async function open(id) {
    state.current = id;
    state.mode = 'detail';
    if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
    $('#main').classList.add('detail');
    renderList();
    await loadDetail();
  }

  async function loadDetail() {
    const id = state.current;
    if (!id) return;
    let detail;
    try {
      detail = await api('GET', `/api/conversations/${encodeURIComponent(id)}`);
    } catch (e) {
      if (state.current === id) $('#pane').replaceChildren(el('div', { class: 'empty' }, e.message));
      return;
    }
    if (state.current !== id) return; // another conversation was opened meanwhile
    state.detail = detail;
    renderDetail();
  }

  function ghLink(c, n) {
    return el('a', { href: `https://github.com/${c.repo}/issues/${n}`, target: '_blank', rel: 'noopener' }, `${c.repo}#${n}`);
  }

  function renderDetail() {
    const { conversation: c, messages, activity, workNotes } = state.detail;
    const thread = $('#thread');
    const keepScroll = thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight > 80 ? thread.scrollTop : null;
    const meta = el('div', { class: 'meta' },
      c.issue ? el('span', {}, 'issue ', ghLink(c, c.issue)) : null,
      c.pr ? el('span', {}, 'PR ', ghLink(c, c.pr)) : null,
      c.branch ? el('span', {}, 'branch ', el('code', {}, c.branch)) : el('span', {}, 'no repository: works in a scratch directory'),
      c.repo ? el('span', {}, 'take over: ', el('code', {}, `ragent take ${c.id.slice(0, 8)}`)) : null,
      c.wakeAt ? el('span', {}, `⏰ next check-in ${when(c.wakeAt)}${c.wakeReason ? ` — ${c.wakeReason}` : ''}`) : null,
      c.lastError && c.status === 'failed' ? el('span', { class: 'err' }, c.lastError) : null);
    const notesOpen = document.querySelector('#worknotes') ? document.querySelector('#worknotes').open : false;
    const notes = workNotes && workNotes.trim()
      ? el('details', { class: 'worknotes', id: 'worknotes', ...(notesOpen ? { open: '' } : {}) },
        el('summary', {}, 'Work notes — its plan and progress'), el('div', { class: 'body' }, workNotes))
      : null;
    const head = el('div', { class: 'head' },
      el('div', { class: 'title' },
        el('button', { class: 'back', onclick: back }, '‹'),
        el('span', {}, c.title || where(c)), badge(c)),
      meta, notes);

    const t = el('div', { id: 'thread' });
    for (const m of messages) {
      const mine = m.from && m.from.type !== 'colleague' && m.channel === 'web';
      const who = m.from && m.from.type === 'colleague' ? 'Ragent' : (m.from && m.from.login) || 'someone';
      t.append(el('div', { class: `msg${mine ? ' mine' : ''}` },
        el('div', { class: 'who' }, `${who} · ${m.channel || ''} · ${ago(m.ts)}`),
        el('div', { class: 'body' }, linkified(m.text))));
    }
    if (activity.length || c.status === 'running') t.append(activityBox(c, activity));

    // The pane is rebuilt on every update: keep what is being typed.
    const prev = document.querySelector('#pane .composer textarea');
    const draft = prev && prev.dataset.conv === c.id
      ? { value: prev.value, focused: document.activeElement === prev, start: prev.selectionStart, end: prev.selectionEnd }
      : null;
    const input = el('textarea', { rows: 2, 'data-conv': c.id, placeholder: c.status === 'running' ? 'Write to it — it reads this after the current turn' : 'Write to it…' });
    if (draft) input.value = draft.value;
    const send = el('button', { class: 'primary', onclick: () => submit(input, send) }, 'Send');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(input, send); });
    const composer = el('div', { class: 'composer' }, el('div', { style: 'flex:1' }, input,
      el('div', { class: 'hint' }, c.pinned ? 'Taken over in the terminal: it reads this after you hand it back.' : 'Write to this worker directly; usually the chat is enough. Replies stay here. ⌘/Ctrl+Enter sends.')), send);

    $('#pane').replaceChildren(head, t, composer);
    t.scrollTop = keepScroll !== null ? keepScroll : t.scrollHeight;
    if (draft && draft.focused) { input.focus(); input.setSelectionRange(draft.start, draft.end); }
  }

  function activityBox(c, activity) {
    const running = c.status === 'running';
    const box = el('details', { class: `activity${running ? ' running' : ''}`, id: 'activity' });
    if (running) box.open = true;
    box.append(el('summary', {}, running ? 'Working now…' : `What it did last turn (${activity.length})`));
    const ol = el('ol', {});
    for (const a of activity) ol.append(activityItem(a));
    box.append(ol);
    return box;
  }

  function activityItem(a) {
    return a.kind === 'tool'
      ? el('li', {}, el('span', { class: 'tool mono' }, a.tool), el('span', { class: 'mono' }, a.detail || ''))
      : el('li', {}, el('span', { class: 'say' }, a.text || ''));
  }

  async function submit(input, button) {
    const text = input.value.trim();
    const id = input.dataset.conv; // the conversation this composer belongs to
    if (!text || !id) return;
    button.disabled = true;
    try {
      await api('POST', `/api/conversations/${encodeURIComponent(id)}/messages`, { text });
      input.value = '';
      await loadDetail();
    } catch (e) { alert(e.message); }
    button.disabled = false;
  }

  // On a phone: back to the list. On a wide screen the list is always there.
  function back() {
    state.current = null;
    state.mode = 'list';
    history.replaceState(null, '', location.pathname);
    $('#main').classList.remove('detail');
    renderList();
  }

  // ── the chat with the orchestrator ───────────────────────────────────
  function chatBadge(ch) {
    if (ch.status === 'running') return el('span', { class: 'badge running' }, 'thinking');
    if (ch.status === 'queued') return el('span', { class: 'badge waiting' }, 'queued');
    if (ch.status === 'failed') return el('span', { class: 'badge failed' }, 'failed');
    const busy = ch.workers.filter((w) => w.state === 'working').length;
    return busy ? el('span', { class: 'badge running' }, `${busy} working`) : null;
  }

  async function openChat() {
    state.current = null;
    state.mode = 'chat';
    if (location.hash) history.replaceState(null, '', location.pathname);
    $('#main').classList.add('detail');
    renderList();
    await loadChat();
  }

  async function loadChat() {
    let ch;
    try { ch = await api('GET', '/api/chat'); } catch (e) {
      if (state.mode === 'chat') $('#pane').replaceChildren(el('div', { class: 'empty' }, e.message));
      return;
    }
    state.chat = ch;
    if (state.mode === 'chat') renderChat();
    renderList();
  }

  function renderChat() {
    const ch = state.chat;
    const thread = $('#thread');
    const keepScroll = thread && thread.scrollHeight - thread.scrollTop - thread.clientHeight > 80 ? thread.scrollTop : null;
    const head = el('div', { class: 'head' },
      el('div', { class: 'title' }, el('button', { class: 'back', onclick: back }, '‹'), el('span', {}, ch.name), chatBadge(ch)),
      el('div', { class: 'meta' }, el('span', {}, 'Your colleague: it answers, or puts workers on the task and tells you what came of it.')));
    const t = el('div', { id: 'thread' });
    if (!ch.messages.length) {
      t.append(el('div', { class: 'chat-intro' },
        'Say what you need — "add rate limiting to owner/repo", "why is CI red on owner/repo#12?", "what are you working on?". ',
        'It works out what to do, starts workers for the real work (each with its own working copy), and reports back here. ',
        `Repositories it knows: ${state.repos.length ? state.repos.join(', ') : 'none yet (it can still work on any repository the token can reach)'}.`));
    }
    for (const m of ch.messages) {
      t.append(el('div', { class: `msg${m.mine ? ' mine' : ''}${m.notice ? ' notice' : ''}${m.merge ? ' merge' : ''}` },
        el('div', { class: 'who' }, `${m.mine ? 'you' : m.notice || m.merge ? 'Ragent' : ch.name} · ${ago(m.ts)}`),
        el('div', { class: 'body' }, linkified(m.text)),
        m.merge ? mergeCard(m.merge) : null));
    }
    if (ch.status === 'running') t.append(activityBox({ status: 'running' }, ch.activity));

    const prev = document.querySelector('#pane .composer textarea');
    const draft = prev && prev.dataset.conv === 'chat'
      ? { value: prev.value, focused: document.activeElement === prev, start: prev.selectionStart, end: prev.selectionEnd }
      : null;
    const input = el('textarea', { rows: 2, 'data-conv': 'chat', placeholder: 'What do you need?' });
    if (draft) input.value = draft.value;
    const send = el('button', { class: 'primary', onclick: () => submitChat(input, send) }, 'Send');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitChat(input, send); });
    const composer = el('div', { class: 'composer' }, el('div', { style: 'flex:1' }, input,
      el('div', { class: 'hint' }, '⌘/Ctrl+Enter sends. You can write while it works.')), send);
    $('#pane').replaceChildren(head, t, composer);
    t.scrollTop = keepScroll !== null ? keepScroll : t.scrollHeight;
    // Focus when the chat opens on a wide screen, and keep it across live updates.
    if (draft ? draft.focused : !prev && matchMedia('(min-width: 761px)').matches) { input.focus(); if (draft) input.setSelectionRange(draft.start, draft.end); }
  }

  // A merge request: only the operator's click merges.
  function mergeCard(mg) {
    const answer = async (action, btn) => {
      btn.disabled = true;
      try { state.chat = await api('POST', `/api/chat/merges/${encodeURIComponent(mg.id)}`, { action }); }
      catch (e) { alert(e.message); }
      loadChat();
    };
    if (mg.state === 'pending') {
      const merge = el('button', { class: 'primary', onclick: () => answer('merge', merge) }, `Merge PR #${mg.pr}`);
      const cancel = el('button', { onclick: () => answer('cancel', cancel) }, 'Not now');
      // Pending again after a click that could not merge yet: say why.
      return el('div', {}, mg.error ? el('div', { class: 'hint' }, `Not yet: ${mg.error}`) : null, el('div', { class: 'row' }, merge, cancel));
    }
    const label = { merging: 'Merging…', merged: `✅ Merged`, cancelled: 'Not merged (you declined)', replaced: 'Superseded by a newer request', failed: `⚠️ Not merged: ${mg.error || ''}` }[mg.state] || mg.state;
    return el('div', { class: `hint${mg.state === 'failed' ? ' err' : ''}` }, label);
  }

  async function submitChat(input, button) {
    const text = input.value.trim();
    if (!text) return;
    button.disabled = true;
    try {
      state.chat = await api('POST', '/api/chat', { text });
      input.value = '';
      if (state.mode === 'chat') renderChat();
    } catch (e) { alert(e.message); }
    button.disabled = false;
  }

  // ── memory: what the colleague knows about you ──────────────────────
  async function loadMemoryCount() {
    try {
      const m = await api('GET', '/api/memory');
      $('#memory-count').textContent = m.proposals.length ? String(m.proposals.length) : '';
      return m;
    } catch (_) { return null; }
  }

  async function openMemory() {
    state.current = null;
    state.mode = 'memory';
    history.replaceState(null, '', '#memory');
    $('#main').classList.add('detail');
    renderList();
    const m = await loadMemoryCount();
    if (m && state.mode === 'memory') renderMemory(m);
  }

  function renderMemory(m) {
    // Unsaved edits to the memory survive a refresh (an accept, a live update).
    // If the memory only grew at the end meanwhile (an accepted proposal),
    // the new lines join the draft; otherwise the draft keeps the version it
    // was based on, so saving it is refused rather than dropping the change.
    const prevMem = document.querySelector('#memory-text');
    let draft = null;
    let draftVersion = m.version;
    if (prevMem && prevMem.value !== prevMem.dataset.base) {
      const base = prevMem.dataset.base;
      if (m.memory.startsWith(base)) {
        const added = m.memory.slice(base.length);
        draft = added ? `${prevMem.value.replace(/\n*$/, '\n')}${added}` : prevMem.value;
      } else {
        draft = prevMem.value;
        draftVersion = prevMem.dataset.version;
      }
    }
    const err = el('div', { class: 'err' });
    const fail = (e) => { err.textContent = e.message; };
    const save = async (method, path, body) => {
      try {
        const r = await api(method, path, body);
        if (path === '/api/memory') { const t = document.querySelector('#memory-text'); if (t) t.dataset.base = t.value; } // saved: no longer a draft
        renderMemory(r);
        loadMemoryCount();
      } catch (e) { fail(e); }
    };

    const name = el('input', { type: 'text', value: m.colleague.name, maxlength: 40 });
    const persona = el('textarea', { rows: 3, placeholder: 'How it works and talks, for every project — e.g. "Prefers small PRs. Writes tests first."' });
    persona.value = m.colleague.persona;
    const identity = el('section', {},
      el('h2', {}, 'Your colleague'),
      el('p', { class: 'hint' }, 'One colleague maintains all your repositories. Its replies are signed with this name.'),
      el('label', {}, 'Name ', name), persona,
      el('div', { class: 'row' }, el('button', { onclick: () => save('PUT', '/api/colleague', { name: name.value, persona: persona.value }) }, 'Save')));

    const proposals = el('section', {}, el('h2', {}, 'It asks to remember'),
      el('p', { class: 'hint' }, 'Nothing is remembered until you accept it. Reword before accepting if you like.'));
    if (!m.proposals.length) proposals.append(el('div', { class: 'hint' }, 'Nothing pending.'));
    for (const p of m.proposals) {
      const text = el('input', { type: 'text', value: p.text });
      proposals.append(el('div', { class: 'proposal' }, text,
        el('div', { class: 'src' }, `${p.repo ? `from ${p.repo} · ` : ''}${ago(p.at)}`),
        el('div', { class: 'row' },
          el('button', { class: 'primary', onclick: () => save('POST', `/api/memory/proposals/${p.id}`, { action: 'accept', text: text.value }) }, 'Remember'),
          el('button', { onclick: () => save('POST', `/api/memory/proposals/${p.id}`, { action: 'reject' }) }, 'Drop'))));
    }

    const mem = el('textarea', { rows: 10, id: 'memory-text', 'data-base': m.memory, 'data-version': draftVersion });
    mem.value = draft !== null ? draft : m.memory;
    const memory = el('section', {},
      el('h2', {}, 'What it remembers about you'),
      el('p', { class: 'hint' }, 'Given to it in every conversation. Edit freely; one fact per line works best.'),
      mem, el('div', { class: 'row' },
        el('button', { onclick: () => save('PUT', '/api/memory', { memory: mem.value, version: mem.dataset.version }) }, 'Save'),
        draft !== null ? el('span', { class: 'hint' }, 'Unsaved changes.') : null));
    const drift = m.drift && (m.drift.memory || m.drift.identity)
      ? el('section', { class: 'proposal' },
        el('div', {}, `⚠️ ${[m.drift.memory && 'memory.md', m.drift.identity && 'colleague.json'].filter(Boolean).join(' and ')} changed outside Ragent. The colleague keeps using the last confirmed version until you decide.`),
        el('div', { class: 'row' },
          el('button', { class: 'primary', onclick: () => save('POST', '/api/memory/adopt', {}) }, 'Take the change'),
          el('button', { onclick: () => save('POST', '/api/memory/restore', {}) }, 'Undo it')))
      : null;

    const head = el('div', { class: 'head' }, el('div', { class: 'title' }, el('button', { class: 'back', onclick: back }, '‹'), 'Memory'));
    $('#pane').replaceChildren(head, el('div', { class: 'memory' }, drift, proposals, memory, identity, err));
  }

  // ── live updates ─────────────────────────────────────────────────────
  let listTimer = null, detailTimer = null, chatTimer = null;
  function connect() {
    const es = new EventSource('/api/conversations/stream');
    es.onopen = () => $('#live').classList.add('on');
    es.onerror = () => $('#live').classList.remove('on'); // EventSource reconnects by itself
    es.addEventListener('change', (e) => {
      const { id } = JSON.parse(e.data);
      clearTimeout(listTimer);
      listTimer = setTimeout(() => loadList().catch(() => {}), 300);
      if (id === state.current) { clearTimeout(detailTimer); detailTimer = setTimeout(() => loadDetail(), 300); }
      if (state.chat && (id === state.chat.id || state.mode === 'chat')) { clearTimeout(chatTimer); chatTimer = setTimeout(() => loadChat(), 300); }
    });
    es.addEventListener('memory', () => {
      // Refresh the count; refresh the page only if nothing is being edited there.
      loadMemoryCount().then((m) => {
        const editing = document.activeElement && document.activeElement.closest && document.activeElement.closest('.memory');
        if (m && state.mode === 'memory' && !editing) renderMemory(m);
      });
    });
    es.addEventListener('activity', (e) => {
      const { id, ev } = JSON.parse(e.data);
      if (state.mode === 'chat' && state.chat && id === state.chat.id) {
        state.chat.activity.push(ev);
        const ol = document.querySelector('#activity ol');
        if (ol) { ol.append(activityItem(ev)); ol.scrollTop = ol.scrollHeight; }
        else { clearTimeout(chatTimer); chatTimer = setTimeout(() => loadChat(), 100); }
        return;
      }
      if (id !== state.current || !state.detail) return;
      state.detail.activity.push(ev);
      const ol = document.querySelector('#activity ol');
      if (ol) { ol.append(activityItem(ev)); ol.scrollTop = ol.scrollHeight; }
      else { clearTimeout(detailTimer); detailTimer = setTimeout(() => loadDetail(), 100); }
    });
  }

  $('#memory-btn').addEventListener('click', openMemory);
  const route = (h) => { if (h === 'memory') openMemory(); else if (!h) openChat(); else if (h !== state.current) open(h); };
  window.addEventListener('hashchange', () => route(location.hash.slice(1)));
  loadMemoryCount();
  loadList().then(() => route(location.hash.slice(1))).catch((e) => {
    $('#list').replaceChildren(el('div', { class: 'empty' }, e.message));
  });
  connect();
})();
