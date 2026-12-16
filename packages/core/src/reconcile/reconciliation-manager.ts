import { command } from '../store/command.js';
import { invalid, required, fields } from '../support.js';
import {
  ConfirmedStopEvidenceSchema,
  ReconcileActionSchema,
  type ActorKey,
  type ExecutionIntent,
  type ExecutionStopEvidence,
  type ReconcileAction,
  type ResumeIntent,
} from '@agora/protocol';
import { ReconcileConflictError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';

const TERMINAL_TASK_STATUSES = new Set<StoredTask['status']>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'budget_exhausted',
  'superseded_by_quorum',
]);

const RECONCILABLE_ATTEMPT_STATUSES = new Set(['needs_reconciliation', 'running', 'cancelling']);

export const RECONCILIATION_COMPLETED_EVENT = 'reconciliation.completed' as const;
export const LEGACY_RECONCILIATION_RESOLVED_EVENT = 'reconciliation.resolved' as const;

export interface ExecutionIntentMetadata {
  readonly externallyDispatched: boolean;
  readonly resumeIntentId: string | null;
  readonly resumeIntentIds?: readonly string[];
  readonly leaseId: string | null;
  readonly previousTaskStatus: StoredTask['status'] | null;
}

export function getBoundResumeIntentIds(meta: ExecutionIntentMetadata | null | undefined): string[] {
  if (!meta) return [];
  const ids = new Set<string>();
  if (meta.resumeIntentId) ids.add(meta.resumeIntentId);
  for (const id of meta.resumeIntentIds ?? []) {
    if (id) ids.add(id);
  }
  return [...ids];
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

export function isReconciliationCompletedEvent(eventType: string): boolean {
  return eventType === RECONCILIATION_COMPLETED_EVENT || eventType === LEGACY_RECONCILIATION_RESOLVED_EVENT;
}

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
      const attempt = this.store.getAttempt(intent.attemptId);
      const task = this.store.getTask(intent.taskId);
      if (!attempt || !task || attempt.taskId !== intent.taskId || attempt.taskRevision !== task.revision ||
          !RECONCILABLE_ATTEMPT_STATUSES.has(attempt.status) || TERMINAL_TASK_STATUSES.has(task.status)) {
        throw new ReconcileConflictError(
          intentId,
          `Intent "${intentId}" does not reference a live attempt for the current revision of task "${intent.taskId}"`,
        );
      }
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
      if (task.status !== 'needs_reconciliation') {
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
      const turnRow = attempt ? this.store.getTurnRecord(attempt.turnId) : null;
      const intentMeta = getExecutionIntentMetadata(this.store, intent.intentId);
      // Authoritatively use per-intent persisted metadata when present; fall back to column/turn inspection only for legacy intents.
      const isUndispatched = intentMeta
        ? !intentMeta.externallyDispatched
        : !intent.nativeSessionId && !intent.connectionInstanceId && !turnRow;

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

      const boundResumeIds = getBoundResumeIntentIds(intentMeta);
      const verifiedBoundResumes: Array<{ readonly intentId: string; readonly leaseOwner: string }> = [];
      let legacyUndispatchedResumes: ResumeIntent[] = [];
      if ((isUndispatched || input.action === 'abort') && task) {
        if (input.action === 'retry-clean' && task.status !== 'needs_reconciliation') {
          throw new ReconcileConflictError(
            intent.intentId,
            `Action "retry-clean" for undispatched intent "${intent.intentId}" requires task "${task.taskId}" to be in status "needs_reconciliation", got "${task.status}".`,
          );
        }
        if (boundResumeIds.length > 0) {
          if (!intentMeta?.leaseId) {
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
        } else if (!intentMeta && input.action === 'retry-clean') {
          const legacyClaimed = this.store
            .listResumeIntents('claimed')
            .filter((ri) => ri.taskId === intent.taskId && ri.taskRevision === task.revision);
          for (const ri of legacyClaimed) {
            const wg = this.store.getWaitGroup(ri.waitGroupId);
            if (
              !wg ||
              wg.taskId !== intent.taskId ||
              wg.taskRevision !== ri.taskRevision ||
              !wg.originTurnEnded ||
              wg.status !== 'satisfied'
            ) {
              throw new ReconcileConflictError(
                intent.intentId,
                `WaitGroup "${ri.waitGroupId}" for legacy claimed ResumeIntent "${ri.intentId}" is not satisfied with ended origin turn.`,
              );
            }
          }
          legacyUndispatchedResumes = legacyClaimed;
        }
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
      if (task) {
        const retry = action === 'retry-clean';
        const abortStatus: StoredTask['status'] =
          task.status === 'cancelled' || wave?.cancelledByUser ? 'cancelled' : 'failed';

        this.store.updateAttemptStatus(
          attemptId,
          retry ? 'cancelled' : action === 'accept' ? 'succeeded' : abortStatus === 'cancelled' ? 'cancelled' : 'failed',
        );

        if (retry) {
          if (intent.stopEvidence === 'stopped_clean' || isUndispatched) {
            this.store.clearUserInputsDeliveredForAttempt(attemptId);
            this.store.requeueInboxDeliveriesForAttempt(attemptId);
          }
          if (isUndispatched) {
            const prev = intentMeta?.previousTaskStatus;
            const restoredStatus: StoredTask['status'] =
              prev && prev !== 'running' && prev !== 'needs_reconciliation' && !TERMINAL_TASK_STATUSES.has(prev)
                ? prev
                : 'ready';
            // Preserve exact task.revision so bound and sibling same-revision queued ResumeIntents are NOT cancelled!
            const updatedTask = this.store.updateTask(taskId, { status: restoredStatus, bumpRevision: false });
            resultingTaskStatus = updatedTask.status;
            if (verifiedBoundResumes.length > 0) {
              for (const boundResume of verifiedBoundResumes) {
                const requeued = this.store.requeueResumeIntent(boundResume.intentId, boundResume.leaseOwner);
                if (!requeued) {
                  throw new ReconcileConflictError(
                    intentId,
                    `Failed to requeue bound ResumeIntent "${boundResume.intentId}" for leaseOwner "${boundResume.leaseOwner}".`,
                  );
                }
              }
            } else {
              for (const ri of legacyUndispatchedResumes) {
                const requeued = this.store.requeueResumeIntent(ri.intentId);
                if (!requeued) {
                  throw new ReconcileConflictError(intentId, `Failed to requeue legacy ResumeIntent "${ri.intentId}".`);
                }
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
          if (intentMeta) {
            for (const { intentId: riId, leaseOwner } of verifiedBoundResumes) {
              if (!this.store.cancelResumeIntent(riId, leaseOwner)) {
                throw new ReconcileConflictError(intentId, `Failed to cancel bound ResumeIntent "${riId}".`);
              }
            }
          } else {
            const legacyClaimed = this.store
              .listResumeIntents('claimed')
              .filter((ri) => ri.taskId === taskId && ri.taskRevision === attempt.taskRevision);
            for (const ri of legacyClaimed) {
              this.store.cancelClaimedResumeIntent(ri.intentId);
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

      setExecutionIntentMetadata(this.store, intentId, undefined);
      const receipt = { action, lockReleased, resultingTaskStatus };
      this.store.appendEvent(RECONCILIATION_COMPLETED_EVENT, { intentId, taskId, actorKey, writeGeneration, ...receipt });
      const finalized = this.store.getExecutionIntent(intentId)!;
      this.store.onAfterCommit(() => this.hooks.onReconciled?.(finalized));
      return { intent: finalized, ...receipt };
    });

    return { replayed, ...result };
  }
}
