// A hook that makes a commit of its own and then runs past the time limit.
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

describe('a hook past the time limit that commits for itself', () => {
  const limit = gitLimits.hooks;
  beforeEach(() => { gitLimits.hooks = 1500; });
  afterEach(() => { gitLimits.hooks = limit; });

  it('leaves no staged change behind for a tracked file that the hook commit took', async () => {
    const env = makeGitWorkspace();
    hook(env.root, 'pre-commit', 'git -c core.hooksPath=/dev/null commit -q --allow-empty -m "hook: bump build number"', 'sleep 4');
    writeFileSync(join(env.root, 'README.md'), 'changed by the member\n');
    writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
    const error = await env.org.worktreeManager.commit('core', ['README.md', 'new.txt'], 'update readme', 'user:cli').then(() => null, (e) => e);
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    // The hook's commit took both files. Nothing should be left staged that would undo it in the user's next commit.
    expect(git(env.root, 'diff', '--cached', '--name-only')).toBe('');
  }, 20_000);
});
