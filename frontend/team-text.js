// What the lead writes, as page elements: a small Markdown. Everything is put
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
    for (const m of s.matchAll(/(?<!`)(`+)(?!`)([^\n]*?[^`\n])\1(?!`)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()"'`*，。；）]+)|\*\*(?=\S)([^\n]+?)\*\*|~~(?=\S)([^\n]+?)~~/g)) {
      out.append(s.slice(last, m.index));
      if (m[1]) out.append(el('code', {}, m[1].length > 1 ? m[2].trim() : m[2]));
      else if (m[3]) out.append(link(m[4], inline(m[3])));
      else if (m[5]) out.append(link(m[5], m[5].replace(/^https?:\/\/(www\.)?/, '')));
      else if (m[6]) out.append(el('strong', {}, inline(m[6])));
      else out.append(el('s', {}, inline(m[7])));
      last = m.index + m[0].length;
    }
    out.append(s.slice(last));
    return out;
  }

  const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const FENCE = /^(\s*)(```+|~~~+)[^`]*$/;
  // The block of code that opens at `at`, without the indent of its fence.
  function code(lines, at) {
    const [, pad, mark] = lines[at].match(FENCE);
    const out = [];
    let i = at + 1;
    for (; i < lines.length && !lines[i].trim().startsWith(mark); i++) out.push(lines[i].startsWith(pad) ? lines[i].slice(pad.length) : lines[i].trimStart());
    return [el('pre', {}, el('code', {}, out.join('\n'))), i + 1];
  }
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
      const inside = (l) => /^\s{2,}/.test(l || '') && FENCE.test(l);
      if (inside(lines[i]) && box.lastChild) { const [pre, next] = code(lines, i); box.lastChild.append(pre); i = next; continue; }
      if (!lines[i].trim() && inside(lines[i + 1])) { i++; continue; }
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
      if (FENCE.test(l)) {
        flush();
        const [pre, next] = code(lines, i);
        out.append(pre); i = next;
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

  window.Text = { el, inline, markdown };
}());
