// The stand-in itself: it delays and acts only for its own repository, and keeps Git's result.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { slowGit } from './slow-git.js';

const repo = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-sg-')));
  for (const args of [['init', '-q', '-b', 'dev'], ['config', 'user.email', 't@example.invalid'], ['config', 'user.name', 'T'],
    ['commit', '-q', '--allow-empty', '-m', 'initial']]) execFileSync('git', args, { cwd: dir });
  return dir;
};

it('runs its lines around commits and merges of its own repository only', () => {
  const mine = repo(), other = repo();
  slowGit(mine, { commit: { before: ['touch before-commit'] }, merge: { after: ['touch after-merge', 'false'] } });
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: join(mine) });
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: other });
  expect(existsSync(join(mine, 'before-commit'))).toBe(true);
  expect(existsSync(join(other, 'before-commit'))).toBe(false);
  execFileSync('git', ['checkout', '-q', '-b', 'side'], { cwd: mine });
  writeFileSync(join(mine, 'f'), 'x');
  execFileSync('git', ['add', 'f'], { cwd: mine });
  execFileSync('git', ['commit', '-q', '-m', 'side'], { cwd: mine });
  execFileSync('git', ['checkout', '-q', 'dev'], { cwd: mine });
  // A failing line after the merge leaves its result alone, as with a post-merge hook.
  execFileSync('git', ['merge', '-q', '--no-edit', 'side'], { cwd: mine });
  expect(existsSync(join(mine, 'after-merge'))).toBe(true);
  // A commit message naming a merge is no merge.
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'merge'], { cwd: other });
  expect(existsSync(join(other, 'after-merge'))).toBe(false);
});

it('stops a commit when a line ahead of it fails, as a pre-commit hook does', () => {
  const mine = repo();
  slowGit(mine, { commit: { before: ['false'] } });
  expect(() => execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: mine, stdio: 'pipe' })).toThrow();
  expect(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: mine, encoding: 'utf8' }).trim()).toBe('1');
});
