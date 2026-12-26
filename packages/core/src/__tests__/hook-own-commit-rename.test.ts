// A hook that renames a file in its own commit, then runs past the time limit.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitLimits } from '../worktree/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

const hook = (root: string, name: string, ...lines: string[]) => {
  const file = join(root, '.git/hooks', name);
  writeFileSync(file, ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', ...lines, ''].join('\n'), { mode: 0o755 });
  execFileSync(file, { env: { ...process.env, WARM: '1' } });
};

describe('follow() after a hook commit that renames a file', () => {
  const limit = gitLimits.hooks;
  beforeEach(() => { gitLimits.hooks = 1500; });
  afterEach(() => { gitLimits.hooks = limit; });

  it('leaves the index matching HEAD for both sides of the rename', async () => {
    const env = makeGitWorkspace();
    writeFileSync(join(env.root, 'CHANGELOG.md'), 'line one\nline two\nline three\nline four\n');
    git(env.root, 'add', 'CHANGELOG.md');
    git(env.root, 'commit', '-qm', 'changelog');
    // The hook renames a file of its own (as a release or docs hook may) and commits through the index Git gave it.
    hook(env.root, 'pre-commit',
      'git mv CHANGELOG.md CHANGES.md',
      'git -c core.hooksPath=/dev/null commit -q -m "hook: rename changelog"',
      'sleep 4');
    writeFileSync(join(env.root, 'README.md'), 'changed by the member\n');
    const error = await env.org.worktreeManager.commit('core', ['README.md'], 'update readme', 'user:cli').then(() => null, (e) => e);
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    // Nothing should be left staged that would undo the hook's commit in the user's next commit.
    expect(git(env.root, 'diff', '--cached', '--name-status')).toBe('');
  }, 20_000);
});
