// Use Marked's tokens, never HTML. Only create the elements needed for messages.
export function createMarkdown(lexer, el) {
  function codeBlock(token) {
    const copy = Object.assign(el('button', '', '复制'), {
      type: 'button',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(token.text);
          copy.textContent = '已复制';
        } catch {
          copy.textContent = '请手动复制';
        }
        setTimeout(() => (copy.textContent = '复制'), 1800);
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
    } catch {}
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

  return (text) => {
    try {
      return el('div', 'markdown', ...render(lexer(text, { gfm: true, breaks: true })));
    } catch {
      return el('div', 'literal', text);
    }
  };
}
