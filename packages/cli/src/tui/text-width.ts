/**
 * Fast CJK & Unicode display-width helper for Ink viewport-only rendering.
 * Prevents erratic line wrapping on Chinese wide characters, code diffs, and terminal resizes.
 */
export function charDisplayWidth(codePoint: number): number {
  if (codePoint === 0 || (codePoint < 32 && codePoint !== 9) || (codePoint >= 0x7f && codePoint < 0xa0)) {
    return 0;
  }
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3040 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff01 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const c of text) width += charDisplayWidth(c.codePointAt(0)!);
  return width;
}

/** Preserve indentation, newlines and wide characters in the transcript. */
export function wrapRows(text: string, columns: number): string[] {
  const rows: string[] = [];
  for (const line of text.replace(/\t/g, '  ').replace(/[\r\x00-\x08\x0b-\x1f\x7f]/g, '').split('\n')) {
    let row = '', width = 0;
    for (const c of line) {
      const w = charDisplayWidth(c.codePointAt(0)!);
      if (row && width + w > columns) {
        rows.push(row);
        row = '';
        width = 0;
      }
      row += c;
      width += w;
    }
    rows.push(row);
  }
  return rows;
}

/** Keep the caret visible while composing a long command, including wide characters. */
export function inputViewport(text: string, columns: number): string {
  const chars = Array.from(text.replace(/[\r\n\x00-\x1f\x7f]/g, ' '));
  let width = 0;
  let start = chars.length;
  while (start > 0) {
    const next = charDisplayWidth(chars[start - 1]!.codePointAt(0)!);
    if (width + next > columns - 3) break;
    width += next;
    start--;
  }
  return (start ? '… ' : '› ') + chars.slice(start).join('') + '▏';
}

/** Strips ANSI control escapes and truncates safely to `maxCols` display columns. */
export function truncateToDisplayWidth(input: string, maxCols: number): string {
  if (maxCols <= 0) return '';
  // Fast sanitize tabs & control chars
  const clean = input.replace(/\t/g, '  ').replace(/[\r\x00-\x08\x0b-\x1f\x7f]/g, '');
  // ASCII fast path
  let allAscii = true;
  for (let i = 0; i < clean.length; i++) {
    if (clean.charCodeAt(i) >= 0x80) {
      allAscii = false;
      break;
    }
  }
  if (allAscii) {
    if (clean.length <= maxCols) return clean;
    return maxCols > 1 ? `${clean.slice(0, maxCols - 1)}…` : clean.slice(0, maxCols);
  }

  let width = 0;
  let out = '';
  let shortened = ''; // leaves a column for the sign
  for (const ch of clean) {
    const w = charDisplayWidth(ch.codePointAt(0)!);
    if (width + w > maxCols) return maxCols > 1 ? shortened + '…' : out;
    out += ch;
    width += w;
    if (width < maxCols) shortened = out;
  }
  return out;
}
