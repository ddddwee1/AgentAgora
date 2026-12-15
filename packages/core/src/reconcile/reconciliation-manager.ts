import { command } from '../store/command.js';
import { required, fields } from '../support.js';
import type { ActorKey, ExecutionIntent, ExecutionStopEvidence, ReconcileAction } from '@agora/protocol';
import { ReconcileConflictError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

interface ReconcileInput {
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
  readonly onStopConfirmed?: (intent: ExecutionIntent) => void;
  /** Invoked when an intent is finalized (`reconciled`), allowing reconciling capacity release. */
  readonly onReconciled?: (intent: ExecutionIntent) => void;
}

/** Unknown outcomes retain the write lock. Only confirmed stops can release capacity or permit an operator verdict. */
export class ReconciliationManager {
  private readonly inFlightAsyncStops = new Map<string, Promise<ReconcileResult>>();
  private hooks: ReconciliationHooks = {};

  constructor(private readonly store: WorkspaceStateStore, private readonly lockManager: DirectoryWriteLockManager,
    hooks?: ReconciliationHooks) {
    if (hooks) this.hooks = hooks;
  }

  setHooks(hooks: ReconciliationHooks): void {
    this.hooks = hooks;
  }

  /** Transitions an uncertain execution intent into `needs_reconciliation` and protects its directory lock. */
  markNeedsReconciliation(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    return this.store.transaction(() => {
      const intent = required(this.store.getExecutionIntent(intentId), 'ExecutionIntent', intentId);
      const updated = this.store.updateExecutionIntent(intentId, {
        status: 'needs_reconciliation',
        stopEvidence,
      });
      if (intent.targetDir) {
        this.lockManager.markReconciliationProtected(intent.targetDir, intent.writeGeneration);
      }
      const attempt = this.store.getAttempt(intent.attemptId);
      if (attempt && attempt.status !== 'needs_reconciliation') {
        this.store.updateAttemptStatus(attempt.attemptId, 'needs_reconciliation');
      }
      const task = this.store.getTask(intent.taskId);
      if (task && task.status !== 'needs_reconciliation') {
        this.store.updateTask(task.taskId, { status: 'needs_reconciliation' });
      }
      this.store.appendEvent('reconciliation.required', {
        intentId,
        ...fields(intent, 'taskId', 'attemptId', 'targetDir', 'writeGeneration'),
        stopEvidence,
      });
      return updated;
    });
  }

  /** Updates stop evidence once process exit/inspection confirms the old execution has stopped. */
  updateStopEvidence(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    const updated = this.store.updateExecutionIntent(intentId, { stopEvidence });
    this.store.appendEvent('reconciliation.evidence_updated', { intentId, stopEvidence });
    if (stopEvidence === 'stopped_clean' || stopEvidence === 'stopped_partial' || stopEvidence === 'stopped_complete') {
      this.hooks.onStopConfirmed?.(updated);
    }
    return updated;
  }

  private pending({ intentId, expectedWriteGeneration }: ReconcileInput) {
    const intent = required(this.store.getExecutionIntent(intentId), 'ExecutionIntent', intentId);
    if (intent.status !== 'needs_reconciliation') {
      throw new ReconcileConflictError(intentId, `Intent is in status "${intent.status}", expected "needs_reconciliation"`);
    }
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

  /** Wait for the adapter stop request before committing its receipt. A request alone is not proof of a stop. */
  async reconcileAsync(
    actorKey: ActorKey,
    commandId: string,
    input: ReconcileInput,
  ): Promise<ReconcileResult> {
    if (input.action !== 'request-stop' || !this.hooks.requestExecutionStopAsync) {
      return this.reconcile(actorKey, commandId, input);
    }

    // Validate intent & record request-stop action first without fabricating stop evidence
    const precheck = command(this.store, actorKey, commandId, 'reconcile.execute', input, () => {
      return this.recordAction(actorKey, input, this.pending(input));
    });

    const flightKey = `${actorKey}:${commandId}`;
    if (precheck.replayed) {
      const inflight = this.inFlightAsyncStops.get(flightKey);
      if (inflight) {
        const settled = await inflight;
        return { ...settled, replayed: true };
      }
      return { replayed: true, ...precheck.result };
    }

    const work = (async (): Promise<ReconcileResult> => {
      // Await real runtime teardown OUTSIDE SQLite transaction so concurrent calls see `unknown` + `reconciliation_protected`!
      const confirmed = await this.hooks.requestExecutionStopAsync!(precheck.result.intent).catch(() => null);
      let latestIntent = this.store.getExecutionIntent(input.intentId) ?? precheck.result.intent;
      if (
        confirmed &&
        latestIntent.status === 'needs_reconciliation' &&
        latestIntent.writeGeneration === precheck.result.intent.writeGeneration &&
        confirmed !== latestIntent.stopEvidence
      ) {
        latestIntent = this.updateStopEvidence(latestIntent.intentId, confirmed);
      }

      const finalReceipt = {
        ...precheck.result, intent: latestIntent,
        resultingTaskStatus: this.store.getTask(latestIntent.taskId)?.status ?? precheck.result.resultingTaskStatus,
      };
      // Update cached idempotent receipt so replaying the same commandId returns the settled final stopEvidence!
      this.store.updateIdempotentCommandResponse(actorKey, commandId, finalReceipt);
      return {
        replayed: false,
        ...finalReceipt,
      };
    })();

    this.inFlightAsyncStops.set(flightKey, work);
    try {
      return await work;
    } finally {
      this.inFlightAsyncStops.delete(flightKey);
    }
  }

  /** Apply a generation-fenced reconciliation command. */
  reconcile(
    actorKey: ActorKey,
    commandId: string,
    input: ReconcileInput,
  ): ReconcileResult {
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

      // Rule C2 hard gate: FORBID unlocking or creating a replacement writer while stop state is running/unknown!
      if (intent.stopEvidence === 'running' || intent.stopEvidence === 'unknown') {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "${input.action}" is forbidden while stopEvidence is "${intent.stopEvidence}". Confirm old execution stopped before unlocking or retrying.`,
        );
      }

      const task = this.store.getTask(intent.taskId);
      const wave = task ? this.store.getWave(task.waveId) : null;
      if (wave?.cancelledByUser && (input.action === 'retry-clean' || input.action === 'accept')) {
        throw new ReconcileConflictError(
          intent.intentId,
          `Action "${input.action}" is not allowed because wave "${wave.waveId}" was cancelled by user; use "abort" to finalize cancellation.`,
        );
      }

      // Atomic conditional SQLite update on (intentId, status='needs_reconciliation', writeGeneration)
      const won = this.store.transitionReconcilingIntent(intent.intentId, intent.writeGeneration, 'reconciled');
      if (!won) {
        throw new ReconcileConflictError(intent.intentId, 'Concurrent reconciliation already finalized this intent');
      }

      // Generation-fenced lock release: stale writeGeneration can NEVER release a newer writer's lock
      const lockReleased = intent.targetDir
        ? this.lockManager.release(intent.targetDir, intent.writeGeneration)
        : false;

      const { action } = input;
      const { intentId, taskId, attemptId, writeGeneration } = intent;
      let resultingTaskStatus: string = task?.status ?? 'failed';
      if (task && ['accept', 'abort', 'retry-clean'].includes(action)) {
        const abortStatus = wave?.cancelledByUser ? 'cancelled' : 'failed';
        const retry = action === 'retry-clean';
        this.store.updateAttemptStatus(attemptId, retry ? 'cancelled' : action === 'accept' ? 'succeeded' : abortStatus);
        if (retry && intent.stopEvidence === 'stopped_clean') this.store.clearUserInputsDeliveredForAttempt(attemptId);
        const status = retry ? 'ready' : action === 'accept' ? 'awaiting_review' : abortStatus;
        resultingTaskStatus = this.store.updateTask(taskId, { status, bumpRevision: retry }).status;
      }

      const receipt = { action, lockReleased, resultingTaskStatus };
      this.store.appendEvent('reconciliation.completed', { intentId, taskId, actorKey, writeGeneration, ...receipt });
      const finalized = this.store.getExecutionIntent(intentId)!;
      this.store.onAfterCommit(() => this.hooks.onReconciled?.(finalized));
      return { intent: finalized, ...receipt };
    });

    return { replayed, ...result };
  }
}
