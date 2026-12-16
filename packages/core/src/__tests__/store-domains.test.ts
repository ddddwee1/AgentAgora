import { describe, expect, it } from 'vitest';
import { WorkspaceStateStore } from '../store/state-store.js';

describe('state store domain composition', () => {
  it('distinguishes missing required lookup keys from optional list filters', () => {
    const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
    try {
      expect(() => Reflect.apply(store.listBoardItems, store, [undefined])).toThrow();
      const contract = {
        contractId: 'c', publisherProjectId: 'p', publishedByAgentId: 'p/pm', schemaPayload: '{}',
      };
      store.publishContract(contract);
      store.publishContract(contract);
      expect(store.getContract('c', undefined)?.revision).toBe(2);
      expect(store.getContract('c', 1)?.revision).toBe(1);
      for (const checksPassed of [null, false, true]) {
        const artifact = store.createArtifact({
          taskId: 't', attemptId: 'a', kind: 'report', versionRef: 'ref', checksPassed,
        });
        expect(store.getArtifact(artifact.artifactId)?.checksPassed).toBe(checksPassed);
      }
    } finally {
      store.close();
    }
  });

  it('rolls back nested cross-domain writes, hooks, events and generation allocation together', () => {
    const log: string[] = [];
    const store = new WorkspaceStateStore({
      workspaceId: 'one', dbPath: ':memory:', onEventCommitted: ev => log.push(ev.eventType),
    });
    try {
      store.transaction(() => {
        store.appendEvent('outer', {});
        store.onAfterCommit(() => log.push('committed'));
        expect(() => store.transaction(() => {
          store.upsertProject({ projectId: 'p', name: 'P', rootDir: '/p', pmAgentId: 'p/pm' });
          store.setSetting('rollback', true);
          store.allocateConnectionGeneration('host');
          store.nextDirectoryWriteGeneration('/p');
          store.appendEvent('nested', {});
          store.onAfterCommit(() => log.push('wrong'));
          store.onRollback(() => log.push('first'));
          store.onRollback(() => log.push('second'));
          throw new Error('rollback nested');
        })).toThrow('rollback nested');
        expect(log).toEqual(['second', 'first']);
        expect(store.getSetting('rollback')).toBeUndefined();
        expect(store.listProjects()).toEqual([]);
        expect(store.allocateConnectionGeneration('host')).toBe(1);
        expect(store.nextDirectoryWriteGeneration('/p')).toBe(1);
      });
      expect(log).toEqual(['second', 'first', 'outer', 'committed']);
      expect(store.listEventsAfter(0).map(e => e.eventType)).toEqual(['outer']);
    } finally {
      store.close();
    }
  });

  it('limits patches and filters to declared columns and round-trips nullable fields', () => {
    const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
    try {
      const params = {
        taskId: 't', waveId: 'w', projectId: 'p', title: 'one', assignee: 'a', acceptor: 'b',
        acceptanceCriteria: 'c', readOnly: true, targetDir: '/p', required: false, revision: 77,
      };
      store.createTask(params);
      const patch = { projectId: 'other', required: true, targetDir: undefined, status: 'paused' as const };
      store.updateTask('t', patch);
      const filter = { projectId: 'p', title: 'ignored', workspaceId: 'other' };
      expect(store.listTasks(filter)).toMatchObject([{
        revision: 1, projectId: 'p', readOnly: true, required: false, status: 'paused', targetDir: '/p',
      }]);
      expect(store.updateTask('t', { targetDir: null }).targetDir).toBeNull();
      const nativeRef = { nativeRequestId: 0, connectionGeneration: 1, connectionInstanceId: 'conn', turnId: 'turn' };
      const { approvalId } = store.createApproval({
        summary: 'operation', nativeRef, targetKind: 'native_tool', expiresAt: null,
      });
      const approval = store.getApproval(approvalId);
      expect(approval?.nativeRef).toEqual(nativeRef);
      expect(approval).not.toHaveProperty('nativeRequestId');
      expect(approval?.decision).toBeNull();
    } finally {
      store.close();
    }
  });
});

it('schedules only unsettled worktree operations in original order without losing completed history', () => {
  const s = new WorkspaceStateStore({workspaceId:'worktrees',dbPath:':memory:'});
  try {
    const phases = ['completed','prepared_intent','failed_clean','executing','unknown','verifying','reconciled'] as const;
    for (const phase of phases) s.createWorktreeOperationIntent({intentId:phase, phase, operationType:'merge',
      worktreeId:'wt', taskId:'task', projectId:'p', targetDir:'/repo', writeGeneration:1,holderAgentId:'w'});
    expect(s.listUnsettledWorktreeOperations().map(op => op.phase)).toEqual(['prepared_intent','executing','unknown','verifying']);
    expect(s.listWorktreeOperationIntents()).toHaveLength(phases.length);
    s.updateWorktreeOperationIntent('unknown', {phase:'reconciled'});
    expect(s.listUnsettledWorktreeOperations()).toHaveLength(3);
  } finally {s.close();}
});

it('drops a rejected provider session from both the current and saved scopes only', () => {
  const store = new WorkspaceStateStore({workspaceId:'ws',dbPath:':memory:'});
  try {
    const hostSessionId='ws:chief';
    const save = (id:string) => store.upsertSessionCheckpoint({
      hostSessionId, agentId:'chief', engineKind:'agy-acp', nativeSessionId:id, principalGeneration:1,
      lastTaskId:'iso:v1:task_exec:' + id,
    });
    save('bad');
    save('good');
    save('bad');
    store.clearSessionCheckpoint(hostSessionId, 'bad');
    expect(store.getSessionCheckpoint(hostSessionId)).toBeNull();
    expect(store.getSessionCheckpoint(hostSessionId,'iso:v1:task_exec:bad')).toBeNull();
    expect(store.getSessionCheckpoint(hostSessionId,'iso:v1:task_exec:good')?.nativeSessionId).toBe('good');
    store.clearSessionCheckpoint(hostSessionId);
    expect(store.getSessionCheckpoint(hostSessionId,'iso:v1:task_exec:good')).toBeNull();
  } finally { store.close(); }
});
