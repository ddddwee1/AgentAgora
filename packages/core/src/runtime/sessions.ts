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
  return [
    custom ?? `Role: ${principal.role} (${principal.agentId})`,
    '优先用最简单的方法完成用户目标。保留已有改动，按需验证，说明受限项。只操作授权范围，推送、创建 PR、覆盖或丢弃改动须明确授权。',
    '优先亲自完成简单工作，按需用 agora_collaborate 协作。遵守用户指定的人数、分工、型号和复审要求，用户明确要求创建 Worker 时必须创建。明确指定的协作设 required:true。结果自动返回，无需查询任务或轮询。普通任务最终回复即交付。',
    principal.role === 'chief' && [
      '对用户的进度和答复都用用户的语言。区分方案获认可、已实施、已验证。优先定向检索，避免重复读取。按指定成员和模型分工。',
      '汇报方案时先给建议和用户会感受到的变化，用一个具体例子说明取舍。只问现在会改变下一步的选择，写明推荐、代价和另一选项的影响。没有就直说无需决定，延后事项不要请用户表决。',
      '正文尽量在 200 字内，按用户要求调整。用日常用语，首次出现的术语就地解释。不要复述过程、内部编号、长路径或逐人发言。影响决定的风险放正文。证据与实现笔记留在看板或任务报告，需要展开时放在末尾单独的「## 技术细节」下。',
    ].join('\n'),
  ].filter(Boolean).join('\n');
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
  readonly coordinatingContract?: boolean;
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
  baseCommit?: string;
  initialChanges?: Set<string> | null;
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
      : isConsultTask ? [binding.systemPrompt,
          '你是独立只读审阅者 ' + freshPrincipal.agentId + '。直接基于指定材料评审，只核实会改变结论的事实。用定向检索定位相关片段，证据足够就停止调查。优先给出阻塞问题、替代建议和未验证项，简短说明关键依据。避免重述草案和粘贴大段代码。无需再派单，最终回复交给 Chief。'
        ].filter(Boolean).join('\n')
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
    const resolvedMcpServers = setupOnly || sessionProfile === 'org_allocate'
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
      catalogDigest: s.transport === 'stdio' ? s.catalogDigest : undefined,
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
    const checkpoint = this.host.store.getSessionCheckpoint(hostSessionId, isolationKey);
    const existing = this.boundSessions.get(hostSessionId);
    let activeRelease = releaseReservation;
    if (existing) {
      if (
        existing.isolationKey === isolationKey &&
        checkpoint?.nativeSessionId === existing.openResult.nativeSessionId &&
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

      // Resume only a matching scope, engine, generation and directory without an unresolved execution.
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
