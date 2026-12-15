import { required, conflict, deny, fail, fields } from '../support.js';
import { randomUUID } from 'node:crypto';
import type { AgentSessionProvider } from '@agora/adapters';
import type {
  AgentPrincipal, AgoraEvent, Attempt, EngineKind, ExecutionIntent, UserInputRecord,
} from '@agora/protocol';
import { ApprovalHub, type UserInputPolicy } from '../approvals/approval-hub.js';
import type { Clock } from '../clock.js';
import { AgoraCoreError, DirectoryLockError } from '../errors.js';
import { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import { MemberModels, modelFailure } from '../org/models.js';
import { PolicyGate } from '../policy/policy-gate.js';
import { ReconciliationManager } from '../reconcile/reconciliation-manager.js';
import { ThreePoolScheduler } from '../scheduler/three-pool-scheduler.js';
import { WaveBudgetTracker } from '../scheduler/wave-budget.js';
import { type StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { WaitGroupEngine } from '../waitgroup/waitgroup-engine.js';
import { ParallelWorktrees } from '../worktree/parallel-worktrees.js';
import { WorktreeManager } from '../worktree/worktree-manager.js';
import type { AgentRuntimeBinding } from '../org/runtime.js';
import { SessionRegistry, startExecution, type SessionIsolationContext } from './sessions.js';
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
  readonly parallel: Pick<ParallelWorktrees, 'baseline' | 'assertBound'>;
  readonly worktreeManager: Pick<WorktreeManager, 'dirtyPaths'>;
  readonly reconciliationManager: Pick<ReconciliationManager, 'markNeedsReconciliation'>;
  readonly waitGroupEngine: Pick<WaitGroupEngine, 'markOriginTurnEnded' | 'onHumanBlockResolved'>;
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
  withPendingInstructions(agentId: string, prompt: string): string;
  handleToolApproval(host: string, attempt: string, binding: AgentRuntimeBinding,
    event: Extract<AgoraEvent, { type: 'approval.requested' }>): Promise<void>;
}

export class TurnDispatcher {
  constructor(private readonly host: DispatchHost, private readonly hooks: Hooks) {}

  private blocked(task: StoredTask) {
    return this.hooks.cancellingTasks.has(task.taskId) ||
      ['paused', 'cancelled', 'succeeded', 'needs_reconciliation'].includes(task.status);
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
    if (sessions.busyHostSessions.has(hostSessionId))
      fail('SESSION_BUSY', 429, `Host session "${hostSessionId}" already has an active turn${task ? ' in progress' : ''}`);
    const pool = task ? taskPool(role) : role;
    const leaseId = (task ? 'lease-' : 'coord-') + randomUUID().slice(0, 8);
    const limits = task && { waveId: task.waveId, maxParallelBranches: task.maxParallelBranches };
    if (!scheduler.tryAcquireSlot({ role: pool, leaseId, ...limits })) {
      fail('POOL_CAPACITY_EXHAUSTED', 429, task
        ? `No concurrency capacity available in pool="${pool}" in wave="${task.waveId}"` : `Coordinator pool "${role}" is full`);
    }
    sessions.busyHostSessions.add(hostSessionId);
    const release = () => {
      sessions.busyHostSessions.delete(hostSessionId);
      scheduler.releaseSlot(pool, leaseId, task?.waveId);
    };
    try {
      const unpin = await scheduler.reserveResidentSlot(hostSessionId, role);
      const abandon = () => {
        unpin();
        release();
      };
      return { leaseId, pool, abandon, unpin };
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

    if (input.resumeIntentId) {
      const ri = required(store.getResumeIntent(input.resumeIntentId), 'ResumeIntent', input.resumeIntentId);
      if (ri.taskId !== taskBefore.taskId)
        conflict('STALE_RESUME_INTENT', `ResumeIntent "${ri.intentId}" belongs to task "${ri.taskId}", not "${taskBefore.taskId}"`);
      if (ri.taskRevision !== taskBefore.revision) {
        store.cancelResumeIntent(ri.intentId);
        conflict('STALE_TASK_REVISION',
          `ResumeIntent "${ri.intentId}" revision (${ri.taskRevision}) != current task revision (${taskBefore.revision})`);
      }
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
    if (targetDir && store.getSetting('root')) {
      if (!principal.fileScope.writableRoots.includes(targetDir)) deny('Task target is not an authorized write root');
      this.host.parallel.assertBound(taskBefore, targetDir);
    }

    const { leaseId, pool, abandon, unpin } = await this.reserve(hostSessionId, principal.role, {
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

    try {
      // Atomic pre-dispatch transaction: claim resume_intent + create Attempt + acquire DirectoryWriteLock
      // + persist ExecutionIntent + bind undelivered human answers + record turn budget!
      const committed = store.transaction(() => {
        const freshTask = store.getTask(taskId)!;
        const freshWave = store.getWave(freshTask.waveId)!;
        const blockedAfterWait = this.hooks.isProjectPausedOrArchived(freshTask.projectId);
        if (blockedAfterWait) conflict('PROJECT_PAUSED',
          `Project "${blockedAfterWait.projectId}" became "${blockedAfterWait.status}" before claim for task "${taskId}"`);
        if (freshWave.cancelledByUser || cancellingWaves.has(freshWave.waveId) || this.blocked(freshTask)) {
          conflict('TASK_NOT_RUNNABLE', `Task "${taskId}" became "${freshTask.status}" before claim`);
        }
        if (input.expectedTaskRevision !== undefined && freshTask.revision !== input.expectedTaskRevision) {
          conflict('STALE_TASK_REVISION', `Task "${taskId}" revision changed before claim`);
        }
        if (input.resumeIntentId) {
          const ri = store.getResumeIntent(input.resumeIntentId);
          if (!ri || ri.taskId !== freshTask.taskId || ri.taskRevision !== freshTask.revision) {
            if (ri) store.cancelResumeIntent(ri.intentId);
            conflict('STALE_TASK_REVISION',
              `ResumeIntent "${input.resumeIntentId}" does not match current task revision ${freshTask.revision}`);
          }
          const claimed = store.claimResumeIntent(input.resumeIntentId, leaseId, {
            taskId: freshTask.taskId,
            taskRevision: freshTask.revision,
          });
          if (!claimed)
            conflict('RESUME_INTENT_ALREADY_CLAIMED', `ResumeIntent "${input.resumeIntentId}" already claimed or cancelled`);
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
        const undelivered = this.deliverAnswers(att.attemptId, { taskId });
        store.updateTask(freshTask.taskId, { status: 'running' });
        return { att, intent, writeGen, undelivered };
      });

      attempt = committed.att;
      executionIntent = committed.intent;
      lockWriteGen = committed.writeGen;
      deliveredUserInputs = committed.undelivered;
    } catch (error) {
      abandon();
      throw error;
    }

    if (pool === 'worker') {
      budgetTracker.onWorkerBranchStarted(wave.waveId);
    }

    if (input.crashPoint === 'after_execution_intent_before_dispatch') {
      releaseResidentReservation();
      sessions.busyHostSessions.delete(hostSessionId);
      if (pool === 'worker') budgetTracker.onWorkerBranchEnded(wave.waveId);
      scheduler.releaseSlot(pool, leaseId, wave.waveId);
      throw new SimulatedCrashError(input.crashPoint);
    }

    const { attemptId } = attempt;
    const context = { taskId, attemptId, turnId, agentId: principal.agentId, pool };
    const finish = (terminalEvent: AgoraEvent) => ({
      attempt: store.getAttempt(attemptId)!, executionIntent: store.getExecutionIntent(executionIntent.intentId)!, terminalEvent,
    });
    const clearExecution = () => {
      sessions.runningAttempts.delete(attemptId);
      sessions.activeTaskExecutions.delete(attemptId);
      sessions.busyHostSessions.delete(hostSessionId);
      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
    };
    const releaseLease = () => {
      if (pool === 'worker') budgetTracker.onWorkerBranchEnded(wave.waveId);
      scheduler.releaseSlot(pool, leaseId, wave.waveId);
    };
    const execution = startExecution(principal.agentId, hostSessionId, turnId, provider, input.signal);
    const activeExec = {
      ...execution,
      baseCommit: this.host.parallel.baseline(taskBefore, targetDir),
      initialChanges: targetDir && store.getSetting('root') ? this.host.worktreeManager.dirtyPaths(targetDir) : null,
      targetDir,
      attemptId,
      taskId,
      waveId: wave.waveId,
    };
    sessions.activeTaskExecutions.set(attemptId, activeExec);

    let externallyDispatched = false;

    const resolvedPrompt = typeof input.prompt === 'function'
      ? input.prompt({ taskId, taskRevision: attempt.taskRevision, attemptId, turnId, answeredUserInputs: deliveredUserInputs })
      : input.prompt + formatHumanAnswersSuffix(deliveredUserInputs);

    try {
      const bound = await sessions.ensureSessionOpenWithReservedSlot(principal, binding, provider,
        hostSessionId, releaseResidentReservation, activeExec.abortController.signal, activeExec);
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
          executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: 'stopped_clean',
            nativeSessionId: bound.openResult.nativeSessionId,
            hostSessionId,
          });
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
        clearExecution();
        releaseLease();
        await scheduler.reclaimExcessIdleWorkers();
        return finish(cancelledEv);
      }

      externallyDispatched = true;
      executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
        status: 'dispatched',
        ...fields(bound.openResult, 'nativeSessionId', 'connectionInstanceId', 'connectionGeneration'),
        hostSessionId,
      });

      store.upsertTurnRecord({ ...turnRecord(bound, turnId, this.host.workspaceId, clock.now()),
        nativeTurnOrRpcId: null, terminalStatus: 'running', endedAt: null });

      sessions.runningAttempts.set(attemptId, { hostSessionId, turnId, provider });
      activeExec.turnDispatched = true;
      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });

      const prompt = this.hooks.withPendingInstructions(principal.agentId, resolvedPrompt);
      const stream = provider.startTurn(hostSessionId, { turnId, prompt }, activeExec.abortController.signal);

      if (input.crashPoint === 'after_dispatch_before_result') {
        clearExecution();
        releaseLease();
        throw new SimulatedCrashError(input.crashPoint);
      }

      const { finalEv, outcomeUnknown, persist } = await consumeTurn(this.host, stream, {
        principal, bound, turnId, attemptId, waveId: wave.waveId,
        startedAt: attempt.startedAt, task: { taskId, pool },
      }, this.hooks.subscribers, this.hooks.userInputPolicy, ev => this.hooks.handleToolApproval(hostSessionId, attemptId, binding, ev));

      const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
      // Single atomic SQLite finalization transaction!
      store.transaction(() => {
        if (issue) this.host.models.block(principal.agentId, wave.waveId, issue, binding);
        persist();
        if (outcomeUnknown) {
          executionIntent = this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
        } else {
          executionIntent = store.updateExecutionIntent(executionIntent.intentId, {
            status: 'completed',
            stopEvidence: finalEv.type === 'turn.completed' ? 'stopped_complete' : 'stopped_clean',
          });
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

            const status = finalEv.type === 'turn.failed' ? (issue || finalEv.retriable ? 'ready' : 'failed')
              : finalEv.type === 'turn.cancelled' ? 'cancelled' : 'awaiting_review';
            const task = store.getTask(taskId);
            if (task?.status === 'running') store.updateTask(taskId, { status });
            else if (task?.status === 'paused' && task.prePauseStatus === 'running') {
              store.updateTask(taskId, { prePauseStatus: status });
            }
          }

          budgetTracker.enforceBudgetExhaustion(wave.waveId);
        }
      });

      // Release execution lease; if outcomeUnknown, transfer Worker capacity into reconciling reservation (Rev 2.3 §5.1)!
      clearExecution();
      if (outcomeUnknown && pool === 'worker') {
        scheduler.acquireReconcilingSlot(executionIntent.intentId);
      }
      releaseLease();
      budgetTracker.enforceBudgetExhaustion(wave.waveId);
      await scheduler.reclaimExcessIdleWorkers();

      if (input.crashPoint === 'after_commit_before_receipt') {
        throw new SimulatedCrashError(input.crashPoint);
      }

      return finish(finalEv);
    } catch (error) {
      releaseResidentReservation?.();
      if (!(error instanceof SimulatedCrashError)) {
        clearExecution();

        if (externallyDispatched) {
          // Rule C2: exception AFTER external dispatch without confirmed clean stop -> NEVER release write lock & hold reconciling capacity!
          if (pool === 'worker') {
            scheduler.acquireReconcilingSlot(executionIntent.intentId);
          }
          store.transaction(() => {
            this.host.reconciliationManager.markNeedsReconciliation(executionIntent.intentId, 'unknown');
            store.appendEvent('turn.terminal', {
              ...context,
              terminalType: 'turn.failed',
              finalText: '',
              outcomeUnknown: true,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        } else {
          // Failed BEFORE external dispatch (e.g. IsolationRequirementError) -> clean stop, release lock, unmark delivered answers!
          const issue = modelFailure(error);
          if (issue) this.host.models.block(principal.agentId, wave.waveId, issue, binding);
          const isCapacityRetryable = !!issue ||
            error instanceof AgoraCoreError && (error.statusCode === 429 || error.code === 'POOL_CAPACITY_EXHAUSTED');
          store.transaction(() => {
            store.clearUserInputsDeliveredForAttempt(attemptId);
            store.updateExecutionIntent(executionIntent.intentId, {
              status: 'completed',
              stopEvidence: 'stopped_clean',
            });
            store.updateAttemptStatus(attemptId, 'failed');
            const curTask = store.getTask(taskId);
            if (curTask && curTask.status === 'running') {
              store.updateTask(taskId, { status: isCapacityRetryable ? 'ready' : 'failed' });
            }
            if (targetDir) {
              this.host.lockManager.release(targetDir, lockWriteGen);
            }
          });
        }

        releaseLease();
      }
      throw error;
    } finally {
      activeExec.detach();
      this.host.closeStaleModelSession(principal.agentId);
      activeExec.markSettled();
    }
  }

  /** Reserve coordinator capacity independently of worker slots, then settle human answers and wave usage. */
  async dispatchCoordinationTurn(
    agentId: string,
    input: { readonly waveId?: string; readonly prompt: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly turnId: string; readonly terminalEvent: AgoraEvent }> {
    const { sessions, cancellingWaves } = this.hooks;
    const { store, scheduler, budgetTracker, clock } = this.host;
    this.hooks.ensureReady();
    const principal = store.getPrincipal(agentId);
    if (!principal || !principal.active || principal.role === 'worker')
      deny(`Agent "${agentId}" is not an active Chief or PM coordinator`);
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
    const { leaseId, abandon, unpin } = await this.reserve(hostSessionId, principal.role);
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
    let undeliveredCoordAnswers: UserInputRecord[] = [];
    try {
      undeliveredCoordAnswers = store.transaction(() => {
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
        return this.deliverAnswers(coordAttemptId, { hostSessionId, waveId: input.waveId });
      });
    } catch (error) {
      abandon();
      throw error;
    }

    const activeCoord = { ...startExecution(agentId, hostSessionId, turnId, provider, input.signal), waveId: input.waveId };
    sessions.activeCoordinationExecutions.set(turnId, activeCoord);

    const startedAt = clock.now();
    const resolvedPrompt = `${input.prompt}${formatHumanAnswersSuffix(undeliveredCoordAnswers)}`;
    let externallyDispatched = false;

    try {
      const isReview = input.prompt.startsWith('[COORD:REVIEW_ARTIFACT]');
      const isOrgAllocate = input.prompt.startsWith('[COORD:ORG_ALLOCATE]');
      const isOrgOffboard = input.prompt.startsWith('[COORD:ORG_OFFBOARD]');
      const isReadOnlyWave = Boolean(input.waveId && store.getSetting('readOnly.wave:' + input.waveId));
      const reviewing = isOrgAllocate || isReview || isReadOnlyWave;
      let isolationContext: SessionIsolationContext;
      if (isReview) {
        const artifactIds = [...new Set([...input.prompt.matchAll(/\bartifactId=([^\s|]+)/g)].map((m) => m[1]!))].sort();
        isolationContext = {
          profile: 'review',
          scopeId: artifactIds.length > 0 ? 'artifact:' + artifactIds.join(',') : 'turn:' + turnId,
        };
      } else if (isOrgAllocate) {
        const reorgId = /\breorgId=([^\s|]+)/.exec(input.prompt)?.[1];
        isolationContext = {
          profile: 'org_allocate',
          scopeId: reorgId ? 'reorg:' + reorgId : 'turn:' + turnId,
        };
      } else if (isOrgOffboard) {
        isolationContext = {
          profile: 'org_offboard',
          scopeId: 'offboard:' + (principal.projectId ?? principal.agentId) + ':' + turnId,
        };
      } else if (isReadOnlyWave) {
        isolationContext = {
          profile: 'coord_readonly',
          scopeId: 'wave:' + input.waveId!,
        };
      } else {
        isolationContext = {
          profile: 'coord',
          scopeId: input.waveId ? 'wave:' + input.waveId : 'direct',
        };
      }
      const bound = await sessions.ensureSessionOpenWithReservedSlot(principal, binding, provider,
        hostSessionId, releaseResidentReservation, activeCoord.abortController.signal, undefined, reviewing, isolationContext);
      releaseResidentReservation = null;

      if (
        activeCoord.abortController.signal.aborted ||
        (input.waveId && (cancellingWaves.has(input.waveId) || store.getWave(input.waveId)?.cancelledByUser))
      ) {
        store.clearUserInputsDeliveredForAttempt(coordAttemptId);
        return { turnId, terminalEvent: cancelled(hostSessionId, turnId, clock) };
      }

      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: true });
      activeCoord.turnDispatched = true;
      externallyDispatched = true;

      const prompt = this.hooks.withPendingInstructions(principal.agentId, resolvedPrompt);
      const stream = provider.startTurn(hostSessionId, { turnId, prompt }, activeCoord.abortController.signal);
      const { finalEv, outcomeUnknown, persist } = await consumeTurn(this.host, stream, {
        principal, bound, turnId, attemptId: coordAttemptId, waveId: input.waveId, startedAt,
      }, this.hooks.subscribers, this.hooks.userInputPolicy, ev => this.hooks.handleToolApproval(hostSessionId, coordAttemptId, binding, ev));

      store.transaction(() => {
        persist();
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

      const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
      if (issue) this.host.models.block(agentId, input.waveId, issue, binding);
      return { turnId, terminalEvent: finalEv };
    } catch (error) {
      if (!externallyDispatched) {
        const issue = modelFailure(error);
        if (issue) this.host.models.block(agentId, input.waveId, issue, binding);
        // Mirror Worker pre-dispatch rollback: session/turn never started -> release delivered human answers!
        store.clearUserInputsDeliveredForAttempt(coordAttemptId);
      }
      throw error;
    } finally {
      releaseResidentReservation?.();
      sessions.activeCoordinationExecutions.delete(turnId);
      sessions.busyHostSessions.delete(hostSessionId);
      activeCoord.detach();
      scheduler.touchResidentSession(hostSessionId, { hasActiveTurn: false });
      scheduler.releaseSlot(principal.role, leaseId);
      if (input.waveId) {
        budgetTracker.enforceBudgetExhaustion(input.waveId);
      }
      await scheduler.reclaimExcessIdleWorkers();
      this.host.closeStaleModelSession(agentId);
      activeCoord.markSettled();
    }
  }

}
