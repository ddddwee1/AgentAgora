import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  AdapterCapabilityError,
  type AgentSessionProvider,
  type OpenSessionResult,
} from '@agora/adapters';
import type {
  ActorKey,
  AgentPrincipal,
  AgoraEvent,
  Artifact,
  Attempt,
  EngineKind,
  ExecutionIntent,
  ExecutionStopEvidence,
  IsolationMode,
  McpServerSpec,
  PermissionMode,
  PersistentWorkspaceEvent,
  ResolvedAgoraConfig,
  TransientStreamDelta,
  UserInputRecord,
  WaveRunSummary,
  WorkspaceSnapshot,
} from '@agora/protocol';
import { formatAgentActorKey, formatUserActorKey, nativeAllowOptions, parseAgoraConfig } from '@agora/protocol';
import { ApprovalHub, type UserInputPolicy } from './approvals/approval-hub.js';
import { type Clock, SystemClock } from './clock.js';
import type { CommonsCoordinator } from './commons/commons-coordinator.js';
import { KnowledgeService } from './commons/knowledge-service.js';
import { ProjectToolVault } from './commons/l1-tool-vault.js';
import { ProjectKnowledgeVault } from './commons/l1-vault.js';
import { ToolService } from './commons/tool-service.js';
import {
  AgoraCoreError,
  AlreadyDecidedError,
  BudgetExhaustedError,
  DirectoryLockError,
  EntityNotFoundError,
  PolicyForbiddenError,
} from './errors.js';
import { DirectoryWriteLockManager } from './locks/directory-write-lock.js';
import { TeamConfiguration, teamInstructions } from './org/team.js';
import { MemberModels, modelFailure, resolveModel, type ModelInput } from './org/models.js';
import { TopologyManager } from './org/topology-manager.js';
import { PolicyGate } from './policy/policy-gate.js';
import { CollaborationPresetService } from './presets/collaboration-presets.js';
import { ReconciliationManager } from './reconcile/reconciliation-manager.js';
import { ThreePoolScheduler } from './scheduler/three-pool-scheduler.js';
import { WaveBudgetTracker } from './scheduler/wave-budget.js';
import { type StoredTask, type StoredWave, WorkspaceStateStore } from './store/state-store.js';
import { WaitGroupEngine } from './waitgroup/waitgroup-engine.js';
import { ParallelWorktrees } from './worktree/parallel-worktrees.js';
import { WorktreeManager } from './worktree/worktree-manager.js';

export type SimulatedCrashPoint =
  | 'after_resume_intent_before_execution_intent'
  | 'after_execution_intent_before_dispatch'
  | 'after_dispatch_before_result'
  | 'after_commit_before_receipt';

export class SimulatedCrashError extends Error {
  readonly crashPoint: SimulatedCrashPoint;
  constructor(crashPoint: SimulatedCrashPoint) {
    super(`Simulated Daemon crash at "${crashPoint}"`);
    this.name = 'SimulatedCrashError';
    this.crashPoint = crashPoint;
  }
}

export interface AgentRuntimeBinding {
  readonly fallbacks?: import('@agora/protocol').ModelChoice[];
  readonly userSelected?: boolean;
  readonly modelInput?: ModelInput;
  readonly engineKind: EngineKind;
  readonly model?: string;
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly permissionMode?: PermissionMode;
  readonly isolationMode?: IsolationMode;
  readonly systemPrompt?: string;
  readonly mcpServers?: readonly McpServerSpec[];
}

export interface OrchestratorSubscriber {
  readonly onPersistentEvent?: (event: PersistentWorkspaceEvent) => void;
  readonly onTransientDelta?: (delta: TransientStreamDelta) => void;
}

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

export interface RunWaveOptions {
  readonly maxTicks?: number;
  readonly signal?: AbortSignal;
}

export interface DispatchPromptContext {
  readonly taskId: string;
  readonly taskRevision: number;
  readonly attemptId: string;
  readonly turnId: string;
  readonly answeredUserInputs: readonly UserInputRecord[];
}

// A PM keeps its identity and MCP tools while doing project work. Coordination
// uses dispatchCoordinationTurn and therefore never competes for an execution slot.
function taskPool(role: AgentPrincipal['role']): AgentPrincipal['role'] {
  return role === 'pm' ? 'worker' : role;
}

function roleInstructions(principal: AgentPrincipal, custom?: string): string {
  const base = (custom ?? `Role: ${principal.role} (${principal.agentId})`) +
    '\n仅操作已授权的项目。保留用户改动。允许用 agora_commit 创建本地提交、合并到当前工作分支。推送、创建 PR、覆盖或丢弃改动须用户明确授权。未经要求不切换成员模型。';
  const review = '收到 [COORD:REVIEW_ARTIFACT] 时，根据验收标准检查指定版本，用 agora_handoff(review_artifact) 接受或退回并说明原因。检查跨模块影响，必要时请对应 PM 审核。验证失败须退回。';
  if (principal.role === 'chief') {
    return [base,
      '按 focusPaths 和职责分工。同一仓库的跨包改动优先交给一位主责 PM 一并实现并测试，无需为配套修改拆单。独立需求可一次派给多个 PM，调度器负责并行隔离。纯分析或检查使用 readOnly=true。',
      '将项目任务交给 PM，简单任务可以由 PM 直接执行，由你独立验收。',
      '用户要求你配置工作区、配置文件、Wave 预算、模块分工、持久团队或交叉审核时，用 agora_configure 的 inspect 查看目录和配置规则，再用 apply 提交配置。只要求建议或预览时用 preview。不要直接改配置文件，也不要让用户手写 YAML。配置本身不派单。已配置 cross-review 的项目正常 delegate 给 PM，系统负责建立审核任务。',
      '项目和 PM 用 agora_manage_project 管理，用户指定的 Worker 型号通过 handoff 的 workerModels 按成员 ID 设置。未指定模型时省略 engineKind、model、effort，沿用工作区配置。',
      '用户明确要求创建 Worker 时，必须保留指定的人数、分工和名称。用 agora_handoff(delegate) 将任务交给 PM 时，传入 requestedWorkerIds，未指定名称时为每位新成员选择不同的项目内新 ID。把具体分工写入任务。',
      review,
    ].join('\n');
  }
  if (principal.role === 'worker') {
    return custom ? base : `${base}\n完成本项目任务后用 agora_handoff(submit_artifact) 提交固定版本和检查结果，交由 PM 验收。`;
  }
  return [base,
    '用户明确要求创建 Worker 时必须创建，即使任务很简单。先用 agora_manage_worker(list) 核对已按要求创建的成员，缺少的用 agora_manage_worker(create) 补齐，按用户要求分工。不得用自己执行代替明确的建员要求。',
    '没有明确建员要求时，能独立高效完成的任务默认亲自执行。仅在并行、专业分工、上下文隔离或独立审查有实际收益时按需创建 Worker。可用 agora_handoff(delegate) 委派。',
    '在 [TASK] 轮次执行本项目任务、测试并用 agora_handoff(submit_artifact) 提交固定版本，交由独立验收人评审。协调轮次只做协调和验收，不修改项目文件。',
    '如需等待委派结果，用 agora_dependency(request) 绑定子任务的 targetTaskId 和 handlerAgentId，多项用一次 agora_ask_parallel。登记后结束本轮，待子任务验收后再继续。',
    review,
  ].join('\n');
}

interface BoundSessionRecord {
  readonly binding: AgentRuntimeBinding;
  readonly readOnlySession: boolean;
  readonly setupOnly: boolean;
  readonly hostSessionId: string;
  readonly provider: AgentSessionProvider;
  readonly openResult: OpenSessionResult;
  readonly cwd: string;
}

function canonicalCwd(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

interface ActiveTaskExecution {
  readonly baseCommit?: string;
  readonly initialChanges?: Set<string> | null;
  readonly targetDir: string | null;
  readonly attemptId: string;
  readonly taskId: string;
  readonly waveId: string;
  readonly agentId: string;
  readonly hostSessionId: string;
  readonly turnId: string;
  readonly provider: AgentSessionProvider;
  readonly abortController: AbortController;
  turnDispatched: boolean;
  readonly settledPromise: Promise<void>;
  readonly markSettled: () => void;
}

interface ActiveCoordinationExecution {
  readonly turnId: string;
  readonly waveId?: string;
  readonly agentId: string;
  readonly hostSessionId: string;
  readonly provider: AgentSessionProvider;
  readonly abortController: AbortController;
  turnDispatched: boolean;
  readonly settledPromise: Promise<void>;
  readonly markSettled: () => void;
}

const DEFAULT_NATIVE_APPROVAL_TIMEOUT_MS = 300_000;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function formatHumanAnswersSuffix(inputs: readonly UserInputRecord[]): string {
  if (inputs.length === 0) return '';
  const payload = inputs.map((u) => ({
    inputId: u.inputId,
    questions: u.questions,
    answers: u.answers ?? {},
  }));
  return ` | human_answers: ${JSON.stringify(payload)}`;
}

/**
 * AgoraOrchestrator — Unified Phase 2 core runtime wiring:
 *  - `state.sqlite` WAL truth store + monotonic workspaceSeq / daemonEpoch
 *  - `PolicyGate` hard ACLs + generation enforcement
 *  - `DirectoryWriteLockManager` with crash-restart lock rebuild BEFORE opening scheduler
 *  - `WaitGroupEngine` (5 triggers + S/R/K fixed-point + offered vs adopted separation)
 *  - `ApprovalHub` (multi-terminal first-win + monotonic delivery states + Rule C1 `awaiting_human` decoupling)
 *  - `ReconciliationManager` (Rule C2 stop-evidence matrix + honest async teardown + reconciling capacity slots)
 *  - `ThreePoolScheduler` (independent role pools + Daemon global + local caps + strict pre-open resident reservation)
 *  - `WaveBudgetTracker` (union active intervals + live-execution guard + Rule D terminal summary / exit codes)
 *  - Shared per-Wave `runWave` execution driver + independent real-time deadline/approval timeout scheduler
 */
export class AgoraOrchestrator {
  readonly workspaceId: string;
  private effectiveConfig: ResolvedAgoraConfig;
  get config() { return this.effectiveConfig; }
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
  private readonly boundSessions = new Map<string, BoundSessionRecord>();
  private readonly busyHostSessions = new Set<string>();
  private readonly closingHostSessions = new Set<string>();
  private readonly runningAttempts = new Map<string, { hostSessionId: string; turnId: string; provider: AgentSessionProvider }>();
  private readonly activeTaskExecutions = new Map<string, ActiveTaskExecution>();
  private readonly activeCoordinationExecutions = new Map<string, ActiveCoordinationExecution>();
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
  private defaultMcpServersFactory:
    | ((principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[])
    | null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduledDeadlineAt: number | null = null;
  private hibernateTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduledHibernateAt: number | null = null;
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
          sub.onPersistentEvent?.(ev);
        }
        if (
          ev.eventType === 'approval.requested' ||
          ev.eventType === 'approval.decided' ||
          ev.eventType === 'user_input.requested' ||
          ev.eventType === 'user_input.answered' ||
          ev.eventType === 'wait_group.created' ||
          ev.eventType === 'wait_group.updated' ||
          ev.eventType === 'task.updated'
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
      probeExecutionStopEvidence: (intent) => this.probeIntentStopEvidence(intent),
      requestExecutionStopAsync: (intent) => this.requestIntentStopAsync(intent),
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
    this.defaultMcpServersFactory = options.defaultMcpServersFactory ?? null;
    let vaultRoot: string;
    if (options.vaultBaseDir) {
      this.ephemeralVaultDir = null;
      vaultRoot = options.vaultBaseDir;
    } else if (options.dbPath === ':memory:') {
      this.ephemeralVaultDir = mkdtempSync(join(tmpdir(), 'agora-l1-vault-'));
      vaultRoot = this.ephemeralVaultDir;
    } else {
      this.ephemeralVaultDir = null;
      vaultRoot = dirname(options.dbPath);
    }
    this.l1Vault = new ProjectKnowledgeVault(vaultRoot);
    this.l1ToolVault = new ProjectToolVault(vaultRoot);

    this.topologyManager = new TopologyManager(this.store, this.policyGate, {
      resolveModel: (principal, input) => this.resolveMemberModel(principal, input),
      registerAgentRuntime: (principal, binding) => this.registerAgent(principal, binding),
      closeAgentSession: async (hostSessionId) => {
        const bound = this.boundSessions.get(hostSessionId);
        if (!bound) return;
        await bound.provider.closeSession(hostSessionId);
        if (this.boundSessions.get(hostSessionId) === bound) {
          this.boundSessions.delete(hostSessionId);
          this.scheduler.unregisterResidentSession(hostSessionId);
        }
      },
      onProjectStatusChanged: () => {
        this.notifyWaveWakeups();
      },
    });

    this.knowledgeService = new KnowledgeService({
      store: this.store,
      policyGate: this.policyGate,
      approvalHub: this.approvalHub,
      l1Vault: this.l1Vault,
      kbPromotionPolicy: this.config.commons.kbPromotionPolicy,
      approvalTimeoutMs: this.approvalTimeoutMs,
      clock: this.clock,
      getCommonsCoordinator: () => this.commonsCoordinator,
    });

    this.toolService = new ToolService({
      store: this.store,
      policyGate: this.policyGate,
      approvalHub: this.approvalHub,
      l1ToolVault: this.l1ToolVault,
      toolPromotionPolicy: this.config.commons.toolPromotionPolicy,
      defaultPermissionMode: this.config.runtime.defaultPermissionMode,
      approvalTimeoutMs: this.approvalTimeoutMs,
      clock: this.clock,
      getCommonsCoordinator: () => this.commonsCoordinator,
      getCallerPermissionMode: (agentId) => this.agentBindings.get(agentId)?.permissionMode ?? this.config.runtime.defaultPermissionMode,
      getExecutionRoot: (agentId) => {
        for (const exec of this.activeTaskExecutions.values()) {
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

  attachCommonsCoordinator(coordinator: CommonsCoordinator): void {
    this.commonsCoordinator = coordinator;
    if (this.booted) {
      this.knowledgeService.reconcilePendingPublishesSync();
      this.toolService.reconcilePendingPublishesSync();
    }
  }

  getCommonsCoordinator(): CommonsCoordinator | null {
    return this.commonsCoordinator;
  }

  setDefaultMcpServersFactory(
    factory: ((principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[]) | null,
  ): void {
    this.defaultMcpServersFactory = factory;
  }

  buildWorkspaceSnapshot(): WorkspaceSnapshot {
    const residentAgentIds = this.scheduler
      .listResidentSessions()
      .filter((s) => !s.workspaceId || s.workspaceId === this.workspaceId)
      .map((s) => s.agentId);
    return { ...this.store.buildSnapshot(this.scheduler.getStatusSnapshot(this.store), residentAgentIds), models: this.models.list(), profiles: this.models.profiles() };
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

  /**
   * Daemon startup recovery sequence (Rev 2.3 §4.3):
   *  1. Rebuild & cross-check ALL persisted directory write locks FIRST (never unlock by timeout!)
   *  2. Mark previously-dispatched in-flight intents whose crash state is unknown as `needs_reconciliation`
   *  3. Rebuild reconciling Worker capacity reservations for every `unknown`/`running` reconciling intent
   *  4. Flush any unclosed Wave active intervals
   *  5. Re-queue orphaned claimed resume_intents, sweep expired user_inputs & WaitGroups, and arm deadline timer
   *  6. Only AFTER lock & capacity restoration, mark scheduler open for new dispatches!
   */
  boot(): {
    readonly rebuiltLocks: number;
    readonly recoveredReconciliations: string[];
    readonly queuedResumeIntents: number;
  } {
    // 0. Reconstruct persisted dynamic agent runtime bindings BEFORE opening scheduler for dispatch (R1)!
    for (const saved of this.store.listAgentRuntimeBindings()) {
      if (!this.agentBindings.has(saved.agentId)) {
        this.agentBindings.set(saved.agentId, saved.binding as unknown as AgentRuntimeBinding);
      }
    }

    for (const hold of this.models.holds) {
      if (hold.reason === 'quota') this.scheduler.setQuotaWaiting(hold.agentId, true);
    }

    // 1. Rebuild & cross-check persisted locks FIRST before any scheduling can occur
    const rebuilt = this.lockManager.rebuildLocksFromPendingIntents();

    // 2. Inspect any in-flight `pending_dispatch` or `dispatched` execution_intents left by a previous daemon epoch
    const recoveredReconciliations: string[] = [];
    for (const intent of this.store.listExecutionIntents()) {
      if (intent.status === 'pending_dispatch') {
        this.store.clearUserInputsDeliveredForAttempt(intent.attemptId);
        this.reconciliationManager.markNeedsReconciliation(intent.intentId, 'stopped_clean');
        recoveredReconciliations.push(intent.intentId);
      } else if (intent.status === 'dispatched') {
        this.reconciliationManager.markNeedsReconciliation(intent.intentId, 'unknown');
        recoveredReconciliations.push(intent.intentId);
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
      queuedResumeIntents: queuedResumeIntents.length,
    });

    // 6. Arm independent deadline/approval & idle-hibernation timers for SystemClock workspaces
    this.scheduleNextTimeoutSweep();
    this.scheduleNextHibernateSweep();

    return {
      rebuiltLocks: rebuilt.length,
      recoveredReconciliations,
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
    return this.busyHostSessions.has(this.workspaceId + ':' + agentId);
  }

  isModelPending(agentId: string): boolean {
    const bound = this.boundSessions.get(this.workspaceId + ':' + agentId);
    return !!bound && bound.binding !== this.agentBindings.get(agentId);
  }

  closeStaleModelSession(agentId: string): void {
    const host = this.workspaceId + ':' + agentId;
    const current = this.boundSessions.get(host);
    if (!current || !this.isModelPending(agentId) || this.isAgentBusy(agentId) || this.isHostSessionTaintedByReconciliation(host)) return;
    this.closingHostSessions.add(host);
    this.store.clearSessionCheckpoint(host);
    void current.provider.closeSession(host).then(() => {
      if (this.boundSessions.get(host) === current) {
        this.boundSessions.delete(host);
        this.scheduler.unregisterResidentSession(host);
      }
    }).catch(() => {
      // Keep the resident reservation and retry a confirmed close at the next dispatch.
    }).finally(() => {
      this.closingHostSessions.delete(host);
      this.notifyWaveWakeups();
    });
  }

  registerAgent(principal: AgentPrincipal, binding: AgentRuntimeBinding): void {
    this.store.upsertPrincipal(principal, true);
    this.store.upsertAgentRuntimeBinding(principal.agentId, binding as unknown as Record<string, unknown>);
    this.store.onAfterCommit(() => this.agentBindings.set(principal.agentId, binding));
  }

  /** Fulfil an explicit staffing request before dispatch, using the project's PM and existing Worker lifecycle. */
  ensureRequestedWorkers(waveId: string, pm: AgentPrincipal, workerIds: unknown, models: Record<string, ModelInput> = {}): void {
    const owner = this.policyGate.assertPrincipalActive(pm);
    if (owner.role !== 'pm' || !owner.projectId) throw new PolicyForbiddenError('Worker requests require a project PM');
    if (
      !Array.isArray(workerIds) || !workerIds.length ||
      workerIds.some(id => typeof id !== 'string' || !id || /\s/.test(id)) ||
      new Set(workerIds).size !== workerIds.length
    ) {
      throw new AgoraCoreError('INVALID_WORKER_REQUEST', 400, 'Provide distinct, non-empty Worker IDs without whitespace');
    }
    if (this.isProjectPausedOrArchived(owner.projectId)) {
      throw new AgoraCoreError('PROJECT_PAUSED', 409, 'Cannot create workers in an inactive project');
    }
    // Validate the entire list before creating any member. Repeating the same IDs never rotates a live generation.
    const missing = workerIds.filter(id => {
      const current = this.store.getPrincipal(id);
      if (!current) return true;
      if (current.role !== 'worker' || current.projectId !== owner.projectId || !current.active) {
        throw new AgoraCoreError('WORKER_ID_CONFLICT', 409, `Worker ID "${id}" is already in use or retired`);
      }
      return false;
    });
    if (!missing.length) return;
    const wave = this.store.getWave(waveId);
    if (!wave) throw new EntityNotFoundError('Wave', waveId);
    if (wave.status !== 'running' || wave.cancelledByUser || this.cancellingWaves.has(waveId)) {
      throw new AgoraCoreError('WAVE_INACTIVE', 409, 'Worker creation requires a running wave');
    }
    this.budgetTracker.assertCanSpawnNewWork(waveId);
    this.store.transaction(() => {
      for (const agentId of missing) {
        this.topologyManager.createWorker(owner, `requested-worker:${randomUUID()}`, { ...models[agentId], agentId });
      }
    });
  }

  pristineMain(): boolean {
    const { store } = this;
    return !!store.getSetting('implicitMain') && store.getProject('main')?.status === 'active' &&
      store.listPrincipals().filter(p => p.projectId === 'main').length === 1 &&
      !this.isAgentBusy('main/pm') && !this.agentBindings.get('main/pm')?.userSelected &&
      !store.listTasks({ projectId: 'main' }).length && !store.getSessionCheckpoint(this.workspaceId + ':main/pm') &&
      !store.listChannelMessages('project:main', 1).length && !store.getSetting('inbox:main/pm');
  }

  installTeam(next: ResolvedAgoraConfig, replaceDefault: boolean) {
    const previous = this.config;
    this.store.setSetting('config', next);
    this.effectiveConfig = next;
    this.store.onRollback(() => { this.effectiveConfig = previous; });
    if (replaceDefault && this.pristineMain()) {
      this.store.discardUnusedMain();
      this.store.onAfterCommit(() => this.agentBindings.delete('main/pm'));
    }
    if (replaceDefault || next.projects.main) this.store.setSetting('implicitMain', false);
  }

  get userConversationActive() { return this.talkingToUser; }

  async converse(agentId: string, goal: string, interactive: boolean) {
    if (this.conversation || this.isAgentBusy(agentId)) throw new AgoraCoreError('SESSION_BUSY', 409, 'Chief is busy');
    const waveId = 'wave-' + randomUUID().slice(0, 8);
    const projects = this.team.routing();
    const action = interactive
      ? '讨论时直接回答。仅当用户要求实际执行时，用 agora_handoff(delegate) 派给项目 PM，使用 waveId=' + waveId + '。'
      : '仅讨论或配置，不派发执行任务。';
    this.talkingToUser = true;
    if (interactive) this.conversation = { agentId, goal, waveId };
    try {
      const result = await this.dispatchCoordinationTurn(agentId, {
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
    if (!pending || principal.agentId !== pending.agentId) return String(requested);
    if (requested && requested !== pending.waveId) throw new PolicyForbiddenError('Use the current conversation waveId');
    if (!this.store.getWave(pending.waveId)) {
      this.store.createWave({ waveId: pending.waveId, goal: pending.goal, budget: this.config.runtime.waveBudget });
      this.store.setSetting('planning:' + pending.waveId, true);
      this.budgetTracker.consumeTurnOrThrow(pending.waveId);
    }
    return pending.waveId;
  }

  async intervene(actor: ActorKey, agentId: string, text: string) {
    const target = this.store.getPrincipal(agentId);
    if (!target?.active || !text.trim()) throw new AgoraCoreError('INVALID_MESSAGE', 400, 'Choose an active member and enter a message');
    const manager = target.role === 'worker' ? this.policyGate.resolveProjectPm(target.projectId!)
      : target.role === 'pm' ? this.store.listPrincipals().find(p => p.active && p.role === 'chief') : undefined;
    const body = '[human_override] ' + text;
    const enqueue = (id: string, message: string) => {
      const key = 'inbox:' + id;
      this.store.setSetting(key, [...(this.store.getSetting<string[]>(key) ?? []), message]);
    };
    this.store.transaction(() => {
      this.store.appendChannelMessage({ scopeId: target.projectId ? 'project:' + target.projectId : 'root',
        fromActor: actor, toActor: formatAgentActorKey(agentId), body });
      if (manager) {
        const notice = '[human_override to ' + agentId + '] ' + text;
        this.store.appendChannelMessage({ scopeId: manager.role === 'chief' ? 'council' : 'project:' + target.projectId,
          fromActor: actor, toActor: formatAgentActorKey(manager.agentId), body: notice });
        enqueue(manager.agentId, notice);
      }
    });
    const exec = [...this.activeTaskExecutions.values(), ...this.activeCoordinationExecutions.values()]
      .find(turn => turn.agentId === agentId && turn.turnDispatched);
    const delivered = exec && await exec.provider.steerTurn(exec.hostSessionId, exec.turnId, body).catch(() => 'rejected');
    if (delivered !== 'accepted' && delivered !== 'queued') enqueue(agentId, body);
    return { agentId, status: delivered === 'accepted' || delivered === 'queued' ? delivered : 'next_turn',
      managerNotified: manager?.agentId };
  }

  private withPendingInstructions(agentId: string, prompt: string): string {
    const key = 'inbox:' + agentId;
    const messages = this.store.getSetting<string[]>(key);
    if (!messages?.length) return prompt;
    this.store.setSetting(key, undefined);
    return [prompt, ...messages].join('\n');
  }

  commitCurrentTask(principal: AgentPrincipal, files: string[], message: string) {
    const caller = this.policyGate.assertPrincipalActive(principal);
    const exec = [...this.activeTaskExecutions.values()].find(e => e.agentId === caller.agentId && e.turnDispatched);
    const mode = this.agentBindings.get(caller.agentId)?.permissionMode ?? this.config.runtime.defaultPermissionMode;
    if (!exec?.targetDir || !exec.initialChanges || mode === 'plan' || !caller.fileScope.writableRoots.includes(exec.targetDir)) {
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
  getActiveExecutionContextForAgent(agentId: string): {
    readonly attemptId: string;
    readonly taskId: string;
    readonly waveId: string;
    readonly turnId: string;
  } | null {
    for (const exec of this.activeTaskExecutions.values()) {
      if (exec.agentId === agentId) {
        return {
          attemptId: exec.attemptId,
          taskId: exec.taskId,
          waveId: exec.waveId,
          turnId: exec.turnId,
        };
      }
    }
    return null;
  }

  hasLiveExecutionsForWave(waveId: string): boolean {
    for (const exec of this.activeTaskExecutions.values()) {
      if (exec.waveId === waveId) return true;
    }
    for (const coord of this.activeCoordinationExecutions.values()) {
      if (coord.waveId === waveId) return true;
    }
    return false;
  }

  subscribe(sub: OrchestratorSubscriber): () => void {
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }

  /**
   * Snapshot + full paginated `(fromSeq, snapshotSeq]` + contiguous live `seq > snapshotSeq` attach protocol:
   *  - Subscribes BEFORE capturing snapshot so zero events are missed in the handoff window.
   *  - Replays ALL pages in `(fromSeq, snapshotSeq]` (never truncating at 1,000 events!).
   *  - Delivers live events strictly with `workspaceSeq > snapshotSeq` with exact deduplication.
   */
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

  /**
   * Shared Per-Wave Autonomous Daemon Execution Driver (Rev 2.3 §4.1 / §5.1 / §9.1):
   *  - Concurrent `runWave(waveId)` callers join the SAME active driver Promise (never producing contradictory results!).
   *  - Continuously consumes queued `resume_intents`, `ready` tasks, pending PM/Chief coordination items, and timeouts.
   *  - Respects host-session exclusivity, local+global resident caps, directory locks, and Wave budgets with zero wasted Attempts.
   */
  /** Freeze dispatch at a turn boundary. Existing attempts retain their locks and finish normally. */
  beginUpgrade() {
    this.draining ??= new Set(this.activeWaveRuns.keys());
    this.notifyWaveWakeups();
  }

  get upgradeBusy() {
    return this.busyHostSessions.size > 0 || this.activeWaveRuns.size > 0 || this.closingHostSessions.size > 0;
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
      return summary;
    }).finally(() => {
      if (this.activeWaveRuns.get(waveId) === promise) {
        this.activeWaveRuns.delete(waveId);
      }
    });
    this.activeWaveRuns.set(waveId, promise);
    return promise;
  }

  private async runWaveInternal(waveId: string, options: RunWaveOptions = {}): Promise<WaveRunSummary> {
    if (!this.booted) this.boot();
    const initialWave = this.store.getWave(waveId);
    if (!initialWave) throw new EntityNotFoundError('Wave', waveId);

    const maxTicks = options.maxTicks ?? 500;
    const inFlight = new Set<Promise<void>>();
    const activeTaskIds = new Set<string>();
    const activeCoordAgents = new Set<string>();
    const processedCoordFingerprints = new Set<string>();
    let fatalDispatchError: Error | null = null;

    const isSettleableSummary = (s: WaveRunSummary): boolean =>
      s.status === 'succeeded' ||
      s.status === 'partial_success' ||
      s.status === 'failed' ||
      s.status === 'cancelled' ||
      s.status === 'awaiting_human' ||
      s.status === 'paused';

    const track = (promise: Promise<void>) => {
      inFlight.add(promise);
      void promise.finally(() => {
        inFlight.delete(promise);
        this.notifyWaveWakeups();
      });
    };

    const handleTaskDispatchError = (err: unknown) => {
      if (err instanceof SimulatedCrashError) throw err;
      if (err instanceof BudgetExhaustedError) {
        this.budgetTracker.enforceBudgetExhaustion(waveId);
        return;
      }
      if (err instanceof PolicyForbiddenError || (err instanceof AgoraCoreError && err.code === 'RESIDENT_EVICTION_FAILED')) {
        fatalDispatchError ??= err;
        return;
      }
      if (err instanceof EntityNotFoundError && (err.message.includes('AgentRuntimeBinding') || err.message.includes('Provider'))) {
        fatalDispatchError ??= err;
        return;
      }
      if (err instanceof DirectoryLockError) return;
      if (
        err instanceof AgoraCoreError &&
        (err.statusCode === 429 ||
          err.code === 'POOL_CAPACITY_EXHAUSTED' ||
          err.code === 'SESSION_BUSY' ||
          err.code === 'HOST_SESSION_RECONCILING' ||
          err.code === 'PROJECT_PAUSED')
      ) {
        return;
      }
    };

    for (let tick = 0; tick < maxTicks; tick++) {
      if (options.signal?.aborted || this.draining) break;

      await this.sweepTimeouts();
      if (this.draining) break;
      this.budgetTracker.enforceBudgetExhaustion(waveId);

      const summaryNow = this.budgetTracker.evaluateWaveSummary(waveId);
      if (isSettleableSummary(summaryNow) && inFlight.size === 0 && !this.hasLiveExecutionsForWave(waveId)) {
        return summaryNow;
      }
      if (summaryNow.status === 'awaiting_human' || summaryNow.status === 'cancelled') {
        if (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
        }
        return this.budgetTracker.evaluateWaveSummary(waveId);
      }

      const wave = this.store.getWave(waveId)!;
      if (wave.cancelledByUser || this.cancellingWaves.has(waveId)) {
        if (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
        }
        return this.budgetTracker.evaluateWaveSummary(waveId);
      }

      let dispatchedThisTick = 0;
      let hadTempResourceContention = false;
      if (this.store.getSetting('root') && !inFlight.size && !this.hasLiveExecutionsForWave(waveId)) {
        hadTempResourceContention = await this.parallel.advance(wave, options.signal);
        if (this.draining || options.signal?.aborted || this.store.getWave(waveId)?.cancelledByUser) break;
      }
      const waveTasks = this.store.listTasks({ waveId });
      const waveTaskIds = new Set(waveTasks.map((t) => t.taskId));

      // 1. Claim & dispatch queued `resume_intents` (highest priority!)
      const queuedIntents = this.store.listResumeIntents('queued');
      const tasksWithQueuedResume = new Set<string>();
      for (const ri of queuedIntents) {
        const task = this.store.getTask(ri.taskId);
        if (!task || task.waveId !== waveId) continue;
        if (task.status === 'cancelled' || task.status === 'succeeded' || task.revision !== ri.taskRevision) {
          this.store.cancelResumeIntent(ri.intentId);
          continue;
        }
        tasksWithQueuedResume.add(task.taskId);
        if (task.status !== 'ready' || activeTaskIds.has(task.taskId)) continue;
        const readiness = this.checkTaskDispatchReadiness(task, wave);
        if (!readiness.ready) {
          if (readiness.temporaryContention) hadTempResourceContention = true;
          continue;
        }
        if (this.budgetTracker.checkBudget(waveId).exhausted) {
          this.budgetTracker.enforceBudgetExhaustion(waveId);
          break;
        }

        const adoptions = this.store.listTaskContractAdoptions(task.taskId);
        activeTaskIds.add(task.taskId);
        dispatchedThisTick++;
        track(
          this.dispatchTaskAttempt(task.taskId, {
            prompt: (ctx) => this.buildTaskPrompt(task, 'resume', adoptions, ctx),
            resumeIntentId: ri.intentId,
            expectedTaskRevision: ri.taskRevision,
            ...(options.signal ? { signal: options.signal } : {}),
          })
            .then(() => undefined)
            .catch(handleTaskDispatchError)
            .finally(() => {
              activeTaskIds.delete(task.taskId);
            }),
        );
      }

      // 2. Dispatch `ready` tasks without queued resume_intents
      for (const task of waveTasks) {
        if (task.status !== 'ready') continue;
        if (tasksWithQueuedResume.has(task.taskId) || activeTaskIds.has(task.taskId)) continue;
        const readiness = this.checkTaskDispatchReadiness(task, wave);
        if (!readiness.ready) {
          if (readiness.temporaryContention) hadTempResourceContention = true;
          continue;
        }
        if (this.budgetTracker.checkBudget(waveId).exhausted) {
          this.budgetTracker.enforceBudgetExhaustion(waveId);
          break;
        }

        const adoptions = this.store.listTaskContractAdoptions(task.taskId);
        activeTaskIds.add(task.taskId);
        dispatchedThisTick++;
        track(
          this.dispatchTaskAttempt(task.taskId, {
            prompt: (ctx) => this.buildTaskPrompt(task, 'initial', adoptions, ctx),
            expectedTaskRevision: task.revision,
            ...(options.signal ? { signal: options.signal } : {}),
          })
            .then(() => undefined)
            .catch(handleTaskDispatchError)
            .finally(() => {
              activeTaskIds.delete(task.taskId);
            }),
        );
      }

      // 3. Dispatch pending PM/Chief coordination items (internal deps, external deps, offers, artifact reviews)
      const coordJobs = this.collectPendingCoordinationJobs(waveId, waveTasks, waveTaskIds);
      for (const job of coordJobs) {
        if (processedCoordFingerprints.has(job.fingerprint)) continue;
        if (activeCoordAgents.has(job.agentId)) continue;
        const principal = this.store.getPrincipal(job.agentId);
        if (!principal || !principal.active || principal.role === 'worker') continue;
        if (principal.projectId && this.isProjectPausedOrArchived(principal.projectId)) continue;
        const binding = this.agentBindings.get(job.agentId);
        if (!binding) {
          fatalDispatchError ??= new EntityNotFoundError('AgentRuntimeBinding', job.agentId);
          break;
        }
        if (!this.providers.has(binding.engineKind) && this.store.getSetting('root')) {
          this.models.block(job.agentId, waveId, 'unavailable');
          break;
        }
        if (!this.providers.has(binding.engineKind)) {
          fatalDispatchError ??= new EntityNotFoundError(
            'Provider',
            `${binding.engineKind} (required by ${principal.role} "${job.agentId}")`,
          );
          break;
        }
        const hostSessionId = `${this.workspaceId}:${job.agentId}`;
        if (this.isHostSessionTaintedByReconciliation(hostSessionId)) {
          if (this.closingHostSessions.has(hostSessionId)) hadTempResourceContention = true;
          continue;
        }
        if (this.busyHostSessions.has(hostSessionId)) {
          hadTempResourceContention = true;
          continue;
        }
        if (!this.scheduler.canAcquireSlot(principal.role)) {
          if (this.scheduler.hasActiveRoleExecution(principal.role)) hadTempResourceContention = true;
          continue;
        }
        if (!this.scheduler.canReserveResidentSlot(hostSessionId, principal.role)) {
          if (this.hasAnyActiveRoleExecution()) hadTempResourceContention = true;
          continue;
        }
        if (this.budgetTracker.checkBudget(waveId).exhausted) {
          this.budgetTracker.enforceBudgetExhaustion(waveId);
          break;
        }

        processedCoordFingerprints.add(job.fingerprint);
        activeCoordAgents.add(job.agentId);
        dispatchedThisTick++;
        track(
          this.dispatchCoordinationTurn(job.agentId, {
            waveId,
            prompt: job.prompt,
            ...(options.signal ? { signal: options.signal } : {}),
          })
            .then(() => undefined)
            .catch((err) => {
              if (err instanceof BudgetExhaustedError) {
                this.budgetTracker.enforceBudgetExhaustion(waveId);
                return;
              }
              if (
                err instanceof EntityNotFoundError &&
                (err.message.includes('AgentRuntimeBinding') || err.message.includes('Provider'))
              ) {
                fatalDispatchError ??= err;
                processedCoordFingerprints.delete(job.fingerprint);
                return;
              }
              if (err instanceof AgoraCoreError && err.code === 'RESIDENT_EVICTION_FAILED') {
                fatalDispatchError ??= err;
                processedCoordFingerprints.delete(job.fingerprint);
                return;
              }
              if (
                err instanceof AgoraCoreError &&
                (err.statusCode === 429 ||
                  err.code === 'POOL_CAPACITY_EXHAUSTED' ||
                  err.code === 'SESSION_BUSY' ||
                  err.code === 'PROJECT_PAUSED')
              ) {
                processedCoordFingerprints.delete(job.fingerprint);
              }
            })
            .finally(() => {
              activeCoordAgents.delete(job.agentId);
            }),
        );
      }

      if (inFlight.size > 0) {
        await Promise.race([...inFlight]);
        if (fatalDispatchError) {
          if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
          throw fatalDispatchError;
        }
        continue;
      }

      if (fatalDispatchError) {
        throw fatalDispatchError;
      }

      // If there are live executions started outside this runWave loop, wait for them to finish before evaluating!
      const externalInFlight = this.getLiveExecutionPromisesForWave(waveId);
      if (externalInFlight.length > 0) {
        await Promise.race(externalInFlight);
        continue;
      }

      if (dispatchedThisTick === 0) {
        if (hadTempResourceContention) {
          await this.waitForWaveWakeup(500, options.signal);
          continue;
        }
        // Under real SystemClock, if this Wave has a pending active deadline (e.g. WaitGroup deadline), wait for timer wakeup!
        if (this.clock === SystemClock) {
          const nextWaveDeadline = this.getNextWaveDeadlineAt(waveId);
          if (nextWaveDeadline !== null) {
            const waitMs = Math.max(5, Math.min(nextWaveDeadline - this.clock.now() + 20, 60_000));
            this.scheduleNextTimeoutSweep();
            await this.waitForWaveWakeup(waitMs, options.signal);
            continue;
          }
        }
        break;
      }
    }

    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    this.budgetTracker.enforceBudgetExhaustion(waveId);
    return this.budgetTracker.evaluateWaveSummary(waveId);
  }

  /**
   * Dispatches a single Worker task Attempt with ZERO-WASTE pre-dispatch resource reservation
   * and atomic single-transaction finalization:
   *  - Validates task/wave/revision/resumeIntent/budget, directory lock availability, host-session exclusivity,
   *    role pool slot, AND local+global resident cap BEFORE creating an Attempt or incrementing `totalTurnsUsed`!
   *  - Atomically claims `resumeIntentId`, creates `Attempt`, acquires `DirectoryWriteLock`,
   *    marks undelivered human answers delivered, and persists `ExecutionIntent(status='pending_dispatch')`.
   *  - Commits terminal event, TurnRecord, ExecutionIntent, Attempt, same-gen lock release, WaitGroup & Rule C1,
   *    and task status (including paused `prePauseStatus`) in ONE atomic SQLite transaction!
   */
  async dispatchTaskAttempt(
    taskId: string,
    input: {
      readonly prompt: string | ((ctx: DispatchPromptContext) => string);
      readonly resumeIntentId?: string;
      readonly expectedTaskRevision?: number;
      readonly crashPoint?: SimulatedCrashPoint;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly attempt: Attempt;
    readonly executionIntent: ExecutionIntent;
    readonly terminalEvent: AgoraEvent;
  }> {
    if (!this.booted) this.boot();

    if (this.draining) throw new AgoraCoreError('UPGRADING', 409, '升级期间暂停新轮次');
    const taskBefore = this.store.getTask(taskId);
    if (!taskBefore) throw new EntityNotFoundError('Task', taskId);
    if (
      taskBefore.status === 'paused' ||
      taskBefore.status === 'cancelled' ||
      taskBefore.status === 'succeeded' ||
      taskBefore.status === 'needs_reconciliation' ||
      this.cancellingTasks.has(taskId)
    ) {
      throw new AgoraCoreError('TASK_NOT_RUNNABLE', 409, `Task "${taskId}" is in non-runnable status "${taskBefore.status}"`);
    }
    if (input.expectedTaskRevision !== undefined && taskBefore.revision !== input.expectedTaskRevision) {
      throw new AgoraCoreError(
        'STALE_TASK_REVISION',
        409,
        `Task "${taskId}" revision changed (${input.expectedTaskRevision} != ${taskBefore.revision})`,
      );
    }

    if (input.resumeIntentId) {
      const ri = this.store.getResumeIntent(input.resumeIntentId);
      if (!ri) throw new EntityNotFoundError('ResumeIntent', input.resumeIntentId);
      if (ri.taskId !== taskBefore.taskId) {
        throw new AgoraCoreError(
          'STALE_RESUME_INTENT',
          409,
          `ResumeIntent "${ri.intentId}" belongs to task "${ri.taskId}", not "${taskBefore.taskId}"`,
        );
      }
      if (ri.taskRevision !== taskBefore.revision) {
        this.store.cancelResumeIntent(ri.intentId);
        throw new AgoraCoreError(
          'STALE_TASK_REVISION',
          409,
          `ResumeIntent "${ri.intentId}" revision (${ri.taskRevision}) != current task revision (${taskBefore.revision})`,
        );
      }
    }

    const wave = this.store.getWave(taskBefore.waveId);
    if (!wave) throw new EntityNotFoundError('Wave', taskBefore.waveId);
    if (wave.cancelledByUser || this.cancellingWaves.has(wave.waveId)) {
      throw new AgoraCoreError('WAVE_CANCELLED', 409, `Wave "${wave.waveId}" is cancelled or cancelling`);
    }
    this.budgetTracker.assertCanSpawnNewWork(wave.waveId);

    const blockedProject = this.isProjectPausedOrArchived(taskBefore.projectId);
    if (blockedProject) {
      throw new AgoraCoreError(
        'PROJECT_PAUSED',
        409,
        `Project "${blockedProject.projectId}" is "${blockedProject.status}" and cannot dispatch task "${taskId}"`,
      );
    }

    const principal = this.store.getPrincipal(taskBefore.assignee);
    if (!principal || !principal.active) {
      throw new PolicyForbiddenError(`Assignee "${taskBefore.assignee}" is not an active principal`);
    }
    this.models.requireReady(principal.agentId, wave.waveId);
    const pool = taskPool(principal.role);
    if (principal.role === 'pm') {
      this.policyGate.validatePmTask(principal, taskBefore);
    }
    const binding = this.agentBindings.get(principal.agentId);
    if (!binding) throw new EntityNotFoundError('AgentRuntimeBinding', principal.agentId);
    const provider = this.getProvider(binding.engineKind);

    const hostSessionId = `${this.workspaceId}:${principal.agentId}`;
    const targetDir = this.resolveEffectiveTargetDir(taskBefore, principal);
    if (targetDir && this.store.getSetting('root')) {
      if (!principal.fileScope.writableRoots.includes(targetDir)) {
        throw new PolicyForbiddenError('Task target is not an authorized write root');
      }
      this.parallel.assertBound(taskBefore, targetDir);
    }

    // 0. Prevent reusing a live host connection currently tainted by an unconfirmed reconciliation or closing!
    if (this.isHostSessionTaintedByReconciliation(hostSessionId)) {
      throw new AgoraCoreError(
        'HOST_SESSION_RECONCILING',
        409,
        `Host session "${hostSessionId}" is quarantined pending reconciliation stop confirmation`,
      );
    }

    // 1. Fail fast on protected/held directory lock BEFORE checking pool capacity or creating Attempts!
    if (targetDir) {
      const existingLock = this.lockManager.inspect(targetDir);
      if (existingLock) {
        throw new DirectoryLockError(
          existingLock.status === 'reconciliation_protected' ? 'RECONCILIATION_PROTECTED' : 'LOCK_HELD',
          existingLock.targetDir,
          `Directory "${existingLock.targetDir}" is currently ${existingLock.status} by intent "${existingLock.intentId}"`,
        );
      }
    }

    // 2. Enforce host-session exclusivity BEFORE creating Attempt or burning budget!
    if (this.busyHostSessions.has(hostSessionId)) {
      throw new AgoraCoreError(
        'SESSION_BUSY',
        429,
        `Host session "${hostSessionId}" already has an active turn in progress`,
      );
    }

    const leaseId = `lease-${randomUUID().slice(0, 8)}`;
    // 3. Acquire role pool + maxParallelBranches slot
    const acquiredSlot = this.scheduler.tryAcquireSlot({
      role: pool,
      leaseId,
      waveId: wave.waveId,
      maxParallelBranches: wave.budget.maxParallelBranches,
    });
    if (!acquiredSlot) {
      throw new AgoraCoreError(
        'POOL_CAPACITY_EXHAUSTED',
        429,
        `No concurrency capacity available in pool="${pool}" in wave="${wave.waveId}"`,
      );
    }

    this.busyHostSessions.add(hostSessionId);

    // 4. Reserve resident process slot BEFORE creating Attempt or incrementing totalTurnsUsed (zero waste on 429!)
    let releaseResidentReservation: (() => void) | null = null;
    try {
      releaseResidentReservation = await this.scheduler.reserveResidentSlot(hostSessionId, principal.role);
    } catch (error) {
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
      throw error;
    }

    if (input.crashPoint === 'after_resume_intent_before_execution_intent') {
      if (input.resumeIntentId) {
        this.store.claimResumeIntent(input.resumeIntentId, leaseId, {
          taskId: taskBefore.taskId,
          taskRevision: taskBefore.revision,
        });
      }
      releaseResidentReservation();
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
      throw new SimulatedCrashError(input.crashPoint);
    }

    const turnId = `turn-${randomUUID().slice(0, 8)}`;

    let attempt!: Attempt;
    let executionIntent!: ExecutionIntent;
    let lockWriteGen = 0;
    let deliveredUserInputs: UserInputRecord[] = [];

    try {
      // Atomic pre-dispatch transaction: claim resume_intent + create Attempt + acquire DirectoryWriteLock
      // + persist ExecutionIntent + bind undelivered human answers + record turn budget!
      const committed = this.store.transaction(() => {
        const freshTask = this.store.getTask(taskId)!;
        const freshWave = this.store.getWave(freshTask.waveId)!;
        const blockedAfterWait = this.isProjectPausedOrArchived(freshTask.projectId);
        if (blockedAfterWait) {
          throw new AgoraCoreError(
            'PROJECT_PAUSED',
            409,
            `Project "${blockedAfterWait.projectId}" became "${blockedAfterWait.status}" before claim for task "${taskId}"`,
          );
        }
        if (
          freshWave.cancelledByUser ||
          this.cancellingWaves.has(freshWave.waveId) ||
          this.cancellingTasks.has(taskId) ||
          freshTask.status === 'paused' ||
          freshTask.status === 'cancelled' ||
          freshTask.status === 'succeeded' ||
          freshTask.status === 'needs_reconciliation'
        ) {
          throw new AgoraCoreError('TASK_NOT_RUNNABLE', 409, `Task "${taskId}" became "${freshTask.status}" before claim`);
        }
        if (input.expectedTaskRevision !== undefined && freshTask.revision !== input.expectedTaskRevision) {
          throw new AgoraCoreError('STALE_TASK_REVISION', 409, `Task "${taskId}" revision changed before claim`);
        }
        if (input.resumeIntentId) {
          const ri = this.store.getResumeIntent(input.resumeIntentId);
          if (!ri || ri.taskId !== freshTask.taskId || ri.taskRevision !== freshTask.revision) {
            if (ri) this.store.cancelResumeIntent(ri.intentId);
            throw new AgoraCoreError(
              'STALE_TASK_REVISION',
              409,
              `ResumeIntent "${input.resumeIntentId}" does not match current task revision ${freshTask.revision}`,
            );
          }
          const claimed = this.store.claimResumeIntent(input.resumeIntentId, leaseId, {
            taskId: freshTask.taskId,
            taskRevision: freshTask.revision,
          });
          if (!claimed) {
            throw new AgoraCoreError(
              'RESUME_INTENT_ALREADY_CLAIMED',
              409,
              `ResumeIntent "${input.resumeIntentId}" already claimed or cancelled`,
            );
          }
        }

        // Atomically check AND consume 1 Wave turn budget BEFORE creating Attempt/Intent/Lock!
        this.budgetTracker.consumeTurnOrThrow(wave.waveId);

        const att = this.store.createAttempt({
          taskId: freshTask.taskId,
          taskRevision: freshTask.revision,
          executorAgentId: principal.agentId,
          turnId,
        });
        const intentId = `ei-${randomUUID().slice(0, 8)}`;

        let writeGen = 0;
        if (targetDir) {
          const lock = this.lockManager.acquire({
            targetDir,
            intentId,
            attemptId: att.attemptId,
            taskId: freshTask.taskId,
            holderAgentId: principal.agentId,
          });
          writeGen = lock.writeGeneration;
        }

        const intent = this.store.createExecutionIntent({
          intentId,
          taskId: freshTask.taskId,
          attemptId: att.attemptId,
          targetDir,
          writeGeneration: writeGen,
          hostSessionId,
        });

        // Bind any undelivered answered `user_inputs` for this task to this Attempt durably!
        const undelivered = this.store.listUndeliveredAnsweredUserInputs({ taskId: freshTask.taskId });
        if (undelivered.length > 0) {
          this.store.markUserInputsDelivered(
            undelivered.map((u) => u.inputId),
            att.attemptId,
          );
        }

        this.store.updateTask(freshTask.taskId, { status: 'running' });
        return { att, intent, writeGen, undelivered };
      });

      attempt = committed.att;
      executionIntent = committed.intent;
      lockWriteGen = committed.writeGen;
      deliveredUserInputs = committed.undelivered;
    } catch (error) {
      releaseResidentReservation();
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
      throw error;
    }

    if (pool === 'worker') {
      this.budgetTracker.onWorkerBranchStarted(wave.waveId);
    }

    if (input.crashPoint === 'after_execution_intent_before_dispatch') {
      releaseResidentReservation();
      this.busyHostSessions.delete(hostSessionId);
      if (pool === 'worker') this.budgetTracker.onWorkerBranchEnded(wave.waveId);
      this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
      throw new SimulatedCrashError(input.crashPoint);
    }

    const attemptAbort = new AbortController();
    const onExternalAbort = () => attemptAbort.abort();
    if (input.signal) {
      if (input.signal.aborted) attemptAbort.abort();
      else input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let markSettled!: () => void;
    const settledPromise = new Promise<void>((r) => {
      markSettled = r;
    });
    const activeExec: ActiveTaskExecution = {
      baseCommit: this.parallel.baseline(taskBefore, targetDir),
      initialChanges: targetDir && this.store.getSetting('root') ? this.worktreeManager.dirtyPaths(targetDir) : null,
      targetDir,
      attemptId: attempt.attemptId,
      taskId,
      waveId: wave.waveId,
      agentId: principal.agentId,
      hostSessionId,
      turnId,
      provider,
      abortController: attemptAbort,
      turnDispatched: false,
      settledPromise,
      markSettled,
    };
    this.activeTaskExecutions.set(attempt.attemptId, activeExec);

    let terminalEvent: AgoraEvent | undefined;
    let externallyDispatched = false;

    // Resolve final prompt text with bound `attemptId` & delivered `human_answers`!
    const resolvedPrompt =
      typeof input.prompt === 'function'
        ? input.prompt({
            taskId,
            taskRevision: attempt.taskRevision,
            attemptId: attempt.attemptId,
            turnId,
            answeredUserInputs: deliveredUserInputs,
          })
        : `${input.prompt}${formatHumanAnswersSuffix(deliveredUserInputs)}`;

    try {
      const bound = await this.ensureSessionOpenWithReservedSlot(
        principal,
        binding,
        provider,
        hostSessionId,
        releaseResidentReservation,
        attemptAbort.signal,
        activeExec,
      );
      releaseResidentReservation = null;

      // Guard: if Wave or Task was cancelled while session was still opening, stop cleanly BEFORE startTurn!
      const waveNow = this.store.getWave(wave.waveId);
      if (
        attemptAbort.signal.aborted ||
        this.cancellingWaves.has(wave.waveId) ||
        this.cancellingTasks.has(taskId) ||
        waveNow?.cancelledByUser
      ) {
        const cancelledEv: AgoraEvent = {
          type: 'turn.cancelled',
          hostSessionId,
          turnId,
          reason: 'cancelled_before_dispatch',
          cancelRequested: true,
          executionOutcomeUnknown: false,
          timestamp: this.clock.now(),
        };
        this.store.transaction(() => {
          this.store.clearUserInputsDeliveredForAttempt(attempt.attemptId);
          executionIntent = this.store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: 'stopped_clean',
            nativeSessionId: bound.openResult.nativeSessionId,
            hostSessionId,
          });
          this.store.updateAttemptStatus(attempt.attemptId, 'cancelled');
          this.store.updateTask(taskId, { status: 'cancelled' });
          this.store.appendEvent('turn.terminal', {
            taskId,
            attemptId: attempt.attemptId,
            turnId,
            agentId: principal.agentId,
            pool,
            terminalType: cancelledEv.type,
            finalText: '',
            outcomeUnknown: false,
          });
          if (targetDir) {
            this.lockManager.release(targetDir, lockWriteGen);
          }
        });
        this.activeTaskExecutions.delete(attempt.attemptId);
        this.busyHostSessions.delete(hostSessionId);
        this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
        if (pool === 'worker') this.budgetTracker.onWorkerBranchEnded(wave.waveId);
        this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
        await this.scheduler.reclaimExcessIdleWorkers();
        return {
          attempt: this.store.getAttempt(attempt.attemptId)!,
          executionIntent: this.store.getExecutionIntent(executionIntent.intentId)!,
          terminalEvent: cancelledEv,
        };
      }

      externallyDispatched = true;
      executionIntent = this.store.updateExecutionIntent(executionIntent.intentId, {
        status: 'dispatched',
        nativeSessionId: bound.openResult.nativeSessionId,
        connectionInstanceId: bound.openResult.connectionInstanceId,
        connectionGeneration: bound.openResult.connectionGeneration,
        hostSessionId,
      });

      this.store.upsertTurnRecord({
        turnId,
        workspaceId: this.workspaceId,
        hostSessionId,
        connectionInstanceId: bound.openResult.connectionInstanceId,
        connectionGeneration: bound.openResult.connectionGeneration,
        nativeSessionId: bound.openResult.nativeSessionId,
        nativeTurnOrRpcId: null,
        terminalStatus: 'running',
        startedAt: this.clock.now(),
        endedAt: null,
      });

      this.runningAttempts.set(attempt.attemptId, { hostSessionId, turnId, provider });
      activeExec.turnDispatched = true;
      this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });

      const stream = provider.startTurn(hostSessionId, { turnId, prompt: this.withPendingInstructions(principal.agentId, resolvedPrompt) }, attemptAbort.signal);

      if (input.crashPoint === 'after_dispatch_before_result') {
        this.runningAttempts.delete(attempt.attemptId);
        this.activeTaskExecutions.delete(attempt.attemptId);
        this.busyHostSessions.delete(hostSessionId);
        this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
        if (pool === 'worker') this.budgetTracker.onWorkerBranchEnded(wave.waveId);
        this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
        throw new SimulatedCrashError(input.crashPoint);
      }

      for await (const ev of stream) {
        if (ev.type === 'message.delta' || ev.type === 'thinking.delta' || ev.type === 'tool.progress') {
          const delta: TransientStreamDelta = {
            daemonEpoch: this.store.daemonEpoch,
            workspaceId: this.workspaceId,
            hostSessionId,
            turnId,
            deltaType: ev.type,
            delta: ev.type === 'tool.progress' ? ev.outputDelta : ev.delta,
            ...(ev.type === 'tool.progress' ? { toolCallId: ev.toolCallId } : {}),
            timestamp: ev.timestamp,
          };
          for (const sub of this.subscribers) {
            sub.onTransientDelta?.(delta);
          }
          continue;
        }

        if (ev.type === 'turn.started') {
          this.store.upsertTurnRecord({
            turnId,
            workspaceId: this.workspaceId,
            hostSessionId,
            connectionInstanceId: bound.openResult.connectionInstanceId,
            connectionGeneration: bound.openResult.connectionGeneration,
            nativeSessionId: bound.openResult.nativeSessionId,
            nativeTurnOrRpcId: ev.nativeTurnOrRpcId ?? null,
            terminalStatus: 'running',
            startedAt: attempt.startedAt,
            endedAt: null,
          });
          this.store.appendEvent('turn.started', {
            taskId,
            attemptId: attempt.attemptId,
            turnId,
            agentId: principal.agentId,
            role: principal.role,
            pool,
            scheduler: this.scheduler.getStatusSnapshot(this.store),
          });
        } else if (ev.type === 'approval.requested') {
          await this.handleToolApproval(hostSessionId, attempt.attemptId, binding, ev);
        } else if (ev.type === 'approval.resolved') {
          this.approvalHub.recordNativeApprovalResolution(ev.ref, ev.deliveryState);
          const stillPending = this.store
            .listApprovals({ decisionState: 'pending' })
            .some((a) => a.hostSessionId === hostSessionId);
          this.scheduler.touchResidentSession(hostSessionId, { hasPendingApproval: stillPending });
        } else if (ev.type === 'user_input.requested') {
          this.approvalHub.recordUserInputRequest({
            waveId: wave.waveId,
            taskId,
            attemptId: attempt.attemptId,
            hostSessionId,
            nativeRef: ev.ref,
            isBlocking: ev.isBlocking,
            questions: ev.questions,
            timeoutMs: ev.autoResolutionMs ?? null,
          });
          if (ev.isBlocking && this.userInputPolicy === 'suspend_for_new_attempt') {
            void provider.cancelTurn(hostSessionId, turnId);
          }
        } else if (ev.type === 'message.final') {
          this.store.appendEvent('turn.message_final', {
            taskId,
            attemptId: attempt.attemptId,
            turnId,
            agentId: principal.agentId,
            text: ev.text,
          });
        } else if (ev.type === 'tool.completed') {
          this.store.appendEvent('turn.tool_completed', {
            taskId,
            attemptId: attempt.attemptId,
            turnId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            status: ev.status,
          });
        } else if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
          terminalEvent = ev;
        }
      }

      if (!terminalEvent) {
        terminalEvent = {
          type: 'turn.failed',
          hostSessionId,
          turnId,
          code: 'STREAM_ENDED_WITHOUT_TERMINAL',
          message: 'Adapter event stream ended without emitting a terminal event',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: this.clock.now(),
        };
      }

      const finalEv = terminalEvent;
      const outcomeUnknown =
        (finalEv.type === 'turn.failed' || finalEv.type === 'turn.cancelled') &&
        finalEv.executionOutcomeUnknown === true;

      const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
      // Single atomic SQLite finalization transaction!
      this.store.transaction(() => {
        if (issue) this.models.block(principal.agentId, wave.waveId, issue, binding);
        this.store.upsertTurnRecord({
          turnId,
          workspaceId: this.workspaceId,
          hostSessionId,
          connectionInstanceId: bound.openResult.connectionInstanceId,
          connectionGeneration: bound.openResult.connectionGeneration,
          nativeSessionId: bound.openResult.nativeSessionId,
          terminalStatus:
            outcomeUnknown
              ? 'unknown'
              : finalEv.type === 'turn.completed'
                ? 'completed'
                : finalEv.type === 'turn.cancelled'
                  ? 'cancelled'
                  : 'failed',
          ...('usage' in finalEv && finalEv.usage ? { usage: finalEv.usage } : {}),
          startedAt: attempt.startedAt,
          endedAt: this.clock.now(),
        });

        this.store.appendEvent('turn.terminal', {
          taskId,
          attemptId: attempt.attemptId,
          turnId,
          agentId: principal.agentId,
          pool,
          terminalType: finalEv.type,
          finalText: 'finalText' in finalEv ? (finalEv.finalText ?? '') : '',
          outcomeUnknown,
        });

        if (outcomeUnknown) {
          executionIntent = this.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
        } else {
          executionIntent = this.store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: finalEv.type === 'turn.completed' ? 'stopped_complete' : 'stopped_clean',
          });
          this.store.updateAttemptStatus(
            attempt.attemptId,
            finalEv.type === 'turn.completed'
              ? 'succeeded'
              : finalEv.type === 'turn.cancelled'
                ? 'cancelled'
                : 'failed',
          );

          if (targetDir) {
            this.lockManager.release(targetDir, lockWriteGen);
          }

          const latestWave = this.store.getWave(wave.waveId);
          const cancelledByUser = Boolean(
            latestWave?.cancelledByUser || this.cancellingWaves.has(wave.waveId) || this.cancellingTasks.has(taskId),
          );

          if (cancelledByUser) {
            for (const ui of this.store.listUserInputs({ taskId, status: 'pending' })) {
              this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
            }
            const curTask = this.store.getTask(taskId);
            if (curTask && curTask.status !== 'succeeded' && curTask.status !== 'needs_reconciliation') {
              this.store.updateTask(taskId, { status: 'cancelled' });
            }
          } else {
            this.waitGroupEngine.markOriginTurnEnded(turnId);
            const uiOutcome = this.approvalHub.onOriginTurnConfirmedEnded(taskId, attempt.attemptId);
            if (uiOutcome.action === 'consume_buffered_answer_and_resume') {
              this.waitGroupEngine.onHumanBlockResolved(taskId);
            }

            const computePostTurnStatus = () => {
              if (finalEv.type === 'turn.failed') return issue || finalEv.retriable ? ('ready' as const) : ('failed' as const);
              if (finalEv.type === 'turn.cancelled') return 'cancelled' as const;
              return 'awaiting_review' as const;
            };

            const taskAfterHooks = this.store.getTask(taskId);
            if (taskAfterHooks) {
              if (taskAfterHooks.status === 'running') {
                this.store.updateTask(taskId, { status: computePostTurnStatus() });
              } else if (taskAfterHooks.status === 'paused' && taskAfterHooks.prePauseStatus === 'running') {
                // Save real post-turn outcome into prePauseStatus so unpause never restores stale `running`!
                this.store.updateTask(taskId, { prePauseStatus: computePostTurnStatus() });
              }
            }
          }

          this.budgetTracker.enforceBudgetExhaustion(wave.waveId);
        }
      });

      // Release execution lease; if outcomeUnknown, transfer Worker capacity into reconciling reservation (Rev 2.3 §5.1)!
      this.runningAttempts.delete(attempt.attemptId);
      this.activeTaskExecutions.delete(attempt.attemptId);
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
      if (outcomeUnknown && pool === 'worker') {
        this.scheduler.acquireReconcilingSlot(executionIntent.intentId);
      }
      if (pool === 'worker') this.budgetTracker.onWorkerBranchEnded(wave.waveId);
      this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
      this.budgetTracker.enforceBudgetExhaustion(wave.waveId);
      await this.scheduler.reclaimExcessIdleWorkers();

      if (input.crashPoint === 'after_commit_before_receipt') {
        throw new SimulatedCrashError(input.crashPoint);
      }

      return {
        attempt: this.store.getAttempt(attempt.attemptId)!,
        executionIntent: this.store.getExecutionIntent(executionIntent.intentId)!,
        terminalEvent: finalEv,
      };
    } catch (error) {
      if (releaseResidentReservation) {
        releaseResidentReservation();
        releaseResidentReservation = null;
      }
      if (!(error instanceof SimulatedCrashError)) {
        this.runningAttempts.delete(attempt.attemptId);
        this.activeTaskExecutions.delete(attempt.attemptId);
        this.busyHostSessions.delete(hostSessionId);
        this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });

        if (externallyDispatched) {
          // Rule C2: exception AFTER external dispatch without confirmed clean stop -> NEVER release write lock & hold reconciling capacity!
          if (pool === 'worker') {
            this.scheduler.acquireReconcilingSlot(executionIntent.intentId);
          }
          this.store.transaction(() => {
            this.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
            this.store.appendEvent('turn.terminal', {
              taskId,
              attemptId: attempt.attemptId,
              turnId,
              agentId: principal.agentId,
              pool,
              terminalType: 'turn.failed',
              finalText: '',
              outcomeUnknown: true,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } else {
          // Failed BEFORE external dispatch (e.g. IsolationRequirementError) -> clean stop, release lock, unmark delivered answers!
          const issue = modelFailure(error);
          if (issue) this.models.block(principal.agentId, wave.waveId, issue, binding);
          const isCapacityRetryable = !!issue ||
            error instanceof AgoraCoreError && (error.statusCode === 429 || error.code === 'POOL_CAPACITY_EXHAUSTED');
          this.store.transaction(() => {
            this.store.clearUserInputsDeliveredForAttempt(attempt.attemptId);
            this.store.updateExecutionIntent(executionIntent.intentId, {
              status: 'completed',
              stopEvidence: 'stopped_clean',
            });
            this.store.updateAttemptStatus(attempt.attemptId, 'failed');
            const curTask = this.store.getTask(taskId);
            if (curTask && curTask.status === 'running') {
              this.store.updateTask(taskId, { status: isCapacityRetryable ? 'ready' : 'failed' });
            }
            if (targetDir) {
              this.lockManager.release(targetDir, lockWriteGen);
            }
          });
        }

        if (pool === 'worker') this.budgetTracker.onWorkerBranchEnded(wave.waveId);
        this.scheduler.releaseSlot(pool, leaseId, wave.waveId);
      }
      throw error;
    } finally {
      if (input.signal) input.signal.removeEventListener('abort', onExternalAbort);
      this.closeStaleModelSession(principal.agentId);
      activeExec.markSettled();
    }
  }

  /**
   * Dispatches a Chief or PM coordination turn using its dedicated role pool (`chief` / `pm`).
   * Enforces host-session exclusivity, pre-open resident reservation, native approval / blocking user_input
   * visibility in Wave summaries, missing-terminal guard, and post-turn Wave budget exhaustion settlement!
   */
  async dispatchCoordinationTurn(
    agentId: string,
    input: { readonly waveId?: string; readonly prompt: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly turnId: string; readonly terminalEvent: AgoraEvent }> {
    if (!this.booted) this.boot();
    if (this.draining) throw new AgoraCoreError('UPGRADING', 409, '升级期间暂停新轮次');
    const principal = this.store.getPrincipal(agentId);
    if (!principal || !principal.active || principal.role === 'worker') {
      throw new PolicyForbiddenError(`Agent "${agentId}" is not an active Chief or PM coordinator`);
    }
    if (principal.projectId) {
      const blockedProject = this.isProjectPausedOrArchived(principal.projectId);
      if (blockedProject) {
        throw new AgoraCoreError(
          'PROJECT_PAUSED',
          409,
          `Project "${blockedProject.projectId}" is "${blockedProject.status}" and cannot dispatch coordination turn for "${agentId}"`,
        );
      }
    }
    this.models.requireReady(agentId, input.waveId);
    const binding = this.agentBindings.get(agentId);
    if (!binding) throw new EntityNotFoundError('AgentRuntimeBinding', agentId);
    const provider = this.getProvider(binding.engineKind);

    if (input.waveId) {
      const wave = this.store.getWave(input.waveId);
      if (wave?.cancelledByUser || this.cancellingWaves.has(input.waveId)) {
        throw new AgoraCoreError('WAVE_CANCELLED', 409, `Wave "${input.waveId}" is cancelled or cancelling`);
      }
      this.budgetTracker.assertCanSpawnNewWork(input.waveId);
    }

    const hostSessionId = `${this.workspaceId}:${principal.agentId}`;
    if (this.isHostSessionTaintedByReconciliation(hostSessionId)) {
      throw new AgoraCoreError(
        'HOST_SESSION_RECONCILING',
        409,
        `Host session "${hostSessionId}" is quarantined pending reconciliation stop confirmation`,
      );
    }
    if (this.busyHostSessions.has(hostSessionId)) {
      throw new AgoraCoreError('SESSION_BUSY', 429, `Host session "${hostSessionId}" already has an active turn`);
    }

    const leaseId = `coord-${randomUUID().slice(0, 8)}`;
    const acquired = this.scheduler.tryAcquireSlot({ role: principal.role, leaseId });
    if (!acquired) {
      throw new AgoraCoreError('POOL_CAPACITY_EXHAUSTED', 429, `Coordinator pool "${principal.role}" is full`);
    }

    this.busyHostSessions.add(hostSessionId);
    let releaseResidentReservation: (() => void) | null = null;
    try {
      releaseResidentReservation = await this.scheduler.reserveResidentSlot(hostSessionId, principal.role);
    } catch (error) {
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.releaseSlot(principal.role, leaseId);
      throw error;
    }

    const turnId = `turn-${randomUUID().slice(0, 8)}`;

    // Re-check Wave cancellation IMMEDIATELY after awaiting resident eviction (before consuming turn budget or opening session!)
    if (
      input.signal?.aborted ||
      (input.waveId && (this.cancellingWaves.has(input.waveId) || this.store.getWave(input.waveId)?.cancelledByUser))
    ) {
      releaseResidentReservation();
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.releaseSlot(principal.role, leaseId);
      return {
        turnId,
        terminalEvent: {
          type: 'turn.cancelled',
          hostSessionId,
          turnId,
          reason: 'cancelled_before_dispatch',
          cancelRequested: true,
          executionOutcomeUnknown: false,
          timestamp: this.clock.now(),
        },
      };
    }

    const coordAttemptId = `coord:${turnId}`;
    let undeliveredCoordAnswers: UserInputRecord[] = [];
    try {
      undeliveredCoordAnswers = this.store.transaction(() => {
        if (principal.projectId) {
          const blockedAfterWait = this.isProjectPausedOrArchived(principal.projectId);
          if (blockedAfterWait) {
            throw new AgoraCoreError(
              'PROJECT_PAUSED',
              409,
              `Project "${blockedAfterWait.projectId}" became "${blockedAfterWait.status}" before dispatch for "${agentId}"`,
            );
          }
        }
        if (input.waveId) {
          const freshWave = this.store.getWave(input.waveId);
          if (!freshWave) throw new EntityNotFoundError('Wave', input.waveId);
          if (freshWave.cancelledByUser || this.cancellingWaves.has(input.waveId)) {
            throw new AgoraCoreError('WAVE_CANCELLED', 409, `Wave "${input.waveId}" is cancelled or cancelling`);
          }
          this.budgetTracker.consumeTurnOrThrow(input.waveId);
        }
        const undelivered = this.store.listUndeliveredAnsweredUserInputs({
          hostSessionId,
          ...(input.waveId ? { waveId: input.waveId } : {}),
        });
        if (undelivered.length > 0) {
          this.store.markUserInputsDelivered(
            undelivered.map((u) => u.inputId),
            coordAttemptId,
          );
        }
        return undelivered;
      });
    } catch (error) {
      releaseResidentReservation();
      this.busyHostSessions.delete(hostSessionId);
      this.scheduler.releaseSlot(principal.role, leaseId);
      throw error;
    }

    const coordAbort = new AbortController();
    const onExternalAbort = () => coordAbort.abort();
    if (input.signal) {
      if (input.signal.aborted) coordAbort.abort();
      else input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let markSettled!: () => void;
    const settledPromise = new Promise<void>((r) => {
      markSettled = r;
    });
    const activeCoord: ActiveCoordinationExecution = {
      turnId,
      ...(input.waveId ? { waveId: input.waveId } : {}),
      agentId,
      hostSessionId,
      provider,
      abortController: coordAbort,
      turnDispatched: false,
      settledPromise,
      markSettled,
    };
    this.activeCoordinationExecutions.set(turnId, activeCoord);

    const startedAt = this.clock.now();
    const resolvedPrompt = `${input.prompt}${formatHumanAnswersSuffix(undeliveredCoordAnswers)}`;
    let externallyDispatched = false;

    try {
      const bound = await this.ensureSessionOpenWithReservedSlot(
        principal,
        binding,
        provider,
        hostSessionId,
        releaseResidentReservation,
        coordAbort.signal,
        undefined,
        input.prompt.startsWith('[COORD:REVIEW_ARTIFACT]') ||
          !!(input.waveId && this.store.getSetting('readOnly.wave:' + input.waveId)),
      );
      releaseResidentReservation = null;

      if (
        coordAbort.signal.aborted ||
        (input.waveId && (this.cancellingWaves.has(input.waveId) || this.store.getWave(input.waveId)?.cancelledByUser))
      ) {
        this.store.clearUserInputsDeliveredForAttempt(coordAttemptId);
        const cancelledEv: AgoraEvent = {
          type: 'turn.cancelled',
          hostSessionId,
          turnId,
          reason: 'cancelled_before_dispatch',
          cancelRequested: true,
          executionOutcomeUnknown: false,
          timestamp: this.clock.now(),
        };
        return { turnId, terminalEvent: cancelledEv };
      }

      this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
      activeCoord.turnDispatched = true;
      externallyDispatched = true;

      let terminalEvent: AgoraEvent | undefined;
      for await (const ev of provider.startTurn(hostSessionId, { turnId, prompt: this.withPendingInstructions(principal.agentId, resolvedPrompt) }, coordAbort.signal)) {
        if (ev.type === 'message.delta' || ev.type === 'thinking.delta' || ev.type === 'tool.progress') {
          for (const sub of this.subscribers) {
            sub.onTransientDelta?.({
              daemonEpoch: this.store.daemonEpoch,
              workspaceId: this.workspaceId,
              hostSessionId,
              turnId,
              deltaType: ev.type,
              delta: ev.type === 'tool.progress' ? ev.outputDelta : ev.delta,
              ...(ev.type === 'tool.progress' ? { toolCallId: ev.toolCallId } : {}),
              timestamp: ev.timestamp,
            });
          }
        } else if (ev.type === 'turn.started') {
          this.store.upsertTurnRecord({
            turnId,
            workspaceId: this.workspaceId,
            hostSessionId,
            connectionInstanceId: bound.openResult.connectionInstanceId,
            connectionGeneration: bound.openResult.connectionGeneration,
            nativeSessionId: bound.openResult.nativeSessionId,
            nativeTurnOrRpcId: ev.nativeTurnOrRpcId ?? null,
            terminalStatus: 'running',
            startedAt,
            endedAt: null,
          });
          this.store.appendEvent('turn.started', {
            turnId,
            agentId,
            role: principal.role,
            scheduler: this.scheduler.getStatusSnapshot(this.store),
          });
        } else if (ev.type === 'approval.requested') {
          await this.handleToolApproval(hostSessionId, coordAttemptId, binding, ev);
        } else if (ev.type === 'approval.resolved') {
          this.approvalHub.recordNativeApprovalResolution(ev.ref, ev.deliveryState);
          const stillPending = this.store
            .listApprovals({ decisionState: 'pending' })
            .some((a) => a.hostSessionId === hostSessionId);
          this.scheduler.touchResidentSession(hostSessionId, { hasPendingApproval: stillPending });
        } else if (ev.type === 'user_input.requested') {
          this.approvalHub.recordUserInputRequest({
            waveId: input.waveId ?? null,
            taskId: coordAttemptId,
            attemptId: coordAttemptId,
            hostSessionId,
            nativeRef: ev.ref,
            isBlocking: ev.isBlocking,
            questions: ev.questions,
            timeoutMs: ev.autoResolutionMs ?? null,
          });
          if (ev.isBlocking && this.userInputPolicy === 'suspend_for_new_attempt') {
            void provider.cancelTurn(hostSessionId, turnId);
          }
        } else if (ev.type === 'tool.completed') {
          this.store.appendEvent('turn.tool_completed', {
            turnId,
            agentId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            status: ev.status,
          });
        } else if (ev.type === 'message.final') {
          this.store.appendEvent('turn.message_final', { turnId, agentId, text: ev.text });
        } else if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
          terminalEvent = ev;
        }
      }

      if (!terminalEvent) {
        terminalEvent = {
          type: 'turn.failed',
          hostSessionId,
          turnId,
          code: 'STREAM_ENDED_WITHOUT_TERMINAL',
          message: 'Coordination adapter stream ended without emitting a terminal event',
          retriable: false,
          executionOutcomeUnknown: true,
          timestamp: this.clock.now(),
        };
      }

      const finalEv = terminalEvent;
      const outcomeUnknown =
        (finalEv.type === 'turn.failed' || finalEv.type === 'turn.cancelled') &&
        finalEv.executionOutcomeUnknown === true;

      this.store.transaction(() => {
        this.store.upsertTurnRecord({
          turnId,
          workspaceId: this.workspaceId,
          hostSessionId,
          connectionInstanceId: bound.openResult.connectionInstanceId,
          connectionGeneration: bound.openResult.connectionGeneration,
          nativeSessionId: bound.openResult.nativeSessionId,
          terminalStatus:
            outcomeUnknown
              ? 'unknown'
              : finalEv.type === 'turn.completed'
                ? 'completed'
                : finalEv.type === 'turn.cancelled'
                  ? 'cancelled'
                  : 'failed',
          ...('usage' in finalEv && finalEv.usage ? { usage: finalEv.usage } : {}),
          startedAt,
          endedAt: this.clock.now(),
        });

        this.store.appendEvent('turn.terminal', {
          turnId,
          agentId,
          terminalType: finalEv.type,
          finalText: 'finalText' in finalEv ? (finalEv.finalText ?? '') : '',
          outcomeUnknown,
        });

        if (input.waveId) {
          const latestWave = this.store.getWave(input.waveId);
          if (latestWave?.cancelledByUser || this.cancellingWaves.has(input.waveId)) {
            for (const ui of this.store.listUserInputs({ taskId: coordAttemptId, status: 'pending' })) {
              this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
            }
          }
          // Settle Wave budget exhaustion after coordination turns too (Rev 2.3 §5.2)!
          this.budgetTracker.enforceBudgetExhaustion(input.waveId);
        }
      });

      const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
      if (issue) this.models.block(agentId, input.waveId, issue, binding);
      return { turnId, terminalEvent: finalEv };
    } catch (error) {
      if (!externallyDispatched) {
        const issue = modelFailure(error);
        if (issue) this.models.block(agentId, input.waveId, issue, binding);
        // Mirror Worker pre-dispatch rollback: session/turn never started -> release delivered human answers!
        this.store.clearUserInputsDeliveredForAttempt(coordAttemptId);
      }
      throw error;
    } finally {
      if (releaseResidentReservation) {
        releaseResidentReservation();
        releaseResidentReservation = null;
      }
      this.activeCoordinationExecutions.delete(turnId);
      this.busyHostSessions.delete(hostSessionId);
      if (input.signal) input.signal.removeEventListener('abort', onExternalAbort);
      this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
      this.scheduler.releaseSlot(principal.role, leaseId);
      if (input.waveId) {
        this.budgetTracker.enforceBudgetExhaustion(input.waveId);
      }
      await this.scheduler.reclaimExcessIdleWorkers();
      this.closeStaleModelSession(agentId);
      activeCoord.markSettled();
    }
  }

  /** Submits a fixed-version Artifact candidate for independent review (Rev 2.2 Rule D). */
  submitArtifact(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly taskId: string;
      readonly attemptId: string;
      readonly kind: Artifact['kind'];
      readonly versionRef: string;
      readonly evidence?: string;
      readonly checksPassed: boolean | null;
    },
  ): { readonly replayed: boolean; readonly artifact: Artifact } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'artifact.submit',
      payload: input,
      handler: () => {
        const task = this.store.getTask(input.taskId);
        if (!task) throw new EntityNotFoundError('Task', input.taskId);
        if (verified.agentId !== task.assignee || (verified.role !== 'chief' && task.projectId !== verified.projectId)) {
          throw new PolicyForbiddenError('Only the assigned project member can submit the task deliverable');
        }
        const attempt = this.store.getAttempt(input.attemptId);
        if (!attempt || attempt.taskId !== task.taskId) {
          throw new EntityNotFoundError('Attempt', input.attemptId);
        }
        if (attempt.taskRevision !== task.revision) {
          throw new AgoraCoreError(
            'STALE_ATTEMPT_REVISION',
            409,
            `Attempt "${attempt.attemptId}" (rev=${attempt.taskRevision}) cannot submit artifact for task "${task.taskId}" (rev=${task.revision})`,
          );
        }

        if (!input.versionRef.trim() || (input.evidence?.length ?? 0) > 8000) {
          throw new AgoraCoreError('INVALID_DELIVERY', 400, 'A version and at most 8000 characters of evidence are required');
        }
        const evidence = this.parallel.evidence(task, input, this.activeTaskExecutions.get(input.attemptId));
        const artifact = this.store.createArtifact({ ...input, evidence });
        if (task.status !== 'succeeded' && task.status !== 'cancelled' && attempt.status === 'succeeded') {
          this.store.updateTask(task.taskId, { status: 'awaiting_review' });
        }
        return artifact;
      },
    });
    return { replayed, artifact: result };
  }

  /**
   * Independent fixed-version artifact review (Rev 2.2 Rule D):
   *  - Refuses premature verdict (`409 ATTEMPT_STILL_RUNNING`) while the producing attempt has not settled cleanly!
   *  - Historical `Artifact(v1)` verdict is immutable audit truth.
   *  - ONLY the first transition from `pending -> accepted|rejected` advances task status / bumps revision!
   */
  reviewArtifact(
    acceptor: AgentPrincipal,
    commandId: string,
    input: { readonly artifactId: string; readonly verdict: 'accepted' | 'rejected'; readonly note?: string },
  ): { readonly replayed: boolean; readonly artifact: Artifact; readonly taskStatus: string } {
    const verified = this.policyGate.assertPrincipalActive(acceptor);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'artifact.review',
      payload: input,
      handler: () => {
        const art = this.store.getArtifact(input.artifactId);
        if (!art) throw new EntityNotFoundError('Artifact', input.artifactId);
        const task = this.store.getTask(art.taskId);
        if (!task) throw new EntityNotFoundError('Task', art.taskId);
        if (verified.role === 'pm' && verified.agentId === task.assignee) {
          throw new PolicyForbiddenError('A PM cannot review their own deliverable');
        }
        if (task.acceptor !== verified.agentId && verified.role !== 'chief') {
          throw new PolicyForbiddenError(
            `Agent "${verified.agentId}" is not the designated acceptor "${task.acceptor}" for task "${task.taskId}"`,
          );
        }

        // Unified final-acceptance eligibility gate (shared with collectPendingCoordinationJobs, re-checked atomically here!)
        const eligibility = this.checkArtifactReviewEligibility(art, task);
        if (!eligibility.eligible) {
          throw eligibility.error;
        }

        const { changed, artifact: updated } = this.store.recordArtifactVerdict(
          art.artifactId,
          input.verdict,
          actorKey,
          input.note,
        );
        if (!changed) {
          throw new AlreadyDecidedError('Artifact', art.artifactId, updated.verdict);
        }

        if (this.parallel.review(task, updated)) {
          // Approval of a branch does not satisfy a dependency on the integrated result.
          this.store.updateTask(task.taskId, { status: 'pending' });
          return { artifact: updated, taskStatus: 'pending' };
        }
        const nextTask =
          updated.verdict === 'accepted'
            ? this.store.updateTask(task.taskId, { status: 'succeeded' })
            : this.store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
        if (updated.verdict === 'accepted') {
          this.waitGroupEngine.onTargetTaskSucceeded(task.taskId);
        }
        return { artifact: updated, taskStatus: nextTask.status };
      },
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
    const res = await this.approvalHub.decideApproval(actorKey, commandId, input, async (hostSessionId, ref, decision) => {
      const bound = this.boundSessions.get(hostSessionId);
      if (!bound) return 'stale';
      return bound.provider.respondApproval(hostSessionId, ref, decision);
    });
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
        this.runningAttempts.has(attemptId) ||
        this.activeTaskExecutions.has(attemptId) ||
        this.activeCoordinationExecutions.has(attemptId.replace(/^coord:/, '')),
      deliverInTurn: async (hostSessionId, ref, answers) => {
        const bound = this.boundSessions.get(hostSessionId);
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
      const bound = this.boundSessions.get(hostSessionId);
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

  /**
   * Cancels a task: validates idempotency & mutates DB FIRST so a 409 conflict leaves ZERO stale in-memory flags!
   */
  cancelTask(actorKey: ActorKey, commandId: string, taskId: string): { readonly replayed: boolean; readonly cancelled: boolean } {
    const activeForTask = [...this.activeTaskExecutions.values()].filter((e) => e.taskId === taskId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'task.cancel',
      payload: { taskId },
      handler: () => {
        const task = this.store.getTask(taskId);
        if (!task) throw new EntityNotFoundError('Task', taskId);
        if (activeForTask.length === 0) {
          this.store.updateTask(taskId, { status: 'cancelled', bumpRevision: true });
        } else {
          for (const exec of activeForTask) {
            this.store.updateAttemptStatus(exec.attemptId, 'cancelling');
          }
        }
        for (const wg of this.store.listWaitGroups({ taskId, status: 'collecting' })) {
          this.store.updateWaitGroup(wg.waitGroupId, { status: 'cancelled', unreachableReason: 'cancelled' });
        }
        for (const ri of this.store.listResumeIntents('queued')) {
          if (ri.taskId === taskId) this.store.cancelResumeIntent(ri.intentId);
        }
        for (const ui of this.store.listUserInputs({ taskId, status: 'pending' })) {
          this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
        }
        return true;
      },
    });

    if (!replayed) {
      this.notifyWaveWakeups();
    }
    if (!replayed && activeForTask.length > 0) {
      this.cancellingTasks.add(taskId);
      for (const exec of activeForTask) {
        exec.abortController.abort();
        if (exec.turnDispatched) {
          void exec.provider.cancelTurn(exec.hostSessionId, exec.turnId).catch(() => {});
        }
      }
      void Promise.allSettled(activeForTask.map((e) => e.settledPromise)).finally(() => {
        this.cancellingTasks.delete(taskId);
      });
    }

    return { replayed, cancelled: result };
  }

  /**
   * Cancels a Wave: validates idempotency & mutates DB FIRST so a 409 conflict leaves ZERO stale in-memory flags!
   */
  cancelWave(actorKey: ActorKey, commandId: string, waveId: string): { readonly replayed: boolean; readonly summary: WaveRunSummary } {
    const activeExecs = [...this.activeTaskExecutions.values()].filter((e) => e.waveId === waveId);
    const activeTaskIdSet = new Set(activeExecs.map((e) => e.taskId));
    const activeCoords = [...this.activeCoordinationExecutions.values()].filter((c) => c.waveId === waveId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'wave.cancel',
      payload: { waveId },
      handler: () => {
        const wave = this.store.getWave(waveId);
        if (!wave) throw new EntityNotFoundError('Wave', waveId);
        this.store.updateWave(waveId, { cancelledByUser: true });
        const waveTasks = this.store.listTasks({ waveId });
        const waveTaskIds = new Set(waveTasks.map((t) => t.taskId));
        for (const task of waveTasks) {
          if (activeTaskIdSet.has(task.taskId)) {
            for (const exec of activeExecs) {
              if (exec.taskId === task.taskId) {
                this.store.updateAttemptStatus(exec.attemptId, 'cancelling');
              }
            }
          } else if (task.status !== 'succeeded' && task.status !== 'cancelled' && task.status !== 'needs_reconciliation') {
            this.store.updateTask(task.taskId, { status: 'cancelled', bumpRevision: true });
          }
          for (const wg of this.store.listWaitGroups({ taskId: task.taskId, status: 'collecting' })) {
            this.store.updateWaitGroup(wg.waitGroupId, { status: 'cancelled', unreachableReason: 'cancelled' });
          }
          for (const ri of this.store.listResumeIntents('queued')) {
            if (ri.taskId === task.taskId) this.store.cancelResumeIntent(ri.intentId);
          }
        }
        for (const ui of this.store.listUserInputs({ status: 'pending' })) {
          if (waveTaskIds.has(ui.taskId) || ui.waveId === waveId) {
            this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
          }
        }
        return this.budgetTracker.evaluateWaveSummary(waveId);
      },
    });

    if (!replayed) {
      this.notifyWaveWakeups();
    }
    if (!replayed && (activeExecs.length > 0 || activeCoords.length > 0)) {
      this.cancellingWaves.add(waveId);
      for (const exec of activeExecs) {
        exec.abortController.abort();
        if (exec.turnDispatched) {
          void exec.provider.cancelTurn(exec.hostSessionId, exec.turnId).catch(() => {});
        }
      }
      for (const coord of activeCoords) {
        coord.abortController.abort();
        if (coord.turnDispatched) {
          void coord.provider.cancelTurn(coord.hostSessionId, coord.turnId).catch(() => {});
        }
      }
      void Promise.allSettled([
        ...activeExecs.map((e) => e.settledPromise),
        ...activeCoords.map((c) => c.settledPromise),
      ]).finally(() => {
        this.cancellingWaves.delete(waveId);
      });
    }

    return { replayed, summary: result };
  }

  /** Awaits completion of any in-flight cancellations for `waveId` and returns the settled summary. */
  async waitForWaveCancellation(waveId: string): Promise<WaveRunSummary> {
    const activeExecs = [...this.activeTaskExecutions.values()].filter((e) => e.waveId === waveId);
    const activeCoords = [...this.activeCoordinationExecutions.values()].filter((c) => c.waveId === waveId);
    if (activeExecs.length > 0 || activeCoords.length > 0) {
      await Promise.allSettled([
        ...activeExecs.map((e) => e.settledPromise),
        ...activeCoords.map((c) => c.settledPromise),
      ]);
    }
    return this.budgetTracker.evaluateWaveSummary(waveId);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearDeadlineTimer();
    this.clearHibernateTimer();
    this.notifyWaveWakeups();
    for (const [hostSessionId, bound] of [...this.boundSessions.entries()]) {
      this.boundSessions.delete(hostSessionId);
      this.scheduler.unregisterResidentSession(hostSessionId);
      await bound.provider.closeSession(hostSessionId).catch(() => {});
    }
    this.store.close();
    if (this.ephemeralVaultDir) {
      rmSync(this.ephemeralVaultDir, { recursive: true, force: true });
    }
  }

  // ---- Independent Deadline Timer (SystemClock) ----

  private clearDeadlineTimer(): void {
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
      this.scheduledDeadlineAt = null;
    }
  }

  private clearHibernateTimer(): void {
    if (this.hibernateTimer) {
      clearTimeout(this.hibernateTimer);
      this.hibernateTimer = null;
      this.scheduledHibernateAt = null;
    }
  }

  private scheduleNextHibernateSweep(): void {
    // Only arm real wall-clock timers under SystemClock (keeps ManualClock unit tests 100% deterministic!)
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    const idleThresholdMs = this.config.runtime.idleHibernateSec * 1000;
    if (idleThresholdMs <= 0) {
      this.clearHibernateTimer();
      return;
    }
    const nextDue = this.scheduler.getNextIdleHibernateAt(idleThresholdMs);
    if (nextDue === null) {
      this.clearHibernateTimer();
      return;
    }
    if (this.hibernateTimer && this.scheduledHibernateAt !== null && this.scheduledHibernateAt <= nextDue) {
      return;
    }
    this.clearHibernateTimer();
    const delayMs = Math.max(5, nextDue - this.clock.now());
    this.scheduledHibernateAt = nextDue;
    this.hibernateTimer = setTimeout(() => {
      this.hibernateTimer = null;
      this.scheduledHibernateAt = null;
      if (this.shuttingDown) return;
      void this.hibernateIdleWorkers().catch(() => {});
    }, delayMs);
    this.hibernateTimer.unref();
  }

  private scheduleNextTimeoutSweep(): void {
    // Only arm real wall-clock timers under SystemClock (keeps ManualClock unit tests 100% deterministic!)
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    let nextDue: number | null = null;
    try {
      nextDue = this.store.getNextDeadlineAt();
    } catch {
      return;
    }
    if (nextDue === null) {
      this.clearDeadlineTimer();
      return;
    }
    if (this.deadlineTimer && this.scheduledDeadlineAt !== null && this.scheduledDeadlineAt <= nextDue) {
      return;
    }
    this.clearDeadlineTimer();
    const delayMs = Math.max(0, nextDue - this.clock.now());
    this.scheduledDeadlineAt = nextDue;
    this.deadlineTimer = setTimeout(() => {
      this.deadlineTimer = null;
      this.scheduledDeadlineAt = null;
      if (this.shuttingDown) return;
      void this.sweepTimeouts().catch(() => {});
    }, delayMs);
    this.deadlineTimer.unref();
  }

  private getNextWaveDeadlineAt(waveId: string): number | null {
    const tasks = this.store.listTasks({ waveId });
    const taskMap = new Map(tasks.map((t) => [t.taskId, t]));
    let earliest: number | null = null;
    for (const wg of this.store.listWaitGroups({ status: 'collecting' })) {
      const task = taskMap.get(wg.taskId);
      if (!task || task.status === 'paused' || wg.deadlineAt === null) continue;
      if (earliest === null || wg.deadlineAt < earliest) earliest = wg.deadlineAt;
    }
    return earliest;
  }

  private notifyWaveWakeups(): void {
    for (const resolve of [...this.waveWakeupResolvers]) {
      this.waveWakeupResolvers.delete(resolve);
      resolve();
    }
  }

  private waitForWaveWakeup(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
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
    const out: Promise<void>[] = [];
    for (const exec of this.activeTaskExecutions.values()) {
      if (exec.waveId === waveId) out.push(exec.settledPromise);
    }
    for (const coord of this.activeCoordinationExecutions.values()) {
      if (coord.waveId === waveId) out.push(coord.settledPromise);
    }
    return out;
  }

  // ---- Unified Directory, Dispatch Readiness, Review Eligibility & Ownership Helpers ----

  private hasAnyActiveRoleExecution(): boolean {
    return (
      this.scheduler.hasActiveRoleExecution('worker') ||
      this.scheduler.hasActiveRoleExecution('pm') ||
      this.scheduler.hasActiveRoleExecution('chief')
    );
  }

  isReadOnlyTask(task: StoredTask) {
    return !!task.readOnly || (this.agentBindings.get(task.assignee)?.permissionMode ??
      this.config.runtime.defaultPermissionMode) === 'plan';
  }

  private resolveEffectiveTargetDir(task: StoredTask, principal?: AgentPrincipal | null): string | null {
    if (this.isReadOnlyTask(task)) return null;
    if (task.targetDir) return task.targetDir;
    const resolvedPrincipal = principal ?? this.store.getPrincipal(task.assignee);
    return resolvedPrincipal?.fileScope.writableRoots[0] ?? null;
  }

  private isProjectPausedOrArchived(projectId: string | null) {
    if (!projectId) return null;
    const project = this.store.getProject(projectId);
    if (!project) return null;
    return project.status === 'paused' || project.status === 'archived' ? project : null;
  }

  private checkTaskDispatchReadiness(
    task: StoredTask,
    wave: StoredWave,
  ): { readonly ready: true } | { readonly ready: false; readonly temporaryContention: boolean } {
    if (this.isProjectPausedOrArchived(task.projectId)) {
      return { ready: false, temporaryContention: false };
    }
    const assignee = this.store.getPrincipal(task.assignee);
    if (!assignee || !assignee.active) {
      return { ready: false, temporaryContention: false };
    }
    const hostSessionId = `${this.workspaceId}:${task.assignee}`;
    if (this.isHostSessionTaintedByReconciliation(hostSessionId)) {
      return { ready: false, temporaryContention: this.closingHostSessions.has(hostSessionId) };
    }
    if (this.busyHostSessions.has(hostSessionId)) {
      return { ready: false, temporaryContention: true };
    }
    const effectiveTargetDir = this.resolveEffectiveTargetDir(task);
    if (effectiveTargetDir) {
      const existingLock = this.lockManager.inspect(effectiveTargetDir);
      if (existingLock) {
        return { ready: false, temporaryContention: existingLock.status === 'held' };
      }
    }
    const pool = taskPool(assignee.role);
    if (!this.scheduler.canAcquireSlot(pool, wave.waveId, wave.budget.maxParallelBranches)) {
      return { ready: false, temporaryContention: this.scheduler.hasActiveRoleExecution(pool) };
    }
    if (!this.scheduler.canReserveResidentSlot(hostSessionId, assignee.role)) {
      return { ready: false, temporaryContention: this.hasAnyActiveRoleExecution() };
    }
    return { ready: true };
  }

  private checkArtifactReviewEligibility(
    art: Artifact,
    task: StoredTask,
  ): { readonly eligible: true; readonly producingAttempt: Attempt } | { readonly eligible: false; readonly error: Error } {
    if (art.verdict !== 'pending') {
      return { eligible: false, error: new AlreadyDecidedError('Artifact', art.artifactId, art.verdict) };
    }
    const producingAttempt = this.store.getAttempt(art.attemptId);
    if (!producingAttempt) {
      return { eligible: false, error: new EntityNotFoundError('Attempt', art.attemptId) };
    }
    if (producingAttempt.status === 'running' || producingAttempt.status === 'cancelling') {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'ATTEMPT_STILL_RUNNING',
          409,
          `Cannot review artifact "${art.artifactId}" while attempt "${art.attemptId}" is still "${producingAttempt.status}"`,
        ),
      };
    }
    if (producingAttempt.status !== 'succeeded') {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'STALE_ARTIFACT_ATTEMPT',
          409,
          `Cannot review artifact "${art.artifactId}" produced by non-succeeded attempt "${art.attemptId}" (status="${producingAttempt.status}")`,
        ),
      };
    }
    if (producingAttempt.taskRevision !== task.revision) {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'STALE_ARTIFACT_REVISION',
          409,
          `Cannot review artifact "${art.artifactId}" from task revision ${producingAttempt.taskRevision} (current revision is ${task.revision})`,
        ),
      };
    }
    const latestAttempt = this.store.listAttempts(task.taskId).at(-1);
    if (latestAttempt && latestAttempt.attemptId !== producingAttempt.attemptId) {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'STALE_ARTIFACT_ATTEMPT',
          409,
          `Artifact "${art.artifactId}" from superseded attempt "${art.attemptId}" cannot finalize task "${task.taskId}"`,
        ),
      };
    }
    const taskWaitGroups = this.store.listWaitGroups({ taskId: task.taskId });
    const hasOpenWaitGroup = taskWaitGroups.some((wg) => wg.status === 'collecting' && wg.taskRevision === task.revision);
    const producedDuringDependencyTurn = taskWaitGroups.some((wg) => wg.originTurnId === producingAttempt.turnId);
    const hasPendingResume = this.store
      .listResumeIntents('queued')
      .some((ri) => ri.taskId === task.taskId && ri.taskRevision === task.revision);
    const hasPendingBlockingHuman = this.store
      .listUserInputs({ taskId: task.taskId, status: 'pending' })
      .some((ui) => ui.isBlocking);
    if (hasOpenWaitGroup || producedDuringDependencyTurn || hasPendingResume || hasPendingBlockingHuman) {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'TASK_BLOCKED_ON_DEPENDENCY',
          409,
          `Cannot finalize artifact "${art.artifactId}" while task "${task.taskId}" has unresolved blocking dependencies, human inputs, or pending resume`,
        ),
      };
    }
    if (task.status !== 'awaiting_review') {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'TASK_NOT_AWAITING_REVIEW',
          409,
          `Cannot review artifact "${art.artifactId}" while task "${task.taskId}" is in status "${task.status}"`,
        ),
      };
    }
    const latestArt = this.store.listArtifacts(task.taskId).at(-1);
    if (latestArt && latestArt.artifactId !== art.artifactId) {
      return {
        eligible: false,
        error: new AgoraCoreError(
          'STALE_ARTIFACT_CANDIDATE',
          409,
          `Artifact "${art.artifactId}" has been superseded by newer artifact "${latestArt.artifactId}"`,
        ),
      };
    }
    return { eligible: true, producingAttempt };
  }

  private findOwnedBoundSession(intent: ExecutionIntent): BoundSessionRecord | null {
    if (!intent.hostSessionId) return null;
    const bound = this.boundSessions.get(intent.hostSessionId);
    if (
      bound &&
      intent.connectionInstanceId &&
      intent.connectionGeneration !== null &&
      intent.connectionGeneration !== undefined &&
      intent.nativeSessionId &&
      bound.openResult.connectionInstanceId === intent.connectionInstanceId &&
      bound.openResult.connectionGeneration === intent.connectionGeneration &&
      bound.openResult.nativeSessionId === intent.nativeSessionId
    ) {
      return bound;
    }
    return null;
  }

  private isHostSessionTaintedByReconciliation(hostSessionId: string): boolean {
    if (this.closingHostSessions.has(hostSessionId)) return true;
    const bound = this.boundSessions.get(hostSessionId);
    if (!bound) return false;
    return this.store
      .listExecutionIntents({ status: 'needs_reconciliation' })
      .some(
        (intent) =>
          (intent.stopEvidence === 'unknown' || intent.stopEvidence === 'running') &&
          this.findOwnedBoundSession(intent) === bound,
      );
  }

  // ---- Honest Reconciliation Probe & Async Teardown (Rule C2) ----

  private probeIntentStopEvidence(intent: ExecutionIntent): ExecutionStopEvidence | null {
    if (this.runningAttempts.has(intent.attemptId) || this.activeTaskExecutions.has(intent.attemptId)) {
      return 'running';
    }
    if (intent.pid !== null && intent.pid !== undefined) {
      return isPidAlive(intent.pid) ? 'running' : 'stopped_partial';
    }
    return null;
  }

  private async requestIntentStopAsync(intent: ExecutionIntent): Promise<ExecutionStopEvidence | null> {
    const active = this.activeTaskExecutions.get(intent.attemptId);
    if (active) {
      active.abortController.abort();
      if (active.turnDispatched) {
        await active.provider.cancelTurn(active.hostSessionId, active.turnId).catch(() => {});
      }
      await active.settledPromise;
    }

    if (intent.pid !== null && intent.pid !== undefined) {
      if (isPidAlive(intent.pid)) {
        try {
          process.kill(intent.pid, 'SIGTERM');
        } catch {
          // ignore ESRCH
        }
        await new Promise<void>((r) => setTimeout(r, 25));
      }
      return isPidAlive(intent.pid) ? 'running' : 'stopped_partial';
    }

    const bound = this.findOwnedBoundSession(intent);
    if (bound && intent.hostSessionId) {
      // Never close a session currently running a DIFFERENT task attempt or coordination turn!
      const hasOtherActiveTurnOnHost =
        [...this.activeTaskExecutions.values()].some(
          (e) => e.hostSessionId === intent.hostSessionId && e.attemptId !== intent.attemptId,
        ) ||
        [...this.activeCoordinationExecutions.values()].some((c) => c.hostSessionId === intent.hostSessionId);
      if (hasOtherActiveTurnOnHost) {
        return null;
      }

      // Await REAL adapter closeSession completion before returning confirmed stop evidence,
      // blocking any concurrent dispatch onto this host session while teardown is in progress!
      this.closingHostSessions.add(intent.hostSessionId);
      try {
        await bound.provider.closeSession(intent.hostSessionId);
        if (this.boundSessions.get(intent.hostSessionId) === bound) {
          this.boundSessions.delete(intent.hostSessionId);
          this.scheduler.unregisterResidentSession(intent.hostSessionId);
        }
        return 'stopped_partial';
      } finally {
        this.closingHostSessions.delete(intent.hostSessionId);
        this.notifyWaveWakeups();
      }
    }

    // No observable live attempt, no PID, and no owned bound session (e.g. dead-epoch crash after restart):
    // `request-stop` ALONE MUST NOT fabricate stop evidence! Keep `unknown` until confirmed externally!
    return null;
  }

  // ---- Prompts & Coordination Job Discovery ----

  private buildTaskPrompt(
    task: ReturnType<WorkspaceStateStore['listTasks']>[number],
    mode: 'initial' | 'resume',
    adoptions: ReturnType<WorkspaceStateStore['listTaskContractAdoptions']>,
    ctx: DispatchPromptContext,
  ): string {
    const adoptedSummary = adoptions
      .filter((a) => a.adoptedContractRevision !== null)
      .map((a) => `${a.contractId}@rev${a.adoptedContractRevision}`)
      .join(', ');
    let prompt = `[TASK:${task.taskId} attemptId=${ctx.attemptId} turnId=${ctx.turnId} rev=${ctx.taskRevision} mode=${mode}] ${task.title} | criteria: ${task.acceptanceCriteria}`;
    if (this.isReadOnlyTask(task)) prompt += ' | 只读任务。不要修改文件或执行写入构建，提交分析或审核报告。';
    const focusPaths = this.config.projects[task.projectId]?.focusPaths;
    if (!this.isReadOnlyTask(task) && focusPaths?.length) {
      prompt += ' | focusPaths=' + JSON.stringify(focusPaths) +
        ' 这是主要职责，允许在本仓库内修改必要的关联包、测试和配置。交付时列出跨模块变动、相关负责人和验证结果。';
    }
    prompt += this.parallel.instructions(task);
    const prior = this.store.listArtifacts(task.taskId).at(-1);
    if (prior?.verdict === 'rejected') {
      prompt += ' | previousReview=' + JSON.stringify({ version: prior.versionRef, note: prior.verdictNote });
    }
    if (this.store.getPrincipal(task.assignee)?.role === 'pm') {
      const workers = this.store.listPrincipals()
        .filter(p => p.role === 'worker' && p.active && p.projectId === task.projectId)
        .map(p => p.agentId);
      prompt += ` | waveId=${task.waveId} projectId=${task.projectId} reviewer=${task.acceptor} | currentWorkers=${JSON.stringify(workers)}`;
    }
    if (mode === 'resume') {
      const results = this.store.listDependencies({ requesterTaskId: task.taskId }).flatMap(dep => {
        if (dep.stage !== 'adopted' || !dep.targetTaskId) return [];
        const child = this.store.getTask(dep.targetTaskId);
        if (child?.projectId !== task.projectId || child.waveId !== task.waveId) return [];
        const latest = this.store.listArtifacts(child.taskId).at(-1);
        return latest?.verdict === 'accepted' ? [{ taskId: child.taskId, versionRef: latest.versionRef, evidence: latest.evidence }] : [];
      });
      if (results.length) prompt += ` | acceptedResults=${JSON.stringify(results)}`;
    }
    if (adoptedSummary) {
      prompt += ` | adopted: ${adoptedSummary}`;
    }
    if (this.store.getSetting('root')) {
      prompt += ' | 用 agora_handoff(action="submit_artifact") 提交。evidence 字段必须包含给验收人的脱敏交付内容和核验结果，report 请把报告正文写入 evidence。等待依赖时先登记等待。';
    }
    prompt += formatHumanAnswersSuffix(ctx.answeredUserInputs);
    return prompt;
  }

  private collectPendingCoordinationJobs(
    waveId: string,
    waveTasks: ReturnType<WorkspaceStateStore['listTasks']>,
    waveTaskIds: Set<string>,
  ): Array<{ readonly agentId: string; readonly fingerprint: string; readonly prompt: string }> {
    const jobs: Array<{ agentId: string; fingerprint: string; prompt: string }> = [];

    // A. Pending artifact reviews in this wave using the SAME unified final-acceptance eligibility predicate!
    for (const art of this.store.listArtifacts()) {
      if (art.verdict !== 'pending' || !waveTaskIds.has(art.taskId)) continue;
      const task = waveTasks.find((t) => t.taskId === art.taskId);
      if (!task) continue;
      if (!this.checkArtifactReviewEligibility(art, task).eligible) continue;
      jobs.push({
        agentId: task.acceptor,
        fingerprint: `review:${art.artifactId}`,
        prompt: `[COORD:REVIEW_ARTIFACT] artifactId=${art.artifactId} taskId=${task.taskId} versionRef=${art.versionRef} checksPassed=${String(art.checksPassed)} kind=${art.kind} | criteria: ${task.acceptanceCriteria} | evidence=${JSON.stringify(art.evidence ?? null)}`,
      });
    }

    // B. Unresolved internal dependencies addressed to a PM without externalRequestId yet -> wake PM1
    for (const dep of this.store.listDependencies()) {
      if (!waveTaskIds.has(dep.requesterTaskId)) continue;
      if (dep.stage !== 'requested' || dep.externalRequestId || dep.targetTaskId || dep.contractId === 'human-plan-approval') {
        continue;
      }
      const wg = this.store.getWaitGroup(dep.waitGroupId);
      if (wg && wg.status !== 'collecting') continue;
      jobs.push({
        agentId: dep.handlerAgentId,
        fingerprint: `intdep:${dep.requestId}`,
        prompt: `[COORD:INTERNAL_DEP] requestId=${dep.requestId} taskId=${dep.requesterTaskId} contractId=${dep.contractId ?? ''} constraint=${dep.versionConstraint ?? ''} summary=${dep.summary ?? ''}`,
      });
    }

    // C. External dependencies -> wake PM2 on requested/rejected, wake PM1 on offered
    const succeededByProject = new Map<string, string>();
    for (const t of waveTasks) {
      if (t.status === 'succeeded') {
        const prev = succeededByProject.get(t.projectId) ?? '';
        succeededByProject.set(t.projectId, prev ? `${prev},${t.taskId}` : t.taskId);
      }
    }
    const existingTasksByProject = new Map<string, number>();
    for (const t of waveTasks) {
      existingTasksByProject.set(t.projectId, (existingTasksByProject.get(t.projectId) ?? 0) + 1);
    }

    for (const ext of this.store.listExternalDependencies()) {
      if (ext.internalRequestId) {
        const intDep = this.store.getDependency(ext.internalRequestId);
        if (intDep && !waveTaskIds.has(intDep.requesterTaskId)) continue;
      }
      if (ext.stage === 'requested' || ext.stage === 'rejected') {
        const doneHash = succeededByProject.get(ext.toProjectId) ?? '';
        const countInProj = existingTasksByProject.get(ext.toProjectId) ?? 0;
        jobs.push({
          agentId: ext.toPmId,
          fingerprint: `ext-provide:${ext.externalRequestId}:stage=${ext.stage}:rej=${ext.rejectedRevisions.join(',')}:done=${doneHash}:cnt=${countInProj}`,
          prompt: `[COORD:EXTERNAL_DEP_INBOUND] externalRequestId=${ext.externalRequestId} contractId=${ext.contractId} constraint=${ext.versionConstraint ?? ''} stage=${ext.stage} rejected=${ext.rejectedRevisions.join(',')} doneTasks=${doneHash} waveId=${waveId}`,
        });
      } else if (ext.stage === 'offered') {
        jobs.push({
          agentId: ext.fromPmId,
          fingerprint: `ext-offer:${ext.externalRequestId}:rev=${ext.offeredRevision ?? ''}`,
          prompt: `[COORD:EXTERNAL_OFFER] externalRequestId=${ext.externalRequestId} internalRequestId=${ext.internalRequestId ?? ''} contractId=${ext.contractId} offeredRevision=${ext.offeredRevision ?? ''} constraint=${ext.versionConstraint ?? ''}`,
        });
      }
    }

    // D. Undelivered answered coordination user_inputs for this wave -> wake the asking coordinator!
    for (const ui of this.store.listUndeliveredAnsweredUserInputs({ waveId })) {
      if (!ui.taskId.startsWith('coord:')) continue;
      const agentId = ui.hostSessionId.includes(':') ? ui.hostSessionId.split(':').slice(1).join(':') : '';
      if (!agentId) continue;
      jobs.push({
        agentId,
        fingerprint: `coord-answer:${ui.inputId}`,
        prompt: `[COORD:HUMAN_ANSWER] inputId=${ui.inputId} waveId=${waveId}`,
      });
    }

    return jobs;
  }

  private async ensureSessionOpenWithReservedSlot(
    principal: AgentPrincipal,
    binding: AgentRuntimeBinding,
    provider: AgentSessionProvider,
    hostSessionId: string,
    releaseReservation: () => void,
    signal?: AbortSignal,
    contextTask?: Pick<StoredTask, 'taskId' | 'targetDir'>,
    reviewing = false,
  ): Promise<BoundSessionRecord> {
    const freshPrincipal = this.store.getPrincipal(principal.agentId) ?? principal;
    const contextTaskId = contextTask?.taskId;
    const setupOnly = principal.role === 'chief' && this.team.setupOnly;
    const { fileScope } = freshPrincipal;
    const taskDir = contextTask?.targetDir;
    const writeDir = taskDir && fileScope.writableRoots.includes(taskDir) ? taskDir : null;
    const readOnlySession = setupOnly || reviewing || (!writeDir && (principal.role !== 'chief' || !!contextTask));
    const checkpointTask = setupOnly ? '__setup__' : reviewing ? '__review__' : contextTaskId ?? null;
    const desiredCwd = writeDir ?? fileScope.projectRoots[0]!;

    const existing = this.boundSessions.get(hostSessionId);
    let closedForCwdChange = false;
    let activeRelease = releaseReservation;
    if (existing) {
      if (existing.setupOnly === setupOnly && existing.binding === binding && existing.readOnlySession === readOnlySession && canonicalCwd(existing.cwd) === canonicalCwd(desiredCwd)) {
        // Mark active turn BEFORE releasing pin so concurrent idle-hibernation sweeps NEVER see an unpinned gap (R3b)!
        this.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
        activeRelease();
        this.store.upsertSessionCheckpoint({
          hostSessionId,
          agentId: principal.agentId,
          engineKind: binding.engineKind,
          nativeSessionId: existing.openResult.nativeSessionId,
          principalGeneration: principal.generation,
          lastTaskId: checkpointTask,
          cwd: existing.cwd,
        });
        return existing;
      }

      // A change between review and execution also needs a new native session scope.
      // Confirm old session teardown cleanly AND atomically convert its resident entry into a
      // pending reservation (zero capacity dip!) BEFORE reopening in the aligned locked directory.
      this.closingHostSessions.add(hostSessionId);
      try {
        await existing.provider.closeSession(hostSessionId);
        if (this.boundSessions.get(hostSessionId) === existing) {
          this.boundSessions.delete(hostSessionId);
        }
        const pendingRelease = this.scheduler.transitionResidentToPendingReservation(hostSessionId);
        activeRelease = () => {
          pendingRelease();
          releaseReservation();
        };
        closedForCwdChange = true;
      } catch (err) {
        releaseReservation();
        throw err;
      } finally {
        this.closingHostSessions.delete(hostSessionId);
      }
    }

    try {
      const connectionGeneration = this.store.allocateConnectionGeneration(hostSessionId);
      const cwd = desiredCwd;

      // Native session resume (R3c): resume persisted checkpoint when continuing the same task (or coordinator session),
      // same engine & generation, same cwd (never resume across a cwd/Worktree switch, even after hibernation!), and never if tainted!
      const checkpoint = this.store.getSessionCheckpoint(hostSessionId);
      const checkpointCwdMatches =
        !checkpoint?.cwd || canonicalCwd(checkpoint.cwd) === canonicalCwd(cwd);
      let requestedResumeId: string | undefined;
      if (
        !setupOnly && !closedForCwdChange &&
        checkpoint &&
        checkpointCwdMatches &&
        checkpoint.engineKind === binding.engineKind &&
        checkpoint.principalGeneration === principal.generation &&
        checkpoint.lastTaskId === checkpointTask
      ) {
        const tainted = this.store
          .listExecutionIntents()
          .some(
            (i) =>
              i.nativeSessionId === checkpoint.nativeSessionId &&
              (i.status === 'needs_reconciliation' || i.status === 'reconciled'),
          );
        if (!tainted) {
          requestedResumeId = checkpoint.nativeSessionId;
        }
      }

      // A worktree is an exclusive execution scope, never a second writable root beside the checkout.
      const sessionPrincipal = { ...freshPrincipal, fileScope: {
        ...fileScope, projectRoots: [cwd], writableRoots: writeDir ? [writeDir] : [],
      } };
      const resolvedMcpServers = setupOnly ? [] :
        binding.mcpServers && binding.mcpServers.length > 0
          ? binding.mcpServers
          : (this.defaultMcpServersFactory?.(sessionPrincipal, binding.engineKind) ?? []);

      const openBase = {
        hostSessionId,
        principal: sessionPrincipal,
        cwd,
        requestedIsolationMode: binding.isolationMode ?? this.config.runtime.fileIsolationMode,
        ...(binding.model ? { model: binding.model } : {}),
        ...(binding.effort ? { effort: binding.effort } : {}),
        permissionMode: readOnlySession
          ? 'plan' as const
          : binding.permissionMode ?? this.config.runtime.defaultPermissionMode,
        systemPrompt: setupOnly ? teamInstructions : roleInstructions(freshPrincipal, binding.systemPrompt),
        mcpServers: resolvedMcpServers,
        connectionGeneration,
      };

      let openResult: OpenSessionResult;
      let resumeFallbackReason: string | null = null;
      if (requestedResumeId) {
        try {
          openResult = await provider.openSession({ ...openBase, resumeNativeSessionId: requestedResumeId }, signal);
          if (!openResult.resumed) {
            resumeFallbackReason = 'adapter_opened_fresh_session';
          }
        } catch (error) {
          if (signal?.aborted || error instanceof AdapterCapabilityError || modelFailure(error)) {
            throw error;
          }
          resumeFallbackReason = error instanceof Error ? error.message : String(error);
          const fallbackGen = this.store.allocateConnectionGeneration(hostSessionId);
          openResult = await provider.openSession({ ...openBase, connectionGeneration: fallbackGen }, signal);
        }
      } else {
        openResult = await provider.openSession(openBase, signal);
      }

      const record: BoundSessionRecord = { hostSessionId, provider, openResult, cwd, readOnlySession, binding, setupOnly };
      this.boundSessions.set(hostSessionId, record);
      this.store.upsertSessionCheckpoint({
        hostSessionId,
        agentId: principal.agentId,
        engineKind: binding.engineKind,
        nativeSessionId: openResult.nativeSessionId,
        principalGeneration: principal.generation,
        lastTaskId: checkpointTask,
        cwd,
      });
      this.scheduler.registerResidentSession({
        hostSessionId,
        workspaceId: this.workspaceId,
        agentId: principal.agentId,
        role: principal.role,
        hasActiveTurn: true,
        hasPendingApproval: false,
        close: async () => {
          // Confirm adapter teardown BEFORE dropping boundSessions so failed closes retain true accounting!
          await provider.closeSession(hostSessionId);
          if (this.boundSessions.get(hostSessionId)?.openResult.connectionInstanceId === openResult.connectionInstanceId) {
            this.boundSessions.delete(hostSessionId);
          }
        },
      });

      if (requestedResumeId && resumeFallbackReason) {
        this.store.appendEvent('session.resume_fallback', {
          hostSessionId,
          agentId: principal.agentId,
          previousNativeSessionId: requestedResumeId,
          newNativeSessionId: openResult.nativeSessionId,
          reason: resumeFallbackReason,
        });
      }

      this.store.appendEvent('session.opened', {
        hostSessionId,
        agentId: principal.agentId,
        role: principal.role,
        nativeSessionId: openResult.nativeSessionId,
        resumed: openResult.resumed,
        ...(requestedResumeId && resumeFallbackReason ? { resumeFallbackFrom: requestedResumeId } : {}),
        connectionInstanceId: openResult.connectionInstanceId,
        connectionGeneration: openResult.connectionGeneration,
        capabilities: openResult.capabilities,
        scheduler: this.scheduler.getStatusSnapshot(this.store),
      });

      return record;
    } finally {
      activeRelease();
    }
  }
}
