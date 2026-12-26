// Someone else renames a file in a commit while Agora's commit runs past the time limit.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitLimits } from '../worktree/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';
import { slowGit } from './slow-git.js';

describe('follow() after another commit that renames a file', () => {
  const limit = gitLimits.long;
  beforeEach(() => { gitLimits.long = 1500; });
  afterEach(() => { gitLimits.long = limit; });

  it('leaves the index matching HEAD for both sides of the rename', async () => {
    const env = makeGitWorkspace();
    writeFileSync(join(env.root, 'CHANGELOG.md'), 'line one\nline two\nline three\nline four\n');
    git(env.root, 'add', 'CHANGELOG.md');
    git(env.root, 'commit', '-qm', 'changelog');
    // A file is renamed in a commit of its own, with an index of its own, while Agora's commit waits.
    slowGit(env.root, { commit: { before: ['export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/other-index"', 'git read-tree HEAD', 'git mv CHANGELOG.md CHANGES.md', 'git commit -q -m "user: rename changelog"', 'sleep 4'] } });
    writeFileSync(join(env.root, 'README.md'), 'changed by the member\n');
    const error = await env.org.worktreeManager.commit('core', ['README.md'], 'update readme', 'user:cli').then(() => null, (e) => e);
    expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
    // Nothing should be left staged that would undo the other commit in the user's next commit.
    expect(git(env.root, 'diff', '--cached', '--name-status')).toBe('');
  }, 20_000);
});
