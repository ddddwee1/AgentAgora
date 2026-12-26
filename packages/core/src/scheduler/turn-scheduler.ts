import { fail } from '../support.js';
import type { AgentRole, ConcurrencyConfig, PoolStatusSnapshot } from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { logFailure } from '@agora/protocol';

type Pool = keyof ConcurrencyConfig;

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

/** Enforce interaction and execution pools, reconciliation slots and both workspace and daemon resident limits. */
export class TurnScheduler {
  readonly workspaceId?: string;
  private limits: ConcurrencyConfig;
  private maxResidentProcesses: number;
  private readonly clock: Clock;
  private readonly activeByPool: Record<Pool, Set<string>> = {
    interaction: new Set(),
    execution: new Set(),
  };
  /** Unknown/running reconciling Worker intents that continue holding Worker capacity until confirmed stopped. */
  private readonly reconcilingSlots = new Set<string>();
  private readonly residentSessions = new Map<string, ResidentSessionEntry>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly pinnedResidentSessions = new Set<string>();
  private readonly pendingResidentReservations = new Map<string, string>(); // hostSessionId -> workspaceId
  private readonly quotaWaiting = new Set<string>();
  private readonly capacityListeners = new Set<() => void>();
  private globalParent: TurnScheduler | null = null;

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

  /** Attaches a Daemon-wide global scheduler so multiple workspaces share unified turn concurrency and resident caps. */
  attachGlobalScheduler(global: TurnScheduler): void {
    if (global === this || this.globalParent === global) return;
    const move = <T>(source: Map<string, T>, target: Map<string, T>) => {
      for (const [id, value] of source) target.set(id, value);
      source.clear();
    };
    move(this.residentSessions, global.residentSessions);
    move(this.closingSessions, global.closingSessions);
    for (const id of this.pinnedResidentSessions) global.pinnedResidentSessions.add(id);
    this.pinnedResidentSessions.clear();
    move(this.pendingResidentReservations, global.pendingResidentReservations);
    for (const id of this.reconcilingSlots) global.reconcilingSlots.add(id);
    for (const cb of this.capacityListeners) global.capacityListeners.add(cb);
    this.globalParent = global;
  }

  getGlobalScheduler(): TurnScheduler | null {
    return this.globalParent;
  }

  getMaxResidentProcesses(): number {
    return this.globalParent ? Math.min(this.maxResidentProcesses, this.globalParent.maxResidentProcesses) : this.maxResidentProcesses;
  }

  /** Returns this scheduler's own configured resident cap, independent of any attached global parent. */
  getLocalMaxResidentProcesses(): number {
    return this.maxResidentProcesses;
  }

  /** Sets turn concurrency caps deterministically (used by Daemon multi-workspace aggregation). */
  setLimits(concurrency: ConcurrencyConfig): void {
    const grew =
      concurrency.interaction > this.limits.interaction || concurrency.execution > this.limits.execution;
    this.limits = { ...concurrency };
    if (grew) this.emitCapacityReleased();
  }

  /** Sets resident process cap deterministically (used by Daemon multi-workspace aggregation). */
  setMaxResidentProcesses(cap: number): void {
    const grew = cap > this.maxResidentProcesses;
    this.maxResidentProcesses = cap;
    if (grew) this.emitCapacityReleased();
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

  emitCapacityReleased(): void {
    const listeners = new Set([...this.capacityListeners, ...this.globalParent?.capacityListeners ?? []]);
    for (const cb of listeners) cb();
  }

  private getUsage(pool: Pool): number {
    return this.activeByPool[pool].size + (pool === 'execution' ? this.reconcilingSlots.size : 0);
  }

  /** True when at least one live turn (NOT merely reconciling reservation) currently holds a slot for `pool`. */
  hasActiveExecution(pool: Pool): boolean {
    if (this.activeByPool[pool].size > 0) return true;
    return Boolean(this.globalParent?.hasActiveExecution(pool));
  }

  /** Reserves Worker capacity for a `needs_reconciliation` intent whose old execution stop state is still unknown/running. */
  acquireReconcilingSlot(intentId: string): void {
    this.reconcilingSlots.add(intentId);
    this.globalParent?.acquireReconcilingSlot(intentId);
  }

  /** Releases Worker reconciling capacity once stop is confirmed or reconciliation finishes. */
  releaseReconcilingSlot(intentId: string): void {
    const had = this.reconcilingSlots.delete(intentId);
    this.globalParent?.releaseReconcilingSlot(intentId);
    if (had) {
      this.emitCapacityReleased();
    }
  }

  getReconcilingSlotCount(): number {
    return this.reconcilingSlots.size;
  }

  canAcquireSlot(pool: Pool): boolean {
    return this.getUsage(pool) < this.limits[pool] && (!this.globalParent || this.globalParent.canAcquireSlot(pool));
  }

  tryAcquireSlot(params: { readonly pool: Pool; readonly leaseId: string }): boolean {
    if (!this.canAcquireSlot(params.pool) || (this.globalParent && !this.globalParent.tryAcquireSlot(params))) return false;
    this.activeByPool[params.pool].add(params.leaseId);
    return true;
  }

  releaseSlot(pool: Pool, leaseId: string): void {
    this.activeByPool[pool].delete(leaseId);
    this.globalParent?.releaseSlot(pool, leaseId);
    this.emitCapacityReleased();
  }

  /** Check both resident caps without evicting a session. */
  canReserveResidentSlot(hostSessionId: string): boolean {
    const host = this.globalParent ?? this;
    if (host.residentSessions.has(hostSessionId) && !host.closingSessions.has(hostSessionId)) return true;
    if (host.pendingResidentReservations.has(hostSessionId)) return false;

    return this.capacities(hostSessionId).every(({ count, cap, workspace }) =>
      count() < cap || !!host.oldestIdle(workspace));
  }

  private capacities(hostSessionId: string) {
    const global = this.globalParent;
    const workspace = inferWorkspaceId(hostSessionId, this.workspaceId);
    const local = {
      workspace, cap: this.maxResidentProcesses,
      count: () => (global ?? this).countResidentsForWorkspace(workspace),
    };
    return global ? [local, {
      workspace: undefined, cap: global.maxResidentProcesses,
      count: () => global.residentSessions.size + global.pendingResidentReservations.size,
    }] : [local];
  }

  private reservation(release: () => void) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      this.emitCapacityReleased();
    };
  }

  /** Reserve before billing a turn. A closing resident still counts until its adapter confirms shutdown. */
  async reserveResidentSlot(hostSessionId: string): Promise<() => void> {
    const host = this.globalParent ?? this;
    const pendingClose = host.closingSessions.get(hostSessionId);
    if (pendingClose) {
      await pendingClose.catch(() => {}); // The closer reports its failure. Here only its end counts.
    }
    if (host.residentSessions.has(hostSessionId) && !host.closingSessions.has(hostSessionId)) {
      host.pinnedResidentSessions.add(hostSessionId);
      return this.reservation(() => host.pinnedResidentSessions.delete(hostSessionId));
    }
    if (host.pendingResidentReservations.has(hostSessionId) || host.closingSessions.has(hostSessionId)) {
      fail('POOL_CAPACITY_EXHAUSTED', 429,
        `Session "${hostSessionId}" is currently closing or already has a pending open reservation`);
    }

    const scopes = this.capacities(hostSessionId);
    for (const { cap, workspace, count } of scopes) {
      while (count() >= cap) {
        const candidate = host.oldestIdle(workspace);
        if (!candidate) break;
        await host.evictSessionStrict(candidate);
      }
      if (count() >= cap) {
        const label = workspace === undefined ? 'Daemon global' : `Workspace "${workspace || 'default'}"`;
        fail('POOL_CAPACITY_EXHAUSTED', 429, `${label} resident process cap (${cap}) reached with no evictable idle sessions`);
      }
    }
    host.pendingResidentReservations.set(hostSessionId, scopes[0]!.workspace!);
    return this.reservation(() => host.pendingResidentReservations.delete(hostSessionId));
  }

  /** Only evict idle sessions when the resident limit is exceeded. */
  async reclaimExcessIdleWorkers(): Promise<string[]> {
    const host = this.globalParent ?? this;
    const evicted: string[] = [];
    const scopes = this.workspaceId ? [this.workspaceId, undefined] : [undefined];
    for (const id of scopes) {
      const overCap = () => id ? host.countResidentsForWorkspace(id) > this.maxResidentProcesses
        : host.residentSessions.size > host.maxResidentProcesses;
      while (overCap()) {
        const candidate = host.oldestIdle(id);
        if (!candidate) break;
        try {
          await host.evictSessionStrict(candidate);
          evicted.push(candidate.hostSessionId);
        } catch {
          break;
        }
      }
    }
    return evicted;
  }

  private idle(entry: ResidentSessionEntry, workspace?: string) {
    const id = entry.hostSessionId;
    return (!workspace || inferWorkspaceId(id, entry.workspaceId) === workspace) &&
      !entry.hasActiveTurn && !entry.hasPendingApproval && !this.closingSessions.has(id) && !this.pinnedResidentSessions.has(id);
  }

  private canHibernate(entry: ResidentSessionEntry) {
    const host = this.globalParent ?? this;
    return entry.role === 'worker' && host.idle(entry, this.workspaceId) && !host.pendingResidentReservations.has(entry.hostSessionId);
  }

  /** Find the next idle worker deadline for the wall-clock timer. */
  getNextIdleHibernateAt(idleThresholdMs: number): number | null {
    if (idleThresholdMs < 0) return null;
    const host = this.globalParent ?? this;
    let earliest: number | null = null;
    for (const entry of host.residentSessions.values()) {
      if (!this.canHibernate(entry)) continue;
      const dueAt = entry.lastUsedAt + idleThresholdMs;
      if (earliest === null || dueAt < earliest) {
        earliest = dueAt;
      }
    }
    return earliest;
  }

  /** Recheck identity, pins, approvals and activity after each asynchronous close. */
  async hibernateIdleWorkers(idleThresholdMs: number, now = this.clock.now()): Promise<string[]> {
    const host = this.globalParent ?? this;
    const isEligible = (entry: ResidentSessionEntry, time: number) =>
      this.canHibernate(entry) && time - entry.lastUsedAt >= idleThresholdMs;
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
      } catch (error) {
        // Keep failed-to-close worker honestly accounted in residentSessions!
        logFailure('session', '休眠成员时没能关闭会话')(error);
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

  /** Transfer capacity to the replacement session without an unreserved gap. */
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
    const residentHost = this.globalParent ?? this;
    return {
      interaction: {active:this.getUsage('interaction'), limit:this.limits.interaction},
      execution: {active:this.getUsage('execution'), limit:this.limits.execution},
      daemon: {
        interaction: {active:residentHost.getUsage('interaction'),limit:residentHost.limits.interaction},
        execution: {active:residentHost.getUsage('execution'),limit:residentHost.limits.execution},
        residents: residentHost.residentSessions.size, limit: residentHost.maxResidentProcesses,
      },
      residentProcesses: residentHost.residentSessions.size,
      maxResidentProcesses: this.getMaxResidentProcesses(),
      waitingDependency: store.listTasks({status:'waiting_dependency'}).length,
      pendingApprovals: store.listApprovals({ decisionState: 'pending' }).length,
      pendingUserInputs: store.listUserInputs({ status: 'pending' }).filter((u) => u.isBlocking).length,
      quotaWaiting: this.quotaWaiting.size,
      needsReconciliation: store.listExecutionIntents({ status: 'needs_reconciliation' }).length,
    };
  }

  private async evictSessionStrict(candidate: ResidentSessionEntry): Promise<void> {
    // Publish the reservation before close starts, including for synchronous failure.
    const id = candidate.hostSessionId;
    const close = Promise.resolve().then(() => candidate.close()).then(() => {
      if (this.residentSessions.get(id) === candidate) this.residentSessions.delete(id);
    });
    this.closingSessions.set(id, close);
    try {
      await close;
    } catch (error) {
      fail('RESIDENT_EVICTION_FAILED', 503,
        'Unconfirmed close while hibernating idle session "' + id + '": ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      if (this.closingSessions.get(id) === close) this.closingSessions.delete(id);
    }
  }

  private countResidentsForWorkspace(workspaceId: string): number {
    if (!workspaceId) return this.residentSessions.size + this.pendingResidentReservations.size;
    const live = Array.from(this.residentSessions.values()).filter(s => inferWorkspaceId(s.hostSessionId, s.workspaceId) === workspaceId);
    return live.length + Array.from(this.pendingResidentReservations.values()).filter(ws => ws === workspaceId).length;
  }

  private oldestIdle(workspace?: string) {
    let oldest: ResidentSessionEntry | null = null;
    for (const entry of this.residentSessions.values()) {
      if (this.idle(entry, workspace) && (!oldest || entry.lastUsedAt < oldest.lastUsedAt)) oldest = entry;
    }
    return oldest;
  }
}
