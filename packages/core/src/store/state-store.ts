import type { PoolStatusSnapshot, Task, WorkspaceSnapshot, TurnFinalOutputSummary } from '@agora/protocol';
import { nativeAllowOptions } from '@agora/protocol';
import { SqlStore } from './sql-store.js';
import { IdentityStore } from './identity.js';
import { TasksStore } from './tasks.js';
import { DependenciesStore } from './dependencies.js';
import { ExecutionsStore } from './executions.js';
import { InteractionsStore } from './interactions.js';
import { CollaborationStore } from './collaboration.js';
import { WorkspaceStore } from './workspace.js';
import { AssetsStore } from './assets.js';
import type { AutomaticTree } from '../worktree/automatic-tree.js';

export * from './records.js';
export { computePayloadHash, type WorkspaceStateStoreOptions } from './sql-store.js';

// Domains contribute stateless methods only. They all run on the same connection,
// transaction stack and event queue. Keep the original prototype API for callers.
export interface WorkspaceStateStore extends
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore, AssetsStore {}

export class WorkspaceStateStore extends SqlStore {
  /** Captures a consistent point-in-time snapshot (`snapshotSeq = N`) for `agora attach` catch-up. */
  buildSnapshot(scheduler: PoolStatusSnapshot, residentAgentIds: readonly string[] = []): WorkspaceSnapshot {
    return this.transaction(() => {
      const snapshotSeq = this.getLatestWorkspaceSeq();
      const outputRows = this.db
        .prepare(
          `SELECT workspace_seq, event_type, payload_json, created_at
           FROM events
           WHERE workspace_id = ? AND workspace_seq <= ? AND event_type IN ('turn.message_final', 'turn.terminal')
           ORDER BY workspace_seq DESC
           LIMIT 400`,
        )
        .all(this.workspaceId, snapshotSeq) as Array<{
        workspace_seq: number;
        event_type: string;
        payload_json: string;
        created_at: number;
      }>;

      // Deduplicate per turnId: prefer explicit `turn.message_final.text`, fall back to non-empty `turn.terminal.finalText`
      const byTurn = new Map<string, TurnFinalOutputSummary & { fromMessageFinal: boolean }>();
      for (const r of outputRows.reverse()) {
        const p = JSON.parse(r.payload_json) as Record<string, unknown>;
        const turnId = String(p.turnId ?? '');
        const isMsgFinal = r.event_type === 'turn.message_final';
        const text = isMsgFinal ? String(p.text ?? '') : String(p.finalText ?? '');
        if (!text) continue;
        const key = turnId || `seq:${r.workspace_seq}`;
        const existing = byTurn.get(key);
        if (!existing || (isMsgFinal && !existing.fromMessageFinal)) {
          byTurn.set(key, {
            workspaceSeq: Number(r.workspace_seq),
            turnId,
            taskId: typeof p.taskId === 'string' ? p.taskId : null,
            agentId: typeof p.agentId === 'string' ? p.agentId : null,
            text,
            createdAt: Number(r.created_at),
            fromMessageFinal: isMsgFinal,
          });
        }
      }
      const recentTurnOutputs = [...byTurn.values()]
        .sort((a, b) => a.workspaceSeq - b.workspaceSeq)
        .slice(-200)
        .map(({ fromMessageFinal: _f, ...rest }) => rest);

      return {
        workspaceId: this.workspaceId,
        daemonEpoch: this.daemonEpoch,
        snapshotSeq,
        capturedAt: this.clock.now(),
        scheduler,
        waves: this.listWaves().map(({ activeIntervalStartedAt: _a, cancelledByUser: _c, ...w }) => w),
        tasks: this.listTasks().map(({ prePauseStatus: _p, pausedAt: _pa, targetDir: _td, ...task }): Task => {
          const data = this.getSetting<AutomaticTree>('autoTree:' + task.taskId);
          if (!data) return task;
          return { ...task, worktree: { id: data.id, issue: data.issue,
            phase: data.approved ? 'approved' : data.verify ? 'verifying' : data.prepared ? 'writing' : 'preparing' } };
        }),
        waitGroups: this.listWaitGroups(),
        dependencies: this.listDependencies().map(({ targetTaskId: _tt, summary: _s, ...d }) => d),
        externalDependencies: this.listExternalDependencies(),
        artifacts: this.listArtifacts(),
        approvals: this.listApprovals().map(({ hostSessionId: _h, options, ...a }) =>
          ({ ...a, allowOptions: nativeAllowOptions(options) })),
        userInputs: this.listUserInputs(),
        executionIntents: this.listExecutionIntents(),
        contracts: this.listContracts(),
        messages: this.listChannelMessages(undefined, 500),
        recentTurnOutputs,
        principals: this.listPrincipals(),
        projects: this.listProjects(),
        residentAgentIds: [...residentAgentIds],
      };
    });
  }

}

for (const domain of [
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore, AssetsStore,
]) {
  for (const key of Object.getOwnPropertyNames(domain.prototype)) {
    if (key === 'constructor') continue;
    if (key in WorkspaceStateStore.prototype) throw new Error('Duplicate store method: ' + key);
    Object.defineProperty(WorkspaceStateStore.prototype, key, Object.getOwnPropertyDescriptor(domain.prototype, key)!);
  }
}
