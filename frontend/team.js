// You and the lead. When there is nothing to say, only they are here; when
// they have something to say, it comes in beside them, and it goes when you
// answer. Plain DOM; everything from the server is put in as text.
(function () {
  const $ = (s) => document.querySelector(s);
  const { el, inline, markdown } = window.Text;
  const { figure, mood, look } = window.Figure;
  const zh = /^zh/i.test(navigator.language || '');
  const t = (en, cn) => (zh ? cn : en);
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  // A Latin name in a Chinese sentence stands a little apart.
  const cn = (name) => (/^[\x20-\x7e]+$/.test(name) ? ` ${name} ` : name);
  const touch = matchMedia('(pointer: coarse)');

  const st = { team: null, lead: null, words: [], back: false, turn: 0, stopped: null, waiting: 0, sent: null }; // back: you asked to see the last words again
  // Up to where you have put away what was said, on this device.
  const read = (() => { try { return JSON.parse(localStorage.getItem('ragent.read')) || {}; } catch (_) { return {}; } })();
  const putAway = () => {
    if (st.words.length) read[st.lead.mark] = st.words[st.words.length - 1].seq;
    st.back = false;
    try { localStorage.setItem('ragent.read', JSON.stringify(read)); } catch (_) { /* private mode */ }
  };

  async function api(method, url, body) {
    const r = await fetch(url, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }
  let oopsTimer = null;
  function tell(text) {
    $('#oops').textContent = text;
    $('#oops').hidden = false;
    clearTimeout(oopsTimer);
    oopsTimer = setTimeout(() => { $('#oops').hidden = true; }, 10000);
  }
  const oops = (e) => tell(t(`That did not work: ${e.message}`, `没成功：${e.message}`));
  // Rebuild a part only when what it shows is different.
  function put(node, shows, build) {
    const key = JSON.stringify(shows);
    if (node.shows === key) return false;
    node.shows = key;
    node.replaceChildren(...build());
    return true;
  }
  function clock(ts) {
    const d = new Date(ts);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
  }

  // ── logging in to Claude ────────────────────────────────────────────────
  // The link opens at Anthropic; the code from there comes back here.
  const loggedOut = () => ['key', 'none'].includes(st.team.login.account);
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
        el('p', {}, l.account === 'key' ? t('Until then you get answers on your API key, and nothing is started. After it, work begins and the key is left alone.', '登录前，我用你的 API key 回应你，但不会开工。登录后开始干活，也不再用这个 key。')
          : t('I am here, but cannot think without it. Once is enough. What you say meanwhile is kept.', '我已经在了，但登录后才能思考。只需要一次，这期间你说的话都会留着。')), go, trouble];
    }
    const input = el('input', { placeholder: t('Paste the code here', '把授权码贴在这里'), 'aria-label': t('Code', '授权码'), autocomplete: 'off' });
    const go = el('button', { class: 'solid', type: 'submit' }, t('Done', '完成'));
    return [el('h2', {}, t('Sign in, then bring back the code', '授权后，把授权码带回来')), el('p', {}, t('The page opens at Anthropic and shows a code at the end.', '页面在 Anthropic 打开，最后会显示一串授权码。')),
      el('a', { class: 'solid', href: l.url, target: '_blank', rel: 'noopener' }, t('Open the sign-in page', '打开授权页面')),
      el('form', { onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) say({ code: input.value }, go); } }, input, go), trouble];
  }

  // ── now ─────────────────────────────────────────────────────────────────
  // What you sent along, by its own name.
  const plain = (text) => text.replace(/^inbox\/[\d-]{10}-[0-9a-f]{6}-/gm, '');
  const word = (e) => el('div', { class: `msg ${e.kind}` }, e.kind === 'said' ? markdown(e.text) : inline(plain(e.text)), el('div', { class: 'when' }, clock(e.ts)));
  // Their words since you last spoke or put them away, and yours they answer.
  function current() {
    const mine = st.words.reduce((n, e) => (e.kind === 'operator' ? e.seq : n), 0);
    // What reached here only after you had written is still new to you.
    const from = st.sent && st.sent.seq === mine ? Math.min(mine, st.sent.upto + 1) : mine;
    const now = st.words.filter((e) => e.seq >= Math.max(from, (read[st.lead.mark] || 0) + 1));
    return loggedOut() || now.some((e) => e.kind !== 'operator') ? now : [];
  }
  function state(m) {
    if (loggedOut() && st.team.login.account === 'none') return t('Waiting for you to log in', '等你登录');
    return { offline: t('Away', '不在'), restarting: t('On the way back', '正在回来'), working: t('Working', '正在忙'), background: t('Here, with work going on', '在，手上有活在做') }[m.status] || t('Here', '在');
  }

  function render() {
    const { team, lead: m } = st;
    if (!team) return;
    $('#say').disabled = !m;
    if (!m) { $('#name').textContent = 'Ragent'; $('#state').textContent = t('Nobody is here (RAGENT_TEAM=0).', '这里没有人（RAGENT_TEAM=0）。'); return; }
    const now = current();
    const login = loggedOut();
    const open = login || st.back || now.length > 0;
    const last = st.words[st.words.length - 1];

    mood(m.status === 'offline' || m.status === 'restarting' || (login && team.login.account === 'none') ? 'away' : m.status);
    $('#name').textContent = m.name;
    $('#name').classList.toggle('long', [...m.name].reduce((n, ch) => n + (ch > '\u2e80' ? 2 : 1), 0) > 9);
    put($('#state'), [state(m), m.trouble], () => [state(m), m.trouble ? el('span', { class: 'trouble' }, m.trouble) : '']);
    $('#mine').textContent = !open && last && last.kind === 'operator' ? `“${plain(last.text)}”` : '';
    const heard = st.words.reduce((n, e) => (e.kind === 'operator' ? n : e.seq), 0);
    if (st.stopped && (m.status !== 'working' || heard > st.stopped.seq)) st.stopped = null; // it did stop
    if (!['idle', 'background'].includes(m.status) || !m.waiting || m.trouble || login) st.waiting = 0;
    else if (!st.waiting) { st.waiting = Date.now(); setTimeout(render, 15100); }
    $('#stop').hidden = m.status !== 'working' && !stuck();
    $('#stop').textContent = stuck() ? t('Restart', '重新上线') : t('Stop', '停一下');
    $('#say').placeholder = t(`Tell ${m.name}…`, `对${cn(m.name)}说…`).trim();
    $('#say').setAttribute('aria-label', $('#say').placeholder);
    $('#figure').setAttribute('aria-label', open ? t('Put the words away', '把话收起来') : t('What was said last', '看看最后说了什么'));
    $('#figure').disabled = login || !last;
    const says = now.filter((e) => e.kind !== 'operator').pop();
    document.title = says ? `${m.name}${t(': ', '：')}${says.text.replace(/[#*`|>\n]+/g, ' ').trim().slice(0, 60)}` : m.name;

    const asked = login && $('#login').hidden; // only now
    $('#login').hidden = !login;
    if (login) put($('#login'), team.login, () => loginPart(team.login));
    const paper = $('#paper');
    const from = now.length ? now[0].seq : Infinity;
    const turn = ++st.turn;
    const show = () => {
      if (turn !== st.turn) return; // it waited, and things have moved on
      const was = $('#log').from;
      const atEnd = paper.scrollHeight - paper.scrollTop - paper.clientHeight < 80;
      $('#app').classList.toggle('open', open);
      if (!open) return;
      const older = put($('#before'), [m.mark, from, from === Infinity && last && last.seq, login], () => (login ? [] : st.words.filter((e) => e.seq < from).map(word)));
      const more = put($('#log'), [m.mark, now.map((e) => e.seq), login], () => (now.length ? [...now.map(word), login ? '' : el('button', { type: 'button', id: 'away', onclick: () => { putAway(); render(); } }, t('Got it', '知道了'))] : []));
      $('#log').from = from;
      if (asked) paper.scrollTop = 0;
      else if (was !== from || older) paper.scrollTop = now.length ? $('#log').offsetTop - paper.offsetTop : paper.scrollHeight; // what is new starts at the top
      else if (more && atEnd) paper.scrollTop = paper.scrollHeight;
    };
    const turned = $('#app').classList.contains('open') !== open;
    if (turned && st.shown && document.startViewTransition && !document.hidden) document.startViewTransition(show); else show();
    st.shown = true;
  }

  // ── saying something ────────────────────────────────────────────────────
  const say = $('#say');
  const grow = () => { say.style.height = 'auto'; say.style.height = `${say.scrollHeight}px`; };
  // Files to go with it. A picture only this browser can read (a phone's HEIC)
  // goes as a JPEG.
  let along = [];
  let sending = false;
  async function readable(file) {
    if (!/^image\//.test(file.type) || /png|jpeg|gif|webp|svg/.test(file.type)) return file;
    try {
      const picture = await createImageBitmap(file);
      const c = el('canvas', { width: picture.width, height: picture.height });
      c.getContext('2d').drawImage(picture, 0, 0);
      const blob = await new Promise((r) => { c.toBlob(r, 'image/jpeg', 0.9); });
      return blob ? new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
    } catch (_) { return file; }
  }
  function attach(files) {
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) tell(t(`${file.name} is larger than 25 MB.`, `${file.name} 超过了 25 MB。`));
      else if (file.size) along.push({ file, url: /^image\/(?!svg)/.test(file.type) ? URL.createObjectURL(file) : '' });
    }
    showAlong();
  }
  function showAlong() {
    $('#along').replaceChildren(...along.map((a) => el('li', {}, el('button', { type: 'button', disabled: sending, 'aria-label': t(`Take away ${a.file.name}`, `去掉 ${a.file.name}`), onclick: () => { along = along.filter((x) => x !== a); showAlong(); say.focus(); } },
      a.url ? el('img', { src: a.url, alt: '' }) : '', el('span', {}, a.file.name), '×'))));
    $('#send').disabled = sending;
  }
  async function upload(a) {
    const file = await readable(a.file);
    const r = await fetch(`/api/team/${st.lead.id}/files?name=${encodeURIComponent(file.name)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    a.sent = j.file;
  }
  async function send() {
    let text = say.value.trim();
    if ((!text && !along.length) || !st.lead || sending) return;
    const upto = st.words.length ? st.words[st.words.length - 1].seq : 0; // what you could have seen
    if (along.length) {
      sending = true; showAlong();
      try { for (const a of along) if (!a.sent) await upload(a); } catch (e) { oops(e); return; } finally { sending = false; showAlong(); }
      text = say.value.trim(); // with what was typed meanwhile
    }
    const files = along;
    along = []; showAlong();
    say.value = ''; grow();
    try {
      const { member } = await api('POST', `/api/team/${st.lead.id}/messages`, { text: [text, files.map((a) => a.sent).join('\n')].filter(Boolean).join('\n\n') });
      for (const a of files) if (a.url) URL.revokeObjectURL(a.url);
      st.sent = { seq: member.seq, upto };
      st.back = false;
    } catch (e) {
      say.value = [text, say.value].filter(Boolean).join('\n'); // with what was typed since
      grow();
      along = [...files, ...along]; showAlong();
      oops(e);
      return;
    }
    await refresh().catch(soon);
  }
  $('.compose').addEventListener('submit', (e) => { e.preventDefault(); send(); });
  $('#add').setAttribute('aria-label', t('Add a picture or a file', '加图片或文件'));
  $('#add').addEventListener('click', () => $('#pick').click());
  $('#pick').addEventListener('change', (e) => { attach([...e.target.files]); e.target.value = ''; say.focus(); });
  // (Text copied from a document brings a picture of itself: the text is meant.
  // A file copied on a Mac brings its name as text: the file is.)
  document.addEventListener('paste', (e) => {
    const files = [...e.clipboardData.files];
    const text = e.clipboardData.getData('text/plain').trim();
    if (!files.length || (text && !text.split(/[\r\n]+/).every((l) => files.some((f) => l.endsWith(f.name))))) return;
    e.preventDefault(); attach(files);
  });
  const dragged = (e) => [...e.dataTransfer.types].includes('Files');
  addEventListener('dragover', (e) => { if (dragged(e)) { e.preventDefault(); $('#app').classList.add('drop'); } });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('#app').classList.remove('drop'); });
  addEventListener('drop', (e) => { $('#app').classList.remove('drop'); if (dragged(e)) { e.preventDefault(); attach([...e.dataTransfer.files]); } });
  say.addEventListener('input', () => { grow(); look(0, 0.9); });
  say.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // choosing a word in an input method
    if (e.key === 'Enter' && !e.shiftKey && !touch.matches) { e.preventDefault(); send(); }
  });
  // Asked to stop and still at it, does not take what it is given, or cannot
  // come back: the way out is a restart.
  const stuck = () => (st.stopped && Date.now() - st.stopped.at > 6000) || (st.waiting && Date.now() - st.waiting > 15000) || (st.lead.status === 'restarting' && !!st.lead.trouble);
  $('#stop').addEventListener('click', async () => {
    const what = stuck() ? 'restart' : 'interrupt';
    if (what === 'interrupt') { st.stopped = { at: Date.now(), seq: st.words.length ? st.words[st.words.length - 1].seq : 0 }; setTimeout(render, 6100); } else { st.stopped = null; st.waiting = 0; }
    try { await api('POST', `/api/team/${st.lead.id}/${what}`, {}); } catch (e) { oops(e); }
  });
  $('#send').setAttribute('aria-label', t('Send', '发送'));
  $('#terminal').textContent = t('Terminal', '终端');
  $('#figure').append(figure);
  $('#figure').addEventListener('click', () => { if ($('#app').classList.contains('open')) putAway(); else st.back = true; render(); });
  addEventListener('pointermove', (e) => look((e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 0.9), { passive: true });

  // ── being found when the page is closed ─────────────────────────────────
  async function bell() {
    const b = $('#bell');
    b.textContent = t('Let me reach you', '让我能找到你');
    if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
      if (!/iPhone|iPad/.test(navigator.userAgent) || navigator.standalone) return; // not in this browser
      b.hidden = false;
      b.onclick = () => tell(t('On an iPhone, add this page to the Home Screen first (Share, then Add to Home Screen), and open it from there.', 'iPhone 要先把这个页面添加到主屏幕（分享 → 添加到主屏幕），再从主屏幕打开。'));
      return;
    }
    await navigator.serviceWorker.register('/sw.js');
    const { pushManager } = await navigator.serviceWorker.ready;
    const known = await pushManager.getSubscription();
    const { key } = await api('GET', '/api/push');
    const its = known && btoa(String.fromCharCode(...new Uint8Array(known.options.applicationServerKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (known && its === key) { await api('POST', '/api/push', known); return; }
    if (known) await known.unsubscribe(); // made for a key that is no more
    if (Notification.permission === 'denied') return;
    b.hidden = false;
    b.onclick = async () => {
      try {
        if (await Notification.requestPermission() !== 'granted') { tell(t('This browser was told not to allow it. You can change that in its settings for this page.', '浏览器没有允许通知，可以在它对这个网页的设置里改。')); return; }
        await api('POST', '/api/push', await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
        b.hidden = true;
      } catch (e) { oops(e); }
    };
  }

  // ── keeping up ──────────────────────────────────────────────────────────
  let asked = 0;
  let shown = 0;
  async function refresh() {
    const n = ++asked;
    const team = await api('GET', '/api/team');
    const lead = team.members.find((m) => m.lead) || null;
    const d = lead && await api('GET', `/api/team/${lead.id}?words`);
    if (n < shown) return; // a newer answer was faster
    shown = n;
    st.team = team;
    st.lead = d && d.member;
    st.words = d ? d.log.filter((e) => ['operator', 'said', 'notice'].includes(e.kind)) : [];
    render();
  }
  let timer = null;
  function soon() { if (!timer) timer = setTimeout(() => { timer = null; refresh().catch(() => {}); }, 250); }
  (function listen() {
    const es = new EventSource('/api/team/stream');
    es.addEventListener('change', soon);
    es.addEventListener('open', soon);
    // Refused (a redeploy): it does not try again by itself.
    es.addEventListener('error', () => { if (es.readyState === EventSource.CLOSED) setTimeout(listen, 3000); });
  }());
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', soon);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) soon(); });
  refresh().then(() => { if (!touch.matches) say.focus(); }).catch(oops);
  bell().catch((e) => console.warn('[bell]', e.message));
}());
