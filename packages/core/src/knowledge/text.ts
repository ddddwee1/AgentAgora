import { createHash } from 'node:crypto';

export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function tokenizeForFts(text: string): string {
  const folded = text.toLowerCase();
  const cjkTokens: string[] = [];
  for (const match of folded.matchAll(/[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
    const seg = match[0]!;
    for (let i = 0; i < seg.length; i++) {
      cjkTokens.push(seg[i]!);
      if (i + 1 < seg.length) cjkTokens.push(seg.slice(i, i + 2));
    }
  }
  return cjkTokens.length ? folded + '\n' + cjkTokens.join(' ') : folded;
}

export function ftsQueryForTerms(terms: string[]): string | undefined {
  const clauses: string[] = [];
  for (const raw of terms) {
    const term = raw.toLowerCase().trim();
    if (!term) continue;
    const parts: string[] = [];
    // Extract ASCII word segments and CJK 2-grams/1-grams from each search term.
    for (const seg of term.matchAll(/[a-z0-9]+|[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
      const token = seg[0]!;
      if (/^[a-z0-9]+$/.test(token)) {
        parts.push('"' + token + '"');
      } else if (token.length === 1) {
        parts.push('"' + token + '"');
      } else if (token.length <= 3) {
        for (let i = 0; i < token.length - 1; i++) parts.push('"' + token.slice(i, i + 2) + '"');
      } else {
        // Non-overlapping 2-char chunks allow compound Chinese queries like "复审流程"
        // to match "复审交接流程" in FTS5 while passage() ranks literal matches first.
        for (let i = 0; i < token.length; i += 2) {
          parts.push('"' + (i + 2 <= token.length ? token.slice(i, i + 2) : token.slice(-2)) + '"');
        }
      }
    }
    if (!parts.length) return undefined; // Symbols-only query falls back to exact scan.
    clauses.push(parts.join(' AND '));
  }
  return clauses.length ? clauses.join(' AND ') : undefined;
}

function expandTermChunks(terms: string[]): string[] | undefined {
  let expanded = false;
  const out: string[] = [];
  for (const t of terms) {
    if (/^[\u4e00-\u9fff\u3400-\u4dbf]{4,}$/.test(t)) {
      expanded = true;
      for (let i = 0; i < t.length; i += 2) out.push(i + 2 <= t.length ? t.slice(i, i + 2) : t.slice(-2));
    } else {
      out.push(t);
    }
  }
  return expanded ? [...new Set(out)] : undefined;
}

export function passage(content: string, terms: string[], ftsRank?: number) {
  const folded = content.toLowerCase();
  let activeTerms = terms;
  let exact = terms.every(t => folded.includes(t));
  if (!exact) {
    const chunks = expandTermChunks(terms);
    if (!chunks || !chunks.every(t => folded.includes(t))) return;
    activeTerms = chunks;
  }
  const primary = activeTerms[0]!;
  let priority = exact ? 2 : 0;
  let line = folded.slice(0, Math.max(0, folded.indexOf(primary))).split('\n').length;
  const rows = content.split('\n');
  let bestRowScore = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.toLowerCase();
    if (!activeTerms.every(t => row.includes(t))) continue;
    const score = /^(?:title:\s|#\s)/.test(row) ? 3 : /^#{2,3}\s|^tags:\s/.test(row) ? 2 : 1;
    if (score > bestRowScore) { bestRowScore = score; line = i + 1; }
    if (bestRowScore === 3) break;
  }
  priority += bestRowScore;
  const density = Math.min(...activeTerms.map(t => folded.split(t, 65).length - 1)) / Math.max(1, folded.length);
  const bm25Boost = ftsRank !== undefined && Number.isFinite(ftsRank) ? -ftsRank : 0;
  const row = rows[line - 1] ?? '';
  const start = Math.max(0, row.toLowerCase().indexOf(primary) - 60);
  return {priority, density, bm25Boost, line, excerpt: row.slice(start, start + 240).trim()};
}
