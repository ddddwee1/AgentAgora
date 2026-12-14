import {
  HEADLESS_EXIT_CODES,
  type TaskStatus,
  type ModelHold,
  type WaveRunSummary,
  type WaveStatus,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { BudgetExhaustedError, EntityNotFoundError } from '../errors.js';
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

/**
 * WaveBudgetTracker — Implements Rev 2.2 / Rev 2.3 Rule D:
 *  - Union of Active Intervals duration accounting (4 parallel Workers for 1 min = 1 min; pauses only when 0 active branches)
 *  - Persists activeDurationMs + totalTurnsUsed across Daemon restarts
 *  - Computes authoritative Wave status & Headless CLI exit codes (0 / 1 / 2 / 3 / 130):
 *      - Unresolved `needs_reconciliation` or `awaiting_human` ALWAYS returns exit code 2 even alongside known failure
 *      - Required succeeded while optional still running keeps Wave `running` (never premature `partial_success`)
 *      - `superseded_by_quorum` never degrades `succeeded`
 */
export class WaveBudgetTracker {
  private readonly store: WorkspaceStateStore;
  private readonly clock: Clock;
  private readonly activeBranchesByWave = new Map<string, number>();
  private hasLiveWaveExecution?: (waveId: string) => boolean;

  constructor(
    store: WorkspaceStateStore,
    clock: Clock = SystemClock,
    options?: { readonly hasLiveWaveExecution?: (waveId: string) => boolean },
  ) {
    this.store = store;
    this.clock = clock;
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
    const wave = this.store.getWave(waveId);
    if (!wave) throw new EntityNotFoundError('Wave', waveId);
    const live =
      wave.activeIntervalStartedAt !== null ? Math.max(0, this.clock.now() - wave.activeIntervalStartedAt) : 0;
    return wave.activeDurationMs + live;
  }

  recordTurnStarted(waveId: string): number {
    const wave = this.store.getWave(waveId);
    if (!wave) throw new EntityNotFoundError('Wave', waveId);
    const next = wave.totalTurnsUsed + 1;
    this.store.updateWave(waveId, { totalTurnsUsed: next });
    return next;
  }

  checkBudget(waveId: string): { readonly exhausted: boolean; readonly reason?: 'max_turns' | 'max_duration' } {
    const wave = this.store.getWave(waveId);
    if (!wave) throw new EntityNotFoundError('Wave', waveId);
    if (wave.totalTurnsUsed >= wave.budget.maxTotalTurns) {
      return { exhausted: true, reason: 'max_turns' };
    }
    if (this.getEffectiveActiveDurationMs(waveId) >= wave.budget.maxDurationMs) {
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
      const check = this.checkBudget(waveId);
      if (check.exhausted) {
        throw new BudgetExhaustedError(waveId, check.reason ?? 'budget_limit');
      }
      return this.recordTurnStarted(waveId);
    });
  }

  /**
   * When a Wave's budget is exhausted, marks unstarted/waiting tasks (and unreviewable `awaiting_review` tasks
   * once no in-flight executions remain!) as `budget_exhausted`, while preserving all submitted artifacts.
   */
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

  /**
   * Evaluates authoritative Wave status and Headless CLI exit code (Rev 2.3 §4.1 & §8.1).
   */
  evaluateWaveSummary(waveId: string): WaveRunSummary {
    const wave = this.store.getWave(waveId);
    if (!wave) throw new EntityNotFoundError('Wave', waveId);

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

    // Rule D: Failure + needs_reconciliation / awaiting_human ALWAYS returns exit code 2 until reconciled!
    if (pendingReconciliations.length > 0 || hasNeedsReconcileTask) {
      this.syncWaveStatus(wave.waveId, wave.status, 'awaiting_human');
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: 'awaiting_human',
        exitCode: HEADLESS_EXIT_CODES.AWAITING_HUMAN,
        reason: 'needs_reconciliation',
        pendingHumanInputs,
        pendingReconciliations,
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
    }

    const modelRequests = (this.store.getSetting<ModelHold[]>('model.holds') ?? []).filter(h => h.waveId === waveId);
    if (!wave.cancelledByUser && modelRequests.length) {
      this.syncWaveStatus(waveId, wave.status, 'awaiting_human');
      return { waveId, workspaceId: wave.workspaceId, status: 'awaiting_human', reason: 'model_selection',
        exitCode: HEADLESS_EXIT_CODES.AWAITING_HUMAN, modelRequests, pendingHumanInputs, pendingReconciliations,
        totalTurnsUsed: wave.totalTurnsUsed, activeDurationMs };
    }

    if (pendingHumanInputs.length > 0 || hasAwaitingHumanTask) {
      this.syncWaveStatus(wave.waveId, wave.status, 'awaiting_human');
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: 'awaiting_human',
        exitCode: HEADLESS_EXIT_CODES.AWAITING_HUMAN,
        reason: 'user_input',
        pendingHumanInputs,
        pendingReconciliations: [],
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
    }

    if (!hasLiveExec && !wave.cancelledByUser && this.store.getSetting('root')) {
      const missingDeliveries = tasks.filter(task => task.status === 'awaiting_review' &&
        !this.store.listArtifacts(task.taskId).some(a => a.verdict === 'pending' &&
          this.store.getAttempt(a.attemptId)?.taskRevision === task.revision)).map(t => t.taskId);
      if (missingDeliveries.length) {
        this.syncWaveStatus(waveId, wave.status, 'awaiting_human');
        return { waveId, workspaceId: wave.workspaceId, status: 'awaiting_human', reason: 'missing_delivery',
          exitCode: HEADLESS_EXIT_CODES.AWAITING_HUMAN, missingDeliveries, pendingHumanInputs, pendingReconciliations,
          totalTurnsUsed: wave.totalTurnsUsed, activeDurationMs };
      }
    }

    const nonTerminalTasks = tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status));

    // NEVER report terminal `succeeded` or `cancelled` while ANY attempt / executionIntent / coordination turn is still in flight!
    const planning = this.store.getSetting<boolean>('planning:' + waveId);
    if (hasLiveExec || (planning && !wave.cancelledByUser)) {
      this.syncWaveStatus(wave.waveId, wave.status, 'running');
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: 'running',
        exitCode: HEADLESS_EXIT_CODES.FAILED,
        reason: 'in_progress',
        pendingHumanInputs: [],
        pendingReconciliations: [],
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
    }

    // User-cancelled Wave once all tasks stopped
    if (wave.cancelledByUser && nonTerminalTasks.length === 0) {
      this.syncWaveStatus(wave.waveId, wave.status, 'cancelled');
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: 'cancelled',
        exitCode: HEADLESS_EXIT_CODES.CANCELLED,
        reason: 'cancelled',
        pendingHumanInputs: [],
        pendingReconciliations: [],
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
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
          this.syncWaveStatus(wave.waveId, wave.status, 'awaiting_human');
          return {
            waveId: wave.waveId,
            workspaceId: wave.workspaceId,
            status: 'awaiting_human',
            exitCode: HEADLESS_EXIT_CODES.AWAITING_HUMAN,
            reason: 'user_input',
            pendingHumanInputs: pendingPlanGateApprovals,
            pendingReconciliations: [],
            totalTurnsUsed: wave.totalTurnsUsed,
            activeDurationMs,
          };
        }
      }

      const allPaused = nonTerminalTasks.every((t) => t.status === 'paused');
      const liveStatus: WaveStatus = allPaused ? 'paused' : 'running';
      this.syncWaveStatus(wave.waveId, wave.status, liveStatus);
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: liveStatus,
        exitCode: allPaused ? HEADLESS_EXIT_CODES.AWAITING_HUMAN : HEADLESS_EXIT_CODES.FAILED,
        reason: allPaused ? 'paused' : 'in_progress',
        pendingHumanInputs: [],
        pendingReconciliations: [],
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
    }

    if (!tasks.length) {
      this.syncWaveStatus(waveId, wave.status, 'failed');
      return { waveId, workspaceId: wave.workspaceId, status: 'failed', reason: 'no_tasks',
        exitCode: HEADLESS_EXIT_CODES.FAILED, pendingHumanInputs, pendingReconciliations,
        totalTurnsUsed: wave.totalTurnsUsed, activeDurationMs };
    }

    // All tasks are settled! Compute terminal verdict (superseded_by_quorum does NOT count as failure).
    const requiredFailed = tasks.some((t) => t.required && FAILURE_TASK_STATUSES.has(t.status));
    if (requiredFailed) {
      this.syncWaveStatus(wave.waveId, wave.status, 'failed');
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: 'failed',
        exitCode: HEADLESS_EXIT_CODES.FAILED,
        reason: 'required_failed',
        pendingHumanInputs: [],
        pendingReconciliations: [],
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
    }

    const optionalFailed = tasks.some((t) => !t.required && FAILURE_TASK_STATUSES.has(t.status));
    if (optionalFailed) {
      this.syncWaveStatus(wave.waveId, wave.status, 'partial_success');
      return {
        waveId: wave.waveId,
        workspaceId: wave.workspaceId,
        status: 'partial_success',
        exitCode: HEADLESS_EXIT_CODES.PARTIAL_SUCCESS,
        reason: 'optional_failed',
        pendingHumanInputs: [],
        pendingReconciliations: [],
        totalTurnsUsed: wave.totalTurnsUsed,
        activeDurationMs,
      };
    }

    this.syncWaveStatus(wave.waveId, wave.status, 'succeeded');
    return {
      waveId: wave.waveId,
      workspaceId: wave.workspaceId,
      status: 'succeeded',
      exitCode: HEADLESS_EXIT_CODES.SUCCEEDED,
      reason: 'completed',
      pendingHumanInputs: [],
      pendingReconciliations: [],
      totalTurnsUsed: wave.totalTurnsUsed,
      activeDurationMs,
    };
  }

  private syncWaveStatus(waveId: string, current: WaveStatus, next: WaveStatus): void {
    if (current !== next) {
      this.store.updateWave(waveId, { status: next });
      this.store.appendEvent('wave.status_changed', { waveId, previousStatus: current, status: next });
    }
  }
}
