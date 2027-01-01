import { checkpoint, parkCheckpoint, saveCheckpoint, markSaved } from './checkpoints.js';
import { carriedPrompt } from './carried.js';
import { deferralQuestion } from './acceptance.js';
import { resolutionQuestion } from './resolution.js';
import { pauseRequested, userPaused } from './goal-control.js';
import { required, conflict, deny, fail, fields } from '../support.js';
import { randomUUID } from 'node:crypto';
import { AdapterCapabilityError, IsolationRequirementError } from '@agora/adapters';
import type {
  AgentPrincipal, AgoraEvent, Attempt, EngineKind, ExecutionIntent, UserInputRecord,
} from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { AgoraCoreError, PolicyForbiddenError, StaleGenerationError } from '../errors.js';
import { modelFailure } from '../org/models.js';
import { setExecutionIntentMetadata } from '../reconcile/reconciliation-manager.js';
import type { InboxDeliveryRecord, StoredTask } from '../store/state-store.js';
import {
  assertResumeTargetsValid, adoptStoppedDelegation,
} from '../waitgroup/waitgroup-engine.js';
import { collectDelivery, observeDelivery } from './delivery.js';
import { observeCheckout } from '../git/git.js';
import { canWriteTask } from './write-scope.js';
import { SessionRegistry, startExecution, type ActiveCoordinationExecution, type ActiveTaskExecution, type BoundSessionRecord } from './sessions.js';
import {
  consumeTurn, turnFailure, turnRecord, cancelled, formatHumanAnswersSuffix, type OrchestratorSubscriber,
} from './turn-stream.js';
import { SimulatedCrashError, type SimulatedCrashPoint, type DispatchPromptContext } from './contracts.js';
import { logFailure } from '@agora/protocol';

/**
 * Tidying up after a turn, which must not undo what is done. A failure is logged all the same: it can leave a slot, a
 * reservation or a session behind.
 */
function tidy(what: string, step: () => unknown): Promise<void> | void {
  try {
    const result = step();
    if (result instanceof Promise) return result.then(() => undefined, logFailure('dispatch', what));
  } catch (error) {
    logFailure('dispatch', what)(error);
  }
}

function park(task: StoredTask) {
  return task.status === 'paused' ? {prePauseStatus:'waiting_dependency' as const} : {status:'waiting_dependency' as const};
}

type DispatchHost = Pick<AgoraOrchestrator,
  'workspaceId' | 'store' | 'clock' | 'scheduler' | 'userInputs' | 'models' | 'jobs' | 'notifyOwner' |
  'reconciliationManager' | 'waitGroupEngine' | 'lockManager' | 'waveTracker' | 'getProvider' | 'memberBinding' | 'closeStaleModelSession' | 'chatOf'>;

interface Hooks {
  sessions: SessionRegistry;
  cancellingTasks: ReadonlySet<string>;
  cancellingWaves: ReadonlySet<string>;
  subscribers: Set<OrchestratorSubscriber>;
  ensureReady(): void;
  resolveEffectiveTargetDir(task: StoredTask, member: AgentPrincipal): string | null;
  leasePendingInstructions(params: {
    readonly principal: AgentPrincipal;
    readonly scopes: readonly string[];
    readonly turnId: string;
    readonly attemptId: string;
    readonly waveId?: string;
    readonly standalone?: boolean;
  }): InboxDeliveryRecord[];
  handleToolApproval(host: string, execution: Record<string, unknown>,
    event: Extract<AgoraEvent, { type: 'approval.requested' }>, files?: string[]): Promise<void>;
}

function taskTurnScopes(principal: AgentPrincipal, task: StoredTask): string[] {
  return principal.role === 'chief' ? ['root', 'council'] : ['project:' + task.projectId];
}

function coordTurnScopes(explicitScope?: string, explicitScopes?: readonly string[]): string[] {
  if (explicitScopes && explicitScopes.length > 0) return [...new Set(explicitScopes.filter(Boolean))];
  return explicitScope ? [explicitScope] : ['root', 'council'];
}

function appendInboxBodies(prompt: string, deliveries: readonly InboxDeliveryRecord[]): string {
  if (!deliveries.length) return prompt;
  return [prompt, ...deliveries.map((d) => d.body)].join('\n');
}

// Pauses between consecutive failed engine starts of one task. A single hiccup retries at once.
// After the last pause the task stops with a visible reason.
const START_RETRY_MS = [0, 1000, 2000, 4000, 8000, 15000, 30000];
const NOT_SENT = '本机已收到请求，本轮未发送给模型。';
// The first thing that the engine which takes over reads. It judges the work by its own rules, so it hears why Codex stopped.
const takeover = (why: string) => '原引擎' + why + '，任务改由你接手，你看不到它的会话。先核对工作目录、已有交付和已派出的任务（agora_context 的 view=tasks），' +
  '已完成的不重做，再继续剩余部分。';
const TAKEOVER = takeover(' Codex 因内容安全策略（cyber_policy）中止') + '任务中有你不能做的内容就如实说明，不要改写要求来绕过限制。';
const engineName = (kind: EngineKind) =>
  kind === 'agy-acp' ? 'AGY' : kind === 'codex-app-server' ? 'Codex' : kind === 'claude-code' ? 'Claude Code' : '引擎';

// Never copy raw engine output, shell arguments or local paths into a shared receipt.
export function sessionStartFailure(error: unknown): string | undefined {
  if (!(error instanceof IsolationRequirementError || error instanceof AdapterCapabilityError)) return;
  const engine = engineName(error.engineKind);
  if (error instanceof IsolationRequirementError) {
    return NOT_SENT + engine + ' 的会话设置未通过检查，会话未启动。请运行 agora doctor 核对。';
  }
  return NOT_SENT + engine + ' 未能确认所需的协议或权限模式，会话未启动。请检查引擎配置。';
}

function isTransientSqliteBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /SQLITE_BUSY|SQLITE_LOCKED/i.test(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

export class TurnDispatcher {
  private readonly startRetries = new Map<string, { failures: number; until: number; engine: string; transport?:boolean }>();

  constructor(private readonly host: DispatchHost, private readonly hooks: Hooks) {}

  /** Set while a task whose engine did not start waits for its next try. */
  startRetry(taskId: string): { readonly waitMs: number; readonly reason: string } | undefined {
    const retry = this.startRetries.get(taskId);
    const waitMs = retry ? retry.until - this.host.clock.now() : 0;
    if (!retry || waitMs <= 0) return;
    if (retry.transport) return {waitMs,reason:'AGY 请求暂时失败，稍后自动接续一次'};
    return { waitMs, reason: `${retry.engine} 未能启动，稍后自动重试（第 ${retry.failures}/${START_RETRY_MS.length} 次）` };
  }

  private blocked(task: StoredTask) {
    return this.host.store.goalControl(task.waveId).paused || userPaused(this.host.store,task) ||
      this.hooks.cancellingTasks.has(task.taskId) ||
      ['paused', 'cancelled', 'succeeded', 'needs_reconciliation'].includes(task.status);
  }

  private deliverAnswers(attemptId: string, filter: { taskId?: string; hostSessionId?: string; waveId?: string }) {
    const answers = this.host.store.listUndeliveredAnsweredUserInputs(filter);
    if (answers.length) this.host.store.markUserInputsDelivered(answers.map(u => u.inputId), attemptId);
    return answers;
  }

  private binding(agentId: string) {
    const binding = required(this.host.memberBinding(agentId), 'AgentRuntimeBinding', agentId);
    return { binding, provider: this.host.getProvider(binding.engineKind) };
  }

  // Claim the session and pool before waiting for resident capacity. No attempt
  // or turn accounting is consumed while a previous resident is still shutting down.
  private async reserve(hostSessionId: string, task?: {
    targetDir: string | null; waveId: string; taskId: string;
  }) {
    const { sessions } = this.hooks;
    const { scheduler } = this.host;
    if (sessions.isHostSessionTaintedByReconciliation(hostSessionId))
      conflict('HOST_SESSION_RECONCILING', `Host session "${hostSessionId}" is checking the previous execution`);
    if (sessions.isHostSessionBusy(hostSessionId))
      fail('SESSION_BUSY', 429, `Host session "${hostSessionId}" already has an active turn${task ? ' in progress' : ''}`);
    const pool = task ? 'execution' as const : 'interaction' as const;
    const leaseId = (task ? 'lease-' : 'coord-') + randomUUID().slice(0, 8);
    const ownerToken = (task ? 'task-owner-' : 'coord-owner-') + randomUUID();
    if (!scheduler.tryAcquireSlot({ pool, leaseId })) {
      fail('POOL_CAPACITY_EXHAUSTED', 429, task
        ? `No concurrency capacity available in pool="${pool}" in wave="${task.waveId}"` : 'Interaction pool is full');
    }
    if (!sessions.tryAcquireHostSessionBusy(hostSessionId, ownerToken)) {
      scheduler.releaseSlot(pool, leaseId);
      fail('SESSION_BUSY', 429, `Host session "${hostSessionId}" already has an active turn${task ? ' in progress' : ''}`);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      sessions.releaseHostSessionBusy(hostSessionId, ownerToken);
      scheduler.releaseSlot(pool, leaseId);
    };
    try {
      const unpin = await scheduler.reserveResidentSlot(hostSessionId);
      const abandon = () => {
        unpin();
        release();
      };
      return { leaseId, ownerToken, pool, abandon, unpin };
    } catch (error) {
      release();
      throw error;
    }
  }

  private active(principal:AgentPrincipal) {
    const current=this.host.store.getPrincipal(principal.agentId);
    if(!current?.active)deny('成员已停用 '+principal.agentId);
    if(current.generation!==principal.generation)
      throw new StaleGenerationError(principal.agentId,principal.generation,current.generation);
    return current;
  }

  // Both kinds of turns obey the same boundary: after dispatch the recipient
  // may already have acted, before dispatch the inputs can be handed back.
  private unwind(bound:BoundSessionRecord|null,startedAt:number,attemptId:string,
      context:{turnId:string;agentId:string},sent:boolean,error?:unknown) {
    const {store,workspaceId,clock}=this.host;
    const {turnId}=context, previous=store.getTurnRecord(turnId);
    if(bound && (previous?.terminalStatus==='running'||(!previous && sent)))store.upsertTurnRecord({
      ...turnRecord(bound,turnId,workspaceId,startedAt),nativeTurnOrRpcId:previous?.nativeTurnOrRpcId??null,
      terminalStatus:sent?'unknown':'failed',endedAt:clock.now(),
    });
    if(!sent){
      store.clearUserInputsDeliveredForAttempt(attemptId);
      store.releaseInboxLeasesForTurn(turnId);
      return;
    }
    const reason=error instanceof Error?error.message:String(error);
    store.markInboxLeasesUnknown(turnId,reason);
    store.appendEvent('turn.terminal',{...context,terminalType:'turn.failed',finalText:'',outcomeUnknown:true,error:reason});
  }

  private rollback(fn:()=>void){
    for(let retry=0;;retry++){
      try{return this.host.store.transaction(fn)}
      catch(error){if(retry===2 || !isTransientSqliteBusyError(error))throw error}
    }
  }

  async dispatchTaskAttempt(
    taskId: string,
    input: {
      readonly prompt: string | ((ctx: DispatchPromptContext) => string);
      readonly resumeIntentId?: string;
      readonly forbidPendingResume?: boolean;
      readonly replyTo?: StoredTask;
      readonly partial?: string;
      readonly expectedTaskRevision?: number;
      readonly crashPoint?: SimulatedCrashPoint;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly attempt: Attempt;
    readonly executionIntent: ExecutionIntent;
    readonly terminalEvent: AgoraEvent;
  }> {
    const { sessions, cancellingWaves } = this.hooks;
    const { store, scheduler, waveTracker, clock } = this.host;
    this.hooks.ensureReady();
    const taskBefore = required(store.getTask(taskId), 'Task', taskId);
    if (this.blocked(taskBefore)) conflict('TASK_NOT_RUNNABLE', `Task "${taskId}" is in non-runnable status "${taskBefore.status}"`);
    if (input.expectedTaskRevision !== undefined && taskBefore.revision !== input.expectedTaskRevision) {
      conflict('STALE_TASK_REVISION',
        `Task "${taskId}" revision changed (${input.expectedTaskRevision} != ${taskBefore.revision})`);
    }

    let preReserveWaitGroupId: string | undefined;
    if (input.resumeIntentId) {
      const ri = required(store.getResumeIntent(input.resumeIntentId), 'ResumeIntent', input.resumeIntentId);
      if (ri.taskId !== taskBefore.taskId)
        conflict('STALE_RESUME_INTENT', `ResumeIntent "${ri.intentId}" belongs to task "${ri.taskId}", not "${taskBefore.taskId}"`);
      if (ri.taskRevision !== taskBefore.revision) {
        store.cancelResumeIntent(ri.intentId);
        conflict('STALE_TASK_REVISION',
          `ResumeIntent "${ri.intentId}" revision (${ri.taskRevision}) != current task revision (${taskBefore.revision})`);
      }
      preReserveWaitGroupId = ri.waitGroupId;
    }
    const preReserveTargetSnapshot = assertResumeTargetsValid(store, {
      requesterTaskId:taskBefore.taskId, waitGroupId:preReserveWaitGroupId,
    });

    const wave = required(store.getWave(taskBefore.waveId), 'Wave', taskBefore.waveId);
    if (wave.cancelledByUser || cancellingWaves.has(wave.waveId))
      conflict('WAVE_CANCELLED', `Wave "${wave.waveId}" is cancelled or cancelling`);

    const principal = store.getPrincipal(taskBefore.assignee);
    if (!principal || !principal.active) deny(`Assignee "${taskBefore.assignee}" is not an active principal`);
    this.host.models.requireReady(principal.agentId, wave.waveId);
    if (principal.role !== 'chief' && principal.projectId !== taskBefore.projectId)
      deny('执行人不属于当前项目');
    const { binding, provider } = this.binding(principal.agentId);

    const hostSessionId = `${this.host.workspaceId}:${principal.agentId}`;
    const question = input.replyTo;
    const needsConfirmation = !question && !!store.getSetting('root');
    const targetDir = this.hooks.resolveEffectiveTargetDir(taskBefore, principal);
    if (targetDir && store.getSetting('root') && !canWriteTask(store, taskBefore, principal, targetDir))
      deny('Task target is not an authorized write root');

    const queued=()=>store.listResumeIntents('queued').filter(r=>r.taskId===taskId && r.taskRevision===taskBefore.revision);
    const before=new Set(queued().map(r=>r.intentId));
    const validatePending=()=>{
      if(!input.resumeIntentId && queued().some(r=>input.forbidPendingResume || !before.has(r.intentId)))
        conflict('RESUME_TARGET_CHANGED','等待期间有新结果，重新构造任务上下文');
    };
    validatePending();

    const { leaseId, ownerToken, pool, abandon, unpin } = await this.reserve(hostSessionId, {
      targetDir, waveId: wave.waveId, taskId,
    });
    let releaseResidentReservation: (() => void) | null = unpin;

    if (input.crashPoint === 'after_resume_intent_before_execution_intent') {
      if (input.resumeIntentId) {
        store.claimResumeIntent(input.resumeIntentId, leaseId, {
          taskId: taskBefore.taskId,
          taskRevision: taskBefore.revision,
        });
      }
      abandon();
      throw new SimulatedCrashError(input.crashPoint);
    }

    const turnId = `turn-${randomUUID().slice(0, 8)}`;

    let attempt!: Attempt;
    let executionIntent!: ExecutionIntent;
    let lockWriteGen = 0;
    let deliveredUserInputs: UserInputRecord[] = [];
    let leasedInbox: InboxDeliveryRecord[] = [];
    let previousTaskStatus: StoredTask['status'] = taskBefore.status;
    let resumeWaitGroupId: string | null = null;
    let claimedResumeIntentIds: string[] = [];
    const allowedTaskScopes = taskTurnScopes(principal, taskBefore);

    try {
      // Atomic pre-dispatch transaction: claim resume_intent + create Attempt + record write scope
      // + persist ExecutionIntent + bind undelivered human answers + lease matching inbox deliveries + record turn accounting!
      const committed = store.transaction(() => {
        const freshTask = store.getTask(taskId)!;
        const freshWave = store.getWave(freshTask.waveId)!;
        // Given to another member while this dispatch waited for a slot: the next round starts it there.
        if (freshTask.assignee !== principal.agentId)
          conflict('TASK_REASSIGNED', `Task "${taskId}" was reassigned to "${freshTask.assignee}" before claim`);
        const freshPrincipal=this.active(principal);
        if (freshWave.cancelledByUser || cancellingWaves.has(freshWave.waveId) || this.blocked(freshTask)) {
          conflict('TASK_NOT_RUNNABLE', `Task "${taskId}" became "${freshTask.status}" before claim`);
        }
        if (input.expectedTaskRevision !== undefined && freshTask.revision !== input.expectedTaskRevision) {
          conflict('STALE_TASK_REVISION', `Task "${taskId}" revision changed before claim`);
        }
        const freshTargetDir = this.hooks.resolveEffectiveTargetDir(freshTask, freshPrincipal);
        if (freshTargetDir !== targetDir) {
          conflict('TARGET_DIR_CHANGED', `Task "${taskId}" targetDir changed before claim`);
        }
        if (freshTargetDir && store.getSetting('root') && !canWriteTask(store, freshTask, freshPrincipal, freshTargetDir))
          deny('Task target is not an authorized write root');
        let claimedWaitGroupId: string | null = null;
        const claimedResumeIds: string[] = [];
        if (input.resumeIntentId) {
          const ri = store.getResumeIntent(input.resumeIntentId);
          if (!ri || ri.taskId !== freshTask.taskId || ri.taskRevision !== freshTask.revision) {
            if (ri) store.cancelResumeIntent(ri.intentId);
            conflict('STALE_TASK_REVISION',
              `ResumeIntent "${input.resumeIntentId}" does not match current task revision ${freshTask.revision}`);
          }
          assertResumeTargetsValid(store, {
            waitGroupId: ri.waitGroupId,
            requesterTaskId: freshTask.taskId,
          });
          claimedWaitGroupId=ri.waitGroupId;
          const claims=[ri.intentId];
          for(const r of queued()){
            if(r.intentId===ri.intentId)continue;
            const g=store.getWaitGroup(r.waitGroupId);
            if(g?.taskId===taskId && g.taskRevision===freshTask.revision && g.status==='satisfied' && g.originTurnEnded)
              claims.push(r.intentId);
          }
          for(const id of claims){
            if(!store.claimResumeIntent(id,leaseId,{taskId,taskRevision:freshTask.revision}))
              conflict('RESUME_INTENT_ALREADY_CLAIMED','结果已接收或取消 '+id);
            claimedResumeIds.push(id);
          }
        } else {
          validatePending();
          const claimTargetSnapshot = assertResumeTargetsValid(store, { requesterTaskId: freshTask.taskId });
          if (preReserveTargetSnapshot !== claimTargetSnapshot) {
            conflict(
              'RESUME_TARGET_CHANGED',
              `Adopted dependency target state changed while awaiting capacity for task "${freshTask.taskId}"; yielding stale initial dispatch`,
            );
          }
        }

        // No await between this conflict check and creating the execution intent.
        const busy = store.resourceBlocker(freshTask,true);
        if (busy) conflict('RESOURCE_BUSY', busy.reason);
        waveTracker.recordTurnStarted(wave.waveId);

        const att = store.createAttempt({
          taskId, turnId, taskRevision: freshTask.revision, executorAgentId: principal.agentId,
        });
        const ids = { intentId: `ei-${randomUUID().slice(0, 8)}`, taskId, attemptId: att.attemptId };
        const writeGen = targetDir ? this.host.lockManager.acquire({
          ...ids, targetDir, holderAgentId: principal.agentId,
        },true).writeGeneration : 0;
        const intent = store.createExecutionIntent({ ...ids, targetDir, writeGeneration: writeGen, hostSessionId });
        const prevStatus = freshTask.status;
        setExecutionIntentMetadata(store, intent.intentId, {
          externallyDispatched: false,
          resumeIntentIds: claimedResumeIds,
          leaseId,
          previousTaskStatus: prevStatus,
        });
        const undelivered = this.deliverAnswers(att.attemptId, { taskId });
        const inbox = this.hooks.leasePendingInstructions({
          principal: freshPrincipal,
          scopes: allowedTaskScopes,
          turnId,
          attemptId: att.attemptId,
          waveId: wave.waveId,
        });
        store.updateTask(freshTask.taskId, { status: 'running' });
        return { att, intent, writeGen, undelivered, inbox, prevStatus, claimedWaitGroupId, claimedResumeIds };
      });

      attempt = committed.att;
      executionIntent = committed.intent;
      lockWriteGen = committed.writeGen;
      deliveredUserInputs = committed.undelivered;
      leasedInbox = committed.inbox;
      previousTaskStatus = committed.prevStatus;
      resumeWaitGroupId = committed.claimedWaitGroupId;
      claimedResumeIntentIds = committed.claimedResumeIds;
    } catch (error) {
      abandon();
      throw error;
    }

    const { attemptId } = attempt;
    const context = { taskId, attemptId, turnId, agentId: principal.agentId, pool };
    const finish = (terminalEvent: AgoraEvent) => ({
      attempt: store.getAttempt(attemptId)!, executionIntent: store.getExecutionIntent(executionIntent.intentId)!, terminalEvent,
    });
    const releaseModel=()=>{
      sessions.runningAttempts.delete(attemptId);
      if (sessions.releaseHostSessionBusy(hostSessionId, ownerToken))
        scheduler.touchResidentSession(hostSessionId,{hasActiveTurn:false});
    };
    let stopObserving: (() => void) | undefined;
    let executionCleared = false;
    const clearExecution = () => {
      if (executionCleared) return;
      executionCleared = true;
      releaseModel();
      sessions.activeTaskExecutions.delete(attemptId);
      stopObserving?.();
    };
    let workerBranchStarted = false;
    let leaseReleased = false;
    const releaseLease = () => {
      if (leaseReleased) return;
      leaseReleased = true;
      try {
        if (workerBranchStarted) {
          workerBranchStarted = false;
          waveTracker.onWorkerBranchEnded(wave.waveId);
        }
      } finally {
        scheduler.releaseSlot(pool, leaseId);
      }
    };
    const safeReleaseLease = () => {
      try {
        releaseLease();
      } catch {
        // Concurrency slot is guaranteed released in releaseLease's finally; never mask errors or regress committed turns.
      }
    };

    const cancelRequested = () => this.hooks.cancellingTasks.has(taskId) || cancellingWaves.has(wave.waveId) ||
      !!store.getWave(wave.waveId)?.cancelledByUser;

    let activeExec: (ActiveTaskExecution & { readonly detach: () => void }) | null = null;
    let boundRecord: BoundSessionRecord | null = null;
    let externallyDispatched = false;
    let finalizationCommitted = false;

    try {
      if (pool === 'execution') {
        waveTracker.onWorkerBranchStarted(wave.waveId);
        workerBranchStarted = true;
      }

      if (input.crashPoint === 'after_execution_intent_before_dispatch') {
        releaseResidentReservation?.();
        releaseResidentReservation = null;
        clearExecution();
        safeReleaseLease();
        throw new SimulatedCrashError(input.crashPoint);
      }

      const execution = startExecution(principal.agentId, hostSessionId, turnId, ownerToken, provider, input.signal);
      activeExec = {
        ...execution,
        principalGeneration: principal.generation,
        scopes: allowedTaskScopes,
        targetDir,
        attemptId,
        taskId,
        waveId: wave.waveId,
      };
      if (targetDir) stopObserving = this.host.lockManager.observeWriter(activeExec);
      sessions.activeTaskExecutions.set(attemptId, activeExec);
      if (targetDir && store.getSetting('root')) {
        const initial = await observeCheckout(targetDir, activeExec.abortController.signal);
        activeExec.baseCommit = initial?.head;
        if (initial) activeExec.commitBase={head:initial.head,branch:initial.branch};
        activeExec.initialChanges = initial?.paths ?? null;
      }

      const adoptedTargetParams = resumeWaitGroupId
        ? { waitGroupId: resumeWaitGroupId, requesterTaskId: taskId }
        : { requesterTaskId: taskId };
      const resumeTargetSnapshot = assertResumeTargetsValid(store, adoptedTargetParams);
      if (!input.resumeIntentId && preReserveTargetSnapshot !== resumeTargetSnapshot) {
        conflict(
          'RESUME_TARGET_CHANGED',
          `Adopted dependency target state changed before prompt build for task "${taskId}"; rolling back stale initial dispatch`,
        );
      }
      const prior = sessions.boundSessions.get(hostSessionId);
      const bound = await sessions.ensureSessionOpenWithReservedSlot(principal, binding, provider,
        hostSessionId, releaseResidentReservation, activeExec.abortController.signal, activeExec);
      boundRecord = bound;
      releaseResidentReservation?.();
      releaseResidentReservation = null;
      // The engine started while the Daemon began to stop, or to upgrade: the turn waits, and nothing is lost.
      this.hooks.ensureReady();

      const freshSession=prior!==bound && !bound.openResult.resumed;
      const sending={taskId,turnId,revision:attempt.taskRevision,parts:new Map<string,string>()};
      const previous=bound.promptReceipt;
      const resolvedPrompt = typeof input.prompt === 'function'
        ? input.prompt({
            taskId, taskRevision: attempt.taskRevision, attemptId, turnId, answeredUserInputs: deliveredUserInputs,
            freshSession,sending,previous,
            resumedGroups: new Set(claimedResumeIntentIds.map(id => store.getResumeIntent(id)!.waitGroupId)),
          })
        : input.prompt + formatHumanAnswersSuffix(deliveredUserInputs);

      // Guard: if Wave or Task was cancelled while session was still opening, stop cleanly BEFORE startTurn!
      if (activeExec.abortController.signal.aborted || cancelRequested()) {
        const cancelledEv = cancelled(hostSessionId, turnId, clock);
        store.transaction(() => {
          store.clearUserInputsDeliveredForAttempt(attemptId);
          store.releaseInboxLeasesForTurn(turnId);
          for (const riId of claimedResumeIntentIds) {
            store.cancelResumeIntent(riId, leaseId);
          }
          executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: 'stopped_clean',
            nativeSessionId: bound.openResult.nativeSessionId,
            hostSessionId,
          });
          setExecutionIntentMetadata(store, executionIntent.intentId, undefined);
          store.updateAttemptStatus(attemptId, 'cancelled');
          store.updateTask(taskId, { status: 'cancelled' });
          store.appendEvent('turn.terminal', {
            ...context,
            terminalType: cancelledEv.type,
            finalText: '',
            outcomeUnknown: false,
          });
          if (targetDir) {
            this.host.lockManager.release(targetDir, lockWriteGen);
          }
        });
        finalizationCommitted = true;
        tidy('清理执行记录失败', () => clearExecution());
        safeReleaseLease();
        await tidy('回收多余的空闲成员失败', () => scheduler.reclaimExcessIdleWorkers());
        return finish(cancelledEv);
      }

      // Guard principal generation & resume target freshness, then atomically mark dispatched + lease newly arrived inbox messages!
      let limits='';
      const extraInbox = store.transaction(() => {
        const current=required(store.getTask(taskId),'Task',taskId);
        if (store.goalControl(current.waveId).paused) conflict('WAVE_PAUSED','目标已暂停，保留待派发任务');
        if (current.assignee!==taskBefore.assignee || current.revision!==taskBefore.revision || current.status==='paused' || userPaused(store,current))
          conflict('TASK_CHANGED','任务已暂停或已变化，不能沿用旧派发');
        limits=carriedPrompt(store,current,attemptId,freshSession);
        const latestPrincipal=this.active(principal);
        validatePending();
        const currentSnapshot = assertResumeTargetsValid(store, adoptedTargetParams);
        if (resumeTargetSnapshot !== currentSnapshot) {
          conflict(
            'RESUME_TARGET_CHANGED',
            `Adopted dependency target state changed while opening session for task "${taskId}"; rolling back stale prompt`,
          );
        }
        executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
          status: 'dispatched',
          ...fields(bound.openResult, 'nativeSessionId', 'connectionInstanceId', 'connectionGeneration'),
          hostSessionId,
        });
        setExecutionIntentMetadata(store, executionIntent.intentId, {
          externallyDispatched: true,
          processGroupId: bound.openResult.processGroupId,
          resumeIntentIds: claimedResumeIntentIds,
          leaseId,
          previousTaskStatus,
        });
        store.upsertTurnRecord({ ...turnRecord(bound, turnId, this.host.workspaceId, clock.now()),
          nativeTurnOrRpcId: null, terminalStatus: 'running', endedAt: null });
        return this.hooks.leasePendingInstructions({
          principal: latestPrincipal,
          scopes: allowedTaskScopes,
          turnId,
          attemptId,
          waveId: wave.waveId,
        });
      });
      if (extraInbox.length) leasedInbox = [...leasedInbox, ...extraInbox];

      externallyDispatched = true;
      this.startRetries.delete(taskId);
      sessions.runningAttempts.set(attemptId, { hostSessionId, turnId, provider });
      activeExec.turnDispatched = true;
      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });

      const writers = targetDir ? this.host.lockManager.writingHint(targetDir, attemptId) : '';
      if (writers) activeExec.sharedCheckout = true;
      const prompt = appendInboxBodies(resolvedPrompt+limits+writers, leasedInbox) + (question ?
        '\n本轮只答复协作者 ' + question.assignee + ' 的问题 ' + JSON.stringify(question.helper!.question) +
        '。直接用正文答复，原任务继续等待。可用 review 征求同伴意见后再答。需用户决定时用 blocked 加 user:true 提问。不得代替用户授权。' : needsConfirmation ?
        '\n完成任务 '+taskId+' 时调用 agora_collaborate(action="report",text=交付正文,assessment=结论数组)，然后结束本轮。' : '');
      // Suppress repeats only after a confirmed send.
      bound.promptReceipt=undefined;
      const stream = provider.startTurn(hostSessionId, { turnId, prompt }, activeExec.abortController.signal);

      if (input.crashPoint === 'after_dispatch_before_result') {
        clearExecution();
        safeReleaseLease();
        throw new SimulatedCrashError(input.crashPoint);
      }

      const { finalEv, outcomeUnknown, issue, persist, lastMessage, confirmed, assessment, usedTools, submitted, jobs } = await consumeTurn(this.host, stream, {
        principal, bound, turnId, attemptId, waveId: wave.waveId,
        startedAt: attempt.startedAt, task: { taskId, pool }, cancelRequested,
        waitForJob:ended=>this.host.jobs.wait(activeExec!,()=>{
          store.setSetting('jobWait:'+attemptId,true);
          releaseModel();
          safeReleaseLease();
        },ended),
      }, this.hooks.subscribers, (ev, files, execution) => this.hooks.handleToolApproval(hostSessionId, execution, ev, files));

      activeExec.settling = true;
      const answer = finalEv.type === 'turn.completed' ? submitted?.text || finalEv.finalText?.trim() || lastMessage : undefined;
      const jobComplete=jobs.length && (!confirmed || jobs.some(j=>!j.external)) && checkpoint(store,taskId)?.attemptId!==attemptId &&
        !pauseRequested(store,taskId) && !store.goalControl(wave.waveId).paused;
      const next = finalEv.type === 'turn.completed'
        ? activeExec.next ?? (jobComplete ? {action:'continue' as const,text:'后台作业已退出，请查看日志并核对结果，勿重复启动。'+JSON.stringify(jobs)} : undefined) ?? (question && !answer ? {action:'blocked' as const,text:question.helper!.question!} : undefined)
        : undefined;
      const unconfirmed = needsConfirmation && !confirmed;
      // A reply without a report is mostly a yield. It is delivered as it stands, without a look at the files.
      let observation = targetDir && answer && !question && !next && !unconfirmed && !outcomeUnknown &&
        !store.listArtifacts(taskId).some(a => a.attemptId === attemptId) &&
        !store.listWaitGroups({taskId, status:'collecting'}).length
        ? await observeDelivery(targetDir, activeExec) : null;
      // A turn that worked with its tools and said nothing may still have changed files. What changed is kept for review.
      if (targetDir && !answer && usedTools && finalEv.type === 'turn.completed' && !question && !next && unconfirmed && !outcomeUnknown &&
          !store.listArtifacts(taskId).some(a => a.attemptId === attemptId) && !store.listWaitGroups({taskId, status:'collecting'}).length) {
        const seen = await observeDelivery(targetDir, activeExec);
        if (seen?.details.length) observation = seen;
      }
      if (activeExec.sharedCheckout) observation=null;
      const reply = answer || (observation && !answer ? '本轮没有文字答复，只有工具操作。' : undefined);
      // Keep the write lease through observation. Recheck ownership before committing.

      store.transaction(() => {
        if (targetDir && finalEv.type==='turn.completed' && !outcomeUnknown) {
          const lock = store.getDirectoryLock(targetDir,lockWriteGen);
          if (lock?.attemptId !== attemptId || lock.writeGeneration !== lockWriteGen || lock.status !== 'held' ||
              store.getTask(taskId)?.revision !== attempt.taskRevision)
            conflict('STALE_DELIVERY', 'Task or directory lease changed during delivery');
        }
        // Out of quota or out of reach, the member moves to the fallback engine and the task goes on there.
        const moved = !!issue && this.host.models.block(principal.agentId, wave.waveId, issue, binding, taskId);
        const refusal = finalEv.type === 'turn.failed' && finalEv.code === 'CODEX_CYBER_POLICY' && !outcomeUnknown &&
          !cancelRequested() ? this.host.models.replaceRefused(principal.agentId, taskBefore, binding) : undefined;
        persist(refusal);
        if (outcomeUnknown) {
          executionIntent = this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
        } else {
          executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: finalEv.type === 'turn.completed' ? 'stopped_complete'
              : finalEv.type === 'turn.cancelled' && finalEv.executionOutcomeUnknown ? 'stopped_partial' : 'stopped_clean',
          });
          setExecutionIntentMetadata(store, executionIntent.intentId, undefined);
          const status = finalEv.type === 'turn.completed' ? 'succeeded' : finalEv.type === 'turn.cancelled' ? 'cancelled' : 'failed';
          store.updateAttemptStatus(attemptId, status);
          if (targetDir) this.host.lockManager.release(targetDir, lockWriteGen);

          if (cancelRequested()) {
            for (const ui of store.listUserInputs({ taskId, status: 'pending' })) {
              store.expireOrCancelUserInput(ui.inputId, 'cancelled');
            }
            const curTask = store.getTask(taskId);
            if (curTask && curTask.status !== 'succeeded' && curTask.status !== 'needs_reconciliation') {
              store.updateTask(taskId, { status: 'cancelled' });
            }
          } else {
            this.host.waitGroupEngine.markOriginTurnEnded(turnId, finalEv.type === 'turn.completed' ? taskId : undefined,
              confirmed && !question && !next ? activeExec?.readReports : undefined);
            // Commit a deliberate yield with the turn. No progress reply can also become a delivery.
            const stepKey = 'nextStep:' + taskId;
            if (next?.action === 'continue') {
              store.setSetting(stepKey, next.text);
              if (next.resource) store.setSetting('resource:'+taskId,next.resource);
            }
            if (refusal?.switched || moved) {
              const earlier = store.getSetting<string>(stepKey);
              const note = moved ? takeover(' ' + engineName(binding.engineKind) + (issue === 'quota' ? ' 配额耗尽' : ' 不可用')) : TAKEOVER;
              store.setSetting(stepKey, note + (earlier ? '原引擎的上轮记录 ' + earlier : ''));
              // The new engine has no work of its own to report on yet.
            }
            if (next?.action === 'blocked' && !store.listUserInputs({taskId,status:'pending'}).some(u=>u.isBlocking)) {
              const current = store.getTask(taskId)!;
              const helper = current.helper;
              const owner = helper && store.getTask(helper.parent);
              const requester=next.user && question && store.getTask(question.taskId);
              if (requester && requester.helper?.parent===taskId && requester.helper.question &&
                  requester.revision===question!.revision && requester.status==='waiting_dependency') {
                // User-only decision about a child belongs to that branch. The
                // owner can continue other work while the answer is outstanding.
                const last=store.listAttempts(requester.taskId).at(-1)!;
                const record=store.getTurnRecord(last.turnId)!;
                store.createUserInput({inputId:'ui-step-'+attemptId,taskId:requester.taskId,attemptId:last.attemptId,
                  hostSessionId:record.hostSessionId,isBlocking:true,questions:[{id:'answer',question:next.text}],expiresAt:null,
                  nativeRef:{...fields(record,'connectionGeneration','turnId'),connectionInstanceId:record.connectionInstanceId ?? bound.openResult.connectionInstanceId,nativeRequestId:'step-'+attemptId}});
                store.updateTask(requester.taskId,{status:'awaiting_human',helper:{...requester.helper,question:undefined}});
                if (current.status==='running') store.updateTask(taskId,park(current));
              } else if (!next.user && helper && owner && owner.waveId === wave.waveId && owner.revision === helper.parentRevision &&
                  ['running','waiting_dependency','ready','paused','awaiting_human'].includes(owner.status) &&
                  (current.required && helper.background || store.listDependencies({targetTaskId:taskId})
                    .some(d => d.requesterTaskId === owner.taskId && d.stage === 'requested'))) {
                store.updateTask(taskId,{helper:{...helper,question:next.text},...park(current)});
                if (owner.status==='running') store.onAfterCommit(()=>this.host.notifyOwner(current,owner,next.text));
              } else if (['running','ready','waiting_dependency','paused'].includes(current.status)) {
                store.createUserInput({inputId:'ui-step-' + attemptId, taskId, attemptId, hostSessionId, isBlocking:true,
                  questions:[resolutionQuestion(store,current,attemptId)??deferralQuestion(store,current,attemptId)??{id:'answer', question:next.text}], expiresAt:null,
                  nativeRef:{...fields(bound.openResult,'connectionInstanceId','connectionGeneration'), turnId, nativeRequestId:'step-' + attemptId}});
                store.updateTask(taskId,current.status === 'paused' ? {prePauseStatus:'awaiting_human'} : {status:'awaiting_human'});
              }
            }
            const uiOutcome = this.host.userInputs.onOriginTurnConfirmedEnded(taskId, attemptId);
            if (uiOutcome.action === 'consume_buffered_answer_and_resume') {
              this.host.waitGroupEngine.onHumanBlockResolved(taskId);
            }

            if (question && answer && !next && finalEv.type === 'turn.completed') {
              const owner = store.getTask(taskId)!;
              // A requested consultation must finish before forwarding an answer.
              // A required sibling rejoined after an any-wait may itself be
              // asking this question. Waiting on it for advice would deadlock.
              const consultation=store.listWaitGroups({originTurnId:turnId}).find(g=>
                !store.listDependencies({waitGroupId:g.waitGroupId}).some(d=>
                  d.targetTaskId && store.getTask(d.targetTaskId)?.helper?.question));
              const child=store.getTask(question.taskId);
              if (consultation && child?.helper?.question && child.helper.parent===owner.taskId)
                store.updateTask(child.taskId,{helper:{...child.helper,consulting:consultation.waitGroupId}});
              else if (!consultation && store.replyToHelper(owner,question,answer) && store.getSetting('workPlan:'+wave.waveId))
                store.appendEvent('task.decision',{taskId:question.taskId,waveId:wave.waveId,agentId:owner.assignee,text:answer.slice(0,400)});
              if (owner.status === 'running' || owner.status === 'paused' && owner.prePauseStatus === 'running')
                store.updateTask(taskId,park(owner));
            }
            if (input.partial && finalEv.type === 'turn.completed')
              store.setSetting('partial:' + taskId, input.partial);
            const hasRemainingQueuedResume =
              finalEv.type === 'turn.completed' &&
              store.listResumeIntents('queued').some(r => r.taskId === taskId && r.taskRevision === attempt.taskRevision);
            // A partial result or a question can run the owner before a join is
            // closed. Never turn its progress into a delivery.
            const joining = store.listWaitGroups({taskId,status:'collecting'}).some(g=>g.taskRevision===attempt.taskRevision);
            if (finalEv.type === 'turn.completed' && !hasRemainingQueuedResume && !next &&
                store.getTask(taskId)?.status === 'running' && joining)
              store.updateTask(taskId,{status:'waiting_dependency'});
            const task = store.getTask(taskId);
            // An adapter may report a transient failure indefinitely. Retry only once
            // per revision, and never replay a turn that could have acted on a tool.
            const transient = !issue && !refusal && finalEv.type === 'turn.failed' &&
              (finalEv.retriable || finalEv.code === 'CODEX_BUSY');
            const transport=finalEv.type==='turn.failed' && finalEv.code==='AGY_TRANSPORT';
            const retryTurn = transient && !usedTools && !submitted && store.getSetting('engineRetry:'+taskId) !== attempt.taskRevision;
            if (transport && task && task.revision===attempt.taskRevision && !joining) {
              const hint='先检查已有文件、作业日志和外部操作，沿用已完成结果，只补齐缺失的工作和报告。';
              const prior=store.getSetting<string>(stepKey)??'';
              if (!prior.startsWith(hint)) store.setSetting(stepKey,hint+prior);
            }
            if (retryTurn && !activeExec?.pauseInterrupted && !pauseRequested(store,taskId) && !store.goalControl(wave.waveId).paused) {
              store.setSetting('engineRetry:'+taskId, attempt.taskRevision);
              store.appendEvent('task.engine_retry', {taskId, attemptId, waveId:wave.waveId});
              if (transport) store.onAfterCommit(()=>this.startRetries.set(taskId,{
                failures:0,engine:'AGY',transport:true,until:clock.now()+1000,
              }));
            }
            const point=checkpoint(store,taskId);
            const saved=point?.attemptId===attemptId && point.revision===attempt.taskRevision;
            const pausing=task && (activeExec?.pauseInterrupted || pauseRequested(store,taskId) || store.goalControl(wave.waveId).paused);
            if(task && task.revision===attempt.taskRevision &&
                !['succeeded','cancelled','failed','needs_reconciliation','awaiting_human'].includes(task.status) &&
                !store.listUserInputs({taskId,status:'pending'}).some(u=>u.isBlocking) &&
                (saved || (pausing && !question && !next && (unconfirmed || finalEv.type==='turn.cancelled') &&
                  !store.listWaitGroups({taskId,status:'collecting'}).length))) {
              const pointToKeep=saved?point:saveCheckpoint(store,task,attemptId,
                (answer?.trim()||'本轮应暂停请求收尾。继续前请先核对已有操作。').slice(-8000));
              if (saved && (point.recipient || point.wakeBy || !pausing)) parkCheckpoint(store,task,pointToKeep);
              else {
                markSaved(store,task,pointToKeep);
                store.updateTask(taskId,task.status==='paused'?{prePauseStatus:'ready'}:{status:'ready'});
              }
              return;
            }
            const status = finalEv.type === 'turn.failed' ? (refusal?.switched || issue || retryTurn ? 'ready' : 'failed')
              : finalEv.type === 'turn.cancelled' ? 'cancelled'
              : hasRemainingQueuedResume || next?.action === 'continue' ? 'ready'
              : undefined;
            // A deliberate yield, join, or blocking question is not a missing report. A reply without one is still a
            // delivery, kept for review; only a turn that ends with nothing to say has delivered nothing.
            const live = task && task.revision === attempt.taskRevision && (task.status === 'running' ||
              (task.status === 'paused' && task.prePauseStatus === 'running'));
            const missing = live && unconfirmed && !reply?.trim() && !next && !status && !joining &&
              !store.listUserInputs({taskId,status:'pending'}).some(u=>u.isBlocking);
            if (!next && finalEv.type === 'turn.completed' && store.getSetting(stepKey)) {
              store.setSetting(stepKey,undefined);
            }
            if (live && !next && !question && finalEv.type==='turn.completed' &&
                store.pendingTaskInputs(taskId,task.revision,task.assignee).length>0) {
              store.setSetting('nextStep:'+taskId,'新指示尚未处理，先核实原结果。'+(answer??'').slice(-2000));
              store.updateTask(taskId,task.status==='paused'?{prePauseStatus:'ready'}:{status:'ready'});
              return;
            }
            const delivery = task && !question && !missing && !next && !status && finalEv.type === 'turn.completed'
              ? collectDelivery(store, task, activeExec!, reply, observation, submitted ?? finalEv.report, unconfirmed)
              : undefined;
            if (delivery==='delivered' && unconfirmed) {
              store.setSetting('implicit:'+attemptId,true);
              store.setSetting('assessment:'+attemptId,['unverified']);
            } else if (delivery && assessment && delivery!=='failed')
              store.setSetting('assessment:'+attemptId,assessment);
            // This transaction has already closed the execution intent, released
            // the lease and ruled out cancellation and unknown execution.
            if (live && status==='failed' && finalEv.type==='turn.failed') {
              if (transport) {
                // A failed response does not undo tool effects. Never replay
                // such a turn automatically or discard a completed verification.
                const reason=finalEv.message+(usedTools || submitted ? '本轮已有操作，已暂停。' : '自动重试仍未完成，已暂停。');
                store.setSetting('turnError:'+taskId,reason);
                if (task.status!=='paused') store.setSetting('pausedBy:'+taskId,'engine');
                store.updateTask(taskId,{status:'paused',prePauseStatus:'ready'});
                store.appendEvent('wave.control_report',{waveId:wave.waveId,agentId:'chief',taskId,
                  text:taskId+' · '+reason+'请核对已有成果后恢复。'});
                return;
              }
              if (transient) store.setSetting('turnError:'+taskId, (turnFailure(finalEv) ?? '引擎暂时不可用。') + (usedTools
                ? '本轮已涉及工具操作，为避免重复执行已停止。'
                : '自动重试一次后仍失败。'));
              // What the engine said, or the refusal, is already recorded. An earlier turn's words would mislead.
              else if (!refusal && !turnFailure(finalEv)) store.setSetting('turnError:'+taskId,'引擎中断，本轮未交付。');
              adoptStoppedDelegation(store,task);
            }
            if (missing) {
              store.setSetting('turnError:' + taskId, '本轮结束时既没有提交成果，也没有答复。');
              adoptStoppedDelegation(store,task);
              store.updateTask(taskId,task.status === 'paused' ? {prePauseStatus:'failed'} : {status:'failed'});
            }
            else if (delivery === 'delivered') {
              this.host.waitGroupEngine.onTargetTaskSucceeded(taskId);
            }
            else if (task?.status === 'running') store.updateTask(taskId, { status: status??'failed' });
            else if (task?.status === 'paused' && task.prePauseStatus === 'running') {
              store.updateTask(taskId, { prePauseStatus: status??'failed' });
            }
          }

        }
      });
      finalizationCommitted = true;

      if (!outcomeUnknown && finalEv.type==='turn.completed' && sending.parts.size) bound.promptReceipt=sending;
      // Release execution lease; if outcomeUnknown, transfer Worker capacity into reconciling reservation (Rev 2.3 §5.1)!
      // Post-commit cleanup is strictly isolated so a cleanup error can NEVER regress an already-committed turn!
      tidy('清理执行记录失败', () => clearExecution());
      if (outcomeUnknown && pool === 'execution' && !store.getSetting('jobWait:'+attemptId)) {
        tidy('占用核对名额失败', () => scheduler.acquireReconcilingSlot(executionIntent.intentId));
      }
      safeReleaseLease();
      await tidy('回收多余的空闲成员失败', () => scheduler.reclaimExcessIdleWorkers());

      if (input.crashPoint === 'after_commit_before_receipt') {
        throw new SimulatedCrashError(input.crashPoint);
      }

      return finish(finalEv);
    } catch (error) {
      releaseResidentReservation?.();
      if (!(error instanceof SimulatedCrashError)) {
        tidy('清理执行记录失败', () => clearExecution());

        if (finalizationCommitted) {
          // Finalization transaction already committed; NEVER regress task/intent to needs_reconciliation!
          safeReleaseLease();
          throw error;
        }

        if (externallyDispatched) {
          this.host.jobs.stop(attemptId);
          // Rule C2: exception AFTER external dispatch without confirmed clean stop -> NEVER release write lock & hold reconciling capacity!
          if (pool === 'execution' && !store.getSetting('jobWait:'+attemptId)) {
            scheduler.acquireReconcilingSlot(executionIntent.intentId);
          }
          store.transaction(() => {
            this.unwind(boundRecord,attempt.startedAt,attemptId,context,true,error);
            this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId,'unknown');
          });
        } else {
          // Failed BEFORE external dispatch (e.g. onWorkerBranchStarted, prompt builder, openSession, or IsolationRequirementError) ->
          // clean stop, release lock, unmark delivered answers, rollback leased inbox AND keep task & resumeIntent atomic/consistent!
          // A cancellation that arrived while the engine was starting settles here. No later turn will see it.
          const stoppedByUser = cancelRequested();
          const issue = stoppedByUser ? undefined : modelFailure(error);
          // An owner that fails with its required branch never starts this turn again.
          if (issue)
            this.host.models.block(principal.agentId, wave.waveId, issue, binding, taskId);
          // Core errors are scheduling conflicts and settle on their own. Anything else kept the engine from starting.
          const startFailed = !stoppedByUser && !issue && !(error instanceof AgoraCoreError) &&
            !activeExec?.abortController.signal.aborted;
          const failures = startFailed ? (this.startRetries.get(taskId)?.failures ?? 0) + 1 : 0;
          const exhausted = failures > START_RETRY_MS.length;
          const isPermanentPreDispatchFailure =
            !stoppedByUser && !issue &&
            (exhausted ||
              error instanceof IsolationRequirementError ||
              error instanceof PolicyForbiddenError ||
              error instanceof AdapterCapabilityError);
          const engine = engineName(binding.engineKind);
          if (isPermanentPreDispatchFailure || stoppedByUser) this.startRetries.delete(taskId);
          else if (failures) this.startRetries.set(taskId, { failures, engine, until: clock.now() + START_RETRY_MS[failures - 1]! });
          const revertStatus: StoredTask['status'] = stoppedByUser
            ? 'cancelled'
            : isPermanentPreDispatchFailure
              ? 'failed'
              : previousTaskStatus === 'running'
                ? 'ready'
                : previousTaskStatus;
          try {
            this.rollback(()=>{
              this.unwind(boundRecord,attempt.startedAt,attemptId,context,false);
              for (const riId of claimedResumeIntentIds) {
                if (revertStatus === 'failed' || revertStatus === 'cancelled') {
                  store.cancelResumeIntent(riId, leaseId);
                } else {
                  store.requeueResumeIntent(riId, leaseId);
                }
              }
              store.updateExecutionIntent(executionIntent.intentId, {
                status: 'completed',
                stopEvidence: 'stopped_clean',
              });
              setExecutionIntentMetadata(store, executionIntent.intentId, undefined);
              store.updateAttemptStatus(attemptId, stoppedByUser ? 'cancelled' : 'failed');
              const curTask = store.getTask(taskId);
              const failure = isPermanentPreDispatchFailure && (sessionStartFailure(error) ?? (exhausted
                ? `${NOT_SENT}${engine} 连续 ${failures} 次未能启动，任务已停止。请运行 agora doctor 核对后重新提交。` : undefined));
              if (failure && (curTask?.status === 'running' || curTask?.prePauseStatus === 'running')) {
                store.setSetting('startupError:' + taskId, failure);
                store.appendEvent('task.start_failed', { taskId, attemptId, waveId: wave.waveId,
                  agentId: principal.agentId, message: failure });
              }
              if (curTask?.status==='running' && revertStatus==='failed' && !curTask.helper && store.getSetting('delegatedBy:'+taskId)) {
                store.setSetting('turnError:'+taskId,failure||'成员引擎未启动。');
                adoptStoppedDelegation(store,curTask);
              }
              if (curTask?.status === 'running' || (stoppedByUser && curTask?.status === 'paused')) {
                store.updateTask(taskId, { status: revertStatus });
              } else if (curTask?.status === 'paused' && curTask.prePauseStatus === 'running') {
                store.updateTask(taskId, { prePauseStatus: revertStatus });
              }
              if (targetDir) {
                this.host.lockManager.release(targetDir, lockWriteGen);
              }
            });
          } catch(rollbackErr) {
            try {
              this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'stopped_clean');
            } catch (error) {
              // SQLite is still unavailable. The slot is released all the same (finally), and the start checks again.
              logFailure('dispatch', '没能把执行标为待核对', 'error')(error);
            }
            throw rollbackErr;
          }
        }

        safeReleaseLease();
      }
      throw error;
    } finally {
      tidy('释放常驻名额失败', () => releaseResidentReservation?.());
      tidy('清理执行记录失败', () => clearExecution());
      safeReleaseLease();
      activeExec?.detach();
      tidy('关闭过期的模型会话失败', () => this.host.closeStaleModelSession(principal.agentId));
      activeExec?.markSettled();
    }
  }

  /** Reserve coordinator capacity independently of worker slots, then settle human answers and wave usage. */
  async dispatchCoordinationTurn(
    agentId: string,
    input: {
      readonly waveId?: string;
      readonly prompt: string | ((freshSession: boolean) => string);
      readonly scope?: string;
      readonly scopes?: readonly string[];
      readonly crashPoint?: SimulatedCrashPoint;
      readonly signal?: AbortSignal;
      /** An idle member reads the messages that were left for it. */
      readonly contact?: boolean;
    },
  ): Promise<{ readonly turnId: string; readonly terminalEvent: AgoraEvent; readonly inbox?: readonly InboxDeliveryRecord[] }> {
    const { sessions, cancellingWaves } = this.hooks;
    const { store, scheduler, waveTracker, clock } = this.host;
    this.hooks.ensureReady();
    const principal = store.getPrincipal(agentId);
    if (!principal?.active) deny(`Agent "${agentId}" is not active`);
    if (principal.role === 'worker' && !this.host.chatOf(agentId)) deny('Worker collaboration belongs to an active task');
    this.host.models.requireReady(agentId, input.waveId);
    const { binding, provider } = this.binding(agentId);

    if (input.waveId) {
      const wave = store.getWave(input.waveId);
      if (store.goalControl(input.waveId).paused) conflict('WAVE_PAUSED','目标已暂停');
      if (wave?.cancelledByUser || cancellingWaves.has(input.waveId))
        conflict('WAVE_CANCELLED', `Wave "${input.waveId}" is cancelled or cancelling`);
    }

    const hostSessionId = `${this.host.workspaceId}:${principal.agentId}`;
    const { leaseId, ownerToken, abandon, unpin } = await this.reserve(hostSessionId);
    let releaseResidentReservation: (() => void) | null = unpin;
    const turnId = `turn-${randomUUID().slice(0, 8)}`;

    // Re-check Wave cancellation IMMEDIATELY after awaiting resident eviction (before consuming turn accounting or opening session!)
    if (
      input.signal?.aborted ||
      (input.waveId && (cancellingWaves.has(input.waveId) || store.getWave(input.waveId)?.cancelledByUser))
    ) {
      abandon();
      return { turnId, terminalEvent: cancelled(hostSessionId, turnId, clock) };
    }

    const coordAttemptId = `coord:${turnId}`;
    const allowedCoordScopes = coordTurnScopes(input.scope, input.scopes);
    let undeliveredCoordAnswers: UserInputRecord[] = [];
    let leasedCoordInbox: InboxDeliveryRecord[] = [];
    try {
      const committed = store.transaction(() => {
        const freshPrincipal=this.active(principal);
        if (input.waveId) {
          const freshWave = required(store.getWave(input.waveId), 'Wave', input.waveId);
          if (store.goalControl(input.waveId).paused) conflict('WAVE_PAUSED','目标已暂停');
          if (freshWave.cancelledByUser || cancellingWaves.has(input.waveId))
            conflict('WAVE_CANCELLED', `Wave "${input.waveId}" is cancelled or cancelling`);
          waveTracker.recordTurnStarted(input.waveId);
        }
        const answers = this.deliverAnswers(coordAttemptId, { hostSessionId, waveId: input.waveId });
        const inbox = this.hooks.leasePendingInstructions({
          principal: freshPrincipal,
          scopes: allowedCoordScopes,
          turnId,
          attemptId: coordAttemptId,
          waveId: input.waveId,
          standalone: input.contact,
        });
        return { answers, inbox };
      });
      undeliveredCoordAnswers = committed.answers;
      leasedCoordInbox = committed.inbox;
    } catch (error) {
      abandon();
      throw error;
    }

    let activeCoord: (ActiveCoordinationExecution & { readonly detach: () => void }) | null = null;
    let boundCoord: BoundSessionRecord | null = null;
    const startedAt = clock.now();
    let externallyDispatched = false;
    let coordExecutionCleared = false;
    const clearCoordExecution = () => {
      if (coordExecutionCleared) return;
      coordExecutionCleared = true;
      sessions.activeCoordinationExecutions.delete(turnId);
      if (sessions.releaseHostSessionBusy(hostSessionId, ownerToken)) {
        tidy('更新常驻会话状态失败', () => scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false }));
      }
    };
    let coordSlotReleased = false;
    const releaseCoordSlot = () => {
      if (coordSlotReleased) return;
      coordSlotReleased = true;
      tidy('释放交互名额失败', () => scheduler.releaseSlot('interaction', leaseId));
    };

    try {
      activeCoord = {
        ...startExecution(agentId, hostSessionId, turnId, ownerToken, provider, input.signal),
        waveId: input.waveId,
        principalGeneration: principal.generation,
        scopes: allowedCoordScopes,
      };
      sessions.activeCoordinationExecutions.set(turnId, activeCoord);
      const prior = sessions.boundSessions.get(hostSessionId);
      const isolation = (input.waveId ? 'wave:' + input.waveId : 'direct') + '|scopes:' + [...allowedCoordScopes].sort().join(',');
      const bound = await sessions.ensureSessionOpenWithReservedSlot(principal, binding, provider,
        hostSessionId, releaseResidentReservation, activeCoord.abortController.signal, undefined, isolation);
      boundCoord = bound;
      releaseResidentReservation = null;
      this.hooks.ensureReady();

      if (
        activeCoord.abortController.signal.aborted ||
        (input.waveId && (cancellingWaves.has(input.waveId) || store.getWave(input.waveId)?.cancelledByUser))
      ) {
        store.transaction(() => {
          store.clearUserInputsDeliveredForAttempt(coordAttemptId);
          store.releaseInboxLeasesForTurn(turnId);
        });
        return { turnId, terminalEvent: cancelled(hostSessionId, turnId, clock) };
      }

      const extraCoordInbox = store.transaction(() => {
        if (input.waveId && store.goalControl(input.waveId).paused) conflict('WAVE_PAUSED','目标已暂停');
        const latestPrincipal=this.active(principal);
        store.upsertTurnRecord({
          ...turnRecord(bound, turnId, this.host.workspaceId, startedAt),
          nativeTurnOrRpcId: null,
          terminalStatus: 'running',
          endedAt: null,
        });
        return this.hooks.leasePendingInstructions({
          principal: latestPrincipal,
          scopes: allowedCoordScopes,
          turnId,
          attemptId: coordAttemptId,
          waveId: input.waveId,
          standalone: input.contact,
        });
      });
      if (extraCoordInbox.length) leasedCoordInbox = [...leasedCoordInbox, ...extraCoordInbox];

      const body = typeof input.prompt === 'string' ? input.prompt : input.prompt(prior !== bound && !bound.openResult.resumed);
      const prompt = appendInboxBodies(body + formatHumanAnswersSuffix(undeliveredCoordAnswers), leasedCoordInbox);
      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
      activeCoord.turnDispatched = true;
      externallyDispatched = true;

      const stream = provider.startTurn(hostSessionId, { turnId, prompt }, activeCoord.abortController.signal);

      if (input.crashPoint === 'after_dispatch_before_result') {
        throw new SimulatedCrashError(input.crashPoint);
      }

      const { finalEv, issue, persist } = await consumeTurn(this.host, stream, {
        principal, bound, turnId, attemptId: coordAttemptId, waveId: input.waveId, startedAt,
        cancelRequested: () => !!input.waveId &&
          (cancellingWaves.has(input.waveId) || !!store.getWave(input.waveId)?.cancelledByUser),
      }, this.hooks.subscribers, (ev, files, execution) => this.hooks.handleToolApproval(hostSessionId, execution, ev, files));

      store.transaction(() => {
        persist();
        if (input.waveId) {
          const latestWave = store.getWave(input.waveId);
          if (latestWave?.cancelledByUser || cancellingWaves.has(input.waveId)) {
            for (const ui of store.listUserInputs({ taskId: coordAttemptId, status: 'pending' })) {
              store.expireOrCancelUserInput(ui.inputId, 'cancelled');
            }
          }
        }
      });

      if (issue) this.host.models.block(agentId, input.waveId, issue, binding);
      return { turnId, terminalEvent: finalEv, inbox: leasedCoordInbox };
    } catch (error) {
      if (!(error instanceof SimulatedCrashError)) {
        if (!externallyDispatched) {
          const issue = modelFailure(error);
          if (issue) this.host.models.block(agentId, input.waveId, issue, binding);
          this.rollback(()=>this.unwind(boundCoord,startedAt,coordAttemptId,{turnId,agentId},false));
        } else {
          store.transaction(()=>this.unwind(boundCoord,startedAt,coordAttemptId,{turnId,agentId},true,error));
        }
      }
      throw error;
    } finally {
      tidy('释放常驻名额失败', () => releaseResidentReservation?.());
      clearCoordExecution();
      activeCoord?.detach();
      releaseCoordSlot();
      await tidy('回收多余的空闲成员失败', () => scheduler.reclaimExcessIdleWorkers());
      tidy('关闭过期的模型会话失败', () => this.host.closeStaleModelSession(agentId));
      activeCoord?.markSettled();
    }
  }

}
