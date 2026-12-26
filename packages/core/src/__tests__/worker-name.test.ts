// A member added under its bare name, as `agora worker add <project> <name>` does, can be named in a submission.
import { describe, expect, it } from 'vitest';
import { UserWorkspace } from '../workspace.js';
import { makeGitWorkspace } from './reliability-fixtures.js';

describe('naming the member of a submission', () => {
  it('finds a member by its bare name and one from the configuration by its short name', async () => {
    const assignees: string[] = [];
    const env = makeGitWorkspace({ onTurn: async (turn) => {
      const task = env.org.store.listTasks().find((t) => t.status === 'running')!;
      assignees.push(task.assignee);
      turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
        finalText: 'Done.\n[[agora:done:' + task.taskId + '|passed]]', timestamp: 1 });
    } });
    const pm = env.org.policyGate.projectCoordinator('core');
    env.org.topologyManager.createWorker(pm, 'add-bare', { agentId: 'bare', projectId: 'core' });
    const user = new UserWorkspace(env.org);
    await user.submit('user:cli', 'one', { text: 'check it', projectId: 'core', worker: 'bare' });
    await user.submit('user:cli', 'two', { text: 'check it', projectId: 'core', worker: 'named' });
    expect(assignees).toEqual(['bare', 'core/named']);
    await expect(user.submit('user:cli', 'three', { text: 'check it', projectId: 'core', worker: 'nobody' }))
      .rejects.toThrow('请指定一位本项目的活跃成员');
  });
});
