import { required, fields } from '../support.js';
import type { ActorKey, Artifact, Attempt, ExecutionIntent, TurnRecord } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import type { DirectoryLockRecord } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input, type Patch } from './sql-store.js';

export abstract class ExecutionsStore extends SqlStore {
  createAttempt(params: Input<Attempt,
    'taskId' | 'taskRevision' | 'executorAgentId' | 'turnId',
    'attemptId' | 'retryReason'>): Attempt {
    const now = this.clock.now();
    const attemptId = params.attemptId ?? `att-${randomUUID().slice(0, 8)}`;
    this.insert('attempts', {
      attemptId, ...fields(params, 'taskId', 'taskRevision', 'executorAgentId', 'turnId'), status: 'running',
      retryReason: params.retryReason ?? null, startedAt: now, endedAt: null,
    });
    return this.getAttempt(attemptId)!;
  }

  getAttempt(attemptId: string): Attempt | null {
    return this.one('attempts', { attemptId });
  }

  listAttempts(taskId?: string): Attempt[] {
    return this.select('attempts', taskId ? { taskId } : {}, 'started_at, rowid');
  }

  updateAttemptStatus(attemptId: string, status: Attempt['status'], endedAt?: number | null): Attempt {
    required(this.getAttempt(attemptId), 'Attempt', attemptId);
    const nextEnded = endedAt !== undefined ? endedAt : status === 'running' || status === 'cancelling' ? null : this.clock.now();
    this.db
      .prepare(`UPDATE attempts SET status = ?, ended_at = ? WHERE workspace_id = ? AND attempt_id = ?`)
      .run(status, nextEnded, this.workspaceId, attemptId);
    return this.getAttempt(attemptId)!;
  }

  upsertTurnRecord(turn: TurnRecord & { readonly connectionInstanceId?: string }): void {
    this.insert('turns', { ...turn, connectionInstanceId: turn.connectionInstanceId ?? '' },
      ['nativeTurnOrRpcId', 'terminalStatus', 'usage', 'endedAt']);
  }

  getTurnRecord(turnId: string): (TurnRecord & { readonly connectionInstanceId?: string }) | null {
    return this.one('turns', { turnId });
  }

  createArtifact(params: Input<Artifact,
    'taskId' | 'attemptId' | 'kind' | 'versionRef' | 'checksPassed',
    'artifactId' | 'evidence'>): Artifact {
    const now = this.clock.now();
    const artifactId = params.artifactId ?? `art-${randomUUID().slice(0, 8)}`;
    const event = { artifactId, ...fields(params, 'taskId', 'attemptId', 'kind', 'versionRef', 'checksPassed') };
    this.insert('artifacts', {
      ...event, checksPassed: params.checksPassed === null ? null : Boolean(params.checksPassed),
      evidence: params.evidence, verdict: 'pending', verdictBy: null, verdictNote: null, createdAt: now,
    });
    this.appendEvent('artifact.created', event);
    return this.getArtifact(artifactId)!;
  }

  getArtifact(artifactId: string): Artifact | null {
    return this.one('artifacts', { artifactId });
  }

  listArtifacts(taskId?: string): Artifact[] {
    return this.select('artifacts', taskId ? { taskId } : {}, 'created_at, rowid');
  }

  recordArtifactVerdict(
    artifactId: string,
    verdict: 'accepted' | 'rejected',
    verdictBy: ActorKey,
    verdictNote?: string,
  ): { readonly changed: boolean; readonly artifact: Artifact } {
    const res = this.change(`UPDATE artifacts
      SET verdict = ?, verdict_by = ?, verdict_note = ?
      WHERE workspace_id = ? AND artifact_id = ? AND verdict = 'pending'`,
      verdict, verdictBy, verdictNote ?? null, this.workspaceId, artifactId);
    if (!res) {
      const existing = required(this.getArtifact(artifactId), 'Artifact', artifactId);
      // Historical artifact verdicts are immutable once decided!
      return { changed: false, artifact: existing };
    }
    const updated = this.getArtifact(artifactId)!;
    this.appendEvent('artifact.reviewed', {
      artifactId,
      taskId: updated.taskId,
      versionRef: updated.versionRef,
      verdict,
      verdictBy,
    });
    return { changed: true, artifact: updated };
  }

  createExecutionIntent(params: Input<ExecutionIntent,
    'taskId' | 'attemptId' | 'targetDir' | 'writeGeneration',
    'intentId' | 'hostSessionId' | 'connectionInstanceId' | 'connectionGeneration' | 'nativeSessionId' |
    'pid' | 'workspaceDigestBefore'>): ExecutionIntent {
    const now = this.clock.now();
    const intentId = params.intentId ?? `ei-${randomUUID().slice(0, 8)}`;
    const event = { intentId, ...fields(params, 'taskId', 'attemptId', 'targetDir', 'writeGeneration') };
    this.insert('execution_intents', {
      ...event, ...fields(params, 'pid', 'hostSessionId', 'connectionInstanceId', 'connectionGeneration', 'nativeSessionId'),
      status: 'pending_dispatch', stopEvidence: 'unknown', workspaceDigestBefore: params.workspaceDigestBefore,
      createdAt: now, updatedAt: now,
    });
    this.appendEvent('execution_intent.created', event);
    return this.getExecutionIntent(intentId)!;
  }

  getExecutionIntent(intentId: string): ExecutionIntent | null {
    return this.one('execution_intents', { intentId });
  }

  listExecutionIntents(filter?: { status?: ExecutionIntent['status']; taskId?: string }): ExecutionIntent[] {
    return this.filtered('execution_intents', filter, ['status', 'taskId']);
  }

  updateExecutionIntent(intentId: string, patch: Patch<ExecutionIntent,
    'status' | 'stopEvidence' | 'pid' | 'nativeSessionId' | 'hostSessionId' |
    'connectionInstanceId' | 'connectionGeneration'>): ExecutionIntent {
    if (!this.getExecutionIntent(intentId)) throw new EntityNotFoundError('ExecutionIntent', intentId);
    this.patch('execution_intents', 'intent_id', intentId, patch,
      ['status', 'stopEvidence', 'pid', 'nativeSessionId', 'hostSessionId', 'connectionInstanceId', 'connectionGeneration']);
    return this.getExecutionIntent(intentId)!;
  }

  /** Conditional atomic transition for Rev 2.2 C2 reconciliation race safety. */
  transitionReconcilingIntent(
    intentId: string,
    expectedWriteGeneration: number,
    nextStatus: 'reconciled',
  ): boolean {
    const now = this.clock.now();
    const res = this.change(`UPDATE execution_intents
      SET status = ?, updated_at = ?
      WHERE workspace_id = ? AND intent_id = ? AND status = 'needs_reconciliation' AND write_generation = ?`,
      nextStatus, now, this.workspaceId, intentId, expectedWriteGeneration);
    return res;
  }

  getDirectoryLock(targetDir: string): DirectoryLockRecord | null {
    return this.one('directory_locks', { targetDir });
  }

  listDirectoryLocks(): DirectoryLockRecord[] {
    return this.select('directory_locks', {}, 'acquired_at, rowid');
  }

  nextDirectoryWriteGeneration(targetDir: string): number {
    return this.nextGeneration('directory_write_generations', targetDir);
  }

  insertDirectoryLock(record: Omit<DirectoryLockRecord, 'workspaceId'>): void {
    this.insert('directory_locks', record);
  }

  updateDirectoryLockStatus(
    targetDir: string,
    writeGeneration: number,
    status: 'held' | 'reconciliation_protected',
  ): boolean {
    return this.change(`UPDATE directory_locks SET status = ?, updated_at = ?
      WHERE workspace_id = ? AND target_dir = ? AND write_generation = ?`,
      status, this.clock.now(), this.workspaceId, targetDir, writeGeneration);
  }

  deleteDirectoryLock(
    targetDir: string,
    writeGeneration: number,
    owner?: { readonly intentId?: string; readonly holderAgentId?: string },
  ): boolean {
    const clauses = ['workspace_id = ?', 'target_dir = ?', 'write_generation = ?'];
    const args: Array<string | number> = [this.workspaceId, targetDir, writeGeneration];
    if (owner?.intentId !== undefined) {
      clauses.push('intent_id = ?');
      args.push(owner.intentId);
    }
    if (owner?.holderAgentId !== undefined) {
      clauses.push('holder_agent_id = ?');
      args.push(owner.holderAgentId);
    }
    return this.change(`DELETE FROM directory_locks WHERE ${clauses.join(' AND ')}`, ...args);
  }
}
