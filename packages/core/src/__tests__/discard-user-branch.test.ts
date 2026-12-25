// Discarding a copy whose member switched to another branch and left changes uncommitted.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commandReceipt } from '../../../cli/src/tui/results.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

describe('discarding a copy that worked on another branch', () => {
  it('leaves a branch that the member switched to unchanged, and saves uncommitted work on a branch of its own', () => {
    const env = makeGitWorkspace();
    const { store } = env.org;
    const pm = store.getPrincipal(store.getProject('core')!.pmAgentId!)!;
    const { waveId } = store.createWave({ goal: 'g' });
    const task = store.createTask({ waveId, projectId: 'core', assignee: 'core/named', title: 'work in a copy', acceptanceCriteria: 'ok' });
    const { worktree } = env.org.worktreeManager.createWorktree(pm, 'copy-' + task.taskId, { projectId: 'core', taskId: task.taskId, agentId: 'core/named' });
    store.updateTask(task.taskId, { status: 'failed' });
    // An existing branch of the user's, which the member switched to in the copy.
    git(env.root, 'branch', 'release');
    git(worktree.worktreePath, 'switch', '-q', 'release');
    writeFileSync(join(worktree.worktreePath, 'draft.txt'), 'never committed\n');
    const before = git(env.root, 'rev-parse', 'release');
    const result = env.org.worktreeManager.discardWorktree(pm, 'd1', { worktreeId: worktree.worktreeId });
    expect(git(env.root, 'rev-parse', 'release')).toBe(before);
    expect(result).toMatchObject({ savedChanges: true, workBranch: 'release', keptBranches: [worktree.branchName + '-saved'] });
    expect(git(env.root, 'show', worktree.branchName + '-saved:draft.txt')).toBe('never committed');
  });
});
