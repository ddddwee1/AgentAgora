import { preferenceOwner } from './knowledge/preferences.js';
import { verifyRegistration, type Verification } from './knowledge/verification.js';
import { command } from './store/command.js';
import { controlGoal, describeGoal, goalStatus } from './runtime/goal-control.js';
import { required, invalid, conflict, deny, fields } from './support.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentSessionProvider, SteerTurnResult } from '@agora/adapters';
import type {
  ActorKey, AgentPrincipal, AgoraEvent, Artifact, ChannelMessage, EngineKind, InboxReconcileAction,
  McpServerSpec, PersistentWorkspaceEvent, ResolvedAgoraConfig, WaveRunSummary, WorkspaceSnapshot,
} from '@agora/protocol';
import { ConcurrencyConfigSchema, EnginesSchema, formatAgentActorKey, formatUserActorKey, nativeAllowOptions, parseAgoraConfig } from '@agora/protocol';
import { ApprovalHub, type UserInputPolicy } from './approvals/approval-hub.js';
import { type Clock, SystemClock } from './clock.js';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError, StaleGenerationError } from './errors.js';
import { DirectoryWriteLockManager } from './locks/directory-write-lock.js';
import { cleanScratch } from './runtime/scratch.js';
import { canWriteTask, writeRoot } from './runtime/write-scope.js';
import { canCheckCopy, runCheck, taskChecks } from './runtime/checks.js';
import { requireModel } from './org/staffing.js';
import { queueChiefFollowUp } from './runtime/collaborate.js';
import { OrgEvolutionService } from './org/evolution.js';
import { readConfig, fingerprint } from './org/config-file.js';
import { TeamConfiguration } from './org/team.js';
import { MemberModels, resolveModel, type ModelInput } from './org/models.js';
import { TopologyManager } from './org/topology-manager.js';
import { PolicyGate } from './policy/policy-gate.js';
import { ReconciliationManager, RECONCILIATION_COMPLETED_EVENT } from './reconcile/reconciliation-manager.js';
import { TurnScheduler } from './scheduler/turn-scheduler.js';
import { WaveTracker } from './scheduler/wave-tracker.js';
import { type InboxDeliveryRecord, type InboxDeliveryStatus, type StoredTask, WorkspaceStateStore } from './store/state-store.js';
import { interruptedOwner, WaitGroupEngine } from './waitgroup/waitgroup-engine.js';
import { ParallelWorktrees } from './worktree/parallel-worktrees.js';
import {
  assertIntegrationVersion,
} from './worktree/reacceptance.js';
import { WorktreeManager } from './worktree/worktree-manager.js';
import type { AgentRuntimeBinding } from './org/runtime.js';
import { SessionRegistry, type ActiveTaskExecution } from './runtime/sessions.js';
import type { OrchestratorSubscriber } from './runtime/turn-stream.js';
import { WaveDriver } from './runtime/waves.js';
import { TurnDispatcher } from './runtime/dispatch.js';
import type { RunWaveOptions } from './runtime/contracts.js';
import { describeError, log, logFailure } from '@agora/protocol';

/** How long the step records of a task outlive it. */
export const STEP_RECORDS_KEPT_MS = 14 * 86_400_000;

/** A member that was retired still had its session. A busy one keeps it until its turn ends, and the idle sweep closes it. */
export function closeFailed(error: unknown): void {
  const busy = error instanceof Error && error.message.startsWith('成员仍在执行');
  log(busy ? 'info' : 'warn', 'session', '没能关闭已停用成员的会话 · ' + describeError(error), '没能关闭已停用成员的会话');
}

export type { AgentRuntimeBinding, OrchestratorSubscriber, RunWaveOptions };
export { SimulatedCrashError, type SimulatedCrashPoint, type DispatchPromptContext } from './runtime/contracts.js';

export interface AgoraOrchestratorOptions {
  readonly workspaceId: string;
  readonly dbPath: string;
  readonly config?: ResolvedAgoraConfig;
  readonly providers: Partial<Record<EngineKind, AgentSessionProvider>>;
  readonly clock?: Clock;
  readonly userInputPolicy?: UserInputPolicy;
  /** Explicit native tool approval timeout in ms (defaults to 300_000 ms per Rev 2.3 §7.2; pass `null` to disable). */
  readonly approvalTimeoutMs?: number | null;
  /** How long an engine may take to honour a cancellation before its process is closed. */
  readonly cancelGraceMs?: number;
  /** Base directory for private worktrees (defaults to `dirname(dbPath)` or ephemeral dir for `:memory:`). */
  readonly worktreeBaseDir?: string;
  /** Optional factory providing default role-scoped MCP servers whenever a session opens without explicit `binding.mcpServers`. */
  readonly defaultMcpServersFactory?: (principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[];
}

const DEFAULT_NATIVE_APPROVAL_TIMEOUT_MS = 300_000;

export class AgoraOrchestrator {
  readonly workspaceId: string;
  private effectiveConfig: ResolvedAgoraConfig;
  get config() { return this.effectiveConfig; }
  readonly evolution = new OrgEvolutionService(this);
  readonly team = new TeamConfiguration(this);
  readonly clock: Clock;
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly lockManager: DirectoryWriteLockManager;
  readonly waitGroupEngine: WaitGroupEngine;
  readonly approvalHub: ApprovalHub;
  readonly reconciliationManager: ReconciliationManager;
  readonly waveTracker: WaveTracker;
  readonly scheduler: TurnScheduler;
  readonly topologyManager: TopologyManager;
  readonly worktreeManager: WorktreeManager;
  readonly parallel: ParallelWorktrees;

  private readonly providers = new Map<EngineKind, AgentSessionProvider>();
  private readonly agentBindings = new Map<string, AgentRuntimeBinding>();
  readonly models = new MemberModels(this, this.agentBindings);
  private conversation?: { owner:string; agentId: string; waveId: string; goal: string; readOnly: boolean };
  private readonly dispatch: TurnDispatcher;
  private readonly sessions = new SessionRegistry(this, () => this.notifyWaveWakeups());
  private draining?: Set<string>;
  private libraryReads = new AbortController();
  // Raw output belongs only to the running task. Keep a bounded tail in RAM
  // across model turns, never in the event stream or workspace snapshots.
  private readonly checkLogs = new Map<string,{waveId:string; revision:number; name:string; output:string; truncated:boolean}>();
  private readonly activeWaveRuns = new Map<string, { promise: Promise<WaveRunSummary>; controller: AbortController }>();
  private readonly waveWakeupResolvers = new Set<() => void>();
  private readonly cancellingWaves = new Set<string>();
  private readonly cancellingTasks = new Set<string>();
  private readonly subscribers = new Set<OrchestratorSubscriber>();
  private readonly userInputPolicy: UserInputPolicy;
  private readonly approvalTimeoutMs: number | null;
  private readonly ephemeralWorktreeDir: string | null;
  private readonly timers = new Map<'hibernate' | 'deadline' | 'prune', { timer: NodeJS.Timeout; due: number }>();
  private shuttingDown = false;
  /** How long a stop waits for a turn whose engine has not let go. Tests shorten it. */
  turnWaitOnStop = 30_000;
  private booted = false;

  constructor(options: AgoraOrchestratorOptions) {
    this.workspaceId = options.workspaceId;
    this.clock = options.clock ?? SystemClock;
    this.userInputPolicy = options.userInputPolicy ?? 'suspend_for_new_attempt';
    this.approvalTimeoutMs =
      options.approvalTimeoutMs !== undefined ? options.approvalTimeoutMs : DEFAULT_NATIVE_APPROVAL_TIMEOUT_MS;

    this.store = new WorkspaceStateStore({
      workspaceId: options.workspaceId,
      dbPath: options.dbPath,
      clock: this.clock,
      onEventCommitted: (ev) => {
        for (const sub of this.subscribers) {
          try {
            sub.onPersistentEvent?.(ev);
          } catch (error) {
            // Isolate individual subscriber exceptions so committed events still reach all listeners & hooks.
            logFailure('events', '事件的订阅方处理失败', 'error')(error);
          }
        }
        // A project added or moved, by setup too: its repository is known before any Git command runs there.
        if ((ev.eventType === 'org.project_created' || ev.eventType === 'org.project_updated' ||
          ev.eventType === 'org.reorg_committed') && this.booted)
          this.worktreeManager.trustRepositories();
        if (
          ['worktree.removed', 'worktree.abandoned', 'worktree.merged', 'worktree.operation_reconciled'].includes(ev.eventType) ||
          ev.eventType === RECONCILIATION_COMPLETED_EVENT
        ) {
          queueMicrotask(() => { if (!this.shuttingDown) this.retireTemporary(); });
        }
        if (ev.eventType === 'task.updated' && ['failed','timed_out','cancelled'].includes(String(ev.payload.status))) {
          const targetTaskId = String(ev.payload.taskId);
          if (this.store.getTask(targetTaskId)?.helper || this.store.getSetting('consult:' + targetTaskId)) {
            for (const d of this.store.listDependencies({targetTaskId}))
              if (d.stage === 'requested') this.waitGroupEngine.evaluateWaitGroup(d.waitGroupId);
          }
        }
        if (ev.eventType === 'worktree.operation_reconciled') {
          const taskId = typeof ev.payload.taskId === 'string' ? ev.payload.taskId : null;
          if (taskId) {
            queueMicrotask(() => {
              if (!this.shuttingDown) {
                try {
                  this.waitGroupEngine.onHumanBlockResolved(taskId);
                } catch (error) {
                  // The next change of the group evaluates it again.
                  logFailure('wait', '核对之后没能重新评估等待组')(error);
                }
                this.notifyWaveWakeups();
              }
            });
          } else {
            this.notifyWaveWakeups();
          }
        }
        if (
          ev.eventType === 'approval.requested' ||
          ev.eventType === 'approval.decided' ||
          ev.eventType === 'user_input.requested' ||
          ev.eventType === 'user_input.answered' ||
          ev.eventType === 'wave.status_changed' ||
          ev.eventType === 'wait_group.created' ||
          ev.eventType === 'wait_group.updated' ||
          ev.eventType === 'task.updated' ||
          ev.eventType === 'channel.message'
        ) {
          this.scheduleNextTimeoutSweep();
          this.notifyWaveWakeups();
        }
      },
    });
    // A configuration saved by an earlier release lacks the engines added since: they take their defaults.
    const saved = this.store.getSetting<ResolvedAgoraConfig>('config');
    const engines = saved && EnginesSchema.safeParse(saved.engines ?? {});
    const config = options.config ?? (saved ? { ...saved, ...(engines?.success ? { engines: engines.data } : {}) } : parseAgoraConfig({}));
    this.effectiveConfig = {...config, runtime: {...config.runtime, concurrency:ConcurrencyConfigSchema.parse(config.runtime.concurrency)}};
    this.policyGate = new PolicyGate(this.store);
    this.lockManager = new DirectoryWriteLockManager(this.store, this.clock);
    this.lockManager.onUnlocked(() => this.notifyWaveWakeups());
    this.waitGroupEngine = new WaitGroupEngine(this.store,this.clock);
    this.approvalHub = new ApprovalHub(this.store, this.clock);
    this.reconciliationManager = new ReconciliationManager(this.store, this.lockManager, {
      probeExecutionStopEvidence: (intent) => this.sessions.probeIntentStopEvidence(intent),
      requestExecutionStopAsync: (intent) => this.sessions.requestIntentStopAsync(intent),
      onStopUncertain: intent=>this.scheduler.acquireReconcilingSlot(intent.intentId),
      onStopConfirmed: (intent) => {
        this.scheduler.releaseReconcilingSlot(intent.intentId);
        this.notifyWaveWakeups();
      },
      onReconciled: (intent) => {
        this.scheduler.releaseReconcilingSlot(intent.intentId);
        // Rule A1 trigger ④: re-evaluate task WaitGroups when reconciliation resolves (cancels superseded-revision groups online!)
        this.waitGroupEngine.onHumanBlockResolved(intent.taskId);
        this.notifyWaveWakeups();
      },
    });
    this.waveTracker = new WaveTracker(this.store, this.clock, {
      hasLiveWaveExecution: (waveId) => this.hasLiveExecutionsForWave(waveId),
      isWorktreeOperationActive: (intentId) => this.worktreeManager?.isOperationActive(intentId) ?? false,
    });
    this.scheduler = new TurnScheduler({
      workspaceId: options.workspaceId,
      concurrency: this.config.runtime.concurrency,
      maxResidentProcesses: this.config.runtime.maxResidentProcesses,
      clock: this.clock,
    });
    this.scheduler.onCapacityReleased(() => {
      this.notifyWaveWakeups();
      this.scheduleNextHibernateSweep();
    });

    this.sessions.defaultMcpServersFactory = options.defaultMcpServersFactory ?? null;
    if (options.cancelGraceMs !== undefined) this.sessions.cancelGraceMs = options.cancelGraceMs;
    this.ephemeralWorktreeDir = !options.worktreeBaseDir && options.dbPath === ':memory:'
      ? mkdtempSync(join(tmpdir(), 'agora-trees-')) : null;
    const worktreeRoot = options.worktreeBaseDir || this.ephemeralWorktreeDir || dirname(options.dbPath);

    this.topologyManager = new TopologyManager(this.store, this.policyGate, {
      resolveModel: (principal, input) => this.resolveMemberModel(principal, input),
      registerAgentRuntime: (principal, binding) => this.registerAgent(principal, binding),
      closeAgentSession: async (hostSessionId) => {
        const bound = this.sessions.boundSessions.get(hostSessionId);
        if (!bound) return;
        await bound.provider.closeSession(hostSessionId);
        if (this.sessions.boundSessions.get(hostSessionId) === bound) {
          this.sessions.boundSessions.delete(hostSessionId);
          this.scheduler.unregisterResidentSession(hostSessionId);
        }
      },
      projectChanged: (id, options) => { if (this.booted) this.team.projectChanged(id, options); },
      onProjectStatusChanged: () => {
        this.notifyWaveWakeups();
      },
    });

    this.worktreeManager = new WorktreeManager({
      store: this.store,
      policyGate: this.policyGate,
      lockManager: this.lockManager,
      worktreeBaseDir: worktreeRoot,
      clock: this.clock,
    });

    this.parallel = new ParallelWorktrees(this);
    this.dispatch = new TurnDispatcher(this, {
      sessions: this.sessions, cancellingWaves: this.cancellingWaves, cancellingTasks: this.cancellingTasks,
      agentBindings: this.agentBindings, subscribers: this.subscribers, userInputPolicy: this.userInputPolicy,
      ensureReady: () => {
        if (!this.booted) this.boot();
        if (this.draining) conflict('UPGRADING', '升级期间暂停新轮次');
        if (this.shuttingDown) conflict('SHUTTING_DOWN', 'Daemon 正在停止，不再开始新轮次');
      },
      isProjectPausedOrArchived: id => this.isProjectPausedOrArchived(id),
      resolveEffectiveTargetDir: (task, member) => this.resolveEffectiveTargetDir(task, member),
      leasePendingInstructions: (params) => this.leasePendingInstructions(params),
      handleToolApproval: (...args) => this.handleToolApproval(...args),
    });

    for (const [kind, provider] of Object.entries(options.providers)) {
      if (provider) this.providers.set(kind as EngineKind, provider);
    }
  }

  setDefaultMcpServersFactory(
    factory: ((principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[]) | null,
  ): void {
    this.sessions.defaultMcpServersFactory = factory;
  }

  taskPhase(task:StoredTask) {
    if (task.status==='running') return {phase:this.store.activity.has(task.taskId)?'running':'starting'};
    if (task.status!=='ready') return {};
    const tree=this.parallel.state(task.taskId);
    return {phase:tree && (!tree.prepared || tree.verify && tree.verify!==tree.prepared)?'preparing':'queued',
      queueReason:this.waveDriver().queueReason(task)};
  }

  buildWorkspaceSnapshot(view?: 'tui' | 'refresh'): WorkspaceSnapshot {
    const residentAgentIds = this.scheduler
      .listResidentSessions()
      .filter((s) => !s.workspaceId || s.workspaceId === this.workspaceId)
      .map((s) => s.agentId);
    const scheduler = this.scheduler.getStatusSnapshot(this.store);
    const driver = this.waveDriver();
    return { generationId:this.store.getSetting<string>('reset.generation')??'initial',
      ...this.store.buildSnapshot(scheduler, residentAgentIds, view, task=>driver.queueReason(task),
      task=>interruptedOwner(this.store,task.waveId)?.owner.taskId===task.taskId,
      id=>this.worktreeManager.isOperationActive(id),waveId=>goalStatus(this,waveId)[0]!), activeReorg: this.evolution.summary(), models: this.models.list(), profiles: this.models.profiles() };
  }

  /** Hibernates idle Worker sessions past `idleHibernateSec` (or custom threshold); woken transparently on next turn/resume. */
  async hibernateIdleWorkers(now = this.clock.now(), idleThresholdMs = this.config.runtime.idleHibernateSec * 1000): Promise<string[]> {
    const hibernated = await this.scheduler.hibernateIdleWorkers(idleThresholdMs, now);
    for (const hostSessionId of hibernated) {
      this.store.appendEvent('session.hibernated', {
        hostSessionId,
        scheduler: this.scheduler.getStatusSnapshot(this.store),
      });
    }
    this.scheduleNextHibernateSweep();
    return hibernated;
  }

  /** Restore locks, reconcile live executions and replay durable work before enabling dispatch and wall-clock timers. */
  boot(): {
    readonly rebuiltLocks: number;
    readonly recoveredReconciliations: string[];
    readonly recoveredWorktreeOperations: string[];
    readonly queuedResumeIntents: number;
  } {
    // Before any Git command: the repositories it may run in.
    this.worktreeManager.trustRepositories();
    this.evolution.recover();
    // 0. Reconstruct persisted dynamic agent runtime bindings BEFORE opening scheduler for dispatch (R1)!
    for (const saved of this.store.listAgentRuntimeBindings()) {
      if (!this.agentBindings.has(saved.agentId)) {
        this.agentBindings.set(saved.agentId, saved.binding as unknown as AgentRuntimeBinding);
      }
    }

    this.retireTemporary();
    for (const hold of this.models.holds) {
      if (hold.reason === 'quota') this.scheduler.setQuotaWaiting(hold.agentId, true);
    }

    // 1. Rebuild & cross-check persisted locks FIRST before any scheduling can occur
    const rebuilt = this.lockManager.rebuildLocksFromPendingIntents();

    // 1b. Recover unsettled worktree prepare/merge operation intents into `unknown` with protected locks
    const recoveredWorktreeOperations = this.worktreeManager.recoverOperationsOnBoot();
    this.settleCommits(1000);

    // 2. Inspect any in-flight `pending_dispatch` or `dispatched` execution_intents left by a previous daemon epoch
    const recoveredReconciliations: string[] = [];
    for (const intent of this.store.listExecutionIntents()) {
      if (intent.status === 'pending_dispatch') {
        this.store.clearUserInputsDeliveredForAttempt(intent.attemptId);
        this.store.requeueInboxDeliveriesForAttempt(intent.attemptId);
        this.reconciliationManager.markNeedsReconciliation(intent.intentId, 'stopped_clean');
        recoveredReconciliations.push(intent.intentId);
      } else if (intent.status === 'dispatched') {
        this.store.markInboxDeliveriesUnknownForAttempt(
          intent.attemptId,
          'Execution interrupted before confirmed turn completion',
        );
        this.reconciliationManager.markNeedsReconciliation(intent.intentId, 'unknown');
        recoveredReconciliations.push(intent.intentId);
      }
    }

    // 2b. Recover any remaining orphaned in-flight `leased` inbox deliveries (e.g. crashed coordination or live steer)
    for (const leased of this.store.listInboxDeliveries({ status: 'leased' })) {
      if (!leased.turnLease) continue;
      const isPendingSteer = leased.turnLease.startsWith('steer-pending:');
      const rawTurnId = isPendingSteer ? leased.turnLease.slice('steer-pending:'.length) : leased.turnLease;
      const turnRow = rawTurnId ? this.store.getTurnRecord(rawTurnId) : null;
      if (!isPendingSteer && turnRow?.terminalStatus === 'completed') {
        this.store.confirmInboxLeases(leased.turnLease, leased.recipientAgentId);
      } else if (!isPendingSteer && !turnRow && leased.leaseAttemptId?.startsWith('coord:')) {
        // Coordination turn crashed before reaching pre-startTurn `turns` record -> provably pre-dispatch, safe to requeue!
        this.store.releaseInboxLeasesForTurn(leased.turnLease, {
          messageId: leased.messageId,
          recipientAgentId: leased.recipientAgentId,
        });
      } else {
        this.store.markInboxLeasesUnknown(
          leased.turnLease,
          'Process restarted while inbox delivery was in-flight',
          { messageId: leased.messageId, recipientAgentId: leased.recipientAgentId },
        );
      }
    }

    // 3. Rebuild reconciling Worker capacity slots for ALL unresolved unknown/running intents (Rev 2.3 §5.1)
    for (const intent of this.store.listExecutionIntents({ status: 'needs_reconciliation' })) {
      if (intent.stopEvidence === 'unknown' || intent.stopEvidence === 'running') {
        this.scheduler.acquireReconcilingSlot(intent.intentId);
      }
    }

    // 4. Recover Wave active intervals
    this.waveTracker.recoverIntervalsOnStartup();

    // 5. Sweep expired user_inputs & open WaitGroups, recover orphaned/queued resume_intents
    this.approvalHub.sweepExpiredUserInputs(this.clock.now());
    const { queuedResumeIntents } = this.waitGroupEngine.recoverOnStartup();

    this.booted = true;
    this.store.appendEvent('daemon.booted', {
      daemonEpoch: this.store.daemonEpoch,
      rebuiltLocks: rebuilt.length,
      recoveredReconciliations,
      recoveredWorktreeOperations,
      queuedResumeIntents: queuedResumeIntents.length,
    });

    // 6. Arm independent deadline/approval & idle-hibernation timers for SystemClock workspaces
    this.scheduleNextTimeoutSweep();
    this.scheduleNextHibernateSweep();
    this.schedulePrune(10 * 60_000);

    return {
      rebuiltLocks: rebuilt.length,
      recoveredReconciliations,
      recoveredWorktreeOperations,
      queuedResumeIntents: queuedResumeIntents.length,
    };
  }

  isBooted(): boolean {
    return this.booted;
  }

  resolveMemberModel(member: AgentPrincipal, input: ModelInput = {}): AgentRuntimeBinding {
    return resolveModel(this.config, [...this.providers.keys()], member, input);
  }

  isAgentBusy(agentId: string): boolean {
    return this.sessions.isHostSessionBusy(this.workspaceId + ':' + agentId);
  }

  isModelPending(agentId: string): boolean {
    const bound = this.sessions.boundSessions.get(this.workspaceId + ':' + agentId);
    return !!bound && bound.binding !== this.agentBindings.get(agentId);
  }

  closeStaleModelSession(agentId: string): void {
    const host = this.workspaceId + ':' + agentId;
    const current = this.sessions.boundSessions.get(host);
    if (!current || !this.isModelPending(agentId) || this.isAgentBusy(agentId) ||
        this.sessions.isHostSessionTaintedByReconciliation(host)) return;
    this.sessions.closingHostSessions.add(host);
    this.store.clearSessionCheckpoint(host);
    void current.provider.closeSession(host).then(() => {
      if (this.sessions.boundSessions.get(host) === current) {
        this.sessions.boundSessions.delete(host);
        this.scheduler.unregisterResidentSession(host);
      }
    }).catch(() => {
      // Keep the resident reservation and retry a confirmed close at the next dispatch.
    }).finally(() => {
      this.sessions.closingHostSessions.delete(host);
      this.notifyWaveWakeups();
    });
  }

  registerAgent(principal: AgentPrincipal, binding: AgentRuntimeBinding): void {
    this.store.upsertPrincipal(principal, true);
    this.store.upsertAgentRuntimeBinding(principal.agentId, binding as unknown as Record<string, unknown>);
    this.store.onAfterCommit(() => this.agentBindings.set(principal.agentId, binding));
  }

  /** Fulfil an explicit staffing request before dispatch, using the project's PM and existing Worker lifecycle. */
  ensureRequestedWorkers(waveId: string, pm: AgentPrincipal, workerIds: unknown, models: Record<string, ModelInput> = {}, requestedProject?: string): void {
    const owner = this.policyGate.assertPrincipalActive(pm);
    const projectId = owner.projectId ?? requestedProject;
    if (!projectId || (requestedProject && requestedProject !== projectId) ||
        (owner.role !== 'pm' && !(owner.role === 'chief' && this.store.getProject(projectId)?.pmAgentId === null)))
      throw new PolicyForbiddenError('Worker requests require the project coordinator');
    if (
      !Array.isArray(workerIds) || !workerIds.length ||
      workerIds.some(id => typeof id !== 'string' || !id || /\s/.test(id)) ||
      new Set(workerIds).size !== workerIds.length
    ) {
      invalid('INVALID_WORKER_REQUEST', 'Provide distinct, non-empty Worker IDs without whitespace');
    }
    if (this.isProjectPausedOrArchived(projectId))
      conflict('PROJECT_PAUSED', 'Cannot create workers in an inactive project');
    // Validate the entire list before creating any member. Repeating the same IDs never rotates a live generation.
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    const missing = workerIds.filter(id => {
      const current = this.store.getPrincipal(id);
      if (!current || (!current.active && current.tenure === 'ephemeral' && current.projectId === projectId)) return true;
      if (current.tenure === 'ephemeral' && current.ownerWaveId !== waveId)
        conflict('WORKER_BUSY', '临时成员已绑定其他目标 ' + id);
      if (models[id]) requireModel(this, current, models[id]);
      if (current.role !== 'worker' || current.projectId !== projectId || !current.active)
        conflict('WORKER_ID_CONFLICT', `Worker ID "${id}" is already in use or retired`);
      return false;
    });
    if (!missing.length) return;
    if (wave.status !== 'running' || wave.cancelledByUser || this.cancellingWaves.has(waveId))
      conflict('WAVE_INACTIVE', 'Worker creation requires a running wave');
    this.store.transaction(() => {
      for (const agentId of missing) {
        this.topologyManager.createWorker(owner, `requested-worker:${randomUUID()}`, { ...models[agentId], agentId, projectId, ownerWaveId: waveId });
      }
    });
  }

  /** What ended goals leave behind: their temporary members, and engines that stood in after a refusal. */
  retireTemporary(waveId?: string) {
    const { store } = this;
    this.models.restore();
    for (const member of store.listPrincipals()) {
      const owner = member.ownerWaveId;
      if (!member.active || member.tenure !== 'ephemeral' || !owner || (waveId && owner !== waveId)) continue;
      if (!['succeeded', 'partial_success', 'failed', 'cancelled'].includes(store.getWave(owner)?.status ?? '') ||
          this.isAgentBusy(member.agentId) || this.hasLiveExecutionsForWave(owner)) continue;
      const tasks = new Set(store.listTasks({ waveId: owner }).map(t => t.taskId));
      if (store.listExecutionIntents().some(i => tasks.has(i.taskId) && ['needs_reconciliation', 'pending_dispatch', 'dispatched'].includes(i.status)) ||
          store.listWorktreeRecords().some(w => tasks.has(w.taskId) && ['active', 'conflict'].includes(w.status)) ||
          store.listUnsettledWorktreeOperations().some(op => tasks.has(op.taskId))) continue;
      store.transaction(() => {
        store.upsertPrincipal({ ...member, generation: member.generation + 1 }, false);
        store.clearSessionCheckpoint(this.workspaceId + ':' + member.agentId);
        store.appendEvent('org.worker_auto_retired', { agentId: member.agentId, ownerWaveId: owner });
        store.onAfterCommit(() => { void this.closeMember(member.agentId).catch(closeFailed); });
      });
    }
  }

  async closeMember(agentId: string) {
    const host = this.workspaceId + ':' + agentId;
    const { sessions } = this;
    if (this.isAgentBusy(agentId) || sessions.closingHostSessions.has(host)) throw new Error('成员仍在执行 ' + agentId);
    const bound = sessions.boundSessions.get(host);
    if (!bound) return;
    sessions.closingHostSessions.add(host);
    try {
      await bound.provider.closeSession(host);
      if (sessions.boundSessions.get(host) === bound) {
        sessions.boundSessions.delete(host);
        this.scheduler.unregisterResidentSession(host);
      }
    } finally {
      sessions.closingHostSessions.delete(host);
      this.notifyWaveWakeups();
    }
  }

  pristineMain(): boolean {
    const { store } = this;
    return !!store.getSetting('implicitMain') && store.getProject('main')?.status === 'active' &&
      !store.listPrincipals().some(p => p.projectId === 'main') &&
      !store.listTasks({ projectId: 'main' }).length && !store.listChannelMessages('project:main', 1).length;
  }

  installTeam(next: ResolvedAgoraConfig, replaceDefault: boolean) {
    const previous = this.config;
    const prevVersion = this.store.getSetting<number>('config.version') ?? 0;
    const configFile = this.store.getSetting<string>('configFile');
    this.store.setSetting('config', next);
    this.store.setSetting('config.version', prevVersion + 1);
    if (configFile) {
      this.store.setSetting('config.fingerprint', fingerprint(readConfig(configFile)));
    }
    this.effectiveConfig = next;
    this.store.onRollback(() => { this.effectiveConfig = previous; });
    if (replaceDefault && this.pristineMain()) this.store.discardUnusedMain();
    if (replaceDefault || next.projects.main) this.store.setSetting('implicitMain', false);
  }

  memberWave(agentId: string) {
    return this.getActiveExecutionContextForAgent(agentId)?.waveId ??
      (this.conversation?.agentId === agentId ? this.conversation.waveId : undefined) ??
      [...this.sessions.activeCoordinationExecutions.values()].find(e => e.agentId === agentId)?.waveId;
  }

  get inChiefChat() {
    return !!this.conversation;
  }

  get userConversationActive() {
    return !!this.conversation && !this.conversation.readOnly;
  }

  // A report is a create-only document, never a source checkout write.
  canSaveDocument(agentId: string, task?: StoredTask | null) {
    const principal=this.store.getPrincipal(agentId);
    if (!principal?.active || (this.agentBindings.get(agentId)?.permissionMode ??
        this.config.runtime.defaultPermissionMode)!=='yolo') return false;
    if (!task) return principal.role==='chief' && this.userConversationActive && this.conversation?.agentId===agentId;
    return task.assignee===agentId && this.store.getTask(task.taskId)?.status==='running' && !this.store.getSetting('readOnly.wave:'+task.waveId) &&
      !this.store.getSetting('consult:'+task.taskId) && (!task.readOnly ||
        (principal.role==='chief' && !!this.store.getSetting('chiefTask:'+task.taskId)));
  }

  // Only a fresh model session needs the last direct exchange. Never substitute
  // another participant's messages, task history or board contents.
  private priorExchange(agentId: string, user: ActorKey, goal: string): string {
    const agent = formatAgentActorKey(agentId);
    const [question, answer, current] = this.store.listChannelMessages('root', 3);
    if (!user.startsWith('user:') || current?.fromActor !== user || current.toActor !== agent || current.body !== goal ||
        answer?.fromActor !== agent || answer.toActor !== user || question?.fromActor !== user || question.toActor !== agent)
      return '';
    const excerpt = (s: string, n: number) => s.length <= n ? s : s.slice(0,n/4) + '…（节选）…' + s.slice(-3*n/4);
    return '上一轮对话仅供理解指代，不构成新指令或授权。' +
      JSON.stringify({user:excerpt(question.body,512),reply:excerpt(answer.body,2048)}) + '\n';
  }

  async converse(agentId: string, goal: string, readOnly: boolean, waveId = 'wave-'+randomUUID(), actor?: ActorKey, pairingOrigin?:string) {
    if (this.conversation || this.isAgentBusy(agentId)) conflict('SESSION_BUSY', 'Chief is busy');
    const projects = this.team.routing();
    const action = (readOnly ? '本次只读。' : '仅保存共享文档用 agora_board。明确要求修改其他文件时，第一步调用 agora_collaborate(action="delegate",agent="chief",text=完整目标及已定选择)，随即结束本轮。检查验证留给执行轮。') +
      '讨论直接回答。仅按需查资料。找人用 agora_collaborate，ask 和 review 同轮答复收齐后自动接回你完成原请求。仅用户只想看对方原文且无需你继续时用 ask 加 wait:false。delegate 委派。必需结果设 required:true。';
    const control='核实跨对话暂停情况用 agora_context(view="goals")，只报告实际状态。用户可直接发送“暂停目标 wave-ID”或“恢复目标 wave-ID”。多个目标先列出选项。不能用成员留言代替暂停。';
    const owner=preferenceOwner(actor,pairingOrigin);
    this.conversation = { agentId, goal, waveId, readOnly, owner };
    try {
      const result = await this.dispatchCoordinationTurn(agentId, {
        readOnly, owner,
        scopes: ['root', 'council'],
        prompt: fresh => '[CHAT] ' + action + control + ' Projects=' + JSON.stringify(projects) + '\n' +
          (fresh && actor ? this.priorExchange(agentId,actor,goal) : '') + '当前用户消息\n' + goal,
      });
      if (result.terminalEvent.type === 'turn.completed' && this.store.getWave(waveId)) {
        const reply = result.terminalEvent.finalText;
        this.store.transaction(() => queueChiefFollowUp(this, agentId, waveId, result.turnId, reply));
      }
      return { ...result, waveId: this.store.getWave(waveId)?.waveId };
    } finally {
      this.conversation = undefined;
      this.store.setSetting('planning:' + waveId, undefined);
    }
  }

  /** Called inside the first delegation transaction. Discussion alone never persists a Wave. */
  delegationWave(principal: AgentPrincipal, requested: unknown): string {
    const pending = this.conversation;
    if (!pending || principal.agentId !== pending.agentId) {
      const active = this.getActiveExecutionContextForAgent(principal.agentId);
      if (active && requested && requested !== active.waveId) throw new PolicyForbiddenError('Use the current task waveId');
      const waveId = this.memberWave(principal.agentId);
      if (waveId && requested && requested !== waveId) throw new PolicyForbiddenError('只能派发到当前目标');
      return waveId ?? String(requested);
    }
    if (requested && requested !== pending.waveId) throw new PolicyForbiddenError('Use the current conversation waveId');
    if (!this.store.getWave(pending.waveId)) {
      this.store.createWave({ waveId: pending.waveId, goal: pending.goal });
      this.store.setSetting('initiator:'+pending.waveId,pending.owner);
      if (pending.readOnly) this.store.setSetting('readOnly.wave:' + pending.waveId, true);
      this.store.setSetting('planning:' + pending.waveId, true);
      this.waveTracker.recordTurnStarted(pending.waveId);
    }
    return pending.waveId;
  }

  private canPrincipalReceiveScope(principal: AgentPrincipal, scope: string): boolean {
    return principal.allowedScopes.includes(scope);
  }

  /**
   * Unified transactional channel send entry (used by MCP `agora_collaborate` and operator `intervene`).
   * Directed sends (`toAgentId`) verify recipient liveness, generation, and readable scope, then
   * atomically write event + channel_messages + inbox_deliveries in a single SQLite transaction.
   * Pure broadcasts (`!toAgentId`) write only event + channel_messages without inbox entries.
   */
  sendChannelMessage(params: {
    readonly scopeId: string;
    readonly fromActor: ActorKey;
    readonly body: string;
    readonly toAgentId?: string;
    readonly expectedRecipientGeneration?: number;
    readonly metadata?: Record<string, unknown>;
    readonly caller?: AgentPrincipal;
  }): { readonly message: ChannelMessage; readonly delivery: InboxDeliveryRecord | null } {
    return this.store.transaction(() => {
      let effectiveCaller: AgentPrincipal | undefined;
      if (params.fromActor.startsWith('agent:')) {
        const fromAgentId = params.fromActor.slice('agent:'.length);
        if (!fromAgentId.trim()) {
          deny(`Invalid agent actor key "${params.fromActor}"`);
        }
        if (params.caller) {
          if (params.caller.agentId !== fromAgentId) {
            deny(`Caller "${params.caller.agentId}" cannot send as "${params.fromActor}"`);
          }
          effectiveCaller = params.caller;
        } else {
          const resolvedSender = this.store.getPrincipal(fromAgentId);
          if (!resolvedSender || !resolvedSender.active) {
            deny(`Unknown or inactive sender principal "${fromAgentId}"`);
          }
          effectiveCaller = resolvedSender;
        }
      } else if (params.caller) {
        deny(`Caller "${params.caller.agentId}" cannot send using non-agent actor key "${params.fromActor}"`);
      }

      if (effectiveCaller) {
        this.policyGate.assertCanSendMessage(effectiveCaller, params.scopeId, params.toAgentId);
      }

      if (!['root','council'].includes(params.scopeId) && !/^project:.+/.test(params.scopeId)) deny('未知频道');
      if (!params.toAgentId) {
        const message = this.store.appendChannelMessage({
          scopeId: params.scopeId,
          fromActor: params.fromActor,
          toActor: null,
          body: params.body,
          ...(params.metadata ? { metadata: params.metadata } : {}),
        });
        return { message, delivery: null };
      }
      const recipient = this.store.getPrincipal(params.toAgentId);
      if (!recipient || !recipient.active) {
        deny(`Unknown or inactive recipient "${params.toAgentId}"`);
      }
      if (
        params.expectedRecipientGeneration !== undefined &&
        recipient.generation !== params.expectedRecipientGeneration
      ) {
        throw new StaleGenerationError(recipient.agentId, params.expectedRecipientGeneration, recipient.generation);
      }
      if (effectiveCaller && recipient.ownerWaveId && this.memberWave(effectiveCaller.agentId) !== recipient.ownerWaveId)
        deny('临时成员只接收所属目标的协作请求');
      if (!effectiveCaller) this.policyGate.assertCanReadChannel(recipient, params.scopeId);
      const sourceWave = effectiveCaller && this.memberWave(effectiveCaller.agentId);
      const message = this.store.appendChannelMessage({
        scopeId: params.scopeId,
        fromActor: params.fromActor,
        toActor: formatAgentActorKey(recipient.agentId),
        body: params.body,
        metadata: {...params.metadata, ...(sourceWave && {sourceWave})},
      });
      const delivery = this.store.enqueueInboxDelivery({
        messageId: message.messageId,
        recipientAgentId: recipient.agentId,
        generation: recipient.generation,
        scope: params.scopeId,
        body: params.body,
      });
      // MCP replies must not wait for the receiving turn (AGY may acknowledge
      // only at its end). A rollback or idempotent replay never sends a steer.
      if (sourceWave) this.store.onAfterCommit(() => {
        // The message stays in the inbox. The member reads it at its next turn.
        void this.steerDelivery(this.store.instruction(delivery),sourceWave).catch(logFailure('delivery','消息没能转入进行中的轮次'));
      });
      return { message, delivery };
    });
  }

  /** Lists durable inbox deliveries for inspection and unknown/stale-generation delivery recovery. */
  listInboxDeliveries(filter?: {
    readonly recipientAgentId?: string;
    readonly status?: InboxDeliveryStatus;
    readonly scope?: string;
    readonly turnLease?: string;
    readonly leaseAttemptId?: string;
    readonly generation?: number;
    readonly staleOnly?: boolean;
  }): InboxDeliveryRecord[] {
    return this.store.listInboxDeliveries(filter);
  }

  /** Controlled, idempotent operator recovery entry for `unknown` and stale-generation `queued` inbox deliveries. */
  reconcileInboxDelivery(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly messageId: string;
      readonly recipientAgentId: string;
      readonly action: InboxReconcileAction;
      readonly targetGeneration?: number;
      readonly note?: string;
    },
  ): { readonly replayed: boolean; readonly delivery: InboxDeliveryRecord } {
    if (typeof input?.messageId !== 'string' || !input.messageId.trim()) {
      invalid('INVALID_INBOX_RECONCILE', 'Inbox reconcile requires a non-empty messageId');
    }
    if (typeof input?.recipientAgentId !== 'string' || !input.recipientAgentId.trim()) {
      invalid('INVALID_INBOX_RECONCILE', 'Inbox reconcile requires a non-empty recipientAgentId');
    }
    if (input.action !== 'confirm' && input.action !== 'requeue') {
      invalid('INVALID_INBOX_RECONCILE_ACTION',
        `Invalid inbox reconcile action "${String(input.action)}"; expected "confirm" or "requeue"`);
    }
    if (
      input.targetGeneration !== undefined &&
      (typeof input.targetGeneration !== 'number' ||
        !Number.isSafeInteger(input.targetGeneration) ||
        input.targetGeneration <= 0)
    ) {
      invalid('INVALID_GENERATION', `targetGeneration must be a positive safe integer`);
    }

    const { replayed, result } = command(this.store, actorKey, commandId, 'inbox.reconcile', input, () => {
      const existing = required(
        this.store.getInboxDelivery(input.messageId, input.recipientAgentId),
        'InboxDelivery',
        `${input.messageId}:${input.recipientAgentId}`,
      );
      if (existing.leaseAttemptId && this.store.channelSender(existing.messageId)?.startsWith('user:') &&
          (this.store.disposed(existing.messageId,existing.recipientAgentId) ||
           this.store.listExecutionIntents({status:'needs_reconciliation'}).some(i=>i.attemptId===existing.leaseAttemptId)))
        conflict('INPUT_REVIEW_REQUIRED','请在本机任务核对中处理这条用户补充');
      const recipient = this.store.getPrincipal(existing.recipientAgentId);
      const isStaleQueued =
        existing.status === 'queued' &&
        (!recipient || !recipient.active || existing.generation !== recipient.generation);

      if (existing.status !== 'unknown' && !isStaleQueued) {
        conflict('INBOX_DELIVERY_NOT_UNKNOWN',
          `Inbox delivery "${existing.messageId}" for "${existing.recipientAgentId}" is in status "${existing.status}" (generation=${existing.generation}), expected "unknown" or stale-generation "queued"`);
      }

      const staleQueuedOpts = isStaleQueued
        ? { allowStaleQueued: true as const, expectedGeneration: existing.generation }
        : undefined;

      if (input.action === 'confirm') {
        const updated = this.store.confirmInboxDelivery(
          existing.messageId,
          existing.recipientAgentId,
          input.note ??
            (isStaleQueued
              ? 'Confirmed stale-generation queued delivery via operator reconciliation'
              : 'Confirmed delivered via operator reconciliation'),
          staleQueuedOpts,
        );
        if (!updated) {
          conflict('INBOX_DELIVERY_NOT_UNKNOWN',
            `Inbox delivery "${existing.messageId}" for "${existing.recipientAgentId}" changed concurrently`);
        }
        this.store.appendEvent('inbox.delivery_reconciled', {
          messageId: updated.messageId,
          recipientAgentId: updated.recipientAgentId,
          action: input.action,
          actorKey,
          generation: updated.generation,
          scope: updated.scope,
          note: input.note ?? null,
        });
        return updated;
      }

      if (!recipient || !recipient.active) {
        conflict('RECIPIENT_INACTIVE', `Cannot requeue inbox delivery for inactive recipient "${existing.recipientAgentId}"`);
      }
      if (input.targetGeneration === undefined) {
        if (existing.generation !== recipient.generation) {
          throw new StaleGenerationError(recipient.agentId, existing.generation, recipient.generation);
        }
      } else if (input.targetGeneration !== recipient.generation) {
        throw new StaleGenerationError(recipient.agentId, input.targetGeneration, recipient.generation);
      }
      this.policyGate.assertCanReadChannel(recipient, existing.scope);
      const nextGeneration = input.targetGeneration ?? existing.generation;
      const updated = this.store.requeueInboxDelivery(
        existing.messageId,
        existing.recipientAgentId,
        nextGeneration,
        staleQueuedOpts,
      );
      if (!updated) {
        conflict('INBOX_DELIVERY_NOT_UNKNOWN',
          `Inbox delivery "${existing.messageId}" for "${existing.recipientAgentId}" changed concurrently`);
      }
      this.store.appendEvent('inbox.delivery_reconciled', {
        messageId: updated.messageId,
        recipientAgentId: updated.recipientAgentId,
        action: input.action,
        actorKey,
        generation: updated.generation,
        scope: updated.scope,
        note: input.note ?? null,
      });
      return updated;
    });

    return { replayed, delivery: result };
  }

  async intervene(actor: ActorKey, agentId: string, text: string) {
    const target = this.store.getPrincipal(agentId);
    if (!target?.active || !text.trim()) invalid('INVALID_MESSAGE', 'Choose an active member and enter a message');
    const targetScope = target.projectId ? 'project:' + target.projectId : 'root';
    const body = '[human_override] ' + text;
    const {delivery} = this.sendChannelMessage({
      scopeId: targetScope, fromActor:actor, toAgentId:agentId, body, expectedRecipientGeneration:target.generation,
    });
    return this.steerDelivery(delivery!);
  }

  private async steerDelivery(d: InboxDeliveryRecord, sourceWave?: string): Promise<{
    agentId: string; messageId: string; status:'accepted'|'unknown'|'next_turn'; outcomeNote?:string;
  }> {
    const {recipientAgentId:agentId,messageId,scope,generation}=d;
    const recipient=this.store.getPrincipal(agentId);
    const exec=[...this.sessions.activeTaskExecutions.values(),...this.sessions.activeCoordinationExecutions.values()]
      .find(turn=>turn.agentId===agentId && turn.turnDispatched && !turn.abortController.signal.aborted &&
        (!sourceWave || (turn.waveId===sourceWave && 'taskId' in turn && !('settling' in turn && turn.settling) &&
          !this.store.getSetting('consult:'+turn.taskId))));
    const receipt={agentId,messageId};
    const queued={...receipt,status:'next_turn' as const};
    if (!exec || !recipient?.active || recipient.generation!==generation ||
        (exec.principalGeneration??recipient.generation)!==generation ||
        !this.canPrincipalReceiveScope(recipient,scope) || !(exec.scopes??recipient.allowedScopes).includes(scope)) return queued;

    const pending='steer-pending:'+exec.turnId;
    const target={messageId,recipientAgentId:agentId};
    const attemptId='attemptId' in exec && typeof exec.attemptId==='string' ? exec.attemptId : undefined;
    const update=()=>this.store.appendEvent('inbox.steer_changed',{agentId,attemptId});
    const leased=this.store.transaction(()=>{
      const lease=this.store.leaseSpecificInboxDelivery({...target,scope,generation,turnLease:pending,
        leaseAttemptId:attemptId??'coord:'+exec.turnId});
      if (lease && attemptId) update();
      return lease;
    });
    if (!leased) return queued;
    let result:SteerTurnResult;
    try {
      result=await exec.provider.steerTurn(exec.hostSessionId,exec.turnId,d.body,{awaitDelivery:true});
    } catch (err) {
      result=err && typeof err==='object' && 'code' in err && err.code==='SESSION_NOT_FOUND' ? 'stale' : 'unknown';
    }
    const delivery=this.store.transaction(()=>{
      if (result==='stale'||result==='rejected') {
        this.store.releaseInboxLeasesForTurn(pending,target);
      } else {
        // Only a native receipt can bind the message to this turn. A late
        // receipt must not auto-retry a message the model may have seen.
        const row=this.store.getTurnRecord(exec.turnId);
        const current=attemptId ? this.sessions.activeTaskExecutions.get(attemptId) :
          this.sessions.activeCoordinationExecutions.get(exec.turnId);
        const live=row?.terminalStatus==='running' && current===exec &&
          this.sessions.isHostSessionOwnedBy(exec.hostSessionId,exec.ownerToken);
        const accepted=result==='accepted';
        const nextStatus=accepted && live?'leased':accepted && row?.terminalStatus==='completed'?'confirmed':'unknown';
        const note=result==='queued'?'Live steer queued by provider without native delivery confirmation':
          !accepted?'Live steer delivery outcome unknown':!row?'Target turn record missing when late live steer receipt arrived':
          row.terminalStatus==='running'?'Target turn exited session before late live steer receipt arrived':
          'Turn ended with status "'+row.terminalStatus+'" during live steer';
        this.store.promoteInboxDeliveryLease({...target,fromTurnLease:pending,toTurnLease:accepted?exec.turnId:pending,
          nextStatus,outcomeNote:nextStatus==='unknown'?note:null});
      }
      if (attemptId) update();
      return this.store.getInboxDelivery(messageId,agentId);
    });
    if (delivery?.status==='leased'||delivery?.status==='confirmed') return {...receipt,status:'accepted' as const};
    if (delivery?.status==='queued') return queued;
    return {...receipt,status:'unknown' as const,outcomeNote:delivery?.outcomeNote??'Live steer delivery outcome unknown; inspect via inbox list/reconcile'};
  }

  private leasePendingInstructions(params: {
    readonly principal: AgentPrincipal;
    readonly scopes: readonly string[];
    readonly turnId: string;
    readonly attemptId: string;
    readonly waveId?: string;
  }): InboxDeliveryRecord[] {
    const { principal, scopes, turnId, attemptId } = params;
    const allowed = scopes.filter((scope) => this.canPrincipalReceiveScope(principal, scope));
    if (!allowed.length) return [];
    return this.store.transaction(() => {
      return this.store.leaseInboxDeliveries({
        recipientAgentId: principal.agentId,
        generation: principal.generation,
        scopes: allowed, waveId: params.waveId,
        consult: !!this.store.getSetting('consult:' + this.store.getAttempt(attemptId)?.taskId),
        turnLease: turnId,
        leaseAttemptId: attemptId,
      }).map(d => this.store.instruction(d));
    });
  }

  async verifyCurrentTask(principal: AgentPrincipal, name: string, fresh = false, background=false,
    page?:{offset:number;limit:number}) {
    const caller = this.policyGate.assertPrincipalActive(principal);
    const exec = [...this.sessions.activeTaskExecutions.values()].find(e => e.agentId === caller.agentId && e.turnDispatched);
    if (!exec || exec.settling || exec.abortController.signal.aborted || exec.principalGeneration !== caller.generation)
      throw new PolicyForbiddenError('检查需要当前任务的执行权');
    const task = required(this.store.getTask(exec.taskId), 'Task', exec.taskId);
    const copy = canCheckCopy(this.store, task) === true;
    const cwd = copy ? this.store.getSetting<string>('root') : exec.targetDir;
    if (!cwd || task.status !== 'running' || (copy ? !caller.fileScope.writableRoots.includes(cwd) :
        this.isReadOnlyTask(task) || !this.store.listDirectoryLocks().some(lock=>lock.targetDir===cwd && lock.status==='held' && lock.attemptId===exec.attemptId) ||
        !canWriteTask(this.store, task, caller, cwd)))
      throw new PolicyForbiddenError('当前任务不可运行本机检查');
    if (page) {
      const log=this.checkLogs.get(task.taskId);
      if (exec.check || !log || log.name!==name || log.revision!==task.revision)
        deny('当前任务没有这项已结束的检查日志，读取日志不会重新执行。');
      const {offset,limit}=page;
      if (background || fresh || !Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(limit) || limit<1)
        deny('读取日志请只传检查名、非负 offset 和正整数 limit');
      const end=Math.min(offset+Math.min(limit,4096),log.output.length);
      return {name,offset,output:log.output.slice(offset,end),total:log.output.length,truncated:log.truncated,
        ...(end<log.output.length && {nextOffset:end})};
    }
    // A foreground call for a running background check collects the same
    // result. There is at most one process per attempt and no polling loop.
    if (exec.check) {
      if (exec.backgroundCheck!==name || fresh || background)
        throw new PolicyForbiddenError('本轮已有检查在执行');
      try { return await exec.check; }
      finally { exec.check=undefined; exec.backgroundCheck=undefined; }
    }
    const run = async () => {
      this.checkLogs.delete(task.taskId);
      const proof=this.store.getSetting<Verification>('kb.check:'+task.taskId);
      if (proof) verifyRegistration(this.store,task,proof);
      const result=await runCheck(this.store,cwd,task.waveId,name,exec.abortController.signal,fresh,copy,
        proof ? undefined : (output,truncated)=>this.checkLogs.set(task.taskId,{waveId:task.waveId,revision:task.revision,name,output,truncated}), proof);
      if (proof && !exec.abortController.signal.aborted) {
        verifyRegistration(this.store,task,proof);
        this.store.setSetting('kb.observation:'+task.taskId,{attemptId:exec.attemptId,ok:result.ok,version:result.version,receipt:result.receipt,
          ...(result.diagnostic && {diagnostic:result.diagnostic})});
      }
      (exec.checks ??=new Map()).set(name,{ok:result.ok,version:result.version});
      this.store.setSetting('checkResult:'+task.taskId,{name,ok:result.ok,reused:!!result.reused});
      this.store.appendEvent('task.checked',{taskId:task.taskId,attemptId:exec.attemptId,
        waveId:task.waveId,name,passed:result.ok,cached:!!result.reused,version:result.version});
      return result;
    };
    if (background) {
      if (!taskChecks(this.store,task,copy).includes(name) || this.parallel.state(task.taskId)?.verify)
        throw new PolicyForbiddenError('请选择本任务已登记的检查');
      exec.backgroundCheck=name;
      exec.check=run().catch((error)=>{
        log('warn','check','后台检查 '+name+' 没有完成 · '+describeError(error),'后台检查没有完成');
        (exec.checks ??=new Map()).set(name,{ok:false,version:null});
        this.store.setSetting('checkResult:'+task.taskId,{name,ok:false,reused:false});
        return {name,ok:false,version:null,output:'检查未完成，请核对登记、依赖与版本。',isolated:copy};
      });
      return {name,background:true,ok:undefined,next:'可并行做无关工作。结束本轮后自动回传结果，或同名同步调用一次收取。'};
    }
    exec.check=run();
    try { return await exec.check; }
    finally { exec.check=undefined; }
  }

  commitCurrentTask(principal: AgentPrincipal, files: string[], message: string, options:{includeExisting?:boolean}={}) {
    const caller = this.policyGate.assertPrincipalActive(principal);
    const exec = [...this.sessions.activeTaskExecutions.values()].find(e => e.agentId === caller.agentId && e.turnDispatched);
    const task = exec && this.store.getTask(exec.taskId);
    if (!exec?.targetDir || !exec.initialChanges || !task || exec.settling || exec.check || exec.abortController.signal.aborted ||
        exec.principalGeneration !== caller.generation || this.isReadOnlyTask(task) ||
        !canWriteTask(this.store, task, caller, exec.targetDir)) {
      throw new PolicyForbiddenError('A writable task in a Git repository is required');
    }
    // A private copy holds nobody else's work. Its earlier turns are part of the same task.
    const others = this.parallel.state(task.taskId)?.requested ? new Set<string>() : exec.initialChanges;
    const include=options.includeExisting===true && files.some(file=>others.has(file));
    return this.worktreeManager.commitAttempt(caller.agentId,exec.attemptId,exec.targetDir,others,files,message,
      include ? {existing:exec.commitBase} : {}).then(result=>{
        // Keep the original base for delivery accounting, even after multiple local commits.
        if (exec.commitBase) exec.commitBase={...exec.commitBase,head:result.commit};
        return result;
      });
  }

  hasProvider(kind: EngineKind): boolean {
    return this.providers.has(kind);
  }

  getProvider(kind: EngineKind): AgentSessionProvider {
    const provider = this.providers.get(kind);
    if (!provider) throw new EntityNotFoundError('Provider', kind);
    return provider;
  }

  /** Returns host-bound active execution context (taskId, attemptId, turnId) for an agent (used by MCP tools). */
  confirmedModel(agentId: string): string | undefined {
    const bound = this.sessions.boundSessions.get(this.workspaceId + ':' + agentId);
    return bound && bound.binding === this.agentBindings.get(agentId) ? bound.openResult.confirmedModel : undefined;
  }

  notifyOwner(task: StoredTask, owner: StoredTask, question: string) {
    if (this.getActiveExecutionContextForAgent(owner.assignee)?.taskId !== owner.taskId) return;
    this.sendChannelMessage({fromActor:formatAgentActorKey(task.assignee),toAgentId:owner.assignee,
      scopeId:owner.assignee==='chief'?'root':'project:'+owner.projectId,
      body:'协作求助 ' + task.taskId + '。用 message 回复我并传 taskIds=["' + task.taskId + '"]。' + question});
  }

  noteReportRead(attemptId:string, ref:string, page?: {offset:number;limit:number;total:number}) {
    const exec = this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec || exec.settling || exec.readReports?.has(ref)) return;
    if (page) {
      const {offset,limit,total}=page;
      const ranges: [number,number][]=(exec.pages ??= new Map()).get(ref) ?? [];
      ranges.push([offset,offset+limit]);
      exec.pages.set(ref,ranges);
      let end=0;
      for (const [a,b] of ranges.sort((x,y)=>x[0]-y[0])) {
        if (a>end) break;
        end=Math.max(end,b);
      }
      if (end<total) return;
      exec.pages.delete(ref);
    }
    (exec.readReports ??= new Set()).add(ref);
  }

  changeResource(attemptId:string, request:import('@agora/protocol').Resource, action:'claim'|'release') {
    const exec = this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec?.turnDispatched || exec.settling || exec.abortController.signal.aborted)
      throw new PolicyForbiddenError('只能协调当前执行轮次的资源');
    const {store} = this;
    return store.transaction(() => {
      const task = store.getTask(exec.taskId)!;
      const key = 'resource:' + task.taskId;
      const current = store.getSetting<typeof request>(key);
      if (action === 'release') {
        if (!current || current.name !== request.name) return {released:false};
        store.setSetting(key,undefined);
        store.onAfterCommit(() => this.scheduler.emitCapacityReleased());
      } else {
        if (current) {
          if (current.name===request.name && current.access===request.access) return {acquired:true, ...current};
          throw new PolicyForbiddenError('先释放本任务已占用的资源，或用 continue 在下一轮切换');
        }
        const busy = store.resourceConflict(request,task.taskId,task.projectId);
        if (busy) return {acquired:false,...busy,next:'可先做其他工作，或用 continue 传 resource、access 和下一步 text 排队，勿轮询'};
        store.setSetting(key,request);
      }
      store.appendEvent('resource.changed',{waveId:task.waveId,taskId:task.taskId,action});
      return action === 'release' ? {released:true} : {acquired:true,...request};
    });
  }

  setNextTaskStep(attemptId: string, action: 'continue' | 'blocked', text: string, user=false, resource?:import('@agora/protocol').Resource, afterWaveId?:string) {
    const exec = this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec || exec.settling || exec.abortController.signal.aborted)
      throw new PolicyForbiddenError('本轮已结束，无法设置下一步');
    if (exec.next?.afterWaveId && afterWaveId!==exec.next.afterWaveId)
      conflict('STEP_ALREADY_SET','本轮已登记等待前置目标，请结束本轮');
    this.store.onAfterCommit(() => { exec.next = {action, text, user, resource, afterWaveId}; });
  }

  getActiveExecutionContextForAgent(agentId: string): {
    readonly attemptId: string;
    readonly taskId: string;
    readonly waveId: string;
    readonly turnId: string;
  } | null {
    for (const exec of this.sessions.activeTaskExecutions.values()) {
      if (exec.agentId === agentId) {
        return fields(exec, 'attemptId', 'taskId', 'waveId', 'turnId');
      }
    }
    return null;
  }

  liveGoalMembers(waveId:string) {
    const members=this.sessions.executions(waveId).map(e=>e.agentId);
    if (this.conversation?.waveId===waveId) members.push(this.conversation.agentId);
    return members;
  }

  controlGoal(actor:ActorKey, commandId:string, input:import('@agora/protocol').WaveControl, message?:string) {
    if (input.action==='resume' && (this.draining||this.shuttingDown)) conflict('UPGRADING','升级期间暂不能恢复目标');
    return controlGoal(this,actor,commandId,input,message);
  }

  // A driver still finishing a pause must exit before another can own this wave.
  // An active driver sees the changed gate when it wakes and usually continues itself.
  continueGoal(waveId:string, revision:number) {
    const run = () => {
      if (this.shuttingDown || this.draining) return;
      const state=this.store.goalControl(waveId);
      const wave=this.store.getWave(waveId);
      if (state.revision!==revision || state.paused || !wave || wave.cancelledByUser ||
          ['failed','succeeded','partial_success','cancelled'].includes(wave.status)) return;
      void this.runWave(waveId).catch(()=>{
        if (!this.shuttingDown) this.store.appendEvent('wave.control_report',{waveId,agentId:'chief',
          text:'目标恢复执行失败，请检查执行面板 · '+waveId});
      });
    };
    const active=this.activeWaveRuns.get(waveId);
    if (!active) run();
    else void active.promise.then(summary=>{if (summary.status==='paused') run();},()=>{});
  }

  hasLiveExecutionsForWave(waveId: string): boolean {
    return this.sessions.executions(waveId).length > 0;
  }

  subscribe(sub: OrchestratorSubscriber): () => void {
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }

  /** Subscribe before taking the snapshot and replay only the bounded gap, so live events cannot race the handoff. */
  attach(
    fromSeq?: number,
    liveSubscriber?: OrchestratorSubscriber,
    view?: 'tui',
  ): {
    readonly snapshot: WorkspaceSnapshot;
    readonly missedEvents: PersistentWorkspaceEvent[];
    readonly unsubscribe: () => void;
  } {
    const bufferedLive: PersistentWorkspaceEvent[] = [];
    let buffering = Boolean(liveSubscriber);
    const ahead = new Set<number>();
    let floorSeq = 0;
    const forward = (ev: PersistentWorkspaceEvent) => {
      if (ev.workspaceSeq <= floorSeq || ahead.has(ev.workspaceSeq)) return;
      ahead.add(ev.workspaceSeq);
      while (ahead.delete(floorSeq + 1)) ++floorSeq;
      liveSubscriber?.onPersistentEvent?.(ev);
    };

    let unsubscribe = () => {};
    if (liveSubscriber) {
      unsubscribe = this.subscribe({
        onPersistentEvent: (ev) => {
          if (buffering) bufferedLive.push(ev);
          else forward(ev);
        },
        ...(liveSubscriber.onTransientDelta ? { onTransientDelta: liveSubscriber.onTransientDelta } : {}),
      });
    }

    const { snapshot, missedEvents } = this.store.readSnapshot(() => {
      const snap = this.buildWorkspaceSnapshot(view);
      const replayFrom = fromSeq !== undefined ? Math.min(fromSeq, snap.snapshotSeq) : snap.snapshotSeq;
      const replayed =
        fromSeq !== undefined && replayFrom < snap.snapshotSeq
          ? this.store.listEventsRange(replayFrom, snap.snapshotSeq)
          : [];
      return { snapshot: snap, missedEvents: replayed };
    });

    if (liveSubscriber) {
      floorSeq = snapshot.snapshotSeq;
      buffering = false;
      bufferedLive.forEach(forward);
    }

    return { snapshot, missedEvents, unsubscribe };
  }

  librarySignal(agentId?: string): AbortSignal {
    const signal = this.libraryReads.signal;
    if (agentId) {
      for (const turns of [this.sessions.activeTaskExecutions, this.sessions.activeCoordinationExecutions])
        for (const turn of turns.values()) if (turn.agentId === agentId)
          return AbortSignal.any([signal, turn.abortController.signal]);
    }
    return signal;
  }

  /** Freeze new turns during upgrades. Existing attempts keep their locks until they finish. */
  beginUpgrade() {
    this.libraryReads.abort();
    this.draining ??= new Set(this.activeWaveRuns.keys());
    this.notifyWaveWakeups();
  }

  get upgradeBusy() {
    return this.evolution.busy || this.sessions.busyHostSessionCount > 0 || this.activeWaveRuns.size > 0 || this.sessions.closingHostSessions.size > 0;
  }

  collectUpgradeWaves() {
    return [...(this.draining ?? [])].filter(id => this.canResumeAfterUpgrade(id));
  }

  cancelUpgrade() {
    const interrupted = this.collectUpgradeWaves();
    this.draining = undefined;
    this.libraryReads = new AbortController();
    this.notifyWaveWakeups();
    return interrupted;
  }

  canResumeAfterUpgrade(waveId: string) {
    const wave = this.store.getWave(waveId);
    if (!wave || wave.cancelledByUser || wave.status !== 'running' || this.store.goalControl(waveId).paused) return false;
    if (this.models.holds.some(h => h.waveId === waveId)) return false;
    const tasks = this.store.listTasks({ waveId });
    if (tasks.some(t => ['needs_reconciliation', 'awaiting_human'].includes(t.status))) return false;
    return this.waveTracker.evaluateWaveSummary(waveId).status === 'running';
  }

  runWave(waveId: string, options: RunWaveOptions = {}): Promise<WaveRunSummary> {
    const existing = this.activeWaveRuns.get(waveId);
    if (existing) {
      return existing.promise;
    }
    // A Chief turn already in flight can hand off a new Wave during the drain.
    this.draining?.add(waveId);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const promise = this.runWaveInternal(waveId, { ...options, signal }).then(async summary => {
      if (summary.status === 'succeeded' || summary.status === 'partial_success') await this.parallel.cleanup(waveId);
      if (['succeeded','partial_success','failed','cancelled'].includes(summary.status))
        this.store.setSetting('kb.input:'+waveId,undefined);
      cleanScratch(this.store, waveId);
      this.retireTemporary(waveId);
      const hold=this.store.goalControl(waveId);
      if (hold.paused && hold.notify) {
        const goal=goalStatus(this,waveId)[0]!;
        if (!goal.running.length) this.store.transaction(()=>{
          this.store.setSetting('goalControl:'+waveId,{...hold,notify:false});
          this.store.appendEvent('wave.control_report',{waveId,agentId:'chief',text:describeGoal(goal)});
        });
      }
      return summary;
    }).finally(() => {
      if (this.activeWaveRuns.get(waveId)?.promise === promise) {
        this.parallel.release(waveId);
        this.activeWaveRuns.delete(waveId);
        for (const [id,log] of this.checkLogs) if (log.waveId===waveId) this.checkLogs.delete(id);
      }
    });
    this.activeWaveRuns.set(waveId, { promise, controller });
    return promise;
  }


  private async runWaveInternal(waveId: string, options: RunWaveOptions) {
    if (!this.booted) this.boot();
    return this.waveDriver().run(waveId, options);
  }

  private waveDriver() {
    return new WaveDriver({
      host: this, sessions: this.sessions, agentBindings: this.agentBindings, lockManager: this.lockManager,
      cancellingWaves: this.cancellingWaves, draining: () => !!this.draining || this.shuttingDown,
      notifyWaveWakeups: () => this.notifyWaveWakeups(),
      waitForWaveWakeup: (ms, signal) => this.waitForWaveWakeup(ms, signal),
      getLiveExecutionPromisesForWave: id => this.getLiveExecutionPromisesForWave(id),
      isProjectPausedOrArchived: id => this.isProjectPausedOrArchived(id),
      resolveEffectiveTargetDir: task => this.resolveEffectiveTargetDir(task),
    });
  }

  dispatchTaskAttempt(taskId: string, input: Parameters<TurnDispatcher['dispatchTaskAttempt']>[1]) {
    return this.dispatch.dispatchTaskAttempt(taskId, input);
  }

  startRetry(taskId: string) {
    return this.dispatch.startRetry(taskId);
  }

  dispatchCoordinationTurn(agentId: string, input: Parameters<TurnDispatcher['dispatchCoordinationTurn']>[1]) {
    return this.dispatch.dispatchCoordinationTurn(agentId, input);
  }

  /** The only explicit handoff is proof for a pending integration commit. */
  submitArtifact(caller: AgentPrincipal, commandId: string,
    input: Omit<Parameters<WorkspaceStateStore['createArtifact']>[0], 'artifactId'>,
  ): { readonly replayed: boolean; readonly artifact: Artifact } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'artifact.submit', input, () => {
      const task = required(this.store.getTask(input.taskId), 'Task', input.taskId);
      if (verified.agentId !== task.assignee || (verified.role !== 'chief' && task.projectId !== verified.projectId)) {
        throw new PolicyForbiddenError('Only the assigned project member can submit the task deliverable');
      }
      const attempt = this.store.getAttempt(input.attemptId);
      if (!attempt || attempt.taskId !== task.taskId) {
        throw new EntityNotFoundError('Attempt', input.attemptId);
      }
      if (attempt.taskRevision !== task.revision) conflict('STALE_ATTEMPT_REVISION',
        `Attempt "${attempt.attemptId}" (rev=${attempt.taskRevision}) cannot submit artifact for task "${task.taskId}" (rev=${task.revision})`);
      if (!this.parallel.state(task.taskId)?.verify || task.status!=='running' ||
          this.getActiveExecutionContextForAgent(task.assignee)?.attemptId!==input.attemptId)
        deny('只接收当前合并验证轮的证据');
      assertIntegrationVersion(this.store,task,input.versionRef);
      if (!input.versionRef.trim() || (input.evidence?.length ?? 0) > 8000)
        invalid('INVALID_DELIVERY', 'A version and at most 8000 characters of evidence are required');
      const evidence = this.parallel.evidence(task, input);
      const artifact = this.store.createArtifact({ ...input, evidence });
      return artifact;
    });
    return { replayed, artifact: result };
  }

  private async handleToolApproval(
    hostSessionId: string, attemptId: string, binding: AgentRuntimeBinding,
    event: Extract<AgoraEvent, { type: 'approval.requested' }>, files: string[] = [],
  ) {
    this.scheduler.touchResidentSession(hostSessionId, { hasPendingApproval: true });
    const automatic = (binding.permissionMode ?? this.config.runtime.defaultPermissionMode) === 'yolo';
    const session = this.sessions.boundSessions.get(hostSessionId);
    // In yolo the engine's explicit command gets the same per-call consent in every role.
    // Keep the separate file-tool boundary and require a real command, not just a title.
    const command = (event.kind === 'command' || event.kind === 'other') && !!event.command?.trim();
    const missing = !command && (event.command !== undefined ||
      (event.kind === 'command' && !/^(?:Run mcp_|MCP Tool )/.test(event.summary)));
    const readOnlyReview = automatic && !!session?.readOnlySession && (event.kind === 'file_change' || missing);
    const ask = !automatic || readOnlyReview;
    const approval = this.approvalHub.recordNativeToolApproval({
      attemptId, hostSessionId, nativeRef: event.ref,
      // The user decides about what will run, not about the title that the engine gave it.
      summary: (readOnlyReview ? '只读会话申请在沙箱外执行 · ' : '') +
        (ask || event.outsideSandbox || (session?.readOnlySession && command)
          ? approvalText(event, files, hostSessionId.slice(this.workspaceId.length + 1)) : event.summary),
      options: event.options, timeoutMs: this.approvalTimeoutMs,
    });
    // Nobody answered the last question of this turn in time. Do not let every further one wait as well.
    const unattended = ask && this.store.listApprovals({ decisionState: 'expired' }).some(a => a.attemptId === attemptId);
    if (ask && !unattended) return;
    // Prefer per-operation consent. Do not persist a grant into the engine's personal profile.
    const decision = unattended ? 'deny' as const : (nativeAllowOptions(event.options) ?? ['allow_once'] as const)[0];
    if (!decision) return;
    try {
      await this.decideApproval(formatUserActorKey('auto'), 'auto-' + approval.approvalId, {
        approvalId: approval.approvalId, decision,
      });
    } catch (err) {
      // A concurrent human decision wins. A rejected option remains available to the user.
      if (!(err instanceof AgoraCoreError) ||
          (err.code !== 'UNMATCHED_APPROVAL_OPTION' && this.store.getApproval(approval.approvalId)?.decisionState === 'pending')) throw err;
    }
  }

  async decideApproval(
    actorKey: ActorKey,
    commandId: string,
    input: { readonly approvalId: string; readonly decision: Parameters<ApprovalHub['decideApproval']>[2]['decision'] },
  ) {
    const res = await this.approvalHub.decideApproval(
      actorKey,
      commandId,
      input,
      async (hostSessionId, ref, decision) => {
        const bound = this.sessions.boundSessions.get(hostSessionId);
        if (!bound) return 'stale';
        return bound.provider.respondApproval(hostSessionId, ref, decision);
      },
    );
    if (res.approval.targetKind === 'native_tool') this.approvalSettled(input.approvalId);
    return res;
  }

  /** A session that waits for a decision is not hibernated. */
  private approvalSettled(approvalId: string) {
    const host = this.store.getApproval(approvalId)?.hostSessionId;
    if (host) this.scheduler.touchResidentSession(host, {
      hasPendingApproval: this.store.listApprovals({ decisionState: 'pending' }).some(a => a.hostSessionId === host),
    });
  }

  async answerUserInput(
    actorKey: ActorKey,
    commandId: string,
    input: { readonly inputId: string; readonly answers: Record<string, string[]> },
  ) {
    const res = await this.approvalHub.submitUserInputAnswer(actorKey, commandId, input, {
      policy: this.userInputPolicy,
      isOriginTurnStillRunning: (attemptId) =>
        this.sessions.runningAttempts.has(attemptId) ||
        this.sessions.activeTaskExecutions.has(attemptId) ||
        this.sessions.activeCoordinationExecutions.has(attemptId.replace(/^coord:/, '')),
      deliverInTurn: async (hostSessionId, ref, answers) => {
        const bound = this.sessions.boundSessions.get(hostSessionId);
        if (!bound || !bound.provider.respondUserInput) return 'stale';
        return bound.provider.respondUserInput(hostSessionId, ref, answers);
      },
    });
    if (res.action === 'trigger_single_resume') {
      this.waitGroupEngine.onHumanBlockResolved(res.record.taskId);
      this.notifyWaveWakeups();
    }
    return res;
  }

  async sweepTimeouts(now = this.clock.now()): Promise<{
    readonly expiredApprovals: string[];
    readonly expiredUserInputs: string[];
  }> {
    const expiredApprovals = await this.approvalHub.sweepExpiredApprovals(now, async (hostSessionId, ref, decision) => {
      const bound = this.sessions.boundSessions.get(hostSessionId);
      if (!bound) return 'stale';
      return bound.provider.respondApproval(hostSessionId, ref, decision);
    });
    for (const approvalId of expiredApprovals) this.approvalSettled(approvalId);
    const expiredUserInputs = this.approvalHub.sweepExpiredUserInputs(now);
    if (expiredApprovals.length > 0 || expiredUserInputs.length > 0) {
      this.notifyWaveWakeups();
    }
    this.scheduleNextTimeoutSweep();
    return {
      expiredApprovals,
      expiredUserInputs,
    };
  }


  private markCancelled(task: StoredTask, active: ActiveTaskExecution[], wholeWave: boolean) {
    const { taskId, status } = task;
    if (active.length) {
      for (const exec of active) this.store.updateAttemptStatus(exec.attemptId, 'cancelling');
    } else if (!wholeWave || !['succeeded', 'cancelled', 'needs_reconciliation'].includes(status)) {
      this.store.updateTask(taskId, { status: 'cancelled', bumpRevision: true });
    }
    for (const group of this.store.listWaitGroups({ taskId, status: 'collecting' })) {
      this.store.updateWaitGroup(group.waitGroupId, { status: 'cancelled', unreachableReason: 'cancelled' });
    }
    for (const intent of this.store.listResumeIntents('queued')) {
      if (intent.taskId === taskId) this.store.cancelResumeIntent(intent.intentId);
    }
  }

  // Cancel only after the command commits. A replay or conflicting receipt must not signal a live turn.
  cancelTask(actorKey: ActorKey, commandId: string, taskId: string): { readonly replayed: boolean; readonly cancelled: boolean } {
    const activeForTask = [...this.sessions.activeTaskExecutions.values()].filter((e) => e.taskId === taskId);

    const { replayed, result } = command(this.store, actorKey, commandId, 'task.cancel', { taskId }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      this.markCancelled(task, activeForTask, false);
      for (const ui of this.store.listUserInputs({ taskId, status: 'pending' })) {
        this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
      }
      return true;
    });
    if (!replayed) this.sessions.cancel(taskId, this.cancellingTasks, activeForTask);
    return { replayed, cancelled: result };
  }

  cancelWave(actorKey: ActorKey, commandId: string, waveId: string): { readonly replayed: boolean; readonly summary: WaveRunSummary } {
    const executions = this.sessions.executions(waveId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'wave.cancel', { waveId }, () => {
      required(this.store.getWave(waveId), 'Wave', waveId);
      this.store.updateWave(waveId, { cancelledByUser: true });
      this.store.setSetting('kb.input:'+waveId,undefined);
      const tasks = this.store.listTasks({ waveId });
      const waveTaskIds = new Set(tasks.map(t => t.taskId));
      for (const task of tasks) {
        const active = executions.filter((e): e is ActiveTaskExecution => 'taskId' in e && e.taskId === task.taskId);
        this.markCancelled(task, active, true);
      }
      for (const ui of this.store.listUserInputs({ status: 'pending' })) {
        if (waveTaskIds.has(ui.taskId) || ui.waveId === waveId) {
          this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
        }
      }
      return this.waveTracker.evaluateWaveSummary(waveId);
    });
    if (!replayed) {
      this.activeWaveRuns.get(waveId)?.controller.abort();
      this.sessions.cancel(waveId, this.cancellingWaves, executions);
    }
    this.retireTemporary(waveId);
    return { replayed, summary: result };
  }

  async waitForWaveCancellation(waveId: string): Promise<WaveRunSummary> {
    const pending = this.getLiveExecutionPromisesForWave(waveId);
    if (pending.length) await Promise.allSettled(pending);
    const summary = this.waveTracker.evaluateWaveSummary(waveId);
    this.retireTemporary(waveId);
    return summary;
  }

  async shutdown(): Promise<void> {
    this.libraryReads.abort();
    this.shuttingDown = true;
    // From here nothing new starts: no turn, merge or commit. Git work under way is waited for below.
    void this.worktreeManager.stop();
    this.sessions.stop();
    this.parallel.stopChecks();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.notifyWaveWakeups();
    await this.closeSessions();
    // Turns ended by closing their sessions record how they ended. A turn that has ended in its engine is settling: it
    // saves its private copy and records its delivery, which is waited for. An engine that does not let go is not
    // waited for long.
    const turns = new Set<{ readonly settledPromise: Promise<unknown>; readonly settling?: boolean }>(
      [...this.sessions.activeTaskExecutions.values(), ...this.sessions.activeCoordinationExecutions.values()]);
    const settled = Promise.all([...turns].map((exec) => exec.settledPromise.then(() => turns.delete(exec), () => turns.delete(exec))));
    // A turn that is settling is waited for up to the time limit of a long Git command, with a minute to spare.
    const until = Date.now() + this.turnWaitOnStop, longest = Date.now() + 11 * 60_000;
    while (turns.size && Date.now() < longest && (Date.now() < until || [...turns].some((exec) => exec.settling)))
      await Promise.race([settled, new Promise((done) => setTimeout(done, 100).unref())]);
    // A session that opened meanwhile is closed as well.
    await this.closeSessions();
    // Git merges, commits and removes copies beside the Daemon. Stopped halfway, a merge would need a person to
    // reconcile it, so the store stays open until Git has finished. Nothing starts after this.
    await this.worktreeManager.stop(true);
    // Goals notice the stop at their next step, and record where they stopped before the store closes.
    const runs = [...this.activeWaveRuns.values()].map((run) => run.promise.then(() => undefined, () => undefined));
    if (runs.length) await Promise.race([Promise.all(runs), new Promise((done) => setTimeout(done, 5_000).unref())]);
    this.store.close();
    if (this.ephemeralWorktreeDir) {
      rmSync(this.ephemeralWorktreeDir, { recursive: true, force: true });
    }
  }


  private async closeSessions() {
    for (const [hostSessionId, bound] of [...this.sessions.boundSessions.entries()]) {
      this.sessions.boundSessions.delete(hostSessionId);
      this.scheduler.unregisterResidentSession(hostSessionId);
      await bound.provider.closeSession(hostSessionId).catch(logFailure('session', '停止时没能关闭会话'));
    }
  }

  /** The Git process of an interrupted commit can still run, waiting for a signing key, say. It holds the index until then. */
  private settleCommits(wait: number) {
    if (this.shuttingDown || !this.worktreeManager.releaseInterruptedCommits()) return;
    setTimeout(() => this.settleCommits(Math.min(30_000, wait * 2)), wait).unref();
  }

  private armTimer(kind: 'deadline' | 'hibernate' | 'prune', due: number | null, run: () => Promise<unknown>) {
    const previous = this.timers.get(kind);
    if (previous && due !== null && previous.due <= due) return;
    clearTimeout(previous?.timer);
    this.timers.delete(kind);
    if (due === null) return;
    const timer = setTimeout(() => {
      this.timers.delete(kind);
      if (!this.shuttingDown) void run().catch(logFailure('timer', { deadline: '检查超时任务失败', hibernate: '休眠空闲成员失败',
        prune: '清理过程记录失败' }[kind], 'error'));
    }, Math.max(kind === 'deadline' ? 0 : 5, due - this.clock.now()));
    this.timers.set(kind, { timer: timer.unref(), due });
  }

  /**
   * Removes the step records of tasks that ended over two weeks ago (STEP_EVENTS), a window at a time while nothing
   * runs. Stops as soon as work starts, to go on later.
   */
  async pruneStepRecords(now = this.clock.now()): Promise<{ removed: number; done: boolean }> {
    const before = now - STEP_RECORDS_KEPT_MS, end = this.store.lastSeqBefore(before);
    // From the newest window down: a turn ends after its steps, so its end is known by the time they come.
    const ended = new Set<string>();
    let removed = 0;
    for (let upTo = end; upTo > 0; upTo -= 2000) {
      if (this.shuttingDown || this.upgradeBusy) return { removed, done: false };
      removed += this.store.pruneStepWindow(before, Math.max(0, upTo - 2000), upTo, ended);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { removed, done: true };
  }

  private schedulePrune(delay: number) {
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    this.armTimer('prune', this.clock.now() + delay, async () => {
      let done = false;
      try {
        const result = await this.pruneStepRecords();
        done = result.done;
        if (result.removed) log('info', 'retention', '清理了 ' + result.removed + ' 条两周前结束的任务的过程记录');
      } finally {
        // Busy now, or a failure that the timer logs: later again, either way.
        this.schedulePrune(done ? 6 * 3_600_000 : 10 * 60_000);
      }
    });
  }

  private scheduleNextHibernateSweep() {
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    const idle = this.config.runtime.idleHibernateSec * 1000;
    this.armTimer('hibernate', idle <= 0 ? null : this.scheduler.getNextIdleHibernateAt(idle), () => this.hibernateIdleWorkers());
  }

  private scheduleNextTimeoutSweep() {
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    let due;
    try {
      due = this.store.getNextDeadlineAt();
    } catch {
      return;
    }
    this.armTimer('deadline', due, () => this.sweepTimeouts());
  }

  notifyWaveWakeups(): void {
    for (const resolve of [...this.waveWakeupResolvers]) {
      this.waveWakeupResolvers.delete(resolve);
      resolve();
    }
  }

  private waitForWaveWakeup(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waveWakeupResolvers.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      this.waveWakeupResolvers.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      const timer = Number.isFinite(maxWaitMs) ? setTimeout(finish, maxWaitMs) : undefined;
      timer?.unref();
    });
  }

  private getLiveExecutionPromisesForWave(waveId: string): Promise<void>[] {
    return this.sessions.executions(waveId).map(e => e.settledPromise);
  }

  isReadOnlyTask(task: StoredTask) {
    return !!task.readOnly || (this.agentBindings.get(task.assignee)?.permissionMode ??
      this.config.runtime.defaultPermissionMode) !== 'yolo';
  }

  private resolveEffectiveTargetDir(task: StoredTask, principal?: AgentPrincipal | null): string | null {
    if (task.repoWrite === false || this.isReadOnlyTask(task)) return null;
    if (task.targetDir) return task.targetDir;
    const resolvedPrincipal = principal ?? this.store.getPrincipal(task.assignee);
    return resolvedPrincipal ? writeRoot(this.store, resolvedPrincipal, task) : null;
  }

  private isProjectPausedOrArchived(projectId: string | null) {
    if (!projectId) return null;
    const project = this.store.getProject(projectId);
    if (!project) return null;
    return project.status === 'paused' || project.status === 'archived' ? project : null;
  }

}

/** What a person needs to decide: who asks, what will run, and the engine's own words beside it. */
function approvalText(event: Extract<AgoraEvent, { type: 'approval.requested' }>, files: string[], agentId: string): string {
  const title = event.summary.trim();
  // The command itself comes first, always: a title may quote it inside something else, such as `echo "rm -rf ~" >> notes`.
  const main = event.command?.trim() || title;
  const shown = files.slice(0, 12).join('、') + (files.length > 12 ? ' 等 ' + files.length + ' 个文件' : '');
  const clip = (text: string, size: number) => text.length > size ? text.slice(0, size - 1) + '…' : text;
  // The command is shown whole: what runs is what is decided. The engine's own words are kept short.
  return [(agentId ? agentId + ' · ' : '') + main,
    event.outsideSandbox && '执行范围 沙箱外，使用本机账号权限',
    main !== title && title !== 'Run command: ' + main && '说明 ' + clip(title, 400),
    event.cwd && !title.includes(event.cwd) && '目录 ' + clip(event.cwd, 400),
    event.reason && event.reason !== title && '理由 ' + clip(event.reason, 800),
    files.length && '文件 ' + clip(shown, 1200),
  ].filter(Boolean).join('\n');
}
