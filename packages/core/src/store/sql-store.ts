import { fields } from '../support.js';
import { visibleReport } from '../report-protocol.js';
import { clippedReply } from './records.js';
import type {
  ActorKey, AgentPrincipal, ApprovalRecord, Artifact, Attempt, ChannelMessage,
  ExecutionIntent, PersistentWorkspaceEvent, ProjectRecord, ResumeIntent,
  TurnRecord, UserInputRecord, WaitGroup, WorktreeRecord,
} from '@agora/protocol';
import { AgoraCoreError, IdempotencyConflictError } from '../errors.js';
import type {
  StoredTask, StoredWave, StoredDependency,
  DirectoryLockRecord, BoardItemRecord, PersistedSessionCheckpoint,
  WorktreeOperationIntentRecord, InboxDeliveryRecord,
} from './records.js';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { type Clock, SystemClock } from '../clock.js';
import { ddl, indexes, schema, type Table } from './schema.js';
import { logFailure } from '@agora/protocol';

const afterCommitFailed = logFailure('store', '提交之后的步骤失败', 'error');
const subscriberFailed = logFailure('store', '事件的接收方处理失败', 'error');

// Domain writes accept only selected public fields. Optional values have SQLite defaults or are nullable.
export type Input<T, RequiredKeys extends keyof T, OptionalKeys extends keyof T = never> =
  Readonly<Pick<T, RequiredKeys> & Partial<Pick<T, OptionalKeys>>>;
export type Patch<T, Keys extends keyof T> = { -readonly [K in Keys]?: T[K] };

interface Rows {
  waves: StoredWave;
  tasks: StoredTask;
  wait_groups: WaitGroup;
  dependencies: StoredDependency;
  resume_intents: ResumeIntent;
  attempts: Attempt;
  turns: TurnRecord & { connectionInstanceId?: string };
  artifacts: Artifact;
  execution_intents: ExecutionIntent;
  directory_locks: DirectoryLockRecord;
  approvals: ApprovalRecord & { hostSessionId: string | null; options: unknown[] };
  user_inputs: UserInputRecord;
  worktrees: WorktreeRecord;
  worktree_operation_intents: WorktreeOperationIntentRecord;
  inbox_deliveries: InboxDeliveryRecord;
  principals: AgentPrincipal & { active: boolean };
  projects: ProjectRecord;
  session_checkpoints: PersistedSessionCheckpoint;
  board_items: BoardItemRecord;
  channel_messages: ChannelMessage;
  events: PersistentWorkspaceEvent;
}

type Filter = Record<string, string | number | null>;
const flags = new Set([
  'required', 'cancelledByUser', 'active', 'originTurnEnded', 'checksPassed', 'isBlocking', 'consumed',
  'postMergeChecksPassed', 'processStopped', 'repoWrite',
]);

export function decode<K extends keyof Rows>(table: K, row: Record<string, unknown>): Rows[K] {
  const fields: Record<string, unknown> = {};
  for (const { name, field, json } of schema[table].columns) {
    const value = row[name];
    fields[field] = value == null ? null : json ? JSON.parse(String(value)) : flags.has(field) ? value === 1 : value;
  }
  if (table === 'approvals' || table === 'user_inputs') {
    const { connectionInstanceId, connectionGeneration, turnId, nativeRequestId, ...rest } = fields;
    const nativeRef = table === 'approvals' && (connectionInstanceId === null || row.native_request_id_json === null)
      ? null : { connectionInstanceId, connectionGeneration, turnId, nativeRequestId };
    return { ...rest, nativeRef } as Rows[K];
  }
  // Agent IDs cannot be empty. The storage column remains NOT NULL.
  if (table === 'projects' && fields.pmAgentId === '') fields.pmAgentId = null;
  if (table === 'wait_groups') {
    const { quorumMode: mode, quorumThreshold, ...rest } = fields;
    return { ...rest, quorum: { mode, threshold: quorumThreshold } } as Rows[K];
  }
  if (table === 'tasks') {
    if (fields.repoWrite !== false) delete fields.repoWrite;
    if (!fields.helper) delete fields.helper;
  }
  if (table === 'events' && (fields.eventType === 'turn.message_final' || fields.eventType === 'turn.terminal')) {
    const payload = fields.payload as Record<string, unknown>;
    const key = fields.eventType === 'turn.message_final' ? 'text' : 'finalText';
    if (typeof payload[key] === 'string') payload[key] = visibleReport(payload[key], payload.taskId);
  }
  if (table === 'artifacts') {
    if (!fields.evidence) delete fields.evidence;
    else if (typeof fields.evidence === 'string' && fields.evidence.includes('[[agora:')) {
      // A legacy reply can end halfway through a lesson. Preserve the clipping
      // sentinel and the separately appended check/checkout notes for expansion.
      const cut = fields.evidence.indexOf(clippedReply);
      const end = cut < 0 ? fields.evidence.length : cut;
      fields.evidence = visibleReport(fields.evidence.slice(0,end), fields.taskId) + fields.evidence.slice(end);
    }
  }
  if (table === 'resume_intents') {
    delete fields.leaseOwner;
    delete fields.updatedAt;
  }
  return fields as Rows[K];
}

function valueOf(value: unknown, json: boolean): SQLInputValue {
  if (value == null) return null;
  if (json) return JSON.stringify(value);
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'number' || typeof value === 'string') return value;
  throw new TypeError('Invalid SQLite value');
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

/** One WAL connection and transaction stack per workspace. Durable epochs and sequence numbers drive snapshot replay. */
export abstract class SqlStore {
  readonly workspaceId: string;
  readonly dbPath: string;
  readonly daemonEpoch: number;
  protected readonly db: DatabaseSync;
  protected readonly clock: Clock;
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
    this.db.exec(ddl);
    // Existing workspaces have a NOT NULL column for a role that never signed off.
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='acceptor'").get())
      this.db.exec('ALTER TABLE tasks DROP COLUMN acceptor');
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='repo_write'").get())
      this.db.exec('ALTER TABLE tasks ADD COLUMN repo_write INTEGER NOT NULL DEFAULT 1');
    // Earlier releases marked tasks as read-only. Reviews and answers are told apart by their assignment, and unfinished
    // work that was not to change the project gets a directory of its own instead.
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='read_only'").get())
      this.db.exec(`BEGIN IMMEDIATE;
        UPDATE tasks SET helper_json=json_set(helper_json,'$.fix',json('true'))
          WHERE read_only=0 AND json_extract(helper_json,'$.action')='review';
        UPDATE tasks SET repo_write=0, target_dir=NULL WHERE read_only=1 AND status NOT IN ('succeeded','failed','cancelled','timed_out')
          AND coalesce(json_extract(helper_json,'$.action'),'') NOT IN ('ask','review')
          AND NOT EXISTS (SELECT 1 FROM workspace_settings s WHERE s.workspace_id=tasks.workspace_id AND s.key='consult:'||task_id);
        DELETE FROM workspace_settings WHERE key GLOB 'readOnly.wave:*';
        ALTER TABLE tasks DROP COLUMN read_only; COMMIT;`);
    // A checkout can have several live writers. Preserve every outstanding
    // lease (including protected ones) when resuming a workspace in place.
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('directory_locks') WHERE name='write_generation' AND pk=0").get()) {
      this.db.exec('BEGIN IMMEDIATE; ALTER TABLE directory_locks RENAME TO prior_locks; ' +
        'CREATE TABLE directory_locks ('+schema.directory_locks.ddl+'); '+
        'INSERT INTO directory_locks SELECT * FROM prior_locks; DROP TABLE prior_locks; COMMIT;');
    }
    this.db.exec(indexes);
    this.daemonEpoch = this.bumpDaemonEpoch();
  }


  protected nextGeneration(table: 'session_generations' | 'directory_write_generations', id: string) {
    const session = table === 'session_generations';
    const key = session ? 'host_session_id' : 'target_dir';
    const column = session ? 'next_generation' : 'last_generation';
    const row = this.db.prepare(`INSERT INTO ${table} (workspace_id, ${key}, ${column}) VALUES (?, ?, ?)
      ON CONFLICT(workspace_id, ${key}) DO UPDATE SET ${column} = ${column} + 1 RETURNING ${column}`)
      .get(this.workspaceId, id, session ? 2 : 1)!;
    return Number(row[column]) - Number(session);
  }

  protected insert(table: Table, data: Record<string, unknown>, update?: string[], scope?: { workspaceId: string }) {
    const workspaceId = scope ? scope.workspaceId : this.workspaceId;
    const columns = schema[table].columns;
    const names = columns.map(c => c.name);
    const values = columns.map(c => c.name === 'workspace_id' ? workspaceId :
      c.json && c.type.includes('NOT NULL') ? JSON.stringify(data[c.field]) : valueOf(data[c.field], c.json));
    const changes = columns.filter(c => update?.includes(c.field)).map(c => `${c.name} = excluded.${c.name}`);
    const conflict = changes.length ? ` ON CONFLICT(workspace_id, ${schema[table].key}) DO UPDATE SET ${changes}` : '';
    this.db.prepare(`INSERT INTO ${table} (${names}) VALUES (${names.map(() => '?')})${conflict}`).run(...values);
  }

  protected select<K extends keyof Rows>(table: K, filters: Filter, order = '', limit?: number): Rows[K][] {
    const args: SQLInputValue[] = [this.workspaceId];
    const clauses = ['workspace_id = ?'];
    for (const [key, value] of Object.entries(filters)) {
      const column = schema[table].columns.find(c => c.field === key);
      if (!column) throw new Error('Unknown filter ' + key);
      clauses.push(column.name + ' IS ?');
      args.push(value);
    }
    let sql = `SELECT * FROM ${table} WHERE ${clauses.join(' AND ')}`;
    if (order) sql += ' ORDER BY ' + order;
    if (limit !== undefined) {
      sql += ' LIMIT ?';
      args.push(limit);
    }
    return this.db.prepare(sql).all(...args).map(row => decode(table, row));
  }

  protected filtered<K extends keyof Rows>(table: K, input: Partial<Filter> | undefined, keys: string[], order = 'created_at, rowid') {
    const where: Filter = {};
    for (const key of keys) {
      const value = input?.[key];
      if (value) where[key] = value;
    }
    return this.select(table, where, order);
  }

  protected one<K extends keyof Rows>(table: K, filters: Record<string, string | number>, order = '') {
    // Equality lookups never match NULL, even when a caller bypasses the TypeScript signature.
    if (Object.values(filters).some(value => value === null)) return null;
    return this.select(table, filters, order, 1)[0] ?? null;
  }

  // Explicit field whitelist keeps extra properties in external objects out of SQL.
  protected patch<K extends keyof Rows>(table: K, key: string, id: string, data: Partial<Rows[K]>,
    allowed: (keyof Rows[K])[], now = this.clock.now()) {
    const fields = schema[table].columns.filter(c => allowed.includes(c.field as keyof Rows[K])
      && data[c.field as keyof Rows[K]] !== undefined);
    const values = fields.map(c => valueOf(data[c.field as keyof Rows[K]], c.json));
    const changes = [...fields.map(c => c.name + ' = ?'), 'updated_at = ?'];
    this.db.prepare(`UPDATE ${table} SET ${changes} WHERE workspace_id = ? AND ${key} = ?`)
      .run(...values, now, this.workspaceId, id);
  }

  close(): void {
    this.db.close();
  }

  /** Runs `cb` immediately if outside a transaction, or strictly AFTER top-level SQLite COMMIT succeeds. */
  onAfterCommit(cb: () => void): void {
    if (this.txDepth > 0) {
      this.pendingPostCommitCallbacks.push(cb);
    } else {
      try {
        cb();
      } catch (error) {
        // Post-commit callback failure must never appear as a store failure.
        afterCommitFailed(error);
      }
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
    return this.withTransaction(fn, 'BEGIN IMMEDIATE');
  }

  /** Pure snapshots share a surrounding transaction without reserving the WAL writer. */
  readSnapshot<T>(fn: () => T): T {
    return this.txDepth ? fn() : this.withTransaction(fn, 'BEGIN DEFERRED');
  }

  private withTransaction<T>(fn: () => T, begin: 'BEGIN IMMEDIATE' | 'BEGIN DEFERRED'): T {
    const depth = this.txDepth;
    const savepoint = 'sp_' + depth;
    const events = this.pendingPostCommitEvents;
    const callbacks = this.pendingPostCommitCallbacks;
    const rollback = this.pendingRollbackCallbacks;
    const offsets = { events: events.length, callbacks: callbacks.length, rollback: rollback.length };
    this.db.exec(depth ? 'SAVEPOINT ' + savepoint : begin);
    this.txDepth++;
    let result!: T;
    let committedEvents: PersistentWorkspaceEvent[] = [];
    let readyCallbacks: Array<() => void> = [];
    try {
      result = fn();
      this.db.exec(depth ? 'RELEASE SAVEPOINT ' + savepoint : 'COMMIT');
      this.txDepth = depth;
      if (!depth) {
        rollback.length = 0;
        // Detach both queues before callbacks can start nested commands.
        committedEvents = events.splice(0);
        readyCallbacks = callbacks.splice(0);
      }
    } catch (error) {
      events.length = offsets.events;
      callbacks.length = offsets.callbacks;
      const undo = rollback.splice(offsets.rollback);
      try {
        this.db.exec(depth ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK');
      } catch {
        // SQLite can roll back automatically. Preserve the original failure.
      }
      this.txDepth = depth;
      for (const cb of undo.reverse()) {
        try { cb(); } catch { /* Continue unwinding the remaining hooks. */ }
      }
      throw error;
    }
    if (!depth) {
      // Strictly AFTER COMMIT: isolate subscriber/callback failures so an already-committed
      // transaction is NEVER reported as failed to the caller.
      for (const ev of committedEvents) {
        try {
          this.onEventCommitted?.(ev);
        } catch (error) {
          // Subscriber failure must never roll back or fail an already-committed transaction.
          subscriberFailed(error);
        }
      }
      for (const cb of readyCallbacks) {
        try {
          cb();
        } catch (error) {
          // Post-commit callback failure must never fail an already-committed transaction.
          afterCommitFailed(error);
        }
      }
    }
    return result;
  }

  /** Checks whether an idempotent command receipt already exists and returns its metadata without parsing/throwing. */
  getIdempotentCommandEntry(
    actorKey: ActorKey,
    commandId: string,
  ): { readonly commandType: string; readonly payloadHash: string; readonly responseJson: string } | null {
    const existing = this.db
      .prepare(
        `SELECT command_type, payload_hash, response_json
         FROM idempotency_keys
         WHERE workspace_id = ? AND actor_key = ? AND command_id = ?`,
      )
      .get(this.workspaceId, actorKey, commandId) as
      | { command_type: string; payload_hash: string; response_json: string }
      | undefined;
    if (!existing) return null;
    return {
      commandType: existing.command_type,
      payloadHash: existing.payload_hash,
      responseJson: existing.response_json,
    };
  }

  /** Checks whether an idempotent command receipt already exists and validates commandType + payloadHash. */
  lookupIdempotentCommand<T>(params: {
    readonly actorKey: ActorKey;
    readonly commandId: string;
    readonly commandType: string;
    readonly payload: unknown;
  }): { readonly found: true; readonly result: T; readonly payloadHash: string } | { readonly found: false; readonly payloadHash: string } {
    const payloadHash = computePayloadHash(params.payload);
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
      return { found: true, result: JSON.parse(existing.response_json) as T, payloadHash };
    }

    // Reserve `(actorKey, commandId)` while a multi-phase worktree operation intent is unsettled so
    // no other command (e.g. `worktree.reconcile` observe) or mismatched replay can hijack the key.
    const reserved = this.db
      .prepare(
        `SELECT intent_id, operation_type, phase, command_type, payload_hash
         FROM worktree_operation_intents
         WHERE workspace_id = ? AND actor_key = ? AND command_id = ?
           AND phase IN ('prepared_intent', 'executing', 'verifying', 'unknown')
         LIMIT 1`,
      )
      .get(this.workspaceId, params.actorKey, params.commandId) as
      | {
          intent_id: string;
          operation_type: string;
          phase: string;
          command_type: string | null;
          payload_hash: string | null;
        }
      | undefined;

    if (reserved) {
      if (reserved.command_type !== params.commandType || reserved.payload_hash !== payloadHash) {
        throw new IdempotencyConflictError(params.actorKey, params.commandId);
      }
      throw new AgoraCoreError(
        'WORKTREE_OPERATION_UNKNOWN',
        409,
        `Command "${params.commandId}" has unsettled worktree ${reserved.operation_type} operation "${reserved.intent_id}" (phase="${reserved.phase}"); inspect and reconcile before replaying`,
      );
    }

    return { found: false, payloadHash };
  }

  /** Persists an idempotent command receipt inside the caller's active transaction. */
  recordIdempotentCommand<T>(params: {
    readonly actorKey: ActorKey;
    readonly commandId: string;
    readonly commandType: string;
    readonly payloadHash: string;
    readonly response: T;
  }): void {
    this.insert('idempotency_keys', {
      ...fields(params, 'actorKey', 'commandId', 'commandType', 'payloadHash', 'response'),
      createdAt: this.clock.now(),
    });
  }

  /** Replay identical actor and command receipts. Reject a changed command type or payload under the same key. */
  executeIdempotentCommand<T>(params: {
    readonly actorKey: ActorKey;
    readonly commandId: string;
    readonly commandType: string;
    readonly payload: unknown;
    readonly handler: () => T;
  }): { readonly replayed: boolean; readonly result: T } {
    return this.transaction(() => {
      const lookup = this.lookupIdempotentCommand<T>(params);
      if (lookup.found) {
        return { replayed: true, result: lookup.result };
      }
      const result = params.handler();
      this.recordIdempotentCommand({
        ...fields(params, 'actorKey', 'commandId', 'commandType'),
        payloadHash: lookup.payloadHash,
        response: result,
      });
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
      try {
        this.onEventCommitted?.(ev);
      } catch (error) {
        // Subscriber failure must never fail an already-appended persistent event.
        subscriberFailed(error);
      }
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
    return this.db.prepare('SELECT * FROM events WHERE workspace_id = ? AND workspace_seq > ? ORDER BY workspace_seq LIMIT ?')
      .all(this.workspaceId, afterSeq, limit).map(row => decode('events', row));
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
    const events = this.db.prepare(`SELECT * FROM events WHERE workspace_id = ?
      AND workspace_seq > ? AND workspace_seq <= ? ORDER BY workspace_seq LIMIT ?`)
      .all(this.workspaceId, afterSeq, upToSeq, pageLimit + 1).map(row => decode('events', row));
    const hasMore = events.length > pageLimit;
    if (hasMore) events.pop();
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


  protected changed(event: string, payload: Record<string, unknown>, changed: boolean) {
    if (changed) this.appendEvent(event, payload);
    return changed;
  }

  protected change(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args).changes === 1;
  }
}
