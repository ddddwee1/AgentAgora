import type { Artifact, PoolStatusSnapshot, Task, WorkspaceSnapshot, TurnFinalOutputSummary } from '@agora/protocol';
import { nativeAllowOptions } from '@agora/protocol';
import { SqlStore } from './sql-store.js';
import { IdentityStore } from './identity.js';
import { TasksStore } from './tasks.js';
import { DependenciesStore } from './dependencies.js';
import { ExecutionsStore } from './executions.js';
import { InteractionsStore } from './interactions.js';
import { CollaborationStore } from './collaboration.js';
import { WorktreeStore } from './worktrees.js';
import { WorkspaceStore } from './workspace.js';
import type { AutomaticTree } from '../worktree/automatic-tree.js';

export * from './records.js';
export { computePayloadHash, type WorkspaceStateStoreOptions } from './sql-store.js';

// Domains contribute stateless methods only. They all run on the same connection,
// transaction stack and event queue. Keep the original prototype API for callers.
export interface WorkspaceStateStore extends
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore, WorktreeStore {}

export class WorkspaceStateStore extends SqlStore {
  /** Captures a consistent point-in-time snapshot (`snapshotSeq = N`) for `agora attach` catch-up. */
  buildSnapshot(scheduler: PoolStatusSnapshot, residentAgentIds: readonly string[] = [],
    view?: 'tui' | 'refresh'): WorkspaceSnapshot {
    return this.readSnapshot(() => {
      const snapshotSeq = this.getLatestWorkspaceSeq();
      const outputRows = view === 'refresh' ? [] : this.db.prepare(
        "SELECT workspace_seq, event_type, payload_json, created_at FROM events " +
        "WHERE workspace_id = ? AND workspace_seq <= ? AND event_type IN ('turn.message_final', 'turn.terminal') " +
        "ORDER BY workspace_seq DESC LIMIT 400").all(this.workspaceId, snapshotSeq);

      // Replay in order so the latest explicit message replaces preliminary progress.
      const byTurn = new Map<string, TurnFinalOutputSummary>();
      for (const row of outputRows.reverse()) {
        const p = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const turnId = String(p.turnId ?? '');
        const key = turnId || 'seq:' + row.workspace_seq;
        const explicit = row.event_type === 'turn.message_final';
        const text = String((explicit ? p.text : p.turnError ?? p.finalText) ?? '');
        if (!text || (!explicit && byTurn.has(key))) continue;
        byTurn.set(key, {
          workspaceSeq: Number(row.workspace_seq), turnId, text, createdAt: Number(row.created_at),
          taskId: typeof p.taskId === 'string' ? p.taskId : null,
          agentId: typeof p.agentId === 'string' ? p.agentId : null,
        });
      }
      const recentTurnOutputs = [...byTurn.values()]
        .sort((a, b) => a.workspaceSeq - b.workspaceSeq)
        .slice(-200);

      const artifacts = view ? [] : this.listArtifacts();
      const verdicts = new Map(artifacts.map(a => [a.taskId, a.verdict]));
      if (view) {
        for (const row of this.db.prepare('SELECT task_id, verdict FROM artifacts WHERE workspace_id = ? ORDER BY created_at, rowid')
          .iterate(this.workspaceId)) verdicts.set(String(row.task_id), row.verdict as Artifact['verdict']);
      }
      const meta = new Map(this.db.prepare(`SELECT key, value FROM workspace_settings
        WHERE workspace_id = ? AND (key GLOB 'autoTree:*' OR key GLOB 'reviewHold:*' OR key GLOB 'usage:*'
          OR key GLOB 'files:*' OR key GLOB 'turnError:*' OR key GLOB 'startupError:*' OR key GLOB 'checkResult:*' OR key = 'local.trust')`).all(this.workspaceId)
        .map(row => [String(row.key), JSON.parse(String(row.value)) as unknown]));
      return {
        workspaceId: this.workspaceId,
        daemonEpoch: this.daemonEpoch,
        snapshotSeq,
        usage: meta.get('usage:workspace') as WorkspaceSnapshot['usage'],
        trust: (meta.get('local.trust') ?? 'strict') as WorkspaceSnapshot['trust'],
        capturedAt: this.clock.now(),
        scheduler,
        waves: view ? [] : this.listWaves().map(({ activeIntervalStartedAt: _a, cancelledByUser: _c, ...w }) => w),
        tasks: this.listTasks().map(({ prePauseStatus: _p, pausedAt: _pa, targetDir: _td, delivery: _d, helper: _h, ...task }): Task => {
          task.progress = meta.get('usage:task:' + task.taskId) as Task['progress'];
          task.deliveryState = verdicts.get(task.taskId);
          if (task.status === 'failed') {
            task.startupError = meta.get('startupError:' + task.taskId) as Task['startupError'];
            task.turnError = meta.get('turnError:' + task.taskId) as Task['turnError'];
          }
          task.fileCount = meta.get('files:' + task.taskId) as Task['fileCount'];
          task.lastCheck = meta.get('checkResult:' + task.taskId) as Task['lastCheck'];
          const data = meta.get('autoTree:' + task.taskId) as AutomaticTree | undefined;
          const hold = task.status === 'paused' && meta.get('reviewHold:' + task.taskId);
          if (typeof hold === 'string') task.reviewHold = hold;
          if (!data || typeof data === 'string') return task;
          return { ...task, worktree: { id: data.id, issue: data.issue,
            phase: data.approved ? 'approved' : data.verify ? 'verifying' : data.prepared ? 'writing' : 'preparing' } };
        }),
        waitGroups: view ? [] : this.listWaitGroups(),
        dependencies: view ? [] : this.listDependencies().map(({ targetTaskId: _tt, summary: _s, ...d }) => d),
        externalDependencies: view ? [] : this.listExternalDependencies(),
        artifacts,
        approvals: this.listApprovals(view ? { decisionState: 'pending' } : undefined).map(({ hostSessionId: _h, options, ...a }) =>
          ({ ...a, allowOptions: nativeAllowOptions(options) })),
        userInputs: this.listUserInputs(view ? { status: 'pending' } : undefined),
        executionIntents: view ? [] : this.listExecutionIntents(),
        contracts: view ? [] : this.listContracts(),
        messages: view ? [] : this.listChannelMessages(undefined, 500),
        recentTurnOutputs,
        principals: this.listPrincipals(),
        projects: view ? [] : this.listProjects(),
        residentAgentIds: [...residentAgentIds],
      };
    });
  }

}

for (const domain of [
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore, WorktreeStore,
]) {
  for (const key of Object.getOwnPropertyNames(domain.prototype)) {
    if (key === 'constructor') continue;
    if (key in WorkspaceStateStore.prototype) throw new Error('Duplicate store method: ' + key);
    Object.defineProperty(WorkspaceStateStore.prototype, key, Object.getOwnPropertyDescriptor(domain.prototype, key)!);
  }
}
