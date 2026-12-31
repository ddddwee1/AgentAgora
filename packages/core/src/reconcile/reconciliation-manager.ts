import type { ActorKey, ExecutionIntent, ExecutionStopEvidence } from '@agora/protocol';
import { logFailure } from '@agora/protocol';
import { ReconcileConflictError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import { checkpoint, parkCheckpoint } from '../runtime/checkpoints.js';
import { groupAlive, reconcileJobs, taskJobs } from '../runtime/jobs.js';
import { requestStopReview } from '../runtime/stop-review.js';
import { userPaused } from '../runtime/goal-control.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, fields, required } from '../support.js';

const OVER = new Set<StoredTask['status']>(['succeeded', 'failed', 'cancelled', 'timed_out']);
const OPEN_ATTEMPT = new Set(['needs_reconciliation', 'running', 'cancelling']);
const stopped = (evidence: ExecutionStopEvidence) => evidence.startsWith('stopped_');

export const RECONCILIATION_COMPLETED_EVENT = 'reconciliation.completed' as const;

export interface ExecutionIntentMetadata {
  readonly externallyDispatched: boolean;
  readonly processGroupId?: number;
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
  readonly onSettled?: (intent: ExecutionIntent, automatic: boolean) => void;
  readonly busy?: (intent: ExecutionIntent) => boolean;
  readonly onStarted?:()=>void;
  readonly ownsExecution?: (intent:ExecutionIntent) => boolean;
}

type Check = 'stopped' | 'waiting' | 'unverified' | 'changed';

/** An interrupted execution keeps its resources until its engine and jobs have stopped. */
export class ReconciliationManager {
  private enabled = false;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly checks = new Map<string, Promise<Check>>();
  private readonly probes = new Map<string, Promise<ExecutionStopEvidence | null>>();

  constructor(private readonly store: WorkspaceStateStore, private readonly lockManager: DirectoryWriteLockManager,
    private readonly hooks: ReconciliationHooks = {}) {}

  /** Start after the daemon is listening, including after an upgrade. */
  start() {
    this.enabled = true;
    this.hooks.onStarted?.();
    for (const intent of this.store.listExecutionIntents({status:'needs_reconciliation'})) this.schedule(intent.intentId);
  }

  pause() {
    this.enabled = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  get busy() { return this.checks.size > 0; }
  get active() { return this.enabled; }

  canVerify(intent:ExecutionIntent) {
    if (!this.enabled) return false;
    if (taskJobs(this.store,intent.taskId).some(j=>j.attemptId===intent.attemptId && j.status!=='exited' && (j.external || !j.pid))) return false;
    return stopped(intent.stopEvidence) || !!this.hooks.ownsExecution?.(intent) ||
      !!this.store.getSetting('jobWait:'+intent.attemptId) ||
      !!this.store.getSetting<ExecutionIntentMetadata>(metaKey(intent.intentId))?.processGroupId;
  }

  async stopChecking() {
    this.pause();
    await Promise.allSettled(this.checks.values());
  }

  private schedule(id:string, delay?:number) {
    if (!this.enabled || this.timers.has(id)) return;
    // Back off repeated losses on the same task as well as inconclusive probes.
    if (delay===undefined) {
      const taskId=this.store.getExecutionIntent(id)?.taskId;
      let failures=0;
      if (taskId) for (const intent of this.store.listExecutionIntents({taskId}).reverse()) {
        if (intent.intentId===id) continue;
        if (intent.status!=='reconciled' || intent.stopEvidence!=='stopped_partial') break;
        if (++failures===6) break;
      }
      delay=Math.min(30_000,500 * 2**failures);
    }
    const timer = setTimeout(async () => {
      this.timers.delete(id);
      try {
        const state = await this.check(id);
        if (state==='stopped' || state==='changed') return;
      } catch (error) {
        logFailure('reconcile','自动核验中断执行失败，稍后重试')(error);
      }
      this.schedule(id, Math.min(30_000, delay * 2));
    }, delay).unref();
    this.timers.set(id,timer);
  }

  /** Chief and the background timer use exactly the same evidence and share a concurrent check. */
  check(id:string):Promise<Check> {
    const previous = this.checks.get(id);
    if (previous) return previous;
    const pending = this.verify(id).finally(() => this.checks.delete(id));
    this.checks.set(id, pending);
    return pending;
  }

  private async verify(id:string):Promise<Check> {
    const { store } = this;
    const intent = store.getExecutionIntent(id);
    if (intent?.status !== 'needs_reconciliation') return 'changed';
    if (this.hooks.busy?.(intent)) return 'waiting';
    const managed=this.enabled;
    const evidence = stopped(intent.stopEvidence) ? intent.stopEvidence : await this.stop(intent);
    if (managed && !this.enabled) return 'waiting';
    const latest = store.getExecutionIntent(id);
    if (latest?.status !== 'needs_reconciliation' || latest.writeGeneration !== intent.writeGeneration ||
        latest.attemptId !== intent.attemptId) return 'changed';
    if (evidence==='running' || this.hooks.busy?.(latest)) return 'waiting';
    // A missing connection after a restart proves nothing. A known engine group
    // with no survivors, or a turn already ended before waiting on jobs, does.
    const group = store.getSetting<ExecutionIntentMetadata>(metaKey(id))?.processGroupId;
    const jobs = taskJobs(store, latest.taskId).filter(j=>j.attemptId===latest.attemptId && j.status!=='exited');
    if (jobs.some(j=>j.pid && groupAlive(j.pid))) return 'waiting';
    if (jobs.some(j=>j.external || !j.pid) ||
        (!(evidence && stopped(evidence)) && !group && !store.getSetting('jobWait:'+latest.attemptId))) return 'unverified';
    return store.transaction(() => {
      const confirmed = store.updateExecutionIntent(id, {stopEvidence:evidence && stopped(evidence) ? evidence : 'stopped_partial'});
      this.settle(confirmed,null,true);
      return 'stopped' as const;
    });
  }

  /** Protect only this attempt. A verdict already reached by its task stays in force. */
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
        this.store.updateTask(task.taskId, { status: attempt.status==='cancelling' ? 'cancelled' : 'needs_reconciliation' });
      this.store.appendEvent('reconciliation.required', {
        intentId, ...fields(intent, 'taskId', 'attemptId', 'targetDir', 'writeGeneration'), stopEvidence,
      });
      this.store.onAfterCommit(() => this.schedule(intentId));
      return updated;
    });
  }

  /** What the Daemon finds of its last run. A turn that had not reached its engine just starts again. */
  recover(intent: ExecutionIntent): void {
    if (intent.status !== 'pending_dispatch') return void this.markNeedsReconciliation(intent.intentId, 'unknown');
    this.store.transaction(() => this.settle(this.markNeedsReconciliation(intent.intentId, 'stopped_clean'), null));
  }

  /** A human can attest to an unobservable external stop, never override a known live process. */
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
      if (evidence === 'running') conflict('STILL_RUNNING', '旧执行仍在运行，系统会自动复查');
      if (!open().some(i=>i.intentId===intent.intentId)) conflict('STALE_CONFIRMATION','执行已核验，请刷新任务');
      store.updateExecutionIntent(intent.intentId, { stopEvidence: evidence && stopped(evidence) ? evidence : 'stopped_partial' });
    }
    return store.executeIdempotentCommand({ ...receipt, handler: () => {
      // The stop probe is asynchronous. A newer interruption needs a fresh confirmation.
      const intents = open();
      if (!intents.length || pending.length!==intents.length || pending.some(i=>!intents.some(j=>i.intentId===j.intentId)))
        conflict('STALE_CONFIRMATION','待确认的执行已变化，请刷新任务');
      if (hold && !OVER.has(store.getTask(taskId)!.status)) {
        store.setSetting('userPaused:'+taskId,true);
        store.setSetting('pausedBy:'+taskId,actorKey);
      }
      for (const intent of intents) this.settle(intent, actorKey);
      return { taskId, status: store.getTask(taskId)!.status };
    } }).result;
  }

  /** An engine that is there but does not confirm its end in time counts as running. */
  private stop(intent: ExecutionIntent) {
    const id = intent.intentId;
    const previous = this.probes.get(id);
    if (previous) return previous;
    const probe = this.probe(intent).finally(()=>this.probes.delete(id));
    this.probes.set(id,probe);
    return probe;
  }

  private async probe(intent: ExecutionIntent): Promise<ExecutionStopEvidence | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([this.hooks.stop?.(intent) ?? null,
        new Promise<'running'>(resolve => { timer = setTimeout(() => resolve('running'), this.hooks.stopTimeoutMs ?? 10_000); })]);
      const group = this.store.getSetting<ExecutionIntentMetadata>(metaKey(intent.intentId))?.processGroupId;
      // A completed engine may stay resident while a registered job is being awaited.
      return group && !this.store.getSetting('jobWait:'+intent.attemptId) && groupAlive(group) ? 'running' : result;
    } catch (error) {
      logFailure('reconcile', '没能确认执行已停止')(error);
      return 'running';
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lets go of the directory. The task goes on, unless it was cancelled, finished or started again in the meantime. */
  private settle(intent: ExecutionIntent, actorKey: ActorKey | null, automatic=false): void {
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
    const turn = store.getTurnRecord(attempt.turnId);
    if (turn?.terminalStatus==='running') store.upsertTurnRecord({...turn,terminalStatus:'unknown',endedAt:store.now()});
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
    // A stop receipt never authorizes a second execution. Persist the decision
    // together with the stop so no scheduler or restart can run ahead of Chief.
    const settledTask=store.getTask(taskId)!;
    if (automatic && again && sent && !userPaused(store,task) &&
        ['ready','waiting_dependency','paused'].includes(settledTask.status))
      requestStopReview(store,settledTask,intent);
    setExecutionIntentMetadata(store, intentId, undefined);
    store.appendEvent(RECONCILIATION_COMPLETED_EVENT, { intentId, taskId, attemptId, actorKey, writeGeneration,
      again, ...(automatic && {automatic}), resultingTaskStatus: store.getTask(taskId)!.status });
    const settled = store.getExecutionIntent(intentId)!;
    store.onAfterCommit(() => {
      clearTimeout(this.timers.get(intentId));
      this.timers.delete(intentId);
      this.hooks.onSettled?.(settled,automatic);
    });
  }
}
