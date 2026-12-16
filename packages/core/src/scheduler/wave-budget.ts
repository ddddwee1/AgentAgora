import { required } from '../support.js';
import {
  HEADLESS_EXIT_CODES, type TaskStatus, type ModelHold, type WaveRunSummary, type WaveStatus,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { BudgetExhaustedError } from '../errors.js';
import { verifyPlanGateApproval } from '../presets/plan-approval-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { isWorktreeOperationUnsettled } from '../worktree/worktree-manager.js';
import { findPendingMergeReacceptanceForTask } from '../worktree/reacceptance.js';

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  'succeeded',
  'superseded_by_quorum',
  'failed',
  'timed_out',
  'budget_exhausted',
  'cancelled',
]);

const FAILURE_TASK_STATUSES = new Set<TaskStatus>(['failed', 'timed_out', 'budget_exhausted', 'cancelled']);

/** Count the union of active worker intervals. Human input and reconciliation take precedence over failure. */
export class WaveBudgetTracker {
  private readonly activeBranchesByWave = new Map<string, number>();
  private readonly pendingIntervalEndByWave = new Map<string, { readonly endedAt: number; failedAt: number }>();
  private hasLiveWaveExecution?: (waveId: string) => boolean;
  private isWorktreeOperationActive?: (intentId: string) => boolean;

  constructor(
    private readonly store: WorkspaceStateStore,
    private readonly clock: Clock = SystemClock,
    options?: {
      readonly hasLiveWaveExecution?: (waveId: string) => boolean;
      readonly isWorktreeOperationActive?: (intentId: string) => boolean;
    },
  ) {
    this.hasLiveWaveExecution = options?.hasLiveWaveExecution;
    this.isWorktreeOperationActive = options?.isWorktreeOperationActive;
  }

  setLiveExecutionChecker(fn: (waveId: string) => boolean): void {
    this.hasLiveWaveExecution = fn;
  }

  /** Flushes any unclosed interval left open prior to a Daemon crash/restart. */
  recoverIntervalsOnStartup(): void {
    const now = this.clock.now();
    for (const wave of this.store.listWaves()) {
      const pending = this.pendingIntervalEndByWave.get(wave.waveId);
      const prevActive = this.activeBranchesByWave.get(wave.waveId);
      if (wave.activeIntervalStartedAt !== null) {
        const effectiveEnd = pending?.endedAt ?? now;
        const elapsed = Math.max(0, effectiveEnd - wave.activeIntervalStartedAt);
        this.store.updateWave(wave.waveId, {
          activeDurationMs: wave.activeDurationMs + elapsed,
          activeIntervalStartedAt: null,
        });
      }
      this.pendingIntervalEndByWave.delete(wave.waveId);
      this.activeBranchesByWave.set(wave.waveId, 0);
      this.store.onRollback(() => {
        if (pending) this.pendingIntervalEndByWave.set(wave.waveId, { ...pending });
        if (prevActive === undefined) this.activeBranchesByWave.delete(wave.waveId);
        else this.activeBranchesByWave.set(wave.waveId, prevActive);
      });
    }
  }

  private flushPendingClosure(waveId: string): boolean {
    const pending = this.pendingIntervalEndByWave.get(waveId);
    if (!pending) return true;
    if ((this.activeBranchesByWave.get(waveId) ?? 0) > 0) return false;
    const snapshot = { ...pending };
    const wave = this.store.getWave(waveId);
    if (!wave || wave.activeIntervalStartedAt === null) {
      this.pendingIntervalEndByWave.delete(waveId);
      this.store.onRollback(() => {
        if ((this.activeBranchesByWave.get(waveId) ?? 0) === 0 && !this.pendingIntervalEndByWave.has(waveId)) {
          this.pendingIntervalEndByWave.set(waveId, snapshot);
        }
      });
      return true;
    }
    const elapsed = Math.max(0, snapshot.endedAt - wave.activeIntervalStartedAt);
    this.store.updateWave(waveId, {
      activeDurationMs: wave.activeDurationMs + elapsed,
      activeIntervalStartedAt: null,
    });
    this.pendingIntervalEndByWave.delete(waveId);
    this.store.onRollback(() => {
      if ((this.activeBranchesByWave.get(waveId) ?? 0) === 0 && !this.pendingIntervalEndByWave.has(waveId)) {
        this.pendingIntervalEndByWave.set(waveId, snapshot);
      }
    });
    return true;
  }

  private tryFlushPendingClosure(waveId: string): void {
    const pending = this.pendingIntervalEndByWave.get(waveId);
    if (!pending || (this.activeBranchesByWave.get(waveId) ?? 0) > 0) return;
    try {
      this.store.transaction(() => this.flushPendingClosure(waveId));
    } catch {
      const live = this.pendingIntervalEndByWave.get(waveId);
      if (live) {
        this.pendingIntervalEndByWave.set(waveId, { endedAt: live.endedAt, failedAt: this.clock.now() });
      }
    }
  }

  /** Retries persisting any interval closure whose `activeIntervalStartedAt=null` write previously failed. */
  flushPendingClosures(waveId?: string): void {
    if (waveId !== undefined) {
      this.tryFlushPendingClosure(waveId);
      return;
    }
    for (const id of [...this.pendingIntervalEndByWave.keys()]) {
      this.tryFlushPendingClosure(id);
    }
  }

  onWorkerBranchStarted(waveId: string): void {
    const prev = this.activeBranchesByWave.get(waveId) ?? 0;
    let clearedPending: { readonly endedAt: number; failedAt: number } | undefined;
    if (prev === 0) {
      const now = this.clock.now();
      const pending = this.pendingIntervalEndByWave.get(waveId);
      const wave = this.store.getWave(waveId);
      if (wave) {
        if (pending) {
          const elapsed =
            wave.activeIntervalStartedAt !== null
              ? Math.max(0, pending.endedAt - wave.activeIntervalStartedAt)
              : 0;
          this.store.updateWave(waveId, {
            activeDurationMs: wave.activeDurationMs + elapsed,
            activeIntervalStartedAt: now,
          });
          clearedPending = { ...pending };
          this.pendingIntervalEndByWave.delete(waveId);
        } else if (wave.activeIntervalStartedAt === null) {
          this.store.updateWave(waveId, { activeIntervalStartedAt: now });
        }
      } else if (pending) {
        clearedPending = { ...pending };
        this.pendingIntervalEndByWave.delete(waveId);
      }
    }
    this.activeBranchesByWave.set(waveId, prev + 1);
    this.store.onRollback(() => {
      const cur = this.activeBranchesByWave.get(waveId) ?? 0;
      if (cur > 0) this.activeBranchesByWave.set(waveId, cur - 1);
      if (clearedPending && (this.activeBranchesByWave.get(waveId) ?? 0) === 0 && !this.pendingIntervalEndByWave.has(waveId)) {
        this.pendingIntervalEndByWave.set(waveId, clearedPending);
      }
    });
  }

  onWorkerBranchEnded(waveId: string): void {
    const prev = this.activeBranchesByWave.get(waveId) ?? 0;
    const next = Math.max(0, prev - 1);
    this.activeBranchesByWave.set(waveId, next);
    if (prev > 0 && next === 0) {
      const endedAt = this.clock.now();
      this.pendingIntervalEndByWave.set(waveId, { endedAt, failedAt: endedAt });
      this.flushPendingClosure(waveId);
    }
  }

  getActiveBranchCount(waveId: string): number {
    return this.activeBranchesByWave.get(waveId) ?? 0;
  }

  getEffectiveActiveDurationMs(waveId: string): number {
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    if (wave.activeIntervalStartedAt === null) return wave.activeDurationMs;
    const pending = this.pendingIntervalEndByWave.get(waveId);
    const effectiveEnd = pending !== undefined ? pending.endedAt : this.clock.now();
    const live = Math.max(0, effectiveEnd - wave.activeIntervalStartedAt);
    return wave.activeDurationMs + live;
  }

  recordTurnStarted(waveId: string): number {
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    const next = wave.totalTurnsUsed + 1;
    this.store.updateWave(waveId, { totalTurnsUsed: next });
    return next;
  }

  checkBudget(waveId: string): { readonly exhausted: boolean; readonly reason?: 'max_turns' | 'max_duration' } {
    const pending = this.pendingIntervalEndByWave.get(waveId);
    if (pending && (this.activeBranchesByWave.get(waveId) ?? 0) === 0 && this.clock.now() > pending.failedAt) {
      this.tryFlushPendingClosure(waveId);
    }
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    if (wave.budget.maxTotalTurns != null && wave.totalTurnsUsed >= wave.budget.maxTotalTurns) {
      return { exhausted: true, reason: 'max_turns' };
    }
    if (wave.budget.maxDurationMs != null && this.getEffectiveActiveDurationMs(waveId) >= wave.budget.maxDurationMs) {
      return { exhausted: true, reason: 'max_duration' };
    }
    return { exhausted: false };
  }

  assertCanSpawnNewWork(waveId: string): void {
    const check = this.checkBudget(waveId);
    if (check.exhausted) {
      throw new BudgetExhaustedError(waveId, check.reason ?? 'budget_limit');
    }
  }

  /** Atomically checks Wave budget AND consumes 1 turn inside a single SQLite transaction (prevents parallel turn overrun). */
  consumeTurnOrThrow(waveId: string): number {
    return this.store.transaction(() => {
      this.assertCanSpawnNewWork(waveId);
      return this.recordTurnStarted(waveId);
    });
  }

  /** Stop queued work on exhaustion but preserve submitted artifacts and in-flight turns. */
  enforceBudgetExhaustion(waveId: string): string[] {
    const check = this.checkBudget(waveId);
    if (!check.exhausted) return [];
    const exhaustedTaskIds: string[] = [];
    const tasks = this.store.listTasks({ waveId });
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const hasInFlightAttempt = this.store
      .listAttempts()
      .some((a) => taskIds.has(a.taskId) && (a.status === 'running' || a.status === 'cancelling'));
    const hasUnsettledWorktreeOp = this.store
      .listWorktreeOperationIntents()
      .some((op) => isWorktreeOperationUnsettled(op.phase) && taskIds.has(op.taskId));
    const hasLiveExec = Boolean(
      hasInFlightAttempt || hasUnsettledWorktreeOp || this.hasLiveWaveExecution?.(waveId),
    );

    this.store.transaction(() => {
      for (const task of this.store.listTasks({ waveId })) {
        const hasPendingMergeReacc = findPendingMergeReacceptanceForTask(this.store, task) !== null;
        if (
          task.status === 'pending' ||
          task.status === 'ready' ||
          task.status === 'waiting_dependency' ||
          (!hasLiveExec && !hasPendingMergeReacc && task.status === 'awaiting_review')
        ) {
          this.store.updateTask(task.taskId, { status: 'budget_exhausted' });
          exhaustedTaskIds.push(task.taskId);
        }
      }
      // Cancel any queued resume_intents for tasks in this wave
      for (const ri of this.store.listResumeIntents('queued')) {
        const task = this.store.getTask(ri.taskId);
        if (task?.waveId === waveId) {
          this.store.cancelResumeIntent(ri.intentId);
        }
      }
    });
    return exhaustedTaskIds;
  }

  /** Compute and persist the authoritative status and headless exit code. */
  evaluateWaveSummary(waveId: string): WaveRunSummary {
    required(this.store.getWave(waveId), 'Wave', waveId);
    this.tryFlushPendingClosure(waveId);
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);

    const tasks = this.store.listTasks({ waveId });
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const activeDurationMs = this.getEffectiveActiveDurationMs(waveId);
    const budgetExhausted = this.checkBudget(waveId).exhausted;
    const mergeCheckIds = this.store.listMergeCheckTaskIds(waveId);
    const pendingMergeReacceptanceEntries = tasks.flatMap((t) => {
      if (!mergeCheckIds.has(t.taskId)) return [];
      const pending = findPendingMergeReacceptanceForTask(this.store, t);
      if (!pending) return [];
      const refs =
        pending.obligations && pending.obligations.length > 0
          ? pending.obligations.map(
              (ob) => `merge-reacceptance:${t.taskId}:${ob.artifactId || ob.mergedCommitSha}`,
            )
          : [
              pending.artifactId
                ? `merge-reacceptance:${t.taskId}:${pending.artifactId}`
                : `merge-reacceptance:${t.taskId}:${pending.mergedCommitSha ?? 'pending'}`,
            ];
      return [{ task: t, pending, refs }];
    });

    const waveWorktreeIds = new Set(
      this.store
        .listWorktreeRecords()
        .filter((w) => taskIds.has(w.taskId))
        .map((w) => w.worktreeId),
    );
    const unsettledWorktreeOps = this.store
      .listWorktreeOperationIntents()
      .filter((op) => isWorktreeOperationUnsettled(op.phase) && (taskIds.has(op.taskId) || waveWorktreeIds.has(op.worktreeId)));
    const hasActiveWorktreeOp = unsettledWorktreeOps.some(
      (op) => op.phase !== 'unknown' && Boolean(this.isWorktreeOperationActive?.(op.intentId)),
    );
    const pendingWorktreeReconciliations = unsettledWorktreeOps
      .filter((op) => op.phase === 'unknown' || !this.isWorktreeOperationActive?.(op.intentId))
      .map((op) => op.intentId);

    const pendingReconciliations = [
      ...this.store
        .listExecutionIntents({ status: 'needs_reconciliation' })
        .filter((i) => taskIds.has(i.taskId))
        .map((i) => i.intentId),
      ...pendingWorktreeReconciliations,
    ];

    const pendingHumanInputs = this.store
      .listUserInputs({ status: 'pending' })
      .filter((u) => u.isBlocking && (taskIds.has(u.taskId) || u.waveId === waveId))
      .map((u) => u.inputId);

    const hasAwaitingHumanTask = tasks.some((t) => t.status === 'awaiting_human');
    const hasNeedsReconcileTask = tasks.some((t) => t.status === 'needs_reconciliation');

    // Check for any in-flight executions (active Attempts, unsettled ExecutionIntents, live worktree ops, or active coordination turns)
    const hasLiveExec = Boolean(this.store.hasLiveWaveExecution(waveId) ||
      hasActiveWorktreeOp || this.hasLiveWaveExecution?.(waveId));
    const nonTerminalTasks = tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status));

    // When unclosed merge reacceptance obligations cannot make autonomous progress (e.g. Wave budget exhausted with no live exec,
    // or all tasks are terminal / the obligation-holding task entered a terminal failure status), surface them immediately as
    // `awaiting_human` + `needs_reconciliation` + exitCode 2 with non-empty `pendingReconciliations` (strictly taking precedence over `required_failed`)!
    if (!wave.cancelledByUser && pendingMergeReacceptanceEntries.length > 0) {
      const mergeReaccBlockedForHuman =
        (budgetExhausted && !hasLiveExec) ||
        nonTerminalTasks.length === 0 ||
        pendingMergeReacceptanceEntries.some(
          (e) => FAILURE_TASK_STATUSES.has(e.task.status) || e.task.status === 'superseded_by_quorum',
        );
      if (mergeReaccBlockedForHuman) {
        for (const entry of pendingMergeReacceptanceEntries) {
          for (const ref of entry.refs) {
            if (!pendingReconciliations.includes(ref)) pendingReconciliations.push(ref);
          }
        }
      }
    }
    if (hasNeedsReconcileTask && pendingReconciliations.length === 0) {
      for (const t of tasks) {
        if (t.status === 'needs_reconciliation') pendingReconciliations.push(`task:${t.taskId}`);
      }
    }

    const exit = HEADLESS_EXIT_CODES;
    const finish = (status: WaveStatus, reason: WaveRunSummary['reason'], exitCode: WaveRunSummary['exitCode'],
      details: Partial<Pick<WaveRunSummary, 'modelRequests' | 'missingDeliveries' | 'pendingHumanInputs'>> = {}): WaveRunSummary => {
      this.syncWaveStatus(waveId, wave.status, status);
      return {
        waveId, workspaceId: wave.workspaceId, status, reason, exitCode, pendingHumanInputs, pendingReconciliations,
        totalTurnsUsed: wave.totalTurnsUsed, activeDurationMs, ...details,
      };
    };

    // Rule D: Failure + needs_reconciliation / awaiting_human ALWAYS returns exit code 2 until reconciled!
    if (pendingReconciliations.length > 0 || hasNeedsReconcileTask) {
      return finish('awaiting_human', 'needs_reconciliation', exit.AWAITING_HUMAN);
    }

    const modelRequests = (this.store.getSetting<ModelHold[]>('model.holds') ?? []).filter(h => h.waveId === waveId);
    if (!wave.cancelledByUser && modelRequests.length) {
      return finish('awaiting_human', 'model_selection', exit.AWAITING_HUMAN, { modelRequests });
    }

    if (pendingHumanInputs.length > 0 || hasAwaitingHumanTask) {
      return finish('awaiting_human', 'user_input', exit.AWAITING_HUMAN);
    }

    if (!hasLiveExec && !wave.cancelledByUser && this.store.getSetting('root')) {
      const missingDeliveries = tasks.filter(task => task.status === 'awaiting_review' &&
        !this.store.listArtifacts(task.taskId).some(a => a.verdict === 'pending' &&
          this.store.getAttempt(a.attemptId)?.taskRevision === task.revision)).map(t => t.taskId);
      if (missingDeliveries.length) {
        return finish('awaiting_human', 'missing_delivery', exit.AWAITING_HUMAN, { missingDeliveries });
      }
    }

    // NEVER report terminal `succeeded` or `cancelled` while ANY attempt / executionIntent / coordination turn is still in flight!
    const planning = this.store.getSetting<boolean>('planning:' + waveId);
    if (hasLiveExec || (planning && !wave.cancelledByUser)) {
      return finish('running', 'in_progress', exit.FAILED);
    }

    // User-cancelled Wave once all tasks stopped
    if (wave.cancelledByUser && nonTerminalTasks.length === 0) {
      return finish('cancelled', 'cancelled', exit.CANCELLED);
    }

    // Rule D: MUST NOT report succeeded/completed while ANY task (required OR optional) is still non-terminal!
    if (nonTerminalTasks.length > 0) {
      // A1: Check for Wave-scoped `/plan-exec` human plan-gate approvals when no runnable tasks/resumes remain!
      // Unrelated KB/tool promotion approvals or plan gates in OTHER waves are strictly excluded.
      const hasRunnableOrReviewableTask = nonTerminalTasks.some(
        (t) => t.status === 'ready' || t.status === 'running' || t.status === 'awaiting_review',
      );
      const hasQueuedResume = this.store.listResumeIntents('queued').some((ri) => taskIds.has(ri.taskId));
      if (!hasRunnableOrReviewableTask && !hasQueuedResume) {
        const pendingPlanGateApprovals = this.store
          .listApprovals({ decisionState: 'pending' })
          .filter((a) => verifyPlanGateApproval(this.store, a, waveId).valid)
          .map((a) => a.approvalId);

        if (pendingPlanGateApprovals.length > 0) {
          return finish('awaiting_human', 'user_input', exit.AWAITING_HUMAN, { pendingHumanInputs: pendingPlanGateApprovals });
        }
      }

      // A report waiting exclusively for a paused author cannot advance itself.
      const paused = new Set(nonTerminalTasks.filter(t => t.status === 'paused').map(t => t.taskId));
      const allPaused = paused.size > 0 && nonTerminalTasks.every(t => {
        if (paused.has(t.taskId)) return true;
        if (t.status !== 'waiting_dependency') return false;
        const author = this.store.getSetting<string>('formalReview:' + t.taskId);
        return !!author && paused.has(author);
      });
      const liveStatus: WaveStatus = allPaused ? 'paused' : 'running';
      return finish(liveStatus, allPaused ? 'paused' : 'in_progress', allPaused ? exit.AWAITING_HUMAN : exit.FAILED);
    }

    if (!tasks.length) {
      return finish('failed', 'no_tasks', exit.FAILED);
    }

    // All tasks are settled! Compute terminal verdict (superseded_by_quorum does NOT count as failure).
    const requiredFailed = tasks.some((t) => t.required && FAILURE_TASK_STATUSES.has(t.status));
    if (requiredFailed) return finish('failed', 'required_failed', exit.FAILED);

    // NEVER declare succeeded/partial_success while any unclosed merge reacceptance obligation remains in this Wave!
    if (pendingMergeReacceptanceEntries.length > 0) {
      for (const entry of pendingMergeReacceptanceEntries) {
        for (const ref of entry.refs) {
          if (!pendingReconciliations.includes(ref)) pendingReconciliations.push(ref);
        }
      }
      return finish('awaiting_human', 'needs_reconciliation', exit.AWAITING_HUMAN);
    }

    const optionalFailed = tasks.some((t) => !t.required && FAILURE_TASK_STATUSES.has(t.status));
    if (optionalFailed) {
      return finish('partial_success', 'optional_failed', exit.PARTIAL_SUCCESS);
    }

    return finish('succeeded', 'completed', exit.SUCCEEDED);
  }

  private syncWaveStatus(waveId: string, current: WaveStatus, next: WaveStatus): void {
    if (current !== next) {
      this.store.updateWave(waveId, { status: next });
      this.store.appendEvent('wave.status_changed', { waveId, previousStatus: current, status: next });
    }
  }
}
