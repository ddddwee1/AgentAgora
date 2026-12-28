import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { givesOpinion } from '../runtime/write-scope.js';
import { WorkspaceStateStore } from '../store/state-store.js';

describe('state store domain composition', () => {
  it('distinguishes missing required lookup keys from optional list filters', () => {
    const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
    try {
      expect(() => Reflect.apply(store.listBoardItems, store, [undefined])).toThrow();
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

  it('takes over the tasks that an earlier release kept read-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agora-older-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'state.sqlite');
    const before = new WorkspaceStateStore({ workspaceId: 'one', dbPath });
    const add = (taskId: string, status: 'ready' | 'paused' | 'succeeded', extra = {}) => {
      before.createTask({ taskId, waveId: 'w', projectId: 'p', title: taskId, assignee: 'a', acceptanceCriteria: 'c', ...extra });
      before.updateTask(taskId, { status });
    };
    const helper = (action: string) => ({ helper: { parent: 'writer', parentRevision: 1, action } });
    add('writer', 'ready', { targetDir: '/p' });
    add('repair', 'ready', helper('review'));
    add('review', 'ready', helper('review'));
    add('advice', 'ready', helper('ask'));
    add('consult', 'ready');
    add('goal', 'paused');
    add('done', 'succeeded');
    before.setSetting('consult:consult', { action: 'review' });
    before.setSetting('readOnly.wave:w', true);
    before.close();
    const db = new DatabaseSync(dbPath);
    db.exec("ALTER TABLE tasks ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;" +
      "UPDATE tasks SET read_only=1 WHERE task_id NOT IN ('writer','repair')");
    db.close();
    // Once on the first start, and nothing more on the next.
    for (let start = 0; start < 2; start++) {
      const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath });
      try {
        const own = (id: string) => store.getTask(id)!.repoWrite === false;
        // Unfinished work that was not to change the project gets a directory of its own. What has ended stays as it was.
        expect(['writer', 'repair', 'review', 'advice', 'consult', 'goal', 'done'].filter(own)).toEqual(['goal']);
        // A review that repairs is told apart from one that only gives an opinion.
        expect(['writer', 'repair', 'review', 'advice', 'consult'].filter((id) => givesOpinion(store, store.getTask(id)!)))
          .toEqual(['review', 'advice', 'consult']);
        expect(store.getTask('repair')!.helper).toMatchObject({ action: 'review', fix: true });
        expect(store.getTask('writer')!.targetDir).toBe('/p');
        expect(store.getSetting('readOnly.wave:w')).toBeUndefined();
        expect(store.createTask({ waveId: 'w', projectId: 'p', title: 'next', assignee: 'a', acceptanceCriteria: 'c' }).repoWrite).not.toBe(false);
      } finally { store.close(); }
    }
  });

  it('limits patches and filters to declared columns and round-trips nullable fields', () => {
    const store = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
    try {
      const params = {
        taskId: 't', waveId: 'w', projectId: 'p', title: 'one', assignee: 'a',
        acceptanceCriteria: 'c', targetDir: '/p', required: false, revision: 77,
      };
      store.createTask(params);
      const patch = { projectId: 'other', required: true, targetDir: undefined, status: 'paused' as const };
      store.updateTask('t', patch);
      const filter = { projectId: 'p', title: 'ignored', workspaceId: 'other' };
      expect(store.listTasks(filter)).toMatchObject([{
        revision: 1, projectId: 'p', required: false, status: 'paused', targetDir: '/p',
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
