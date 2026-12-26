const MARKS = { M: '修改', A: '新增', D: '删除', R: '改名', C: '复制', T: '类型', U: '冲突', '?': '新文件' };

// Git puts a name with a space or a quote in quotes.
const plain = (name) => /^".*"$/.test(name) ? name.slice(1, -1).replace(/\\(["\\])/g, '$1') : name;
// Both names of a file are the same, unless it was renamed. The letters before them depend on the settings of Git.
const diffName = (line) => plain('"' + (/^diff --git "?(?:[a-z]\/)?(.*?)"? "?(?:[a-z]\/)?\1"?$/.exec(line) ?? /^diff --git (?:.* )?"?(?:[a-z]\/)?(.*?)"?$/.exec(line))[1] + '"');

/** What the `changes` command reports: the branch, and each changed file with its part of the diff. Nothing for any other text. */
export function changeSet(text) {
  const [head, ...rest] = text.split('\n');
  const start = rest.findIndex((line) => line.startsWith('diff --git '));
  const listed = rest.slice(0, start < 0 ? undefined : start).filter(Boolean);
  if (!/^\S+ · \S/.test(head) || !listed.length) return;
  const files = new Map(), notes = [];
  const file = (path, mark = 'M') => {
    if (!files.has(path)) files.set(path, { path, mark, added: 0, removed: 0, lines: [] });
    return files.get(path);
  };
  for (const line of listed) {
    if (line === '工作区干净' && listed.length === 1) break;
    const found = /^([ MADRCTU?!]{1,2}) +(.+)$/.exec(line);
    if (found) file(plain(found[2].split(' -> ').at(-1)), found[1].trim()[0]);
    else if (line.startsWith('…（')) notes.push(line);
    else return;
  }
  let current, inside = false;
  for (const line of start < 0 ? [] : rest.slice(start)) {
    if (line.startsWith('diff --git ')) {
      current = file(diffName(line));
      inside = false;
    } else if (line.startsWith('…（')) notes.push(line);
    else if (current && (inside ||= line.startsWith('@@'))) {
      current.lines.push(line);
      if (line[0] === '+') current.added++;
      else if (line[0] === '-') current.removed++;
    } else if (current && line.startsWith('Binary files ')) current.binary = true;
  }
  return { head, files: [...files.values()], notes };
}

// More lines than this say nothing on a page, and each of them costs a phone some work.
const MOST_LINES = 1500;
function diffLines(lines, el) {
  const parts = [];
  for (const line of lines.slice(0, MOST_LINES)) {
    const kind = line.startsWith('@@') ? 'hunk' : line[0] === '+' ? 'added' : line[0] === '-' ? 'removed' : 'same';
    if (parts.at(-1)?.kind !== kind) parts.push({ kind, text: [] });
    parts.at(-1).text.push(line);
  }
  if (lines.length > MOST_LINES) parts.push({ kind: 'hunk', text: ['另有 ' + (lines.length - MOST_LINES) + ' 行，完整内容请在本机查看'] });
  return parts.map(({ kind, text }) => el('span', kind, text.join('\n')));
}

/** The changed files of a project, one line each. Opening one shows its diff, which is built only then. Nothing for any other text. */
export function changesView(text, el) {
  const found = changeSet(text);
  if (!found) return;
  const { head, files, notes } = found;
  return el('div', 'changes',
    el('div', 'changesHead', el('b', '', head), el('span', '', files.length ? files.length + ' 个文件' : '工作区干净')),
    ...files.map((file) => {
      const facts = [el('span', 'mark mark' + (file.mark === '?' ? 'N' : file.mark), MARKS[file.mark] ?? file.mark), el('span', 'path', file.path),
        file.binary ? el('span', 'same', '二进制') : false,
        file.added ? el('span', 'added', '+' + file.added) : false, file.removed ? el('span', 'removed', '−' + file.removed) : false];
      if (!file.lines.length) return el('div', 'changedFile', ...facts);
      return Object.assign(el('details', 'changedFile', el('summary', '', ...facts), el('pre', 'diff')), {
        ontoggle: ({ currentTarget: node }) => {
          const body = node.lastChild;
          if (node.open && !body.childNodes.length) body.append(...diffLines(file.lines, el));
        },
      });
    }),
    ...notes.map((note) => el('small', 'muted', note)));
}

// Keep ordinary notices visible. Older unsuccessful receipts used the NOTE marker.
export function completionNote(line, el) {
  const text = line.slice(7);
  // The output of a command can be long. It scrolls in a box of its own.
  const body = el('div', text.length > 1500 || text.split('\n').length > 16 ? 'literal long' : 'literal', text);
  const first = text.split('\n', 1)[0];
  if (!line.startsWith('[DONE] ') && !/^(失败|部分完成|等待处理|已取消|已暂停|待继续执行) · wave-[\w-]+$/.test(first)) return body;
  const label = first.replace(/ · wave-[\w-]+$/, '');
  const tone = label.startsWith('失败') ? ' failed' : /等待|待补交|例外|部分完成/.test(label) ? ' attention' : '';
  const node = el('details', 'replyDetails completion' + tone, el('summary', '', label + ' · 执行详情'), body);
  node.replySource = line;
  return node;
}

// Use Marked's tokens, never HTML. Only create the elements needed for messages.
export function createMarkdown(lexer, el) {
  function codeBlock(token) {
    // The handler moves to another button when the view is updated, so it asks the event which one was clicked.
    const copy = Object.assign(el('button', '', '复制'), {
      type: 'button',
      onclick: async ({ currentTarget: button }) => {
        try {
          await navigator.clipboard.writeText(token.text);
          button.textContent = '已复制';
        } catch {
          button.textContent = '请手动复制';
        }
        setTimeout(() => (button.textContent = '复制'), 1800);
      },
    });
    return el(
      'div', 'codeBlock',
      el('div', 'codeHead', el('span', '', token.lang?.split(/\s/)[0] || '代码'), copy),
      el('pre', '', el('code', '', token.text)),
    );
  }

  function link(token) {
    const label = token.type === 'image' ? ['图片 · ' + (token.text || token.href)] : render(token.tokens);
    try {
      const url = new URL(token.href);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        return Object.assign(el('a', '', ...label), {
          href: url.href, rel: 'noopener noreferrer', target: '_blank', title: token.title || url.href,
        });
      }
    } catch { /* Not a full address: the text stays, without a link. */ }
    return el('span', '', ...label);
  }

  const row = (cells) => el('tr', '', ...cells.map((c) => el(c.header ? 'th' : 'td', c.align || '', ...render(c.tokens))));
  const table = (t) => el('div', 'tableScroll', el('table', '', el('thead', '', row(t.header)), el('tbody', '', ...t.rows.map(row))));
  const wrap = { paragraph: 'p', strong: 'strong', em: 'em', del: 'del', blockquote: 'blockquote' };

  function render(tokens) {
    return tokens.flatMap((t) => {
      if (t.type === 'def' || t.type === 'space') return [];
      if (t.type === 'br' || t.type === 'hr') return [el(t.type)];
      if (t.type === 'code') return [codeBlock(t)];
      if (t.type === 'codespan') return [el('code', '', t.text)];
      if (t.type === 'link' || t.type === 'image') return [link(t)];
      if (t.type === 'table') return [table(t)];
      if (t.type === 'checkbox') return [el('span', t.checked ? 'check done' : 'check', t.checked ? '☑ ' : '☐ ')];
      if (t.type === 'heading' || wrap[t.type]) return [el(wrap[t.type] || 'h' + t.depth, '', ...render(t.tokens))];
      if (t.type === 'text') return t.tokens ? render(t.tokens) : [t.text];
      if (t.type === 'list') {
        const list = el(t.ordered ? 'ol' : 'ul');
        if (t.ordered) list.start = t.start;
        for (const item of t.items) list.append(el('li', item.task ? 'checkItem' : '', ...render(item.tokens)));
        return [list];
      }
      return [t.text ?? t.raw];
    });
  }

  function disclosure(title, tokens, source) {
    const node = el('details', 'replyDetails', el('summary', '', title), ...render(tokens));
    node.replySource = source;
    return node;
  }

  function plan(tokens, text) {
    const appendix = tokens.findIndex(t => t.type === 'heading' && t.depth === 2 &&
      /^(技术细节|技术附录|Technical details)$/i.test(t.text.trim()));
    const decision = tokens.findIndex(t => t.type === 'heading' && /^(?:[一二三四五六七八九十\d]+[、.]\s*)?(?:需要你决定|(?:仍)?需你拍板|Decisions? needed)/i.test(t.text.trim()));
    const fold = appendix > 0 && !tokens.slice(appendix + 1).some(t => t.type === 'heading' && t.depth <= 2);
    const main = fold ? tokens.slice(0, appendix) : tokens;
    const body = [];
    if (decision >= 0 && decision < main.length) {
      const after = main.slice(decision + 1);
      const next = after.findIndex(t => t.type === 'heading' && t.depth <= main[decision].depth);
      const end = next < 0 ? main.length : decision + next + 1;
      const excerpt = !fold && text.length >= 1500 &&
        main.slice(0, decision).reduce((n, t) => n + t.raw.length, 0) >= 1000;
      if (!excerpt) body.push(...render(main.slice(0, decision)));
      const choice = el('section', 'replyDecision', ...render(main.slice(decision, end)));
      if (excerpt) {
        body.push(el('div', 'replyExcerpt', el('small', 'muted', '待决定项摘录'), choice),
          disclosure('查看完整方案', tokens, text));
      } else body.push(choice, ...render(main.slice(end)));
    } else body.push(...render(main));
    if (fold) body.push(disclosure(tokens[appendix].text, tokens.slice(appendix + 1), text));
    return body;
  }

  return (text, isReply = false) => {
    try {
      const tokens = lexer(text, { gfm: true, breaks: true });
      return el('div', 'markdown', ...(isReply ? plan(tokens, text) : render(tokens)));
    } catch {
      return el('div', 'literal', text);
    }
  };
}
