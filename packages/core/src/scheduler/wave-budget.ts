import { required } from '../support.js';
import {
  HEADLESS_EXIT_CODES, type TaskStatus, type ModelHold, type WaveRunSummary, type WaveStatus,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { BudgetExhaustedError } from '../errors.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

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
  private hasLiveWaveExecution?: (waveId: string) => boolean;

  constructor(
    private readonly store: WorkspaceStateStore,
    private readonly clock: Clock = SystemClock,
    options?: { readonly hasLiveWaveExecution?: (waveId: string) => boolean },
  ) {
    this.hasLiveWaveExecution = options?.hasLiveWaveExecution;
  }

  setLiveExecutionChecker(fn: (waveId: string) => boolean): void {
    this.hasLiveWaveExecution = fn;
  }

  /** Flushes any unclosed interval left open prior to a Daemon crash/restart. */
  recoverIntervalsOnStartup(): void {
    const now = this.clock.now();
    for (const wave of this.store.listWaves()) {
      if (wave.activeIntervalStartedAt !== null) {
        const elapsed = Math.max(0, now - wave.activeIntervalStartedAt);
        this.store.updateWave(wave.waveId, {
          activeDurationMs: wave.activeDurationMs + elapsed,
          activeIntervalStartedAt: null,
        });
      }
      this.activeBranchesByWave.set(wave.waveId, 0);
    }
  }

  onWorkerBranchStarted(waveId: string): void {
    const prev = this.activeBranchesByWave.get(waveId) ?? 0;
    const next = prev + 1;
    this.activeBranchesByWave.set(waveId, next);
    if (prev === 0) {
      const wave = this.store.getWave(waveId);
      if (wave && wave.activeIntervalStartedAt === null) {
        this.store.updateWave(waveId, { activeIntervalStartedAt: this.clock.now() });
      }
    }
  }

  onWorkerBranchEnded(waveId: string): void {
    const prev = this.activeBranchesByWave.get(waveId) ?? 0;
    const next = Math.max(0, prev - 1);
    this.activeBranchesByWave.set(waveId, next);
    if (prev > 0 && next === 0) {
      const wave = this.store.getWave(waveId);
      if (wave && wave.activeIntervalStartedAt !== null) {
        const elapsed = Math.max(0, this.clock.now() - wave.activeIntervalStartedAt);
        this.store.updateWave(waveId, {
          activeDurationMs: wave.activeDurationMs + elapsed,
          activeIntervalStartedAt: null,
        });
      }
    }
  }

  getActiveBranchCount(waveId: string): number {
    return this.activeBranchesByWave.get(waveId) ?? 0;
  }

  getEffectiveActiveDurationMs(waveId: string): number {
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    const live =
      wave.activeIntervalStartedAt !== null ? Math.max(0, this.clock.now() - wave.activeIntervalStartedAt) : 0;
    return wave.activeDurationMs + live;
  }

  recordTurnStarted(waveId: string): number {
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    const next = wave.totalTurnsUsed + 1;
    this.store.updateWave(waveId, { totalTurnsUsed: next });
    return next;
  }

  checkBudget(waveId: string): { readonly exhausted: boolean; readonly reason?: 'max_turns' | 'max_duration' } {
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
    const hasLiveExec = Boolean(hasInFlightAttempt || this.hasLiveWaveExecution?.(waveId));

    this.store.transaction(() => {
      for (const task of this.store.listTasks({ waveId })) {
        if (
          task.status === 'pending' ||
          task.status === 'ready' ||
          task.status === 'waiting_dependency' ||
          (!hasLiveExec && task.status === 'awaiting_review')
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
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);

    const tasks = this.store.listTasks({ waveId });
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const activeDurationMs = this.getEffectiveActiveDurationMs(waveId);

    const pendingReconciliations = this.store
      .listExecutionIntents({ status: 'needs_reconciliation' })
      .filter((i) => taskIds.has(i.taskId))
      .map((i) => i.intentId);

    const pendingHumanInputs = this.store
      .listUserInputs({ status: 'pending' })
      .filter((u) => u.isBlocking && (taskIds.has(u.taskId) || u.waveId === waveId))
      .map((u) => u.inputId);

    const hasAwaitingHumanTask = tasks.some((t) => t.status === 'awaiting_human');
    const hasNeedsReconcileTask = tasks.some((t) => t.status === 'needs_reconciliation');

    // Check for any in-flight executions (active Attempts, unsettled ExecutionIntents, or active coordination turns)
    const hasInFlightAttempt = this.store
      .listAttempts()
      .some((a) => taskIds.has(a.taskId) && (a.status === 'running' || a.status === 'cancelling'));
    const hasInFlightIntent = this.store
      .listExecutionIntents()
      .some((i) => taskIds.has(i.taskId) && (i.status === 'pending_dispatch' || i.status === 'dispatched'));
    const hasLiveExec = Boolean(hasInFlightAttempt || hasInFlightIntent || this.hasLiveWaveExecution?.(waveId));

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

    const nonTerminalTasks = tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status));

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
          .filter((a) => {
            if (a.targetKind !== 'asset_promotion' || !a.assetRef?.assetId.startsWith('plan-gate:')) {
              return false;
            }
            const reqId = a.assetRef.assetId.slice('plan-gate:'.length);
            const dep = this.store.getDependency(reqId);
            if (!dep || dep.stage !== 'requested') return false;
            const reqTask = this.store.getTask(dep.requesterTaskId);
            return Boolean(reqTask && reqTask.waveId === waveId && reqTask.status === 'waiting_dependency');
          })
          .map((a) => a.approvalId);

        if (pendingPlanGateApprovals.length > 0) {
          return finish('awaiting_human', 'user_input', exit.AWAITING_HUMAN, { pendingHumanInputs: pendingPlanGateApprovals });
        }
      }

      const allPaused = nonTerminalTasks.every((t) => t.status === 'paused');
      const liveStatus: WaveStatus = allPaused ? 'paused' : 'running';
      return finish(liveStatus, allPaused ? 'paused' : 'in_progress', allPaused ? exit.AWAITING_HUMAN : exit.FAILED);
    }

    if (!tasks.length) {
      return finish('failed', 'no_tasks', exit.FAILED);
    }

    // All tasks are settled! Compute terminal verdict (superseded_by_quorum does NOT count as failure).
    const requiredFailed = tasks.some((t) => t.required && FAILURE_TASK_STATUSES.has(t.status));
    if (requiredFailed) return finish('failed', 'required_failed', exit.FAILED);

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
