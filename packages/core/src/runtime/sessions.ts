import { preferenceContext } from '../knowledge/preferences.js';
import { canWriteTask } from './write-scope.js';
import { openScratch, openReviewTemp, buildDirectory } from './scratch.js';
import { conflict, fields } from '../support.js';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { AdapterCapabilityError, IsolationRequirementError, type AgentSessionProvider, type OpenSessionResult } from '@agora/adapters';
import type {
  AgentPrincipal, EngineKind, ExecutionIntent, ExecutionStopEvidence, McpServerSpec, ResolvedAgoraConfig,
} from '@agora/protocol';
import { TeamConfiguration, teamInstructions } from '../org/team.js';
import { modelFailure } from '../org/models.js';
import { TurnScheduler } from '../scheduler/turn-scheduler.js';
import { type StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import type { AgentRuntimeBinding } from '../org/runtime.js';
import { logFailure } from '@agora/protocol';

const chatDelivery = '用户只看对话。先用用户的语言简述结论、改动、风险和未通过项，不复述派单或整份上游报告。勿要求打开文件或运行 /artifact。按需在对话展开原文，长细节置于文末「## 技术细节」。';

const responsibilities = {
  chief: '对整体交付负责，协调跨项目决策。区分方案获认可、已实施、已验证。沿用已定选择，只问未决项和缺少的授权。缺上下文先查 root 频道。',
  pm: '负责项目方向、依赖协调和整体质量。可直接实现，委派后仍须整合结果并对项目交付负责。',
  worker: '负责当前任务的实现和验证。保持既定目标、验收标准和共享环境基线。有分歧先反馈给委派人。',
};

function roleInstructions(principal: AgentPrincipal, custom?: string): string {
  return [
    custom ?? `Role: ${principal.role} (${principal.agentId})`, responsibilities[principal.role],
    '保留已有改动。仅清理本任务资源。推送、创建 PR、覆盖或丢弃改动须明确授权。',
    '优先自办，协作有益时复用已有成员。遵守指定人数、型号、分工和复审要求。用户明确要求创建 Worker 时必须创建。必要协作设 required:true，后台也会等到结果并自动接续。',
    '完成全部要求再给最终交付，区分已测、未测、失败和待完成项。独立评审须有他人意见。',
    principal.role === 'chief' && '跨会话文档按需用 agora_board 保存到 .agora/artifacts/，路径仅供成员交接。显式只读时仅回复。',
    '共享文档用 agora_board 读取，勿跨会话引用引擎私有目录。',
  ].filter(Boolean).join('\n');
}

export type SessionProfile =
  | 'setup'
  | 'consult'
  | 'task_exec'
  | 'task_coord'
  | 'task_readonly'
  | 'coord_readonly'
  | 'coord';

export interface SessionIsolationContext {
  readonly owner?:string;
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
  next?: { action: 'continue' | 'blocked'; text: string; afterWaveId?: string; user?: boolean; resource?: import('@agora/protocol').Resource };
  readReports?: Set<string>;
  pages?: Map<string, [number,number][]>;
  check?: Promise<import('./checks.js').CheckResult>;
  backgroundCheck?: string;
  checks?: Map<string, Pick<import('./checks.js').CheckResult, 'ok' | 'version'>>;
  sharedCheckout?: boolean;
  baseCommit?: string;
  commitBase?: {head?:string; branch?:string};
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

// How long an engine may take to honour an interrupt before its process is closed.
const CANCEL_GRACE_MS = 10_000;

interface SessionHost {
  readonly config: ResolvedAgoraConfig;
  readonly team: Pick<TeamConfiguration, 'setupOnly'>;
  readonly workspaceId: string;
  readonly store: WorkspaceStateStore;
  readonly scheduler: TurnScheduler;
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

  cancelGraceMs = CANCEL_GRACE_MS;
  private stopping = false;

  /** The Daemon stops. A session whose engine finishes starting after this is closed at once. */
  stop(): void {
    this.stopping = true;
  }

  constructor(private readonly host: SessionHost, private readonly notifyWaveWakeups: () => void) {}

  isHostSessionBusy(hostSessionId: string): boolean {
    return this.busyHostSessionOwners.has(hostSessionId);
  }

  isHostSessionOwnedBy(hostSessionId: string, ownerToken: string): boolean {
    return this.busyHostSessionOwners.get(hostSessionId) === ownerToken;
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
      if (!exec.turnDispatched) continue;
      // An engine that does not take the cancellation is closed when the grace period ends (below).
      void exec.provider.cancelTurn(exec.hostSessionId, exec.turnId).catch(logFailure('session', '取消轮次的请求失败'));
      const timer = setTimeout(() => void this.closeUnresponsive(exec), this.cancelGraceMs).unref();
      void exec.settledPromise.finally(() => clearTimeout(timer));
    }
    void Promise.allSettled(executions.map(e => e.settledPromise)).finally(() => cancelling.delete(id));
  }

  /** An engine that ignores the interrupt would hold its member and write lock forever. Its exit proves the stop instead. */
  private async closeUnresponsive(exec: ActiveCoordinationExecution & Pick<Partial<ActiveTaskExecution>, 'settling'>) {
    const { hostSessionId } = exec;
    const bound = this.boundSessions.get(hostSessionId);
    if (!bound || exec.settling || !this.isHostSessionOwnedBy(hostSessionId, exec.ownerToken)) return;
    this.closingHostSessions.add(hostSessionId);
    try {
      await bound.provider.closeSession(hostSessionId);
      if (this.boundSessions.get(hostSessionId) === bound) {
        this.boundSessions.delete(hostSessionId);
        this.host.scheduler.unregisterResidentSession(hostSessionId);
      }
    } catch {
      // Exit not confirmed yet. The turn settles as soon as the process is gone.
    } finally {
      this.closingHostSessions.delete(hostSessionId);
      this.notifyWaveWakeups();
    }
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
        await active.provider.cancelTurn(active.hostSessionId, active.turnId).catch(logFailure('session', '取消轮次的请求失败'));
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
    isolationContext?: SessionIsolationContext,
  ): Promise<BoundSessionRecord> {
    const freshPrincipal = this.host.store.getPrincipal(principal.agentId) ?? principal;
    const contextTaskId = contextTask?.taskId;
    const setupOnly = principal.role === 'chief' && this.host.team.setupOnly;
    const { fileScope } = freshPrincipal;
    const taskDir = contextTask?.targetDir;
    const task = contextTaskId ? this.host.store.getTask(contextTaskId) : undefined;
    const writeDir = taskDir && task && canWriteTask(this.host.store, task, freshPrincipal, taskDir) ? taskDir : null;
    const isConsultTask = Boolean(contextTaskId && this.host.store.getSetting('consult:' + contextTaskId));
    const isFrozen = Boolean(
      freshPrincipal.projectId &&
      this.host.store.getSetting<string[]>('org.frozen')?.includes(freshPrincipal.projectId),
    );
    const automatic = (binding.permissionMode ?? this.host.config.runtime.defaultPermissionMode) === 'yolo';
    const source = (task && task.repoWrite === false && this.host.store.getProject(task.projectId)?.rootDir) || fileScope.projectRoots[0]!;
    const scratch = task && task.repoWrite === false && !task.readOnly && automatic && !isConsultTask && !setupOnly
      ? openScratch(this.host.store, task.taskId, source) : undefined;
    const writable = scratch ?? writeDir;
    const readOnlySession =
      setupOnly ||
      isConsultTask ||
      isolationContext?.profile === 'coord_readonly' ||
      !writable;
    const desiredCwd = writable ?? fileScope.projectRoots[0]!;
    const canonicalDesiredCwd = canonicalCwd(desiredCwd);

    const coordinatingChief = task && freshPrincipal.role === 'chief' && !task.targetDir && !writable && !task.readOnly &&
      task.repoWrite !== false && automatic && !isConsultTask && !setupOnly &&
      !this.host.store.getSetting('readOnly.wave:' + task.waveId) &&
      this.host.store.getSetting('chiefTask:' + task.taskId) === true;
    const sessionProfile: SessionProfile = setupOnly
      ? 'setup'
      : isolationContext
        ? isolationContext.profile
        : contextTaskId
          ? (isConsultTask ? 'consult' : coordinatingChief ? 'task_coord' : readOnlySession ? 'task_readonly' : 'task_exec')
          : readOnlySession
              ? 'coord_readonly'
              : 'coord';
    const isolationScope = setupOnly
      ? 'setup'
      : isolationContext
        ? isolationContext.scopeId
        : contextTaskId
          ? (isConsultTask ? 'consult:' + contextTaskId : 'task:' + ((task && task.helper?.thread) || contextTaskId))
          : 'coord:direct';

    const effectivePermissionMode = readOnlySession || !automatic ? 'plan' as const : 'yolo' as const;
    const temporaryDirectory = readOnlySession && task && task.readOnly && !setupOnly && this.host.store.getSetting('root')
      ? openReviewTemp(this.host.store,task.taskId,source) : undefined;
    const single= !task && isolationContext?.owner ? this.host.store.listProjects('active') : [];
    const personal = setupOnly || isConsultTask ? undefined : preferenceContext(this.host.store,task??undefined,
      isolationContext?.owner, freshPrincipal.projectId??(single.length===1?single[0]!.projectId:undefined));
    const effectiveSystemPrompt = setupOnly ? teamInstructions : [
      isConsultTask ? [binding.systemPrompt,
        '你是独立只读审阅者 ' + freshPrincipal.agentId + '。按指定材料评审，必要时独立核实影响结论的事实。回复 Chief 阻塞问题、最小改进建议和未验证项，无需派单或复述草案。'
      ].filter(Boolean).join('\n') : roleInstructions(freshPrincipal, binding.systemPrompt),
      contextTaskId && !isConsultTask && '任务中进度不算交付。未完请在本轮继续做，确需换轮用 agora_collaborate(action=continue,text=下一步)，受阻用 blocked 提问，先由委派人答复。涉及用户决策或授权须逐级询问，不能代替用户同意。taskIds 仅确认派单。只有 agora_context(view=tasks) 返回 phase=running 才能报告已启动。必要结果会自动送达，勿轮询。',
      !isConsultTask && !setupOnly && '独立任务分次派单，谁先交付就先推进，不追加 wait。仅联合验收等确有依赖时一起等。复用同版本调查、构建和检查，复审聚焦改动与遗留风险。共享资源按需声明，别名勿含敏感信息。按文件分工，共用文件先约定一人整合。scopeDir 相同可并行，父子目录排队。远端实验和临时构建传 repoWrite:false。需独立分支且允许本地提交才用 worktree:true。',
      task && writeDir && automatic && !readOnlySession &&
        '授权本地提交用 agora_commit，直接列文件，无需 git add。已获授权并逐项核对本轮前的改动时加 includeExisting:true。不得夹带无关改动。子仓库用 scopeDir 指到仓库根目录。',
      task?.helper?.focusDir && '只读关注目录 '+JSON.stringify(task.helper.focusDir)+'。不授予写权限。',
      task?.helper?.reviewOf && '独立评审材料 '+JSON.stringify(task.helper.reviewOf)+'。请用 agora_context 读取此 evidenceRef 并复核实际版本。',
      coordinatingChief &&
        '本轮仅协调，无仓库锁。可以委派写入，亲自改仓时用 continue 加 repoWrite:true 切换下一轮，汇总用 false。',
      scratch && '本地项目只读，源码根目录 ' + JSON.stringify(source) + '。当前目录是本任务专属临时目录，脚本与构建放在这里，任务结束自动清理。可按用户授权执行远端操作。不得修改本地项目、提交、推送或向下授予仓库写权限。',
      contextTaskId && !isConsultTask && '分工只写目标、范围、验收和材料引用。实现者可直接邀同伴 review，发现问题用 message 尽早反馈，修复后用 followUp 指向上次任务复核增量，分歧才请负责人裁决。复用可核实的构建和测量，先小样对照，再完整验收。部分克隆先用 git --no-lazy-fetch show --no-patch 核对提交摘要，按需获取差异。长命令合批，避免轮询。交付先简述结论、变更、证据与遗留问题，长报告按需引用。',
      contextTaskId && '交付与验收分开。在确认行末尾 ]] 前加 |passed，或加 |failed,unverified,deferred（仅保留适用的未通过、未验证、搁置项）。有例外先说明。不要把同伴消息当作用户授权。',
      task && !task.readOnly && automatic && !isConsultTask && !setupOnly &&
        '需要报告可用 agora_board(write,artifact=文件名.md,text=正文)，由框架单独保存。非 Git 文件用 file 和 versionRef 共享，接收方查 results。',
      personal?.prompt,
      chatDelivery,
      effectivePermissionMode === 'plan' && (temporaryDirectory
        ? '可联网核验。对本机和获准的远端环境仅做只读检查。项目源码和 Git 禁写，测试临时文件仅使用本任务的 TMPDIR，禁用项目内缓存，不得改动环境。'
        : '可联网核验。对本机和获准的远端环境仅做只读检查，不改文件或环境。'),
      binding.engineKind === 'agy-acp' && '仅对用户授权的 SSH 类命令，首次调用 run_command 即用 BypassSandbox=true 请求单次执行，单独运行。其他联网命令在沙箱内运行。',
      binding.engineKind === 'claude-code' && '仅对用户已授权的 SSH、SCP、SFTP 或经 SSH 的 rsync，使用 Bash 的 dangerouslyDisableSandbox=true 单独申请本次执行。其他命令留在沙箱内。保留 SSH 退出状态，避免用 head 等管道掩盖失败，必要时先设 set -o pipefail。拒绝后不得重试。',
    ].filter(Boolean).join('\n');

    // A worktree is an exclusive execution scope, never a second writable root beside the checkout.
    const shared = new Set(fileScope.sharedReadOnlyDeps);
    if (freshPrincipal.role === 'chief' && !setupOnly && !contextTaskId) {
      for (const p of this.host.store.listProjects('active')) shared.add(p.rootDir);
    }
    if (scratch) shared.add(source);
    if (task && !isConsultTask && !setupOnly && this.host.store.getSetting('root'))
      shared.add(buildDirectory(this.host.store,task));
    shared.delete(desiredCwd);
    const sessionPrincipal = {
      ...freshPrincipal,
      fileScope: {
        ...fileScope,
        projectRoots: [desiredCwd],
        sharedReadOnlyDeps: [...shared].sort(),
        writableRoots: writable ? [writable] : [],
      },
    };
    const resolvedMcpServers = setupOnly
      ? []
      : binding.mcpServers && binding.mcpServers.length > 0
        ? binding.mcpServers
        : (this.defaultMcpServersFactory?.(sessionPrincipal, binding.engineKind) ?? []);
    const autoApproveDelivery = !setupOnly && !binding.mcpServers?.length && automatic;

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
        temporaryDirectory,
        sharedReadOnlyDeps: sessionPrincipal.fileScope.sharedReadOnlyDeps,
        writableRoots: writable ? [canonicalCwd(writable)] : [],
        permissionMode: effectivePermissionMode,
        autoApproveDelivery,
        checks: this.host.store.getSetting('local.checks'),
        engineKind: binding.engineKind,
        model: binding.model ?? null,
        effort: binding.effort ?? null,
        frozen: isFrozen,
        consultTask: isConsultTask,
        preferences:personal?.stamp,
        userLimits:task && this.host.store.getSetting('limitsVersion:'+task.taskId),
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
    const tainted=(id:string)=>this.host.store.listExecutionIntents().some(i=>i.nativeSessionId===id &&
      (i.status==='needs_reconciliation'||i.status==='reconciled'));
    if (existing) {
      if (
        !tainted(existing.openResult.nativeSessionId) &&
        existing.isolationKey === isolationKey &&
        checkpoint?.nativeSessionId === existing.openResult.nativeSessionId &&
        existing.principalGeneration === freshPrincipal.generation &&
        existing.setupOnly === setupOnly &&
        existing.binding === binding &&
        existing.readOnlySession === readOnlySession &&
        canonicalCwd(existing.cwd) === canonicalDesiredCwd &&
        existing.provider.isSessionReusable?.(hostSessionId) !== false
      ) {
        // Mark active turn BEFORE releasing pin so concurrent idle-hibernation sweeps NEVER see an unpinned gap (R3b)!
        this.host.scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
        activeRelease();
        checkpointSession(existing);
        return existing;
      }

      // Any change in task/review scope, session profile, policy/scope, cwd, generation, or model binding
      // MUST cleanly tear down the old live session and open an isolated fresh session.
      // An engine that exited in the meantime takes the same path and resumes its checkpoint below.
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
        if (!tainted(checkpoint.nativeSessionId)) {
          requestedResumeId = checkpoint.nativeSessionId;
        }
      }

      const openBase = {
        hostSessionId,
        principal: sessionPrincipal,
        cwd,
        ...(temporaryDirectory && {temporaryDirectory}),
        ...(binding.model ? { model: binding.model } : {}),
        ...(binding.effort ? { effort: binding.effort } : {}),
        permissionMode: effectivePermissionMode,
        systemPrompt: effectiveSystemPrompt,
        mcpServers: resolvedMcpServers,
        autoApproveDelivery,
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
      // Nobody is left to close a session that opens once the Daemon stops.
      if (this.stopping) {
        await provider.closeSession(hostSessionId).catch(logFailure('session', '停止时没能关闭会话'));
        conflict('SHUTTING_DOWN', 'Daemon 正在停止，不再开始新轮次');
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
