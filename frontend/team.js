// The team: you are with one of them, see what they are doing, and talk.
// Plain DOM; everything from the server is put in as text (team-text.js).
(function () {
  const $ = (s) => document.querySelector(s);
  const { el, inline, markdown, options } = window.Text;
  const { COLOURS, cast, make, mood, look } = window.Figures;
  const zh = /^zh/i.test(navigator.language || '');
  const t = (en, cn) => (zh ? cn : en);
  // A Latin name in a Chinese sentence stands a little apart.
  const cn = (name) => (/^[\x20-\x7e]+$/.test(name) ? ` ${name} ` : name);
  document.documentElement.lang = zh ? 'zh-CN' : 'en';

  const st = { team: null, here: null, detail: null, drafts: {}, colours: {}, faces: new Map() };
  // What you have read of each, on this device.
  let first = false; // this device has not been here before: nothing is "new" yet
  const seen = (() => { try { const s = JSON.parse(localStorage.getItem('ragent.seen')); if (s) return s; } catch (_) { /* none */ } first = true; return {}; })();
  const keep = () => { try { localStorage.setItem('ragent.seen', JSON.stringify(seen)); } catch (_) { /* private mode */ } };
  const saw = (m, seq) => {
    if (document.hidden || seen[m.mark] >= seq) return;
    seen[m.mark] = seq;
    keep();
  };

  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  let oopsTimer = null;
  function oops(e) {
    $('#oops').textContent = t(`That did not work: ${e.message}`, `没成功：${e.message}`);
    $('#oops').hidden = false;
    clearTimeout(oopsTimer);
    oopsTimer = setTimeout(() => { $('#oops').hidden = true; }, 8000);
  }
  // Rebuild a part only when what it shows is different.
  function put(node, shows, build) {
    const key = JSON.stringify(shows);
    if (node.shows === key) return;
    node.shows = key;
    node.replaceChildren(...build());
  }

  // ── in words ────────────────────────────────────────────────────────────
  const DOING = {
    Read: ['Reading', '在看'], Edit: ['Changing', '在改'], Write: ['Writing', '在写'], NotebookEdit: ['Changing', '在改'],
    Grep: ['Looking for', '在找'], Glob: ['Looking for', '在找'], WebFetch: ['Reading', '在读'], WebSearch: ['Looking up', '在查'],
    Agent: ['Handing over', '分出去做'], Task: ['Handing over', '分出去做'], CronCreate: ['Setting a reminder', '在设提醒'], ScheduleWakeup: ['Setting a reminder', '在设提醒'],
    ListAgents: ['Seeing who is here', '看看谁在'], SendMessage: ['Talking to a colleague', '在和同事说话'], ToolSearch: ['Getting tools ready', '在准备工具'], Skill: ['Looking up how', '在看做法'],
  };
  const ALONE = ['CronCreate', 'ScheduleWakeup', 'ListAgents', 'SendMessage', 'ToolSearch', 'Skill'];
  function words(a) {
    if (!a) return '';
    if (a.kind !== 'tool') return options(a.text).text.replace(/[`*#]/g, '').replace(/\s+/g, ' ');
    const w = DOING[a.tool];
    if (!w) return a.tool === 'Bash' ? a.detail : `${a.tool.replace(/^mcp__/, '').replace(/__/g, ' · ')} ${a.detail}`;
    if (ALONE.includes(a.tool)) return t(...w);
    const what = /^(Read|Edit|Write|NotebookEdit)$/.test(a.tool) ? a.detail.split('/').pop() : a.detail;
    return `${t(...w)} ${what}`;
  }
  const asks = (m) => !!(m.latest && m.latest.asks) && m.status !== 'working';
  function state(m) {
    if (['key', 'none'].includes(st.team.login.account) && !(m.lead && st.team.login.account === 'key')) return t('Waiting for you to log in', '等你登录');
    if (m.status === 'offline') return t('Away', '不在');
    if (m.status === 'restarting') return t('On the way back', '正在回来');
    if (m.status === 'working') return t('Working', '正在忙');
    if (asks(m)) return t('Waiting for your answer', '等你拿主意');
    if (m.status === 'background') return t('Here, with work going on', '在，手上还有活在跑');
    return t('Here', '在');
  }
  const feels = (m) => (m.status === 'offline' || m.status === 'restarting' || /^(Waiting for you to log in|等你登录)$/.test(state(m)) ? 'away' : m.status === 'working' ? 'working' : asks(m) ? 'asks' : m.status === 'background' ? 'background' : 'idle');
  const news = (m) => !!(m.latest && m.latest.kind !== 'operator' && m.mark in seen && m.latest.seq > seen[m.mark]);
  function clock(ts) {
    const d = new Date(ts);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
  }

  // ── the stage ───────────────────────────────────────────────────────────
  let figure = null;
  function renderStage(m) {
    const c = COLOURS[st.colours[m.id]];
    const root = document.documentElement.style;
    root.setProperty('--field', c.field);
    root.setProperty('--on', c.ink);
    $('meta[name=theme-color]').content = c.field;
    if (!figure) { figure = make(st.colours[m.id]); $('#figure').replaceChildren(figure.svg); }
    if (figure.kind !== st.colours[m.id]) figure.dress(st.colours[m.id]);
    mood(figure, feels(m));
    $('#name').textContent = m.name;
    $('#name').classList.toggle('long', [...m.name].reduce((n, ch) => n + (ch > '\u2e80' ? 2 : 1), 0) > 9);
    const waiting = m.status === 'working' && m.waiting > 1 ? t(`, ${m.waiting - 1} more from you to come to`, `，还有 ${m.waiting - 1} 条等着看`) : '';
    put($('#state'), [state(m), waiting, m.trouble, m.repos], () => [state(m) + waiting, !waiting && m.repos.length ? ` · ${m.repos.join(', ')}` : '', m.trouble ? el('span', { class: 'trouble' }, m.trouble) : '']);
  }
  // What they are doing, line by line; a line that stays is not redrawn.
  function renderTrace(d) {
    const m = d.member;
    const said = (x) => d.log.slice(-6).some((e) => e.kind === 'said' && e.text.startsWith(x)); // it stands on the right already
    const lines = m.status === 'working' ? d.activity.filter((a) => a.kind === 'tool' || !said(a.text)).slice(-5).map((a) => [words(a), a.sub]) : m.background.slice(-3).map((b) => [b, false]);
    const box = $('#trace');
    const had = [...box.children].map((li) => li.textContent);
    let from = 0; // how many of the old lines have scrolled out
    while (from < had.length && !had.slice(from).every((x, i) => lines[i] && x === lines[i][0])) from++;
    for (let i = 0; i < from; i++) box.firstChild.remove();
    for (const [text, sub] of lines.slice(had.length - from)) box.append(el('li', { class: sub ? 'sub' : null }, text));
  }

  function renderPeople() {
    const { members } = st.team;
    const nav = $('#people');
    const others = members.filter((m) => m.id !== st.here);
    for (const [id, f] of st.faces) if (!members.some((m) => m.id === id)) { f.drop(); st.faces.delete(id); }
    put(nav, [st.here, others.map((m) => [m.id, m.name, st.colours[m.id], state(m), news(m), m.doing && words(m.doing)])], () => [
      ...others.map((m) => {
        const kind = st.colours[m.id];
        if (!st.faces.has(m.id)) st.faces.set(m.id, make(kind));
        const f = st.faces.get(m.id);
        if (f.kind !== kind) f.dress(kind);
        const sub = m.doing && m.status === 'working' ? words(m.doing) : state(m);
        return el('button', { class: 'person', title: sub, onclick: () => open(m.id) }, el('span', { class: 'face', style: `background:${COLOURS[kind].field}` }, f.svg),
          el('span', { style: 'display:block' }, el('b', {}, m.name), el('span', { class: 'sub' }, sub)), news(m) ? el('span', { class: 'new' }, asks(m) ? '?' : t('new', '新')) : null);
      }),
      // Someone new comes the way everything here happens: by saying so.
      el('button', { class: 'person add', onclick: () => ask(t('Bring in a colleague to ', '帮我请一位同事，负责'), true) }, el('span', { class: 'face' }, '+'), el('span', { style: 'display:block' }, el('b', {}, t('Someone new', '招同事')), el('span', { class: 'sub' }, t('just say who', '说一声就行')))),
    ]);
    for (const m of others) mood(st.faces.get(m.id), feels(m));
  }

  function renderMenu(m) {
    const act = (what) => async () => { $('#menu').open = false; try { await api('POST', `/api/team/${m.id}/${what}`, {}); } catch (e) { oops(e); } };
    put($('#menu .sheet'), [m.id, m.name, m.status === 'offline', m.spentToday], () => [
      el('button', { type: 'button', onclick: act('restart'), disabled: m.status === 'offline' }, t(`Restart ${m.name}`, `让${cn(m.name)}重新上线`), el('small', {}, t('Conversation, memory and reminders are kept', '对话、记忆和提醒都保留'))),
      el('a', { href: '/terminal' }, t('Terminal', '终端')),
      el('a', { href: '/conversations.html' }, t('Older conversations', '以前的对话')),
      el('small', { style: 'padding:10px 14px' }, t(`${m.name} has spent $${m.spentToday.toFixed(2)} today`, `${m.name}今天花了 $${m.spentToday.toFixed(2)}`)),
    ]);
  }

  // Not logged in: nobody here can think yet. The link opens at Anthropic;
  // the code from there comes back here.
  function loginPart(l) {
    const say = async (body, btn) => {
      btn.disabled = true;
      try { st.team.login = await api('POST', '/api/login', body); } catch (e) { oops(e); }
      btn.disabled = false;
      render();
    };
    const trouble = l.error ? el('p', { class: 'trouble' }, l.error) : '';
    if (!l.url) {
      const go = el('button', { class: 'solid', type: 'button', onclick: () => say({}, go) }, t('Log in to Claude', '登录 Claude'));
      return [el('h2', {}, t('First, log in to Claude', '先登录 Claude')),
        el('p', {}, l.account === 'key' ? t('Until then the lead answers on your API key, and starts nothing. After it, everyone gets to work and the key is left alone.', '登录前，主 Agent 用你的 API key 回应你，但不会开工。登录后大家都开始干活，也不再用这个 key。')
          : t('Your lead is here, but cannot think without it. Once is enough. What you say meanwhile is kept.', '主 Agent 已经在了，登录后才能思考。只需要一次，这期间你说的话都会留着。')), go, trouble];
    }
    const input = el('input', { placeholder: t('Paste the code here', '把授权码贴在这里'), 'aria-label': t('Code', '授权码'), autocomplete: 'off' });
    const go = el('button', { class: 'solid', type: 'submit' }, t('Done', '完成'));
    return [el('h2', {}, t('Sign in, then bring back the code', '授权后，把授权码带回来')), el('p', {}, t('The page opens at Anthropic and shows a code at the end.', '页面在 Anthropic 打开，最后会显示一串授权码。')),
      el('a', { class: 'solid', href: l.url, target: '_blank', rel: 'noopener' }, t('Open the sign-in page', '打开授权页面')),
      el('form', { onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) say({ code: input.value }, go); } }, input, go), trouble];
  }

  // ── the talk ────────────────────────────────────────────────────────────
  // What went on beside you, folded away: between colleagues, and from GitHub.
  function aside(log, e) {
    let box = log.lastElementChild;
    if (!box || !box.matches('.aside')) {
      box = el('details', { class: 'aside' }, el('summary', {}));
      box.peers = new Map(); box.github = 0;
      log.append(box);
    }
    if (e.kind === 'peer') box.peers.set(e.to, (box.peers.get(e.to) || 0) + 1); else box.github++;
    box.append(el('div', {}, el('b', {}, e.kind === 'peer' ? t(`To ${e.to}`, `对${cn(e.to)}说`) : 'GitHub'), ` ${clock(e.ts)}\n`, inline(e.text)));
    box.firstChild.textContent = [...[...box.peers].map(([to, n]) => t(`Talked to ${to}${n > 1 ? ` ${n} times` : ''}`, `和${cn(to)}说了${n > 1 ? ` ${n} 次` : '一声'}`)),
      box.github ? t(`${box.github} from GitHub`, `GitHub 来了 ${box.github} 条消息`) : ''].filter(Boolean).join(t(', ', '，'));
  }
  function append(log, e) {
    if (e.kind === 'peer' || e.kind === 'github') { aside(log, e); return; }
    const { text, choices } = e.kind === 'said' ? options(e.text) : { text: e.text, choices: [] };
    // Answered, or asked anew. Whatever else is said, the question stays open.
    if (e.kind === 'operator' || choices.length) for (const c of log.querySelectorAll('.choices')) c.remove();
    const when = el('div', { class: 'when' }, clock(e.ts));
    if (e.kind !== 'said') { log.append(el('div', { class: `msg ${e.kind}${e.text.length > 90 || e.text.includes('\n') ? ' long' : ''}` }, inline(e.text), when)); return; }
    log.append(el('div', { class: 'msg said' }, markdown(text), when));
    if (choices.length) log.append(el('div', { class: 'choices' }, choices.map((c) => el('button', { type: 'button', onclick: () => send(c) }, c))));
  }
  function renderTalk(d) {
    const m = d.member;
    const log = $('#log');
    const scroll = $('#scroll');
    const other = log.dataset.id !== m.mark; // someone else, perhaps under the same id
    const atEnd = other || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
    if (other) { log.dataset.id = m.mark; log.last = 0; log.replaceChildren(); }
    if (!d.log.length) {
      put(log, ['hello', m.id, m.name, m.lead], () => [el('div', { class: 'hello' }, el('h2', {}, m.lead ? t('Say what you want done.', '想做什么，直接说。') : t(`${m.name} has not said anything yet.`, `${m.name}还没说过话。`)),
        ...(m.lead ? [[t('You look after the repository owner/name from now on', '以后 owner/name 这个仓库归你负责'), true], [t('Bring in a colleague who reviews code', '帮我请一位负责 code review 的同事'), false], [t('From now on your name is ', '以后你就叫'), true]]
          .map(([s, more]) => el('button', { type: 'button', onclick: () => ask(s, more) }, s + (more && !/(on|负责)$/.test(s) ? '…' : ''))) : []))]);
      return;
    }
    if (log.shows) { log.shows = null; log.replaceChildren(); }
    const mark = seen[m.mark];
    for (const e of d.log.filter((x) => x.seq > log.last)) {
      if (other && mark && e.seq > mark && e.kind !== 'operator' && !log.querySelector('.since') && log.childElementCount) log.append(el('div', { class: 'since' }, t('Since you were last here', '你不在的时候')));
      append(log, e);
      log.last = e.seq;
    }
    saw(m, d.log[d.log.length - 1].seq);
    if (atEnd) scroll.scrollTop = scroll.scrollHeight;
  }

  function render() {
    const { team, detail: d } = st;
    if (!team) return;
    st.colours = cast(team.members);
    $('#spend').textContent = `$${team.spentToday.toFixed(2)}${team.budget ? ` / ${team.budget}` : ''}`;
    $('#spend').title = t('Spent today, of the daily budget', '今天花的，和每天的上限');
    const login = $('#login');
    login.hidden = !['key', 'none'].includes(team.login.account);
    if (!login.hidden) put(login, team.login, () => loginPart(team.login));
    const m = team.members.find((x) => x.id === st.here);
    $('#say').disabled = !m;
    if (!m) { $('#name').textContent = 'Ragent'; $('#state').textContent = t('Nobody is here (RAGENT_TEAM=0).', '这里没有人（RAGENT_TEAM=0）。'); return; }
    if (d && d.member.id === m.id) { renderTalk(d); renderTrace(d); } // first: what you see now is no longer new
    renderStage(m);
    renderPeople();
    renderMenu(m);
    $('#stop').hidden = m.status !== 'working';
    $('#say').placeholder = t(`Tell ${m.name}…`, `对${cn(m.name)}说…`);
    $('#say').setAttribute('aria-label', $('#say').placeholder);
    const need = team.members.filter((x) => asks(x) || news(x));
    document.title = need.length ? `(${need.length}) ${need[0].name}${asks(need[0]) ? t(' is waiting for you', '在等你') : t(' has news', '有新消息')}` : `${m.name} · Ragent`;
  }

  // ── saying something ────────────────────────────────────────────────────
  const say = $('#say');
  const grow = () => { say.style.height = 'auto'; say.style.height = `${say.scrollHeight}px`; };
  const type = (text) => { say.value = text; st.drafts[st.here] = text; grow(); mention(); };
  // Words to start from; `more`: they are to be finished first.
  async function ask(text, more) {
    const lead = st.team.members.find((m) => m.lead);
    if (lead && lead.id !== st.here) await open(lead.id);
    if (!more) { send(text); return; }
    type(text);
    say.focus();
    const at = text.indexOf('owner/name');
    if (at >= 0) say.setSelectionRange(at, at + 10); else say.setSelectionRange(text.length, text.length);
  }
  // "@name …" goes to them, wherever you are.
  function addressed(text) {
    if (text[0] !== '@') return null;
    const m = [...st.team.members].sort((a, b) => b.name.length - a.name.length).find((x) => text.slice(1).toLowerCase().startsWith(x.name.toLowerCase()));
    return m ? { m, text: text.slice(1 + m.name.length).replace(/^[\s,，:：]+/, '') } : null;
  }
  function mention() {
    const box = $('#mention');
    const part = /^@(\S*)$/.exec(say.value);
    const who = part && st.team ? st.team.members.filter((m) => m.id !== st.here && m.name.toLowerCase().startsWith(part[1].toLowerCase())) : [];
    box.hidden = !who.length;
    box.replaceChildren(...who.map((m) => { const c = COLOURS[st.colours[m.id]]; return el('button', { type: 'button', style: `background:${c.field};color:${c.ink}`, onclick: () => { type(`@${m.name} `); say.focus(); } }, m.name); }));
  }
  async function send(words_) {
    const from = st.here;
    let text = (words_ === undefined ? say.value : words_).trim();
    if (!text || !from) return;
    const to = words_ === undefined ? addressed(text) : null;
    const id = to ? to.m.id : from;
    if (to) { if (!to.text) { type(''); open(id); return; } text = to.text; }
    if (words_ === undefined) type('');
    for (const b of document.querySelectorAll('.choices button')) b.disabled = true;
    try {
      await api('POST', `/api/team/${id}/messages`, { text });
      if (id !== st.here) await open(id); else await load(id);
      $('#scroll').scrollTop = $('#scroll').scrollHeight;
    } catch (e) {
      for (const b of document.querySelectorAll('.choices button')) b.disabled = false;
      if (words_ === undefined && st.here === from && !say.value) type(to ? `@${to.m.name} ${text}` : text);
      oops(e);
    }
  }
  $('.compose').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  say.addEventListener('input', () => { st.drafts[st.here] = say.value; grow(); mention(); look(0.9, 0.5); });
  say.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // choosing a word in an input method
    if (e.key === 'Tab' && !$('#mention').hidden) { e.preventDefault(); $('#mention button').click(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); send(); }
  });
  $('#stop').textContent = t('Stop', '停一下');
  $('#stop').addEventListener('click', async () => { try { await api('POST', `/api/team/${st.here}/interrupt`, {}); } catch (e) { oops(e); } });
  $('#send').setAttribute('aria-label', t('Send', '发送'));
  $('#hint').textContent = t('Enter sends, Shift + Enter for a new line, @ for someone else', 'Enter 发送，Shift + Enter 换行，@ 找别的同事');
  addEventListener('pointermove', (e) => look((e.clientX / innerWidth) * 2 - 0.8, (e.clientY / innerHeight) * 2 - 0.9), { passive: true });
  document.addEventListener('click', (e) => { if (!$('#menu').contains(e.target)) $('#menu').open = false; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#menu').open = false; });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) soon(); });

  // ── keeping up ──────────────────────────────────────────────────────────
  async function load(id) {
    const d = await api('GET', `/api/team/${id}`);
    if (st.here !== id) return;
    st.detail = d;
    const i = st.team.members.findIndex((m) => m.id === id);
    if (i >= 0) st.team.members[i] = d.member;
    render();
  }
  async function open(id) {
    st.here = id;
    history.replaceState(null, '', `#${id}`);
    await load(id).catch(oops);
    if (st.here === id) { type(st.drafts[id] || ''); if (!matchMedia('(pointer: coarse)').matches) say.focus(); }
  }
  async function refresh() {
    st.team = await api('GET', '/api/team');
    const ids = st.team.members.map((m) => m.id);
    for (const m of st.team.members) if (!(m.mark in seen)) seen[m.mark] = first && m.latest ? m.latest.seq : 0; // someone who came later: all they say is news
    if (first) keep();
    first = false;
    if (!ids.includes(st.here)) st.here = ids.includes(location.hash.slice(1)) ? location.hash.slice(1) : ids[0] || null;
    if (!st.here) { render(); return; }
    await load(st.here); // drops the answer if another one was opened meanwhile
  }
  let timer = null;
  function soon() { if (!timer) timer = setTimeout(() => { timer = null; refresh().catch(() => {}); }, 300); }
  const es = new EventSource('/api/team/stream');
  es.addEventListener('change', soon);
  es.addEventListener('activity', soon);
  es.addEventListener('open', soon);
  refresh().then(() => { if (!matchMedia('(pointer: coarse)').matches) say.focus(); }).catch(oops);
}());
