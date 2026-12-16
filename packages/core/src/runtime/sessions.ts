import { canWriteTask, trustLevel } from './trust.js';
import { fields } from '../support.js';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { AdapterCapabilityError, IsolationRequirementError, type AgentSessionProvider, type OpenSessionResult } from '@agora/adapters';
import type {
  AgentPrincipal, EngineKind, ExecutionIntent, ExecutionStopEvidence, McpServerSpec, ResolvedAgoraConfig,
} from '@agora/protocol';
import { TeamConfiguration, teamInstructions } from '../org/team.js';
import { modelFailure } from '../org/models.js';
import { ThreePoolScheduler } from '../scheduler/three-pool-scheduler.js';
import { type StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import type { AgentRuntimeBinding } from '../org/runtime.js';

function roleInstructions(principal: AgentPrincipal, custom?: string): string {
  const base = (custom ?? `Role: ${principal.role} (${principal.agentId})`) +
    '\n仅操作已授权的项目，保留用户改动。先跑变更相关测试。遇到环境限制（如 listen EPERM）记录具体受阻项，不反复重试，继续可执行的检查，禁止改测试掩盖失败。相同版本的全量验证只做一次。允许用 agora_commit 创建本地提交、合并到当前工作分支。推送、创建 PR、覆盖或丢弃改动须用户明确授权。未经要求不切换成员模型。';
  const review = '收到 [COORD:REVIEW_ARTIFACT] 时，根据验收标准检查指定版本及跨模块影响，用 agora_handoff(review_artifact) 接受或退回。验证失败须退回，一次列全阻塞项。复审聚焦改动与未解决问题，非阻塞建议不单独启动返工。';
  if (principal.role === 'chief') {
    return [base,
      '向用户汇报方案、评审或进展时，第一句直接回答问题，区分方案获认可、已实施、已验证。默认只写最重要的决定、理由和未验证的风险，每项一句。用户要简短总结时尽量控制在 200 字内。除非用户要求详细报告，省略评审过程、成员名单、签字、内部编号、路径和目标数字。用用户的语言，避免术语堆叠。不得把目标写成实测结果。',
      '在 [TASK] 中能独立完成就直接执行，按需用 agora_collaborate 一次请求多名成员。协调轮按 focusPaths 派单，跨包改动优先由一位主责成员一起完成。纯分析使用 readOnly=true。',
      '通过 delegate 将任务直接交给已有 Worker 或 PM，指定 reviewerWorkerId 可让同项目另一位 Worker 直接验收。无 PM 的项目直接交给 Worker。简单任务可以由 PM 直接执行。需要独立审阅计划、互审、讨论或第二意见时，用 agora_handoff(action="consult", projectId, title, acceptanceCriteria, itemId?, reviewerWorkerId?, workerModels?) 直接邀请一位只读审阅者。itemId 指定 council 看板材料。无需 PM 中转、额外作者或复制看板。你直接验收其报告，需要再审时退回并给出修订与问题。',
      '用户指定模型时按 reviewerWorkerId 填 workerModels，例如 {"reviewer":{"adapter":"codex-app-server","model":"gpt-6.3-astra","effort":"xhigh"}}。根据工具返回的实际绑定报告，禁止仅在任务标题或回复中声明型号。',
      '拆分、合并、迁仓、重划项目边界或裁撤时，用 agora_reorg preview 提供 sources 项目 ID 列表、targets 项目配置（含 projectId）和 kind，等待用户确认开始。用 inspect_assets 查看结项报告和核验资产，提交 allocation。每个目标都需要 onboardingBriefs，每个契约都需明确移交或弃用。不要复制私聊或草稿。',
      '用户要求你配置工作区、配置文件、Wave 预算、模块分工、持久团队或交叉审核时，用 agora_configure 的 inspect 查看目录和配置规则，再用 apply 提交配置。只要求建议或预览时用 preview。不要直接改配置文件，也不要让用户手写 YAML。配置本身不派单。已配置 peer 或 cross-review 的项目只需 delegate 一次，系统按配置安排审核。',
      '项目和 PM 用 agora_manage_project 管理，用户指定的 Worker 型号通过 handoff 的 workerModels 按成员 ID 设置。未指定模型时省略 engineKind、model、effort，沿用工作区配置。',
      '用户明确要求创建 Worker 时，必须保留指定的人数、分工和名称。用 agora_handoff(delegate) 将任务交给 PM 时，传入 requestedWorkerIds，未指定名称时为每位新成员选择不同的项目内新 ID。无 PM 时也可用 requestedWorkerIds 创建执行者并直接派单。把具体分工写入任务。',
      review,
    ].join('\n');
  }
  if (principal.role === 'worker') {
    return custom ? base : `${base}\n按本轮交付要求回答，说明结果和未完成的检查。`;
  }
  return [base,
    '用户明确要求创建 Worker 时必须创建，即使任务很简单。先用 agora_manage_worker(list) 核对已按要求创建的成员，缺少的用 agora_manage_worker(create) 补齐，按用户要求分工。不得用自己执行代替明确的建员要求。',
    '没有明确建员要求时，能独立高效完成的任务默认亲自执行。仅在并行、专业分工、上下文隔离或独立审查有实际收益时按需创建 Worker。可用 agora_handoff(delegate) 委派。',
    '两名 Worker 分工开发和审核时，优先用 delegate 指定 assignee 与 reviewerWorkerId。审核者直接验收同一任务，退回后原作者按 note 修复。只等待这一个任务。仅在明确需要独立报告时使用 review 预设。避免重复创建整组任务、抄写历史意见或多次全量测试。',
    '在 [TASK] 轮次执行本项目任务并按本轮要求交付。协调轮次只做协调和验收，不修改项目文件。',
    '委托并等待结果时用 agora_collaborate，多个需求一次传 agents，登记后结束本轮。低频工具通过 agora_more 查询。',
    review,
  ].join('\n');
}

export type SessionProfile =
  | 'setup'
  | 'consult'
  | 'task_exec'
  | 'task_readonly'
  | 'review'
  | 'org_allocate'
  | 'org_offboard'
  | 'coord_readonly'
  | 'coord';

export interface SessionIsolationContext {
  readonly profile: SessionProfile;
  readonly scopeId: string;
}

export interface BoundSessionRecord {
  readonly principalGeneration: number;
  readonly binding: AgentRuntimeBinding;
  readonly readOnlySession: boolean;
  readonly setupOnly: boolean;
  readonly isolationKey: string;
  readonly sessionProfile: SessionProfile;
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

export interface ActiveCoordinationExecution {
  readonly peerArtifactId?: string;
  readonly review?: { readonly session: string; readonly artifactIds: readonly string[]; readonly waveId?: string };
  readonly turnId: string;
  readonly waveId?: string;
  readonly agentId: string;
  readonly ownerToken: string;
  readonly principalGeneration?: number;
  readonly scopes?: readonly string[];
  readonly hostSessionId: string;
  readonly provider: AgentSessionProvider;
  readonly abortController: AbortController;
  turnDispatched: boolean;
  readonly settledPromise: Promise<void>;
  readonly markSettled: () => void;
}

export interface ActiveTaskExecution extends ActiveCoordinationExecution {
  settling?: boolean;
  check?: Promise<import('./checks.js').CheckResult>;
  checks?: Map<string, Pick<import('./checks.js').CheckResult, 'ok' | 'version'>>;
  readonly baseCommit?: string;
  readonly initialChanges?: Set<string> | null;
  readonly targetDir: string | null;
  readonly attemptId: string;
  readonly taskId: string;
  readonly waveId: string;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}


export function startExecution(agentId: string, hostSessionId: string, turnId: string, ownerToken: string,
  provider: AgentSessionProvider, signal?: AbortSignal) {
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  let settle!: () => void;
  const settledPromise = new Promise<void>(resolve => { settle = resolve; });
  return {
    agentId, hostSessionId, turnId, ownerToken, provider, abortController, turnDispatched: false, settledPromise,
    detach: () => signal?.removeEventListener('abort', abort), markSettled: settle,
  };
}

interface SessionHost {
  readonly config: ResolvedAgoraConfig;
  readonly team: Pick<TeamConfiguration, 'setupOnly'>;
  readonly workspaceId: string;
  readonly store: WorkspaceStateStore;
  readonly scheduler: ThreePoolScheduler;
}

export class SessionRegistry {
  readonly boundSessions = new Map<string, BoundSessionRecord>();
  private readonly busyHostSessionOwners = new Map<string, string>();
  readonly closingHostSessions = new Set<string>();
  readonly runningAttempts = new Map<string, { hostSessionId: string; turnId: string; provider: AgentSessionProvider }>();
  readonly activeTaskExecutions = new Map<string, ActiveTaskExecution>();
  readonly activeCoordinationExecutions = new Map<string, ActiveCoordinationExecution>();
  defaultMcpServersFactory:
    | ((principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[])
    | null = null;

  constructor(private readonly host: SessionHost, private readonly notifyWaveWakeups: () => void) {}

  isHostSessionBusy(hostSessionId: string): boolean {
    return this.busyHostSessionOwners.has(hostSessionId);
  }

  isHostSessionOwnedBy(hostSessionId: string, ownerToken: string): boolean {
    return this.busyHostSessionOwners.get(hostSessionId) === ownerToken;
  }

  getHostSessionOwner(hostSessionId: string): string | undefined {
    return this.busyHostSessionOwners.get(hostSessionId);
  }

  get busyHostSessionCount(): number {
    return this.busyHostSessionOwners.size;
  }

  /** Atomically acquires the host-session mutual exclusion lock tagged with a unique `ownerToken`. */
  tryAcquireHostSessionBusy(hostSessionId: string, ownerToken: string): boolean {
    if (this.busyHostSessionOwners.has(hostSessionId)) return false;
    this.busyHostSessionOwners.set(hostSessionId, ownerToken);
    return true;
  }

  /** Idempotently releases the host-session mutual exclusion lock ONLY if currently held by `ownerToken`. */
  releaseHostSessionBusy(hostSessionId: string, ownerToken: string): boolean {
    if (this.busyHostSessionOwners.get(hostSessionId) !== ownerToken) return false;
    this.busyHostSessionOwners.delete(hostSessionId);
    return true;
  }

  executions(waveId: string) {
    return [...this.activeTaskExecutions.values(), ...this.activeCoordinationExecutions.values()]
      .filter(exec => exec.waveId === waveId);
  }

  cancel(id: string, cancelling: Set<string>, executions: ActiveCoordinationExecution[]) {
    this.notifyWaveWakeups();
    if (!executions.length) return;
    cancelling.add(id);
    for (const exec of executions) {
      exec.abortController.abort();
      if (exec.turnDispatched) void exec.provider.cancelTurn(exec.hostSessionId, exec.turnId).catch(() => {});
    }
    void Promise.allSettled(executions.map(e => e.settledPromise)).finally(() => cancelling.delete(id));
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

  isHostSessionTaintedByReconciliation(hostSessionId: string): boolean {
    if (this.closingHostSessions.has(hostSessionId)) return true;
    const bound = this.boundSessions.get(hostSessionId);
    if (!bound) return false;
    return this.host.store
      .listExecutionIntents({ status: 'needs_reconciliation' })
      .some(
        (intent) =>
          (intent.stopEvidence === 'unknown' || intent.stopEvidence === 'running') &&
          this.findOwnedBoundSession(intent) === bound,
      );
  }

  // ---- Honest Reconciliation Probe & Async Teardown (Rule C2) ----

  probeIntentStopEvidence(intent: ExecutionIntent): ExecutionStopEvidence | null {
    if (this.runningAttempts.has(intent.attemptId) || this.activeTaskExecutions.has(intent.attemptId)) {
      return 'running';
    }
    if (intent.pid !== null && intent.pid !== undefined) {
      return isPidAlive(intent.pid) ? 'running' : 'stopped_partial';
    }
    return null;
  }

  async requestIntentStopAsync(intent: ExecutionIntent): Promise<ExecutionStopEvidence | null> {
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
          this.host.scheduler.unregisterResidentSession(intent.hostSessionId);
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

  async ensureSessionOpenWithReservedSlot(
    principal: AgentPrincipal,
    binding: AgentRuntimeBinding,
    provider: AgentSessionProvider,
    hostSessionId: string,
    releaseReservation: () => void,
    signal?: AbortSignal,
    contextTask?: Pick<StoredTask, 'taskId' | 'targetDir'>,
    reviewing = false,
    isolationContext?: SessionIsolationContext,
  ): Promise<BoundSessionRecord> {
    const freshPrincipal = this.host.store.getPrincipal(principal.agentId) ?? principal;
    const contextTaskId = contextTask?.taskId;
    const setupOnly = principal.role === 'chief' && this.host.team.setupOnly;
    const { fileScope } = freshPrincipal;
    const taskDir = contextTask?.targetDir;
    const task = contextTaskId && this.host.store.getTask(contextTaskId);
    const writeDir = taskDir && task && canWriteTask(this.host.store, task, freshPrincipal, taskDir) ? taskDir : null;
    const workspaceTrust = writeDir && this.host.config.runtime.fileIsolationMode !== 'strict'
      ? trustLevel(this.host.store) : 'strict';
    const interactive = !!(freshPrincipal.role === 'chief' && contextTaskId && this.host.store.getSetting('interactive:' + contextTaskId));
    const isConsultTask = Boolean(contextTaskId && this.host.store.getSetting('consult:' + contextTaskId));
    const isFrozen = Boolean(
      freshPrincipal.projectId &&
      this.host.store.getSetting<string[]>('org.frozen')?.includes(freshPrincipal.projectId),
    );
    const readOnlySession =
      setupOnly ||
      reviewing ||
      isConsultTask ||
      isolationContext?.profile === 'review' ||
      isolationContext?.profile === 'org_allocate' ||
      isolationContext?.profile === 'org_offboard' ||
      isolationContext?.profile === 'coord_readonly' ||
      !writeDir;
    const desiredCwd = writeDir ?? fileScope.projectRoots[0]!;
    const canonicalDesiredCwd = canonicalCwd(desiredCwd);

    const sessionProfile: SessionProfile = setupOnly
      ? 'setup'
      : isolationContext
        ? isolationContext.profile
        : contextTaskId
          ? (isConsultTask ? 'consult' : readOnlySession ? 'task_readonly' : 'task_exec')
          : reviewing
            ? 'review'
            : readOnlySession
              ? 'coord_readonly'
              : 'coord';
    const isolationScope = setupOnly
      ? 'setup'
      : isolationContext
        ? isolationContext.scopeId
        : contextTaskId
          ? (interactive ? 'interactive:' + (task && task.projectId) : isConsultTask ? 'consult:' + contextTaskId : 'task:' + contextTaskId)
          : reviewing
            ? 'review:ephemeral:' + randomUUID()
            : 'coord:direct';

    const effectivePermissionMode = readOnlySession
      ? ('plan' as const)
      : (binding.permissionMode ?? this.host.config.runtime.defaultPermissionMode);
    const effectiveIsolationMode = binding.isolationMode ?? this.host.config.runtime.fileIsolationMode;
    const effectiveSystemPrompt = setupOnly ? teamInstructions
      : sessionProfile === 'review' && freshPrincipal.role === 'worker'
        ? [binding.systemPrompt, '你是独立只读验收人。只核对指定交付版本和验收条件，调用 agora_handoff(action="review_artifact", artifactId, verdict, note)。通过用 accepted，阻塞用 rejected 并一次列出可复现问题。不可修改文件、代写实现或提交新报告。'].filter(Boolean).join('\n')
        : roleInstructions(freshPrincipal, binding.systemPrompt);

    // A worktree is an exclusive execution scope, never a second writable root beside the checkout.
    const sessionPrincipal = {
      ...freshPrincipal,
      fileScope: {
        ...fileScope,
        projectRoots: [desiredCwd],
        writableRoots: writeDir ? [writeDir] : [],
      },
    };
    const resolvedMcpServers = setupOnly
      ? []
      : binding.mcpServers && binding.mcpServers.length > 0
        ? binding.mcpServers
        : (this.defaultMcpServersFactory?.(sessionPrincipal, binding.engineKind) ?? []);

    const mcpSignature = resolvedMcpServers.map((s) => ({
      name: s.name,
      transport: s.transport,
      command: 'command' in s ? s.command : undefined,
      args: 'args' in s ? s.args : undefined,
      url: 'url' in s ? s.url : undefined,
      envKeys: 'env' in s && s.env ? Object.keys(s.env).sort() : [],
    }));
    const policyDigest = createHash('sha256')
      .update(JSON.stringify({
        profile: sessionProfile,
        scopeId: isolationScope,
        agentId: freshPrincipal.agentId,
        role: freshPrincipal.role,
        generation: freshPrincipal.generation,
        projectId: freshPrincipal.projectId,
        projectEpoch: freshPrincipal.projectEpoch ?? 1,
        allowedScopes: [...freshPrincipal.allowedScopes].sort(),
        readOnlySession,
        setupOnly,
        cwd: canonicalDesiredCwd,
        writableRoots: writeDir ? [canonicalCwd(writeDir)] : [],
        permissionMode: effectivePermissionMode,
        isolationMode: effectiveIsolationMode,
        workspaceTrust,
        checks: this.host.store.getSetting('local.checks'),
        engineKind: binding.engineKind,
        model: binding.model ?? null,
        effort: binding.effort ?? null,
        frozen: isFrozen,
        consultTask: isConsultTask,
        systemPromptHash: createHash('sha256').update(effectiveSystemPrompt).digest('hex'),
        mcpSignature,
      }))
      .digest('hex')
      .slice(0, 24);
    const isolationKey = `iso:v1:${sessionProfile}:${isolationScope}:${policyDigest}`;

    const checkpointSession = ({ cwd, openResult }: BoundSessionRecord) => this.host.store.upsertSessionCheckpoint({
      hostSessionId, agentId: freshPrincipal.agentId, engineKind: binding.engineKind, nativeSessionId: openResult.nativeSessionId,
      principalGeneration: freshPrincipal.generation, lastTaskId: isolationKey, cwd,
    });
    const existing = this.boundSessions.get(hostSessionId);
    let activeRelease = releaseReservation;
    if (existing) {
      if (
        existing.isolationKey === isolationKey &&
        existing.principalGeneration === freshPrincipal.generation &&
        existing.setupOnly === setupOnly &&
        existing.binding === binding &&
        existing.readOnlySession === readOnlySession &&
        canonicalCwd(existing.cwd) === canonicalDesiredCwd
      ) {
        // Mark active turn BEFORE releasing pin so concurrent idle-hibernation sweeps NEVER see an unpinned gap (R3b)!
        this.host.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
        activeRelease();
        checkpointSession(existing);
        return existing;
      }

      // Any change in task/review scope, session profile, policy/scope, cwd, generation, or model binding
      // MUST cleanly tear down the old live session and open an isolated fresh session.
      // Atomically convert its resident entry into a pending reservation (zero capacity dip!).
      this.closingHostSessions.add(hostSessionId);
      try {
        await existing.provider.closeSession(hostSessionId);
        if (this.boundSessions.get(hostSessionId) === existing) {
          this.boundSessions.delete(hostSessionId);
        }
        const pendingRelease = this.host.scheduler.transitionResidentToPendingReservation(hostSessionId);
        activeRelease = () => {
          pendingRelease();
          releaseReservation();
        };
      } catch (err) {
        releaseReservation();
        throw err;
      } finally {
        this.closingHostSessions.delete(hostSessionId);
      }
    }

    try {
      const connectionGeneration = this.host.store.allocateConnectionGeneration(hostSessionId);
      const cwd = desiredCwd;

      // Native session resume (R3c): cold-resume persisted checkpoint ONLY when the FULL isolation key
      // (task/review scope + session profile + scope/policy digest), engine, generation, and cwd match exactly,
      // and never if tainted or legacy ambiguous (e.g. deprecated '__review__').
      const checkpoint = this.host.store.getSessionCheckpoint(hostSessionId, isolationKey);
      const checkpointCwdMatches =
        Boolean(checkpoint?.cwd) && canonicalCwd(checkpoint!.cwd!) === canonicalDesiredCwd;
      let requestedResumeId: string | undefined;
      if (
        !setupOnly &&
        checkpoint &&
        checkpointCwdMatches &&
        checkpoint.agentId === freshPrincipal.agentId && checkpoint.engineKind === binding.engineKind &&
        checkpoint.principalGeneration === freshPrincipal.generation &&
        checkpoint.lastTaskId === isolationKey
      ) {
        const tainted = this.host.store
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

      const openBase = {
        hostSessionId,
        principal: sessionPrincipal,
        cwd,
        requestedIsolationMode: effectiveIsolationMode,
        workspaceTrust,
        ...(binding.model ? { model: binding.model } : {}),
        ...(binding.effort ? { effort: binding.effort } : {}),
        permissionMode: effectivePermissionMode,
        systemPrompt: effectiveSystemPrompt,
        mcpServers: resolvedMcpServers,
        autoApproveDelivery: !setupOnly && !binding.mcpServers?.length &&
          (binding.permissionMode ?? this.host.config.runtime.defaultPermissionMode) === 'yolo',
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
          if (signal?.aborted || error instanceof AdapterCapabilityError || error instanceof IsolationRequirementError || modelFailure(error)) {
            throw error;
          }
          resumeFallbackReason = error instanceof Error ? error.message : String(error);
          const fallbackGen = this.host.store.allocateConnectionGeneration(hostSessionId);
          openResult = await provider.openSession({ ...openBase, connectionGeneration: fallbackGen }, signal);
        }
      } else {
        openResult = await provider.openSession(openBase, signal);
      }

      const record: BoundSessionRecord = {
        principalGeneration: freshPrincipal.generation,
        hostSessionId,
        provider,
        openResult,
        cwd,
        readOnlySession,
        binding,
        setupOnly,
        isolationKey,
        sessionProfile,
      };
      this.boundSessions.set(hostSessionId, record);
      checkpointSession(record);
      this.host.scheduler.registerResidentSession({
        hostSessionId,
        workspaceId: this.host.workspaceId,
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
        this.host.store.appendEvent('session.resume_fallback', {
          hostSessionId,
          agentId: principal.agentId,
          previousNativeSessionId: requestedResumeId,
          newNativeSessionId: openResult.nativeSessionId,
          reason: resumeFallbackReason,
        });
      }

      this.host.store.appendEvent('session.opened', {
        model: binding.model, effort: binding.effort, engineKind: binding.engineKind, principalGeneration: freshPrincipal.generation,
        hostSessionId,
        agentId: principal.agentId,
        role: principal.role,
        nativeSessionId: openResult.nativeSessionId,
        resumed: openResult.resumed,
        ...(requestedResumeId && resumeFallbackReason ? { resumeFallbackFrom: requestedResumeId } : {}),
        ...fields(openResult, 'connectionInstanceId', 'connectionGeneration', 'capabilities'),
        scheduler: this.host.scheduler.getStatusSnapshot(this.host.store),
      });

      return record;
    } finally {
      activeRelease();
    }
  }
}
