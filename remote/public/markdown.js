// Use Marked's tokens, never HTML. Only create the elements needed for messages.
export function createMarkdown(lexer, el) {
  function codeBlock(token) {
    const copy = el('button', '', '复制');
    copy.type = 'button';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(token.text);
        copy.textContent = '已复制';
      } catch {
        copy.textContent = '请手动复制';
      }
      setTimeout(() => (copy.textContent = '复制'), 1800);
    };
    return el(
      'div', 'codeBlock',
      el('div', 'codeHead', el('span', '', token.lang?.split(/\s/)[0] || '代码'), copy),
      el('pre', '', el('code', '', token.text)),
    );
  }

  function link(token) {
    const image = token.type === 'image';
    const label = image ? ['图片 · ' + (token.text || token.href)] : render(token.tokens);
    let url;
    try {
      url = new URL(token.href);
    } catch {
      return el('span', '', ...label);
    }
    if (!['https:', 'http:'].includes(url.protocol)) return el('span', '', ...label);
    const a = el('a', '', ...label);
    a.href = url.href;
    a.rel = 'noopener noreferrer';
    a.target = '_blank';
    a.title = token.title || a.href;
    return a;
  }

  function table(token) {
    const row = (cells) => el('tr', '', ...cells.map((cell) =>
      el(cell.header ? 'th' : 'td', cell.align || '', ...render(cell.tokens))));
    return el('div', 'tableScroll', el('table', '',
      el('thead', '', row(token.header)), el('tbody', '', ...token.rows.map(row))));
  }

  function render(tokens) {
    const out = [];
    for (const t of tokens) {
      switch (t.type) {
        case 'def': case 'space': break;
        case 'br': case 'hr': out.push(el(t.type)); break;
        case 'code': out.push(codeBlock(t)); break;
        case 'codespan': out.push(el('code', '', t.text)); break;
        case 'link': case 'image': out.push(link(t)); break;
        case 'table': out.push(table(t)); break;
        case 'list': {
          const list = el(t.ordered ? 'ol' : 'ul');
          if (t.ordered) list.start = t.start;
          for (const item of t.items)
            list.append(el('li', item.task ? 'checkItem' : '', ...render(item.tokens)));
          out.push(list);
          break;
        }
        case 'checkbox':
          out.push(el('span', t.checked ? 'check done' : 'check', t.checked ? '☑ ' : '☐ '));
          break;
        case 'heading': out.push(el('h' + t.depth, '', ...render(t.tokens))); break;
        case 'paragraph': out.push(el('p', '', ...render(t.tokens))); break;
        case 'strong': case 'em': case 'del': case 'blockquote':
          out.push(el(t.type, '', ...render(t.tokens)));
          break;
        case 'text':
          if (t.tokens) out.push(...render(t.tokens));
          else out.push(t.text);
          break;
        default: out.push(t.text ?? t.raw);
      }
    }
    return out;
  }

  return (text) => {
    try {
      return el('div', 'markdown', ...render(lexer(text, { gfm: true, breaks: true })));
    } catch {
      return el('div', 'literal', text);
    }
  };
}
