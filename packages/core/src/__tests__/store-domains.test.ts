import { describe, expect, it } from 'vitest';
import { WorkspaceStateStore } from '../store/state-store.js';

describe('state store domain composition', () => {
  it('distinguishes missing required lookup keys from optional list filters', () => {
    const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
    try {
      store.createKbPromotionProposal({
        entryId: 'entry', sourceScope: 'project:p', snapshotHash: 'hash',
        nominatedBy: 'p/pm', markdownContent: 'text',
      });
      expect(store.listKbPromotionProposals(undefined)).toHaveLength(1);
      expect(Reflect.apply(store.getKbPromotionByApprovalId, store, [null])).toBeNull();
      expect(() => Reflect.apply(store.getKbPromotionProposal, store, [undefined])).toThrow();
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
