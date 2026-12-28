// A temporary file that Claude Code left behind is no change of the member's: it is neither reported nor saved.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { observeCheckout } from '../git/git.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function repo() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-scratch-')));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'start');
  return dir;
}

describe('the changes of a turn', () => {
  it('leave out what Claude Code keeps in its folder for writes, at the top and in a project folder', async () => {
    const dir = repo();
    for (const at of ['.claude/.cc-writes', 'app/.claude/.cc-writes']) {
      mkdirSync(join(dir, at), { recursive: true });
      writeFileSync(join(dir, at, 'a.ts.tmp.1234'), 'half');
    }
    mkdirSync(join(dir, 'app'), { recursive: true });
    writeFileSync(join(dir, 'app', 'a.ts'), 'done');
    writeFileSync(join(dir, '.claude', 'settings.json'), '{}');
    expect([...(await observeCheckout(dir))!.paths].sort()).toEqual(['.claude/settings.json', 'app/a.ts']);
    expect([...(await observeCheckout(join(dir, 'app')))!.paths]).toEqual(['a.ts']);
  });

  it.runIf(process.platform === 'linux')('leave out the files with which its sandbox holds a place during a command, and nothing else', async () => {
    const dir = repo();
    const put = (path: string, mode: number, text = '') => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text, { mode });
    };
    for (const held of ['.mcp.json', '.gitmodules', '.claude/settings.json', '中文/.bashrc', '中文/.claude/agents']) put(held, 0o444);
    // One can be written, one has contents, one does not lie where the sandbox holds a place.
    put('中文/.gitkeep', 0o644); put('.claude/settings.local.json', 0o444, '{}'); put('empty.txt', 0o444);
    expect([...(await observeCheckout(dir))!.paths].sort()).toEqual(['.claude/settings.local.json', 'empty.txt', '中文/.gitkeep']);
    expect([...(await observeCheckout(join(dir, '中文')))!.paths]).toEqual(['.gitkeep']);
  });
});
