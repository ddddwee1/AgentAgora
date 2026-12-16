import { command } from './store/command.js';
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
import { formatAgentActorKey, formatUserActorKey, nativeAllowOptions, parseAgoraConfig } from '@agora/protocol';
import { ApprovalHub, type UserInputPolicy } from './approvals/approval-hub.js';
import { type Clock, SystemClock } from './clock.js';
import type { CommonsCoordinator } from './commons/commons-coordinator.js';
import { WorkspaceLibrary } from './commons/workspace-library.js';
import { KnowledgeService } from './commons/knowledge-service.js';
import { ProjectToolVault } from './commons/l1-tool-vault.js';
import { ProjectKnowledgeVault } from './commons/l1-vault.js';
import { ToolService } from './commons/tool-service.js';
import { AgoraCoreError, AlreadyDecidedError, EntityNotFoundError, PolicyForbiddenError, StaleGenerationError } from './errors.js';
import { DirectoryWriteLockManager } from './locks/directory-write-lock.js';
import { canWriteTask, writeRoot } from './runtime/trust.js';
import { runCheck } from './runtime/checks.js';
import { requireModel, requestedModel } from './org/staffing.js';
import { OrgEvolutionService } from './org/evolution.js';
import { readConfig, fingerprint } from './org/config-file.js';
import { TeamConfiguration } from './org/team.js';
import { MemberModels, resolveModel, type ModelInput } from './org/models.js';
import { TopologyManager } from './org/topology-manager.js';
import { PolicyGate, formatPmDmScope, parsePmDmProjects } from './policy/policy-gate.js';
import { CollaborationPresetService } from './presets/collaboration-presets.js';
import {
  activatePlanApprovalGate,
  getPlanApprovalGate,
  invalidatePlanApprovalGateOnPlanRevision,
  recordPlanGateDecision,
  verifyPlanGateApproval,
} from './presets/plan-approval-gate.js';
import { ReconciliationManager, isReconciliationCompletedEvent } from './reconcile/reconciliation-manager.js';
import { ThreePoolScheduler } from './scheduler/three-pool-scheduler.js';
import { WaveBudgetTracker } from './scheduler/wave-budget.js';
import { type InboxDeliveryRecord, type InboxDeliveryStatus, type StoredTask, WorkspaceStateStore } from './store/state-store.js';
import { WaitGroupEngine } from './waitgroup/waitgroup-engine.js';
import { ParallelWorktrees } from './worktree/parallel-worktrees.js';
import {
  getMergeReacceptanceObligations,
  markMergeReacceptanceRejected,
  reconcileMergeReacceptanceOnAcceptance,
  validateCandidateAgainstMergeObligations,
} from './worktree/reacceptance.js';
import { WorktreeManager } from './worktree/worktree-manager.js';
import type { AgentRuntimeBinding } from './org/runtime.js';
import { SessionRegistry, type ActiveTaskExecution } from './runtime/sessions.js';
import type { OrchestratorSubscriber } from './runtime/turn-stream.js';
import { WaveDriver, assertArtifactReviewerIndependent, checkArtifactReviewEligibility } from './runtime/waves.js';
import { TurnDispatcher } from './runtime/dispatch.js';
import type { RunWaveOptions } from './runtime/contracts.js';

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
  /** Base directory for project-private L1 knowledge vaults (defaults to `dirname(dbPath)` or ephemeral dir for `:memory:`). */
  readonly vaultBaseDir?: string;
  /** Optional Daemon-shared L2 CommonsCoordinator (can also be attached via `attachCommonsCoordinator`). */
  readonly commonsCoordinator?: CommonsCoordinator;
  /** Optional factory providing default role-scoped MCP servers whenever a session opens without explicit `binding.mcpServers`. */
  readonly defaultMcpServersFactory?: (principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[];
}

const DEFAULT_NATIVE_APPROVAL_TIMEOUT_MS = 300_000;

export class AgoraOrchestrator {
  readonly workspaceId: string;
  private effectiveConfig: ResolvedAgoraConfig;
  get config() { return this.effectiveConfig; }
  readonly evolution = new OrgEvolutionService(this);
  readonly library = new WorkspaceLibrary(this);
  readonly team = new TeamConfiguration(this);
  private talkingToUser = false;
  readonly clock: Clock;
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly lockManager: DirectoryWriteLockManager;
  readonly waitGroupEngine: WaitGroupEngine;
  readonly approvalHub: ApprovalHub;
  readonly reconciliationManager: ReconciliationManager;
  readonly budgetTracker: WaveBudgetTracker;
  readonly scheduler: ThreePoolScheduler;
  readonly topologyManager: TopologyManager;
  readonly l1Vault: ProjectKnowledgeVault;
  readonly l1ToolVault: ProjectToolVault;
  readonly knowledgeService: KnowledgeService;
  readonly toolService: ToolService;
  readonly worktreeManager: WorktreeManager;
  readonly parallel: ParallelWorktrees;
  readonly presetService: CollaborationPresetService;

  private readonly providers = new Map<EngineKind, AgentSessionProvider>();
  private readonly agentBindings = new Map<string, AgentRuntimeBinding>();
  readonly models = new MemberModels(this, this.agentBindings);
  private conversation?: { agentId: string; waveId: string; goal: string };
  private readonly dispatch: TurnDispatcher;
  private readonly sessions = new SessionRegistry(this, () => this.notifyWaveWakeups());
  private draining?: Set<string>;
  private readonly activeWaveRuns = new Map<string, Promise<WaveRunSummary>>();
  private readonly waveWakeupResolvers = new Set<() => void>();
  private readonly cancellingWaves = new Set<string>();
  private readonly cancellingTasks = new Set<string>();
  private readonly subscribers = new Set<OrchestratorSubscriber>();
  private readonly userInputPolicy: UserInputPolicy;
  private readonly approvalTimeoutMs: number | null;
  private readonly ephemeralVaultDir: string | null;
  private commonsCoordinator: CommonsCoordinator | null;
  private loadCommons?: () => CommonsCoordinator | null;
  private readonly timers = new Map<'hibernate' | 'deadline', { timer: NodeJS.Timeout; due: number }>();
  private shuttingDown = false;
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
          } catch {
            // Isolate individual subscriber exceptions so committed events still reach all listeners & hooks.
          }
        }
        if (
          ['worktree.removed', 'worktree.abandoned', 'worktree.merged', 'worktree.operation_reconciled'].includes(ev.eventType) ||
          isReconciliationCompletedEvent(ev.eventType)
        ) {
          queueMicrotask(() => { if (!this.shuttingDown) this.retireTemporary(); });
        }
        if (ev.eventType === 'worktree.operation_reconciled') {
          const taskId = typeof ev.payload.taskId === 'string' ? ev.payload.taskId : null;
          if (taskId) {
            queueMicrotask(() => {
              if (!this.shuttingDown) {
                try {
                  this.waitGroupEngine.onHumanBlockResolved(taskId);
                } catch {
                  // Best-effort post-reconciliation WaitGroup re-evaluation.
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
    this.effectiveConfig = options.config ?? this.store.getSetting<ResolvedAgoraConfig>('config') ?? parseAgoraConfig({});
    this.policyGate = new PolicyGate(this.store);
    this.lockManager = new DirectoryWriteLockManager(this.store, this.clock);
    this.lockManager.onUnlocked(() => this.notifyWaveWakeups());
    this.waitGroupEngine = new WaitGroupEngine({
      store: this.store,
      policyGate: this.policyGate,
      clock: this.clock,
      maxPendingWaitGroups: this.config.runtime.maxPendingWaitGroups,
    });
    this.approvalHub = new ApprovalHub(this.store, this.clock);
    this.reconciliationManager = new ReconciliationManager(this.store, this.lockManager, {
      probeExecutionStopEvidence: (intent) => this.sessions.probeIntentStopEvidence(intent),
      requestExecutionStopAsync: (intent) => this.sessions.requestIntentStopAsync(intent),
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
    this.budgetTracker = new WaveBudgetTracker(this.store, this.clock, {
      hasLiveWaveExecution: (waveId) => this.hasLiveExecutionsForWave(waveId),
      isWorktreeOperationActive: (intentId) => this.worktreeManager?.isOperationActive(intentId) ?? false,
    });
    this.scheduler = new ThreePoolScheduler({
      workspaceId: options.workspaceId,
      concurrency: this.config.runtime.concurrency,
      maxResidentProcesses: this.config.runtime.maxResidentProcesses,
      clock: this.clock,
    });
    this.scheduler.onCapacityReleased(() => {
      this.notifyWaveWakeups();
      this.scheduleNextHibernateSweep();
    });

    this.commonsCoordinator = options.commonsCoordinator ?? null;
    this.sessions.defaultMcpServersFactory = options.defaultMcpServersFactory ?? null;
    this.ephemeralVaultDir = !options.vaultBaseDir && options.dbPath === ':memory:'
      ? mkdtempSync(join(tmpdir(), 'agora-l1-vault-')) : null;
    const vaultRoot = options.vaultBaseDir || this.ephemeralVaultDir || dirname(options.dbPath);
    this.l1Vault = new ProjectKnowledgeVault(vaultRoot);
    this.l1ToolVault = new ProjectToolVault(vaultRoot);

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

    const promotion = {
      store: this.store, policyGate: this.policyGate, approvalHub: this.approvalHub,
      approvalTimeoutMs: this.approvalTimeoutMs, clock: this.clock, getCommonsCoordinator: () => this.getCommonsCoordinator(),
    };
    this.knowledgeService = new KnowledgeService({
      ...promotion, l1Vault: this.l1Vault, kbPromotionPolicy: this.config.commons.kbPromotionPolicy,
    });
    this.toolService = new ToolService({
      ...promotion, l1ToolVault: this.l1ToolVault, toolPromotionPolicy: this.config.commons.toolPromotionPolicy,
      defaultPermissionMode: this.config.runtime.defaultPermissionMode,
      getCallerPermissionMode: (agentId) => this.agentBindings.get(agentId)?.permissionMode ?? this.config.runtime.defaultPermissionMode,
      getExecutionRoot: (agentId) => {
        for (const exec of this.sessions.activeTaskExecutions.values()) {
          if (exec.agentId === agentId && exec.turnDispatched) return exec.targetDir;
        }
        return null;
      },
    });

    this.worktreeManager = new WorktreeManager({
      store: this.store,
      policyGate: this.policyGate,
      lockManager: this.lockManager,
      worktreeBaseDir: vaultRoot,
      clock: this.clock,
    });

    this.parallel = new ParallelWorktrees(this);
    this.dispatch = new TurnDispatcher(this, {
      sessions: this.sessions, cancellingWaves: this.cancellingWaves, cancellingTasks: this.cancellingTasks,
      agentBindings: this.agentBindings, subscribers: this.subscribers, userInputPolicy: this.userInputPolicy,
      ensureReady: () => {
        if (!this.booted) this.boot();
        if (this.draining) conflict('UPGRADING', '升级期间暂停新轮次');
      },
      isProjectPausedOrArchived: id => this.isProjectPausedOrArchived(id),
      resolveEffectiveTargetDir: (task, member) => this.resolveEffectiveTargetDir(task, member),
      leasePendingInstructions: (params) => this.leasePendingInstructions(params),
      handleToolApproval: (...args) => this.handleToolApproval(...args),
    });
    this.presetService = new CollaborationPresetService({
      store: this.store,
      policyGate: this.policyGate,
      budgetTracker: this.budgetTracker,
      waitGroupEngine: this.waitGroupEngine,
      approvalHub: this.approvalHub,
      worktreeManager: this.worktreeManager,
    });

    for (const [kind, provider] of Object.entries(options.providers)) {
      if (provider) this.providers.set(kind as EngineKind, provider);
    }
  }

  attachCommonsCoordinator(coordinator: CommonsCoordinator | (() => CommonsCoordinator | null)): void {
    if (typeof coordinator === 'function') this.loadCommons = coordinator;
    else this.commonsCoordinator = coordinator;
    if (this.booted) {
      this.knowledgeService.reconcilePendingPublishesSync();
      this.toolService.reconcilePendingPublishesSync();
    }
  }

  getCommonsCoordinator(): CommonsCoordinator | null {
    return this.commonsCoordinator ??= this.loadCommons?.() ?? null;
  }

  setDefaultMcpServersFactory(
    factory: ((principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[]) | null,
  ): void {
    this.sessions.defaultMcpServersFactory = factory;
  }

  buildWorkspaceSnapshot(): WorkspaceSnapshot {
    const residentAgentIds = this.scheduler
      .listResidentSessions()
      .filter((s) => !s.workspaceId || s.workspaceId === this.workspaceId)
      .map((s) => s.agentId);
    const scheduler = this.scheduler.getStatusSnapshot(this.store);
    return { ...this.store.buildSnapshot(scheduler, residentAgentIds), activeReorg: this.evolution.summary(), models: this.models.list(), profiles: this.models.profiles() };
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
    this.budgetTracker.recoverIntervalsOnStartup();

    // 5. Sweep expired user_inputs & open WaitGroups, recover orphaned/queued resume_intents, and reconcile L2 KB publishes
    this.approvalHub.sweepExpiredUserInputs(this.clock.now());
    const { queuedResumeIntents } = this.waitGroupEngine.recoverOnStartup(this.clock.now());
    this.knowledgeService.reconcilePendingPublishesSync();
    this.toolService.reconcilePendingPublishesSync();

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
    const choice = (id: string) => models[id] ?? (workerIds.length === 1 ? requestedModel(wave.goal, this.models.catalogs) : undefined);
    const missing = workerIds.filter(id => {
      const current = this.store.getPrincipal(id);
      if (!current || (!current.active && current.tenure === 'ephemeral' && current.projectId === projectId)) return true;
      if (current.tenure === 'ephemeral' && current.ownerWaveId !== waveId)
        conflict('WORKER_BUSY', '临时成员已绑定其他目标 ' + id);
      if (choice(id)) requireModel(this, current, choice(id));
      if (current.role !== 'worker' || current.projectId !== projectId || !current.active)
        conflict('WORKER_ID_CONFLICT', `Worker ID "${id}" is already in use or retired`);
      return false;
    });
    if (!missing.length) return;
    if (wave.status !== 'running' || wave.cancelledByUser || this.cancellingWaves.has(waveId))
      conflict('WAVE_INACTIVE', 'Worker creation requires a running wave');
    this.budgetTracker.assertCanSpawnNewWork(waveId);
    this.store.transaction(() => {
      for (const agentId of missing) {
        this.topologyManager.createWorker(owner, `requested-worker:${randomUUID()}`, { ...choice(agentId), agentId, projectId, ownerWaveId: waveId });
      }
    });
  }

  retireTemporary(waveId?: string) {
    const { store } = this;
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
        store.setSetting('inbox:' + member.agentId, undefined);
        store.appendEvent('org.worker_auto_retired', { agentId: member.agentId, ownerWaveId: owner });
        store.onAfterCommit(() => { void this.closeMember(member.agentId).catch(() => {}); });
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
      store.listPrincipals().filter(p => p.projectId === 'main').length === 1 &&
      !this.isAgentBusy('main/pm') && !this.agentBindings.get('main/pm')?.userSelected &&
      !store.listTasks({ projectId: 'main' }).length && !store.getSessionCheckpoint(this.workspaceId + ':main/pm') &&
      !store.listChannelMessages('project:main', 1).length && !store.getSetting('inbox:main/pm') &&
      !store.listInboxDeliveries({ recipientAgentId: 'main/pm' }).length;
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
    if (replaceDefault && this.pristineMain()) {
      this.store.discardUnusedMain();
      this.store.onAfterCommit(() => this.agentBindings.delete('main/pm'));
    }
    if (replaceDefault || next.projects.main) this.store.setSetting('implicitMain', false);
  }

  delegationGoal(id: unknown) {
    return this.conversation?.goal ?? this.store.getWave(String(id))?.goal ?? '';
  }

  memberWave(agentId: string) {
    return this.getActiveExecutionContextForAgent(agentId)?.waveId ??
      [...this.sessions.activeCoordinationExecutions.values()].find(e => e.agentId === agentId)?.waveId;
  }

  get userConversationActive() {
    return this.talkingToUser || [...this.sessions.activeTaskExecutions.values()].some(e =>
      e.turnDispatched && this.store.getSetting('interactive:' + e.taskId) === true);
  }

  async converse(agentId: string, goal: string, interactive: boolean) {
    if (this.conversation || this.isAgentBusy(agentId)) conflict('SESSION_BUSY', 'Chief is busy');
    const waveId = 'wave-' + randomUUID().slice(0, 8);
    const projects = this.team.routing();
    const action = interactive
      ? '讨论时直接回答。用户要求单独审查、互审或第二意见时优先直接用 agora_handoff(consult) 邀请审阅者，项目开发用 delegate，使用 waveId=' + waveId + '。'
      : '仅讨论或配置，不派发执行任务。';
    this.talkingToUser = true;
    if (interactive) this.conversation = { agentId, goal, waveId };
    try {
      const result = await this.dispatchCoordinationTurn(agentId, {
        scopes: ['root', 'council'],
        prompt: '[CHAT] ' + action + ' Projects=' + JSON.stringify(projects) + '\n' + goal,
      });
      return { ...result, waveId: this.store.getWave(waveId)?.waveId };
    } finally {
      this.conversation = undefined;
      this.talkingToUser = false;
      this.store.setSetting('planning:' + waveId, undefined);
    }
  }

  /** Called inside the first delegation transaction. Discussion alone never persists a Wave. */
  delegationWave(principal: AgentPrincipal, requested: unknown): string {
    const pending = this.conversation;
    if (!pending || principal.agentId !== pending.agentId) {
      const active = this.getActiveExecutionContextForAgent(principal.agentId);
      if (active && requested && requested !== active.waveId) throw new PolicyForbiddenError('Use the current task waveId');
      return active?.waveId ?? String(requested);
    }
    if (requested && requested !== pending.waveId) throw new PolicyForbiddenError('Use the current conversation waveId');
    if (!this.store.getWave(pending.waveId)) {
      this.store.createWave({ waveId: pending.waveId, goal: pending.goal, budget: this.config.runtime.waveBudget });
      this.store.setSetting('planning:' + pending.waveId, true);
      this.budgetTracker.consumeTurnOrThrow(pending.waveId);
    }
    return pending.waveId;
  }

  private canPrincipalReceiveScope(principal: AgentPrincipal, scope: string): boolean {
    if (principal.allowedScopes.includes(scope)) return true;
    if (principal.role === 'pm' && principal.projectId) {
      const pair = parsePmDmProjects(scope);
      if (
        pair &&
        pair[0] !== pair[1] &&
        formatPmDmScope(pair[0], pair[1]) === scope &&
        (pair[0] === principal.projectId || pair[1] === principal.projectId)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Unified transactional channel send entry (used by MCP `agora_send` and operator `intervene`).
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
        effectiveCaller = this.policyGate.assertPrincipalActive(effectiveCaller);
        const current = effectiveCaller.role === 'chief' && params.toAgentId
          ? this.getActiveExecutionContextForAgent(effectiveCaller.agentId) : null;
        const target = current && params.toAgentId && this.store.getPrincipal(params.toAgentId);
        const projectNote = target && target.role === 'worker' &&
          target.projectId === this.store.getTask(current!.taskId)?.projectId &&
          params.scopeId === 'project:' + target.projectId;
        if (!projectNote) this.policyGate.assertCanSendMessage(effectiveCaller, params.scopeId, params.toAgentId);
      }

      const explicitOriginWave =
        typeof params.metadata?.originWaveId === 'string' && params.metadata.originWaveId.trim()
          ? params.metadata.originWaveId.trim()
          : undefined;
      const originWaveId =
        params.scopeId.startsWith('pm-dm:') && effectiveCaller && !explicitOriginWave
          ? this.memberWave(effectiveCaller.agentId)
          : undefined;
      const effectiveMetadata = originWaveId
        ? { ...(params.metadata ?? {}), originWaveId }
        : params.metadata;
      if (!params.toAgentId) {
        if (!effectiveCaller && params.scopeId.startsWith('pm-dm:')) {
          this.policyGate.assertValidPmDmSend(params.scopeId);
        }
        const message = this.store.appendChannelMessage({
          scopeId: params.scopeId,
          fromActor: params.fromActor,
          toActor: null,
          body: params.body,
          ...(effectiveMetadata ? { metadata: effectiveMetadata } : {}),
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
      if (params.scopeId.startsWith('pm-dm:')) {
        this.policyGate.assertValidPmDmSend(params.scopeId, effectiveCaller, recipient);
      }
      this.policyGate.assertCanReadChannel(recipient, params.scopeId);
      const message = this.store.appendChannelMessage({
        scopeId: params.scopeId,
        fromActor: params.fromActor,
        toActor: formatAgentActorKey(recipient.agentId),
        body: params.body,
        ...(effectiveMetadata ? { metadata: effectiveMetadata } : {}),
      });
      const delivery = this.store.enqueueInboxDelivery({
        messageId: message.messageId,
        recipientAgentId: recipient.agentId,
        generation: recipient.generation,
        scope: params.scopeId,
        body: params.body,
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
    const manager = target.role === 'worker' ? this.policyGate.projectCoordinator(target.projectId!)
      : target.role === 'pm' ? this.store.listPrincipals().find(p => p.active && p.role === 'chief') : undefined;
    const body = '[human_override] ' + text;
    const targetScope = target.projectId ? 'project:' + target.projectId : 'root';
    const managerScope = manager ? (manager.role === 'chief' ? 'council' : 'project:' + target.projectId) : undefined;

    // Persist channel message(s) and queued inbox delivery(ies) atomically inside ONE SQLite transaction!
    const created = this.store.transaction(() => {
      const freshTarget = this.store.getPrincipal(agentId);
      if (!freshTarget?.active) invalid('INVALID_MESSAGE', 'Choose an active member and enter a message');
      const sentTarget = this.sendChannelMessage({
        scopeId: targetScope,
        fromActor: actor,
        toAgentId: freshTarget.agentId,
        expectedRecipientGeneration: freshTarget.generation,
        body,
      });
      if (manager && managerScope) {
        const freshManager = this.store.getPrincipal(manager.agentId);
        if (freshManager?.active) {
          const notice = '[human_override to ' + agentId + '] ' + text;
          this.sendChannelMessage({
            scopeId: managerScope,
            fromActor: actor,
            toAgentId: freshManager.agentId,
            expectedRecipientGeneration: freshManager.generation,
            body: notice,
          });
        }
      }
      return { targetMsg: sentTarget.message, targetDelivery: sentTarget.delivery! };
    });

    const exec = [...this.sessions.activeTaskExecutions.values(), ...this.sessions.activeCoordinationExecutions.values()]
      .find(turn => turn.agentId === agentId && turn.turnDispatched);
    let receiptStatus: 'accepted' | 'unknown' | 'next_turn' = 'next_turn';
    let outcomeNote: string | undefined;
    if (exec) {
      const liveTarget = this.store.getPrincipal(agentId);
      const execScopes = exec.scopes ?? (liveTarget?.allowedScopes ?? []);
      const execGen = exec.principalGeneration ?? liveTarget?.generation;
      const canSteer = Boolean(
        liveTarget?.active &&
        liveTarget.generation === created.targetDelivery.generation &&
        execGen === created.targetDelivery.generation &&
        this.canPrincipalReceiveScope(liveTarget, targetScope) &&
        execScopes.includes(targetScope),
      );
      if (canSteer) {
        const steerPendingLease = `steer-pending:${exec.turnId}`;
        const leaseAttemptId =
          'attemptId' in exec && typeof exec.attemptId === 'string' ? exec.attemptId : `coord:${exec.turnId}`;
        const leased = this.store.leaseSpecificInboxDelivery({
          messageId: created.targetDelivery.messageId,
          recipientAgentId: agentId,
          generation: created.targetDelivery.generation,
          scope: targetScope,
          turnLease: steerPendingLease,
          leaseAttemptId,
        });
        if (leased) {
          let steerResult: SteerTurnResult;
          try {
            steerResult = await exec.provider.steerTurn(exec.hostSessionId, exec.turnId, body, {
              awaitDelivery: true,
            });
          } catch (err) {
            steerResult =
              err && typeof err === 'object' && 'code' in err && err.code === 'SESSION_NOT_FOUND'
                ? 'stale'
                : 'unknown';
          }
          const finalDelivery = this.store.transaction(() => {
            if (steerResult === 'stale' || steerResult === 'rejected') {
              // Definitely NOT sent to the active turn -> release back to `queued` (or `unknown` if generation changed)!
              this.store.releaseInboxLeasesForTurn(steerPendingLease, {
                messageId: created.targetDelivery.messageId,
                recipientAgentId: agentId,
              });
              return this.store.getInboxDelivery(created.targetDelivery.messageId, agentId);
            }
            if (steerResult !== 'accepted') {
              // `queued` (no native confirmation) or `unknown` -> NEVER promote onto `exec.turnId` and NEVER confirm on turn completion!
              this.store.promoteInboxDeliveryLease({
                messageId: created.targetDelivery.messageId,
                recipientAgentId: agentId,
                fromTurnLease: steerPendingLease,
                toTurnLease: steerPendingLease,
                nextStatus: 'unknown',
                outcomeNote:
                  steerResult === 'queued'
                    ? 'Live steer queued by provider without native delivery confirmation'
                    : 'Live steer delivery outcome unknown',
              });
              return this.store.getInboxDelivery(created.targetDelivery.messageId, agentId);
            }
            // Strictly natively confirmed (`accepted`) -> bind to turn lifecycle ONLY if turn is still genuinely running & active!
            const turnRow = this.store.getTurnRecord(exec.turnId);
            const stillActiveInSession =
              ('attemptId' in exec && typeof exec.attemptId === 'string'
                ? this.sessions.activeTaskExecutions.get(exec.attemptId) === exec
                : this.sessions.activeCoordinationExecutions.get(exec.turnId) === exec) &&
              this.sessions.isHostSessionOwnedBy(exec.hostSessionId, exec.ownerToken);
            if (turnRow?.terminalStatus === 'running' && stillActiveInSession) {
              this.store.promoteInboxDeliveryLease({
                messageId: created.targetDelivery.messageId,
                recipientAgentId: agentId,
                fromTurnLease: steerPendingLease,
                toTurnLease: exec.turnId,
                nextStatus: 'leased',
              });
            } else if (turnRow?.terminalStatus === 'completed') {
              this.store.promoteInboxDeliveryLease({
                messageId: created.targetDelivery.messageId,
                recipientAgentId: agentId,
                fromTurnLease: steerPendingLease,
                toTurnLease: exec.turnId,
                nextStatus: 'confirmed',
              });
            } else {
              this.store.promoteInboxDeliveryLease({
                messageId: created.targetDelivery.messageId,
                recipientAgentId: agentId,
                fromTurnLease: steerPendingLease,
                toTurnLease: exec.turnId,
                nextStatus: 'unknown',
                outcomeNote: !turnRow
                  ? 'Target turn record missing when late live steer receipt arrived'
                  : turnRow.terminalStatus === 'running'
                    ? 'Target turn exited session before late live steer receipt arrived'
                    : `Turn ended with status "${turnRow.terminalStatus}" during live steer`,
              });
            }
            return this.store.getInboxDelivery(created.targetDelivery.messageId, agentId);
          });
          // Authoritative external receipt strictly mirrors the committed DB delivery state — NEVER the raw provider return value!
          if (finalDelivery?.status === 'leased' || finalDelivery?.status === 'confirmed') {
            receiptStatus = 'accepted';
          } else if (finalDelivery?.status === 'queued') {
            receiptStatus = 'next_turn';
          } else {
            receiptStatus = 'unknown';
            outcomeNote = finalDelivery?.outcomeNote ?? 'Live steer delivery outcome unknown; inspect via inbox list/reconcile';
          }
        }
      }
    }
    return {
      agentId,
      messageId: created.targetMsg.messageId,
      status: receiptStatus,
      ...(receiptStatus === 'unknown' && outcomeNote ? { outcomeNote } : {}),
      managerNotified: manager?.agentId,
    };
  }

  private leasePendingInstructions(params: {
    readonly principal: AgentPrincipal;
    readonly scopes: readonly string[];
    readonly turnId: string;
    readonly attemptId: string;
    readonly waveId?: string;
  }): InboxDeliveryRecord[] {
    const { principal, scopes, turnId, attemptId, waveId } = params;
    const allowed = scopes.filter((scope) => this.canPrincipalReceiveScope(principal, scope));
    if (!allowed.length) return [];
    return this.store.transaction(() => {
      // Seamlessly migrate any legacy `inbox:<agentId>` entries (e.g. reorg onboarding briefs)
      // into durable `inbox_deliveries` so they participate in lease/confirm/rollback semantics.
      const legacyKey = 'inbox:' + principal.agentId;
      const legacy = this.store.getSetting<string[]>(legacyKey);
      if (legacy?.length) {
        const defaultScope = principal.projectId ? 'project:' + principal.projectId : 'root';
        if (principal.allowedScopes.includes(defaultScope)) {
          for (const [idx, body] of legacy.entries()) {
            this.store.enqueueInboxDelivery({
              messageId: `legacy-${turnId}-${idx}-${randomUUID().slice(0, 6)}`,
              recipientAgentId: principal.agentId,
              generation: principal.generation,
              scope: defaultScope,
              body,
            });
          }
          this.store.setSetting(legacyKey, undefined);
        }
      }
      let waveProjectIds: Set<string> | undefined;
      if (waveId !== undefined && allowed.some((s) => s.startsWith('pm-dm:'))) {
        const waveTasks = this.store.listTasks({ waveId });
        const waveTaskIds = new Set(waveTasks.map((t) => t.taskId));
        waveProjectIds = new Set(waveTasks.map((t) => t.projectId));
        for (const ext of this.store.listExternalDependencies()) {
          if (ext.internalRequestId) {
            const intDep = this.store.getDependency(ext.internalRequestId);
            if (intDep && waveTaskIds.has(intDep.requesterTaskId)) {
              waveProjectIds.add(ext.fromProjectId);
              waveProjectIds.add(ext.toProjectId);
            }
          }
        }
      }
      return this.store.leaseInboxDeliveries({
        recipientAgentId: principal.agentId,
        generation: principal.generation,
        scopes: allowed,
        turnLease: turnId,
        leaseAttemptId: attemptId,
        ...(waveId !== undefined ? { waveId, waveProjectIds } : {}),
      });
    });
  }

  async verifyCurrentTask(principal: AgentPrincipal, name: string, fresh = false) {
    const caller = this.policyGate.assertPrincipalActive(principal);
    const exec = [...this.sessions.activeTaskExecutions.values()].find(e => e.agentId === caller.agentId && e.turnDispatched);
    if (!exec?.targetDir || exec.settling || exec.check || exec.abortController.signal.aborted ||
        exec.principalGeneration !== caller.generation || this.lockManager.inspect(exec.targetDir)?.attemptId !== exec.attemptId)
      throw new PolicyForbiddenError('检查需要当前任务的独占写入权');
    const task = required(this.store.getTask(exec.taskId), 'Task', exec.taskId);
    if (this.isReadOnlyTask(task) || task.status !== 'running' || !canWriteTask(this.store, task, caller, exec.targetDir))
      throw new PolicyForbiddenError('当前任务不可运行本机检查');
    exec.check = runCheck(this.store, exec.targetDir, task.waveId, name, exec.abortController.signal, fresh);
    try {
      const result = await exec.check;
      (exec.checks ??= new Map()).set(name, { ok: result.ok, version: result.version });
      this.store.setSetting('checkResult:' + task.taskId, { name, ok: result.ok, reused: !!result.reused });
      this.store.appendEvent('task.checked', { taskId: task.taskId, attemptId: exec.attemptId,
        waveId: task.waveId, name, passed: result.ok, cached: !!result.reused, version: result.version });
      return result;
    } finally { exec.check = undefined; }
  }

  commitCurrentTask(principal: AgentPrincipal, files: string[], message: string) {
    const caller = this.policyGate.assertPrincipalActive(principal);
    const exec = [...this.sessions.activeTaskExecutions.values()].find(e => e.agentId === caller.agentId && e.turnDispatched);
    const mode = this.agentBindings.get(caller.agentId)?.permissionMode ?? this.config.runtime.defaultPermissionMode;
    const task = exec && this.store.getTask(exec.taskId);
    if (!exec?.targetDir || !exec.initialChanges || !task || exec.settling || exec.check || exec.abortController.signal.aborted ||
        exec.principalGeneration !== caller.generation || mode === 'plan' || this.isReadOnlyTask(task) ||
        !canWriteTask(this.store, task, caller, exec.targetDir)) {
      throw new PolicyForbiddenError('A writable task in a Git repository is required');
    }
    return this.worktreeManager.commitAttempt(caller.agentId, exec.attemptId, exec.targetDir, exec.initialChanges, files, message);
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

  activeReview(agentId: string) {
    for (const turn of this.sessions.activeCoordinationExecutions.values()) {
      if (turn.agentId === agentId) return turn.review;
    }
    return undefined;
  }

  isReviewing(agentId: string) {
    return !!this.activeReview(agentId);
  }

  reviewEvidence(caller: AgentPrincipal, artifactId: string) {
    const { agentId, role } = this.policyGate.assertPrincipalActive(caller);
    const review = this.activeReview(agentId);
    if (role === 'worker' || !review?.artifactIds.includes(artifactId)) deny('请只读取本轮分配的交付物');
    const art = required(this.store.getArtifact(artifactId), 'Artifact', artifactId);
    const task = required(this.store.getTask(art.taskId), 'Task', art.taskId);
    if (task.waveId !== review.waveId || task.acceptor !== agentId) deny('交付物已不属于本轮审核');
    const eligibility = checkArtifactReviewEligibility(this.store, art, task);
    if (!eligibility.eligible) throw eligibility.error;
    assertArtifactReviewerIndependent(this.store, art, task, agentId, eligibility.producingAttempt);
    return {artifactId, versionRef: art.versionRef, criteria: task.acceptanceCriteria || task.title, evidence: art.evidence};
  }

  activePeerArtifact(agentId: string): string | undefined {
    for (const turn of this.sessions.activeCoordinationExecutions.values()) {
      if (turn.agentId === agentId) return turn.peerArtifactId;
    }
    return undefined;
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
  ): {
    readonly snapshot: WorkspaceSnapshot;
    readonly missedEvents: PersistentWorkspaceEvent[];
    readonly unsubscribe: () => void;
  } {
    const bufferedLive: PersistentWorkspaceEvent[] = [];
    let buffering = Boolean(liveSubscriber);
    const seenSeq = new Set<number>();
    let floorSeq = 0;

    let unsubscribe = () => {};
    if (liveSubscriber) {
      unsubscribe = this.subscribe({
        onPersistentEvent: (ev) => {
          if (buffering) {
            bufferedLive.push(ev);
            return;
          }
          if (ev.workspaceSeq <= floorSeq || seenSeq.has(ev.workspaceSeq)) return;
          seenSeq.add(ev.workspaceSeq);
          liveSubscriber.onPersistentEvent?.(ev);
        },
        ...(liveSubscriber.onTransientDelta ? { onTransientDelta: liveSubscriber.onTransientDelta } : {}),
      });
    }

    const { snapshot, missedEvents } = this.store.transaction(() => {
      const snap = this.buildWorkspaceSnapshot();
      const replayFrom = fromSeq !== undefined ? Math.min(fromSeq, snap.snapshotSeq) : snap.snapshotSeq;
      const replayed =
        fromSeq !== undefined && replayFrom < snap.snapshotSeq
          ? this.store.listEventsRange(replayFrom, snap.snapshotSeq)
          : [];
      return { snapshot: snap, missedEvents: replayed };
    });

    if (liveSubscriber) {
      for (const ev of missedEvents) seenSeq.add(ev.workspaceSeq);
      floorSeq = Math.max(snapshot.snapshotSeq, missedEvents.at(-1)?.workspaceSeq ?? 0);
      buffering = false;
      for (const ev of bufferedLive) {
        if (ev.workspaceSeq <= floorSeq || seenSeq.has(ev.workspaceSeq)) continue;
        seenSeq.add(ev.workspaceSeq);
        liveSubscriber.onPersistentEvent?.(ev);
      }
    }

    return { snapshot, missedEvents, unsubscribe };
  }

  /** Freeze new turns during upgrades. Existing attempts keep their locks until they finish. */
  beginUpgrade() {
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
    this.notifyWaveWakeups();
    return interrupted;
  }

  canResumeAfterUpgrade(waveId: string) {
    const wave = this.store.getWave(waveId);
    if (!wave || wave.cancelledByUser || wave.status !== 'running') return false;
    if (this.models.holds.some(h => h.waveId === waveId)) return false;
    const tasks = this.store.listTasks({ waveId });
    if (tasks.some(t => ['needs_reconciliation', 'awaiting_human'].includes(t.status))) return false;
    return this.budgetTracker.evaluateWaveSummary(waveId).status === 'running';
  }

  runWave(waveId: string, options: RunWaveOptions = {}): Promise<WaveRunSummary> {
    const existing = this.activeWaveRuns.get(waveId);
    if (existing) {
      return existing;
    }
    // A Chief turn already in flight can hand off a new Wave during the drain.
    this.draining?.add(waveId);
    const promise = this.runWaveInternal(waveId, options).then(summary => {
      if (summary.status === 'succeeded' || summary.status === 'partial_success') this.parallel.cleanup(waveId);
      this.retireTemporary(waveId);
      return summary;
    }).finally(() => {
      if (this.activeWaveRuns.get(waveId) === promise) {
        this.activeWaveRuns.delete(waveId);
      }
    });
    this.activeWaveRuns.set(waveId, promise);
    return promise;
  }


  private async runWaveInternal(waveId: string, options: RunWaveOptions) {
    if (!this.booted) this.boot();
    return new WaveDriver({
      host: this, sessions: this.sessions, agentBindings: this.agentBindings, lockManager: this.lockManager,
      cancellingWaves: this.cancellingWaves, draining: () => !!this.draining,
      scheduleNextTimeoutSweep: () => this.scheduleNextTimeoutSweep(),
      notifyWaveWakeups: () => this.notifyWaveWakeups(),
      waitForWaveWakeup: (ms, signal) => this.waitForWaveWakeup(ms, signal),
      getLiveExecutionPromisesForWave: id => this.getLiveExecutionPromisesForWave(id),
      isProjectPausedOrArchived: id => this.isProjectPausedOrArchived(id),
      resolveEffectiveTargetDir: task => this.resolveEffectiveTargetDir(task),
    }).run(waveId, options);
  }

  dispatchTaskAttempt(taskId: string, input: Parameters<TurnDispatcher['dispatchTaskAttempt']>[1]) {
    return this.dispatch.dispatchTaskAttempt(taskId, input);
  }

  dispatchCoordinationTurn(agentId: string, input: Parameters<TurnDispatcher['dispatchCoordinationTurn']>[1]) {
    return this.dispatch.dispatchCoordinationTurn(agentId, input);
  }

  /** Submits a fixed-version Artifact candidate for independent review (Rev 2.2 Rule D). */
  submitArtifact(caller: AgentPrincipal, commandId: string,
    input: Omit<Parameters<WorkspaceStateStore['createArtifact']>[0], 'artifactId'> & { reviewVerdict?: 'accepted' | 'rejected' },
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
      if (attempt.retryReason?.startsWith('worktree_merge_reacceptance:')) {
        conflict('MERGE_REACCEPTANCE_LOCKED',
          `Attempt "${attempt.attemptId}" is reserved for merge reacceptance and cannot accept replacement artifacts`);
      }
      const mergeCheck = validateCandidateAgainstMergeObligations(this.store, task, {
        mode: 'submit',
        versionRef: input.versionRef,
      });
      if (!mergeCheck.ok) {
        conflict(mergeCheck.code, mergeCheck.reason);
      }

      if (!input.versionRef.trim() || (input.evidence?.length ?? 0) > 8000)
        invalid('INVALID_DELIVERY', 'A version and at most 8000 characters of evidence are required');
      const evidence = this.parallel.evidence(task, input, this.sessions.activeTaskExecutions.get(input.attemptId));
      const artifact = this.store.createArtifact({ ...input, evidence });
      this.presetService.bindReviewResult(artifact, input.reviewVerdict);
      this.store.setSetting('artifact.submitter:' + artifact.artifactId, verified.agentId);
      const planGate = getPlanApprovalGate(this.store, task.taskId);
      if (planGate?.boundVersion && planGate.boundVersion.artifactId !== artifact.artifactId) {
        invalidatePlanApprovalGateOnPlanRevision(this.store, task.taskId, 'new_plan_artifact_submitted');
      }
      const hasQueuedResume = this.store
        .listResumeIntents('queued')
        .some((r) => r.taskId === task.taskId && r.taskRevision === task.revision);
      if (task.status !== 'succeeded' && task.status !== 'cancelled' && attempt.status === 'succeeded' && !hasQueuedResume) {
        this.store.updateTask(task.taskId, { status: 'awaiting_review' });
      }
      return artifact;
    });
    return { replayed, artifact: result };
  }

  /** Review only the latest independent, fixed-version candidate and recheck eligibility inside the transaction. */
  reviewArtifact(
    acceptor: AgentPrincipal,
    commandId: string,
    input: { readonly artifactId: string; readonly verdict: 'accepted' | 'rejected'; readonly note?: string },
  ): { readonly replayed: boolean; readonly artifact: Artifact; readonly taskStatus: string } {
    const verified = this.policyGate.assertPrincipalActive(acceptor);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'artifact.review', input, () => {
      const art = required(this.store.getArtifact(input.artifactId), 'Artifact', input.artifactId);
      const task = required(this.store.getTask(art.taskId), 'Task', art.taskId);
      const review = this.activeReview(verified.agentId);
      if (review && (!review.artifactIds.includes(art.artifactId) || task.waveId !== review.waveId))
        deny('验收范围仅限调度器分配的本轮交付物');
      // CE2: Unconditionally forbid self-review across ALL roles (author/assignee, actual executor, submitter),
      // and forbid ANY role (including Chief) from bypassing the designated acceptor.
      const producingAttempt = this.store.getAttempt(art.attemptId);
      assertArtifactReviewerIndependent(this.store, art, task, verified.agentId, producingAttempt);
      if (task.acceptor !== verified.agentId)
        deny(`Agent "${verified.agentId}" is not the designated acceptor "${task.acceptor}" for task "${task.taskId}"`);
      if (verified.role === 'worker') {
        if (verified.projectId !== task.projectId || this.activePeerArtifact(verified.agentId) !== art.artifactId)
          deny('A Worker can decide only its currently assigned independent review');
        if (input.verdict === 'accepted' && art.checksPassed === false)
          invalid('CHECKS_FAILED', 'Failed checks require a correction');
        if (input.verdict === 'rejected' && !input.note?.trim())
          invalid('REVIEW_NOTE_REQUIRED', 'Specify the blocking findings for the author');
      }

      // Unified final-acceptance eligibility gate (shared with collectPendingCoordinationJobs, re-checked atomically here!)
      const eligibility = checkArtifactReviewEligibility(this.store, art, task, input.verdict);
      if (!eligibility.eligible) {
        throw eligibility.error;
      }
      assertArtifactReviewerIndependent(this.store, art, task, verified.agentId, eligibility.producingAttempt);

      const { changed, artifact: updated } = this.store.recordArtifactVerdict(
        art.artifactId,
        input.verdict,
        actorKey,
        input.note,
      );
      if (!changed) {
        throw new AlreadyDecidedError('Artifact', art.artifactId, updated.verdict);
      }
      if (updated.verdict === 'accepted' && this.presetService.applyReviewResult(verified, updated)) {
        return { artifact: updated, taskStatus: 'waiting_dependency' };
      }
      const parallelPendingIntegration = this.parallel.review(task, updated);
      if (updated.verdict === 'accepted' && !parallelPendingIntegration) {
        const reaccClosure = reconcileMergeReacceptanceOnAcceptance(this.store, task, updated);
        if (reaccClosure.remainingCount > 0) {
          // Other cumulative merge reacceptance obligations remain unclosed; DO NOT succeed task or unblock downstream!
          return { artifact: updated, taskStatus: reaccClosure.nextTaskStatus ?? 'awaiting_review' };
        }
      } else if (updated.verdict === 'rejected' && getMergeReacceptanceObligations(this.store, task.taskId).length > 0) {
        markMergeReacceptanceRejected(this.store, task.taskId, updated.artifactId);
      }

      if (parallelPendingIntegration) {
        // Approval of a branch does not satisfy a dependency on the integrated result.
        this.store.updateTask(task.taskId, { status: 'pending' });
        return { artifact: updated, taskStatus: 'pending' };
      }
      const nextTask =
        updated.verdict === 'accepted'
          ? this.store.updateTask(task.taskId, { status: 'succeeded' })
          : this.store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
      if (updated.verdict === 'accepted') {
        activatePlanApprovalGate(this.store, this.approvalHub, nextTask, updated, eligibility.producingAttempt);
        this.waitGroupEngine.onTargetTaskSucceeded(task.taskId);
      } else {
        const previous = this.store.listArtifacts(task.taskId).filter(a => a.verdict === 'rejected').at(-2);
        // An unchanged submission cannot benefit from another automatic round.
        // This is per deliverable, not a limit on iterations with new evidence.
        if (previous && previous.versionRef === updated.versionRef && previous.kind === updated.kind &&
            previous.checksPassed === updated.checksPassed && previous.evidence === updated.evidence) {
          this.waitGroupEngine.pauseTask(actorKey, 'stalled:' + updated.artifactId, task.taskId);
          const reason = '同一版本、证据和检查结果再次被退回。请补充修改方向后恢复任务。';
          this.store.setSetting('reviewHold:' + task.taskId, reason);
          this.store.appendEvent('review.stalled', {
            taskId: task.taskId, waveId: task.waveId, artifactId: updated.artifactId, reason,
          });
          return { artifact: updated, taskStatus: 'paused' };
        }
      }
      return { artifact: updated, taskStatus: nextTask.status };
    });
    return { replayed, ...result };
  }

  private async handleToolApproval(
    hostSessionId: string, attemptId: string, binding: AgentRuntimeBinding,
    event: Extract<AgoraEvent, { type: 'approval.requested' }>,
  ) {
    this.scheduler.touchResidentSession(hostSessionId, { hasPendingApproval: true });
    const approval = this.approvalHub.recordNativeToolApproval({
      attemptId, hostSessionId, nativeRef: event.ref, summary: event.summary,
      options: event.options, timeoutMs: this.approvalTimeoutMs,
    });
    if ((binding.permissionMode ?? this.config.runtime.defaultPermissionMode) !== 'yolo') return;
    // Prefer per-operation consent. Do not persist a grant into the engine's personal profile.
    const decision = (nativeAllowOptions(event.options) ?? ['allow_once'] as const)[0];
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
      (current) => {
        if (current.targetKind === 'asset_promotion' && current.assetRef?.assetId.startsWith('plan-gate:')) {
          const check = verifyPlanGateApproval(this.store, current);
          if (!check.valid) {
            conflict('STALE_PLAN_APPROVAL', `Plan approval "${current.approvalId}" is no longer valid: ${check.reason}`);
          }
        }
      },
    );
    if (res.approval.targetKind === 'native_tool') {
      const host = this.store.getApproval(input.approvalId)?.hostSessionId;
      if (host) this.scheduler.touchResidentSession(host, {
        hasPendingApproval: this.store.listApprovals({ decisionState: 'pending' }).some(a => a.hostSessionId === host),
      });
    }
    if (res.approval.targetKind === 'asset_promotion' && res.approval.assetRef) {
      const effectiveDecision = res.approval.decision ?? input.decision;
      if (res.approval.assetRef.assetId.startsWith('plan-gate:')) {
        const requestId = res.approval.assetRef.assetId.slice('plan-gate:'.length);
        recordPlanGateDecision(this.store, res.approval.approvalId, effectiveDecision === 'deny' ? 'rejected' : 'approved');
        this.waitGroupEngine.resolveInternalDependency(actorKey, `${commandId}:plan-gate`, {
          requestId,
          stage: effectiveDecision === 'deny' ? 'rejected' : 'adopted',
        });
        this.notifyWaveWakeups();
      } else if (res.approval.assetRef.assetType === 'knowledge') {
        await this.knowledgeService.onAssetApprovalDecided(input.approvalId, effectiveDecision);
      } else if (res.approval.assetRef.assetType === 'tool' || res.approval.assetRef.assetType === 'skill') {
        await this.toolService.onAssetApprovalDecided(input.approvalId, effectiveDecision);
      }
    }
    return res;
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
    readonly evaluatedWaitGroups: number;
  }> {
    const expiredApprovals = await this.approvalHub.sweepExpiredApprovals(now, async (hostSessionId, ref, decision) => {
      const bound = this.sessions.boundSessions.get(hostSessionId);
      if (!bound) return 'stale';
      return bound.provider.respondApproval(hostSessionId, ref, decision);
    });
    for (const aprId of expiredApprovals) {
      const proposal = this.store.getKbPromotionByApprovalId(aprId);
      if (proposal && proposal.status === 'pending_human') {
        this.store.updateKbPromotionProposal(proposal.proposalId, { status: 'rejected', reviewNote: 'Approval expired' });
      }
      const toolProposal = this.store.getToolPromotionByApprovalId(aprId);
      if (toolProposal && toolProposal.status === 'pending_human') {
        this.store.updateToolPromotionProposal(toolProposal.proposalId, {
          status: 'rejected',
          reviewNote: 'Approval expired',
        });
      }
      const expiredApr = this.store.getApproval(aprId);
      if (expiredApr?.targetKind === 'asset_promotion' && expiredApr.assetRef?.assetId.startsWith('plan-gate:')) {
        recordPlanGateDecision(this.store, aprId, 'rejected');
        const requestId = expiredApr.assetRef.assetId.slice('plan-gate:'.length);
        const dep = this.store.getDependency(requestId);
        if (dep && dep.stage === 'requested') {
          this.waitGroupEngine.resolveInternalDependency(formatUserActorKey('system'), `expire-${aprId}`, {
            requestId,
            stage: 'timed_out',
          });
        }
      }
    }
    const expiredUserInputs = this.approvalHub.sweepExpiredUserInputs(now);
    const wgResults = this.waitGroupEngine.sweepDeadlines(now);
    if (expiredApprovals.length > 0 || expiredUserInputs.length > 0 || wgResults.length > 0) {
      this.notifyWaveWakeups();
    }
    this.scheduleNextTimeoutSweep();
    return {
      expiredApprovals,
      expiredUserInputs,
      evaluatedWaitGroups: wgResults.length,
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
      return this.budgetTracker.evaluateWaveSummary(waveId);
    });
    if (!replayed) this.sessions.cancel(waveId, this.cancellingWaves, executions);
    this.retireTemporary(waveId);
    return { replayed, summary: result };
  }

  async waitForWaveCancellation(waveId: string): Promise<WaveRunSummary> {
    const pending = this.getLiveExecutionPromisesForWave(waveId);
    if (pending.length) await Promise.allSettled(pending);
    const summary = this.budgetTracker.evaluateWaveSummary(waveId);
    this.retireTemporary(waveId);
    return summary;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.evolution.stop();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.notifyWaveWakeups();
    for (const [hostSessionId, bound] of [...this.sessions.boundSessions.entries()]) {
      this.sessions.boundSessions.delete(hostSessionId);
      this.scheduler.unregisterResidentSession(hostSessionId);
      await bound.provider.closeSession(hostSessionId).catch(() => {});
    }
    this.store.close();
    if (this.ephemeralVaultDir) {
      rmSync(this.ephemeralVaultDir, { recursive: true, force: true });
    }
  }


  private armTimer(kind: 'deadline' | 'hibernate', due: number | null, run: () => Promise<unknown>) {
    const previous = this.timers.get(kind);
    if (previous && due !== null && previous.due <= due) return;
    clearTimeout(previous?.timer);
    this.timers.delete(kind);
    if (due === null) return;
    const timer = setTimeout(() => {
      this.timers.delete(kind);
      if (!this.shuttingDown) void run().catch(() => {});
    }, Math.max(kind === 'deadline' ? 0 : 5, due - this.clock.now()));
    this.timers.set(kind, { timer: timer.unref(), due });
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

  private notifyWaveWakeups(): void {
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
      const timer = setTimeout(finish, maxWaitMs);
      timer.unref();
    });
  }

  private getLiveExecutionPromisesForWave(waveId: string): Promise<void>[] {
    return this.sessions.executions(waveId).map(e => e.settledPromise);
  }

  isReadOnlyTask(task: StoredTask) {
    return !!task.readOnly || (this.agentBindings.get(task.assignee)?.permissionMode ??
      this.config.runtime.defaultPermissionMode) === 'plan';
  }

  private resolveEffectiveTargetDir(task: StoredTask, principal?: AgentPrincipal | null): string | null {
    if (this.isReadOnlyTask(task)) return null;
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
