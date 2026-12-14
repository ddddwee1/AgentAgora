import type {
  ActorKey,
  ExecutionIntent,
  ExecutionStopEvidence,
  ReconcileAction,
} from '@agora/protocol';
import { EntityNotFoundError, ReconcileConflictError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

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

/**
 * ReconciliationManager — Implements Rev 2.2 / Rev 2.3 §4.3 Rule C2:
 *  - Strictly gates allowed reconciliation actions on `stopEvidence`:
 *      - `running` / `unknown`: ONLY `observe` or `request-stop` allowed; FORBIDS unlock or replacement writer!
 *      - `stopped_complete` / `stopped_clean` / `stopped_partial`: allows `accept | abort | retry-clean`
 *  - Atomic conditional SQLite transition on `(intentId, status='needs_reconciliation', writeGeneration)`:
 *      - Competing terminals with different `commandId` -> ONLY first wins; loser gets `409 RECONCILE_CONFLICT`
 *      - Same `commandId` retry replays original receipt
 *      - Old `writeGeneration` can NEVER release a newer writer's directory lock!
 */
export class ReconciliationManager {
  private readonly store: WorkspaceStateStore;
  private readonly lockManager: DirectoryWriteLockManager;
  private readonly inFlightAsyncStops = new Map<string, Promise<ReconcileResult>>();
  private hooks: ReconciliationHooks = {};

  constructor(store: WorkspaceStateStore, lockManager: DirectoryWriteLockManager, hooks?: ReconciliationHooks) {
    this.store = store;
    this.lockManager = lockManager;
    if (hooks) this.hooks = hooks;
  }

  setHooks(hooks: ReconciliationHooks): void {
    this.hooks = hooks;
  }

  /** Transitions an uncertain execution intent into `needs_reconciliation` and protects its directory lock. */
  markNeedsReconciliation(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    return this.store.transaction(() => {
      const intent = this.store.getExecutionIntent(intentId);
      if (!intent) throw new EntityNotFoundError('ExecutionIntent', intentId);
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
        taskId: intent.taskId,
        attemptId: intent.attemptId,
        targetDir: intent.targetDir,
        writeGeneration: intent.writeGeneration,
        stopEvidence,
      });
      return updated;
    });
  }

  /** Updates stop evidence once process exit/inspection confirms the old execution has stopped. */
  updateStopEvidence(intentId: string, stopEvidence: ExecutionStopEvidence): ExecutionIntent {
    const intent = this.store.getExecutionIntent(intentId);
    if (!intent) throw new EntityNotFoundError('ExecutionIntent', intentId);
    const updated = this.store.updateExecutionIntent(intentId, { stopEvidence });
    this.store.appendEvent('reconciliation.evidence_updated', { intentId, stopEvidence });
    if (stopEvidence === 'stopped_clean' || stopEvidence === 'stopped_partial' || stopEvidence === 'stopped_complete') {
      this.hooks.onStopConfirmed?.(updated);
    }
    return updated;
  }

  /**
   * Async reconciliation command wrapper (used by Daemon RPC):
   * For `request-stop`, awaits real async teardown (`closeSession` / process exit) OUTSIDE any SQLite write lock,
   * keeping `stopEvidence = 'unknown'` and `reconciliation_protected` until teardown ACTUALLY confirms stopped!
   */
  async reconcileAsync(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly intentId: string;
      readonly action: ReconcileAction;
      readonly expectedWriteGeneration?: number;
      readonly confirmedStopEvidence?: Exclude<ExecutionStopEvidence, 'running' | 'unknown'>;
      readonly note?: string;
    },
  ): Promise<ReconcileResult> {
    if (input.action !== 'request-stop' || !this.hooks.requestExecutionStopAsync) {
      return this.reconcile(actorKey, commandId, input);
    }

    // Validate intent & record request-stop action first without fabricating stop evidence
    const precheck = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'reconcile.execute',
      payload: input,
      handler: () => {
        const intent = this.store.getExecutionIntent(input.intentId);
        if (!intent) throw new EntityNotFoundError('ExecutionIntent', input.intentId);
        if (intent.status !== 'needs_reconciliation') {
          throw new ReconcileConflictError(
            intent.intentId,
            `Intent is in status "${intent.status}", expected "needs_reconciliation"`,
          );
        }
        if (
          input.expectedWriteGeneration !== undefined &&
          input.expectedWriteGeneration !== intent.writeGeneration
        ) {
          throw new ReconcileConflictError(
            intent.intentId,
            `Stale writeGeneration ${input.expectedWriteGeneration} (current intent writeGeneration is ${intent.writeGeneration})`,
          );
        }
        this.store.appendEvent('reconciliation.action_recorded', {
          intentId: intent.intentId,
          action: 'request-stop',
          actorKey,
          stopEvidence: intent.stopEvidence,
          note: input.note ?? null,
        });
        const task = this.store.getTask(intent.taskId);
        return {
          intent,
          action: 'request-stop' as const,
          lockReleased: false,
          resultingTaskStatus: task?.status ?? 'needs_reconciliation',
        };
      },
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

      const latestTask = this.store.getTask(latestIntent.taskId);
      const finalReceipt = {
        intent: latestIntent,
        action: 'request-stop' as const,
        lockReleased: false,
        resultingTaskStatus: latestTask?.status ?? precheck.result.resultingTaskStatus,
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

  /**
   * Executes a reconciliation command (`agora reconcile <intentId> --action <...>`).
   */
  reconcile(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly intentId: string;
      readonly action: ReconcileAction;
      readonly expectedWriteGeneration?: number;
      readonly confirmedStopEvidence?: Exclude<ExecutionStopEvidence, 'running' | 'unknown'>;
      readonly note?: string;
    },
  ): ReconcileResult {
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'reconcile.execute',
      payload: input,
      handler: () => {
        const intent = this.store.getExecutionIntent(input.intentId);
        if (!intent) throw new EntityNotFoundError('ExecutionIntent', input.intentId);

        if (intent.status !== 'needs_reconciliation') {
          throw new ReconcileConflictError(
            intent.intentId,
            `Intent is in status "${intent.status}", expected "needs_reconciliation"`,
          );
        }

        if (
          input.expectedWriteGeneration !== undefined &&
          input.expectedWriteGeneration !== intent.writeGeneration
        ) {
          throw new ReconcileConflictError(
            intent.intentId,
            `Stale writeGeneration ${input.expectedWriteGeneration} (current intent writeGeneration is ${intent.writeGeneration})`,
          );
        }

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

          this.store.appendEvent('reconciliation.action_recorded', {
            intentId: currentIntent.intentId,
            action: input.action,
            actorKey,
            stopEvidence: currentIntent.stopEvidence,
            note: input.note ?? null,
          });
          const task = this.store.getTask(currentIntent.taskId);
          return {
            intent: currentIntent,
            action: input.action,
            lockReleased: false,
            resultingTaskStatus: task?.status ?? 'needs_reconciliation',
          };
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

        let resultingTaskStatus: string = task?.status ?? 'failed';

        if (task) {
          if (input.action === 'accept') {
            this.store.updateAttemptStatus(intent.attemptId, 'succeeded');
            const updatedTask = this.store.updateTask(task.taskId, { status: 'awaiting_review' });
            resultingTaskStatus = updatedTask.status;
          } else if (input.action === 'abort') {
            this.store.updateAttemptStatus(intent.attemptId, wave?.cancelledByUser ? 'cancelled' : 'failed');
            const updatedTask = this.store.updateTask(task.taskId, {
              status: wave?.cancelledByUser ? 'cancelled' : 'failed',
            });
            resultingTaskStatus = updatedTask.status;
          } else if (input.action === 'retry-clean') {
            this.store.updateAttemptStatus(intent.attemptId, 'cancelled');
            // If provably never reached external engine (`stopped_clean`), release any human answer bound to this attempt!
            if (intent.stopEvidence === 'stopped_clean') {
              this.store.clearUserInputsDeliveredForAttempt(intent.attemptId);
            }
            const updatedTask = this.store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
            resultingTaskStatus = updatedTask.status;
          }
        }

        this.store.appendEvent('reconciliation.completed', {
          intentId: intent.intentId,
          taskId: intent.taskId,
          action: input.action,
          actorKey,
          writeGeneration: intent.writeGeneration,
          lockReleased,
          resultingTaskStatus,
        });

        const finalizedIntent = this.store.getExecutionIntent(intent.intentId)!;
        this.store.onAfterCommit(() => this.hooks.onReconciled?.(finalizedIntent));

        return {
          intent: finalizedIntent,
          action: input.action,
          lockReleased,
          resultingTaskStatus,
        };
      },
    });

    return { replayed, ...result };
  }
}
