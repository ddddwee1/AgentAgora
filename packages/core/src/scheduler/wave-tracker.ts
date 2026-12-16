import { required } from '../support.js';
import {
  HEADLESS_EXIT_CODES, type TaskStatus, type ModelHold, type WaveRunSummary, type WaveStatus,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { verifyPlanGateApproval } from '../presets/plan-approval-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { findPendingMergeReacceptanceForTask } from '../worktree/reacceptance.js';

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  'succeeded',
  'superseded_by_quorum',
  'failed',
  'timed_out',
  'cancelled',
]);

const FAILURE_TASK_STATUSES = new Set<TaskStatus>(['failed', 'timed_out', 'cancelled']);

/** Count the union of active worker intervals. Human input and reconciliation take precedence over failure. */
export class WaveTracker {
  private readonly activeBranchesByWave = new Map<string, number>();
  private readonly pendingIntervalEndByWave = new Map<string, { readonly endedAt: number }>();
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

  private flushPendingClosure(waveId: string) {
    const pending = this.pendingIntervalEndByWave.get(waveId);
    if (!pending || this.getActiveBranchCount(waveId)) return;
    const wave = this.store.getWave(waveId);
    if (wave && wave.activeIntervalStartedAt !== null) {
      this.store.updateWave(waveId, {
        activeDurationMs: wave.activeDurationMs + Math.max(0, pending.endedAt - wave.activeIntervalStartedAt),
        activeIntervalStartedAt: null,
      });
    }
    this.pendingIntervalEndByWave.delete(waveId);
    this.store.onRollback(() => {
      if (!this.getActiveBranchCount(waveId) && !this.pendingIntervalEndByWave.has(waveId))
        this.pendingIntervalEndByWave.set(waveId, pending);
    });
  }

  private tryFlushPendingClosure(waveId: string) {
    if (!this.pendingIntervalEndByWave.has(waveId)) return;
    try { this.store.transaction(() => this.flushPendingClosure(waveId)); }
    catch { /* Preserve the end timestamp until the next turn or summary. */ }
  }

  onWorkerBranchStarted(waveId: string): void {
    const prev = this.activeBranchesByWave.get(waveId) ?? 0;
    let clearedPending: { readonly endedAt: number } | undefined;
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
      this.pendingIntervalEndByWave.set(waveId, { endedAt });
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
    const deferred = this.pendingIntervalEndByWave.get(waveId);
    if (deferred && deferred.endedAt < this.clock.now()) this.tryFlushPendingClosure(waveId);
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);
    const next = wave.totalTurnsUsed + 1;
    this.store.updateWave(waveId, { totalTurnsUsed: next });
    return next;
  }

  /** Compute and persist the authoritative status and headless exit code. */
  evaluateWaveSummary(waveId: string): WaveRunSummary {
    required(this.store.getWave(waveId), 'Wave', waveId);
    this.tryFlushPendingClosure(waveId);
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);

    const tasks = this.store.listTasks({ waveId });
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const activeDurationMs = this.getEffectiveActiveDurationMs(waveId);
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

    const unsettledWorktreeOps = this.store.listUnsettledWorktreeOperations().filter(op => {
      if (taskIds.has(op.taskId)) return true;
      const checkout = this.store.getWorktreeRecord(op.worktreeId);
      return !!checkout && taskIds.has(checkout.taskId);
    });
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

    if (!wave.cancelledByUser && pendingMergeReacceptanceEntries.length > 0) {
      const mergeReaccBlockedForHuman =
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
