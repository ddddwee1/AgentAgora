import type { AgentRole, ConcurrencyConfig, PoolStatusSnapshot } from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError } from '../errors.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export interface ResidentSessionEntry {
  readonly hostSessionId: string;
  readonly workspaceId?: string;
  readonly agentId: string;
  readonly role: AgentRole;
  lastUsedAt: number;
  hasActiveTurn: boolean;
  hasPendingApproval: boolean;
  readonly close: () => Promise<void>;
}

function inferWorkspaceId(hostSessionId: string, explicit?: string): string {
  if (explicit) return explicit;
  const idx = hostSessionId.indexOf(':');
  return idx > 0 ? hostSessionId.slice(0, idx) : '';
}

/**
 * ThreePoolScheduler — Implements Rev 2.3 §5.1 independent concurrency pools:
 *  - Chief / PM / Worker pools (default 1 / 2 / 4, configurable to 1 / 1 / 2) with NO cross-pool borrowing
 *  - `maxParallelBranches` counts ONLY active business Worker execution branches (never blocks Chief/PM!)
 *  - Dedicated reconciling Worker capacity reservations (`reconcilingWorkerSlots`) for unknown/running intents
 *  - Enforces BOTH workspace-local AND Daemon-global `concurrency` & `maxResidentProcesses` simultaneously
 *  - Safe close-confirmed resident eviction: closing sessions stay accounted until `close()` resolves cleanly;
 *    failed close retains resident accounting and rejects oversubscription!
 *  - Tiered LRU hibernation: prefers idle Workers first (preserving >=1 warm PM/Chief), and only hibernates an
 *    excess idle PM/Chief when 2+ idle coordinators fill the hard resident cap with 0 idle Workers available.
 */
export class ThreePoolScheduler {
  readonly workspaceId?: string;
  private readonly limits: ConcurrencyConfig;
  private maxResidentProcesses: number;
  private readonly clock: Clock;
  private readonly activeByRole: Record<AgentRole, Set<string>> = {
    chief: new Set(),
    pm: new Set(),
    worker: new Set(),
  };
  /** Unknown/running reconciling Worker intents that continue holding Worker capacity until confirmed stopped. */
  private readonly reconcilingWorkerSlots = new Set<string>();
  private readonly activeBranchesByWave = new Map<string, Set<string>>();
  private readonly residentSessions = new Map<string, ResidentSessionEntry>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly pinnedResidentSessions = new Set<string>();
  private readonly pendingResidentReservations = new Map<string, string>(); // hostSessionId -> workspaceId
  private readonly quotaWaiting = new Set<string>();
  private readonly capacityListeners = new Set<() => void>();
  private globalParent: ThreePoolScheduler | null = null;

  constructor(params: {
    readonly workspaceId?: string;
    readonly concurrency: ConcurrencyConfig;
    readonly maxResidentProcesses: number;
    readonly clock?: Clock;
  }) {
    this.workspaceId = params.workspaceId;
    this.limits = { ...params.concurrency };
    this.maxResidentProcesses = params.maxResidentProcesses;
    this.clock = params.clock ?? SystemClock;
  }

  /** Attaches a Daemon-wide global scheduler so multiple workspaces share unified role concurrency and resident caps. */
  attachGlobalScheduler(global: ThreePoolScheduler): void {
    if (global === this || this.globalParent === global) return;
    for (const entry of this.residentSessions.values()) {
      global.residentSessions.set(entry.hostSessionId, entry);
    }
    this.residentSessions.clear();
    for (const [sid, p] of this.closingSessions.entries()) {
      global.closingSessions.set(sid, p);
    }
    this.closingSessions.clear();
    for (const sid of this.pinnedResidentSessions) {
      global.pinnedResidentSessions.add(sid);
    }
    this.pinnedResidentSessions.clear();
    for (const [sid, ws] of this.pendingResidentReservations.entries()) {
      global.pendingResidentReservations.set(sid, ws);
    }
    this.pendingResidentReservations.clear();
    for (const intentId of this.reconcilingWorkerSlots) {
      global.reconcilingWorkerSlots.add(intentId);
    }
    for (const cb of this.capacityListeners) {
      global.capacityListeners.add(cb);
    }
    this.globalParent = global;
  }

  getGlobalScheduler(): ThreePoolScheduler | null {
    return this.globalParent;
  }

  getMaxResidentProcesses(): number {
    return this.globalParent ? Math.min(this.maxResidentProcesses, this.globalParent.maxResidentProcesses) : this.maxResidentProcesses;
  }

  /** Expands default global resident cap commutatively when workspaces register in any order without an explicit Daemon cap. */
  ensureGlobalResidentCapAtLeast(cap: number): void {
    if (cap > this.maxResidentProcesses) {
      this.maxResidentProcesses = cap;
    }
  }

  getLimits(): ConcurrencyConfig {
    return { ...this.limits };
  }

  onCapacityReleased(cb: () => void): () => void {
    this.capacityListeners.add(cb);
    this.globalParent?.capacityListeners.add(cb);
    return () => {
      this.capacityListeners.delete(cb);
      this.globalParent?.capacityListeners.delete(cb);
    };
  }

  private emitCapacityReleased(): void {
    const listeners = new Set<() => void>(this.capacityListeners);
    if (this.globalParent) {
      for (const cb of this.globalParent.capacityListeners) {
        listeners.add(cb);
      }
    }
    for (const cb of listeners) {
      cb();
    }
  }

  private getRoleUsage(role: AgentRole): number {
    return this.activeByRole[role].size + (role === 'worker' ? this.reconcilingWorkerSlots.size : 0);
  }

  /** True when at least one live turn (NOT merely reconciling reservation) currently holds a slot for `role`. */
  hasActiveRoleExecution(role: AgentRole): boolean {
    if (this.activeByRole[role].size > 0) return true;
    return Boolean(this.globalParent?.hasActiveRoleExecution(role));
  }

  /** Reserves Worker capacity for a `needs_reconciliation` intent whose old execution stop state is still unknown/running. */
  acquireReconcilingSlot(intentId: string): void {
    this.reconcilingWorkerSlots.add(intentId);
    this.globalParent?.acquireReconcilingSlot(intentId);
  }

  /** Releases Worker reconciling capacity once stop is confirmed or reconciliation finishes. */
  releaseReconcilingSlot(intentId: string): void {
    const had = this.reconcilingWorkerSlots.delete(intentId);
    this.globalParent?.releaseReconcilingSlot(intentId);
    if (had) {
      this.emitCapacityReleased();
    }
  }

  getReconcilingSlotCount(): number {
    return this.reconcilingWorkerSlots.size;
  }

  canAcquireSlot(role: AgentRole, waveId?: string, maxParallelBranches?: number): boolean {
    if (this.getRoleUsage(role) >= this.limits[role]) return false;
    if (this.globalParent && !this.globalParent.canAcquireSlot(role)) return false;
    if (role === 'worker' && waveId && maxParallelBranches !== undefined) {
      const waveActive = this.activeBranchesByWave.get(waveId)?.size ?? 0;
      if (waveActive >= maxParallelBranches) return false;
    }
    return true;
  }

  tryAcquireSlot(params: {
    readonly role: AgentRole;
    readonly leaseId: string;
    readonly waveId?: string;
    readonly maxParallelBranches?: number;
  }): boolean {
    if (!this.canAcquireSlot(params.role, params.waveId, params.maxParallelBranches)) {
      return false;
    }
    if (this.globalParent) {
      const globalOk = this.globalParent.tryAcquireSlot({ role: params.role, leaseId: params.leaseId });
      if (!globalOk) return false;
    }
    this.activeByRole[params.role].add(params.leaseId);
    if (params.role === 'worker' && params.waveId) {
      let set = this.activeBranchesByWave.get(params.waveId);
      if (!set) {
        set = new Set();
        this.activeBranchesByWave.set(params.waveId, set);
      }
      set.add(params.leaseId);
    }
    return true;
  }

  releaseSlot(role: AgentRole, leaseId: string, waveId?: string): void {
    this.activeByRole[role].delete(leaseId);
    if (role === 'worker' && waveId) {
      const set = this.activeBranchesByWave.get(waveId);
      if (set) {
        set.delete(leaseId);
        if (set.size === 0) this.activeBranchesByWave.delete(waveId);
      }
    }
    this.globalParent?.releaseSlot(role, leaseId);
    this.emitCapacityReleased();
  }

  /**
   * Non-destructive check indicating whether a resident process slot can currently be acquired
   * under BOTH workspace-local AND Daemon-global `maxResidentProcesses` caps.
   */
  canReserveResidentSlot(hostSessionId: string, incomingRole: AgentRole): boolean {
    const host = this.globalParent ?? this;
    if (host.residentSessions.has(hostSessionId) && !host.closingSessions.has(hostSessionId)) return true;
    if (host.pendingResidentReservations.has(hostSessionId)) return false;

    const targetWs = inferWorkspaceId(hostSessionId, this.workspaceId);
    const localCount = host.countResidentsForWorkspace(targetWs);
    if (localCount >= this.maxResidentProcesses) {
      const hasEvictable =
        Boolean(host.findLruIdleWorker(targetWs)) ||
        Boolean(host.findLruEvictableCoordinator(incomingRole, targetWs));
      if (!hasEvictable) return false;
    }

    if (this.globalParent) {
      const globalCount = host.residentSessions.size + host.pendingResidentReservations.size;
      if (globalCount >= host.maxResidentProcesses) {
        const hasEvictable =
          Boolean(host.findLruIdleWorker()) ||
          Boolean(host.findLruEvictableCoordinator(incomingRole));
        if (!hasEvictable) return false;
      }
    }
    return true;
  }

  /**
   * Atomically reserves a resident process slot BEFORE creating Attempts or opening a session.
   * Enforces BOTH workspace-local `this.maxResidentProcesses` AND Daemon-global `globalParent.maxResidentProcesses`.
   *  - Keeps closing sessions accounted in `residentSessions` until `close()` resolves cleanly!
   *  - If `close()` fails, retains resident accounting and throws `503 RESIDENT_EVICTION_FAILED`!
   */
  async reserveResidentSlot(hostSessionId: string, incomingRole: AgentRole): Promise<() => void> {
    const host = this.globalParent ?? this;
    const pendingClose = host.closingSessions.get(hostSessionId);
    if (pendingClose) {
      await pendingClose.catch(() => {});
    }
    if (host.residentSessions.has(hostSessionId) && !host.closingSessions.has(hostSessionId)) {
      host.pinnedResidentSessions.add(hostSessionId);
      let unpinned = false;
      return () => {
        if (unpinned) return;
        unpinned = true;
        host.pinnedResidentSessions.delete(hostSessionId);
        this.emitCapacityReleased();
      };
    }
    if (host.pendingResidentReservations.has(hostSessionId) || host.closingSessions.has(hostSessionId)) {
      throw new AgoraCoreError(
        'POOL_CAPACITY_EXHAUSTED',
        429,
        `Session "${hostSessionId}" is currently closing or already has a pending open reservation`,
      );
    }

    const targetWs = inferWorkspaceId(hostSessionId, this.workspaceId);

    // 1. Enforce workspace-local resident cap first!
    const localEffectiveLimit =
      incomingRole === 'worker' && this.maxResidentProcesses > 1
        ? Math.max(1, this.maxResidentProcesses - host.countNeededManagementHeadroom(this.limits, targetWs))
        : this.maxResidentProcesses;

    while (host.countResidentsForWorkspace(targetWs) >= localEffectiveLimit) {
      const candidate =
        host.findLruIdleWorker(targetWs) ??
        (host.countResidentsForWorkspace(targetWs) >= this.maxResidentProcesses
          ? host.findLruEvictableCoordinator(incomingRole, targetWs)
          : null);
      if (!candidate) break;
      await host.evictSessionStrict(candidate);
    }

    if (host.countResidentsForWorkspace(targetWs) >= this.maxResidentProcesses) {
      throw new AgoraCoreError(
        'POOL_CAPACITY_EXHAUSTED',
        429,
        `Workspace "${targetWs || 'default'}" resident process cap (${this.maxResidentProcesses}) reached with no evictable idle sessions`,
      );
    }

    // 2. Enforce Daemon-global resident cap when attached!
    if (this.globalParent) {
      const globalEffectiveLimit =
        incomingRole === 'worker' && host.maxResidentProcesses > 1
          ? Math.max(1, host.maxResidentProcesses - host.countNeededManagementHeadroom(host.limits))
          : host.maxResidentProcesses;

      while (host.residentSessions.size + host.pendingResidentReservations.size >= globalEffectiveLimit) {
        const candidate =
          host.findLruIdleWorker() ??
          (host.residentSessions.size + host.pendingResidentReservations.size >= host.maxResidentProcesses
            ? host.findLruEvictableCoordinator(incomingRole)
            : null);
        if (!candidate) break;
        await host.evictSessionStrict(candidate);
      }

      if (host.residentSessions.size + host.pendingResidentReservations.size >= host.maxResidentProcesses) {
        throw new AgoraCoreError(
          'POOL_CAPACITY_EXHAUSTED',
          429,
          `Daemon global resident process cap (${host.maxResidentProcesses}) reached with no evictable idle sessions`,
        );
      }
    }

    host.pendingResidentReservations.set(hostSessionId, targetWs);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      host.pendingResidentReservations.delete(hostSessionId);
      this.emitCapacityReleased();
    };
  }

  /**
   * Reclaims excess LRU idle Workers so resident count stays within both local and global `maxResidentProcesses`
   * while ALWAYS protecting Chief & PM sessions. Failed closes keep resident accounting intact.
   */
  async reclaimExcessIdleWorkers(): Promise<string[]> {
    const host = this.globalParent ?? this;
    const evicted: string[] = [];

    if (this.workspaceId) {
      while (host.countResidentsForWorkspace(this.workspaceId) > this.maxResidentProcesses) {
        const candidate = host.findLruIdleWorker(this.workspaceId);
        if (!candidate) break;
        try {
          await host.evictSessionStrict(candidate);
          evicted.push(candidate.hostSessionId);
        } catch {
          break;
        }
      }
    }

    while (host.residentSessions.size > host.maxResidentProcesses) {
      const candidate = host.findLruIdleWorker();
      if (!candidate) break;
      try {
        await host.evictSessionStrict(candidate);
        evicted.push(candidate.hostSessionId);
      } catch {
        break;
      }
    }
    return evicted;
  }

  /**
   * Returns the earliest timestamp when an idle evictable Worker in this workspace will hit `idleThresholdMs`.
   * Used by Orchestrator's real-clock auto-hibernation timer (R3a).
   */
  getNextIdleHibernateAt(idleThresholdMs: number): number | null {
    if (idleThresholdMs < 0) return null;
    const host = this.globalParent ?? this;
    let earliest: number | null = null;
    for (const entry of host.residentSessions.values()) {
      if (entry.role !== 'worker') continue;
      if (this.workspaceId && inferWorkspaceId(entry.hostSessionId, entry.workspaceId) !== this.workspaceId) {
        continue;
      }
      if (
        entry.hasActiveTurn ||
        entry.hasPendingApproval ||
        host.closingSessions.has(entry.hostSessionId) ||
        host.pinnedResidentSessions.has(entry.hostSessionId) ||
        host.pendingResidentReservations.has(entry.hostSessionId)
      ) {
        continue;
      }
      const dueAt = entry.lastUsedAt + idleThresholdMs;
      if (earliest === null || dueAt < earliest) {
        earliest = dueAt;
      }
    }
    return earliest;
  }

  /**
   * Hibernates idle Worker sessions whose last activity exceeds `idleThresholdMs` (Rev 2.3 §5.1 / §9.1).
   * Always protects Chief & PM sessions, active turns, pending approvals, and pinned/reserved/closing sessions.
   * Re-validates EVERY candidate immediately before closing so a Worker that started a new turn while an earlier
   * candidate was closing is NEVER evicted mid-turn (R3b)!
   */
  async hibernateIdleWorkers(idleThresholdMs: number, now = this.clock.now()): Promise<string[]> {
    const host = this.globalParent ?? this;
    const isEligible = (entry: ResidentSessionEntry, checkNow: number): boolean => {
      if (entry.role !== 'worker') return false;
      if (this.workspaceId && inferWorkspaceId(entry.hostSessionId, entry.workspaceId) !== this.workspaceId) {
        return false;
      }
      if (
        entry.hasActiveTurn ||
        entry.hasPendingApproval ||
        host.closingSessions.has(entry.hostSessionId) ||
        host.pinnedResidentSessions.has(entry.hostSessionId) ||
        host.pendingResidentReservations.has(entry.hostSessionId)
      ) {
        return false;
      }
      return checkNow - entry.lastUsedAt >= idleThresholdMs;
    };

    const candidates = [...host.residentSessions.values()].filter((entry) => isEligible(entry, now));

    const hibernated: string[] = [];
    for (const candidate of candidates) {
      // Live re-check immediately before closing: must still be the exact same resident instance and still idle!
      const live = host.residentSessions.get(candidate.hostSessionId);
      const checkNow = Math.max(now, this.clock.now());
      if (!live || live !== candidate || !isEligible(live, checkNow)) {
        continue;
      }
      try {
        await host.evictSessionStrict(live);
        hibernated.push(live.hostSessionId);
      } catch {
        // Keep failed-to-close worker honestly accounted in residentSessions!
      }
    }
    if (hibernated.length > 0) {
      this.emitCapacityReleased();
    }
    return hibernated;
  }

  registerResidentSession(entry: Omit<ResidentSessionEntry, 'lastUsedAt'>): void {
    const host = this.globalParent ?? this;
    host.pendingResidentReservations.delete(entry.hostSessionId);
    host.residentSessions.set(entry.hostSessionId, {
      ...entry,
      workspaceId: inferWorkspaceId(entry.hostSessionId, entry.workspaceId ?? this.workspaceId),
      lastUsedAt: this.clock.now(),
    });
  }

  touchResidentSession(hostSessionId: string, patch?: { hasActiveTurn?: boolean; hasPendingApproval?: boolean }): void {
    const host = this.globalParent ?? this;
    const entry = host.residentSessions.get(hostSessionId);
    if (!entry) return;
    entry.lastUsedAt = this.clock.now();
    const becameIdle = entry.hasActiveTurn && patch?.hasActiveTurn === false;
    if (patch?.hasActiveTurn !== undefined) entry.hasActiveTurn = patch.hasActiveTurn;
    if (patch?.hasPendingApproval !== undefined) entry.hasPendingApproval = patch.hasPendingApproval;
    if (becameIdle) {
      this.emitCapacityReleased();
    }
  }

  unregisterResidentSession(hostSessionId: string): void {
    const host = this.globalParent ?? this;
    host.pendingResidentReservations.delete(hostSessionId);
    host.pinnedResidentSessions.delete(hostSessionId);
    host.closingSessions.delete(hostSessionId);
    host.residentSessions.delete(hostSessionId);
    this.emitCapacityReleased();
  }

  /**
   * Atomically converts an active resident session into a pending reservation across a `cwd`/Worktree
   * session replacement (W1b) so total occupied resident capacity NEVER dips or leaks to another task.
   */
  transitionResidentToPendingReservation(hostSessionId: string): () => void {
    const host = this.globalParent ?? this;
    const existing = host.residentSessions.get(hostSessionId);
    const targetWs = existing?.workspaceId ?? inferWorkspaceId(hostSessionId, this.workspaceId);
    host.pendingResidentReservations.set(hostSessionId, targetWs);
    host.pinnedResidentSessions.delete(hostSessionId);
    host.closingSessions.delete(hostSessionId);
    host.residentSessions.delete(hostSessionId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (host.pendingResidentReservations.delete(hostSessionId)) {
        this.emitCapacityReleased();
      }
    };
  }

  listResidentSessions(): ResidentSessionEntry[] {
    const host = this.globalParent ?? this;
    return [...host.residentSessions.values()];
  }

  setQuotaWaiting(taskOrAgentId: string, waiting: boolean): void {
    if (waiting) this.quotaWaiting.add(taskOrAgentId);
    else this.quotaWaiting.delete(taskOrAgentId);
  }

  getStatusSnapshot(store: WorkspaceStateStore): PoolStatusSnapshot {
    const tasks = store.listTasks();
    const residentHost = this.globalParent ?? this;
    return {
      chief: { active: this.getRoleUsage('chief'), limit: this.limits.chief },
      pm: { active: this.getRoleUsage('pm'), limit: this.limits.pm },
      worker: { active: this.getRoleUsage('worker'), limit: this.limits.worker },
      residentProcesses: residentHost.residentSessions.size,
      maxResidentProcesses: this.getMaxResidentProcesses(),
      waitingDependency: tasks.filter((t) => t.status === 'waiting_dependency').length,
      pendingApprovals: store.listApprovals({ decisionState: 'pending' }).length,
      pendingUserInputs: store.listUserInputs({ status: 'pending' }).filter((u) => u.isBlocking).length,
      quotaWaiting: this.quotaWaiting.size,
      needsReconciliation: store.listExecutionIntents({ status: 'needs_reconciliation' }).length,
    };
  }

  private async evictSessionStrict(candidate: ResidentSessionEntry): Promise<void> {
    // Mark `closingSessions` synchronously BEFORE invoking `candidate.close()` so concurrent
    // reservations / scans immediately see the session as closing!
    let resolveClose!: () => void;
    let rejectClose!: (err: unknown) => void;
    const closePromise = new Promise<void>((res, rej) => {
      resolveClose = res;
      rejectClose = rej;
    });
    this.closingSessions.set(candidate.hostSessionId, closePromise);

    void (async () => {
      try {
        // Confirm close BEFORE removing from residentSessions!
        await candidate.close();
        if (this.residentSessions.get(candidate.hostSessionId) === candidate) {
          this.residentSessions.delete(candidate.hostSessionId);
        }
        resolveClose();
      } catch (err) {
        rejectClose(err);
      }
    })();

    try {
      await closePromise;
    } catch (error) {
      throw new AgoraCoreError(
        'RESIDENT_EVICTION_FAILED',
        503,
        `Unconfirmed close while hibernating idle session "${candidate.hostSessionId}": ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.closingSessions.get(candidate.hostSessionId) === closePromise) {
        this.closingSessions.delete(candidate.hostSessionId);
      }
    }
  }

  private countResidentsForWorkspace(workspaceId: string): number {
    let count = 0;
    for (const s of this.residentSessions.values()) {
      if (!workspaceId || inferWorkspaceId(s.hostSessionId, s.workspaceId) === workspaceId) {
        count++;
      }
    }
    for (const ws of this.pendingResidentReservations.values()) {
      if (!workspaceId || ws === workspaceId) {
        count++;
      }
    }
    return count;
  }

  private countNeededManagementHeadroom(limits: ConcurrencyConfig, workspaceId?: string): number {
    let mgmtActive = 0;
    for (const s of this.residentSessions.values()) {
      if (workspaceId && inferWorkspaceId(s.hostSessionId, s.workspaceId) !== workspaceId) continue;
      if (s.role === 'chief' || s.role === 'pm') mgmtActive++;
    }
    const desiredMgmt = Math.min(2, limits.chief + limits.pm);
    return Math.max(0, desiredMgmt - mgmtActive);
  }

  private findLruIdleWorker(workspaceId?: string): ResidentSessionEntry | null {
    let oldest: ResidentSessionEntry | null = null;
    for (const entry of this.residentSessions.values()) {
      if (entry.role !== 'worker') continue;
      if (workspaceId && inferWorkspaceId(entry.hostSessionId, entry.workspaceId) !== workspaceId) continue;
      if (
        entry.hasActiveTurn ||
        entry.hasPendingApproval ||
        this.closingSessions.has(entry.hostSessionId) ||
        this.pinnedResidentSessions.has(entry.hostSessionId)
      ) {
        continue;
      }
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
        oldest = entry;
      }
    }
    return oldest;
  }

  /**
   * Priority 2 fallback when hard `maxResidentProcesses` is full and 0 idle Workers exist:
   *  - For an incoming Worker: only evicts an LRU idle PM/Chief when >=2 management sessions occupy resident slots
   *    (preserves >=1 warm management session when Workers run, while preventing multi-PM starvation at cap=2!).
   *  - For an incoming PM/Chief: may evict another LRU idle PM/Chief so coordination can still progress at cap=1.
   */
  private findLruEvictableCoordinator(incomingRole: AgentRole, workspaceId?: string): ResidentSessionEntry | null {
    let mgmtTotal = 0;
    let oldestIdle: ResidentSessionEntry | null = null;
    for (const entry of this.residentSessions.values()) {
      if (entry.role !== 'pm' && entry.role !== 'chief') continue;
      if (workspaceId && inferWorkspaceId(entry.hostSessionId, entry.workspaceId) !== workspaceId) continue;
      mgmtTotal++;
      if (
        entry.hasActiveTurn ||
        entry.hasPendingApproval ||
        this.closingSessions.has(entry.hostSessionId) ||
        this.pinnedResidentSessions.has(entry.hostSessionId)
      ) {
        continue;
      }
      if (!oldestIdle || entry.lastUsedAt < oldestIdle.lastUsedAt) {
        oldestIdle = entry;
      }
    }
    if (!oldestIdle) return null;
    if (incomingRole === 'worker' && mgmtTotal <= 1) {
      return null;
    }
    return oldestIdle;
  }
}
