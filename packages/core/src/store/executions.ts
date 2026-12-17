import { required, fields } from '../support.js';
import type { ActorKey, Artifact, Attempt, ExecutionIntent, TurnRecord } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import { clippedReply, type DirectoryLockRecord } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, decode, type Input, type Patch } from './sql-store.js';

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

  /** Only after the caller has checked delivery access. Expand automatic replies
   * on demand from their exact attempt; keep snapshots and task lists compact. */
  readEvidence(artifact: Artifact) {
    const short = artifact.evidence;
    if (!short?.includes(clippedReply) || !artifact.versionRef.startsWith('reply-')) return short;
    const [prefix, note] = short.split(clippedReply);
    if (!prefix || note === undefined || artifact.kind !== 'report') return short;
    const row = this.db.prepare(`
      SELECT coalesce(json_extract(payload_json,'$.finalText'),json_extract(payload_json,'$.text')) AS reply
      FROM events WHERE workspace_id = ? AND event_type IN ('turn.terminal','turn.message_final')
      AND json_extract(payload_json,'$.taskId') = ? AND json_extract(payload_json,'$.attemptId') = ?
      AND length(reply) > 0 ORDER BY workspace_seq DESC LIMIT 1`).get(this.workspaceId,artifact.taskId,artifact.attemptId);
    const full = typeof row?.reply === 'string' ? row.reply.trim() : '';
    return full.startsWith(prefix) && full.length > prefix.length ? full + note : short;
  }

  getArtifact(artifactId: string): Artifact | null {
    return this.one('artifacts', { artifactId });
  }

  listArtifacts(taskId?: string): Artifact[] {
    return this.select('artifacts', taskId ? { taskId } : {}, 'created_at, rowid');
  }

  listPendingWaveArtifacts(waveId: string): Artifact[] {
    return this.db.prepare(`SELECT a.* FROM tasks t JOIN artifacts a
      ON a.workspace_id = t.workspace_id AND a.task_id = t.task_id
      WHERE t.workspace_id = ? AND t.wave_id = ? AND a.verdict = 'pending'
      ORDER BY a.created_at, a.rowid`).all(this.workspaceId, waveId).map(row => decode('artifacts', row));
  }

  hasLiveWaveExecution(waveId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM tasks t WHERE t.workspace_id = ? AND t.wave_id = ? AND (
      EXISTS (SELECT 1 FROM attempts a WHERE a.workspace_id = t.workspace_id AND a.task_id = t.task_id
        AND a.status IN ('running', 'cancelling')) OR
      EXISTS (SELECT 1 FROM execution_intents i WHERE i.workspace_id = t.workspace_id AND i.task_id = t.task_id
        AND i.status IN ('pending_dispatch', 'dispatched'))) LIMIT 1`).get(this.workspaceId, waveId);
  }

  // Only these tasks can have pending merge evidence. The full check still
  // decides eligibility, including after a checkout has been removed.
  listMergeCheckTaskIds(waveId: string): Set<string> {
    const rows = this.db.prepare(`SELECT t.task_id FROM tasks t WHERE t.workspace_id = ? AND t.wave_id = ? AND (
      EXISTS (SELECT 1 FROM workspace_settings s WHERE s.workspace_id = t.workspace_id AND
        s.key IN ('mergeReacceptance:' || t.task_id, 'autoTree:' || t.task_id)) OR
      EXISTS (SELECT 1 FROM attempts a WHERE a.workspace_id = t.workspace_id AND a.task_id = t.task_id
        AND a.retry_reason GLOB 'worktree_merge_reacceptance:*'))`).all(this.workspaceId, waveId);
    return new Set(rows.map(row => String(row.task_id)));
  }

  markArtifactDelivered(artifactId: string) {
    const changed = this.change(`UPDATE artifacts SET verdict = 'delivered'
      WHERE workspace_id = ? AND artifact_id = ? AND verdict = 'pending'`, this.workspaceId, artifactId);
    if (!changed) throw new Error('Delivery is no longer pending');
    const artifact = this.getArtifact(artifactId)!;
    this.appendEvent('artifact.delivered', { artifactId, taskId: artifact.taskId, versionRef: artifact.versionRef });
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
