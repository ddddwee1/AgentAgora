/**
 * Fast CJK & Unicode display-width helper for Ink viewport-only rendering.
 * Prevents erratic line wrapping on Chinese wide characters, code diffs, and terminal resizes.
 */
export function charDisplayWidth(codePoint: number): number {
  if (codePoint === 0 || (codePoint < 32 && codePoint !== 9) || (codePoint >= 0x7f && codePoint < 0xa0)) {
    return 0;
  }
  if (codePoint < 0x300) return 1;
  let known = widths.get(codePoint);
  if (known === undefined) {
    known = wideOrNarrow(codePoint);
    if (widths.size < 8192) widths.set(codePoint, known);
  }
  return known;
}

const widths = new Map<number, number>();
const mark = /\p{M}/u, emoji = /\p{Emoji_Presentation}/u, pictograph = /\p{Extended_Pictographic}/u;

function wideOrNarrow(codePoint: number): number {
  const char = String.fromCodePoint(codePoint);
  // Marks, joiners, variation selectors and skin tones sit on the character before them.
  if (mark.test(char) || (codePoint >= 0x200b && codePoint <= 0x200f) || (codePoint >= 0x2060 && codePoint <= 0x2064) ||
      codePoint === 0xfeff || (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) || (codePoint >= 0xe0000 && codePoint <= 0xe0fff)) {
    return 0;
  }
  // Terminals draw emoji such as ✅ and ❌ two columns wide. Counted as one, the end of the row was cut off.
  if (emoji.test(char)) return 2;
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

/** Each character with its columns. A pictograph followed by U+FE0F, such as ⚠️, is drawn as an emoji, two columns wide. */
export function* cells(text: string): Generator<[string, number]> {
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    let width = charDisplayWidth(char.codePointAt(0)!);
    if (width === 1 && chars[i + 1] === '\uFE0F' && pictograph.test(char)) width = 2;
    yield [char, width];
  }
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const [, w] of cells(text)) width += w;
  return width;
}

/** Preserve indentation, newlines and wide characters in the transcript. */
export function wrapRows(text: string, columns: number): string[] {
  const rows: string[] = [];
  for (const line of text.replace(/\t/g, '  ').replace(/[\r\x00-\x08\x0b-\x1f\x7f]/g, '').split('\n')) {
    let row = '', width = 0;
    for (const [c, w] of cells(line)) {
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
  const all = [...cells(text.replace(/[\r\n\x00-\x1f\x7f]/g, ' '))], chars = all.map(([char]) => char);
  let width = 0;
  let start = chars.length;
  while (start > 0) {
    const next = all[start - 1]![1];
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
  for (const [ch, w] of cells(clean)) {
    if (width + w > maxCols) return maxCols > 1 ? shortened + '…' : out;
    out += ch;
    width += w;
    if (width < maxCols) shortened = out;
  }
  return out;
}
