import { computePayloadHash } from '../store/sql-store.js';
import { deferLimits, resolveLimits, supplements, userPaused, type Decision } from './constraints.js';
import { command } from '../store/command.js';
import { invalid, required, fields } from '../support.js';
import {
  ConfirmedStopEvidenceSchema,
  ReconcileActionSchema,
  type ActorKey,
  type ExecutionIntent,
  type ExecutionStopEvidence,
  type ReconcileAction,
} from '@agora/protocol';
import { ReconcileConflictError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { logFailure } from '@agora/protocol';

const TERMINAL_TASK_STATUSES = new Set<StoredTask['status']>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
]);

const RECONCILABLE_ATTEMPT_STATUSES = new Set(['needs_reconciliation', 'running', 'cancelling']);

export const RECONCILIATION_COMPLETED_EVENT = 'reconciliation.completed' as const;

export interface ExecutionIntentMetadata {
  readonly externallyDispatched: boolean;
  readonly resumeIntentIds: readonly string[];
  readonly leaseId: string | null;
  readonly previousTaskStatus: StoredTask['status'] | null;
}

export function executionIntentMetaKey(intentId: string): string {
  return `executionIntentMeta:${intentId}`;
}

export function getExecutionIntentMetadata(
  store: WorkspaceStateStore,
  intentId: string,
): ExecutionIntentMetadata | null {
  return store.getSetting<ExecutionIntentMetadata>(executionIntentMetaKey(intentId)) ?? null;
}

export function setExecutionIntentMetadata(
  store: WorkspaceStateStore,
  intentId: string,
  meta: ExecutionIntentMetadata | undefined,
): void {
  store.setSetting(executionIntentMetaKey(intentId), meta);
}

export interface ReconcileInput {
  readonly seen?: string;
  readonly decisions?: Decision[];
  readonly intentId: string;
  readonly action: ReconcileAction;
  readonly expectedWriteGeneration?: number;
  readonly confirmedStopEvidence?: Exclude<ExecutionStopEvidence, 'running' | 'unknown'>;
  readonly note?: string;
}

export interface ReconcileResult {
  readonly replayed: boolean;
  readonly intent: ExecutionIntent;
  readonly action: ReconcileAction;
  readonly lockReleased: boolean;
  readonly resultingTaskStatus: string;
}

export interface ReconciliationHooks {
  /** Probes live runtime/process status for an execution intent; returns updated stopEvidence if observable. */
  readonly probeExecutionStopEvidence?: (intent: ExecutionIntent) => ExecutionStopEvidence | null;
  /** Sends cancellation/termination and awaits confirmed teardown (e.g. `closeSession`); returns stopEvidence ONLY when confirmed stopped! */
  readonly requestExecutionStopAsync?: (intent: ExecutionIntent) => Promise<ExecutionStopEvidence | null>;
  /** Invoked when stop evidence transitions to a confirmed stopped state (`stopped_*`), allowing reconciling capacity release. */
  readonly onStopUncertain?: (intent: ExecutionIntent) => void;
  readonly stopTimeoutMs?: number;
  readonly onStopConfirmed?: (intent: ExecutionIntent) => void;
  /** Invoked when an intent is finalized (`reconciled`), allowing reconciling capacity release. */
  readonly onReconciled?: (intent: ExecutionIntent) => void;
}

/** Unknown outcomes retain the write lock. Only confirmed stops can release capacity or permit an operator verdict. */
export class ReconciliationManager {
  private readonly stopping = new Set<string>();
  private readonly inFlightAsyncStops = new Map<string, Promise<ReconcileResult>>();
  constructor(private readonly store: WorkspaceStateStore, private readonly lockManager: DirectoryWriteLockManager,
    private readonly hooks: ReconciliationHooks = {}) {}

  /**
   * Transitions an uncertain execution intent into `needs_reconciliation` and protects its directory lock.
   * The task may have been settled while this turn was still running. Its verdict stays, only the execution is uncertain.
   */
  markNeedsReconciliation(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    return this.store.transaction(() => {
      const intent = required(this.store.getExecutionIntent(intentId), 'ExecutionIntent', intentId);
      const attempt = this.store.getAttempt(intent.attemptId);
      const task = this.store.getTask(intent.taskId);
      if (!attempt || !task || attempt.taskId !== intent.taskId || !RECONCILABLE_ATTEMPT_STATUSES.has(attempt.status)) {
        throw new ReconcileConflictError(
          intentId,
          `Intent "${intentId}" does not reference a live attempt of task "${intent.taskId}"`,
        );
      }
      if (userPaused(this.store,task)) this.store.setSetting('userPaused:'+task.taskId,true);
      const settled = attempt.taskRevision !== task.revision || TERMINAL_TASK_STATUSES.has(task.status);
      const updated = this.store.updateExecutionIntent(intentId, {
        status: 'needs_reconciliation',
        stopEvidence,
      });
      if (intent.targetDir) {
        this.lockManager.markReconciliationProtected(intent.targetDir, intent.writeGeneration);
      }
      if (attempt && attempt.status !== 'needs_reconciliation') {
        this.store.updateAttemptStatus(attempt.attemptId, 'needs_reconciliation');
      }
      if (!settled && task.status !== 'needs_reconciliation') {
        this.store.updateTask(task.taskId, { status: 'needs_reconciliation' });
      }
      this.bumpEvidence(intentId);
      this.store.appendEvent('reconciliation.required', {
        intentId,
        ...fields(intent, 'taskId', 'attemptId', 'targetDir', 'writeGeneration'),
        stopEvidence,
      });
      return updated;
    });
  }

  private bumpEvidence(id:string) {
    const key='evidenceRevision:'+id;
    const revision=(this.store.getSetting<number>(key)??0)+1;
    this.store.setSetting(key,revision);
    return revision;
  }

  inspect(intentId:string) {
    const store=this.store;
    return store.readSnapshot(()=>{
      const intent=required(store.getExecutionIntent(intentId),'ExecutionIntent',intentId);
      const task=required(store.getTask(intent.taskId),'Task',intent.taskId);
      const meta=getExecutionIntentMetadata(store,intentId);
      const evidenceRevision=store.getSetting<number>('evidenceRevision:'+intentId)??0;
      const {taskId,attemptId,writeGeneration,stopEvidence,status}=intent;
      const dispatched=meta?.externallyDispatched;
      const items=supplements(store,intent,task,!!dispatched);
      const owner=store.getPrincipal(task.assignee);
      const lock=intent.targetDir ? store.getDirectoryLock(intent.targetDir,writeGeneration):null;
      const attempt=store.getAttempt(attemptId);
      const cancelled=!!store.getWave(task.waveId)?.cancelledByUser;
      const paused=userPaused(store,task);
      const stopping=this.stopping.has(intentId);
      const seen=computePayloadHash([store.workspaceId,store.getSetting('reset.generation'),intentId,attemptId,attempt?.status,
        taskId,task.status,task.revision,task.projectEpoch,task.assignee,owner?.generation,owner?.active,owner?.allowedScopes,
        writeGeneration,lock?.intentId,lock?.status,lock?.attemptId,stopEvidence,evidenceRevision,status,dispatched,cancelled,paused,items]);
      const actions:ReconcileAction[]=[];
      if (status==='needs_reconciliation' && !stopping) {
        actions.push('observe');
        if (stopEvidence==='unknown'||stopEvidence==='running') actions.push('request-stop');
        else if (meta && attempt && attempt.taskId===taskId && (!intent.targetDir ||
          (lock?.intentId===intentId && lock.attemptId===attemptId && lock.status==='reconciliation_protected'))) {
          if (!cancelled && !TERMINAL_TASK_STATUSES.has(task.status) && task.revision===attempt.taskRevision &&
              RECONCILABLE_ATTEMPT_STATUSES.has(attempt.status)) {
            if (dispatched) actions.push('accept');
            actions.push('retry-clean');
          }
          if (task.status!=='succeeded' && attempt.status!=='succeeded' &&
              (task.status==='cancelled'||task.revision===attempt.taskRevision)) actions.push('abort');
        }
      }
      return {intentId,taskId,attemptId,stopEvidence,writeGeneration,evidenceRevision,dispatched,paused,stopping,actions,
        targetDir:intent.targetDir,protected:lock?.intentId===intentId && lock.status==='reconciliation_protected',items,seen};
    });
  }

  updateStopEvidence(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    return this.store.transaction(()=>{
      const updated = this.store.updateExecutionIntent(intentId, { stopEvidence });
      const revision=this.bumpEvidence(intentId);
      this.store.appendEvent('reconciliation.evidence_updated', { intentId, taskId:updated.taskId, attemptId:updated.attemptId, stopEvidence, revision });
      this.store.onAfterCommit(()=>{
        if (this.store.getExecutionIntent(intentId)?.status!=='needs_reconciliation') return;
        if (stopEvidence.startsWith('stopped_')) this.hooks.onStopConfirmed?.(updated);
        else this.hooks.onStopUncertain?.(updated);
      });
      return updated;
    });
  }

  private pending({ intentId, expectedWriteGeneration,seen }: ReconcileInput) {
    const intent = required(this.store.getExecutionIntent(intentId), 'ExecutionIntent', intentId);
    if (intent.status !== 'needs_reconciliation') {
      throw new ReconcileConflictError(intentId, `Intent is in status "${intent.status}", expected "needs_reconciliation"`);
    }
    if (this.stopping.has(intentId)) throw new ReconcileConflictError(intentId,'停止请求仍在进行');
    if (seen!==undefined && (this.inspect(intentId).seen!==seen ||
        (intent.targetDir && expectedWriteGeneration===undefined)))
      throw new ReconcileConflictError(intentId,'核对版本已过期或缺少写代次，请刷新');
    if (expectedWriteGeneration !== undefined && expectedWriteGeneration !== intent.writeGeneration) {
      throw new ReconcileConflictError(intentId,
        `Stale writeGeneration ${expectedWriteGeneration} (current intent writeGeneration is ${intent.writeGeneration})`);
    }
    return intent;
  }

  private recordAction(actorKey: ActorKey, { action, note }: ReconcileInput, intent: ExecutionIntent) {
    this.store.appendEvent('reconciliation.action_recorded', {
      intentId: intent.intentId, action, actorKey, stopEvidence: intent.stopEvidence, note: note ?? null,
    });
    const resultingTaskStatus = this.store.getTask(intent.taskId)?.status ?? 'needs_reconciliation';
    return { intent, action, lockReleased: false, resultingTaskStatus };
  }

  private validateInput(input: ReconcileInput): void {
    if (!input || typeof input !== 'object') {
      invalid('INVALID_INPUT', 'Reconcile input must be an object');
    }
    if (typeof input.intentId !== 'string' || !input.intentId.trim()) {
      invalid('INVALID_INPUT', 'Reconcile requires a non-empty intentId');
    }
    if (!ReconcileActionSchema.safeParse(input.action).success) {
      invalid(
        'INVALID_INPUT',
        `Invalid reconcile action "${String(input.action)}"; expected one of observe, request-stop, accept, abort, retry-clean`,
      );
    }
    if (input.expectedWriteGeneration !== undefined) {
      if (
        typeof input.expectedWriteGeneration !== 'number' ||
        !Number.isSafeInteger(input.expectedWriteGeneration) ||
        input.expectedWriteGeneration <= 0
      ) {
        invalid(
          'INVALID_INPUT',
          `Invalid expectedWriteGeneration "${String(input.expectedWriteGeneration)}"; expected a positive safe integer`,
        );
      }
    }
    if (input.confirmedStopEvidence !== undefined) {
      if (!ConfirmedStopEvidenceSchema.safeParse(input.confirmedStopEvidence).success) {
        invalid(
          'INVALID_INPUT',
          `Invalid confirmedStopEvidence "${String(input.confirmedStopEvidence)}"; expected one of stopped_clean, stopped_partial, stopped_complete`,
        );
      }
    }
    if (input.confirmedStopEvidence && input.action!=='observe')
      invalid('INVALID_INPUT','只能在观察时补录停止证据');
    if (input.decisions && input.action!=='retry-clean') invalid('INVALID_INPUT','仅重排可选择用户补充');
    if (input.note !== undefined && typeof input.note !== 'string') {
      invalid('INVALID_INPUT', 'Reconcile note must be a string');
    }
  }

  /** Wait for the adapter stop request before committing its receipt. A request alone is not proof of a stop. */
  async reconcileAsync(
    actorKey: ActorKey,
    commandId: string,
    input: ReconcileInput,
  ): Promise<ReconcileResult> {
    this.validateInput(input);
    if (input.action !== 'request-stop' || !this.hooks.requestExecutionStopAsync) {
      return this.reconcile(actorKey, commandId, input);
    }

    const {intentId}=input;
    const flightKey=JSON.stringify([actorKey,commandId]);
    const precheck=command(this.store,actorKey,commandId,'reconcile.execute',input,()=>{
      const intent=this.pending(input);
      if (intent.stopEvidence.startsWith('stopped_')) throw new ReconcileConflictError(intentId,'该执行已确认停止');
      this.stopping.add(intentId);
      this.store.onRollback(()=>this.stopping.delete(intentId));
      this.bumpEvidence(intentId);
      this.store.appendEvent('reconciliation.stopping',{intentId,taskId:intent.taskId});
      return this.recordAction(actorKey,input,intent);
    });
    if (precheck.replayed) {
      const active=this.inFlightAsyncStops.get(flightKey);
      return {...(active?await active:precheck.result),replayed:true};
    }
    const initial=precheck.result.intent;
    let timeoutRevision:number|undefined;
    const settle=(evidence:ExecutionStopEvidence|null,late:boolean)=>this.store.transaction(()=>{
      const latest=this.store.getExecutionIntent(intentId);
      if (!latest || latest.status!=='needs_reconciliation' || latest.attemptId!==initial.attemptId ||
          latest.writeGeneration!==initial.writeGeneration) return latest??initial;
      if (late && (!evidence || latest.stopEvidence===evidence)) return latest;
      const overtaken=late && (this.stopping.has(intentId) || latest.stopEvidence==='running' ||
        this.store.getSetting<number>('evidenceRevision:'+intentId)!==timeoutRevision);
      const mismatch=latest.stopEvidence.startsWith('stopped_') && latest.stopEvidence!==evidence;
      if (mismatch || overtaken) this.store.appendEvent('reconciliation.conflict',{
        intentId,attemptId:latest.attemptId,taskId:latest.taskId,previous:latest.stopEvidence,received:evidence});
      // A superseded stop can challenge a verdict, never authorize a transfer.
      // A timeout or unavailable adapter does not negate a live probe.
      const hold=(overtaken||!evidence||evidence==='unknown') && latest.stopEvidence==='running';
      return this.updateStopEvidence(intentId,hold?'running':mismatch||overtaken?'unknown':evidence??'unknown');
    });
    const work=(async():Promise<ReconcileResult>=>{
      let timer:ReturnType<typeof setTimeout>|undefined;
      try {
        const request=Promise.resolve().then(()=>this.hooks.requestExecutionStopAsync!(initial))
          .catch(error=>{logFailure('reconcile','没能确认执行已停止')(error);return null;});
        const result=await Promise.race([request,new Promise<undefined>(resolve=>{
          timer=setTimeout(()=>resolve(undefined),this.hooks.stopTimeoutMs??10_000);
        })]);
        if (result===undefined) void request.then(e=>settle(e,true)).catch(logFailure('reconcile','迟到的停止回执未能入库'));
        this.stopping.delete(intentId);
        return this.store.transaction(()=>{
          const intent=settle(result??null,false);
          if (result===undefined) timeoutRevision=this.store.getSetting<number>('evidenceRevision:'+intentId);
          const receipt={...precheck.result,intent,resultingTaskStatus:this.store.getTask(intent.taskId)?.status??precheck.result.resultingTaskStatus};
          this.store.updateIdempotentCommandResponse(actorKey,commandId,receipt);
          return {...receipt,replayed:false};
        });
      } finally {
        clearTimeout(timer);
        this.stopping.delete(intentId);
        this.inFlightAsyncStops.delete(flightKey);
      }
    })();
    this.inFlightAsyncStops.set(flightKey,work);
    return work;
  }

  /** Apply a generation-fenced reconciliation command. */
  reconcile(
    actorKey: ActorKey,
    commandId: string,
    input: ReconcileInput,
  ): ReconcileResult {
    this.validateInput(input);
    const { replayed, result } = command(this.store, actorKey, commandId, 'reconcile.execute', input, () => {
      const intent = this.pending(input);

      // Non-unlocking actions (`observe` / `request-stop`) are always permitted while reconciling
      if (input.action === 'observe' || input.action === 'request-stop') {
        let currentIntent = intent;
        let observedEvidence: ExecutionStopEvidence | null = null;

        if (input.action === 'observe') {
          observedEvidence = this.hooks.probeExecutionStopEvidence?.(currentIntent) ?? null;
          // Allow operator-verified stop confirmation during `observe` ONLY when live probe does NOT report still running
          if (input.confirmedStopEvidence && observedEvidence !== 'running') {
            observedEvidence = input.confirmedStopEvidence;
          }
        }

        if (observedEvidence && observedEvidence !== currentIntent.stopEvidence) {
          currentIntent = this.updateStopEvidence(currentIntent.intentId, observedEvidence);
        }

        return this.recordAction(actorKey, input, currentIntent);
      }

      if (input.action !== 'accept' && input.action !== 'abort' && input.action !== 'retry-clean') {
        invalid('INVALID_INPUT', `Unsupported reconcile action "${String(input.action)}"`);
      }

      // Rule C2 hard gate: FORBID unlocking or creating a replacement writer while stop state is running/unknown!
      if (intent.stopEvidence === 'running' || intent.stopEvidence === 'unknown') {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "${input.action}" is forbidden while stopEvidence is "${intent.stopEvidence}". Confirm old execution stopped before unlocking or retrying.`,
        );
      }

      const task = this.store.getTask(intent.taskId);
      const wave = task ? this.store.getWave(task.waveId) : null;
      const attempt = this.store.getAttempt(intent.attemptId);
      const intentMeta = getExecutionIntentMetadata(this.store, intent.intentId);
      if (!intentMeta) throw new ReconcileConflictError(intent.intentId, '缺少执行记录，无法确认本次任务的归属');
      const isUndispatched = !intentMeta.externallyDispatched;
      const items=task?supplements(this.store,intent,task,!isUndispatched):[];
      if (input.action==='retry-clean' && actorKey.startsWith('user:remote') && (!isUndispatched && items.length || items.some(i=>!i.automatic)))
        throw new ReconcileConflictError(intent.intentId,'请在本机核对用户补充');

      if (input.action === 'accept' && isUndispatched) {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "accept" is forbidden for undispatched execution intent "${intent.intentId}" (turn never started externally); use "retry-clean" or "abort".`,
        );
      }
      if (wave?.cancelledByUser && (input.action === 'retry-clean' || input.action === 'accept')) {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "${input.action}" is not allowed because wave "${wave.waveId}" was cancelled by user; use "abort" to finalize cancellation.`,
        );
      }

      // Strictly guard attempt ownership, legal status, terminal tasks & revision drift BEFORE transitioning intent or releasing locks!
      if (!attempt) {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "${input.action}" is forbidden because attempt "${intent.attemptId}" no longer exists.`,
        );
      }
      if (attempt.taskId !== intent.taskId) {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "${input.action}" is forbidden because attempt "${attempt.attemptId}" belongs to task "${attempt.taskId}", not intent task "${intent.taskId}".`,
        );
      }
      if (input.action === 'retry-clean' || input.action === 'accept') {
        if (!task) {
          throw new ReconcileConflictError(
            intent.intentId,
            `Action "${input.action}" is forbidden because task "${intent.taskId}" no longer exists.`,
          );
        }
        if (TERMINAL_TASK_STATUSES.has(task.status)) {
          throw new ReconcileConflictError(
            intent.intentId,
            `Action "${input.action}" is forbidden because task "${task.taskId}" is already in terminal status "${task.status}"; use "abort" to finalize reconciliation.`,
          );
        }
        if (task.revision !== attempt.taskRevision) {
          throw new ReconcileConflictError(
            intent.intentId,
            `Action "${input.action}" is forbidden because task "${task.taskId}" revision (${task.revision}) does not match attempt "${attempt.attemptId}" revision (${attempt.taskRevision}).`,
          );
        }
        if (!RECONCILABLE_ATTEMPT_STATUSES.has(attempt.status)) {
          throw new ReconcileConflictError(
            intent.intentId,
            `Action "${input.action}" is forbidden because attempt "${attempt.attemptId}" is in non-reconcilable status "${attempt.status}".`,
          );
        }
      } else if (!task || attempt.status === 'succeeded' || task.status === 'succeeded' ||
          (task.revision !== attempt.taskRevision && task.status !== 'cancelled')) {
        throw new ReconcileConflictError(
          intent.intentId,
          `Cannot abort a completed or stale attempt "${attempt.attemptId}" for task "${intent.taskId}".`,
        );
      }

      const boundResumeIds = intentMeta.resumeIntentIds;
      const verifiedBoundResumes: Array<{ readonly intentId: string; readonly leaseOwner: string }> = [];
      if ((isUndispatched || input.action === 'abort') && task) {
        if (input.action === 'retry-clean' && task.status !== 'needs_reconciliation') {
          throw new ReconcileConflictError(
            intent.intentId,
            `Action "retry-clean" for undispatched intent "${intent.intentId}" requires task "${task.taskId}" to be in status "needs_reconciliation", got "${task.status}".`,
          );
        }
        if (boundResumeIds.length > 0) {
          if (!intentMeta.leaseId) {
            throw new ReconcileConflictError(
              intent.intentId,
              `Intent "${intent.intentId}" references ResumeIntent(s) [${boundResumeIds.join(', ')}] without a recorded leaseId.`,
            );
          }
          for (const riId of boundResumeIds) {
            const bound = this.store.getResumeIntent(riId);
            const boundLeaseOwner = bound ? this.store.getResumeIntentLeaseOwner(bound.intentId) : null;
            if (
              !bound ||
              bound.status !== 'claimed' ||
              bound.taskId !== intent.taskId ||
              bound.taskRevision !== attempt.taskRevision ||
              boundLeaseOwner !== intentMeta.leaseId
            ) {
              throw new ReconcileConflictError(
                intent.intentId,
                `Bound ResumeIntent "${riId}" is not claimed by lease "${intentMeta.leaseId}" for task "${intent.taskId}" at revision ${attempt.taskRevision}.`,
              );
            }
            const wg = this.store.getWaitGroup(bound.waitGroupId);
            if (
              !wg ||
              wg.taskId !== intent.taskId ||
              wg.taskRevision !== bound.taskRevision ||
              !wg.originTurnEnded ||
              wg.status !== 'satisfied'
            ) {
              throw new ReconcileConflictError(
                intent.intentId,
                `WaitGroup "${bound.waitGroupId}" for bound ResumeIntent "${bound.intentId}" is not satisfied with ended origin turn for task "${intent.taskId}" at revision ${bound.taskRevision}.`,
              );
            }
            verifiedBoundResumes.push({ intentId: bound.intentId, leaseOwner: intentMeta.leaseId });
          }
        }
      }

      // Atomic conditional SQLite update on (intentId, status='needs_reconciliation', writeGeneration)
      const won = this.store.transitionReconcilingIntent(intent.intentId, intent.writeGeneration, 'reconciled');
      if (!won) {
        throw new ReconcileConflictError(intent.intentId, 'Concurrent reconciliation already finalized this intent');
      }

      // Generation-fenced lock release: stale writeGeneration can NEVER release a newer writer's lock
      const held=intent.targetDir && this.store.getDirectoryLock(intent.targetDir,intent.writeGeneration);
      const lockReleased=!!(intent.targetDir && held && held.status==='reconciliation_protected' &&
        held.attemptId===intent.attemptId && this.lockManager.release(intent.targetDir,intent.writeGeneration,{intentId:intent.intentId}));
      if (intent.targetDir && !lockReleased) throw new ReconcileConflictError(intent.intentId,'写锁缺失或归属已变化');

      const { action } = input;
      const { intentId, taskId, attemptId, writeGeneration } = intent;
      let resultingTaskStatus: string = task?.status ?? 'failed';
      if (task) {
        const retry = action === 'retry-clean';
        const abortStatus: StoredTask['status'] =
          task.status === 'cancelled' || wave?.cancelledByUser ? 'cancelled' : 'failed';

        this.store.updateAttemptStatus(
          attemptId,
          retry ? 'cancelled' : action === 'accept' ? 'succeeded' : abortStatus === 'cancelled' ? 'cancelled' : 'failed',
        );

        if (retry) {
          // Reserve manually decided entries before requeueing the clean subset.
          // Any later failure (including a stale resume lease) rolls this back.
          resolveLimits(this.store,{...task,revision:task.revision+(isUndispatched?0:1)},items,input.decisions);
          if (intent.stopEvidence === 'stopped_clean' || isUndispatched) {
            this.store.clearUserInputsDeliveredForAttempt(attemptId);
            this.store.requeueInboxDeliveriesForAttempt(attemptId);
          }
          if (isUndispatched) {
            const prev = intentMeta.previousTaskStatus;
            const restoredStatus: StoredTask['status'] =
              prev && prev !== 'running' && prev !== 'needs_reconciliation' && !TERMINAL_TASK_STATUSES.has(prev)
                ? prev
                : 'ready';
            // Preserve exact task.revision so bound and sibling same-revision queued ResumeIntents are NOT cancelled!
            const updatedTask = this.store.updateTask(taskId, { status: restoredStatus, bumpRevision: false });
            resultingTaskStatus = updatedTask.status;
            for (const { intentId: riId, leaseOwner } of verifiedBoundResumes) {
              if (!this.store.requeueResumeIntent(riId, leaseOwner)) {
                throw new ReconcileConflictError(intentId, 'Failed to requeue bound ResumeIntent ' + riId);
              }
            }
          } else {
            const updatedTask = this.store.updateTask(taskId, { status: 'ready', bumpRevision: true });
            resultingTaskStatus = updatedTask.status;
          }
        } else if (action === 'accept') {
          this.store.confirmInboxDeliveriesForAttempt(attemptId);
          const updatedTask = this.store.updateTask(taskId, { status: 'awaiting_review', bumpRevision: false });
          resultingTaskStatus = updatedTask.status;
        } else {
          // action === 'abort'
          if (isUndispatched) {
            this.store.clearUserInputsDeliveredForAttempt(attemptId);
            this.store.requeueInboxDeliveriesForAttempt(attemptId);
          } else {
            this.store.markInboxDeliveriesUnknownForAttempt(attemptId, 'Execution aborted during reconciliation');
          }
          for (const { intentId: riId, leaseOwner } of verifiedBoundResumes) {
            if (!this.store.cancelResumeIntent(riId, leaseOwner)) {
              throw new ReconcileConflictError(intentId, 'Failed to cancel bound ResumeIntent ' + riId);
            }
          }
          if (task.status === 'cancelled') {
            resultingTaskStatus = 'cancelled';
          } else {
            const updatedTask = this.store.updateTask(taskId, { status: abortStatus, bumpRevision: false });
            resultingTaskStatus = updatedTask.status;
          }
        }
      }

      if (task) {
        const next=this.store.getTask(taskId)!;
        if (action!=='retry-clean'&&!isUndispatched) deferLimits(this.store,next,items);
        if ((action==='retry-clean'||action==='accept') && userPaused(this.store,task)) {
          this.store.setSetting('userPaused:'+taskId,true);
          this.store.updateTask(taskId,{status:'paused',prePauseStatus:next.status,pausedAt:task.pausedAt});
          resultingTaskStatus='paused';
        }
      }
      setExecutionIntentMetadata(this.store, intentId, undefined);
      const receipt = { action, lockReleased, resultingTaskStatus };
      this.store.appendEvent(RECONCILIATION_COMPLETED_EVENT, { intentId, taskId, attemptId, actorKey, writeGeneration, ...receipt });
      const finalized = this.store.getExecutionIntent(intentId)!;
      this.store.onAfterCommit(() => this.hooks.onReconciled?.(finalized));
      return { intent: finalized, ...receipt };
    });

    return { replayed, ...result };
  }
}
