// The team: who is here, what they say and do. Plain DOM; everything from
// the server is rendered as text.
(function () {
  const $ = (s) => document.querySelector(s);
  const st = { team: null, here: null, detail: null, drafts: {} };

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : String(c));
    return e;
  }
  // Links, `code` and **bold**; everything else as written. Never HTML.
  function linked(text) {
    const s = String(text);
    const out = document.createDocumentFragment();
    let last = 0;
    for (const m of s.matchAll(/(https?:\/\/[^\s<>()"'`*，。；）]+)|`([^`\n]+)`|\*\*(?=\S)([^\n]+?)\*\*/g)) {
      out.append(s.slice(last, m.index));
      out.append(m[1] ? el('a', { href: m[1], target: '_blank', rel: 'noopener' }, m[1]) : m[2] ? el('code', {}, m[2]) : el('strong', {}, linked(m[3])));
      last = m.index + m[0].length;
    }
    out.append(s.slice(last));
    return out;
  }
  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  // Rebuild a part only when what it shows is different.
  function put(node, shows, build) {
    const key = JSON.stringify(shows);
    if (node.shows === key) return;
    node.shows = key;
    node.replaceChildren(...build());
  }
  const STATUS = { idle: 'online', working: 'working', background: 'working in the background', restarting: 'coming back online', offline: 'offline' };

  // Not logged in: nobody here can think yet. The link opens at Anthropic;
  // the code from there comes back here.
  function loginBar(l) {
    const say = async (body, btn) => {
      btn.disabled = true;
      try { st.team.login = await api('POST', '/api/login', body); } catch (e) { alert(e.message); }
      btn.disabled = false;
      render();
    };
    if (!l.url) {
      const go = el('button', { class: 'primary', onclick: () => say({}, go) }, 'Log in to Claude');
      return [el('span', {}, l.account === 'key' ? 'Claude is not logged in. The lead answers on your API key meanwhile; log in and everyone gets to work, and the key is left alone.'
        : 'Your lead is here, but Claude is not logged in, so they cannot work yet.'), go, l.error ? el('span', { class: 'trouble' }, l.error) : ''];
    }
    const input = el('input', { placeholder: 'Paste the code here', 'aria-label': 'Code', autocomplete: 'off' });
    const go = el('button', { class: 'primary', type: 'submit' }, 'Done');
    return [el('span', {}, '1. ', el('a', { href: l.url, target: '_blank', rel: 'noopener' }, 'Sign in with your Claude account'), ' and copy the code you get. 2. '),
      el('form', { onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) say({ code: input.value }, go); } }, input, go), l.error ? el('span', { class: 'trouble' }, l.error) : ''];
  }

  function render() {
    const t = st.team;
    if (!t) return;
    $('#spend').textContent = `Today $${t.spentToday.toFixed(2)}${t.budget ? ` of $${t.budget}` : ''}`;
    const bar = $('#login');
    bar.hidden = !['key', 'none'].includes(t.login.account);
    if (!bar.hidden) put(bar, t.login, () => loginBar(t.login));
    const main = $('#main');
    if (!t.members.length) { main.replaceChildren(el('div', { class: 'note', style: 'padding:20px' }, 'Nobody is here (RAGENT_TEAM=0).')); return; }
    if (!$('#people')) main.replaceChildren(el('nav', { id: 'people' }), el('section', { id: 'pane' }));
      put($('#people'), [st.here, t.members.map((m) => [m.id, m.name, m.lead, m.status])], () => t.members.map((m) => el('button', { class: `person${m.id === st.here ? ' here' : ''}`, onclick: () => open(m.id) },
        el('div', { class: 'name' }, el('span', { class: `dot ${m.status}` }), m.name),
        el('div', { class: 'sub' }, `${m.lead ? 'lead · ' : ''}${STATUS[m.status]}`))));
    renderPane();
  }

  function entry(e) {
    const when = new Date(e.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    if (e.kind === 'github') return el('div', { class: 'note' }, `GitHub · ${when}\n`, linked(e.text));
    if (e.kind === 'peer') return el('div', { class: 'note' }, `→ ${e.to} · ${when}\n${e.text}`);
    return el('div', { class: `msg ${e.kind}` }, el('div', { class: 'when' }, when), linked(e.text));
  }

  function renderPane() {
    const d = st.detail;
    const pane = $('#pane');
    if (!pane || !d || d.member.id !== st.here) return;
    const m = d.member;
    if (pane.dataset.id !== m.id) {
      pane.dataset.id = m.id;
      const input = el('textarea', { rows: 2, placeholder: `Write to ${m.name}`, 'aria-label': `Write to ${m.name}` });
      input.value = st.drafts[m.id] || '';
      const send = async () => {
        const text = input.value.trim();
        if (!text) return;
        input.value = ''; st.drafts[m.id] = '';
        try { await api('POST', `/api/team/${m.id}/messages`, { text }); await load(m.id); } catch (e) { input.value = text; st.drafts[m.id] = text; alert(e.message); }
      };
      input.addEventListener('input', () => { st.drafts[m.id] = input.value; });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });
      pane.replaceChildren(el('div', { class: 'head' }), el('div', { id: 'log', 'aria-live': 'polite' }),
        el('div', { class: 'compose' }, input, el('button', { class: 'primary', title: 'Ctrl/⌘ + Enter', onclick: send }, 'Send')));
    }
    const act = (what) => async (ev) => { ev.target.disabled = true; try { await api('POST', `/api/team/${m.id}/${what}`, {}); } catch (e) { alert(e.message); } ev.target.disabled = false; load(m.id); };
    const spent = `$${m.spentToday.toFixed(2)} today`;
    put(pane.querySelector('.head'), [m.name, m.status, m.background.length, m.repos, spent, m.trouble], () => [el('div', { class: 'who' }, el('strong', {}, m.name), ' ',
      el('span', { class: 'sub' }, [STATUS[m.status], m.background.length ? `${m.background.length} in the background` : '', m.repos.join(', '), spent].filter(Boolean).join(' · ')),
      m.trouble ? el('div', { class: 'trouble' }, m.trouble) : null),
    ...(m.status === 'working' ? [el('button', { onclick: act('interrupt') }, 'Stop')] : []),
    ...(m.status !== 'offline' ? [el('button', { title: 'Conversation, memory and reminders are kept', onclick: act('restart') }, 'Restart')] : [])]);
    pane.querySelector('.compose textarea').placeholder = `Write to ${m.name}`; // they may have been given a name
    const log = $('#log');
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80 || log.dataset.id !== m.mark;
    if (log.dataset.id !== m.mark) { log.dataset.id = m.mark; // someone else, perhaps under the same id
      log.last = 0; log.replaceChildren(el('div', { class: 'doing' })); }
    const now = log.lastElementChild; // what they are doing stays last
    const fresh = d.log.filter((e) => e.seq > log.last);
    for (const e of fresh) { now.before(entry(e)); log.last = e.seq; }
    if (!d.log.length && !log.querySelector('.hello')) {
      now.before(el('div', { class: 'note hello' }, m.lead
        ? `This is the lead of your team, here for you. Say what you need, in your own words and language: work on a repository, a question, or a new colleague ("bring in someone to review code"). Give them a name if you like.`
        : 'Nothing said yet.'));
    } else if (d.log.length && log.querySelector('.hello')) log.querySelector('.hello').remove();
    const doing = [];
    if (m.status === 'working' || m.status === 'background') doing.push(...d.activity.slice(-6).map((a) => (a.kind === 'tool' ? el('div', {}, a.sub ? '  ↳ ' : '', el('span', { class: 'tool' }, a.tool), ` ${a.detail}`) : el('div', {}, a.text))));
    doing.push(...m.background.map((b) => el('div', {}, `In the background: ${b}`)));
    now.hidden = !doing.length;
    put(now, [m.status, m.background, d.activity.slice(-6)], () => doing);
    if (atEnd) log.scrollTop = log.scrollHeight;
  }

  async function load(id) {
    const d = await api('GET', `/api/team/${id}`);
    if (st.here === id) { st.detail = d; render(); }
  }
  async function open(id) {
    st.here = id;
    history.replaceState(null, '', `#${id}`);
    await load(id);
  }
  async function refresh() {
    st.team = await api('GET', '/api/team');
    const ids = st.team.members.map((m) => m.id);
    if (!ids.includes(st.here)) st.here = ids.includes(location.hash.slice(1)) ? location.hash.slice(1) : ids[0] || null;
    if (!st.here) { render(); return; }
    render();
    await load(st.here); // drops the answer if another one was opened meanwhile
  }

  let timer = null;
  const soon = () => { if (!timer) timer = setTimeout(() => { timer = null; refresh().catch(() => {}); }, 400); };
  const es = new EventSource('/api/team/stream');
  es.addEventListener('change', soon);
  es.addEventListener('activity', soon);
  es.addEventListener('open', soon);
  refresh().catch((e) => { $('#main').textContent = e.message; });
}());
