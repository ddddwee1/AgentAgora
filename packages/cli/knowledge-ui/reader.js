// Build only the DOM we need from Marked's token tree. Article HTML, image
// URLs and user-controlled element attributes never enter the document.
function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const twoDigits = value => String(value).padStart(2, '0');

export function renderEntryTimes({createdAt, editedAt}, compact = false) {
  const times = el('span', 'entry-times');
  function stamp(label, value, empty) {
    const field = el('span', 'entry-time');
    field.append(el('span', 'time-label', label));
    const date = new Date(value);
    if (Number.isFinite(value) && Number.isFinite(date.getTime())) {
      const day = [date.getFullYear(), twoDigits(date.getMonth()+1), twoDigits(date.getDate())].join('-');
      const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join(':');
      const time = el('time', '', day+' '+(compact ? clock.slice(0,5) : clock));
      time.dateTime = date.toISOString();
      time.title = label+' '+day+' '+clock+' ('+localZone+')';
      field.append(time);
    } else field.append(el('span', '', empty));
    times.append(field);
  }
  stamp('入库时间', createdAt, '—');
  stamp('编辑时间', editedAt, editedAt === null ? '未编辑' : '—');
  return times;
}

const slug = text => text.toLowerCase().trim().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/\s+/g, '-');

export function jumpTo(root, anchor) {
  let key = (anchor || '').replace(/^#/, '');
  try { key = decodeURIComponent(key); } catch { /* Preserve literal percent signs in headings. */ }
  if (!key) return false;
  const marks = Array.from(root.querySelectorAll('[data-anchor]'));
  const target = marks.find(m => m.dataset.anchor === key)
    ?? marks.find(m => m.dataset.anchor.toLowerCase() === key.toLowerCase())
    ?? marks.find(m => m.dataset.anchor === slug(key));
  if (!target) return false;
  target.scrollIntoView({block: 'start'});
  return true;
}

const reference = /^agora:\/\/[\w.-]+\/[\w.-]+(?:#[\p{L}\p{N}_.%~-]+)?$/u;
const containers = new Map([['paragraph','p'], ['strong','strong'], ['em','em'], ['del','del'],
  ['blockquote','blockquote'], ['list_item','li']]);

export function renderMarkdown(content, lexer, navigate) {
  const root = el('div', 'markdown');
  const counts = new Map();
  function link(parent, href, label, tokens) {
    const internal = reference.test(href) || href.startsWith('#');
    const node = el(internal ? 'button' : 'a', 'md-link');
    if (internal) {
      node.type = 'button';
      node.onclick = () => href.startsWith('#') ? jumpTo(root, href) : navigate(href);
    } else if (/^https?:\/\/[^\s]+$/i.test(href)) {
      node.href = href;
      node.target = '_blank';
      node.rel = 'noopener noreferrer';
    } else {
      parent.append(label);
      return;
    }
    node.title = href;
    if (tokens?.length) render(node, tokens, true);
    else node.textContent = label;
    parent.append(node);
  }
  function text(parent, value) {
    let start = 0;
    for (const match of value.matchAll(/agora:\/\/[\w.-]+\/[\w.-]*[\w-](?:#[\p{L}\p{N}_.%~-]*[\p{L}\p{N}_~-])?/gu)) {
      parent.append(value.slice(start, match.index));
      link(parent, match[0], match[0]);
      start = match.index + match[0].length;
    }
    parent.append(value.slice(start));
  }
  function table(parent, token) {
    const wrap = el('div', 'md-table'), grid = el('table');
    const head = el('thead'), body = el('tbody');
    const row = (part, cells, tag) => {
      const tr = el('tr');
      for (const cell of cells) {
        const td = el(tag, cell.align || '');
        render(td, cell.tokens);
        tr.append(td);
      }
      part.append(tr);
    };
    row(head, token.header, 'th');
    for (const cells of token.rows) row(body, cells, 'td');
    grid.append(head, body);
    wrap.append(grid);
    parent.append(wrap);
  }
  function code(parent, token) {
    const block = el('div', 'md-code'), head = el('div', 'md-code-head'), pre = el('pre');
    const copy = el('button', '', '复制代码');
    copy.type = 'button';
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(token.text); copy.textContent = '已复制'; }
      catch { copy.textContent = '请手动复制'; }
      setTimeout(() => { copy.textContent = '复制代码'; }, 1800);
    };
    head.append(token.lang?.split(/\s/)[0] || '代码', copy);
    pre.append(el('code', '', token.text));
    block.append(head, pre);
    parent.append(block);
  }
  function render(parent, tokens, inLink = false) {
    for (const t of tokens) {
      if (t.type === 'def' || t.type === 'space') continue;
      if (t.type === 'html') {
        // Explicit bookmarks are local data, never document IDs. Other markup
        // stays readable as text, including untrusted attributes and scripts.
        const match = /^<a\s+(?:id|name)=["']([^"'\s<>]+)["']\s*\/?>(?:<\/a>)?$/i.exec(t.raw.trim());
        if (match) {
          const mark = el('span', 'md-mark');
          mark.dataset.anchor = match[1];
          parent.append(mark);
        } else if (/^<br\s*\/?>$/i.test(t.raw.trim())) parent.append(el('br'));
        else if (!/^<\/a>$/i.test(t.raw.trim())) parent.append(t.raw);
      } else if (t.type === 'heading') {
        const h = el('h' + t.depth);
        render(h, t.tokens);
        const key = slug(h.textContent) || 'section';
        const count = counts.get(key) || 0;
        counts.set(key, count + 1);
        h.dataset.anchor = count ? key + '-' + count : key;
        parent.append(h);
      } else if (t.type === 'image') parent.append(el('span', 'md-image', t.text || '图片'));
      else if (t.type === 'link' && !inLink) link(parent, t.href, t.text, t.tokens);
      else if (t.type === 'code') code(parent, t);
      else if (t.type === 'codespan') {
        const span = el('code');
        if (!inLink && reference.test(t.text)) link(span, t.text, t.text);
        else span.textContent = t.text;
        parent.append(span);
      } else if (t.type === 'br' || t.type === 'hr') parent.append(el(t.type));
      else if (t.type === 'checkbox') parent.append(t.checked ? '☑ ' : '☐ ');
      else if (t.type === 'table') table(parent, t);
      else if (t.type === 'list') {
        const list = el(t.ordered ? 'ol' : 'ul');
        if (t.ordered) list.start = t.start;
        render(list, t.items);
        parent.append(list);
      } else if (containers.has(t.type)) {
        const child = el(containers.get(t.type));
        render(child, t.tokens, inLink);
        parent.append(child);
      } else if (t.tokens) render(parent, t.tokens, inLink);
      else if (t.type === 'text' && !inLink) text(parent, t.text);
      else parent.append(t.text ?? t.raw);
    }
  }
  try { render(root, lexer(content)); }
  catch { root.replaceChildren(el('pre', '', content)); }
  return root;
}

// Find matching lines by tracking increasing pairs of old/new positions.
// Avoid a quadratic matrix for long articles. For very repetitive inputs,
// use unique reference lines and trim identical runs at each change below.
function matches(a, b) {
  const positions = new Map();
  for (let j = 0; j < b.length; j++) {
    if (!positions.has(b[j])) positions.set(b[j], []);
    positions.get(b[j]).push(j);
  }
  const sparse = a.reduce((n, line) => n + (positions.get(line)?.length || 0), 0) > 250000;
  const ends = [];
  for (let i = 0; i < a.length; i++) {
    const candidates = positions.get(a[i]);
    if (!candidates || (sparse && candidates.length > 1)) continue;
    for (let k = candidates.length - 1; k >= 0; k--) {
      const j = candidates[k];
      let low = 0, high = ends.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (ends[mid].j < j) low = mid + 1;
        else high = mid;
      }
      ends[low] = {i, j, prev: ends[low - 1]};
    }
  }
  const pairs = [];
  for (let pair = ends.at(-1); pair; pair = pair.prev) pairs.push(pair);
  return pairs.reverse();
}

export function renderDiff(before, after) {
  const root = el('div', 'line-diff');
  const lines = s => s ? s.replace(/\r\n?/g, '\n').split('\n') : [];
  const a = lines(before), b = lines(after);
  let first = 0, last = 0;
  const n = Math.min(a.length, b.length);
  while (first < n && a[first] === b[first]) first++;
  if (first === a.length && first === b.length) {
    root.append(el('p', 'diff-stats', '两版正文相同'));
    return root;
  }
  while (first + last < n && a.at(-1-last) === b.at(-1-last)) last++;
  const from = a.slice(first, a.length-last), to = b.slice(first, b.length-last);
  const same = matches(from, to), hunks = [];
  let old = 0, next = 0, added = 0, deleted = 0;
  same.push({i:from.length, j:to.length});
  for (const {i,j} of same) {
    let end = i, stop = j;
    while (old < end && next < stop && from[old] === to[next]) { old++; next++; }
    while (old < end && next < stop && from[end-1] === to[stop-1]) { end--; stop--; }
    if (old !== end || next !== stop) {
      hunks.push({start:first+old, end:first+end, next:first+next, stop:first+stop});
      added += stop-next;
      deleted += end-old;
    }
    old = i+1;
    next = j+1;
  }
  root.append(el('p', 'diff-stats', '新增 ' + added + ' 行　删除 ' + deleted + ' 行'));
  function block(cls, sign, rows) {
    if (rows.length) root.append(el('pre', cls, sign + rows.join('\n' + sign)));
  }
  // Page fragmented changes and show context only once between adjacent hunks.
  let cursor = 0, shown = 0;
  function page() {
    const limit = Math.min(cursor+100, hunks.length);
    for (; cursor < limit; cursor++) {
      const {start,end,next,stop} = hunks[cursor];
      root.append(el('div', 'diff-place', '旧版第 ' + (start+1) + ' 行 · 新版第 ' + (next+1) + ' 行'));
      block('diff-ctx', '  ', a.slice(Math.max(shown, start-2), start));
      block('diff-del', '− ', a.slice(start, end));
      block('diff-add', '+ ', b.slice(next, stop));
      shown = Math.min(end+2, hunks[cursor+1]?.start ?? a.length);
      block('diff-ctx', '  ', a.slice(end, shown));
    }
    if (cursor < hunks.length) {
      const more = el('button', 'diff-more', '继续查看差异（剩余 ' + (hunks.length-cursor) + ' 处）');
      more.type = 'button';
      more.onclick = () => { more.remove(); page(); };
      root.append(more);
    }
  }
  page();
  return root;
}
