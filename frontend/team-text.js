// What colleagues write, as page elements: a small Markdown. Everything is put
// in as text, never as HTML.
(function () {
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c.nodeType ? c : String(c));
    return e;
  }

  const link = (href, ...kids) => el('a', { href, target: '_blank', rel: 'noopener' }, ...kids);

  // `code`, [text](link), bare links, **bold**, ~~gone~~.
  function inline(text) {
    const s = String(text);
    const out = document.createDocumentFragment();
    let last = 0;
    for (const m of s.matchAll(/`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()"'`*，。；）]+)|\*\*(?=\S)([^\n]+?)\*\*|~~(?=\S)([^\n]+?)~~/g)) {
      out.append(s.slice(last, m.index));
      if (m[1]) out.append(el('code', {}, m[1]));
      else if (m[2]) out.append(link(m[3], inline(m[2])));
      else if (m[4]) out.append(link(m[4], m[4].replace(/^https?:\/\/(www\.)?/, '')));
      else if (m[5]) out.append(el('strong', {}, inline(m[5])));
      else out.append(el('s', {}, inline(m[6])));
      last = m.index + m[0].length;
    }
    out.append(s.slice(last));
    return out;
  }

  const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

  function list(lines, at) {
    const [, pad, mark] = lines[at].match(ITEM);
    const ordered = /\d/.test(mark);
    const box = el(ordered ? 'ol' : 'ul', ordered && parseInt(mark, 10) !== 1 ? { start: parseInt(mark, 10) } : {});
    let i = at;
    while (i < lines.length) {
      const m = lines[i].match(ITEM);
      if (m && m[1].length > pad.length + 1 && box.lastChild) { const [sub, next] = list(lines, i); box.lastChild.append(sub); i = next; continue; }
      if (m && (m[1].length < pad.length || /\d/.test(m[2]) !== ordered)) break;
      if (m) { box.append(el('li', {}, inline(m[3].replace(/^\[( |x)\]\s/i, (x) => (/x/i.test(x) ? '☑ ' : '☐ '))))); i++; continue; }
      if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && box.lastChild) { box.lastChild.append('\n', inline(lines[i].trim())); i++; continue; }
      if (!lines[i].trim() && ITEM.test(lines[i + 1] || '') && lines[i + 1].match(ITEM)[1].length >= pad.length) { i++; continue; }
      break;
    }
    return [box, i];
  }

  function markdown(text) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    const out = document.createDocumentFragment();
    let para = [];
    const flush = () => { if (para.length) out.append(el('p', {}, inline(para.join('\n')))); para = []; };
    for (let i = 0; i < lines.length;) {
      const l = lines[i];
      const fence = l.match(/^\s*(```+|~~~+)/);
      if (fence) {
        flush();
        const code = [];
        for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) code.push(lines[i]);
        i++;
        out.append(el('pre', {}, el('code', {}, code.join('\n'))));
      } else if (/^#{1,6}\s/.test(l)) {
        flush();
        out.append(el(/^##?\s/.test(l) ? 'h3' : 'h4', {}, inline(l.replace(/^#+\s+/, '')))); i++;
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
        flush(); out.append(el('hr')); i++;
      } else if (l.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') && (lines[i + 1] || '').includes('-')) {
        flush();
        const head = cells(l);
        const body = [];
        for (i += 2; i < lines.length && lines[i].includes('|'); i++) body.push(cells(lines[i]));
        out.append(el('div', { class: 'wide' }, el('table', {}, el('thead', {}, el('tr', {}, head.map((c) => el('th', {}, inline(c))))),
          el('tbody', {}, body.map((r) => el('tr', {}, head.map((_, n) => el('td', {}, inline(r[n] || '')))))))));
      } else if (ITEM.test(l)) {
        flush();
        const [box, next] = list(lines, i);
        out.append(box); i = next;
      } else if (/^\s*>/.test(l)) {
        flush();
        const quote = [];
        for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*>\s?/, ''));
        out.append(el('blockquote', {}, markdown(quote.join('\n'))));
      } else { if (l.trim()) para.push(l); else flush(); i++; }
    }
    flush();
    return out;
  }

  // The answers offered on the `[options] a | b` line, and the text without it.
  function options(text) {
    const m = [...String(text).matchAll(/^\[options\][ \t]*(.*)$/gim)].pop();
    if (!m) return { text, choices: [] };
    return { text: (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim(), choices: m[1].split('|').map((c) => c.trim()).filter(Boolean).slice(0, 4) };
  }

  window.Text = { el, inline, markdown, options };
}());
