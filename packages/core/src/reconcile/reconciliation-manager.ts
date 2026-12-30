import type { ActorKey, ExecutionIntent, ExecutionStopEvidence } from '@agora/protocol';
import { logFailure } from '@agora/protocol';
import { ReconcileConflictError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import { checkpoint, parkCheckpoint } from '../runtime/checkpoints.js';
import { reconcileJobs } from '../runtime/jobs.js';
import { userPaused } from '../runtime/goal-control.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, fields, required } from '../support.js';

const OVER = new Set<StoredTask['status']>(['succeeded', 'failed', 'cancelled', 'timed_out']);
const OPEN_ATTEMPT = new Set(['needs_reconciliation', 'running', 'cancelling']);
const stopped = (evidence: ExecutionStopEvidence) => evidence.startsWith('stopped_');

export const RECONCILIATION_COMPLETED_EVENT = 'reconciliation.completed' as const;

export interface ExecutionIntentMetadata {
  readonly externallyDispatched: boolean;
  readonly resumeIntentIds: readonly string[];
  readonly leaseId: string | null;
  readonly previousTaskStatus: StoredTask['status'] | null;
}

const metaKey = (intentId: string) => 'executionIntentMeta:' + intentId;

export function setExecutionIntentMetadata(store: WorkspaceStateStore, intentId: string, meta: ExecutionIntentMetadata | undefined): void {
  store.setSetting(metaKey(intentId), meta);
}

export interface ReconciliationHooks {
  /** Ends what is left of an execution and says what it saw. `null` when there was nothing left to see. */
  readonly stop?: (intent: ExecutionIntent) => Promise<ExecutionStopEvidence | null>;
  readonly stopTimeoutMs?: number;
  /** The execution is settled: the slot that it kept is free, and its task may go on. */
  readonly onSettled?: (intent: ExecutionIntent) => void;
}

/**
 * A turn whose end nobody saw may still write. Its directory stays locked and its task waits until the user confirms
 * that it has stopped. The task then goes on with a new turn.
 */
export class ReconciliationManager {
  constructor(private readonly store: WorkspaceStateStore, private readonly lockManager: DirectoryWriteLockManager,
    private readonly hooks: ReconciliationHooks = {}) {}

  /**
   * Marks the end of an execution as unknown and protects the lock on its directory. The task may have been settled
   * while the turn was still running. Its verdict stays, only the execution is uncertain.
   */
  markNeedsReconciliation(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    return this.store.transaction(() => {
      const intent = required(this.store.getExecutionIntent(intentId), 'ExecutionIntent', intentId);
      const attempt = this.store.getAttempt(intent.attemptId);
      const task = this.store.getTask(intent.taskId);
      if (!attempt || !task || attempt.taskId !== intent.taskId || !OPEN_ATTEMPT.has(attempt.status))
        throw new ReconcileConflictError(intentId, `Intent "${intentId}" does not reference a live attempt of task "${intent.taskId}"`);
      if (userPaused(this.store, task)) this.store.setSetting('userPaused:' + task.taskId, true);
      const updated = this.store.updateExecutionIntent(intentId, { status: 'needs_reconciliation', stopEvidence });
      reconcileJobs(this.store,intent.taskId,intent.attemptId,'unknown');
      if (intent.targetDir) this.lockManager.markReconciliationProtected(intent.targetDir, intent.writeGeneration);
      if (attempt.status !== 'needs_reconciliation') this.store.updateAttemptStatus(attempt.attemptId, 'needs_reconciliation');
      if (attempt.taskRevision === task.revision && !OVER.has(task.status) && task.status !== 'needs_reconciliation')
        this.store.updateTask(task.taskId, { status: 'needs_reconciliation' });
      this.store.appendEvent('reconciliation.required', {
        intentId, ...fields(intent, 'taskId', 'attemptId', 'targetDir', 'writeGeneration'), stopEvidence,
      });
      return updated;
    });
  }

  /** What the Daemon finds of its last run. A turn that had not reached its engine just starts again. */
  recover(intent: ExecutionIntent): void {
    if (intent.status !== 'pending_dispatch') return void this.markNeedsReconciliation(intent.intentId, 'unknown');
    this.store.transaction(() => this.settle(this.markNeedsReconciliation(intent.intentId, 'stopped_clean'), null));
  }

  /**
   * The user says that the turns of a task are over. What can still be ended is ended first: an engine that runs on
   * keeps its write lock, whatever anybody says.
   */
  async confirmStopped(actorKey: ActorKey, commandId: string, taskId: string, hold=false,
      seen?: {revision:number; intentIds:readonly string[]}): Promise<{ readonly taskId: string; readonly status: string }> {
    const { store } = this;
    const receipt = { actorKey, commandId, commandType: 'task.confirm_stopped', payload: { taskId, hold, ...(seen && {seen}) } };
    const earlier = store.lookupIdempotentCommand<{ taskId: string; status: string }>(receipt);
    if (earlier.found) return earlier.result;
    required(store.getTask(taskId), 'Task', taskId);
    const open = () => {
      const intents = store.listExecutionIntents({ taskId, status: 'needs_reconciliation' });
      if (seen && (store.getTask(taskId)?.revision !== seen.revision || intents.length !== seen.intentIds.length ||
          intents.some(i => !seen.intentIds.includes(i.intentId))))
        conflict('STALE_CONFIRMATION', '待确认的执行已变化，请刷新任务后重新核对');
      return intents;
    };
    const pending = open();
    if (!pending.length) conflict('NOTHING_TO_CONFIRM', '这项任务没有待确认停止的执行');
    for (const intent of pending) {
      if (stopped(intent.stopEvidence)) continue;
      const evidence = await this.stop(intent);
      if (evidence === 'running') conflict('STILL_RUNNING', '旧执行仍在运行，已请求停止，写锁保留。请等它结束后再确认');
      if (seen) open();
      store.updateExecutionIntent(intent.intentId, { stopEvidence: evidence && stopped(evidence) ? evidence : 'stopped_partial' });
    }
    return store.executeIdempotentCommand({ ...receipt, handler: () => {
      // The stop probe is asynchronous. A newer interruption needs a fresh confirmation.
      const intents = open();
      if (hold && !OVER.has(store.getTask(taskId)!.status)) store.setSetting('userPaused:'+taskId,true);
      for (const intent of intents) this.settle(intent, actorKey);
      return { taskId, status: store.getTask(taskId)!.status };
    } }).result;
  }

  /** An engine that is there but does not confirm its end in time counts as running. */
  private async stop(intent: ExecutionIntent): Promise<ExecutionStopEvidence | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([this.hooks.stop?.(intent) ?? null,
        new Promise<'running'>(resolve => { timer = setTimeout(() => resolve('running'), this.hooks.stopTimeoutMs ?? 10_000); })]);
    } catch (error) {
      logFailure('reconcile', '没能确认执行已停止')(error);
      return 'running';
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lets go of the directory. The task goes on, unless it was cancelled, finished or started again in the meantime. */
  private settle(intent: ExecutionIntent, actorKey: ActorKey | null): void {
    const { store } = this;
    const { intentId, taskId, attemptId, targetDir, writeGeneration, stopEvidence } = intent;
    const task = required(store.getTask(taskId), 'Task', taskId);
    const attempt = required(store.getAttempt(attemptId), 'Attempt', attemptId);
    const meta = store.getSetting<ExecutionIntentMetadata>(metaKey(intentId));
    const sent = meta?.externallyDispatched !== false;
    const cancelled = task.status === 'cancelled' || !!store.getWave(task.waveId)?.cancelledByUser;
    const current = !cancelled && !OVER.has(task.status) && task.revision === attempt.taskRevision && OPEN_ATTEMPT.has(attempt.status);
    const point = checkpoint(store,taskId);
    const parked = current && sent && point?.attemptId===attemptId && point.revision===task.revision;
    const again = current;
    // An attempt of another task is never settled here: its deliveries and its lock are not this task's to release.
    if (attempt.taskId !== taskId || !stopped(stopEvidence) || !store.transitionReconcilingIntent(intentId, writeGeneration, 'reconciled'))
      throw new ReconcileConflictError(intentId, '执行状态已变化，请刷新后重试');
    // The generation in the release keeps this from ever freeing the directory of a later writer.
    const lock = targetDir && store.getDirectoryLock(targetDir, writeGeneration);
    if (lock && lock.attemptId === attemptId && lock.status === 'reconciliation_protected')
      this.lockManager.release(targetDir, writeGeneration, { intentId });
    if (OPEN_ATTEMPT.has(attempt.status)) store.updateAttemptStatus(attemptId, again || cancelled ? 'cancelled' : 'failed');
    // What the engine never saw is handed over again. The rest comes along as history (carriedPrompt).
    if (!sent || (again && stopEvidence === 'stopped_clean')) {
      store.clearUserInputsDeliveredForAttempt(attemptId);
      store.requeueInboxDeliveriesForAttempt(attemptId);
    } else store.markInboxDeliveriesUnknownForAttempt(attemptId, 'Execution interrupted before confirmed turn completion');

    let restart = again && sent;
    if (!sent) for (const id of meta!.resumeIntentIds) {
      if (!again) store.cancelResumeIntent(id, meta!.leaseId ?? undefined);
      else if (!meta!.leaseId || !store.requeueResumeIntent(id, meta!.leaseId)) restart = true;
    }
    reconcileJobs(store,taskId,attemptId,'exited',actorKey);
    if (parked) {
      // Coordination and progress outlive loss of the original stop receipt.
      // Only the confirmed stop above permits a pending handoff to take effect.
      parkCheckpoint(store,task,point);
    } else if (again) {
      const before = meta?.previousTaskStatus;
      const status = !restart && before && before !== 'running' && before !== 'needs_reconciliation' && !OVER.has(before) ? before : 'ready';
      const held = userPaused(store, task);
      // A task that had not started keeps its revision, and with it the results that wait for it.
      store.updateTask(taskId, { status, bumpRevision: restart });
      if (held) {
        store.setSetting('userPaused:' + taskId, true);
        store.updateTask(taskId, { status: 'paused', prePauseStatus: status, pausedAt: task.pausedAt });
      }
    } else if (cancelled && !OVER.has(task.status)) store.updateTask(taskId, { status: 'cancelled' });
    setExecutionIntentMetadata(store, intentId, undefined);
    store.appendEvent(RECONCILIATION_COMPLETED_EVENT, { intentId, taskId, attemptId, actorKey, writeGeneration,
      again, resultingTaskStatus: store.getTask(taskId)!.status });
    const settled = store.getExecutionIntent(intentId)!;
    store.onAfterCommit(() => this.hooks.onSettled?.(settled));
  }
}
