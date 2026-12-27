import { lexer, type MarkedToken, type Token, type Tokens } from 'marked';
import { charDisplayWidth, displayWidth } from './text-width.js';

interface Style {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  dimColor?: boolean;
  color?: string;
}
export type TranscriptRow = Array<Style & { text: string }> & {fold?:string};
const accent = { color: 'cyan' };
const muted = { dimColor: true };
const code = { color: 'yellow' };

export function rowText(row: TranscriptRow): string {
  return row.map(s => s.text).join('');
}

// Measure the styled text before viewport slicing. ANSI and Markdown syntax never count as columns.
function wrap(parts: TranscriptRow, width: number): TranscriptRow[] {
  const rows: TranscriptRow[] = [[]];
  let used = 0;
  for (const { text, ...style } of parts) {
    let run = '';
    const commit = () => {
      if (run) rows[rows.length - 1]!.push({ ...style, text: run });
      run = '';
    };
    for (const ch of text.replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')) {
      const size = charDisplayWidth(ch.codePointAt(0)!);
      if (ch === '\n' || (used && used + size > width)) {
        commit();
        rows.push([]);
        used = 0;
        if (ch === '\n') continue;
      }
      run += ch;
      used += size;
    }
    commit();
  }
  return rows;
}

function inline(tokens: Token[], style: Style = {}): TranscriptRow {
  const out: TranscriptRow = [];
  for (const t of tokens as MarkedToken[]) {
    switch (t.type) {
      case 'strong': out.push(...inline(t.tokens, { ...style, bold: true })); break;
      case 'em': out.push(...inline(t.tokens, { ...style, italic: true })); break;
      case 'del': out.push(...inline(t.tokens, { ...style, strikethrough: true })); break;
      case 'codespan': out.push({ ...style, ...code, text: t.text }); break;
      case 'br': out.push({ text: '\n' }); break;
      case 'image':
      case 'link': {
        const web = /^https?:\/\//i.test(t.href);
        out.push(...inline(t.tokens, web ? { ...style, ...accent, underline: true } : style));
        if (web && t.href !== t.text) out.push({ ...muted, text: ' (' + t.href + ')' });
        break;
      }
      case 'text':
        if (t.tokens) out.push(...inline(t.tokens, style));
        else out.push({ ...style, text: t.text });
        break;
      default: out.push({ ...style, text: 'text' in t ? t.text : t.raw });
    }
  }
  return out;
}

function table(t: Tokens.Table, width: number): TranscriptRow[] {
  const cells = [t.header, ...t.rows].map(row =>
    row.map(cell => inline(cell.tokens, cell.header ? { bold: true, ...accent } : {})));
  const header = cells[0]!;
  const available = width - 3 * (header.length - 1);
  const rows: TranscriptRow[] = [];
  if (available < header.length * 4) {
    // Very narrow terminals can still show all fields without truncating cell contents.
    for (const row of cells.slice(1)) {
      if (rows.length) rows.push([{ ...muted, text: '─'.repeat(width) }]);
      row.forEach((cell, i) => rows.push(...wrap([...header[i]!, { text: '  ' }, ...cell], width)));
    }
    return rows.length ? rows : header.flatMap(cell => wrap(cell, width));
  }
  const widths = header.map((_, i) => Math.max(2, ...cells.map(row => displayWidth(rowText(row[i]!)))));
  // Share remaining space between the large columns after fitting short columns.
  let remaining = available;
  const order = widths.map((_, i) => i).sort((a, b) => widths[a]! - widths[b]!);
  order.forEach((i, pos) => {
    widths[i] = Math.min(widths[i]!, Math.floor(remaining / (order.length - pos)));
    remaining -= widths[i]!;
  });
  for (const row of cells) {
    const columns = row.map((cell, i) => wrap(cell, widths[i]!));
    const height = Math.max(...columns.map(c => c.length));
    for (let line = 0; line < height; line++) {
      const parts: TranscriptRow = [];
      columns.forEach((col, i) => {
        if (i) parts.push({ ...muted, text: ' │ ' });
        const value = col[line] ?? [];
        const pad = Math.max(0, widths[i]! - displayWidth(rowText(value)));
        const left = t.align[i] === 'right' ? pad : t.align[i] === 'center' ? Math.floor(pad / 2) : 0;
        if (left) parts.push({ text: ' '.repeat(left) });
        parts.push(...value);
        if (i < columns.length - 1 && left < pad) parts.push({ text: ' '.repeat(pad - left) });
      });
      rows.push(parts);
    }
    if (row === header) rows.push([{ ...muted, text: widths.map(n => '─'.repeat(n)).join('─┼─') }]);
  }
  return rows;
}

function blocks(tokens: Token[], width: number): TranscriptRow[] {
  width = Math.max(2, width);
  const rows: TranscriptRow[] = [];
  function inset(body: TranscriptRow[], prefix: string, rest = prefix, style: Style = accent) {
    body.forEach((row, i) => rows.push([{ ...style, text: i ? rest : prefix }, ...row]));
  }
  for (const t of tokens as MarkedToken[]) {
    switch (t.type) {
      case 'def': case 'checkbox': break;
      case 'space':
        if (rows.length && t.raw.includes('\n\n')) rows.push([]);
        break;
      case 'heading':
        inset(wrap(inline(t.tokens, { bold: true, color: t.depth <= 2 ? 'cyan' : 'magenta' }), width - 2), '▌ ');
        break;
      case 'hr': rows.push([{ ...muted, text: '─'.repeat(width) }]); break;
      case 'code': {
        const language = t.lang?.split(/\s/)[0];
        rows.push(...wrap([{ ...muted, text: '╭─' + (language ? ' ' + language : '') }], width));
        inset(wrap([{ ...code, text: t.text }], width - 2), '│ ', '│ ', muted);
        rows.push([{ ...muted, text: '╰─' }]);
        break;
      }
      case 'blockquote':
        inset(blocks(t.tokens, width - 2), '│ ', '│ ', muted);
        break;
      case 'list':
        t.items.forEach((item: Tokens.ListItem, i: number) => {
          const marker = item.task ? (item.checked ? '☑ ' : '☐ ') : t.ordered ? Number(t.start) + i + '. ' : '• ';
          const length = displayWidth(marker);
          const body = blocks(item.tokens, width - length);
          inset(body.length ? body : [[]], marker, ' '.repeat(length));
        });
        break;
      case 'table': rows.push(...table(t, width)); break;
      default: rows.push(...wrap(inline(('tokens' in t && t.tokens) || [t]), width));
    }
  }
  return rows;
}

const events: Record<string, TranscriptRow> = {
  started: [{ ...accent, text: '● 开始处理' }],
  completed: [{ ...muted, text: '✓ 本轮结束' }],
  failed: [{ color: 'red', text: '× 本轮失败' }],
  cancelled: [{ color: 'yellow', text: '已取消' }],
};

// Only a complete reply can have an optional appendix. Marked keeps examples,
// fenced code, quotes and list items out of the top-level heading search.
export function planPreview(message: string): string | undefined {
  if (message.startsWith('[DONE] ') || /^\[NOTE\] (失败|部分完成|等待处理|已取消|已暂停|待继续执行) · wave-[\w-]+(?:\n|$)/.test(message)) {
    const label=message.slice(7).split('\n',1)[0]!.replace(/ · wave-[\w-]+$/, '');
    return '[NOTE] ▸ '+label+' · 按 o 查看执行详情';
  }
  const prefix = message.match(/^\[(?:FINAL[^\]]*|HIST #\d+)\] /)?.[0];
  if (prefix && message.startsWith('› ', prefix.length)) return;
  if (!prefix || !/(?:技术细节|技术附录|Technical details|需要你决定|需你拍板|Decisions? needed)/i.test(message)) return;
  try {
    const body = message.slice(prefix.length);
    const tokens = lexer(body, { gfm: true, breaks: true });
    const appendix = tokens.findIndex(t => t.type === 'heading' && t.depth === 2 &&
      /^(技术细节|技术附录|Technical details)$/i.test(t.text.trim()));
    if (appendix > 0 && !tokens.slice(appendix + 1).some(t => t.type === 'heading' && t.depth <= 2)) {
      const intro = tokens.slice(0, appendix).map(t => t.raw).join('').trim();
      if (intro) return prefix + intro + '\n\n_技术细节已收起 · 按 o 查看全文_';
    }
    // Older plans often put the decision near the end. Label the exact excerpt.
    if (body.length < 1500) return;
    const at = tokens.findIndex(t => t.type === 'heading' && /^(?:[一二三四五六七八九十\d]+[、.]\s*)?(?:需要你决定|(?:仍)?需你拍板|Decisions? needed)/i.test(t.text.trim()));
    const heading = tokens[at];
    if (heading?.type !== 'heading' || tokens.slice(0, at).reduce((n, t) => n + t.raw.length, 0) < 1000) return;
    const tail = tokens.slice(at + 1);
    const end = tail.findIndex(t => t.type === 'heading' && t.depth <= heading.depth);
    const section = tail.slice(0, end < 0 ? undefined : end).map(t => t.raw).join('').trim();
    if (section) return prefix + '**待决定项摘录 · 按 o 查看全文**\n\n' + heading.raw + section;
  } catch { /* Fall back to the complete original. */ }
}

// Keep timestamps outside the Markdown parser and measure them before scrolling.
export function transcriptRows(message: string, width: number, createdAt?: number, today = new Date().toDateString()): TranscriptRow[] {
  const rows = messageRows(message, width);
  if (createdAt == null || width < 5) return rows;
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) return rows;
  const clock = date.toTimeString().slice(0, width < 8 ? 5 : 8);
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = today === date.toDateString() || width < 19 ? clock :
    `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())} ${clock}`;
  const last = rows.at(-1)!;
  const space = last.length ? '  ' : '';
  if (displayWidth(rowText(last)) + space.length + stamp.length <= width)
    rows[rows.length - 1] = [...last, {...muted, text: space + stamp}];
  else rows.push([{...muted, text: stamp}]);
  return rows;
}

function messageRows(message: string, width: number): TranscriptRow[] {
  const event = message.match(/^── turn\.(\w+)/)?.[1];
  if (event && events[event]) return [events[event]];
  if (message.startsWith('[NOTE] ') || message.startsWith('[DONE] ')) return wrap([{ text: message.slice(7) }], width);
  const own = message.startsWith('› ');
  const history = message.match(/^\[HIST #\d+\] /)?.[0];
  const text = message.replace(/^(?:\[FINAL[^\]]*\] |\[HIST #\d+\] |› (?:\[human_override\] )?)/, '');
  const columns = Math.max(2, width - (own ? 2 : 0));
  let rows: TranscriptRow[];
  try {
    rows = blocks(lexer(text, { gfm: true, breaks: true }), columns);
  } catch {
    rows = wrap([{ text }], columns);
  }
  if (history) rows.unshift([{ ...muted, text: history.trim() }]);
  if (!rows.length) rows.push([]);
  return rows.flatMap((row, i) => {
    const parts = own ? [{ ...accent, text: i ? '  ' : '› ' }, ...row.map(s => ({ ...accent, ...s }))] : row;
    return displayWidth(rowText(parts)) > width ? wrap(parts, width) : [parts];
  });
}
