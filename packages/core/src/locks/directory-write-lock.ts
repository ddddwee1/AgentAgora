import { fields, placeKey } from '../support.js';
import { resolve, sep } from 'node:path';
import { type Clock, SystemClock } from '../clock.js';
import { DirectoryLockError } from '../errors.js';
import type { DirectoryLockRecord, WorkspaceStateStore } from '../store/state-store.js';

// A not-yet-created child can still be under a symlinked, locked parent, and `new` is `NEW` where the disk ignores case.
function canonicalizeDir(targetDir: string): string {
  try { return placeKey(targetDir); }
  catch { return resolve(targetDir); }
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

export function directoriesOverlap(a: string, b: string): boolean {
  return overlaps(canonicalizeDir(a), canonicalizeDir(b));
}

function assertAvailable(dir: string, holder: DirectoryLockRecord | null) {
  if (!holder) return;
  const { workspaceId, intentId, writeGeneration, taskId } = holder;
  const protectedLock = holder.status === 'reconciliation_protected';
  const reason = protectedLock ? 'protected by unresolved reconciliation intent "' + intentId + '"' :
    'currently held by task "' + taskId + '" (intent=' + intentId + ')';
  throw new DirectoryLockError(protectedLock ? 'RECONCILIATION_PROTECTED' : 'LOCK_HELD', dir,
    'Directory "' + dir + '" is ' + reason + ' in workspace "' + workspaceId + '" (writeGeneration=' + writeGeneration + ')');
}

/** Index every recovered holder by physical directory. Protected locks take priority across workspaces. */
export class GlobalDirectoryLockCoordinator {
  private readonly holders = new Map<string, Map<string, DirectoryLockRecord>>();
  private readonly unlockListeners = new Set<(canonicalDir: string) => void>();

  private holderKey(lock: Pick<DirectoryLockRecord, 'workspaceId' | 'intentId' | 'writeGeneration'>): string {
    return `${lock.workspaceId}:${lock.intentId}:${lock.writeGeneration}`;
  }

  inspect(targetDir: string, compatible?: (lock:DirectoryLockRecord)=>boolean): DirectoryLockRecord | null {
    const dir = canonicalizeDir(targetDir);
    let match: DirectoryLockRecord | null = null;
    for (const [root, bucket] of this.holders) {
      if (!overlaps(dir, root)) continue;
      for (const lock of bucket.values()) {
        if (lock.status === 'reconciliation_protected') return lock;
        if (!compatible?.(lock)) match ??= lock;
      }
    }
    return match;
  }

  registerRecoveredLock(lock: DirectoryLockRecord): void {
    const canonical = canonicalizeDir(lock.targetDir);
    this.record(canonical, lock);
  }

  private record(dir: string, lock: DirectoryLockRecord) {
    const bucket = this.holders.get(dir) ?? new Map<string, DirectoryLockRecord>();
    bucket.set(this.holderKey(lock), lock);
    this.holders.set(dir, bucket);
  }

  tryAcquire(lock: DirectoryLockRecord, compatible?: (held:DirectoryLockRecord)=>boolean): void {
    const canonical = canonicalizeDir(lock.targetDir);
    assertAvailable(resolve(lock.targetDir), this.inspect(canonical,compatible));
    this.record(canonical, lock);
  }

  updateStatus(targetDir: string, workspaceId: string, writeGeneration: number,
    status: DirectoryLockRecord['status'], intentId?: string): void {
    this.mutate(targetDir, workspaceId, writeGeneration, intentId, status);
  }

  release(targetDir: string, workspaceId: string, writeGeneration: number, intentId?: string): boolean {
    return this.mutate(targetDir, workspaceId, writeGeneration, intentId);
  }

  private mutate(targetDir: string, workspaceId: string, generation: number, intentId?: string,
    status?: DirectoryLockRecord['status']): boolean {
    const dir = canonicalizeDir(targetDir);
    const bucket = this.holders.get(dir);
    if (!bucket) return false;
    let changed = false;
    for (const [key, entry] of bucket) {
      if (entry.workspaceId !== workspaceId || entry.writeGeneration !== generation) continue;
      if (intentId !== undefined && entry.intentId !== intentId) continue;
      if (status === undefined) bucket.delete(key);
      else bucket.set(key, { ...entry, status });
      changed = true;
    }
    if (!changed) return false;
    if (!bucket.size) this.holders.delete(dir);
    for (const cb of [...this.unlockListeners]) cb(dir);
    return true;
  }

  onUnlocked(cb: (canonicalDir: string) => void): () => void {
    this.unlockListeners.add(cb);
    return () => this.unlockListeners.delete(cb);
  }
}

export interface AcquireLockInput extends Pick<DirectoryLockRecord,
  'targetDir' | 'intentId' | 'attemptId' | 'taskId' | 'holderAgentId'> {}

export interface LockWaiter {
  readonly targetDir: string;
  readonly taskId: string;
  readonly holderAgentId: string;
  readonly resolve: () => void;
}

/** Fence persistent write locks by generation and notify local and global waiters only after commit. */
export class DirectoryWriteLockManager {
  private readonly waiters = new Map<string, LockWaiter[]>();
  private readonly unlockListeners = new Set<(dir: string) => void>();
  private globalCoordinator: GlobalDirectoryLockCoordinator | null = null;
  private detachGlobalListener: (() => void) | null = null;

  constructor(private readonly store: WorkspaceStateStore, private readonly clock: Clock = SystemClock) {}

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
    return () => this.unlockListeners.delete(cb);
  }

  private emitUnlocked(dir: string): void {
    for (const cb of [...this.unlockListeners]) cb(dir);
  }

  /** Reclaim confirmed stops and rebuild missing locks. Orphans and uncertain outcomes remain protected. */
  rebuildLocksFromPendingIntents(): DirectoryLockRecord[] {
    return this.store.transaction(() => {
      const confirmedStopped = new Set(['stopped_complete', 'stopped_clean', 'stopped_partial']);
      // 1. Cross-check all persisted directory_locks against their execution_intents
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
          this.store.appendEvent('directory_lock.reclaimed_completed', fields(existingLock, 'targetDir', 'intentId', 'writeGeneration'));
          continue;
        }
        // Orphaned lock with missing intent or unsettled execution stays reconciliation_protected
        if (
          !intent ||
          intent.status === 'needs_reconciliation' ||
          !confirmedStopped.has(intent.stopEvidence)
        ) {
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
        const existing = this.store.getDirectoryLock(normalized,intent.writeGeneration);
        const targetStatus: DirectoryLockRecord['status'] =
          intent.status === 'needs_reconciliation' ? 'reconciliation_protected' : 'held';

        if (!existing) {
          const attempt = this.store.getAttempt(intent.attemptId);
          this.store.insertDirectoryLock({
            targetDir: normalized,
            ...fields(intent, 'writeGeneration', 'intentId', 'attemptId', 'taskId'),
            holderAgentId: attempt?.executorAgentId ?? 'unknown',
            status: targetStatus,
            acquiredAt: intent.createdAt,
            updatedAt: this.clock.now(),
          });
          rebuilt.push(this.store.getDirectoryLock(normalized,intent.writeGeneration)!);
        } else if (existing.writeGeneration === intent.writeGeneration && existing.status !== targetStatus) {
          this.store.updateDirectoryLockStatus(normalized, existing.writeGeneration, targetStatus);
          rebuilt.push(this.store.getDirectoryLock(normalized,intent.writeGeneration)!);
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

  pendingDirectory(dir:string) {
    for(const peer of this.store.resourcePeers?.()??[this.store])
      if(peer.pendingResources().some(r=>r.directory && overlaps(canonicalizeDir(dir),canonicalizeDir(r.directory))))return true;
    return false;
  }

  /** Acquire local and daemon-wide ownership atomically. */
  acquire(input: AcquireLockInput, shared = false): DirectoryLockRecord {
    const normalized = resolve(input.targetDir);
    return this.store.transaction(() => {
      if(this.pendingDirectory(normalized))throw new DirectoryLockError('RECONCILIATION_PROTECTED',normalized,'归档前有未确认停止的写入');
      const requester=shared ? input.taskId : undefined;
      if (!this.globalCoordinator) assertAvailable(normalized, this.inspect(normalized,requester));
      const writeGeneration = this.store.nextDirectoryWriteGeneration(normalized);
      const now = this.clock.now();
      const record: DirectoryLockRecord = {
        workspaceId: this.store.workspaceId,
        targetDir: normalized,
        writeGeneration,
        ...fields(input, 'intentId', 'attemptId', 'taskId', 'holderAgentId'),
        status: 'held',
        acquiredAt: now,
        updatedAt: now,
      };
      if (this.globalCoordinator) {
        this.globalCoordinator.tryAcquire(record,this.compatible(normalized,requester));
        this.store.onRollback(() => {
          this.globalCoordinator?.release(normalized, this.store.workspaceId, writeGeneration, input.intentId);
        });
      }
      this.store.insertDirectoryLock(record);
      this.store.appendEvent('directory_lock.acquired', fields(record, 'targetDir', 'writeGeneration', 'intentId', 'taskId'));
      return record;
    });
  }

  // scopeDir limits where a member may write. Ordinary attempts in the same
  // goal share the exact physical directory; the goal's Chief task never blocks
  // or waits behind its own goal's active writers so orchestration and resumes
  // stay responsive while workers hold subdirectory locks.
  private compatible(dir:string, requester?:string) {
    if (!requester || !this.store.getSetting('root')) return;
    const task=this.store.getTask(requester);
    if (!task) return;
    const root=canonicalizeDir(dir);
    const isChief=(t:{readonly taskId:string;readonly assignee:string})=>
      this.store.getSetting('chiefTask:'+t.taskId)===true ||
      this.store.getPrincipal(t.assignee)?.role==='chief';
    const requesterIsChief=isChief(task);
    return (lock:DirectoryLockRecord)=>{
      if (lock.status!=='held' || lock.workspaceId!==this.store.workspaceId || lock.taskId===requester) return false;
      if(this.store.getSetting('jobWait:'+lock.attemptId))return false;
      const holder=this.store.getTask(lock.taskId);
      if (!holder || holder.waveId!==task.waveId || this.store.getAttempt(lock.attemptId)?.status!=='running') return false;
      return canonicalizeDir(lock.targetDir)===root || requesterIsChief || isChief(holder);
    };
  }

  inspect(targetDir: string, requester?:string): DirectoryLockRecord | null {
    const compatible=this.compatible(targetDir,requester);
    if (this.globalCoordinator) return this.globalCoordinator.inspect(targetDir,compatible);
    const locks = this.store.listDirectoryLocks();
    if (!locks.length) return null;
    const dir = canonicalizeDir(targetDir);
    const matches = locks.filter(lock => overlaps(dir, canonicalizeDir(lock.targetDir)) && !compatible?.(lock));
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

  /** A stale generation or wrong owner cannot release a newer writer. Notify waiters only after SQLite commit. */
  release(
    targetDir: string,
    writeGeneration: number,
    owner?: { readonly intentId?: string; readonly holderAgentId?: string },
  ): boolean {
    const normalized = resolve(targetDir);
    const existing = this.store.getDirectoryLock(normalized,writeGeneration);
    if (
      owner &&
      existing &&
      ((owner.intentId !== undefined && existing.intentId !== owner.intentId) ||
        (owner.holderAgentId !== undefined && existing.holderAgentId !== owner.holderAgentId))
    ) {
      return false;
    }
    const deleted = this.store.deleteDirectoryLock(normalized, writeGeneration, owner);
    if (deleted) {
      this.store.appendEvent('directory_lock.released', { targetDir: normalized, writeGeneration });
      this.store.onAfterCommit(() => {
        const releasedGlobally = this.globalCoordinator?.release(
          normalized,
          this.store.workspaceId,
          writeGeneration,
          owner?.intentId ?? existing?.intentId,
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
    if (targetDir) return this.waiters.get(canonicalizeDir(targetDir))?.length ?? 0;
    return Array.from(this.waiters.values()).reduce((total, queue) => total + queue.length, 0);
  }

  private notifyUnlockedWaiters(dir: string): void {
    for (const [key, queue] of this.waiters) {
      if (!overlaps(dir, key) || this.inspect(key)) continue;
      queue.shift()?.resolve();
      if (!queue.length) this.waiters.delete(key);
    }
  }
}
