// Someone else commits while Agora's commit runs past the time limit. The index stays taken by Agora's commit, so the
// other commit has an index of its own, as a tool that commits without the index has. The index of the checkout does
// not follow it by itself.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitLimits } from '../worktree/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';
import { slowGit } from './slow-git.js';

describe('a commit past the time limit while someone else commits', () => {
  const limit = gitLimits.long;
  beforeEach(() => { gitLimits.long = 1500; });
  afterEach(() => { gitLimits.long = limit; });

  it('leaves no staged change behind for a tracked file that the other commit took', async () => {
    const env = makeGitWorkspace();
    slowGit(env.root, { commit: { before: ['export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/other-index"', 'git read-tree HEAD', 'git add README.md new.txt', 'git commit -q -m "user: commit the work"', 'sleep 4'] } });
    writeFileSync(join(env.root, 'README.md'), 'changed by the member\n');
    writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
    const error = await env.org.worktreeManager.commit('core', ['README.md', 'new.txt'], 'update readme', 'user:cli').then(() => null, (e) => e);
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    // The other commit took both files. Nothing should be left staged that would undo it in the user's next commit.
    expect(git(env.root, 'diff', '--cached', '--name-only')).toBe('');
  }, 20_000);
});
