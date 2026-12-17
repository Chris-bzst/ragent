// Ragent web view: conversations, their messages, the agent's live activity.
// Plain DOM, no dependencies; everything from the server is rendered as text.
(function () {
  const $ = (sel) => document.querySelector(sel);
  const state = { list: [], repos: [], current: null, detail: null, mode: 'list' };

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
    if (!state.list.length) {
      list.append(el('div', { class: 'empty' }, 'No conversations yet. Label an issue, comment /ragent, or start one here.'));
      return;
    }
    for (const c of state.list) {
      const last = c.last ? `${c.last.who === 'colleague' ? 'Ragent' : c.last.who}: ${c.last.text}` : '';
      list.append(el('div', { class: `item${state.current === c.id ? ' sel' : ''}`, onclick: () => open(c.id) },
        el('div', { class: 'top' }, el('span', { class: 'title' }, c.title || where(c)), badge(c)),
        el('div', { class: 'sub' }, `${where(c)}${c.web ? ' · web' : ''} · ${ago(c.updatedAt)}${c.wakeAt ? ` · ⏰ ${when(c.wakeAt)}` : ''}`),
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
      el('span', {}, 'branch ', el('code', {}, c.branch)),
      c.web && !c.issue ? el('span', {}, 'started here') : null,
      el('span', {}, 'take over: ', el('code', {}, `ragent take ${c.id.slice(0, 8)}`)),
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
      el('div', { class: 'hint' }, c.pinned ? 'Taken over in the terminal: it reads this after you hand it back.' : 'Replies to messages sent here stay here. ⌘/Ctrl+Enter sends.')), send);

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

  function back() {
    state.current = null;
    state.mode = 'list';
    history.replaceState(null, '', location.pathname);
    $('#main').classList.remove('detail');
    $('#pane').replaceChildren(el('div', { class: 'empty' }, 'Pick a conversation, or start a new one.'));
    renderList();
  }

  // ── new conversation ─────────────────────────────────────────────────
  function newConversation() {
    state.current = null;
    $('#main').classList.add('detail');
    renderList();
    const repo = el('select', {}, state.repos.map((r) => el('option', { value: r }, r)));
    const text = el('textarea', { rows: 5, placeholder: 'What should it do? It can ask back, answer, or change code and open a PR.' });
    const err = el('div', { class: 'err' });
    const go = el('button', { class: 'primary', onclick: async () => {
      if (!text.value.trim()) return;
      go.disabled = true;
      try {
        const r = await api('POST', '/api/conversations', { repo: repo.value, text: text.value });
        await loadList();
        open(r.conversation.id);
      } catch (e) { err.textContent = e.message; go.disabled = false; }
    } }, 'Start');
    const head = el('div', { class: 'head' }, el('div', { class: 'title' }, el('button', { class: 'back', onclick: back }, '‹'), 'New conversation'));
    const body = state.repos.length
      ? el('div', { class: 'newform' }, el('label', {}, 'Repository ', repo), text, el('div', {}, go), err)
      : el('div', { class: 'empty' }, 'No repositories yet: register one in /workspace/agents/agents.json.');
    $('#pane').replaceChildren(head, body);
    text.focus();
  }

  // ── live updates ─────────────────────────────────────────────────────
  let listTimer = null, detailTimer = null;
  function connect() {
    const es = new EventSource('/api/conversations/stream');
    es.onopen = () => $('#live').classList.add('on');
    es.onerror = () => $('#live').classList.remove('on'); // EventSource reconnects by itself
    es.addEventListener('change', (e) => {
      const { id } = JSON.parse(e.data);
      clearTimeout(listTimer);
      listTimer = setTimeout(() => loadList().catch(() => {}), 300);
      if (id === state.current) { clearTimeout(detailTimer); detailTimer = setTimeout(() => loadDetail(), 300); }
    });
    es.addEventListener('activity', (e) => {
      const { id, ev } = JSON.parse(e.data);
      if (id !== state.current || !state.detail) return;
      state.detail.activity.push(ev);
      const ol = document.querySelector('#activity ol');
      if (ol) { ol.append(activityItem(ev)); ol.scrollTop = ol.scrollHeight; }
      else { clearTimeout(detailTimer); detailTimer = setTimeout(() => loadDetail(), 100); }
    });
  }

  $('#new-btn').addEventListener('click', newConversation);
  window.addEventListener('hashchange', () => { const id = location.hash.slice(1); if (id && id !== state.current) open(id); });
  loadList().then(() => { const id = location.hash.slice(1); if (id) open(id); }).catch((e) => {
    $('#list').replaceChildren(el('div', { class: 'empty' }, e.message));
  });
  connect();
})();
