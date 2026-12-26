// A hook commits a deletion of a file with special characters in its name, and runs past the time limit. The index
// follows the hook's commit, and what the user staged meanwhile stays staged.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitLimits } from '../worktree/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

describe('follow() with unusual names, a deletion and a staged change of the user', () => {
  const limit = gitLimits.hooks;
  beforeEach(() => { gitLimits.hooks = 1500; });
  afterEach(() => { gitLimits.hooks = limit; });

  it('leaves the index matching HEAD for the hook paths and keeps what the user staged', async () => {
    const env = makeGitWorkspace();
    const odd = 'a*b :x [1].md';
    writeFileSync(join(env.root, odd), 'odd\n');
    writeFileSync(join(env.root, 'VERSION'), '1\n');
    writeFileSync(join(env.root, 'mine.txt'), 'mine\n');
    git(env.root, 'add', '--', odd, 'VERSION', 'mine.txt');
    git(env.root, 'commit', '-qm', 'files');
    // The user stages a change of their own.
    writeFileSync(join(env.root, 'mine.txt'), 'staged by the user\n');
    git(env.root, 'add', 'mine.txt');
    const hook = join(env.root, '.git/hooks/pre-commit');
    writeFileSync(hook, ['#!/bin/sh', '[ -n "$WARM" ] && exit 0',
      'git rm -q --cached -- "a*b :x [1].md"', 'echo 2 > VERSION', 'git add VERSION',
      'git -c core.hooksPath=/dev/null commit -q -m "hook: own commit"', 'sleep 4', ''].join('\n'), { mode: 0o755 });
    execFileSync(hook, { env: { ...process.env, WARM: '1' } });
    writeFileSync(join(env.root, 'README.md'), 'changed by the member\n');
    const error = await env.org.worktreeManager.commit('core', ['README.md'], 'update readme', 'user:cli').then(() => null, (e) => e);
    const staged = git(env.root, 'diff', '--cached', '--name-status');
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    expect(staged).toBe('M\tmine.txt');
  }, 20_000);
});
