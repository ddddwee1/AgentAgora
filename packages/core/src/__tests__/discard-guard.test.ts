// A task whose copy was discarded never runs again, also when it could not run yet.
import { describe, expect, it } from 'vitest';
import { makeGitWorkspace } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the task of a discarded copy', () => {
  it('fails a requeued task of a discarded copy, also when its project was archived after the discard', async () => {
    const env = makeGitWorkspace();
    const { store } = env.org;
    const pm = store.getPrincipal(store.getProject('core')!.pmAgentId!)!;
    const chief = store.getPrincipal('chief')!;
    const { waveId } = store.createWave({ goal: 'g' });
    const task = store.createTask({ waveId, projectId: 'core', assignee: 'core/named', title: 'work in a copy', acceptanceCriteria: 'ok' });
    const { worktree } = env.org.worktreeManager.createWorktree(pm, 'copy-' + task.taskId, { projectId: 'core', taskId: task.taskId, agentId: 'core/named' });
    store.updateTask(task.taskId, { status: 'failed' });
    env.org.worktreeManager.discardWorktree(pm, 'discard', { worktreeId: worktree.worktreeId });
    env.org.topologyManager.setProjectStatus(chief, 'archive-1', { projectId: 'core', status: 'archived' });
    store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
    const summary = await Promise.race([env.org.runWave(waveId), sleep(5000).then(() => ({ status: 'still running after 5 s', reason: '' }))]);
    expect(store.getTask(task.taskId)!.status).toBe('failed');
  });
});
