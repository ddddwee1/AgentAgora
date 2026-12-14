import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nativeAllowOptions } from '@agora/protocol';
import type {
  ActorKey,
  AgentPrincipal,
  ApprovalDecision,
  ApprovalDecisionState,
  ApprovalDeliveryState,
  ApprovalRecord,
  Artifact,
  Attempt,
  ChannelMessage,
  ContractRecord,
  Dependency,
  DependencyStage,
  ExecutionIntent,
  ExecutionStopEvidence,
  ExternalDependencyRecord,
  PersistentWorkspaceEvent,
  PoolStatusSnapshot,
  ProjectRecord,
  ProjectStatus,
  PromotionProposal,
  ResumeIntent,
  Task,
  TaskContractAdoption,
  TaskStatus,
  ToolManifest,
  ToolSelfTestReport,
  TurnRecord,
  UserInputRecord,
  WaitGroup,
  WaitGroupStatus,
  WaitGroupUnreachableReason,
  Wave,
  WaveBudget,
  WaveStatus,
  WorkspaceSnapshot,
  WorktreeRecord,
  WorktreeStatus,
} from '@agora/protocol';
import type { AutomaticTree } from '../worktree/parallel-worktrees.js';
import { type Clock, SystemClock } from '../clock.js';
import { EntityNotFoundError, IdempotencyConflictError } from '../errors.js';

export interface StoredTask extends Task {
  readonly prePauseStatus: TaskStatus | null;
  readonly pausedAt: number | null;
  readonly targetDir: string | null;
}

export interface StoredWave extends Wave {
  readonly activeIntervalStartedAt: number | null;
  readonly cancelledByUser: boolean;
}

export interface StoredDependency extends Dependency {
  readonly targetTaskId: string | null;
  readonly summary: string | null;
}

export interface StoredKbPromotionProposal extends PromotionProposal {
  readonly markdownContent: string;
  readonly entryId: string;
}

export interface StoredL1ToolCandidate {
  readonly candidateId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly toolName: string;
  readonly version: string;
  readonly snapshotHash: string;
  readonly snapshotDir: string;
  readonly manifest: ToolManifest;
  readonly status: 'registered' | 'test_passed' | 'test_failed' | 'verified' | 'rejected';
  readonly selfTestReport: ToolSelfTestReport | null;
  readonly author: string;
  readonly reviewedBy: string | null;
  readonly reviewNote: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredToolPromotionProposal extends PromotionProposal {
  readonly toolName: string;
  readonly version: string;
  readonly snapshotDir: string;
  readonly manifest: ToolManifest | null;
  readonly selfTestReport: ToolSelfTestReport | null;
}

export interface DirectoryLockRecord {
  readonly workspaceId: string;
  readonly targetDir: string;
  readonly writeGeneration: number;
  readonly intentId: string;
  readonly attemptId: string;
  readonly taskId: string;
  readonly holderAgentId: string;
  readonly status: 'held' | 'reconciliation_protected';
  readonly acquiredAt: number;
  readonly updatedAt: number;
}

export interface BoardItemRecord {
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly itemId: string;
  readonly content: Record<string, unknown>;
  readonly revision: number;
  readonly updatedBy: ActorKey;
  readonly updatedAt: number;
}

export interface PersistedSessionCheckpoint {
  readonly workspaceId: string;
  readonly hostSessionId: string;
  readonly agentId: string;
  readonly engineKind: string;
  readonly nativeSessionId: string;
  readonly principalGeneration: number;
  readonly lastTaskId: string | null;
  readonly cwd: string | null;
  readonly updatedAt: number;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function computePayloadHash(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export interface WorkspaceStateStoreOptions {
  readonly workspaceId: string;
  /** Path to `state.sqlite`, or `:memory:` for in-memory tests. */
  readonly dbPath: string;
  readonly clock?: Clock;
  /** Optional listener invoked AFTER a persistent event commits (or immediately inside tx if needed). */
  readonly onEventCommitted?: (event: PersistentWorkspaceEvent) => void;
}

/**
 * Single transactional SQLite (WAL) truth store per workspace (`state.sqlite`).
 * Enforces Rev 2.3 §4.2 / §4.3:
 *  - `UNIQUE(task_id, wait_group_id)` on `resume_intents`
 *  - `PRIMARY KEY(workspace_id, actor_key, command_id)` on `idempotency_keys`
 *  - Persisted `directory_locks` + `execution_intents` for crash-restart write-lock reconstruction
 *  - Monotonic `workspace_seq` + `daemon_epoch` for snapshot + `seq > N` replay
 */
export class WorkspaceStateStore {
  readonly workspaceId: string;
  readonly dbPath: string;
  readonly daemonEpoch: number;
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private readonly onEventCommitted?: (event: PersistentWorkspaceEvent) => void;
  private txDepth = 0;
  private pendingPostCommitEvents: PersistentWorkspaceEvent[] = [];
  private pendingPostCommitCallbacks: Array<() => void> = [];
  private pendingRollbackCallbacks: Array<() => void> = [];

  constructor(options: WorkspaceStateStoreOptions) {
    this.workspaceId = options.workspaceId;
    this.dbPath = options.dbPath;
    this.clock = options.clock ?? SystemClock;
    this.onEventCommitted = options.onEventCommitted;

    if (options.dbPath !== ':memory:') {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.initSchema();
    this.daemonEpoch = this.bumpDaemonEpoch();
  }

  close(): void {
    this.db.close();
  }

  /** Runs `cb` immediately if outside a transaction, or strictly AFTER top-level SQLite COMMIT succeeds. */
  onAfterCommit(cb: () => void): void {
    if (this.txDepth > 0) {
      this.pendingPostCommitCallbacks.push(cb);
    } else {
      cb();
    }
  }

  /** Runs `cb` if the enclosing transaction or savepoint rolls back. */
  onRollback(cb: () => void): void {
    if (this.txDepth > 0) {
      this.pendingRollbackCallbacks.push(cb);
    }
  }

  /** Runs `fn` inside an atomic SQLite transaction (supporting nested savepoints). */
  transaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.exec('COMMIT');
        this.txDepth = 0;
        this.pendingRollbackCallbacks.length = 0;
        const committed = this.pendingPostCommitEvents.splice(0, this.pendingPostCommitEvents.length);
        const callbacks = this.pendingPostCommitCallbacks.splice(0, this.pendingPostCommitCallbacks.length);
        for (const ev of committed) {
          this.onEventCommitted?.(ev);
        }
        for (const cb of callbacks) {
          cb();
        }
        return result;
      } catch (error) {
        this.pendingPostCommitEvents.length = 0;
        this.pendingPostCommitCallbacks.length = 0;
        const rollbacks = this.pendingRollbackCallbacks.splice(0, this.pendingRollbackCallbacks.length);
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore if already rolled back
        }
        this.txDepth = 0;
        for (let i = rollbacks.length - 1; i >= 0; i--) {
          try {
            rollbacks[i]!();
          } catch {
            // ignore rollback listener errors
          }
        }
        throw error;
      }
    }

    const spName = `sp_${this.txDepth}`;
    const eventsBefore = this.pendingPostCommitEvents.length;
    const callbacksBefore = this.pendingPostCommitCallbacks.length;
    const rollbacksBefore = this.pendingRollbackCallbacks.length;
    this.db.exec(`SAVEPOINT ${spName}`);
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      this.txDepth--;
      return result;
    } catch (error) {
      this.pendingPostCommitEvents.length = eventsBefore;
      this.pendingPostCommitCallbacks.length = callbacksBefore;
      const rollbacks = this.pendingRollbackCallbacks.splice(rollbacksBefore);
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        this.db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // ignore
      }
      this.txDepth--;
      for (let i = rollbacks.length - 1; i >= 0; i--) {
        try {
          rollbacks[i]!();
        } catch {
          // ignore rollback listener errors
        }
      }
      throw error;
    }
  }

  /**
   * Executes a state-mutating command with strict `(workspaceId, actorKey, commandId)` idempotency.
   * Same key + same (commandType, payloadHash) replays the cached receipt.
   * Same key + different commandType or payload throws 409 `IdempotencyConflictError`.
   */
  executeIdempotentCommand<T>(params: {
    readonly actorKey: ActorKey;
    readonly commandId: string;
    readonly commandType: string;
    readonly payload: unknown;
    readonly handler: () => T;
  }): { readonly replayed: boolean; readonly result: T } {
    const payloadHash = computePayloadHash(params.payload);
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT command_type, payload_hash, response_json
           FROM idempotency_keys
           WHERE workspace_id = ? AND actor_key = ? AND command_id = ?`,
        )
        .get(this.workspaceId, params.actorKey, params.commandId) as
        | { command_type: string; payload_hash: string; response_json: string }
        | undefined;

      if (existing) {
        if (existing.command_type !== params.commandType || existing.payload_hash !== payloadHash) {
          throw new IdempotencyConflictError(params.actorKey, params.commandId);
        }
        return { replayed: true, result: JSON.parse(existing.response_json) as T };
      }

      const result = params.handler();
      this.db
        .prepare(
          `INSERT INTO idempotency_keys (workspace_id, actor_key, command_id, command_type, payload_hash, response_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          params.actorKey,
          params.commandId,
          params.commandType,
          payloadHash,
          JSON.stringify(result),
          this.clock.now(),
        );
      return { replayed: false, result };
    });
  }

  /** Updates the persisted cached response of an already-recorded idempotent command (e.g. after async teardown settles). */
  updateIdempotentCommandResponse(actorKey: ActorKey, commandId: string, response: unknown): void {
    this.db
      .prepare(
        `UPDATE idempotency_keys
         SET response_json = ?
         WHERE workspace_id = ? AND actor_key = ? AND command_id = ?`,
      )
      .run(JSON.stringify(response), this.workspaceId, actorKey, commandId);
  }

  /** Appends a durable event with monotonic `workspaceSeq` and queues post-commit notification. */
  appendEvent(eventType: string, payload: Record<string, unknown>): PersistentWorkspaceEvent {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `INSERT INTO events (daemon_epoch, workspace_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(this.daemonEpoch, this.workspaceId, eventType, JSON.stringify(payload), now);
    const workspaceSeq = Number(res.lastInsertRowid);
    const ev: PersistentWorkspaceEvent = {
      workspaceSeq,
      daemonEpoch: this.daemonEpoch,
      workspaceId: this.workspaceId,
      eventType,
      payload,
      createdAt: now,
    };
    if (this.txDepth > 0) {
      this.pendingPostCommitEvents.push(ev);
    } else {
      this.onEventCommitted?.(ev);
    }
    return ev;
  }

  getLatestWorkspaceSeq(): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(workspace_seq), 0) AS seq FROM events WHERE workspace_id = ?`)
      .get(this.workspaceId) as { seq: number };
    return Number(row.seq);
  }

  listEventsAfter(afterSeq: number, limit = 1000): PersistentWorkspaceEvent[] {
    const rows = this.db
      .prepare(
        `SELECT workspace_seq, daemon_epoch, workspace_id, event_type, payload_json, created_at
         FROM events
         WHERE workspace_id = ? AND workspace_seq > ?
         ORDER BY workspace_seq ASC
         LIMIT ?`,
      )
      .all(this.workspaceId, afterSeq, limit) as Array<{
      workspace_seq: number;
      daemon_epoch: number;
      workspace_id: string;
      event_type: string;
      payload_json: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      workspaceSeq: Number(r.workspace_seq),
      daemonEpoch: Number(r.daemon_epoch),
      workspaceId: r.workspace_id,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      createdAt: Number(r.created_at),
    }));
  }

  /** Fetches one bounded page of events in `(afterSeq, upToSeq]`, returning `hasMore` & `nextCursor`. */
  listEventsPage(
    afterSeq: number,
    upToSeq: number,
    limit = 500,
  ): { readonly events: PersistentWorkspaceEvent[]; readonly nextCursor: number; readonly hasMore: boolean } {
    if (afterSeq >= upToSeq) {
      return { events: [], nextCursor: afterSeq, hasMore: false };
    }
    const pageLimit = Math.max(1, Math.min(limit, 2000));
    const rows = this.db
      .prepare(
        `SELECT workspace_seq, daemon_epoch, workspace_id, event_type, payload_json, created_at
         FROM events
         WHERE workspace_id = ? AND workspace_seq > ? AND workspace_seq <= ?
         ORDER BY workspace_seq ASC
         LIMIT ?`,
      )
      .all(this.workspaceId, afterSeq, upToSeq, pageLimit + 1) as Array<{
      workspace_seq: number;
      daemon_epoch: number;
      workspace_id: string;
      event_type: string;
      payload_json: string;
      created_at: number;
    }>;
    const hasMore = rows.length > pageLimit;
    const slice = hasMore ? rows.slice(0, pageLimit) : rows;
    const events = slice.map((r) => ({
      workspaceSeq: Number(r.workspace_seq),
      daemonEpoch: Number(r.daemon_epoch),
      workspaceId: r.workspace_id,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      createdAt: Number(r.created_at),
    }));
    const nextCursor = events.at(-1)?.workspaceSeq ?? afterSeq;
    return { events, nextCursor, hasMore };
  }

  /** Replays ALL contiguous events in `(afterSeq, upToSeq]` by iterating pages internally (zero tail truncation). */
  listEventsRange(afterSeq: number, upToSeq: number, pageSize = 500): PersistentWorkspaceEvent[] {
    const out: PersistentWorkspaceEvent[] = [];
    let cursor = afterSeq;
    while (cursor < upToSeq) {
      const page = this.listEventsPage(cursor, upToSeq, pageSize);
      if (page.events.length === 0) break;
      out.push(...page.events);
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    return out;
  }

  /** Allocates a persisted monotonic connectionGeneration per hostSessionId across Daemon restarts. */
  allocateConnectionGeneration(hostSessionId: string): number {
    return this.transaction(() => {
      const row = this.db
        .prepare(`SELECT next_generation FROM session_generations WHERE workspace_id = ? AND host_session_id = ?`)
        .get(this.workspaceId, hostSessionId) as { next_generation: number } | undefined;
      const gen = row ? Number(row.next_generation) : 1;
      this.db
        .prepare(
          `INSERT INTO session_generations (workspace_id, host_session_id, next_generation)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, host_session_id) DO UPDATE SET next_generation = excluded.next_generation`,
        )
        .run(this.workspaceId, hostSessionId, gen + 1);
      return gen;
    });
  }

  // ---- Principals ----

  upsertPrincipal(principal: AgentPrincipal, active = true): void {
    this.db
      .prepare(
        `INSERT INTO principals (workspace_id, agent_id, role, project_id, generation, allowed_scopes_json, file_scope_json, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, agent_id) DO UPDATE SET
           role = excluded.role,
           project_id = excluded.project_id,
           generation = excluded.generation,
           allowed_scopes_json = excluded.allowed_scopes_json,
           file_scope_json = excluded.file_scope_json,
           active = excluded.active`,
      )
      .run(
        principal.workspaceId,
        principal.agentId,
        principal.role,
        principal.projectId,
        principal.generation,
        JSON.stringify(principal.allowedScopes),
        JSON.stringify(principal.fileScope),
        active ? 1 : 0,
      );
  }

  getPrincipal(agentId: string): (AgentPrincipal & { active: boolean }) | null {
    const row = this.db
      .prepare(
        `SELECT workspace_id, agent_id, role, project_id, generation, allowed_scopes_json, file_scope_json, active
         FROM principals WHERE workspace_id = ? AND agent_id = ?`,
      )
      .get(this.workspaceId, agentId) as
      | {
          workspace_id: string;
          agent_id: string;
          role: 'chief' | 'pm' | 'worker';
          project_id: string | null;
          generation: number;
          allowed_scopes_json: string;
          file_scope_json: string;
          active: number;
        }
      | undefined;
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      agentId: row.agent_id,
      role: row.role,
      projectId: row.project_id,
      generation: Number(row.generation),
      allowedScopes: JSON.parse(row.allowed_scopes_json) as string[],
      fileScope: JSON.parse(row.file_scope_json) as AgentPrincipal['fileScope'],
      active: row.active === 1,
    };
  }

  listPrincipals(): Array<AgentPrincipal & { active: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT workspace_id, agent_id, role, project_id, generation, allowed_scopes_json, file_scope_json, active
         FROM principals WHERE workspace_id = ? ORDER BY agent_id ASC`,
      )
      .all(this.workspaceId) as Array<{
      workspace_id: string;
      agent_id: string;
      role: 'chief' | 'pm' | 'worker';
      project_id: string | null;
      generation: number;
      allowed_scopes_json: string;
      file_scope_json: string;
      active: number;
    }>;
    return rows.map((row) => ({
      workspaceId: row.workspace_id,
      agentId: row.agent_id,
      role: row.role,
      projectId: row.project_id,
      generation: Number(row.generation),
      allowedScopes: JSON.parse(row.allowed_scopes_json) as string[],
      fileScope: JSON.parse(row.file_scope_json) as AgentPrincipal['fileScope'],
      active: row.active === 1,
    }));
  }

  bumpPrincipalGeneration(agentId: string): number {
    return this.transaction(() => {
      const existing = this.getPrincipal(agentId);
      if (!existing) throw new EntityNotFoundError('Principal', agentId);
      const nextGen = existing.generation + 1;
      this.db
        .prepare(`UPDATE principals SET generation = ? WHERE workspace_id = ? AND agent_id = ?`)
        .run(nextGen, this.workspaceId, agentId);
      this.appendEvent('principal.generation_bumped', { agentId, generation: nextGen });
      return nextGen;
    });
  }

  // ---- Waves ----

  createWave(params: { readonly waveId?: string; readonly goal: string; readonly budget: WaveBudget }): StoredWave {
    const now = this.clock.now();
    const waveId = params.waveId ?? `wave-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO waves (wave_id, workspace_id, goal, status, budget_json, active_duration_ms, active_interval_started_at, total_turns_used, cancelled_by_user, created_at, updated_at)
         VALUES (?, ?, ?, 'running', ?, 0, NULL, 0, 0, ?, ?)`,
      )
      .run(waveId, this.workspaceId, params.goal, JSON.stringify(params.budget), now, now);
    this.appendEvent('wave.created', { waveId, goal: params.goal, budget: params.budget });
    return this.getWave(waveId)!;
  }

  getWave(waveId: string): StoredWave | null {
    const r = this.db
      .prepare(`SELECT * FROM waves WHERE workspace_id = ? AND wave_id = ?`)
      .get(this.workspaceId, waveId) as Record<string, unknown> | undefined;
    return r ? this.mapWaveRow(r) : null;
  }

  listWaves(): StoredWave[] {
    const rows = this.db
      .prepare(`SELECT * FROM waves WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(this.workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWaveRow(r));
  }

  updateWave(
    waveId: string,
    patch: {
      status?: WaveStatus;
      activeDurationMs?: number;
      activeIntervalStartedAt?: number | null;
      totalTurnsUsed?: number;
      cancelledByUser?: boolean;
    },
  ): StoredWave {
    const current = this.getWave(waveId);
    if (!current) throw new EntityNotFoundError('Wave', waveId);
    const now = this.clock.now();
    const nextStatus = patch.status ?? current.status;
    const nextDur = patch.activeDurationMs ?? current.activeDurationMs;
    const nextStart =
      patch.activeIntervalStartedAt !== undefined ? patch.activeIntervalStartedAt : current.activeIntervalStartedAt;
    const nextTurns = patch.totalTurnsUsed ?? current.totalTurnsUsed;
    const nextCancelled = patch.cancelledByUser !== undefined ? patch.cancelledByUser : current.cancelledByUser;

    this.db
      .prepare(
        `UPDATE waves
         SET status = ?, active_duration_ms = ?, active_interval_started_at = ?, total_turns_used = ?, cancelled_by_user = ?, updated_at = ?
         WHERE workspace_id = ? AND wave_id = ?`,
      )
      .run(nextStatus, nextDur, nextStart, nextTurns, nextCancelled ? 1 : 0, now, this.workspaceId, waveId);
    return this.getWave(waveId)!;
  }

  // ---- Tasks ----

  createTask(params: {
    readonly readOnly?: boolean;
    readonly taskId?: string;
    readonly waveId: string;
    readonly projectId: string;
    readonly title: string;
    readonly required?: boolean;
    readonly assignee: string;
    readonly acceptor: string;
    readonly acceptanceCriteria: string;
    readonly status?: TaskStatus;
    readonly targetDir?: string | null;
  }): StoredTask {
    const now = this.clock.now();
    const taskId = params.taskId ?? `task-${randomUUID().slice(0, 8)}`;
    const status = params.status ?? 'ready';
    this.db
      .prepare(
        `INSERT INTO tasks (task_id, wave_id, workspace_id, project_id, title, required, assignee, acceptor, acceptance_criteria, status, pre_pause_status, paused_at, revision, target_dir, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?, ?)`,
      )
      .run(
        taskId,
        params.waveId,
        this.workspaceId,
        params.projectId,
        params.title,
        params.required === false ? 0 : 1,
        params.assignee,
        params.acceptor,
        params.acceptanceCriteria,
        status,
        params.targetDir ?? null,
        now,
        now,
      );
    const readOnly = params.readOnly || this.getSetting<boolean>('readOnly.wave:' + params.waveId);
    if (readOnly) this.setSetting('readOnly.task:' + taskId, true);
    this.appendEvent('task.created', {
      readOnly: !!readOnly,
      taskId,
      waveId: params.waveId,
      projectId: params.projectId,
      assignee: params.assignee,
      acceptor: params.acceptor,
      required: params.required !== false,
      status,
    });
    return this.getTask(taskId)!;
  }

  getTask(taskId: string): StoredTask | null {
    const r = this.db
      .prepare(`SELECT * FROM tasks WHERE workspace_id = ? AND task_id = ?`)
      .get(this.workspaceId, taskId) as Record<string, unknown> | undefined;
    return r ? this.mapTaskRow(r) : null;
  }

  listTasks(filter?: { waveId?: string; projectId?: string; status?: TaskStatus }): StoredTask[] {
    let sql = `SELECT * FROM tasks WHERE workspace_id = ?`;
    const args: Array<string | number> = [this.workspaceId];
    if (filter?.waveId) {
      sql += ` AND wave_id = ?`;
      args.push(filter.waveId);
    }
    if (filter?.projectId) {
      sql += ` AND project_id = ?`;
      args.push(filter.projectId);
    }
    if (filter?.status) {
      sql += ` AND status = ?`;
      args.push(filter.status);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  updateTask(
    taskId: string,
    patch: {
      status?: TaskStatus;
      prePauseStatus?: TaskStatus | null;
      pausedAt?: number | null;
      assignee?: string;
      bumpRevision?: boolean;
      targetDir?: string | null;
    },
  ): StoredTask {
    const current = this.getTask(taskId);
    if (!current) throw new EntityNotFoundError('Task', taskId);
    const now = this.clock.now();
    const nextStatus = patch.status ?? current.status;
    const nextPrePause = patch.prePauseStatus !== undefined ? patch.prePauseStatus : current.prePauseStatus;
    const nextPausedAt = patch.pausedAt !== undefined ? patch.pausedAt : current.pausedAt;
    const nextAssignee = patch.assignee ?? current.assignee;
    const nextRevision = patch.bumpRevision ? current.revision + 1 : current.revision;
    const nextTargetDir = patch.targetDir !== undefined ? patch.targetDir : current.targetDir;

    this.db
      .prepare(
        `UPDATE tasks
         SET status = ?, pre_pause_status = ?, paused_at = ?, assignee = ?, revision = ?, target_dir = ?, updated_at = ?
         WHERE workspace_id = ? AND task_id = ?`,
      )
      .run(
        nextStatus,
        nextPrePause,
        nextPausedAt,
        nextAssignee,
        nextRevision,
        nextTargetDir,
        now,
        this.workspaceId,
        taskId,
      );
    // Cancel any stale queued resume_intents from older task revisions immediately!
    if (nextRevision !== current.revision) {
      this.db
        .prepare(
          `UPDATE resume_intents
           SET status = 'cancelled', updated_at = ?
           WHERE workspace_id = ? AND task_id = ? AND status = 'queued' AND task_revision < ?`,
        )
        .run(now, this.workspaceId, taskId, nextRevision);
    }
    if (nextStatus !== current.status || nextRevision !== current.revision) {
      this.appendEvent('task.updated', {
        taskId,
        waveId: current.waveId,
        projectId: current.projectId,
        previousStatus: current.status,
        status: nextStatus,
        revision: nextRevision,
        assignee: nextAssignee,
      });
    }
    return this.getTask(taskId)!;
  }

  // ---- Task Contract Adoptions ----

  upsertTaskContractAdoption(params: {
    readonly taskId: string;
    readonly contractId: string;
    readonly offeredRevision?: number | null;
    readonly adoptedContractRevision?: number | null;
  }): TaskContractAdoption {
    const now = this.clock.now();
    const existing = this.getTaskContractAdoption(params.taskId, params.contractId);
    const offered = params.offeredRevision !== undefined ? params.offeredRevision : (existing?.offeredRevision ?? null);
    const adopted =
      params.adoptedContractRevision !== undefined
        ? params.adoptedContractRevision
        : (existing?.adoptedContractRevision ?? null);

    this.db
      .prepare(
        `INSERT INTO task_contract_adoptions (workspace_id, task_id, contract_id, offered_revision, adopted_contract_revision, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, task_id, contract_id) DO UPDATE SET
           offered_revision = excluded.offered_revision,
           adopted_contract_revision = excluded.adopted_contract_revision,
           updated_at = excluded.updated_at`,
      )
      .run(this.workspaceId, params.taskId, params.contractId, offered, adopted, now);
    return this.getTaskContractAdoption(params.taskId, params.contractId)!;
  }

  getTaskContractAdoption(taskId: string, contractId: string): TaskContractAdoption | null {
    const r = this.db
      .prepare(
        `SELECT task_id, contract_id, offered_revision, adopted_contract_revision, updated_at
         FROM task_contract_adoptions WHERE workspace_id = ? AND task_id = ? AND contract_id = ?`,
      )
      .get(this.workspaceId, taskId, contractId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      taskId: String(r.task_id),
      contractId: String(r.contract_id),
      offeredRevision: r.offered_revision === null ? null : Number(r.offered_revision),
      adoptedContractRevision: r.adopted_contract_revision === null ? null : Number(r.adopted_contract_revision),
      updatedAt: Number(r.updated_at),
    };
  }

  listTaskContractAdoptions(taskId: string): TaskContractAdoption[] {
    const rows = this.db
      .prepare(
        `SELECT task_id, contract_id, offered_revision, adopted_contract_revision, updated_at
         FROM task_contract_adoptions WHERE workspace_id = ? AND task_id = ?`,
      )
      .all(this.workspaceId, taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      taskId: String(r.task_id),
      contractId: String(r.contract_id),
      offeredRevision: r.offered_revision === null ? null : Number(r.offered_revision),
      adoptedContractRevision: r.adopted_contract_revision === null ? null : Number(r.adopted_contract_revision),
      updatedAt: Number(r.updated_at),
    }));
  }

  // ---- WaitGroups & Dependencies ----

  createWaitGroup(params: {
    readonly waitGroupId?: string;
    readonly taskId: string;
    readonly taskRevision: number;
    readonly originTurnId: string;
    readonly originTurnEnded?: boolean;
    readonly quorum: WaitGroup['quorum'];
    readonly deadlineAt: number | null;
    readonly partialPolicy?: 'fail' | 'use_partial';
  }): WaitGroup {
    const now = this.clock.now();
    const waitGroupId = params.waitGroupId ?? `wg-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO wait_groups (wait_group_id, workspace_id, task_id, task_revision, origin_turn_id, origin_turn_ended, quorum_mode, quorum_threshold, deadline_at, paused_remaining_ms, partial_policy, status, unreachable_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'collecting', NULL, ?, ?)`,
      )
      .run(
        waitGroupId,
        this.workspaceId,
        params.taskId,
        params.taskRevision,
        params.originTurnId,
        params.originTurnEnded ? 1 : 0,
        params.quorum.mode,
        params.quorum.threshold,
        params.deadlineAt,
        params.partialPolicy ?? 'fail',
        now,
        now,
      );
    this.appendEvent('wait_group.created', {
      waitGroupId,
      taskId: params.taskId,
      taskRevision: params.taskRevision,
      originTurnId: params.originTurnId,
      quorum: params.quorum,
      deadlineAt: params.deadlineAt,
    });
    return this.getWaitGroup(waitGroupId)!;
  }

  getWaitGroup(waitGroupId: string): WaitGroup | null {
    const r = this.db
      .prepare(`SELECT * FROM wait_groups WHERE workspace_id = ? AND wait_group_id = ?`)
      .get(this.workspaceId, waitGroupId) as Record<string, unknown> | undefined;
    return r ? this.mapWaitGroupRow(r) : null;
  }

  listWaitGroups(filter?: { status?: WaitGroupStatus; taskId?: string; originTurnId?: string }): WaitGroup[] {
    let sql = `SELECT * FROM wait_groups WHERE workspace_id = ?`;
    const args: Array<string | number> = [this.workspaceId];
    if (filter?.status) {
      sql += ` AND status = ?`;
      args.push(filter.status);
    }
    if (filter?.taskId) {
      sql += ` AND task_id = ?`;
      args.push(filter.taskId);
    }
    if (filter?.originTurnId) {
      sql += ` AND origin_turn_id = ?`;
      args.push(filter.originTurnId);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWaitGroupRow(r));
  }

  updateWaitGroup(
    waitGroupId: string,
    patch: {
      originTurnEnded?: boolean;
      status?: WaitGroupStatus;
      deadlineAt?: number | null;
      pausedRemainingMs?: number | null;
      unreachableReason?: WaitGroupUnreachableReason | null;
    },
  ): WaitGroup {
    const current = this.getWaitGroup(waitGroupId);
    if (!current) throw new EntityNotFoundError('WaitGroup', waitGroupId);
    const now = this.clock.now();
    const nextOriginEnded = patch.originTurnEnded ?? current.originTurnEnded;
    const nextStatus = patch.status ?? current.status;
    const nextDeadline = patch.deadlineAt !== undefined ? patch.deadlineAt : current.deadlineAt;
    const nextPausedRem =
      patch.pausedRemainingMs !== undefined ? patch.pausedRemainingMs : (current.pausedRemainingMs ?? null);
    const nextReason =
      patch.unreachableReason !== undefined ? patch.unreachableReason : (current.unreachableReason ?? null);

    this.db
      .prepare(
        `UPDATE wait_groups
         SET origin_turn_ended = ?, status = ?, deadline_at = ?, paused_remaining_ms = ?, unreachable_reason = ?, updated_at = ?
         WHERE workspace_id = ? AND wait_group_id = ?`,
      )
      .run(
        nextOriginEnded ? 1 : 0,
        nextStatus,
        nextDeadline,
        nextPausedRem,
        nextReason,
        now,
        this.workspaceId,
        waitGroupId,
      );
    if (nextStatus !== current.status) {
      this.appendEvent('wait_group.updated', {
        waitGroupId,
        taskId: current.taskId,
        status: nextStatus,
        unreachableReason: nextReason,
      });
    }
    return this.getWaitGroup(waitGroupId)!;
  }

  createDependency(params: {
    readonly requestId?: string;
    readonly waitGroupId: string;
    readonly requesterTaskId: string;
    readonly requesterAgentId: string;
    readonly handlerAgentId: string;
    readonly targetTaskId?: string | null;
    readonly externalRequestId?: string | null;
    readonly contractId?: string | null;
    readonly versionConstraint?: string | null;
    readonly summary?: string | null;
    readonly deadlineAt: number | null;
  }): StoredDependency {
    const now = this.clock.now();
    const requestId = params.requestId ?? `req-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO dependencies (request_id, wait_group_id, workspace_id, requester_task_id, requester_agent_id, handler_agent_id, target_task_id, external_request_id, contract_id, version_constraint, offered_revision, adopted_contract_revision, summary, stage, deadline_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'requested', ?, ?, ?)`,
      )
      .run(
        requestId,
        params.waitGroupId,
        this.workspaceId,
        params.requesterTaskId,
        params.requesterAgentId,
        params.handlerAgentId,
        params.targetTaskId ?? null,
        params.externalRequestId ?? null,
        params.contractId ?? null,
        params.versionConstraint ?? null,
        params.summary ?? null,
        params.deadlineAt,
        now,
        now,
      );
    this.appendEvent('dependency.created', {
      requestId,
      waitGroupId: params.waitGroupId,
      requesterTaskId: params.requesterTaskId,
      handlerAgentId: params.handlerAgentId,
      contractId: params.contractId ?? null,
    });
    return this.getDependency(requestId)!;
  }

  getDependency(requestId: string): StoredDependency | null {
    const r = this.db
      .prepare(`SELECT * FROM dependencies WHERE workspace_id = ? AND request_id = ?`)
      .get(this.workspaceId, requestId) as Record<string, unknown> | undefined;
    return r ? this.mapDependencyRow(r) : null;
  }

  listDependencies(filter?: { waitGroupId?: string; requesterTaskId?: string; targetTaskId?: string }): StoredDependency[] {
    let sql = `SELECT * FROM dependencies WHERE workspace_id = ?`;
    const args: Array<string> = [this.workspaceId];
    if (filter?.waitGroupId) {
      sql += ` AND wait_group_id = ?`;
      args.push(filter.waitGroupId);
    }
    if (filter?.requesterTaskId) {
      sql += ` AND requester_task_id = ?`;
      args.push(filter.requesterTaskId);
    }
    if (filter?.targetTaskId) {
      sql += ` AND target_task_id = ?`;
      args.push(filter.targetTaskId);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDependencyRow(r));
  }

  updateDependency(
    requestId: string,
    patch: {
      externalRequestId?: string | null;
      targetTaskId?: string | null;
      offeredRevision?: number | null;
      adoptedContractRevision?: number | null;
      stage?: DependencyStage;
    },
  ): StoredDependency {
    const current = this.getDependency(requestId);
    if (!current) throw new EntityNotFoundError('Dependency', requestId);
    const now = this.clock.now();
    const nextExt = patch.externalRequestId !== undefined ? patch.externalRequestId : (current.externalRequestId ?? null);
    const nextTarget = patch.targetTaskId !== undefined ? patch.targetTaskId : current.targetTaskId;
    const nextOffered = patch.offeredRevision !== undefined ? patch.offeredRevision : (current.offeredRevision ?? null);
    const nextAdopted =
      patch.adoptedContractRevision !== undefined
        ? patch.adoptedContractRevision
        : (current.adoptedContractRevision ?? null);
    const nextStage = patch.stage ?? current.stage;

    this.db
      .prepare(
        `UPDATE dependencies
         SET external_request_id = ?, target_task_id = ?, offered_revision = ?, adopted_contract_revision = ?, stage = ?, updated_at = ?
         WHERE workspace_id = ? AND request_id = ?`,
      )
      .run(nextExt, nextTarget, nextOffered, nextAdopted, nextStage, now, this.workspaceId, requestId);
    if (nextStage !== current.stage) {
      this.appendEvent('dependency.updated', {
        requestId,
        waitGroupId: current.waitGroupId,
        stage: nextStage,
        adoptedContractRevision: nextAdopted,
      });
    }
    return this.getDependency(requestId)!;
  }

  // ---- External Dependencies (PM-to-PM pm-dm channel, strictly isolated from W1 WaitGroup!) ----

  createExternalDependency(params: {
    readonly externalRequestId?: string;
    readonly internalRequestId?: string | null;
    readonly fromProjectId: string;
    readonly toProjectId: string;
    readonly fromPmId: string;
    readonly toPmId: string;
    readonly contractId: string;
    readonly versionConstraint?: string | null;
    readonly summary: string;
    readonly deadlineAt: number | null;
  }): ExternalDependencyRecord {
    const now = this.clock.now();
    const externalRequestId = params.externalRequestId ?? `ext-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO external_dependencies (external_request_id, workspace_id, internal_request_id, from_project_id, to_project_id, from_pm_id, to_pm_id, contract_id, version_constraint, summary, offered_revision, offered_payload, rejected_revisions_json, stage, deadline_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', 'requested', ?, ?, ?)`,
      )
      .run(
        externalRequestId,
        this.workspaceId,
        params.internalRequestId ?? null,
        params.fromProjectId,
        params.toProjectId,
        params.fromPmId,
        params.toPmId,
        params.contractId,
        params.versionConstraint ?? null,
        params.summary,
        params.deadlineAt,
        now,
        now,
      );
    this.appendEvent('external_dependency.created', {
      externalRequestId,
      fromProjectId: params.fromProjectId,
      toProjectId: params.toProjectId,
      contractId: params.contractId,
    });
    return this.getExternalDependency(externalRequestId)!;
  }

  getExternalDependency(externalRequestId: string): ExternalDependencyRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM external_dependencies WHERE workspace_id = ? AND external_request_id = ?`)
      .get(this.workspaceId, externalRequestId) as Record<string, unknown> | undefined;
    return r ? this.mapExternalDependencyRow(r) : null;
  }

  listExternalDependencies(): ExternalDependencyRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM external_dependencies WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(this.workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapExternalDependencyRow(r));
  }

  updateExternalDependency(
    externalRequestId: string,
    patch: {
      offeredRevision?: number | null;
      offeredPayload?: string | null;
      addRejectedRevision?: number;
      stage?: DependencyStage;
    },
  ): ExternalDependencyRecord {
    const current = this.getExternalDependency(externalRequestId);
    if (!current) throw new EntityNotFoundError('ExternalDependency', externalRequestId);
    const now = this.clock.now();
    const nextOffered = patch.offeredRevision !== undefined ? patch.offeredRevision : (current.offeredRevision ?? null);
    const nextPayload = patch.offeredPayload !== undefined ? patch.offeredPayload : (current.offeredPayload ?? null);
    const nextStage = patch.stage ?? current.stage;
    const rejectedSet = new Set(current.rejectedRevisions);
    if (patch.addRejectedRevision !== undefined) {
      rejectedSet.add(patch.addRejectedRevision);
    }
    const nextRejected = [...rejectedSet].sort((a, b) => a - b);

    this.db
      .prepare(
        `UPDATE external_dependencies
         SET offered_revision = ?, offered_payload = ?, rejected_revisions_json = ?, stage = ?, updated_at = ?
         WHERE workspace_id = ? AND external_request_id = ?`,
      )
      .run(nextOffered, nextPayload, JSON.stringify(nextRejected), nextStage, now, this.workspaceId, externalRequestId);
    this.appendEvent('external_dependency.updated', {
      externalRequestId,
      stage: nextStage,
      offeredRevision: nextOffered,
      rejectedRevisions: nextRejected,
    });
    return this.getExternalDependency(externalRequestId)!;
  }

  // ---- Resume Intents (UNIQUE(task_id, wait_group_id)) ----

  insertUniqueResumeIntent(params: {
    readonly taskId: string;
    readonly waitGroupId: string;
    readonly taskRevision: number;
  }): { readonly created: boolean; readonly intent: ResumeIntent } {
    const existing = this.getResumeIntentByTaskAndWaitGroup(params.taskId, params.waitGroupId);
    if (existing) {
      return { created: false, intent: existing };
    }
    const now = this.clock.now();
    const intentId = `ri-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO resume_intents (intent_id, workspace_id, task_id, wait_group_id, task_revision, status, lease_owner, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'queued', NULL, ?, ?)`,
      )
      .run(intentId, this.workspaceId, params.taskId, params.waitGroupId, params.taskRevision, now, now);
    this.appendEvent('resume_intent.created', {
      intentId,
      taskId: params.taskId,
      waitGroupId: params.waitGroupId,
      taskRevision: params.taskRevision,
    });
    return { created: true, intent: this.getResumeIntent(intentId)! };
  }

  getResumeIntent(intentId: string): ResumeIntent | null {
    const r = this.db
      .prepare(`SELECT * FROM resume_intents WHERE workspace_id = ? AND intent_id = ?`)
      .get(this.workspaceId, intentId) as Record<string, unknown> | undefined;
    return r ? this.mapResumeIntentRow(r) : null;
  }

  getResumeIntentByTaskAndWaitGroup(taskId: string, waitGroupId: string): ResumeIntent | null {
    const r = this.db
      .prepare(`SELECT * FROM resume_intents WHERE workspace_id = ? AND task_id = ? AND wait_group_id = ?`)
      .get(this.workspaceId, taskId, waitGroupId) as Record<string, unknown> | undefined;
    return r ? this.mapResumeIntentRow(r) : null;
  }

  listResumeIntents(status?: 'queued' | 'claimed' | 'cancelled'): ResumeIntent[] {
    let sql = `SELECT * FROM resume_intents WHERE workspace_id = ?`;
    const args: string[] = [this.workspaceId];
    if (status) {
      sql += ` AND status = ?`;
      args.push(status);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapResumeIntentRow(r));
  }

  claimResumeIntent(
    intentId: string,
    leaseOwner: string,
    expected?: { readonly taskId?: string; readonly taskRevision?: number },
  ): boolean {
    const now = this.clock.now();
    let sql = `UPDATE resume_intents
         SET status = 'claimed', lease_owner = ?, updated_at = ?
         WHERE workspace_id = ? AND intent_id = ? AND status = 'queued'`;
    const args: Array<string | number> = [leaseOwner, now, this.workspaceId, intentId];
    if (expected?.taskId !== undefined) {
      sql += ` AND task_id = ?`;
      args.push(expected.taskId);
    }
    if (expected?.taskRevision !== undefined) {
      sql += ` AND task_revision = ?`;
      args.push(expected.taskRevision);
    }
    const res = this.db.prepare(sql).run(...args);
    return Number(res.changes) === 1;
  }

  cancelResumeIntent(intentId: string): boolean {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `UPDATE resume_intents
         SET status = 'cancelled', updated_at = ?
         WHERE workspace_id = ? AND intent_id = ? AND status = 'queued'`,
      )
      .run(now, this.workspaceId, intentId);
    return Number(res.changes) === 1;
  }

  requeueResumeIntent(intentId: string): boolean {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `UPDATE resume_intents
         SET status = 'queued', lease_owner = NULL, updated_at = ?
         WHERE workspace_id = ? AND intent_id = ? AND status = 'claimed'`,
      )
      .run(now, this.workspaceId, intentId);
    if (Number(res.changes) === 1) {
      this.appendEvent('resume_intent.requeued', { intentId });
      return true;
    }
    return false;
  }

  // ---- Attempts & Turns ----

  createAttempt(params: {
    readonly attemptId?: string;
    readonly taskId: string;
    readonly taskRevision: number;
    readonly executorAgentId: string;
    readonly turnId: string;
    readonly retryReason?: string | null;
  }): Attempt {
    const now = this.clock.now();
    const attemptId = params.attemptId ?? `att-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO attempts (attempt_id, workspace_id, task_id, task_revision, executor_agent_id, turn_id, status, retry_reason, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL)`,
      )
      .run(
        attemptId,
        this.workspaceId,
        params.taskId,
        params.taskRevision,
        params.executorAgentId,
        params.turnId,
        params.retryReason ?? null,
        now,
      );
    return this.getAttempt(attemptId)!;
  }

  getAttempt(attemptId: string): Attempt | null {
    const r = this.db
      .prepare(`SELECT * FROM attempts WHERE workspace_id = ? AND attempt_id = ?`)
      .get(this.workspaceId, attemptId) as Record<string, unknown> | undefined;
    return r ? this.mapAttemptRow(r) : null;
  }

  listAttempts(taskId?: string): Attempt[] {
    const rows = taskId
      ? (this.db
          .prepare(`SELECT * FROM attempts WHERE workspace_id = ? AND task_id = ? ORDER BY started_at ASC, rowid ASC`)
          .all(this.workspaceId, taskId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM attempts WHERE workspace_id = ? ORDER BY started_at ASC, rowid ASC`)
          .all(this.workspaceId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapAttemptRow(r));
  }

  updateAttemptStatus(attemptId: string, status: Attempt['status'], endedAt?: number | null): Attempt {
    const existing = this.getAttempt(attemptId);
    if (!existing) throw new EntityNotFoundError('Attempt', attemptId);
    const nextEnded = endedAt !== undefined ? endedAt : status === 'running' || status === 'cancelling' ? null : this.clock.now();
    this.db
      .prepare(`UPDATE attempts SET status = ?, ended_at = ? WHERE workspace_id = ? AND attempt_id = ?`)
      .run(status, nextEnded, this.workspaceId, attemptId);
    return this.getAttempt(attemptId)!;
  }

  upsertTurnRecord(turn: TurnRecord & { readonly connectionInstanceId?: string }): void {
    this.db
      .prepare(
        `INSERT INTO turns (turn_id, workspace_id, host_session_id, connection_instance_id, connection_generation, native_session_id, native_turn_or_rpc_id_json, terminal_status, usage_json, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, turn_id) DO UPDATE SET
           native_turn_or_rpc_id_json = excluded.native_turn_or_rpc_id_json,
           terminal_status = excluded.terminal_status,
           usage_json = excluded.usage_json,
           ended_at = excluded.ended_at`,
      )
      .run(
        turn.turnId,
        this.workspaceId,
        turn.hostSessionId,
        turn.connectionInstanceId ?? '',
        turn.connectionGeneration,
        turn.nativeSessionId,
        turn.nativeTurnOrRpcId !== undefined && turn.nativeTurnOrRpcId !== null
          ? JSON.stringify(turn.nativeTurnOrRpcId)
          : null,
        turn.terminalStatus,
        turn.usage ? JSON.stringify(turn.usage) : null,
        turn.startedAt,
        turn.endedAt,
      );
  }

  // ---- Artifacts ----

  createArtifact(params: {
    readonly artifactId?: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly kind: Artifact['kind'];
    readonly versionRef: string;
    readonly evidence?: string;
    readonly checksPassed: boolean | null;
  }): Artifact {
    const now = this.clock.now();
    const artifactId = params.artifactId ?? `art-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO artifacts (artifact_id, workspace_id, task_id, attempt_id, kind, version_ref, evidence, checks_passed, verdict, verdict_by, verdict_note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
      )
      .run(
        artifactId,
        this.workspaceId,
        params.taskId,
        params.attemptId,
        params.kind,
        params.versionRef,
        params.evidence ?? null,
        params.checksPassed === null ? null : params.checksPassed ? 1 : 0,
        now,
      );
    this.appendEvent('artifact.created', {
      artifactId,
      taskId: params.taskId,
      attemptId: params.attemptId,
      kind: params.kind,
      versionRef: params.versionRef,
      checksPassed: params.checksPassed,
    });
    return this.getArtifact(artifactId)!;
  }

  getArtifact(artifactId: string): Artifact | null {
    const r = this.db
      .prepare(`SELECT * FROM artifacts WHERE workspace_id = ? AND artifact_id = ?`)
      .get(this.workspaceId, artifactId) as Record<string, unknown> | undefined;
    return r ? this.mapArtifactRow(r) : null;
  }

  listArtifacts(taskId?: string): Artifact[] {
    const rows = taskId
      ? (this.db
          .prepare(`SELECT * FROM artifacts WHERE workspace_id = ? AND task_id = ? ORDER BY created_at ASC, rowid ASC`)
          .all(this.workspaceId, taskId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM artifacts WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`)
          .all(this.workspaceId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapArtifactRow(r));
  }

  recordArtifactVerdict(
    artifactId: string,
    verdict: 'accepted' | 'rejected',
    verdictBy: ActorKey,
    verdictNote?: string,
  ): { readonly changed: boolean; readonly artifact: Artifact } {
    const res = this.db
      .prepare(
        `UPDATE artifacts
         SET verdict = ?, verdict_by = ?, verdict_note = ?
         WHERE workspace_id = ? AND artifact_id = ? AND verdict = 'pending'`,
      )
      .run(verdict, verdictBy, verdictNote ?? null, this.workspaceId, artifactId);
    if (Number(res.changes) === 0) {
      const existing = this.getArtifact(artifactId);
      if (!existing) throw new EntityNotFoundError('Artifact', artifactId);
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

  // ---- Execution Intents ----

  createExecutionIntent(params: {
    readonly intentId?: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly targetDir: string | null;
    readonly writeGeneration: number;
    readonly hostSessionId?: string | null;
    readonly connectionInstanceId?: string | null;
    readonly connectionGeneration?: number | null;
    readonly nativeSessionId?: string | null;
    readonly pid?: number | null;
    readonly workspaceDigestBefore?: string | null;
  }): ExecutionIntent {
    const now = this.clock.now();
    const intentId = params.intentId ?? `ei-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO execution_intents (intent_id, workspace_id, task_id, attempt_id, target_dir, write_generation, pid, host_session_id, connection_instance_id, connection_generation, native_session_id, status, stop_evidence, workspace_digest_before, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_dispatch', 'unknown', ?, ?, ?)`,
      )
      .run(
        intentId,
        this.workspaceId,
        params.taskId,
        params.attemptId,
        params.targetDir,
        params.writeGeneration,
        params.pid ?? null,
        params.hostSessionId ?? null,
        params.connectionInstanceId ?? null,
        params.connectionGeneration ?? null,
        params.nativeSessionId ?? null,
        params.workspaceDigestBefore ?? null,
        now,
        now,
      );
    this.appendEvent('execution_intent.created', {
      intentId,
      taskId: params.taskId,
      attemptId: params.attemptId,
      targetDir: params.targetDir,
      writeGeneration: params.writeGeneration,
    });
    return this.getExecutionIntent(intentId)!;
  }

  getExecutionIntent(intentId: string): ExecutionIntent | null {
    const r = this.db
      .prepare(`SELECT * FROM execution_intents WHERE workspace_id = ? AND intent_id = ?`)
      .get(this.workspaceId, intentId) as Record<string, unknown> | undefined;
    return r ? this.mapExecutionIntentRow(r) : null;
  }

  listExecutionIntents(filter?: { status?: ExecutionIntent['status']; taskId?: string }): ExecutionIntent[] {
    let sql = `SELECT * FROM execution_intents WHERE workspace_id = ?`;
    const args: string[] = [this.workspaceId];
    if (filter?.status) {
      sql += ` AND status = ?`;
      args.push(filter.status);
    }
    if (filter?.taskId) {
      sql += ` AND task_id = ?`;
      args.push(filter.taskId);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapExecutionIntentRow(r));
  }

  updateExecutionIntent(
    intentId: string,
    patch: {
      status?: ExecutionIntent['status'];
      stopEvidence?: ExecutionStopEvidence;
      pid?: number | null;
      nativeSessionId?: string | null;
      hostSessionId?: string | null;
      connectionInstanceId?: string | null;
      connectionGeneration?: number | null;
    },
  ): ExecutionIntent {
    const current = this.getExecutionIntent(intentId);
    if (!current) throw new EntityNotFoundError('ExecutionIntent', intentId);
    const now = this.clock.now();
    const nextStatus = patch.status ?? current.status;
    const nextEvidence = patch.stopEvidence ?? current.stopEvidence;
    const nextPid = patch.pid !== undefined ? patch.pid : (current.pid ?? null);
    const nextNative = patch.nativeSessionId !== undefined ? patch.nativeSessionId : (current.nativeSessionId ?? null);
    const nextHost = patch.hostSessionId !== undefined ? patch.hostSessionId : (current.hostSessionId ?? null);
    const nextConnInst =
      patch.connectionInstanceId !== undefined ? patch.connectionInstanceId : (current.connectionInstanceId ?? null);
    const nextConnGen =
      patch.connectionGeneration !== undefined ? patch.connectionGeneration : (current.connectionGeneration ?? null);

    this.db
      .prepare(
        `UPDATE execution_intents
         SET status = ?, stop_evidence = ?, pid = ?, native_session_id = ?, host_session_id = ?, connection_instance_id = ?, connection_generation = ?, updated_at = ?
         WHERE workspace_id = ? AND intent_id = ?`,
      )
      .run(nextStatus, nextEvidence, nextPid, nextNative, nextHost, nextConnInst, nextConnGen, now, this.workspaceId, intentId);
    return this.getExecutionIntent(intentId)!;
  }

  /** Conditional atomic transition for Rev 2.2 C2 reconciliation race safety. */
  transitionReconcilingIntent(
    intentId: string,
    expectedWriteGeneration: number,
    nextStatus: 'reconciled',
  ): boolean {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `UPDATE execution_intents
         SET status = ?, updated_at = ?
         WHERE workspace_id = ? AND intent_id = ? AND status = 'needs_reconciliation' AND write_generation = ?`,
      )
      .run(nextStatus, now, this.workspaceId, intentId, expectedWriteGeneration);
    return Number(res.changes) === 1;
  }

  // ---- Directory Write Locks ----

  getDirectoryLock(targetDir: string): DirectoryLockRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM directory_locks WHERE workspace_id = ? AND target_dir = ?`)
      .get(this.workspaceId, targetDir) as Record<string, unknown> | undefined;
    return r ? this.mapDirectoryLockRow(r) : null;
  }

  listDirectoryLocks(): DirectoryLockRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM directory_locks WHERE workspace_id = ? ORDER BY acquired_at ASC, rowid ASC`)
      .all(this.workspaceId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDirectoryLockRow(r));
  }

  nextDirectoryWriteGeneration(targetDir: string): number {
    return this.transaction(() => {
      const row = this.db
        .prepare(`SELECT last_generation FROM directory_write_generations WHERE workspace_id = ? AND target_dir = ?`)
        .get(this.workspaceId, targetDir) as { last_generation: number } | undefined;
      const nextGen = row ? Number(row.last_generation) + 1 : 1;
      this.db
        .prepare(
          `INSERT INTO directory_write_generations (workspace_id, target_dir, last_generation)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, target_dir) DO UPDATE SET last_generation = excluded.last_generation`,
        )
        .run(this.workspaceId, targetDir, nextGen);
      return nextGen;
    });
  }

  insertDirectoryLock(record: Omit<DirectoryLockRecord, 'workspaceId'>): void {
    this.db
      .prepare(
        `INSERT INTO directory_locks (workspace_id, target_dir, write_generation, intent_id, attempt_id, task_id, holder_agent_id, status, acquired_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.workspaceId,
        record.targetDir,
        record.writeGeneration,
        record.intentId,
        record.attemptId,
        record.taskId,
        record.holderAgentId,
        record.status,
        record.acquiredAt,
        record.updatedAt,
      );
  }

  updateDirectoryLockStatus(
    targetDir: string,
    writeGeneration: number,
    status: 'held' | 'reconciliation_protected',
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE directory_locks SET status = ?, updated_at = ?
         WHERE workspace_id = ? AND target_dir = ? AND write_generation = ?`,
      )
      .run(status, this.clock.now(), this.workspaceId, targetDir, writeGeneration);
    return Number(res.changes) === 1;
  }

  deleteDirectoryLock(targetDir: string, writeGeneration: number): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM directory_locks WHERE workspace_id = ? AND target_dir = ? AND write_generation = ?`,
      )
      .run(this.workspaceId, targetDir, writeGeneration);
    return Number(res.changes) === 1;
  }

  // ---- Approvals & User Inputs ----

  createApproval(params: {
    readonly approvalId?: string;
    readonly targetKind: 'native_tool' | 'asset_promotion';
    readonly attemptId?: string | null;
    readonly hostSessionId?: string | null;
    readonly nativeRef?: ApprovalRecord['nativeRef'];
    readonly assetRef?: ApprovalRecord['assetRef'];
    readonly summary: string;
    readonly options?: unknown[];
    readonly expiresAt: number | null;
  }): ApprovalRecord {
    const now = this.clock.now();
    const approvalId = params.approvalId ?? `apr-${randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        `INSERT INTO approvals (approval_id, workspace_id, target_kind, attempt_id, host_session_id, connection_instance_id, connection_generation, turn_id, native_request_id_json, asset_ref_json, summary, options_json, decision_state, decision_json, decided_by, delivery_state, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 'not_sent', ?, ?, ?)`,
      )
      .run(
        approvalId,
        this.workspaceId,
        params.targetKind,
        params.attemptId ?? null,
        params.hostSessionId ?? null,
        params.nativeRef?.connectionInstanceId ?? null,
        params.nativeRef?.connectionGeneration ?? null,
        params.nativeRef?.turnId ?? null,
        params.nativeRef ? JSON.stringify(params.nativeRef.nativeRequestId) : null,
        params.assetRef ? JSON.stringify(params.assetRef) : null,
        params.summary,
        JSON.stringify(params.options ?? []),
        params.expiresAt,
        now,
        now,
      );
    this.appendEvent('approval.requested', {
      approvalId,
      targetKind: params.targetKind,
      attemptId: params.attemptId ?? null,
      allowOptions: nativeAllowOptions(params.options ?? []),
      summary: params.summary,
      expiresAt: params.expiresAt,
    });
    return this.getApproval(approvalId)!;
  }

  getApproval(approvalId: string): (ApprovalRecord & { hostSessionId: string | null; options: unknown[] }) | null {
    const r = this.db
      .prepare(`SELECT * FROM approvals WHERE workspace_id = ? AND approval_id = ?`)
      .get(this.workspaceId, approvalId) as Record<string, unknown> | undefined;
    return r ? this.mapApprovalRow(r) : null;
  }

  listApprovals(filter?: {
    decisionState?: ApprovalDecisionState;
  }): Array<ApprovalRecord & { hostSessionId: string | null; options: unknown[] }> {
    const rows = filter?.decisionState
      ? (this.db
          .prepare(`SELECT * FROM approvals WHERE workspace_id = ? AND decision_state = ? ORDER BY created_at ASC, rowid ASC`)
          .all(this.workspaceId, filter.decisionState) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM approvals WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`)
          .all(this.workspaceId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapApprovalRow(r));
  }

  /** Only a confirmed option mismatch may restore a still-live, unsent request. */
  reopenUnsentApproval(approvalId: string): boolean {
    return this.transaction(() => {
      const row = this.getApproval(approvalId);
      if (!row || row.targetKind !== 'native_tool' || row.decisionState !== 'decided' || row.deliveryState !== 'not_sent') return false;
      this.db.prepare(`UPDATE approvals SET decision_state = 'pending', decision_json = NULL,
        decided_by = NULL, updated_at = ? WHERE workspace_id = ? AND approval_id = ?`)
        .run(this.clock.now(), this.workspaceId, approvalId);
      this.appendEvent('approval.requested', { approvalId, targetKind: row.targetKind,
        attemptId: row.attemptId, summary: row.summary, expiresAt: row.expiresAt,
        allowOptions: nativeAllowOptions(row.options) });
      return true;
    });
  }

  /** Atomic first-win approval decision transition. */
  decideApprovalAtomic(
    approvalId: string,
    decisionState: Exclude<ApprovalDecisionState, 'pending'>,
    decision: ApprovalDecision | null,
    decidedBy: ActorKey | null,
  ): boolean {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET decision_state = ?, decision_json = ?, decided_by = ?, updated_at = ?
         WHERE workspace_id = ? AND approval_id = ? AND decision_state = 'pending'`,
      )
      .run(
        decisionState,
        decision !== null ? JSON.stringify(decision) : null,
        decidedBy,
        now,
        this.workspaceId,
        approvalId,
      );
    if (Number(res.changes) === 1) {
      this.appendEvent('approval.decided', { approvalId, decisionState, decision, decidedBy });
      return true;
    }
    return false;
  }

  /**
   * Monotonic conditional delivery-state transition (prevents late `sent_unconfirmed` / `closed_unknown`
   * from downgrading an already-recorded `engine_confirmed` or `stale_rejected` state).
   */
  updateApprovalDeliveryState(approvalId: string, deliveryState: ApprovalDeliveryState): boolean {
    const allowedFrom: Record<ApprovalDeliveryState, readonly ApprovalDeliveryState[]> = {
      not_sent: [],
      sent_unconfirmed: ['not_sent'],
      closed_unknown: ['not_sent', 'sent_unconfirmed'],
      stale_rejected: ['not_sent', 'sent_unconfirmed', 'closed_unknown'],
      engine_confirmed: ['not_sent', 'sent_unconfirmed', 'closed_unknown'],
    };
    const validPredecessors = allowedFrom[deliveryState];
    if (validPredecessors.length === 0) return false;
    const placeholders = validPredecessors.map(() => '?').join(', ');
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET delivery_state = ?, updated_at = ?
         WHERE workspace_id = ? AND approval_id = ? AND delivery_state IN (${placeholders})`,
      )
      .run(deliveryState, this.clock.now(), this.workspaceId, approvalId, ...validPredecessors);
    if (Number(res.changes) === 1) {
      this.appendEvent('approval.delivery_updated', { approvalId, deliveryState });
      return true;
    }
    return false;
  }

  createUserInput(params: {
    readonly inputId?: string;
    readonly waveId?: string | null;
    readonly taskId: string;
    readonly attemptId: string;
    readonly hostSessionId: string;
    readonly nativeRef: UserInputRecord['nativeRef'];
    readonly isBlocking: boolean;
    readonly questions: unknown[];
    readonly expiresAt: number | null;
  }): UserInputRecord {
    const now = this.clock.now();
    const inputId = params.inputId ?? `ui-${randomUUID().slice(0, 8)}`;
    const resolvedWaveId = params.waveId ?? this.getTask(params.taskId)?.waveId ?? null;
    this.db
      .prepare(
        `INSERT INTO user_inputs (input_id, workspace_id, wave_id, task_id, attempt_id, host_session_id, connection_instance_id, connection_generation, turn_id, native_request_id_json, is_blocking, questions_json, status, answers_json, answered_by, consumed, delivered_attempt_id, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, NULL, ?, ?, ?)`,
      )
      .run(
        inputId,
        this.workspaceId,
        resolvedWaveId,
        params.taskId,
        params.attemptId,
        params.hostSessionId,
        params.nativeRef.connectionInstanceId,
        params.nativeRef.connectionGeneration,
        params.nativeRef.turnId,
        JSON.stringify(params.nativeRef.nativeRequestId),
        params.isBlocking ? 1 : 0,
        JSON.stringify(params.questions),
        params.expiresAt,
        now,
        now,
      );
    const firstQuestion =
      Array.isArray(params.questions) &&
      params.questions[0] &&
      typeof params.questions[0] === 'object' &&
      typeof (params.questions[0] as { question?: unknown }).question === 'string'
        ? (params.questions[0] as { question: string }).question
        : null;
    this.appendEvent('user_input.requested', {
      inputId,
      waveId: resolvedWaveId,
      taskId: params.taskId,
      attemptId: params.attemptId,
      isBlocking: params.isBlocking,
      questions: params.questions,
      ...(firstQuestion ? { summary: firstQuestion } : {}),
      expiresAt: params.expiresAt,
    });
    return this.getUserInput(inputId)!;
  }

  getUserInput(inputId: string): UserInputRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM user_inputs WHERE workspace_id = ? AND input_id = ?`)
      .get(this.workspaceId, inputId) as Record<string, unknown> | undefined;
    return r ? this.mapUserInputRow(r) : null;
  }

  listUserInputs(filter?: { taskId?: string; waveId?: string; status?: UserInputRecord['status'] }): UserInputRecord[] {
    let sql = `SELECT * FROM user_inputs WHERE workspace_id = ?`;
    const args: string[] = [this.workspaceId];
    if (filter?.taskId) {
      sql += ` AND task_id = ?`;
      args.push(filter.taskId);
    }
    if (filter?.waveId) {
      sql += ` AND wave_id = ?`;
      args.push(filter.waveId);
    }
    if (filter?.status) {
      sql += ` AND status = ?`;
      args.push(filter.status);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapUserInputRow(r));
  }

  listUndeliveredAnsweredUserInputs(filter: { readonly taskId?: string; readonly waveId?: string; readonly hostSessionId?: string }): UserInputRecord[] {
    let sql = `SELECT * FROM user_inputs WHERE workspace_id = ? AND status = 'answered' AND delivered_attempt_id IS NULL`;
    const args: string[] = [this.workspaceId];
    if (filter.taskId) {
      sql += ` AND task_id = ?`;
      args.push(filter.taskId);
    }
    if (filter.waveId) {
      sql += ` AND wave_id = ?`;
      args.push(filter.waveId);
    }
    if (filter.hostSessionId) {
      sql += ` AND host_session_id = ?`;
      args.push(filter.hostSessionId);
    }
    sql += ` ORDER BY created_at ASC, rowid ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapUserInputRow(r));
  }

  markUserInputsDelivered(inputIds: readonly string[], attemptId: string): void {
    if (inputIds.length === 0) return;
    const now = this.clock.now();
    const stmt = this.db.prepare(
      `UPDATE user_inputs SET delivered_attempt_id = ?, updated_at = ?
       WHERE workspace_id = ? AND input_id = ? AND status = 'answered' AND delivered_attempt_id IS NULL`,
    );
    for (const id of inputIds) {
      stmt.run(attemptId, now, this.workspaceId, id);
    }
  }

  clearUserInputDelivered(inputId: string): void {
    this.db
      .prepare(
        `UPDATE user_inputs SET delivered_attempt_id = NULL, updated_at = ?
         WHERE workspace_id = ? AND input_id = ?`,
      )
      .run(this.clock.now(), this.workspaceId, inputId);
  }

  clearUserInputsDeliveredForAttempt(attemptId: string): void {
    this.db
      .prepare(
        `UPDATE user_inputs SET delivered_attempt_id = NULL, updated_at = ?
         WHERE workspace_id = ? AND delivered_attempt_id = ?`,
      )
      .run(this.clock.now(), this.workspaceId, attemptId);
  }

  answerUserInputAtomic(inputId: string, answers: Record<string, string[]>, answeredBy: ActorKey): boolean {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `UPDATE user_inputs
         SET status = 'answered', answers_json = ?, answered_by = ?, updated_at = ?
         WHERE workspace_id = ? AND input_id = ? AND status = 'pending'`,
      )
      .run(JSON.stringify(answers), answeredBy, now, this.workspaceId, inputId);
    if (Number(res.changes) === 1) {
      this.appendEvent('user_input.answered', { inputId, answeredBy });
      return true;
    }
    return false;
  }

  markUserInputConsumed(inputId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE user_inputs SET consumed = 1, updated_at = ?
         WHERE workspace_id = ? AND input_id = ? AND status = 'answered' AND consumed = 0`,
      )
      .run(this.clock.now(), this.workspaceId, inputId);
    return Number(res.changes) === 1;
  }

  expireOrCancelUserInput(inputId: string, status: 'expired' | 'cancelled'): boolean {
    const res = this.db
      .prepare(
        `UPDATE user_inputs SET status = ?, updated_at = ?
         WHERE workspace_id = ? AND input_id = ? AND status = 'pending'`,
      )
      .run(status, this.clock.now(), this.workspaceId, inputId);
    if (Number(res.changes) === 1) {
      this.appendEvent(`user_input.${status}`, { inputId });
      return true;
    }
    return false;
  }

  // ---- Contracts, Channels & Boards ----

  publishContract(params: {
    readonly contractId: string;
    readonly publisherProjectId: string;
    readonly publishedByAgentId: string;
    readonly schemaPayload: string;
    readonly changelog?: string;
  }): ContractRecord {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT COALESCE(MAX(revision), 0) AS rev FROM contracts WHERE workspace_id = ? AND contract_id = ?`,
        )
        .get(this.workspaceId, params.contractId) as { rev: number };
      const revision = Number(row.rev) + 1;
      const now = this.clock.now();
      this.db
        .prepare(
          `INSERT INTO contracts (workspace_id, contract_id, revision, publisher_project_id, published_by_agent_id, schema_payload, changelog, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          params.contractId,
          revision,
          params.publisherProjectId,
          params.publishedByAgentId,
          params.schemaPayload,
          params.changelog ?? '',
          now,
        );
      this.appendEvent('contract.published', {
        contractId: params.contractId,
        revision,
        publisherProjectId: params.publisherProjectId,
        publishedByAgentId: params.publishedByAgentId,
      });
      return this.getContract(params.contractId, revision)!;
    });
  }

  getContract(contractId: string, revision?: number): ContractRecord | null {
    const r =
      revision !== undefined
        ? (this.db
            .prepare(`SELECT * FROM contracts WHERE workspace_id = ? AND contract_id = ? AND revision = ?`)
            .get(this.workspaceId, contractId, revision) as Record<string, unknown> | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM contracts WHERE workspace_id = ? AND contract_id = ? ORDER BY revision DESC LIMIT 1`,
            )
            .get(this.workspaceId, contractId) as Record<string, unknown> | undefined);
    return r ? this.mapContractRow(r) : null;
  }

  listContracts(contractId?: string): ContractRecord[] {
    const rows = contractId
      ? (this.db
          .prepare(`SELECT * FROM contracts WHERE workspace_id = ? AND contract_id = ? ORDER BY revision ASC`)
          .all(this.workspaceId, contractId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM contracts WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC`)
          .all(this.workspaceId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapContractRow(r));
  }

  appendChannelMessage(params: {
    readonly scopeId: string;
    readonly fromActor: ActorKey;
    readonly toActor?: ActorKey | null;
    readonly body: string;
    readonly metadata?: Record<string, unknown>;
  }): ChannelMessage {
    return this.transaction(() => {
      const now = this.clock.now();
      const messageId = `msg-${randomUUID().slice(0, 8)}`;
      const ev = this.appendEvent('channel.message', {
        messageId,
        scopeId: params.scopeId,
        fromActor: params.fromActor,
        toActor: params.toActor ?? null,
        body: params.body,
        metadata: params.metadata ?? {},
      });
      this.db
        .prepare(
          `INSERT INTO channel_messages (message_id, workspace_id, scope_id, from_actor, to_actor, body, metadata_json, workspace_seq, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          this.workspaceId,
          params.scopeId,
          params.fromActor,
          params.toActor ?? null,
          params.body,
          JSON.stringify(params.metadata ?? {}),
          ev.workspaceSeq,
          now,
        );
      return {
        messageId,
        workspaceId: this.workspaceId,
        scopeId: params.scopeId,
        fromActor: params.fromActor,
        toActor: params.toActor ?? null,
        body: params.body,
        metadata: params.metadata ?? {},
        workspaceSeq: ev.workspaceSeq,
        createdAt: now,
      };
    });
  }

  listChannelMessages(scopeId?: string, limit = 200): ChannelMessage[] {
    const rows = scopeId
      ? (this.db
          .prepare(
            `SELECT * FROM channel_messages WHERE workspace_id = ? AND scope_id = ? ORDER BY workspace_seq ASC LIMIT ?`,
          )
          .all(this.workspaceId, scopeId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT * FROM channel_messages WHERE workspace_id = ? ORDER BY workspace_seq ASC LIMIT ?`)
          .all(this.workspaceId, limit) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      messageId: String(r.message_id),
      workspaceId: String(r.workspace_id),
      scopeId: String(r.scope_id),
      fromActor: String(r.from_actor) as ActorKey,
      toActor: r.to_actor === null ? null : (String(r.to_actor) as ActorKey),
      body: String(r.body),
      metadata: JSON.parse(String(r.metadata_json)) as Record<string, unknown>,
      workspaceSeq: Number(r.workspace_seq),
      createdAt: Number(r.created_at),
    }));
  }

  upsertBoardItem(params: {
    readonly scopeId: string;
    readonly itemId: string;
    readonly content: Record<string, unknown>;
    readonly expectedRevision?: number;
    readonly updatedBy: ActorKey;
  }): { readonly ok: true; readonly record: BoardItemRecord } | { readonly ok: false; readonly actualRevision: number } {
    return this.transaction(() => {
      const existing = this.getBoardItem(params.scopeId, params.itemId);
      const actualRev = existing?.revision ?? 0;
      if (params.expectedRevision !== undefined && params.expectedRevision !== actualRev) {
        return { ok: false as const, actualRevision: actualRev };
      }
      const nextRev = actualRev + 1;
      const now = this.clock.now();
      this.db
        .prepare(
          `INSERT INTO board_items (workspace_id, scope_id, item_id, content_json, revision, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, scope_id, item_id) DO UPDATE SET
             content_json = excluded.content_json,
             revision = excluded.revision,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`,
        )
        .run(
          this.workspaceId,
          params.scopeId,
          params.itemId,
          JSON.stringify(params.content),
          nextRev,
          params.updatedBy,
          now,
        );
      this.appendEvent('board.updated', {
        scopeId: params.scopeId,
        itemId: params.itemId,
        revision: nextRev,
        updatedBy: params.updatedBy,
      });
      return { ok: true as const, record: this.getBoardItem(params.scopeId, params.itemId)! };
    });
  }

  getBoardItem(scopeId: string, itemId: string): BoardItemRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM board_items WHERE workspace_id = ? AND scope_id = ? AND item_id = ?`)
      .get(this.workspaceId, scopeId, itemId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      workspaceId: String(r.workspace_id),
      scopeId: String(r.scope_id),
      itemId: String(r.item_id),
      content: JSON.parse(String(r.content_json)) as Record<string, unknown>,
      revision: Number(r.revision),
      updatedBy: String(r.updated_by) as ActorKey,
      updatedAt: Number(r.updated_at),
    };
  }

  listBoardItems(scopeId: string): BoardItemRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM board_items WHERE workspace_id = ? AND scope_id = ? ORDER BY updated_at ASC`)
      .all(this.workspaceId, scopeId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      workspaceId: String(r.workspace_id),
      scopeId: String(r.scope_id),
      itemId: String(r.item_id),
      content: JSON.parse(String(r.content_json)) as Record<string, unknown>,
      revision: Number(r.revision),
      updatedBy: String(r.updated_by) as ActorKey,
      updatedAt: Number(r.updated_at),
    }));
  }

  /** Returns the earliest pending deadline timestamp across approvals, user_inputs, and non-paused WaitGroups. */
  getNextDeadlineAt(): number | null {
    let earliest: number | null = null;
    const consider = (ts: number | null | undefined) => {
      if (ts === null || ts === undefined) return;
      if (earliest === null || ts < earliest) earliest = ts;
    };

    const aprRow = this.db
      .prepare(`SELECT MIN(expires_at) AS ts FROM approvals WHERE workspace_id = ? AND decision_state = 'pending' AND expires_at IS NOT NULL`)
      .get(this.workspaceId) as { ts: number | null } | undefined;
    consider(aprRow?.ts);

    const uiRow = this.db
      .prepare(`SELECT MIN(expires_at) AS ts FROM user_inputs WHERE workspace_id = ? AND status = 'pending' AND expires_at IS NOT NULL`)
      .get(this.workspaceId) as { ts: number | null } | undefined;
    consider(uiRow?.ts);

    const wgRow = this.db
      .prepare(
        `SELECT MIN(wg.deadline_at) AS ts
         FROM wait_groups wg
         LEFT JOIN tasks t ON t.workspace_id = wg.workspace_id AND t.task_id = wg.task_id
         WHERE wg.workspace_id = ? AND wg.status = 'collecting' AND wg.deadline_at IS NOT NULL
           AND (t.status IS NULL OR t.status != 'paused')`,
      )
      .get(this.workspaceId) as { ts: number | null } | undefined;
    consider(wgRow?.ts);

    return earliest;
  }

  // ---- Persisted Runtime Bindings & Session Checkpoints (Phase 3 R1 / R3c) ----

  getSetting<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM workspace_settings WHERE workspace_id = ? AND key = ?')
      .get(this.workspaceId, key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }

  setSetting(key: string, value: unknown): void {
    if (value === undefined) {
      this.db.prepare('DELETE FROM workspace_settings WHERE workspace_id = ? AND key = ?').run(this.workspaceId, key);
      return;
    }
    this.db.prepare('INSERT OR REPLACE INTO workspace_settings (workspace_id, key, value) VALUES (?, ?, ?)')
      .run(this.workspaceId, key, JSON.stringify(value));
  }

  discardUnusedMain(): void {
    this.db.prepare("DELETE FROM agent_runtime_bindings WHERE workspace_id = ? AND agent_id = 'main/pm'").run(this.workspaceId);
    this.db.prepare("DELETE FROM principals WHERE workspace_id = ? AND agent_id = 'main/pm'").run(this.workspaceId);
    this.db.prepare("DELETE FROM projects WHERE workspace_id = ? AND project_id = 'main'").run(this.workspaceId);
  }

  clearSessionCheckpoint(hostSessionId: string): void {
    this.db.prepare('DELETE FROM session_checkpoints WHERE workspace_id = ? AND host_session_id = ?')
      .run(this.workspaceId, hostSessionId);
  }

  upsertAgentRuntimeBinding(agentId: string, binding: Record<string, unknown>): void {
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO agent_runtime_bindings (workspace_id, agent_id, binding_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_id, agent_id) DO UPDATE SET
           binding_json = excluded.binding_json,
           updated_at = excluded.updated_at`,
      )
      .run(this.workspaceId, agentId, JSON.stringify(binding), now);
  }

  listAgentRuntimeBindings(): Array<{ readonly agentId: string; readonly binding: Record<string, unknown> }> {
    const rows = this.db
      .prepare(`SELECT agent_id, binding_json FROM agent_runtime_bindings WHERE workspace_id = ? ORDER BY agent_id ASC`)
      .all(this.workspaceId) as Array<{ agent_id: string; binding_json: string }>;
    return rows.map((r) => ({
      agentId: r.agent_id,
      binding: JSON.parse(r.binding_json) as Record<string, unknown>,
    }));
  }

  upsertSessionCheckpoint(input: {
    readonly hostSessionId: string;
    readonly agentId: string;
    readonly engineKind: string;
    readonly nativeSessionId: string;
    readonly principalGeneration: number;
    readonly lastTaskId: string | null;
    readonly cwd?: string | null;
  }): void {
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO session_checkpoints (
           workspace_id, host_session_id, agent_id, engine_kind, native_session_id,
           principal_generation, last_task_id, cwd, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, host_session_id) DO UPDATE SET
           agent_id = excluded.agent_id,
           engine_kind = excluded.engine_kind,
           native_session_id = excluded.native_session_id,
           principal_generation = excluded.principal_generation,
           last_task_id = excluded.last_task_id,
           cwd = excluded.cwd,
           updated_at = excluded.updated_at`,
      )
      .run(
        this.workspaceId,
        input.hostSessionId,
        input.agentId,
        input.engineKind,
        input.nativeSessionId,
        input.principalGeneration,
        input.lastTaskId,
        input.cwd ?? null,
        now,
      );
  }

  getSessionCheckpoint(hostSessionId: string): PersistedSessionCheckpoint | null {
    const r = this.db
      .prepare(`SELECT * FROM session_checkpoints WHERE workspace_id = ? AND host_session_id = ?`)
      .get(this.workspaceId, hostSessionId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      workspaceId: String(r.workspace_id),
      hostSessionId: String(r.host_session_id),
      agentId: String(r.agent_id),
      engineKind: String(r.engine_kind),
      nativeSessionId: String(r.native_session_id),
      principalGeneration: Number(r.principal_generation),
      lastTaskId: r.last_task_id === null ? null : String(r.last_task_id),
      cwd: r.cwd === null || r.cwd === undefined ? null : String(r.cwd),
      updatedAt: Number(r.updated_at),
    };
  }

  // ---- Dynamic Projects & KB Promotion Proposals (Phase 3) ----

  upsertProject(input: {
    readonly projectId: string;
    readonly name: string;
    readonly rootDir: string;
    readonly pmAgentId: string;
    readonly status?: ProjectStatus;
  }): ProjectRecord {
    const now = this.clock.now();
    const existing = this.getProject(input.projectId);
    if (existing) {
      const nextStatus = input.status ?? existing.status;
      this.db
        .prepare(
          `UPDATE projects SET name = ?, root_dir = ?, pm_agent_id = ?, status = ?, updated_at = ?
           WHERE workspace_id = ? AND project_id = ?`,
        )
        .run(input.name, input.rootDir, input.pmAgentId, nextStatus, now, this.workspaceId, input.projectId);
    } else {
      this.db
        .prepare(
          `INSERT INTO projects (workspace_id, project_id, name, root_dir, pm_agent_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          this.workspaceId,
          input.projectId,
          input.name,
          input.rootDir,
          input.pmAgentId,
          input.status ?? 'active',
          now,
          now,
        );
    }
    return this.getProject(input.projectId)!;
  }

  getProject(projectId: string): ProjectRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM projects WHERE workspace_id = ? AND project_id = ?`)
      .get(this.workspaceId, projectId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      projectId: String(row.project_id),
      workspaceId: String(row.workspace_id),
      name: String(row.name),
      rootDir: String(row.root_dir),
      pmAgentId: String(row.pm_agent_id),
      status: String(row.status) as ProjectStatus,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listProjects(status?: ProjectStatus): ProjectRecord[] {
    const sql = status
      ? `SELECT * FROM projects WHERE workspace_id = ? AND status = ? ORDER BY created_at ASC`
      : `SELECT * FROM projects WHERE workspace_id = ? ORDER BY created_at ASC`;
    const rows = (status
      ? this.db.prepare(sql).all(this.workspaceId, status)
      : this.db.prepare(sql).all(this.workspaceId)) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      projectId: String(row.project_id),
      workspaceId: String(row.workspace_id),
      name: String(row.name),
      rootDir: String(row.root_dir),
      pmAgentId: String(row.pm_agent_id),
      status: String(row.status) as ProjectStatus,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  updateProjectStatus(projectId: string, status: ProjectStatus): ProjectRecord {
    const existing = this.getProject(projectId);
    if (!existing) throw new EntityNotFoundError('Project', projectId);
    const now = this.clock.now();
    this.db
      .prepare(`UPDATE projects SET status = ?, updated_at = ? WHERE workspace_id = ? AND project_id = ?`)
      .run(status, now, this.workspaceId, projectId);
    return this.getProject(projectId)!;
  }

  createKbPromotionProposal(input: {
    readonly proposalId?: string;
    readonly entryId: string;
    readonly sourceScope: string;
    readonly snapshotHash: string;
    readonly nominatedBy: string;
    readonly markdownContent: string;
    readonly status?: PromotionProposal['status'];
  }): StoredKbPromotionProposal {
    const proposalId = input.proposalId ?? `kbp-${randomUUID().slice(0, 8)}`;
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO kb_promotions (
           proposal_id, workspace_id, entry_id, source_scope, target_scope, snapshot_hash,
           nominated_by, markdown_content, status, approval_id, reviewed_by, review_note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'global', ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        proposalId,
        this.workspaceId,
        input.entryId,
        input.sourceScope,
        input.snapshotHash,
        input.nominatedBy,
        input.markdownContent,
        input.status ?? 'pending_chief',
        now,
        now,
      );
    this.appendEvent('kb.l2_nominated', {
      proposalId,
      entryId: input.entryId,
      sourceScope: input.sourceScope,
      snapshotHash: input.snapshotHash,
      nominatedBy: input.nominatedBy,
    });
    return this.getKbPromotionProposal(proposalId)!;
  }

  getKbPromotionProposal(proposalId: string): StoredKbPromotionProposal | null {
    const row = this.db
      .prepare(`SELECT * FROM kb_promotions WHERE workspace_id = ? AND proposal_id = ?`)
      .get(this.workspaceId, proposalId) as Record<string, unknown> | undefined;
    return row ? this.mapKbPromotionRow(row) : null;
  }

  getKbPromotionByApprovalId(approvalId: string): StoredKbPromotionProposal | null {
    const row = this.db
      .prepare(`SELECT * FROM kb_promotions WHERE workspace_id = ? AND approval_id = ?`)
      .get(this.workspaceId, approvalId) as Record<string, unknown> | undefined;
    return row ? this.mapKbPromotionRow(row) : null;
  }

  listKbPromotionProposals(status?: PromotionProposal['status']): StoredKbPromotionProposal[] {
    const sql = status
      ? `SELECT * FROM kb_promotions WHERE workspace_id = ? AND status = ? ORDER BY created_at ASC`
      : `SELECT * FROM kb_promotions WHERE workspace_id = ? ORDER BY created_at ASC`;
    const rows = (status
      ? this.db.prepare(sql).all(this.workspaceId, status)
      : this.db.prepare(sql).all(this.workspaceId)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapKbPromotionRow(r));
  }

  updateKbPromotionProposal(
    proposalId: string,
    patch: {
      readonly status?: PromotionProposal['status'];
      readonly approvalId?: string | null;
      readonly reviewedBy?: string | null;
      readonly reviewNote?: string | null;
    },
  ): StoredKbPromotionProposal {
    const cur = this.getKbPromotionProposal(proposalId);
    if (!cur) throw new EntityNotFoundError('KbPromotionProposal', proposalId);
    const now = this.clock.now();
    this.db
      .prepare(
        `UPDATE kb_promotions
         SET status = ?, approval_id = ?, reviewed_by = ?, review_note = ?, updated_at = ?
         WHERE workspace_id = ? AND proposal_id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.approvalId !== undefined ? patch.approvalId : (cur.approvalId ?? null),
        patch.reviewedBy !== undefined ? patch.reviewedBy : (cur.reviewedBy ?? null),
        patch.reviewNote !== undefined ? patch.reviewNote : (cur.reviewNote ?? null),
        now,
        this.workspaceId,
        proposalId,
      );
    return this.getKbPromotionProposal(proposalId)!;
  }

  private mapKbPromotionRow(r: Record<string, unknown>): StoredKbPromotionProposal {
    return {
      proposalId: String(r.proposal_id),
      workspaceId: String(r.workspace_id),
      assetType: 'knowledge',
      assetId: String(r.entry_id),
      entryId: String(r.entry_id),
      sourceScope: String(r.source_scope),
      targetScope: 'global',
      snapshotHash: String(r.snapshot_hash),
      nominatedBy: String(r.nominated_by),
      markdownContent: String(r.markdown_content),
      status: String(r.status) as PromotionProposal['status'],
      approvalId: r.approval_id === null ? null : String(r.approval_id),
      reviewedBy: r.reviewed_by === null ? null : String(r.reviewed_by),
      reviewNote: r.review_note === null ? null : String(r.review_note),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // ---- Phase 4: L1 Tool Candidates, Tool/Skill Promotions & Multi-Writer Worktrees ----

  upsertL1ToolCandidate(input: {
    readonly candidateId?: string;
    readonly projectId: string;
    readonly toolName: string;
    readonly version: string;
    readonly snapshotHash: string;
    readonly snapshotDir: string;
    readonly manifest: ToolManifest;
    readonly status: StoredL1ToolCandidate['status'];
    readonly selfTestReport?: ToolSelfTestReport | null;
    readonly author: string;
    readonly reviewedBy?: string | null;
    readonly reviewNote?: string | null;
  }): StoredL1ToolCandidate {
    const existing = this.getL1ToolCandidate(input.projectId, input.toolName, input.version);
    const now = this.clock.now();
    const candidateId = existing?.candidateId ?? input.candidateId ?? `l1tool-${randomUUID().slice(0, 10)}`;
    this.db
      .prepare(
        `INSERT INTO l1_tool_candidates (
           candidate_id, workspace_id, project_id, tool_name, version, snapshot_hash, snapshot_dir,
           manifest_json, status, self_test_report_json, author, reviewed_by, review_note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, project_id, tool_name, version) DO UPDATE SET
           snapshot_hash = excluded.snapshot_hash,
           snapshot_dir = excluded.snapshot_dir,
           manifest_json = excluded.manifest_json,
           status = excluded.status,
           self_test_report_json = excluded.self_test_report_json,
           reviewed_by = excluded.reviewed_by,
           review_note = excluded.review_note,
           updated_at = excluded.updated_at`,
      )
      .run(
        candidateId,
        this.workspaceId,
        input.projectId,
        input.toolName,
        input.version,
        input.snapshotHash,
        input.snapshotDir,
        JSON.stringify(input.manifest),
        input.status,
        input.selfTestReport ? JSON.stringify(input.selfTestReport) : null,
        input.author,
        input.reviewedBy ?? null,
        input.reviewNote ?? null,
        existing?.createdAt ?? now,
        now,
      );
    return this.getL1ToolCandidate(input.projectId, input.toolName, input.version)!;
  }

  getL1ToolCandidate(projectId: string, toolName: string, version: string): StoredL1ToolCandidate | null {
    const row = this.db
      .prepare(
        `SELECT * FROM l1_tool_candidates
         WHERE workspace_id = ? AND project_id = ? AND tool_name = ? AND version = ?`,
      )
      .get(this.workspaceId, projectId, toolName, version) as Record<string, unknown> | undefined;
    return row ? this.mapL1ToolCandidateRow(row) : null;
  }

  listL1ToolCandidates(projectId?: string, toolName?: string): StoredL1ToolCandidate[] {
    let sql = `SELECT * FROM l1_tool_candidates WHERE workspace_id = ?`;
    const args: Array<string> = [this.workspaceId];
    if (projectId) {
      sql += ` AND project_id = ?`;
      args.push(projectId);
    }
    if (toolName) {
      sql += ` AND tool_name = ?`;
      args.push(toolName);
    }
    sql += ` ORDER BY created_at DESC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapL1ToolCandidateRow(r));
  }

  createToolPromotionProposal(input: {
    readonly proposalId?: string;
    readonly assetType: 'tool' | 'skill';
    readonly toolName: string;
    readonly version: string;
    readonly sourceScope: string;
    readonly snapshotHash: string;
    readonly snapshotDir: string;
    readonly manifest?: ToolManifest | null;
    readonly selfTestReport?: ToolSelfTestReport | null;
    readonly nominatedBy: string;
    readonly status?: PromotionProposal['status'];
  }): StoredToolPromotionProposal {
    const proposalId = input.proposalId ?? `tprop-${randomUUID().slice(0, 10)}`;
    const now = this.clock.now();
    const assetId = `${input.toolName}@${input.version}`;
    this.db
      .prepare(
        `INSERT INTO tool_promotions (
           proposal_id, workspace_id, asset_type, asset_id, tool_name, version, source_scope, target_scope,
           snapshot_hash, snapshot_dir, manifest_json, self_test_report_json, nominated_by, status,
           approval_id, reviewed_by, review_note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'global', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        proposalId,
        this.workspaceId,
        input.assetType,
        assetId,
        input.toolName,
        input.version,
        input.sourceScope,
        input.snapshotHash,
        input.snapshotDir,
        input.manifest ? JSON.stringify(input.manifest) : null,
        input.selfTestReport ? JSON.stringify(input.selfTestReport) : null,
        input.nominatedBy,
        input.status ?? 'pending_chief',
        now,
        now,
      );
    return this.getToolPromotionProposal(proposalId)!;
  }

  getToolPromotionProposal(proposalId: string): StoredToolPromotionProposal | null {
    const row = this.db
      .prepare(`SELECT * FROM tool_promotions WHERE workspace_id = ? AND proposal_id = ?`)
      .get(this.workspaceId, proposalId) as Record<string, unknown> | undefined;
    return row ? this.mapToolPromotionRow(row) : null;
  }

  getToolPromotionByApprovalId(approvalId: string): StoredToolPromotionProposal | null {
    const row = this.db
      .prepare(`SELECT * FROM tool_promotions WHERE workspace_id = ? AND approval_id = ? LIMIT 1`)
      .get(this.workspaceId, approvalId) as Record<string, unknown> | undefined;
    return row ? this.mapToolPromotionRow(row) : null;
  }

  listToolPromotionProposals(status?: PromotionProposal['status']): StoredToolPromotionProposal[] {
    const sql = status
      ? `SELECT * FROM tool_promotions WHERE workspace_id = ? AND status = ? ORDER BY created_at DESC`
      : `SELECT * FROM tool_promotions WHERE workspace_id = ? ORDER BY created_at DESC`;
    const rows = (status ? this.db.prepare(sql).all(this.workspaceId, status) : this.db.prepare(sql).all(this.workspaceId)) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapToolPromotionRow(r));
  }

  updateToolPromotionProposal(
    proposalId: string,
    patch: {
      readonly status?: PromotionProposal['status'];
      readonly approvalId?: string | null;
      readonly reviewedBy?: string | null;
      readonly reviewNote?: string | null;
    },
  ): StoredToolPromotionProposal {
    const existing = this.getToolPromotionProposal(proposalId);
    if (!existing) throw new EntityNotFoundError('ToolPromotionProposal', proposalId);
    const now = this.clock.now();
    this.db
      .prepare(
        `UPDATE tool_promotions
         SET status = ?, approval_id = ?, reviewed_by = ?, review_note = ?, updated_at = ?
         WHERE workspace_id = ? AND proposal_id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.approvalId !== undefined ? patch.approvalId : (existing.approvalId ?? null),
        patch.reviewedBy !== undefined ? patch.reviewedBy : (existing.reviewedBy ?? null),
        patch.reviewNote !== undefined ? patch.reviewNote : (existing.reviewNote ?? null),
        now,
        this.workspaceId,
        proposalId,
      );
    return this.getToolPromotionProposal(proposalId)!;
  }

  createWorktreeRecord(input: {
    readonly worktreeId?: string;
    readonly projectId: string;
    readonly taskId: string;
    readonly agentId: string;
    readonly repoRoot: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly baseCommitSha: string;
    readonly headCommitSha?: string | null;
    readonly status?: WorktreeStatus;
  }): WorktreeRecord {
    const worktreeId = input.worktreeId ?? `wt-${randomUUID().slice(0, 10)}`;
    const now = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO worktrees (
           worktree_id, workspace_id, project_id, task_id, agent_id, repo_root, worktree_path,
           branch_name, base_commit_sha, head_commit_sha, merged_into_commit_sha, conflicted_files_json,
           status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?, ?)`,
      )
      .run(
        worktreeId,
        this.workspaceId,
        input.projectId,
        input.taskId,
        input.agentId,
        input.repoRoot,
        input.worktreePath,
        input.branchName,
        input.baseCommitSha,
        input.headCommitSha ?? input.baseCommitSha,
        input.status ?? 'active',
        now,
        now,
      );
    return this.getWorktreeRecord(worktreeId)!;
  }

  getWorktreeRecord(worktreeId: string): WorktreeRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM worktrees WHERE workspace_id = ? AND worktree_id = ?`)
      .get(this.workspaceId, worktreeId) as Record<string, unknown> | undefined;
    return row ? this.mapWorktreeRow(row) : null;
  }

  listWorktreeRecords(filter?: {
    readonly projectId?: string;
    readonly taskId?: string;
    readonly status?: WorktreeStatus;
  }): WorktreeRecord[] {
    let sql = `SELECT * FROM worktrees WHERE workspace_id = ?`;
    const args: Array<string> = [this.workspaceId];
    if (filter?.projectId) {
      sql += ` AND project_id = ?`;
      args.push(filter.projectId);
    }
    if (filter?.taskId) {
      sql += ` AND task_id = ?`;
      args.push(filter.taskId);
    }
    if (filter?.status) {
      sql += ` AND status = ?`;
      args.push(filter.status);
    }
    sql += ` ORDER BY created_at ASC`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorktreeRow(r));
  }

  updateWorktreeRecord(
    worktreeId: string,
    patch: {
      readonly headCommitSha?: string | null;
      readonly mergedIntoCommitSha?: string | null;
      readonly conflictedFiles?: readonly string[];
      readonly status?: WorktreeStatus;
    },
  ): WorktreeRecord {
    const existing = this.getWorktreeRecord(worktreeId);
    if (!existing) throw new EntityNotFoundError('Worktree', worktreeId);
    const now = this.clock.now();
    this.db
      .prepare(
        `UPDATE worktrees
         SET head_commit_sha = ?, merged_into_commit_sha = ?, conflicted_files_json = ?, status = ?, updated_at = ?
         WHERE workspace_id = ? AND worktree_id = ?`,
      )
      .run(
        patch.headCommitSha !== undefined ? patch.headCommitSha : (existing.headCommitSha ?? null),
        patch.mergedIntoCommitSha !== undefined ? patch.mergedIntoCommitSha : (existing.mergedIntoCommitSha ?? null),
        JSON.stringify(patch.conflictedFiles ?? existing.conflictedFiles),
        patch.status ?? existing.status,
        now,
        this.workspaceId,
        worktreeId,
      );
    return this.getWorktreeRecord(worktreeId)!;
  }

  updateTaskTargetDir(taskId: string, targetDir: string | null): StoredTask {
    const existing = this.getTask(taskId);
    if (!existing) throw new EntityNotFoundError('Task', taskId);
    const now = this.clock.now();
    this.db
      .prepare(`UPDATE tasks SET target_dir = ?, updated_at = ? WHERE workspace_id = ? AND task_id = ?`)
      .run(targetDir, now, this.workspaceId, taskId);
    return this.getTask(taskId)!;
  }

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
      const byTurn = new Map<
        string,
        {
          workspaceSeq: number;
          turnId: string;
          taskId: string | null;
          agentId: string | null;
          text: string;
          createdAt: number;
          fromMessageFinal: boolean;
        }
      >();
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

  // ---- Internal Schema & Row Mappers ----

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        workspace_id TEXT PRIMARY KEY,
        daemon_epoch INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS session_generations (
        workspace_id TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        next_generation INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, host_session_id)
      );

      CREATE TABLE IF NOT EXISTS principals (
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        role TEXT NOT NULL,
        project_id TEXT,
        generation INTEGER NOT NULL,
        allowed_scopes_json TEXT NOT NULL,
        file_scope_json TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (workspace_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS waves (
        wave_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        active_duration_ms INTEGER NOT NULL DEFAULT 0,
        active_interval_started_at INTEGER,
        total_turns_used INTEGER NOT NULL DEFAULT 0,
        cancelled_by_user INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, wave_id)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT NOT NULL,
        wave_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        required INTEGER NOT NULL DEFAULT 1,
        assignee TEXT NOT NULL,
        acceptor TEXT NOT NULL,
        acceptance_criteria TEXT NOT NULL,
        status TEXT NOT NULL,
        pre_pause_status TEXT,
        paused_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        target_dir TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS task_contract_adoptions (
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        offered_revision INTEGER,
        adopted_contract_revision INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, task_id, contract_id)
      );

      CREATE TABLE IF NOT EXISTS wait_groups (
        wait_group_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        task_revision INTEGER NOT NULL,
        origin_turn_id TEXT NOT NULL,
        origin_turn_ended INTEGER NOT NULL DEFAULT 0,
        quorum_mode TEXT NOT NULL,
        quorum_threshold INTEGER NOT NULL,
        deadline_at INTEGER,
        paused_remaining_ms INTEGER,
        partial_policy TEXT NOT NULL DEFAULT 'fail',
        status TEXT NOT NULL,
        unreachable_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, wait_group_id)
      );

      CREATE TABLE IF NOT EXISTS dependencies (
        request_id TEXT NOT NULL,
        wait_group_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        requester_task_id TEXT NOT NULL,
        requester_agent_id TEXT NOT NULL,
        handler_agent_id TEXT NOT NULL,
        target_task_id TEXT,
        external_request_id TEXT,
        contract_id TEXT,
        version_constraint TEXT,
        offered_revision INTEGER,
        adopted_contract_revision INTEGER,
        summary TEXT,
        stage TEXT NOT NULL,
        deadline_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, request_id)
      );

      CREATE TABLE IF NOT EXISTS external_dependencies (
        external_request_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        internal_request_id TEXT,
        from_project_id TEXT NOT NULL,
        to_project_id TEXT NOT NULL,
        from_pm_id TEXT NOT NULL,
        to_pm_id TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        version_constraint TEXT,
        summary TEXT NOT NULL,
        offered_revision INTEGER,
        offered_payload TEXT,
        rejected_revisions_json TEXT NOT NULL DEFAULT '[]',
        stage TEXT NOT NULL,
        deadline_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, external_request_id)
      );

      CREATE TABLE IF NOT EXISTS resume_intents (
        intent_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        wait_group_id TEXT NOT NULL,
        task_revision INTEGER NOT NULL,
        status TEXT NOT NULL,
        lease_owner TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, intent_id),
        UNIQUE (workspace_id, task_id, wait_group_id)
      );

      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        task_revision INTEGER NOT NULL,
        executor_agent_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        status TEXT NOT NULL,
        retry_reason TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        PRIMARY KEY (workspace_id, attempt_id)
      );

      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        connection_instance_id TEXT NOT NULL,
        connection_generation INTEGER NOT NULL,
        native_session_id TEXT NOT NULL,
        native_turn_or_rpc_id_json TEXT,
        terminal_status TEXT NOT NULL,
        usage_json TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        PRIMARY KEY (workspace_id, turn_id)
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        artifact_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        version_ref TEXT NOT NULL,
        evidence TEXT,
        checks_passed INTEGER,
        verdict TEXT NOT NULL,
        verdict_by TEXT,
        verdict_note TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, artifact_id)
      );

      CREATE TABLE IF NOT EXISTS execution_intents (
        intent_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        target_dir TEXT,
        write_generation INTEGER NOT NULL,
        pid INTEGER,
        host_session_id TEXT,
        connection_instance_id TEXT,
        connection_generation INTEGER,
        native_session_id TEXT,
        status TEXT NOT NULL,
        stop_evidence TEXT NOT NULL DEFAULT 'unknown',
        workspace_digest_before TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, intent_id)
      );

      CREATE TABLE IF NOT EXISTS directory_write_generations (
        workspace_id TEXT NOT NULL,
        target_dir TEXT NOT NULL,
        last_generation INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (workspace_id, target_dir)
      );

      CREATE TABLE IF NOT EXISTS directory_locks (
        workspace_id TEXT NOT NULL,
        target_dir TEXT NOT NULL,
        write_generation INTEGER NOT NULL,
        intent_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        holder_agent_id TEXT NOT NULL,
        status TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, target_dir)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        attempt_id TEXT,
        host_session_id TEXT,
        connection_instance_id TEXT,
        connection_generation INTEGER,
        turn_id TEXT,
        native_request_id_json TEXT,
        asset_ref_json TEXT,
        summary TEXT NOT NULL,
        options_json TEXT NOT NULL,
        decision_state TEXT NOT NULL,
        decision_json TEXT,
        decided_by TEXT,
        delivery_state TEXT NOT NULL,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, approval_id)
      );

      CREATE TABLE IF NOT EXISTS user_inputs (
        input_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        wave_id TEXT,
        task_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        connection_instance_id TEXT NOT NULL,
        connection_generation INTEGER NOT NULL,
        turn_id TEXT NOT NULL,
        native_request_id_json TEXT NOT NULL,
        is_blocking INTEGER NOT NULL,
        questions_json TEXT NOT NULL,
        status TEXT NOT NULL,
        answers_json TEXT,
        answered_by TEXT,
        consumed INTEGER NOT NULL DEFAULT 0,
        delivered_attempt_id TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, input_id)
      );

      CREATE TABLE IF NOT EXISTS contracts (
        workspace_id TEXT NOT NULL,
        contract_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        publisher_project_id TEXT NOT NULL,
        published_by_agent_id TEXT NOT NULL,
        schema_payload TEXT NOT NULL,
        changelog TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, contract_id, revision)
      );

      CREATE TABLE IF NOT EXISTS channel_messages (
        message_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        from_actor TEXT NOT NULL,
        to_actor TEXT,
        body TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        workspace_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS board_items (
        workspace_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        content_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, scope_id, item_id)
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        workspace_id TEXT NOT NULL,
        actor_key TEXT NOT NULL,
        command_id TEXT NOT NULL,
        command_type TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, actor_key, command_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        workspace_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        daemon_epoch INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        root_dir TEXT NOT NULL,
        pm_agent_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, project_id)
      );

      CREATE TABLE IF NOT EXISTS kb_promotions (
        proposal_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        source_scope TEXT NOT NULL,
        target_scope TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        nominated_by TEXT NOT NULL,
        markdown_content TEXT NOT NULL,
        status TEXT NOT NULL,
        approval_id TEXT,
        reviewed_by TEXT,
        review_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, proposal_id)
      );

      CREATE TABLE IF NOT EXISTS workspace_settings (
        workspace_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (workspace_id, key)
      );
      CREATE TABLE IF NOT EXISTS agent_runtime_bindings (
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS session_checkpoints (
        workspace_id TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        engine_kind TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        principal_generation INTEGER NOT NULL,
        last_task_id TEXT,
        cwd TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, host_session_id)
      );

      CREATE TABLE IF NOT EXISTS l1_tool_candidates (
        candidate_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        version TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        snapshot_dir TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        status TEXT NOT NULL,
        self_test_report_json TEXT,
        author TEXT NOT NULL,
        reviewed_by TEXT,
        review_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, project_id, tool_name, version)
      );

      CREATE TABLE IF NOT EXISTS tool_promotions (
        proposal_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        asset_type TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        version TEXT NOT NULL,
        source_scope TEXT NOT NULL,
        target_scope TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        snapshot_dir TEXT NOT NULL,
        manifest_json TEXT,
        self_test_report_json TEXT,
        nominated_by TEXT NOT NULL,
        status TEXT NOT NULL,
        approval_id TEXT,
        reviewed_by TEXT,
        review_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, proposal_id)
      );

      CREATE TABLE IF NOT EXISTS worktrees (
        worktree_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        repo_root TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        base_commit_sha TEXT NOT NULL,
        head_commit_sha TEXT,
        merged_into_commit_sha TEXT,
        conflicted_files_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, worktree_id)
      );

      CREATE INDEX IF NOT EXISTS idx_events_ws_seq ON events(workspace_id, workspace_seq);
      CREATE INDEX IF NOT EXISTS idx_tasks_wave ON tasks(workspace_id, wave_id);
      CREATE INDEX IF NOT EXISTS idx_deps_wg ON dependencies(workspace_id, wait_group_id);
    `);
  }

  private bumpDaemonEpoch(): number {
    const row = this.db
      .prepare(
        `INSERT INTO meta (workspace_id, daemon_epoch) VALUES (?, 1)
         ON CONFLICT(workspace_id) DO UPDATE SET daemon_epoch = meta.daemon_epoch + 1
         RETURNING daemon_epoch`,
      )
      .get(this.workspaceId) as { daemon_epoch: number };
    return row.daemon_epoch;
  }

  private mapWaveRow(r: Record<string, unknown>): StoredWave {
    return {
      waveId: String(r.wave_id),
      workspaceId: String(r.workspace_id),
      goal: String(r.goal),
      status: String(r.status) as WaveStatus,
      budget: JSON.parse(String(r.budget_json)) as WaveBudget,
      activeDurationMs: Number(r.active_duration_ms),
      activeIntervalStartedAt: r.active_interval_started_at === null ? null : Number(r.active_interval_started_at),
      totalTurnsUsed: Number(r.total_turns_used),
      cancelledByUser: Number(r.cancelled_by_user) === 1,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapTaskRow(r: Record<string, unknown>): StoredTask {
    return {
      ...(this.getSetting<boolean>('readOnly.task:' + r.task_id) ? { readOnly: true } : {}),
      taskId: String(r.task_id),
      waveId: String(r.wave_id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      title: String(r.title),
      required: Number(r.required) === 1,
      assignee: String(r.assignee),
      acceptor: String(r.acceptor),
      acceptanceCriteria: String(r.acceptance_criteria),
      status: String(r.status) as TaskStatus,
      prePauseStatus: r.pre_pause_status === null ? null : (String(r.pre_pause_status) as TaskStatus),
      pausedAt: r.paused_at === null ? null : Number(r.paused_at),
      revision: Number(r.revision),
      targetDir: r.target_dir === null ? null : String(r.target_dir),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapWaitGroupRow(r: Record<string, unknown>): WaitGroup {
    const mode = String(r.quorum_mode) as 'all' | 'any' | 'count';
    const threshold = Number(r.quorum_threshold);
    return {
      waitGroupId: String(r.wait_group_id),
      workspaceId: String(r.workspace_id),
      taskId: String(r.task_id),
      taskRevision: Number(r.task_revision),
      originTurnId: String(r.origin_turn_id),
      originTurnEnded: Number(r.origin_turn_ended) === 1,
      quorum: mode === 'any' ? { mode: 'any', threshold: 1 } : { mode, threshold },
      deadlineAt: r.deadline_at === null ? null : Number(r.deadline_at),
      pausedRemainingMs: r.paused_remaining_ms === null ? null : Number(r.paused_remaining_ms),
      partialPolicy: String(r.partial_policy) as 'fail' | 'use_partial',
      status: String(r.status) as WaitGroupStatus,
      unreachableReason:
        r.unreachable_reason === null ? null : (String(r.unreachable_reason) as WaitGroupUnreachableReason),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapDependencyRow(r: Record<string, unknown>): StoredDependency {
    return {
      requestId: String(r.request_id),
      waitGroupId: String(r.wait_group_id),
      workspaceId: String(r.workspace_id),
      requesterTaskId: String(r.requester_task_id),
      requesterAgentId: String(r.requester_agent_id),
      handlerAgentId: String(r.handler_agent_id),
      targetTaskId: r.target_task_id === null ? null : String(r.target_task_id),
      externalRequestId: r.external_request_id === null ? null : String(r.external_request_id),
      contractId: r.contract_id === null ? null : String(r.contract_id),
      versionConstraint: r.version_constraint === null ? null : String(r.version_constraint),
      offeredRevision: r.offered_revision === null ? null : Number(r.offered_revision),
      adoptedContractRevision: r.adopted_contract_revision === null ? null : Number(r.adopted_contract_revision),
      summary: r.summary === null ? null : String(r.summary),
      stage: String(r.stage) as DependencyStage,
      deadlineAt: r.deadline_at === null ? null : Number(r.deadline_at),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapExternalDependencyRow(r: Record<string, unknown>): ExternalDependencyRecord {
    return {
      externalRequestId: String(r.external_request_id),
      workspaceId: String(r.workspace_id),
      internalRequestId: r.internal_request_id === null ? null : String(r.internal_request_id),
      fromProjectId: String(r.from_project_id),
      toProjectId: String(r.to_project_id),
      fromPmId: String(r.from_pm_id),
      toPmId: String(r.to_pm_id),
      contractId: String(r.contract_id),
      versionConstraint: r.version_constraint === null ? null : String(r.version_constraint),
      summary: String(r.summary),
      offeredRevision: r.offered_revision === null ? null : Number(r.offered_revision),
      offeredPayload: r.offered_payload === null ? null : String(r.offered_payload),
      rejectedRevisions: JSON.parse(String(r.rejected_revisions_json)) as number[],
      stage: String(r.stage) as DependencyStage,
      deadlineAt: r.deadline_at === null ? null : Number(r.deadline_at),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapResumeIntentRow(r: Record<string, unknown>): ResumeIntent {
    return {
      intentId: String(r.intent_id),
      workspaceId: String(r.workspace_id),
      taskId: String(r.task_id),
      waitGroupId: String(r.wait_group_id),
      taskRevision: Number(r.task_revision),
      status: String(r.status) as ResumeIntent['status'],
      createdAt: Number(r.created_at),
    };
  }

  private mapAttemptRow(r: Record<string, unknown>): Attempt {
    return {
      attemptId: String(r.attempt_id),
      workspaceId: String(r.workspace_id),
      taskId: String(r.task_id),
      taskRevision: Number(r.task_revision),
      executorAgentId: String(r.executor_agent_id),
      turnId: String(r.turn_id),
      status: String(r.status) as Attempt['status'],
      retryReason: r.retry_reason === null ? null : String(r.retry_reason),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at === null ? null : Number(r.ended_at),
    };
  }

  private mapArtifactRow(r: Record<string, unknown>): Artifact {
    return {
      artifactId: String(r.artifact_id),
      workspaceId: String(r.workspace_id),
      taskId: String(r.task_id),
      attemptId: String(r.attempt_id),
      kind: String(r.kind) as Artifact['kind'],
      versionRef: String(r.version_ref),
      ...(r.evidence ? { evidence: String(r.evidence) } : {}),
      checksPassed: r.checks_passed === null ? null : Number(r.checks_passed) === 1,
      verdict: String(r.verdict) as Artifact['verdict'],
      verdictBy: r.verdict_by === null ? null : (String(r.verdict_by) as ActorKey),
      verdictNote: r.verdict_note === null ? null : String(r.verdict_note),
      createdAt: Number(r.created_at),
    };
  }

  private mapExecutionIntentRow(r: Record<string, unknown>): ExecutionIntent {
    return {
      intentId: String(r.intent_id),
      workspaceId: String(r.workspace_id),
      taskId: String(r.task_id),
      attemptId: String(r.attempt_id),
      targetDir: r.target_dir === null ? null : String(r.target_dir),
      writeGeneration: Number(r.write_generation),
      pid: r.pid === null ? null : Number(r.pid),
      hostSessionId: r.host_session_id === null ? null : String(r.host_session_id),
      connectionInstanceId: r.connection_instance_id === null ? null : String(r.connection_instance_id),
      connectionGeneration: r.connection_generation === null ? null : Number(r.connection_generation),
      nativeSessionId: r.native_session_id === null ? null : String(r.native_session_id),
      status: String(r.status) as ExecutionIntent['status'],
      stopEvidence: String(r.stop_evidence) as ExecutionStopEvidence,
      workspaceDigestBefore: r.workspace_digest_before === null ? null : String(r.workspace_digest_before),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapDirectoryLockRow(r: Record<string, unknown>): DirectoryLockRecord {
    return {
      workspaceId: String(r.workspace_id),
      targetDir: String(r.target_dir),
      writeGeneration: Number(r.write_generation),
      intentId: String(r.intent_id),
      attemptId: String(r.attempt_id),
      taskId: String(r.task_id),
      holderAgentId: String(r.holder_agent_id),
      status: String(r.status) as DirectoryLockRecord['status'],
      acquiredAt: Number(r.acquired_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapApprovalRow(r: Record<string, unknown>): ApprovalRecord & { hostSessionId: string | null; options: unknown[] } {
    const hasNativeRef = r.connection_instance_id !== null && r.native_request_id_json !== null;
    return {
      approvalId: String(r.approval_id),
      workspaceId: String(r.workspace_id),
      targetKind: String(r.target_kind) as ApprovalRecord['targetKind'],
      attemptId: r.attempt_id === null ? null : String(r.attempt_id),
      hostSessionId: r.host_session_id === null ? null : String(r.host_session_id),
      options: JSON.parse(String(r.options_json)) as unknown[],
      nativeRef: hasNativeRef
        ? {
            connectionInstanceId: String(r.connection_instance_id),
            connectionGeneration: Number(r.connection_generation),
            turnId: String(r.turn_id),
            nativeRequestId: JSON.parse(String(r.native_request_id_json)) as string | number,
          }
        : null,
      assetRef: r.asset_ref_json === null ? null : (JSON.parse(String(r.asset_ref_json)) as ApprovalRecord['assetRef']),
      summary: String(r.summary),
      decisionState: String(r.decision_state) as ApprovalDecisionState,
      decision: r.decision_json === null ? null : (JSON.parse(String(r.decision_json)) as ApprovalDecision),
      decidedBy: r.decided_by === null ? null : (String(r.decided_by) as ActorKey),
      deliveryState: String(r.delivery_state) as ApprovalDeliveryState,
      expiresAt: r.expires_at === null ? null : Number(r.expires_at),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapUserInputRow(r: Record<string, unknown>): UserInputRecord {
    return {
      inputId: String(r.input_id),
      workspaceId: String(r.workspace_id),
      waveId: r.wave_id === null ? null : String(r.wave_id),
      taskId: String(r.task_id),
      attemptId: String(r.attempt_id),
      hostSessionId: String(r.host_session_id),
      nativeRef: {
        connectionInstanceId: String(r.connection_instance_id),
        connectionGeneration: Number(r.connection_generation),
        turnId: String(r.turn_id),
        nativeRequestId: JSON.parse(String(r.native_request_id_json)) as string | number,
      },
      isBlocking: Number(r.is_blocking) === 1,
      questions: JSON.parse(String(r.questions_json)) as unknown[],
      status: String(r.status) as UserInputRecord['status'],
      answers: r.answers_json === null ? null : (JSON.parse(String(r.answers_json)) as Record<string, string[]>),
      answeredBy: r.answered_by === null ? null : (String(r.answered_by) as ActorKey),
      consumed: Number(r.consumed) === 1,
      deliveredAttemptId: r.delivered_attempt_id === null ? null : String(r.delivered_attempt_id),
      expiresAt: r.expires_at === null ? null : Number(r.expires_at),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapContractRow(r: Record<string, unknown>): ContractRecord {
    return {
      contractId: String(r.contract_id),
      workspaceId: String(r.workspace_id),
      revision: Number(r.revision),
      publisherProjectId: String(r.publisher_project_id),
      publishedByAgentId: String(r.published_by_agent_id),
      schemaPayload: String(r.schema_payload),
      changelog: String(r.changelog),
      createdAt: Number(r.created_at),
    };
  }

  private mapL1ToolCandidateRow(r: Record<string, unknown>): StoredL1ToolCandidate {
    return {
      candidateId: String(r.candidate_id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      toolName: String(r.tool_name),
      version: String(r.version),
      snapshotHash: String(r.snapshot_hash),
      snapshotDir: String(r.snapshot_dir),
      manifest: JSON.parse(String(r.manifest_json)) as ToolManifest,
      status: String(r.status) as StoredL1ToolCandidate['status'],
      selfTestReport:
        r.self_test_report_json === null ? null : (JSON.parse(String(r.self_test_report_json)) as ToolSelfTestReport),
      author: String(r.author),
      reviewedBy: r.reviewed_by === null ? null : String(r.reviewed_by),
      reviewNote: r.review_note === null ? null : String(r.review_note),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapToolPromotionRow(r: Record<string, unknown>): StoredToolPromotionProposal {
    return {
      proposalId: String(r.proposal_id),
      workspaceId: String(r.workspace_id),
      assetType: String(r.asset_type) as 'tool' | 'skill',
      assetId: String(r.asset_id),
      toolName: String(r.tool_name),
      version: String(r.version),
      sourceScope: String(r.source_scope),
      targetScope: 'global',
      snapshotHash: String(r.snapshot_hash),
      snapshotDir: String(r.snapshot_dir),
      manifest: r.manifest_json === null ? null : (JSON.parse(String(r.manifest_json)) as ToolManifest),
      selfTestReport:
        r.self_test_report_json === null ? null : (JSON.parse(String(r.self_test_report_json)) as ToolSelfTestReport),
      nominatedBy: String(r.nominated_by),
      status: String(r.status) as PromotionProposal['status'],
      approvalId: r.approval_id === null ? null : String(r.approval_id),
      reviewedBy: r.reviewed_by === null ? null : String(r.reviewed_by),
      reviewNote: r.review_note === null ? null : String(r.review_note),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapWorktreeRow(r: Record<string, unknown>): WorktreeRecord {
    return {
      worktreeId: String(r.worktree_id),
      workspaceId: String(r.workspace_id),
      projectId: String(r.project_id),
      taskId: String(r.task_id),
      agentId: String(r.agent_id),
      repoRoot: String(r.repo_root),
      worktreePath: String(r.worktree_path),
      branchName: String(r.branch_name),
      baseCommitSha: String(r.base_commit_sha),
      headCommitSha: r.head_commit_sha === null ? null : String(r.head_commit_sha),
      mergedIntoCommitSha: r.merged_into_commit_sha === null ? null : String(r.merged_into_commit_sha),
      conflictedFiles: JSON.parse(String(r.conflicted_files_json)) as string[],
      status: String(r.status) as WorktreeStatus,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
