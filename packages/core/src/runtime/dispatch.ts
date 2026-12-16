import { required, conflict, deny, fail, fields } from '../support.js';
import { randomUUID } from 'node:crypto';
import { AdapterCapabilityError, IsolationRequirementError, type AgentSessionProvider } from '@agora/adapters';
import type {
  AgentPrincipal, AgoraEvent, Attempt, EngineKind, ExecutionIntent, UserInputRecord,
} from '@agora/protocol';
import { ApprovalHub, type UserInputPolicy } from '../approvals/approval-hub.js';
import type { Clock } from '../clock.js';
import { AgoraCoreError, DirectoryLockError, PolicyForbiddenError, StaleGenerationError } from '../errors.js';
import { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import { MemberModels, modelFailure } from '../org/models.js';
import { PolicyGate } from '../policy/policy-gate.js';
import { ReconciliationManager, setExecutionIntentMetadata } from '../reconcile/reconciliation-manager.js';
import { ThreePoolScheduler } from '../scheduler/three-pool-scheduler.js';
import { WaveBudgetTracker } from '../scheduler/wave-budget.js';
import { type InboxDeliveryRecord, type StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import {
  WaitGroupEngine,
  assertResumeTargetsValid,
  captureAdoptedTargetsSnapshot,
  haveAdoptedTargetsChanged,
  type AdoptedTargetSnapshot,
} from '../waitgroup/waitgroup-engine.js';
import { ParallelWorktrees } from '../worktree/parallel-worktrees.js';
import { collectDelivery, observeDelivery, deliveryMode } from './delivery.js';
import { observeCheckout } from '../worktree/git.js';
import { canWriteTask } from './trust.js';
import { prepareRejectedMergeRework } from '../worktree/reacceptance.js';
import { assertArtifactReviewerIndependent, checkArtifactReviewEligibility } from './waves.js';
import { WorktreeManager } from '../worktree/worktree-manager.js';
import type { AgentRuntimeBinding } from '../org/runtime.js';
import { SessionRegistry, startExecution, type ActiveCoordinationExecution, type ActiveTaskExecution, type BoundSessionRecord, type SessionIsolationContext } from './sessions.js';
import {
  consumeTurn, turnRecord, cancelled, formatHumanAnswersSuffix, type OrchestratorSubscriber,
} from './turn-stream.js';
import { taskPool, SimulatedCrashError, type SimulatedCrashPoint, type DispatchPromptContext } from './contracts.js';
import type { ProjectRecord } from '@agora/protocol';

interface DispatchHost {
  readonly workspaceId: string;
  readonly store: WorkspaceStateStore;
  readonly clock: Clock;
  readonly scheduler: ThreePoolScheduler;
  readonly approvalHub: ApprovalHub;
  readonly policyGate: Pick<PolicyGate, 'validatePmTask'>;
  readonly models: Pick<MemberModels, 'requireReady' | 'block'>;
  readonly parallel: Pick<ParallelWorktrees, 'assertBound'>;
  readonly worktreeManager: Pick<WorktreeManager, 'findUnsettledOperation'>;
  readonly reconciliationManager: Pick<ReconciliationManager, 'markNeedsReconciliation'>;
  readonly waitGroupEngine: Pick<WaitGroupEngine, 'markOriginTurnEnded' | 'onHumanBlockResolved' | 'onTargetTaskSucceeded'>;
  readonly lockManager: Pick<DirectoryWriteLockManager, 'inspect' | 'acquire' | 'release'>;
  readonly budgetTracker: WaveBudgetTracker;
  getProvider(kind: EngineKind): AgentSessionProvider;
  closeStaleModelSession(agentId: string): void;
}

interface Hooks {
  sessions: SessionRegistry;
  cancellingTasks: ReadonlySet<string>;
  cancellingWaves: ReadonlySet<string>;
  agentBindings: ReadonlyMap<string, AgentRuntimeBinding>;
  subscribers: Set<OrchestratorSubscriber>;
  userInputPolicy: UserInputPolicy;
  ensureReady(): void;
  isProjectPausedOrArchived(id: string): ProjectRecord | null;
  resolveEffectiveTargetDir(task: StoredTask, member: AgentPrincipal): string | null;
  leasePendingInstructions(params: {
    readonly principal: AgentPrincipal;
    readonly scopes: readonly string[];
    readonly turnId: string;
    readonly attemptId: string;
    readonly waveId?: string;
  }): InboxDeliveryRecord[];
  handleToolApproval(host: string, attempt: string, binding: AgentRuntimeBinding,
    event: Extract<AgoraEvent, { type: 'approval.requested' }>): Promise<void>;
}

function taskTurnScopes(principal: AgentPrincipal, task: StoredTask): string[] {
  if (principal.role === 'chief') return ['root', 'council'];
  return task.projectId ? ['project:' + task.projectId] : ['root'];
}

function coordTurnScopes(
  principal: AgentPrincipal,
  explicitScope?: string,
  explicitScopes?: readonly string[],
): string[] {
  if (explicitScopes && explicitScopes.length > 0) return [...new Set(explicitScopes.filter(Boolean))];
  if (explicitScope) return [explicitScope];
  if (principal.role === 'chief') return ['root', 'council'];
  return principal.projectId ? ['project:' + principal.projectId] : ['root'];
}

function appendInboxBodies(prompt: string, deliveries: readonly InboxDeliveryRecord[]): string {
  if (!deliveries.length) return prompt;
  return [prompt, ...deliveries.map((d) => d.body)].join('\n');
}

// Never copy raw engine output, shell arguments or local paths into a shared receipt.
export function sessionStartFailure(error: unknown): string | undefined {
  if (!(error instanceof IsolationRequirementError || error instanceof AdapterCapabilityError)) return;
  const engine = error.engineKind === 'agy-acp' ? 'AGY' : error.engineKind === 'codex-app-server' ? 'Codex' : '引擎';
  const start = '本机已收到请求，本轮未发送给模型。';
  if (error instanceof IsolationRequirementError) {
    return start + engine + ' 未满足工作区文件隔离要求，会话未启动。请运行 agora doctor 核对。';
  }
  return start + engine + ' 未能确认所需的协议或权限模式，会话未启动。请检查引擎配置。';
}

function isTransientSqliteBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /SQLITE_BUSY|SQLITE_LOCKED/i.test(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

export class TurnDispatcher {
  constructor(private readonly host: DispatchHost, private readonly hooks: Hooks) {}

  private blocked(task: StoredTask) {
    return this.hooks.cancellingTasks.has(task.taskId) ||
      ['paused', 'cancelled', 'succeeded', 'needs_reconciliation'].includes(task.status);
  }

  private assertNoUnsettledWorktreeOperation(task: StoredTask, targetDir: string | null): void {
    const { store, worktreeManager } = this.host;
    let unsettled =
      worktreeManager.findUnsettledOperation({ taskId: task.taskId }) ??
      (targetDir ? worktreeManager.findUnsettledOperation({ targetDir }) : null);
    if (!unsettled) {
      for (const wt of store.listWorktreeRecords({ taskId: task.taskId })) {
        if (wt.status === 'removed') continue;
        unsettled = worktreeManager.findUnsettledOperation({ worktreeId: wt.worktreeId });
        if (unsettled) break;
      }
    }
    if (unsettled) {
      conflict(
        'WORKTREE_OPERATION_UNKNOWN',
        `Worktree operation "${unsettled.intentId}" (${unsettled.operationType}) is in phase "${unsettled.phase}"; reconcile before dispatching task "${task.taskId}"`,
      );
    }
  }

  private deliverAnswers(attemptId: string, filter: { taskId?: string; hostSessionId?: string; waveId?: string }) {
    const answers = this.host.store.listUndeliveredAnsweredUserInputs(filter);
    if (answers.length) this.host.store.markUserInputsDelivered(answers.map(u => u.inputId), attemptId);
    return answers;
  }

  private binding(agentId: string) {
    const binding = required(this.hooks.agentBindings.get(agentId), 'AgentRuntimeBinding', agentId);
    return { binding, provider: this.host.getProvider(binding.engineKind) };
  }

  // Claim the session and pool before waiting for resident capacity. No attempt
  // or turn budget is consumed while a previous resident is still shutting down.
  private async reserve(hostSessionId: string, role: AgentPrincipal['role'], task?: {
    targetDir: string | null; waveId: string; maxParallelBranches: number;
  }) {
    const { sessions } = this.hooks;
    const { scheduler, lockManager } = this.host;
    if (sessions.isHostSessionTaintedByReconciliation(hostSessionId))
      conflict('HOST_SESSION_RECONCILING', `Host session "${hostSessionId}" is quarantined pending reconciliation stop confirmation`);
    const lock = task?.targetDir && lockManager.inspect(task.targetDir);
    if (lock) {
      const code = lock.status === 'reconciliation_protected' ? 'RECONCILIATION_PROTECTED' : 'LOCK_HELD';
      throw new DirectoryLockError(code, lock.targetDir,
        `Directory "${lock.targetDir}" is currently ${lock.status} by intent "${lock.intentId}"`);
    }
    if (sessions.isHostSessionBusy(hostSessionId))
      fail('SESSION_BUSY', 429, `Host session "${hostSessionId}" already has an active turn${task ? ' in progress' : ''}`);
    const pool = task ? taskPool(role) : role;
    const leaseId = (task ? 'lease-' : 'coord-') + randomUUID().slice(0, 8);
    const ownerToken = (task ? 'task-owner-' : 'coord-owner-') + randomUUID();
    const limits = task && { waveId: task.waveId, maxParallelBranches: task.maxParallelBranches };
    if (!scheduler.tryAcquireSlot({ role: pool, leaseId, ...limits })) {
      fail('POOL_CAPACITY_EXHAUSTED', 429, task
        ? `No concurrency capacity available in pool="${pool}" in wave="${task.waveId}"` : `Coordinator pool "${role}" is full`);
    }
    if (!sessions.tryAcquireHostSessionBusy(hostSessionId, ownerToken)) {
      scheduler.releaseSlot(pool, leaseId, task?.waveId);
      fail('SESSION_BUSY', 429, `Host session "${hostSessionId}" already has an active turn${task ? ' in progress' : ''}`);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      sessions.releaseHostSessionBusy(hostSessionId, ownerToken);
      scheduler.releaseSlot(pool, leaseId, task?.waveId);
    };
    try {
      const unpin = await scheduler.reserveResidentSlot(hostSessionId, role);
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

  async dispatchTaskAttempt(
    taskId: string,
    input: {
      readonly prompt: string | ((ctx: DispatchPromptContext) => string);
      readonly resumeIntentId?: string;
      readonly forbidPendingResume?: boolean;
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
    const { store, scheduler, budgetTracker, clock } = this.host;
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
      assertResumeTargetsValid(store, {
        waitGroupId: ri.waitGroupId,
        requesterTaskId: taskBefore.taskId,
        requireCompletedArtifact: true,
      });
      preReserveWaitGroupId = ri.waitGroupId;
    } else {
      assertResumeTargetsValid(store, {
        requesterTaskId: taskBefore.taskId,
        requireCompletedArtifact: true,
      });
    }

    const wave = required(store.getWave(taskBefore.waveId), 'Wave', taskBefore.waveId);
    if (wave.cancelledByUser || cancellingWaves.has(wave.waveId))
      conflict('WAVE_CANCELLED', `Wave "${wave.waveId}" is cancelled or cancelling`);
    budgetTracker.assertCanSpawnNewWork(wave.waveId);

    const blockedProject = this.hooks.isProjectPausedOrArchived(taskBefore.projectId);
    if (blockedProject) conflict('PROJECT_PAUSED',
      `Project "${blockedProject.projectId}" is "${blockedProject.status}" and cannot dispatch task "${taskId}"`);

    const principal = store.getPrincipal(taskBefore.assignee);
    if (!principal || !principal.active) deny(`Assignee "${taskBefore.assignee}" is not an active principal`);
    this.host.models.requireReady(principal.agentId, wave.waveId);
    if (principal.role === 'pm') {
      this.host.policyGate.validatePmTask(principal, taskBefore);
    }
    const { binding, provider } = this.binding(principal.agentId);

    const hostSessionId = `${this.host.workspaceId}:${principal.agentId}`;
    const targetDir = this.hooks.resolveEffectiveTargetDir(taskBefore, principal);
    this.assertNoUnsettledWorktreeOperation(taskBefore, targetDir);
    if (targetDir && store.getSetting('root')) {
      if (!canWriteTask(store, taskBefore, principal, targetDir)) deny('Task target is not an authorized write root');
      this.host.parallel.assertBound(taskBefore, targetDir);
    }

    // Capture pre-reserve dependency target snapshot (including empty `[]`) and same-revision queued ResumeIntents
    // BEFORE waiting on `reserve(...)` so 0->1 dependency adoption or queued resume arrival during reserve yields cleanly!
    const preReserveTargetParams = preReserveWaitGroupId
      ? { waitGroupId: preReserveWaitGroupId, requesterTaskId: taskBefore.taskId }
      : { requesterTaskId: taskBefore.taskId };
    const preReserveTargetSnapshot: AdoptedTargetSnapshot[] = captureAdoptedTargetsSnapshot(store, preReserveTargetParams);
    const preReserveQueuedResumeIds = new Set(
      store
        .listResumeIntents('queued')
        .filter((r) => r.taskId === taskBefore.taskId && r.taskRevision === taskBefore.revision)
        .map((r) => r.intentId),
    );
    if (!input.resumeIntentId && input.forbidPendingResume && preReserveQueuedResumeIds.size > 0) {
      conflict(
        'RESUME_TARGET_CHANGED',
        `Pending queued ResumeIntent exists for task "${taskBefore.taskId}" (rev=${taskBefore.revision}); yielding initial dispatch to resume`,
      );
    }

    const { leaseId, ownerToken, pool, abandon, unpin } = await this.reserve(hostSessionId, principal.role, {
      targetDir, waveId: wave.waveId, maxParallelBranches: wave.budget.maxParallelBranches,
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
      // Atomic pre-dispatch transaction: claim resume_intent + recheck worktree safety + create Attempt + acquire DirectoryWriteLock
      // + persist ExecutionIntent + bind undelivered human answers + lease matching inbox deliveries + record turn budget!
      const committed = store.transaction(() => {
        const freshTask = store.getTask(taskId)!;
        const freshWave = store.getWave(freshTask.waveId)!;
        const freshPrincipal = store.getPrincipal(freshTask.assignee);
        if (!freshPrincipal || !freshPrincipal.active) {
          deny(`Assignee "${freshTask.assignee}" is no longer active`);
        }
        if (freshPrincipal.generation !== principal.generation) {
          throw new StaleGenerationError(principal.agentId, principal.generation, freshPrincipal.generation);
        }
        const blockedAfterWait = this.hooks.isProjectPausedOrArchived(freshTask.projectId);
        if (blockedAfterWait) conflict('PROJECT_PAUSED',
          `Project "${blockedAfterWait.projectId}" became "${blockedAfterWait.status}" before claim for task "${taskId}"`);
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
        this.assertNoUnsettledWorktreeOperation(freshTask, freshTargetDir);
        if (freshTargetDir && store.getSetting('root')) {
          if (!canWriteTask(store, freshTask, freshPrincipal, freshTargetDir)) {
            deny('Task target is not an authorized write root');
          }
          this.host.parallel.assertBound(freshTask, freshTargetDir);
        }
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
            requireCompletedArtifact: true,
          });
          const claimed = store.claimResumeIntent(input.resumeIntentId, leaseId, {
            taskId: freshTask.taskId,
            taskRevision: freshTask.revision,
          });
          if (!claimed)
            conflict('RESUME_INTENT_ALREADY_CLAIMED', `ResumeIntent "${input.resumeIntentId}" already claimed or cancelled`);
          claimedWaitGroupId = ri.waitGroupId;
          claimedResumeIds.push(ri.intentId);

          // Atomically co-claim all sibling same-revision queued ResumeIntents whose WaitGroup is satisfied & originTurnEnded,
          // because `buildTaskPrompt('resume')` injects all accepted results for this task in a single turn.
          for (const sibling of store.listResumeIntents('queued')) {
            if (
              sibling.intentId === ri.intentId ||
              sibling.taskId !== freshTask.taskId ||
              sibling.taskRevision !== freshTask.revision
            ) {
              continue;
            }
            const siblingWg = store.getWaitGroup(sibling.waitGroupId);
            if (
              !siblingWg ||
              siblingWg.taskId !== freshTask.taskId ||
              siblingWg.taskRevision !== freshTask.revision ||
              siblingWg.status !== 'satisfied' ||
              !siblingWg.originTurnEnded
            ) {
              continue;
            }
            const siblingClaimed = store.claimResumeIntent(sibling.intentId, leaseId, {
              taskId: freshTask.taskId,
              taskRevision: freshTask.revision,
            });
            if (!siblingClaimed) {
              conflict(
                'RESUME_INTENT_ALREADY_CLAIMED',
                `Sibling ResumeIntent "${sibling.intentId}" already claimed or cancelled`,
              );
            }
            claimedResumeIds.push(sibling.intentId);
          }
        } else {
          assertResumeTargetsValid(store, {
            requesterTaskId: freshTask.taskId,
            requireCompletedArtifact: true,
          });
          const currentQueuedResumeIds = store
            .listResumeIntents('queued')
            .filter((r) => r.taskId === freshTask.taskId && r.taskRevision === freshTask.revision)
            .map((r) => r.intentId);
          const hasNewQueuedResume = currentQueuedResumeIds.some((id) => !preReserveQueuedResumeIds.has(id));
          if ((input.forbidPendingResume && currentQueuedResumeIds.length > 0) || hasNewQueuedResume) {
            conflict(
              'RESUME_TARGET_CHANGED',
              `Pending queued ResumeIntent arrived for task "${freshTask.taskId}" (rev=${freshTask.revision}) before claim; yielding initial dispatch to resume`,
            );
          }
          const claimTargetSnapshot = captureAdoptedTargetsSnapshot(store, { requesterTaskId: freshTask.taskId });
          if (haveAdoptedTargetsChanged(preReserveTargetSnapshot, claimTargetSnapshot)) {
            conflict(
              'RESUME_TARGET_CHANGED',
              `Adopted dependency target state changed while awaiting capacity for task "${freshTask.taskId}"; yielding stale initial dispatch`,
            );
          }
        }

        // Atomically check AND consume 1 Wave turn budget BEFORE creating Attempt/Intent/Lock!
        budgetTracker.consumeTurnOrThrow(wave.waveId);

        const att = store.createAttempt({
          taskId, turnId, taskRevision: freshTask.revision, executorAgentId: principal.agentId,
        });
        const ids = { intentId: `ei-${randomUUID().slice(0, 8)}`, taskId, attemptId: att.attemptId };
        const writeGen = targetDir ? this.host.lockManager.acquire({
          ...ids, targetDir, holderAgentId: principal.agentId,
        }).writeGeneration : 0;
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
    let executionCleared = false;
    const clearExecution = () => {
      if (executionCleared) return;
      executionCleared = true;
      sessions.runningAttempts.delete(attemptId);
      sessions.activeTaskExecutions.delete(attemptId);
      if (sessions.releaseHostSessionBusy(hostSessionId, ownerToken)) {
        scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
      }
    };
    let workerBranchStarted = false;
    let leaseReleased = false;
    const releaseLease = () => {
      if (leaseReleased) return;
      leaseReleased = true;
      try {
        if (workerBranchStarted) {
          workerBranchStarted = false;
          budgetTracker.onWorkerBranchEnded(wave.waveId);
        }
      } finally {
        scheduler.releaseSlot(pool, leaseId, wave.waveId);
      }
    };
    const safeReleaseLease = () => {
      try {
        releaseLease();
      } catch {
        // Concurrency slot is guaranteed released in releaseLease's finally; never mask errors or regress committed turns.
      }
    };

    let activeExec: (ActiveTaskExecution & { readonly detach: () => void }) | null = null;
    let boundRecord: BoundSessionRecord | null = null;
    let externallyDispatched = false;
    let finalizationCommitted = false;

    try {
      if (pool === 'worker') {
        budgetTracker.onWorkerBranchStarted(wave.waveId);
        workerBranchStarted = true;
      }

      if (input.crashPoint === 'after_execution_intent_before_dispatch') {
        releaseResidentReservation?.();
        releaseResidentReservation = null;
        clearExecution();
        safeReleaseLease();
        throw new SimulatedCrashError(input.crashPoint);
      }

      if (targetDir) prepareRejectedMergeRework(store, taskId, targetDir);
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
      sessions.activeTaskExecutions.set(attemptId, activeExec);
      if (targetDir && store.getSetting('root')) {
        const initial = await observeCheckout(targetDir, activeExec.abortController.signal);
        activeExec.baseCommit = initial?.head;
        activeExec.initialChanges = initial?.paths ?? null;
      }

      const adoptedTargetParams = resumeWaitGroupId
        ? { waitGroupId: resumeWaitGroupId, requesterTaskId: taskId }
        : { requesterTaskId: taskId };
      assertResumeTargetsValid(store, { ...adoptedTargetParams, requireCompletedArtifact: true });
      const resumeTargetSnapshot: AdoptedTargetSnapshot[] = captureAdoptedTargetsSnapshot(store, adoptedTargetParams);
      if (!input.resumeIntentId && haveAdoptedTargetsChanged(preReserveTargetSnapshot, resumeTargetSnapshot)) {
        conflict(
          'RESUME_TARGET_CHANGED',
          `Adopted dependency target state changed before prompt build for task "${taskId}"; rolling back stale initial dispatch`,
        );
      }
      const resolvedPrompt = typeof input.prompt === 'function'
        ? input.prompt({
            taskId, taskRevision: attempt.taskRevision, attemptId, turnId, answeredUserInputs: deliveredUserInputs,
            resumedGroups: new Set(claimedResumeIntentIds.map(id => store.getResumeIntent(id)!.waitGroupId)),
          })
        : input.prompt + formatHumanAnswersSuffix(deliveredUserInputs);

      const bound = await sessions.ensureSessionOpenWithReservedSlot(principal, binding, provider,
        hostSessionId, releaseResidentReservation, activeExec.abortController.signal, activeExec);
      boundRecord = bound;
      releaseResidentReservation = null;

      // Guard: if Wave or Task was cancelled while session was still opening, stop cleanly BEFORE startTurn!
      const waveNow = store.getWave(wave.waveId);
      if (
        activeExec.abortController.signal.aborted ||
        cancellingWaves.has(wave.waveId) ||
        this.hooks.cancellingTasks.has(taskId) ||
        waveNow?.cancelledByUser
      ) {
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
        try { clearExecution(); } catch { /* best-effort post-commit cleanup */ }
        safeReleaseLease();
        try { await scheduler.reclaimExcessIdleWorkers(); } catch { /* best-effort post-commit cleanup */ }
        return finish(cancelledEv);
      }

      // Guard principal generation & resume target freshness, then atomically mark dispatched + lease newly arrived inbox messages!
      const extraInbox = store.transaction(() => {
        const latestPrincipal = store.getPrincipal(principal.agentId);
        if (!latestPrincipal?.active) {
          deny(`Assignee "${principal.agentId}" became inactive before dispatch`);
        }
        if (latestPrincipal.generation !== principal.generation) {
          throw new StaleGenerationError(principal.agentId, principal.generation, latestPrincipal.generation);
        }
        if (!input.resumeIntentId) {
          const currentQueuedResumeIds = store
            .listResumeIntents('queued')
            .filter((r) => r.taskId === taskId && r.taskRevision === attempt.taskRevision)
            .map((r) => r.intentId);
          const hasNewQueuedResume = currentQueuedResumeIds.some((id) => !preReserveQueuedResumeIds.has(id));
          if ((input.forbidPendingResume && currentQueuedResumeIds.length > 0) || hasNewQueuedResume) {
            conflict(
              'RESUME_TARGET_CHANGED',
              `Pending queued ResumeIntent arrived while opening session for task "${taskId}"; rolling back stale initial prompt`,
            );
          }
        }
        assertResumeTargetsValid(store, { ...adoptedTargetParams, requireCompletedArtifact: true });
        const currentSnapshot = captureAdoptedTargetsSnapshot(store, adoptedTargetParams);
        if (haveAdoptedTargetsChanged(resumeTargetSnapshot, currentSnapshot)) {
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
      sessions.runningAttempts.set(attemptId, { hostSessionId, turnId, provider });
      activeExec.turnDispatched = true;
      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });

      const prompt = appendInboxBodies(resolvedPrompt, leasedInbox);
      const stream = provider.startTurn(hostSessionId, { turnId, prompt }, activeExec.abortController.signal);

      if (input.crashPoint === 'after_dispatch_before_result') {
        clearExecution();
        safeReleaseLease();
        throw new SimulatedCrashError(input.crashPoint);
      }

      const { finalEv, outcomeUnknown, persist, lastMessage } = await consumeTurn(this.host, stream, {
        principal, bound, turnId, attemptId, waveId: wave.waveId,
        startedAt: attempt.startedAt, task: { taskId, pool },
      }, this.hooks.subscribers, this.hooks.userInputPolicy, ev => this.hooks.handleToolApproval(hostSessionId, attemptId, binding, ev));

      activeExec.settling = true;
      if (activeExec.check) await activeExec.check.catch(() => {});
      const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
      const answer = finalEv.type === 'turn.completed' ? finalEv.finalText?.trim() || lastMessage : undefined;
      const observation = targetDir && answer && !outcomeUnknown && deliveryMode(store, taskBefore) !== 'fixed' &&
        !store.listArtifacts(taskId).some(a => a.attemptId === attemptId) &&
        !store.listWaitGroups({taskId, status:'collecting'}).length
        ? await observeDelivery(targetDir, activeExec) : null;
      // Keep the write lease through observation. Recheck ownership before committing.

      store.transaction(() => {
        if (observation && targetDir) {
          const lock = this.host.lockManager.inspect(targetDir);
          if (lock?.attemptId !== attemptId || lock.writeGeneration !== lockWriteGen || lock.status !== 'held' ||
              store.getTask(taskId)?.revision !== attempt.taskRevision)
            conflict('STALE_DELIVERY', 'Task or directory lease changed during delivery');
        }
        if (issue) this.host.models.block(principal.agentId, wave.waveId, issue, binding);
        persist();
        if (outcomeUnknown) {
          executionIntent = this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
          store.markInboxLeasesUnknown(turnId, 'Turn finished with executionOutcomeUnknown');
        } else {
          if (finalEv.type === 'turn.completed') {
            store.confirmInboxLeases(turnId);
          } else if (issue) {
            store.releaseInboxLeasesForTurn(turnId);
          } else {
            store.markInboxLeasesUnknown(turnId, `Turn terminated without confirmed completion (${finalEv.type})`);
          }
          executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: finalEv.type === 'turn.completed' ? 'stopped_complete' : 'stopped_clean',
          });
          setExecutionIntentMetadata(store, executionIntent.intentId, undefined);
          const status = finalEv.type === 'turn.completed' ? 'succeeded' : finalEv.type === 'turn.cancelled' ? 'cancelled' : 'failed';
          store.updateAttemptStatus(attemptId, status);
          if (targetDir) this.host.lockManager.release(targetDir, lockWriteGen);

          const latestWave = store.getWave(wave.waveId);
          const cancelledByUser = Boolean(
            latestWave?.cancelledByUser || cancellingWaves.has(wave.waveId) || this.hooks.cancellingTasks.has(taskId),
          );

          if (cancelledByUser) {
            for (const ui of store.listUserInputs({ taskId, status: 'pending' })) {
              store.expireOrCancelUserInput(ui.inputId, 'cancelled');
            }
            const curTask = store.getTask(taskId);
            if (curTask && curTask.status !== 'succeeded' && curTask.status !== 'needs_reconciliation') {
              store.updateTask(taskId, { status: 'cancelled' });
            }
          } else {
            this.host.waitGroupEngine.markOriginTurnEnded(turnId);
            const uiOutcome = this.host.approvalHub.onOriginTurnConfirmedEnded(taskId, attemptId);
            if (uiOutcome.action === 'consume_buffered_answer_and_resume') {
              this.host.waitGroupEngine.onHumanBlockResolved(taskId);
            }

            const task = store.getTask(taskId);
            const hasRemainingQueuedResume =
              finalEv.type === 'turn.completed' &&
              task !== null &&
              store
                .listResumeIntents('queued')
                .some((r) => r.taskId === task.taskId && r.taskRevision === task.revision);
            const status = finalEv.type === 'turn.failed' ? (issue || finalEv.retriable ? 'ready' : 'failed')
              : finalEv.type === 'turn.cancelled' ? 'cancelled'
              : hasRemainingQueuedResume ? 'ready'
              : activeExec?.checks && [...activeExec.checks.values()].some(c => !c.ok) ? 'failed'
              : 'awaiting_review';
            const delivery = task && status === 'awaiting_review' && finalEv.type === 'turn.completed'
              ? collectDelivery(store, task, activeExec!, answer, observation)
              : undefined;
            if (delivery === 'delivered') this.host.waitGroupEngine.onTargetTaskSucceeded(taskId);
            else if (task?.status === 'running') store.updateTask(taskId, { status: delivery === 'failed' ? 'failed' : status });
            else if (task?.status === 'paused' && task.prePauseStatus === 'running') {
              store.updateTask(taskId, { prePauseStatus: status });
            }
          }

          budgetTracker.enforceBudgetExhaustion(wave.waveId);
        }
      });
      finalizationCommitted = true;

      // Release execution lease; if outcomeUnknown, transfer Worker capacity into reconciling reservation (Rev 2.3 §5.1)!
      // Post-commit cleanup is strictly isolated so a cleanup error can NEVER regress an already-committed turn!
      try { clearExecution(); } catch { /* best-effort post-commit cleanup */ }
      if (outcomeUnknown && pool === 'worker') {
        try { scheduler.acquireReconcilingSlot(executionIntent.intentId); } catch { /* best-effort */ }
      }
      safeReleaseLease();
      try { budgetTracker.enforceBudgetExhaustion(wave.waveId); } catch { /* best-effort post-commit cleanup */ }
      try { await scheduler.reclaimExcessIdleWorkers(); } catch { /* best-effort post-commit cleanup */ }

      if (input.crashPoint === 'after_commit_before_receipt') {
        throw new SimulatedCrashError(input.crashPoint);
      }

      return finish(finalEv);
    } catch (error) {
      if (activeExec?.check) {
        activeExec.settling = true;
        activeExec.abortController.abort();
        await activeExec.check.catch(() => {});
      }
      releaseResidentReservation?.();
      if (!(error instanceof SimulatedCrashError)) {
        try { clearExecution(); } catch { /* best-effort cleanup */ }

        if (finalizationCommitted) {
          // Finalization transaction already committed; NEVER regress task/intent to needs_reconciliation!
          safeReleaseLease();
          throw error;
        }

        if (externallyDispatched) {
          // Rule C2: exception AFTER external dispatch without confirmed clean stop -> NEVER release write lock & hold reconciling capacity!
          if (pool === 'worker') {
            scheduler.acquireReconcilingSlot(executionIntent.intentId);
          }
          store.transaction(() => {
            if (boundRecord) {
              const existingTurn = store.getTurnRecord(turnId);
              if (!existingTurn || existingTurn.terminalStatus === 'running') {
                store.upsertTurnRecord({
                  ...turnRecord(boundRecord, turnId, this.host.workspaceId, attempt.startedAt),
                  nativeTurnOrRpcId: existingTurn?.nativeTurnOrRpcId ?? null,
                  terminalStatus: 'unknown',
                  endedAt: clock.now(),
                });
              }
            }
            this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
            store.markInboxLeasesUnknown(turnId, error instanceof Error ? error.message : String(error));
            store.appendEvent('turn.terminal', {
              ...context,
              terminalType: 'turn.failed',
              finalText: '',
              outcomeUnknown: true,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } else {
          // Failed BEFORE external dispatch (e.g. onWorkerBranchStarted, prompt builder, openSession, or IsolationRequirementError) ->
          // clean stop, release lock, unmark delivered answers, rollback leased inbox AND keep task & resumeIntent atomic/consistent!
          const issue = modelFailure(error);
          if (issue) this.host.models.block(principal.agentId, wave.waveId, issue, binding);
          const isPermanentPreDispatchFailure =
            !issue &&
            (error instanceof IsolationRequirementError ||
              error instanceof PolicyForbiddenError ||
              error instanceof AdapterCapabilityError);
          const revertStatus: StoredTask['status'] = isPermanentPreDispatchFailure
            ? 'failed'
            : previousTaskStatus === 'running'
              ? 'ready'
              : previousTaskStatus;
          const runPreDispatchRollback = () => {
            store.transaction(() => {
              if (boundRecord) {
                const existingTurn = store.getTurnRecord(turnId);
                if (existingTurn?.terminalStatus === 'running') {
                  store.upsertTurnRecord({
                    ...turnRecord(boundRecord, turnId, this.host.workspaceId, attempt.startedAt),
                    nativeTurnOrRpcId: existingTurn.nativeTurnOrRpcId ?? null,
                    terminalStatus: 'failed',
                    endedAt: clock.now(),
                  });
                }
              }
              store.clearUserInputsDeliveredForAttempt(attemptId);
              store.releaseInboxLeasesForTurn(turnId);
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
              store.updateAttemptStatus(attemptId, 'failed');
              const curTask = store.getTask(taskId);
              const failure = isPermanentPreDispatchFailure && sessionStartFailure(error);
              if (failure && curTask?.status === 'running') {
                store.setSetting('startupError:' + taskId, failure);
                store.appendEvent('task.start_failed', { taskId, attemptId, waveId: wave.waveId,
                  agentId: principal.agentId, message: failure });
              }
              if (curTask?.status === 'running') {
                store.updateTask(taskId, { status: revertStatus });
              } else if (curTask?.status === 'paused' && curTask.prePauseStatus === 'running') {
                store.updateTask(taskId, { prePauseStatus: revertStatus });
              }
              if (targetDir) {
                this.host.lockManager.release(targetDir, lockWriteGen);
              }
            });
          };
          let rollbackErr: unknown = null;
          for (let retry = 0; retry < 3; retry++) {
            try {
              runPreDispatchRollback();
              rollbackErr = null;
              break;
            } catch (rbErr) {
              rollbackErr = rbErr;
              if (!isTransientSqliteBusyError(rbErr) || retry === 2) {
                break;
              }
            }
          }
          if (rollbackErr) {
            try {
              this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'stopped_clean');
            } catch {
              // Best-effort reconciliation protection when SQLite remains unavailable; finally still releases slot.
            }
            throw rollbackErr;
          }
        }

        safeReleaseLease();
      }
      throw error;
    } finally {
      try { releaseResidentReservation?.(); } catch { /* best-effort */ }
      try { clearExecution(); } catch { /* best-effort */ }
      safeReleaseLease();
      activeExec?.detach();
      try { this.host.closeStaleModelSession(principal.agentId); } catch { /* best-effort */ }
      activeExec?.markSettled();
    }
  }

  /** Reserve coordinator capacity independently of worker slots, then settle human answers and wave usage. */
  async dispatchCoordinationTurn(
    agentId: string,
    input: {
      readonly peerArtifactId?: string;
      readonly reviewArtifactIds?: readonly string[];
      readonly waveId?: string;
      readonly prompt: string;
      readonly scope?: string;
      readonly scopes?: readonly string[];
      readonly crashPoint?: SimulatedCrashPoint;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly turnId: string; readonly terminalEvent: AgoraEvent }> {
    const { sessions, cancellingWaves } = this.hooks;
    const { store, scheduler, budgetTracker, clock } = this.host;
    this.hooks.ensureReady();
    const principal = store.getPrincipal(agentId);
    if (!principal?.active) deny(`Agent "${agentId}" is not active`);
    // A Worker can use a coordination turn only for a single pending artifact
    // assigned by its project PM. Authority never comes from prompt text.
    const peerId = input.peerArtifactId;
    const assertPeer = () => {
      if (principal.role !== 'worker') {
        if (peerId) deny('Only Worker reviews use peerArtifactId');
        return;
      }
      const art = peerId && store.getArtifact(peerId);
      const task = art && store.getTask(art.taskId);
      if (!art || !task || task.acceptor !== agentId || task.projectId !== principal.projectId ||
          task.waveId !== input.waveId || (principal.ownerWaveId && principal.ownerWaveId !== task.waveId) ||
          task.projectEpoch !== (principal.projectEpoch ?? 1) || store.getPrincipal(task.assignee)?.role !== 'worker' ||
          input.scopes || input.scope !== 'project:' + task.projectId) {
        deny('Worker review requires an assigned artifact in this project and wave');
      }
      const eligible = checkArtifactReviewEligibility(store, art, task);
      if (!eligible.eligible) throw eligible.error;
      assertArtifactReviewerIndependent(store, art, task, agentId, eligible.producingAttempt);
    };
    assertPeer();
    if (principal.projectId) {
      const blockedProject = this.hooks.isProjectPausedOrArchived(principal.projectId);
      if (blockedProject) conflict('PROJECT_PAUSED',
        `Project "${blockedProject.projectId}" is "${blockedProject.status}" and cannot dispatch coordination turn for "${agentId}"`);
    }
    this.host.models.requireReady(agentId, input.waveId);
    const { binding, provider } = this.binding(agentId);

    if (input.waveId) {
      const wave = store.getWave(input.waveId);
      if (wave?.cancelledByUser || cancellingWaves.has(input.waveId))
        conflict('WAVE_CANCELLED', `Wave "${input.waveId}" is cancelled or cancelling`);
      budgetTracker.assertCanSpawnNewWork(input.waveId);
    }

    const hostSessionId = `${this.host.workspaceId}:${principal.agentId}`;
    const peerWave = peerId ? required(store.getWave(input.waveId!), 'Wave', input.waveId!) : null;
    const { leaseId, ownerToken, abandon, unpin } = await this.reserve(hostSessionId, principal.role,
      peerWave ? { waveId: peerWave.waveId, maxParallelBranches: peerWave.budget.maxParallelBranches, targetDir: null } : undefined);
    let releaseResidentReservation: (() => void) | null = unpin;
    const turnId = `turn-${randomUUID().slice(0, 8)}`;

    // Re-check Wave cancellation IMMEDIATELY after awaiting resident eviction (before consuming turn budget or opening session!)
    if (
      input.signal?.aborted ||
      (input.waveId && (cancellingWaves.has(input.waveId) || store.getWave(input.waveId)?.cancelledByUser))
    ) {
      abandon();
      return { turnId, terminalEvent: cancelled(hostSessionId, turnId, clock) };
    }

    const coordAttemptId = `coord:${turnId}`;
    const allowedCoordScopes = coordTurnScopes(principal, input.scope, input.scopes);
    let undeliveredCoordAnswers: UserInputRecord[] = [];
    let leasedCoordInbox: InboxDeliveryRecord[] = [];
    try {
      const committed = store.transaction(() => {
        const freshPrincipal = store.getPrincipal(agentId);
        if (!freshPrincipal?.active) deny(`Agent "${agentId}" is no longer active`);
        assertPeer();
        if (freshPrincipal.generation !== principal.generation) {
          throw new StaleGenerationError(agentId, principal.generation, freshPrincipal.generation);
        }
        if (principal.projectId) {
          const blockedAfterWait = this.hooks.isProjectPausedOrArchived(principal.projectId);
          if (blockedAfterWait) conflict('PROJECT_PAUSED',
            `Project "${blockedAfterWait.projectId}" became "${blockedAfterWait.status}" before dispatch for "${agentId}"`);
        }
        if (input.waveId) {
          const freshWave = required(store.getWave(input.waveId), 'Wave', input.waveId);
          if (freshWave.cancelledByUser || cancellingWaves.has(input.waveId))
            conflict('WAVE_CANCELLED', `Wave "${input.waveId}" is cancelled or cancelling`);
          budgetTracker.consumeTurnOrThrow(input.waveId);
        }
        const answers = this.deliverAnswers(coordAttemptId, { hostSessionId, waveId: input.waveId });
        const inbox = this.hooks.leasePendingInstructions({
          principal: freshPrincipal,
          scopes: allowedCoordScopes,
          turnId,
          attemptId: coordAttemptId,
          waveId: input.waveId,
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
        try { scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false }); } catch { /* best-effort */ }
      }
    };
    let coordSlotReleased = false;
    const releaseCoordSlot = () => {
      if (coordSlotReleased) return;
      coordSlotReleased = true;
      try { scheduler.releaseSlot(principal.role, leaseId, peerWave?.waveId); } catch { /* best-effort */ }
    };

    try {
      const isReview = !!peerId || !!input.reviewArtifactIds || input.prompt.startsWith('[COORD:REVIEW_ARTIFACT]');
      // A prompt can narrow a turn to read-only. Only scheduler metadata can grant a decision.
      const review = isReview ? {
        session: randomUUID(), waveId: input.waveId,
        artifactIds: peerId ? [peerId] : [...(input.reviewArtifactIds ?? [])],
      } : undefined;
      activeCoord = {
        ...startExecution(agentId, hostSessionId, turnId, ownerToken, provider, input.signal),
        peerArtifactId: peerId,
        review,
        waveId: input.waveId,
        principalGeneration: principal.generation,
        scopes: allowedCoordScopes,
      };
      sessions.activeCoordinationExecutions.set(turnId, activeCoord);
      const resolvedPrompt = `${input.prompt}${formatHumanAnswersSuffix(undeliveredCoordAnswers)}`;
      const isOrgAllocate = input.prompt.startsWith('[COORD:ORG_ALLOCATE]');
      const isOrgOffboard = input.prompt.startsWith('[COORD:ORG_OFFBOARD]');
      const isReadOnlyWave = Boolean(input.waveId && store.getSetting('readOnly.wave:' + input.waveId));
      const reviewing = isOrgAllocate || isReview || isReadOnlyWave;
      const scopeTag = 'scopes:' + [...allowedCoordScopes].sort().join(',');
      let isolationContext: SessionIsolationContext;
      if (review) {
        isolationContext = { profile: 'review', scopeId: review.session + '|' + scopeTag };
      } else if (isOrgAllocate) {
        const reorgId = /\breorgId=([^\s|]+)/.exec(input.prompt)?.[1];
        isolationContext = {
          profile: 'org_allocate',
          scopeId: (reorgId ? 'reorg:' + reorgId : 'turn:' + turnId) + '|' + scopeTag,
        };
      } else if (isOrgOffboard) {
        isolationContext = {
          profile: 'org_offboard',
          scopeId: 'offboard:' + (principal.projectId ?? principal.agentId) + ':' + turnId + '|' + scopeTag,
        };
      } else if (isReadOnlyWave) {
        isolationContext = {
          profile: 'coord_readonly',
          scopeId: 'wave:' + input.waveId! + '|' + scopeTag,
        };
      } else {
        isolationContext = {
          profile: 'coord',
          scopeId: (input.waveId ? 'wave:' + input.waveId : 'direct') + '|' + scopeTag,
        };
      }
      const bound = await sessions.ensureSessionOpenWithReservedSlot(principal, binding, provider,
        hostSessionId, releaseResidentReservation, activeCoord.abortController.signal, undefined, reviewing, isolationContext);
      boundCoord = bound;
      releaseResidentReservation = null;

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
        assertPeer();
        const latestPrincipal = store.getPrincipal(principal.agentId);
        if (!latestPrincipal?.active) {
          deny(`Agent "${principal.agentId}" became inactive before coordination dispatch`);
        }
        if (latestPrincipal.generation !== principal.generation) {
          throw new StaleGenerationError(principal.agentId, principal.generation, latestPrincipal.generation);
        }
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
        });
      });
      if (extraCoordInbox.length) leasedCoordInbox = [...leasedCoordInbox, ...extraCoordInbox];

      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
      activeCoord.turnDispatched = true;
      externallyDispatched = true;

      const prompt = appendInboxBodies(resolvedPrompt, leasedCoordInbox);
      const stream = provider.startTurn(hostSessionId, { turnId, prompt }, activeCoord.abortController.signal);

      if (input.crashPoint === 'after_dispatch_before_result') {
        throw new SimulatedCrashError(input.crashPoint);
      }

      const { finalEv, outcomeUnknown, persist } = await consumeTurn(this.host, stream, {
        principal, bound, turnId, attemptId: coordAttemptId, waveId: input.waveId, startedAt,
      }, this.hooks.subscribers, this.hooks.userInputPolicy, ev => this.hooks.handleToolApproval(hostSessionId, coordAttemptId, binding, ev));

      const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
      store.transaction(() => {
        persist();
        if (outcomeUnknown) {
          store.markInboxLeasesUnknown(turnId, 'Coordination turn finished with executionOutcomeUnknown');
        } else if (finalEv.type === 'turn.completed') {
          store.confirmInboxLeases(turnId);
        } else if (issue) {
          store.releaseInboxLeasesForTurn(turnId);
        } else {
          store.markInboxLeasesUnknown(turnId, `Coordination turn terminated without confirmed completion (${finalEv.type})`);
        }
        if (input.waveId) {
          const latestWave = store.getWave(input.waveId);
          if (latestWave?.cancelledByUser || cancellingWaves.has(input.waveId)) {
            for (const ui of store.listUserInputs({ taskId: coordAttemptId, status: 'pending' })) {
              store.expireOrCancelUserInput(ui.inputId, 'cancelled');
            }
          }
          // Settle Wave budget exhaustion after coordination turns too (Rev 2.3 §5.2)!
          budgetTracker.enforceBudgetExhaustion(input.waveId);
        }
      });

      if (issue) this.host.models.block(agentId, input.waveId, issue, binding);
      return { turnId, terminalEvent: finalEv };
    } catch (error) {
      if (!(error instanceof SimulatedCrashError)) {
        if (!externallyDispatched) {
          const issue = modelFailure(error);
          if (issue) this.host.models.block(agentId, input.waveId, issue, binding);
          // Mirror Worker pre-dispatch rollback: session/turn never started -> release delivered human answers & inbox leases!
          for (let retry = 0; retry < 3; retry++) {
            try {
              store.transaction(() => {
                if (boundCoord) {
                  const existingTurn = store.getTurnRecord(turnId);
                  if (existingTurn?.terminalStatus === 'running') {
                    store.upsertTurnRecord({
                      ...turnRecord(boundCoord, turnId, this.host.workspaceId, startedAt),
                      nativeTurnOrRpcId: existingTurn.nativeTurnOrRpcId ?? null,
                      terminalStatus: 'failed',
                      endedAt: clock.now(),
                    });
                  }
                }
                store.clearUserInputsDeliveredForAttempt(coordAttemptId);
                store.releaseInboxLeasesForTurn(turnId);
              });
              break;
            } catch (rbErr) {
              if (!isTransientSqliteBusyError(rbErr) || retry === 2) throw rbErr;
            }
          }
        } else {
          const reason = error instanceof Error ? error.message : String(error);
          store.transaction(() => {
            if (boundCoord) {
              const existingTurn = store.getTurnRecord(turnId);
              if (!existingTurn || existingTurn.terminalStatus === 'running') {
                store.upsertTurnRecord({
                  ...turnRecord(boundCoord, turnId, this.host.workspaceId, startedAt),
                  nativeTurnOrRpcId: existingTurn?.nativeTurnOrRpcId ?? null,
                  terminalStatus: 'unknown',
                  endedAt: clock.now(),
                });
              }
            }
            store.markInboxLeasesUnknown(turnId, reason);
            store.appendEvent('turn.terminal', {
              turnId,
              agentId,
              terminalType: 'turn.failed',
              finalText: '',
              outcomeUnknown: true,
              error: reason,
            });
          });
        }
      }
      throw error;
    } finally {
      try { releaseResidentReservation?.(); } catch { /* best-effort */ }
      clearCoordExecution();
      activeCoord?.detach();
      releaseCoordSlot();
      if (input.waveId) {
        try { budgetTracker.enforceBudgetExhaustion(input.waveId); } catch { /* best-effort */ }
      }
      try { await scheduler.reclaimExcessIdleWorkers(); } catch { /* best-effort */ }
      try { this.host.closeStaleModelSession(agentId); } catch { /* best-effort */ }
      activeCoord?.markSettled();
    }
  }

}
