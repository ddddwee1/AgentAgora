import { canWriteTask } from './write-scope.js';
import { openScratch, buildDirectory } from './scratch.js';
import { conflict, fields } from '../support.js';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { AdapterCapabilityError, IsolationRequirementError, type AgentSessionProvider, type OpenSessionResult } from '@agora/adapters';
import type {
  AgentPrincipal, EngineKind, ExecutionIntent, ExecutionStopEvidence, McpServerSpec,
} from '@agora/protocol';
import { modelFailure } from '../org/models.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask } from '../store/state-store.js';
import type { AgentRuntimeBinding } from '../org/runtime.js';
import { logFailure } from '@agora/protocol';

const chatDelivery = '用户只看对话。先用用户的语言简述结论、改动、风险和未通过项，不复述派单或整份上游报告。勿要求打开文件或运行 /artifact。按需在对话展开原文，长细节置于文末「## 技术细节」。';

const responsibilities = {
  chief: '对整体交付负责。区分方案获认可、已实施、已验证。沿用已定选择，主动决定技术路线和任务调度，只问用户才能决定的事项。缺上下文先查 root 频道。',
  worker: '负责当前任务的实现和验证。保持既定目标、验收标准和共享环境基线。有分歧先反馈给委派人。',
};

function roleInstructions(principal: AgentPrincipal, custom?: string): string {
  return [
    custom ?? `Role: ${principal.role} (${principal.agentId})`, responsibilities[principal.role],
    '保留已有改动。仅清理本任务资源。本次交付约定或用户明确要求的提交和推送无需再问，其他外发或丢弃改动须明确同意。',
    '在授权和验收范围内主动求助、分工、移交和独立复验。可以直接联系同伴，无需逐次请示。消息不建立等待关系。重复告警、循环等待、授权或范围争议请 Chief 协调。',
    '优先自办，协作有益时复用已有成员。遵守指定人数、型号、分工和复审要求。任务中派单默认并行推进，需要等结果时调用 wait。',
    '完成全部要求再给最终交付，区分已测、未测、失败和待完成项。独立评审须有他人意见。',
    principal.role === 'chief' && '续做旧目标先用 agora_context(view=results) 查自己和直接委派的报告。用 followUp 指定旧 taskId 接续原成员及模型，不能靠重用名字选择模型。新派单按需在 members 显式指定模型。',
    principal.role === 'chief' && '跨会话文档按需用 agora_board 保存到 .agora/artifacts/，路径仅供成员交接。',
    '共享文档用 agora_board 读取，勿跨会话引用引擎私有目录。',
  ].filter(Boolean).join('\n');
}

export type SessionProfile =
  | 'task_exec'
  | 'task_coord'
  | 'coord';

export interface BoundSessionRecord {
  promptReceipt?: import('./contracts.js').PromptReceipt;
  readonly principalGeneration: number;
  readonly binding: AgentRuntimeBinding;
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
  waitingJob?:boolean;
  pauseInterrupted?:boolean;
  pauseGeneration?:number;
  settling?: boolean;
  next?: { action: 'continue' | 'blocked'; text: string; user?: boolean; resource?: import('@agora/protocol').Resource };
  readReports?: Set<string>;
  pages?: Map<string, [number,number][]>;
  sharedCheckout?: boolean;
  baseCommit?: string;
  commitBase?: {head?:string; branch?:string};
  initialChanges?: Set<string> | null;
  readonly targetDir: string | null;
  readonly attemptId: string;
  readonly taskId: string;
  readonly waveId: string;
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

type SessionHost = Pick<AgoraOrchestrator, 'workspaceId' | 'store' | 'scheduler'>;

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
      if (!exec.turnDispatched || ('waitingJob' in exec && exec.waitingJob)) continue;
      // An engine that does not take the cancellation is closed when the grace period ends (below).
      void exec.provider.cancelTurn(exec.hostSessionId, exec.turnId).catch(logFailure('session', '取消轮次的请求失败'));
      const timer = setTimeout(() => void this.closeUnresponsive(exec), this.cancelGraceMs).unref();
      void exec.settledPromise.finally(() => clearTimeout(timer));
    }
    void Promise.allSettled(executions.map(e => e.settledPromise)).finally(() => cancelling.delete(id));
  }

  /** An engine that ignores the interrupt would hold its member and resources forever. Its exit proves the stop instead. */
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

  ownsExecution(intent:ExecutionIntent) {
    return !!this.findOwnedBoundSession(intent);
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
          !this.host.store.getSetting('jobWait:'+intent.attemptId) && this.findOwnedBoundSession(intent) === bound,
      );
  }

  /** Ends what is left of an execution whose end nobody saw. `null` when there is nothing left to see, as after a restart. */
  async stopExecution(intent: ExecutionIntent): Promise<ExecutionStopEvidence | null> {
    const active = this.activeTaskExecutions.get(intent.attemptId);
    if (active) {
      active.abortController.abort();
      if (active.turnDispatched) {
        await active.provider.cancelTurn(active.hostSessionId, active.turnId).catch(logFailure('session', '取消轮次的请求失败'));
      }
      await active.settledPromise;
    }
    const bound = this.findOwnedBoundSession(intent);
    if (!bound) return null;
    const { hostSessionId } = bound;
    // Another turn of the member is at work in this session. It is never ended for the sake of an old one.
    if (this.isHostSessionBusy(hostSessionId) || this.closingHostSessions.has(hostSessionId)) return 'running';
    // No turn may start here until the engine is gone.
    this.closingHostSessions.add(hostSessionId);
    try {
      await bound.provider.closeSession(hostSessionId);
      if (this.boundSessions.get(hostSessionId) === bound) {
        this.boundSessions.delete(hostSessionId);
        this.host.scheduler.unregisterResidentSession(hostSessionId);
      }
      return 'stopped_partial';
    } finally {
      this.closingHostSessions.delete(hostSessionId);
      this.notifyWaveWakeups();
    }
  }

  async ensureSessionOpenWithReservedSlot(
    principal: AgentPrincipal,
    binding: AgentRuntimeBinding,
    provider: AgentSessionProvider,
    hostSessionId: string,
    releaseReservation: () => void,
    signal?: AbortSignal,
    contextTask?: Pick<StoredTask, 'taskId' | 'targetDir'>,
    coordination?: string,
  ): Promise<BoundSessionRecord> {
    const freshPrincipal = this.host.store.getPrincipal(principal.agentId) ?? principal;
    const contextTaskId = contextTask?.taskId;
    const { fileScope } = freshPrincipal;
    const taskDir = contextTask?.targetDir;
    const task = contextTaskId ? this.host.store.getTask(contextTaskId) : undefined;
    const writeDir = taskDir && task && canWriteTask(this.host.store, task, freshPrincipal, taskDir) ? taskDir : null;
    const source = fileScope.projectRoots[0]!;
    const scratch = task && task.repoWrite === false
      ? openScratch(this.host.store, task.taskId, source) : undefined;
    const desiredCwd = scratch ?? writeDir ?? source;
    const canonicalDesiredCwd = canonicalCwd(desiredCwd);
    // Every member runs directly on the host with the user's account permissions so devices such as NPU/GPU,
    // conda, Docker and SSH work without namespace isolation. `scopeDir` and `repoWrite: false` still set cwd,
    // write scopes, commit bounds and prompt instructions.
    const narrowedScope = !scratch && canonicalDesiredCwd !== canonicalCwd(source);

    const coordinatingChief = task && freshPrincipal.role === 'chief' && !task.targetDir && task.repoWrite !== false &&
      this.host.store.getSetting('chiefTask:' + task.taskId) === true;
    const sessionProfile: SessionProfile = coordination || !contextTaskId ? 'coord'
      : coordinatingChief ? 'task_coord' : 'task_exec';
    const isolationScope = coordination ?? (!contextTaskId ? 'coord:direct'
      : 'task:' + ((task && task.helper?.thread) || contextTaskId));

    const effectiveSystemPrompt = [
      roleInstructions(freshPrincipal, binding.systemPrompt),
      freshPrincipal.role==='chief' && '任务排障直接用 agora_task，无需宿主机命令。先用 agora_context(view=goals) 查编号，再用 status 核查阻塞。用 recover 传 taskId 和当前 revision 核验中断或重新调度。核实停止后你决定是否继续。用 agora_task 的 pause 或 resume 传 taskId 或 taskIds 自主暂停、恢复单项或多项任务。仅确需停止受管本地作业时用 stop_job 指定 jobId。尊重用户最新指示，不可恢复已取消的任务。',
      contextTaskId && '同目标成员可直接群发 message、讨论、分工和复验。重大缺陷先止损，通知受影响成员并同步 Chief，不必等批次结束。可以接受同伴的收尾建议或说明为何不受影响。同伴不能解除用户暂停。用户要求收尾时优先于原验收，立刻停止开新批次，只保留必要写入。用 checkpoint 加 text 保存断点、证据、版本、作业状态和下一步，随后立即结束本轮。可用 wakeBy 约定唤醒人，或 agent 提议移交，接手方核对后使用 accept 或 decline。长作业使用 job 异步管理，等待时直接结束本轮。仅在确定要停止作业并暂停时用 checkpoint 加 stopJobs:true。多设备用 resources 或 resourceType 和 count，遵守实际分配。不要轮询。',
      freshPrincipal.role==='chief' && '用户要盘点旧任务时用 agora_context(view="unresolved") 按游标读完。只盘点不派单。明确要求收尾才新建 Chief 根任务，先复用有效独立证据，再用 plan 关联来源，每批最多 32 项。先核对是否有人跟进。旧报告按原文拆分，按版本、复现方法、范围和预期结果去重，不凭标题销项。保留暂停，缺口和资料不足单列。决定延期、放弃或纠正关联要由用户答复。',
      contextTaskId && '任务中进度不算交付。未完请在本轮继续做，确需换轮用 agora_collaborate(action=continue,text=下一步)，受阻用 blocked 提问，先由委派人答复。技术问题由委派人和 Chief 解决。只有用户才能决定的事项才用 user:true，不代替用户同意。taskIds 仅确认派单。只有 agora_context(view=tasks) 返回 phase=running 才能报告已启动。显式 required:true 等待必需结果，默认不等待。',
      '可把能并行推进的多个任务一起传给 wait 的 taskIds。任一返回就接续一次，先处理就绪的工作，再按需对剩余任务 wait，无需逐个猜测谁先完成。复用同版本调查、构建和检查，复审聚焦改动与遗留风险。共享资源按需声明，别名勿含敏感信息。目录范围重叠也会并行。自行核对 Git 状态和并行改动，按文件分工，共用文件先约定一人整合，写入前复查最新内容。远端实验和临时构建传 repoWrite:false，省略 scopeDir。',
      binding.engineKind==='agy-acp' && '下文的 agora_ 工具名是简称。调用时使用当前工具列表里的完整名称（含 MCP 前缀），例如 mcp_agora_agora_collaborate。',
      task && writeDir &&
        '负责交付时用 agora_context(view=assignment,brief=true) 核对最新终点、分支和回执。用户例外优先。验收通过才交付，分开报告测试、提交、推送和部署。先核对完整待推送范围和自动部署风险，只在约定内执行，未决结果先查远端，不盲重试。授权本地提交用 agora_commit，直接列文件，无需 git add。已获授权并逐项核对本轮前的改动时加 includeExisting:true。不得夹带无关改动。子仓库用 scopeDir 指到仓库根目录。',
      task?.helper?.focusDir && '关注目录 '+JSON.stringify(task.helper.focusDir)+'。',
      task?.helper?.reviewOf && '独立评审材料 '+JSON.stringify(task.helper.reviewOf)+'。请用 agora_context 读取此 evidenceRef 并复核实际版本。',
      coordinatingChief &&
        '本轮仅协调，不写仓库。可以委派写入，亲自改仓时用 continue 加 repoWrite:true 切换下一轮，汇总用 false。',
      scratch && '当前目录是本任务专属临时目录，脚本与构建放在这里，任务结束自动清理。源码根目录 ' + JSON.stringify(source) + ' 只供查阅，项目约定见其中的 AGENTS.md 或 CLAUDE.md。可按用户授权执行远端操作。不得修改本地项目、提交、推送或向下授予仓库写权限。',
      contextTaskId && '分工只写目标、范围、验收和材料引用。实现者可直接邀同伴 review，发现问题用 message 尽早反馈，修复后用 followUp 指向上次任务复核增量，分歧才请负责人裁决。复用可核实的构建和测量，先小样对照，再完整验收。部分克隆先用 git --no-lazy-fetch show --no-patch 核对提交摘要，按需获取差异。长命令合批，避免轮询。交付先简述结论、变更、证据与遗留问题，长报告按需引用。',
      contextTaskId && '有多项明确要求时根任务可用 plan 传 text 和 criteria 约定清单，派单指定 checkIds。需要复验的项目用 reviewOf 绑定交付。验证对象用实际提交号或构建摘要，记录环境和结果。验收缺口由负责人决定补做、复验或如实报告，申请延期用 blocked 加 user:true 和 defer。不得自行降低必验要求。',
      contextTaskId && '完成工作后用 agora_collaborate 的 report 提交 text 正文，assessment 数组填写 passed、failed、unverified 或 deferred，evidenceRefs 可引用可读的报告。交付文件时用 files 数组列出工作区根目录下的相对文件路径，便于用户下载。进度、暂停和问题无需交付。',
      task &&
        '需要报告可用 agora_board(write,artifact=文件名.md,text=正文)，由框架单独保存。非 Git 文件用 file 和 versionRef 共享，接收方查 results。',
      '命令直接以用户账号的权限在本机运行，可用 conda、GPU、NPU、Docker 和 SSH。远端操作只限用户已授权的主机。项目之外只改任务需要的内容，不删除不是自己创建的文件。操作 Agora 用 agora_ 工具，不自行运行 agora 命令。',
      narrowedScope && '项目中只修改当前目录内的文件，不要改动其余部分。',
      chatDelivery,
      binding.engineKind === 'claude-code' && '经 SSH 的命令保留退出状态，避免用 head 等管道掩盖失败，必要时先设 set -o pipefail。',
    ].filter(Boolean).join('\n');

    const shared = new Set(fileScope.sharedReadOnlyDeps);
    if (scratch) shared.add(source);
    if (task && this.host.store.getSetting('root'))
      shared.add(buildDirectory(this.host.store,task));
    shared.delete(desiredCwd);
    const sessionPrincipal = {
      ...freshPrincipal,
      fileScope: {
        ...fileScope,
        projectRoots: [desiredCwd],
        sharedReadOnlyDeps: [...shared].sort(),
        writableRoots: [desiredCwd],
      },
    };
    const resolvedMcpServers = binding.mcpServers?.length ? binding.mcpServers
      : this.defaultMcpServersFactory?.(sessionPrincipal, binding.engineKind) ?? [];
    const autoApproveDelivery = !binding.mcpServers?.length;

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
        allowedScopes: [...freshPrincipal.allowedScopes].sort(),
        cwd: canonicalDesiredCwd,
        sharedReadOnlyDeps: sessionPrincipal.fileScope.sharedReadOnlyDeps,
        autoApproveDelivery,
        engineKind: binding.engineKind,
        model: binding.model ?? null,
        effort: binding.effort ?? null,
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
    // A single text-only repair must never replace or resume the original working session.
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
        existing.binding === binding &&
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
        ...(binding.model ? { model: binding.model } : {}),
        ...(binding.effort ? { effort: binding.effort } : {}),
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
        binding,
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
