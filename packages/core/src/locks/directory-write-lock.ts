import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { type Clock, SystemClock } from '../clock.js';
import { DirectoryLockError } from '../errors.js';
import type { DirectoryLockRecord, WorkspaceStateStore } from '../store/state-store.js';

function canonicalizeDir(targetDir: string): string {
  let path = resolve(targetDir);
  const suffix: string[] = [];
  // A not-yet-created child can still be under a symlinked, locked parent.
  for (;;) {
    try { return join(realpathSync(path), ...suffix); }
    catch {
      if (dirname(path) === path) return resolve(targetDir);
      suffix.unshift(basename(path));
      path = dirname(path);
    }
  }
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

/**
 * Daemon-wide physical-directory single-writer coordinator (Rev 2.3 §5.1).
 * Prevents two workspaces registered under the same Daemon from concurrently writing
 * to the same canonical directory, aggregates recovered `reconciliation_protected` locks
 * across all workspaces on boot, and wakes waiting waves across workspaces when released.
 */
export class GlobalDirectoryLockCoordinator {
  private readonly holders = new Map<string, Map<string, DirectoryLockRecord>>();
  private readonly unlockListeners = new Set<(canonicalDir: string) => void>();

  private holderKey(lock: Pick<DirectoryLockRecord, 'workspaceId' | 'intentId' | 'writeGeneration'>): string {
    return `${lock.workspaceId}:${lock.intentId}:${lock.writeGeneration}`;
  }

  inspect(targetDir: string): DirectoryLockRecord | null {
    const dir = canonicalizeDir(targetDir);
    let match: DirectoryLockRecord | null = null;
    for (const [root, bucket] of this.holders) {
      if (!overlaps(dir, root)) continue;
      for (const lock of bucket.values()) {
        if (lock.status === 'reconciliation_protected') return lock;
        match ??= lock;
      }
    }
    return match;
  }

  registerRecoveredLock(lock: DirectoryLockRecord): void {
    const canonical = canonicalizeDir(lock.targetDir);
    let bucket = this.holders.get(canonical);
    if (!bucket) {
      bucket = new Map();
      this.holders.set(canonical, bucket);
    }
    // Deduplicate identical (workspaceId, intentId, writeGeneration) while preserving ALL distinct unresolved holders!
    bucket.set(this.holderKey(lock), lock);
  }

  tryAcquire(lock: DirectoryLockRecord): void {
    const canonical = canonicalizeDir(lock.targetDir);
    const existing = this.inspect(canonical);
    if (existing) {
      if (existing.status === 'reconciliation_protected') {
        throw new DirectoryLockError(
          'RECONCILIATION_PROTECTED',
          canonical,
          `Directory "${canonical}" is protected by unresolved reconciliation intent "${existing.intentId}" in workspace "${existing.workspaceId}" (writeGeneration=${existing.writeGeneration})`,
        );
      }
      throw new DirectoryLockError(
        'LOCK_HELD',
        canonical,
        `Directory "${canonical}" is currently held by task "${existing.taskId}" in workspace "${existing.workspaceId}" (intent=${existing.intentId}, writeGeneration=${existing.writeGeneration})`,
      );
    }
    let bucket = this.holders.get(canonical);
    if (!bucket) {
      bucket = new Map();
      this.holders.set(canonical, bucket);
    }
    bucket.set(this.holderKey(lock), lock);
  }

  updateStatus(
    targetDir: string,
    workspaceId: string,
    writeGeneration: number,
    status: DirectoryLockRecord['status'],
    intentId?: string,
  ): void {
    const canonical = canonicalizeDir(targetDir);
    const bucket = this.holders.get(canonical);
    if (!bucket) return;
    let changed = false;
    for (const [key, entry] of bucket.entries()) {
      if (
        entry.workspaceId === workspaceId &&
        entry.writeGeneration === writeGeneration &&
        (intentId === undefined || entry.intentId === intentId)
      ) {
        bucket.set(key, { ...entry, status });
        changed = true;
      }
    }
    if (changed) {
      for (const cb of [...this.unlockListeners]) {
        cb(canonical);
      }
    }
  }

  release(targetDir: string, workspaceId: string, writeGeneration: number, intentId?: string): boolean {
    const canonical = canonicalizeDir(targetDir);
    const bucket = this.holders.get(canonical);
    if (!bucket) return false;
    let removed = false;
    for (const [key, entry] of [...bucket.entries()]) {
      if (
        entry.workspaceId === workspaceId &&
        entry.writeGeneration === writeGeneration &&
        (intentId === undefined || entry.intentId === intentId)
      ) {
        bucket.delete(key);
        removed = true;
      }
    }
    if (!removed) return false;
    if (bucket.size === 0) {
      this.holders.delete(canonical);
    }
    for (const cb of [...this.unlockListeners]) {
      cb(canonical);
    }
    return true;
  }

  onUnlocked(cb: (canonicalDir: string) => void): () => void {
    this.unlockListeners.add(cb);
    return () => {
      this.unlockListeners.delete(cb);
    };
  }
}

export interface AcquireLockInput {
  readonly targetDir: string;
  readonly intentId: string;
  readonly attemptId: string;
  readonly taskId: string;
  readonly holderAgentId: string;
}

export interface LockWaiter {
  readonly targetDir: string;
  readonly taskId: string;
  readonly holderAgentId: string;
  readonly resolve: () => void;
}

/**
 * Persisted Single-Writer Directory Write Lock Manager (Rev 2.3 §4.3 / §5.1).
 *  - Backed by `state.sqlite` `directory_locks` so Daemon crash-restart rebuilds locks BEFORE scheduling
 *  - Monotonic `writeGeneration` per directory prevents stale-generation reconcile/release from unlocking a newer writer
 *  - Distinguishes normal `held` locks from `reconciliation_protected` locks (which forbid any new writer until reconciled)
 *  - Maintains a conflict waiter queue notifying queued tasks when a directory unlocks
 */
export class DirectoryWriteLockManager {
  private readonly store: WorkspaceStateStore;
  private readonly clock: Clock;
  private readonly waiters = new Map<string, LockWaiter[]>();
  private readonly unlockListeners = new Set<(dir: string) => void>();
  private globalCoordinator: GlobalDirectoryLockCoordinator | null = null;
  private detachGlobalListener: (() => void) | null = null;

  constructor(store: WorkspaceStateStore, clock: Clock = SystemClock) {
    this.store = store;
    this.clock = clock;
  }

  /** Attaches a Daemon-wide coordinator so physical directories are mutually exclusive across all workspaces. */
  attachGlobalCoordinator(coordinator: GlobalDirectoryLockCoordinator): void {
    if (this.globalCoordinator === coordinator) return;
    this.detachGlobalListener?.();
    this.globalCoordinator = coordinator;
    for (const lock of this.store.listDirectoryLocks()) {
      coordinator.registerRecoveredLock(lock);
    }
    this.detachGlobalListener = coordinator.onUnlocked((canonicalDir) => {
      this.notifyUnlockedWaiters(canonicalDir);
      this.emitUnlocked(canonicalDir);
    });
  }

  onUnlocked(cb: (dir: string) => void): () => void {
    this.unlockListeners.add(cb);
    return () => {
      this.unlockListeners.delete(cb);
    };
  }

  private emitUnlocked(dir: string): void {
    for (const cb of [...this.unlockListeners]) {
      cb(dir);
    }
  }

  /**
   * Daemon startup recovery (Rev 2.3 §4.3):
   *  1. Reconciles EVERY persisted row in `directory_locks` against its `execution_intent` by `(intentId, writeGeneration)`:
   *     - If the referenced intent is already terminal (`completed` / `reconciled`) with confirmed stop evidence
   *       (`stopped_complete` / `stopped_clean` / `stopped_partial`), reclaims the post-commit orphan lock by exact generation.
   *     - If the referenced intent is missing or its stop evidence is `running`/`unknown`, preserves it as `reconciliation_protected`.
   *     - NEVER unlocks by timeout!
   *  2. Scans ALL non-terminal `execution_intents` (`pending_dispatch`, `dispatched`, `needs_reconciliation`)
   *     and guarantees every protected targetDir has its persisted write lock intact BEFORE the scheduler accepts new dispatches.
   */
  rebuildLocksFromPendingIntents(): DirectoryLockRecord[] {
    return this.store.transaction(() => {
      const confirmedStopped = new Set(['stopped_complete', 'stopped_clean', 'stopped_partial']);
      // 1. Cross-check all persisted directory_locks against their execution_intents by (intentId, writeGeneration)
      for (const existingLock of this.store.listDirectoryLocks()) {
        const intent = this.store.getExecutionIntent(existingLock.intentId);
        if (
          intent &&
          intent.writeGeneration === existingLock.writeGeneration &&
          (intent.status === 'completed' || intent.status === 'reconciled') &&
          confirmedStopped.has(intent.stopEvidence)
        ) {
          this.store.deleteDirectoryLock(existingLock.targetDir, existingLock.writeGeneration);
          this.store.onAfterCommit(() => {
            this.globalCoordinator?.release(
              existingLock.targetDir,
              this.store.workspaceId,
              existingLock.writeGeneration,
              existingLock.intentId,
            );
          });
          this.store.appendEvent('directory_lock.reclaimed_completed', {
            targetDir: existingLock.targetDir,
            intentId: existingLock.intentId,
            writeGeneration: existingLock.writeGeneration,
          });
          continue;
        }
        // Orphaned lock with missing intent or non-confirmed stop evidence stays reconciliation_protected
        if (!intent || intent.status === 'needs_reconciliation' || !confirmedStopped.has(intent.stopEvidence)) {
          if (existingLock.status !== 'reconciliation_protected') {
            this.store.updateDirectoryLockStatus(
              existingLock.targetDir,
              existingLock.writeGeneration,
              'reconciliation_protected',
            );
          }
        }
      }

      // 2. Ensure every non-terminal execution_intent has its persisted lock intact
      const pendingStatuses = new Set(['pending_dispatch', 'dispatched', 'needs_reconciliation']);
      const intents = this.store.listExecutionIntents().filter((i) => pendingStatuses.has(i.status));
      const rebuilt: DirectoryLockRecord[] = [];

      for (const intent of intents) {
        if (!intent.targetDir) continue;
        const normalized = resolve(intent.targetDir);
        const existing = this.store.getDirectoryLock(normalized);
        const targetStatus: DirectoryLockRecord['status'] =
          intent.status === 'needs_reconciliation' ? 'reconciliation_protected' : 'held';

        if (!existing) {
          const attempt = this.store.getAttempt(intent.attemptId);
          this.store.insertDirectoryLock({
            targetDir: normalized,
            writeGeneration: intent.writeGeneration,
            intentId: intent.intentId,
            attemptId: intent.attemptId,
            taskId: intent.taskId,
            holderAgentId: attempt?.executorAgentId ?? 'unknown',
            status: targetStatus,
            acquiredAt: intent.createdAt,
            updatedAt: this.clock.now(),
          });
          rebuilt.push(this.store.getDirectoryLock(normalized)!);
        } else if (existing.writeGeneration === intent.writeGeneration && existing.status !== targetStatus) {
          this.store.updateDirectoryLockStatus(normalized, existing.writeGeneration, targetStatus);
          rebuilt.push(this.store.getDirectoryLock(normalized)!);
        } else {
          rebuilt.push(existing);
        }
      }
      for (const lock of this.store.listDirectoryLocks()) {
        this.globalCoordinator?.registerRecoveredLock(lock);
      }
      return rebuilt;
    });
  }

  /**
   * Attempts atomic single-writer lock acquisition inside the current or a new transaction.
   * Enforces BOTH local SQLite persistence AND Daemon-wide physical-directory exclusivity across workspaces.
   */
  acquire(input: AcquireLockInput): DirectoryLockRecord {
    const normalized = resolve(input.targetDir);
    return this.store.transaction(() => {
      const existing = this.inspect(normalized);
      if (existing) {
        if (existing.status === 'reconciliation_protected') {
          throw new DirectoryLockError(
            'RECONCILIATION_PROTECTED',
            normalized,
            `Directory "${normalized}" is protected by unresolved reconciliation intent "${existing.intentId}" (writeGeneration=${existing.writeGeneration})`,
          );
        }
        throw new DirectoryLockError(
          'LOCK_HELD',
          normalized,
          `Directory "${normalized}" is currently held by task "${existing.taskId}" (intent=${existing.intentId}, writeGeneration=${existing.writeGeneration})`,
        );
      }

      const writeGeneration = this.store.nextDirectoryWriteGeneration(normalized);
      const now = this.clock.now();
      const record: DirectoryLockRecord = {
        workspaceId: this.store.workspaceId,
        targetDir: normalized,
        writeGeneration,
        intentId: input.intentId,
        attemptId: input.attemptId,
        taskId: input.taskId,
        holderAgentId: input.holderAgentId,
        status: 'held',
        acquiredAt: now,
        updatedAt: now,
      };
      if (this.globalCoordinator) {
        this.globalCoordinator.tryAcquire(record);
        this.store.onRollback(() => {
          this.globalCoordinator?.release(normalized, this.store.workspaceId, writeGeneration, input.intentId);
        });
      }
      this.store.insertDirectoryLock({
        targetDir: normalized,
        writeGeneration,
        intentId: input.intentId,
        attemptId: input.attemptId,
        taskId: input.taskId,
        holderAgentId: input.holderAgentId,
        status: 'held',
        acquiredAt: now,
        updatedAt: now,
      });
      this.store.appendEvent('directory_lock.acquired', {
        targetDir: normalized,
        writeGeneration,
        intentId: input.intentId,
        taskId: input.taskId,
      });
      return this.store.getDirectoryLock(normalized)!;
    });
  }

  /** Non-throwing availability check (local + Daemon-wide physical directory) used by scheduler before acquiring resources. */
  inspect(targetDir: string): DirectoryLockRecord | null {
    if (this.globalCoordinator) return this.globalCoordinator.inspect(targetDir);
    const locks = this.store.listDirectoryLocks();
    if (!locks.length) return null;
    const dir = canonicalizeDir(targetDir);
    const matches = locks.filter(lock => overlaps(dir, canonicalizeDir(lock.targetDir)));
    return matches.find(lock => lock.status === 'reconciliation_protected') ?? matches[0] ?? null;
  }

  /** Upgrades a held lock to `reconciliation_protected` when stop state is unknown or partial writes exist. */
  markReconciliationProtected(targetDir: string, writeGeneration: number): boolean {
    const normalized = resolve(targetDir);
    const updated = this.store.updateDirectoryLockStatus(normalized, writeGeneration, 'reconciliation_protected');
    if (updated) {
      this.store.onAfterCommit(() => {
        this.globalCoordinator?.updateStatus(normalized, this.store.workspaceId, writeGeneration, 'reconciliation_protected');
      });
      this.store.appendEvent('directory_lock.reconciliation_protected', { targetDir: normalized, writeGeneration });
    }
    return updated;
  }

  /**
   * Generation-fenced lock release: ONLY succeeds when `writeGeneration` matches the current holder!
   * In-memory waiters & cross-workspace listeners are notified strictly AFTER SQLite COMMIT succeeds via `store.onAfterCommit`.
   */
  release(targetDir: string, writeGeneration: number): boolean {
    const normalized = resolve(targetDir);
    const existing = this.store.getDirectoryLock(normalized);
    const deleted = this.store.deleteDirectoryLock(normalized, writeGeneration);
    if (deleted) {
      this.store.appendEvent('directory_lock.released', { targetDir: normalized, writeGeneration });
      this.store.onAfterCommit(() => {
        const releasedGlobally = this.globalCoordinator?.release(
          normalized,
          this.store.workspaceId,
          writeGeneration,
          existing?.intentId,
        );
        if (!releasedGlobally) {
          const canonical = canonicalizeDir(normalized);
          this.notifyUnlockedWaiters(canonical);
          this.emitUnlocked(canonical);
        }
      });
    }
    return deleted;
  }

  /** Enqueues a waiter notified when `targetDir` becomes available (local or across Daemon workspaces). */
  waitForUnlock(targetDir: string, taskId: string, holderAgentId: string): Promise<void> {
    const canonical = canonicalizeDir(targetDir);
    if (!this.inspect(canonical)) return Promise.resolve();
    return new Promise<void>((resolveWaiter) => {
      const list = this.waiters.get(canonical) ?? [];
      list.push({ targetDir: canonical, taskId, holderAgentId, resolve: resolveWaiter });
      this.waiters.set(canonical, list);
    });
  }

  getWaiterCount(targetDir?: string): number {
    if (targetDir) {
      return this.waiters.get(canonicalizeDir(targetDir))?.length ?? 0;
    }
    let total = 0;
    for (const list of this.waiters.values()) total += list.length;
    return total;
  }

  private notifyUnlockedWaiters(dir: string): void {
    for (const key of [...this.waiters.keys()]) {
      if (overlaps(dir, key) && !this.inspect(key)) this.notifyNextWaiter(key);
    }
  }

  private notifyNextWaiter(canonicalDir: string): void {
    const list = this.waiters.get(canonicalDir);
    if (!list || list.length === 0) return;
    const next = list.shift();
    if (list.length === 0) this.waiters.delete(canonicalDir);
    next?.resolve();
  }
}
