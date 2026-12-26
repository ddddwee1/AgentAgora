// Someone else commits a deletion of a file with special characters in its name while Agora's commit runs past the time
// limit. The index follows that commit, and what the user staged meanwhile stays staged.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitLimits } from '../worktree/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';
import { slowGit } from './slow-git.js';

describe('follow() with unusual names, a deletion and a staged change of the user', () => {
  const limit = gitLimits.long;
  beforeEach(() => { gitLimits.long = 1500; });
  afterEach(() => { gitLimits.long = limit; });

  it('leaves the index matching HEAD for the paths of the other commit and keeps what the user staged', async () => {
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
    // A deletion and a version are committed with an index of their own while Agora's commit waits.
    slowGit(env.root, { commit: { before: ['export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/other-index"', 'git read-tree HEAD', 'git rm -q --cached -- "a*b :x [1].md"', 'echo 2 > VERSION', 'git add VERSION',
      'git commit -q -m "user: own commit"', 'sleep 4'] } });
    writeFileSync(join(env.root, 'README.md'), 'changed by the member\n');
    const error = await env.org.worktreeManager.commit('core', ['README.md'], 'update readme', 'user:cli').then(() => null, (e) => e);
    const staged = git(env.root, 'diff', '--cached', '--name-status');
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    expect(staged).toBe('M\tmine.txt');
  }, 20_000);
});
