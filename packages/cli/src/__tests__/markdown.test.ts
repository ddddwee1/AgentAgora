import { describe, expect, it } from 'vitest';
import { rowText, transcriptRows } from '../tui/markdown.js';
import { displayWidth } from '../tui/text-width.js';

describe('terminal Markdown', () => {
  it('keeps inline styles over CJK wraps and never counts delimiters as columns', () => {
    const rows = transcriptRows('[FINAL 123] ## 标题\n\n**中文加粗** *斜体* ~~删除~~', 6);
    expect(rows.map(rowText)).toContain('▌ 标题');
    expect(rows.find(row => rowText(row) === '中文加')?.[0]?.bold).toBe(true);
    expect(rows.flat()).toContainEqual({ text: '粗', bold: true });
    expect(rows.flat().some(p => p.italic)).toBe(true);
    expect(rows.flat().some(p => p.strikethrough)).toBe(true);
    expect(rows.every(r => displayWidth(rowText(r)) <= 6)).toBe(true);
  });

  it('renders nested quotes, tasks, links and numbered lists while keeping code literal', () => {
    const rows = transcriptRows([
      '› [human_override] > 3. [文档](https://example.test)',
      '>    - [x] 已完成', '', '~~~ts', '  **text**', '~~~', '', '行内 `x`',
    ].join('\n'), 58);
    const text = rows.map(rowText).join('\n');
    expect(text).toContain('› │ 3. 文档 (https://example.test)');
    expect(text).toContain('☑ 已完成');
    expect(text).toContain('╭─ ts');
    expect(text).toContain('│   **text**');
    expect(rows.flat()).toContainEqual({ text: 'x', color: 'yellow' });
  });

  it('fits GFM tables into a terminal or falls back to labeled fields', () => {
    const table = '| 成员 | 说明 | 状态 |\n|---|:---:|---:|\n| PM | **负责接口开发** | 完成 |';
    const rows = transcriptRows(table, 20).map(rowText);
    expect(rows[1]).toContain('┼');
    expect(rows.every(r => displayWidth(r) <= 20)).toBe(true);
    expect(rows.join('')).toContain('开发');
    const narrow = transcriptRows(table, 12).map(rowText);
    expect(narrow).toContain('成员  PM');
    expect(narrow).toContain('状态  完成');
    expect(narrow.every(r => displayWidth(r) <= 12)).toBe(true);
  });

  it('strips terminal control characters and preserves command and diff output', () => {
    const source = '# comment\n- **deleted**\n+ new';
    expect(transcriptRows('[NOTE] ' + source, 18).map(rowText).join('\n')).toBe(source);
    expect(transcriptRows('~~~\n\x1b[31mtext\x07\n~~~', 18).map(rowText).join('')).not.toMatch(/[\x1b\x07]/);
  });
});
