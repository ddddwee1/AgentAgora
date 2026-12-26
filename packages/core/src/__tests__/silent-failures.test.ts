// A failure that is caught and dropped must say why it may go. Any other goes to the log (logFailure), or on to the
// caller.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

function sources(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '__tests__', 'test', 'coverage'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sources(path, found);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.(test|d)\.ts$/.test(entry.name)) found.push(path);
  }
  return found;
}

const comment = /\/\/|\/\*/;

/** Lines with a handler that does nothing and gives no reason: in it, after it on its line, or on the line before. */
function silent(text: string): number[] {
  const lines = text.split('\n'), found: number[] = [];
  const handlers = [/catch\s*(?:\([^)]*\))?\s*\{\s*\}/g, /\.catch\(\s*\(\s*\w*\s*\)\s*=>\s*(?:\{\s*\}|undefined|null|void 0)\s*\)/g];
  for (const pattern of handlers) {
    for (const match of text.matchAll(pattern)) {
      const line = text.slice(0, match.index).split('\n').length;
      const rest = lines[line - 1]!.slice(lines[line - 1]!.indexOf(match[0].split('\n')[0]!) + match[0].length);
      const before = lines[line - 2]?.trim() ?? '';
      if (!comment.test(rest) && !/^(\/\/|\/\*|\*)/.test(before)) found.push(line);
    }
  }
  return found.sort((a, b) => a - b);
}

describe('caught failures', () => {
  it('are found when nothing says why they may go', () => {
    expect(silent('try { run(); } catch {}')).toEqual([1]);
    expect(silent('try {\n  run();\n} catch (error) {\n}\n')).toEqual([3]);
    expect(silent('void close().catch(() => {});\nvoid stop().catch(() => undefined);\nlist().catch((e) => null);')).toEqual([1, 2, 3]);
    expect(silent('try { run(); } catch { /* the work goes on */ }')).toEqual([]);
    expect(silent('void close().catch(() => {}); // closed by the sweep')).toEqual([]);
    expect(silent('// closed by the sweep\nvoid close().catch(() => {});')).toEqual([]);
    expect(silent('void close().catch(logFailure("session", "not closed"));')).toEqual([]);
    expect(silent('try { return read(); } catch { return undefined; }')).toEqual([]);
  });

  it('say why they may go, everywhere in the code', () => {
    const files = [...sources(join(root, 'packages')), ...sources(join(root, 'remote'))];
    expect(files.length).toBeGreaterThan(100);
    const unexplained = files.flatMap((file) => silent(readFileSync(file, 'utf8')).map((line) => relative(root, file) + ':' + line));
    expect(unexplained).toEqual([]);
  });
});
