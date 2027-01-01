import { required } from '../support.js';
import {
  HEADLESS_EXIT_CODES, type Task, type TaskStatus, type ModelHold, type WaveRunSummary, type WaveStatus, type GoalAcceptance,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { blockedWait } from '../runtime/goal-control.js';

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
]);

const FAILURE_TASK_STATUSES = new Set<TaskStatus>(['failed', 'timed_out', 'cancelled']);

/**
 * A goal ends with what its root tasks delivered. Work they handed out answers to them: what stopped there or came
 * back with findings is theirs to settle, and the panels show it without counting it again. Shared with the panels.
 */
type Delivery=Pick<Task,'required'|'status'|'assessment'|'parentTaskId'>;
export function goalAcceptance(tasks:readonly Pick<Task,'taskId'|'status'|'parentTaskId'|'acceptance'|'assessment'|'implicit'>[]):GoalAcceptance|undefined {
  const owners=tasks.filter(t=>!t.parentTaskId);
  if (!owners.some(t=>t.acceptance)) return;
  const roots:GoalAcceptance['roots']=owners.map(t=>{
    const a=t.acceptance;
    // An untracked root has no denominator. It cannot certify a mixed goal.
    const state=t.status==='failed' || t.status==='cancelled'||t.status==='timed_out'?'failed':
      a?.state==='passed' && (t.status!=='succeeded' || t.implicit)?'unverified':
      a?.state??(t.assessment?.includes('failed')?'failed':'unverified');
    return {rootId:t.taskId,state,passed:a?.passed??0,total:a?.total??0,open:a?.open??0};
  });
  const priority=['decision','failed','retest','unverified','deferred','ready','passed'] as const;
  const state=priority.find(s=>roots.some(r=>r.state===s))!;
  const sum=(field:'passed'|'total'|'open')=>roots.reduce((n,r)=>n+r[field],0);
  return {state,roots,passed:sum('passed'),total:sum('total'),open:sum('open')};
}
export function deliveryOutcome(tasks:readonly Delivery[]) {
  const roots=tasks.filter(t=>!t.parentTaskId);
  const flags=new Set(roots.flatMap(t=>t.status==='succeeded' ? t.assessment ?? [] : []));
  if ([...flags].some(v=>v!=='passed')) flags.delete('passed');
  return {
    assessment:[...flags],
    failed:roots.some(t=>t.required && FAILURE_TASK_STATUSES.has(t.status)),
    partial:roots.some(t=>!t.required && FAILURE_TASK_STATUSES.has(t.status)),
    // Shown beside the verdict, so that a success never hides required work that stopped on the way.
    undelivered:tasks.filter(t=>t.parentTaskId && t.required && FAILURE_TASK_STATUSES.has(t.status)).length,
  };
}

/** Count the union of active worker intervals. Human input and reconciliation take precedence over failure. */
export class WaveTracker {
  private readonly activeBranchesByWave = new Map<string, number>();
  private readonly pendingIntervalEndByWave = new Map<string, { readonly endedAt: number }>();
  private hasLiveWaveExecution?: (waveId: string) => boolean;

  constructor(
    private readonly store: WorkspaceStateStore,
    private readonly clock: Clock = SystemClock,
    options?: {
      readonly hasLiveWaveExecution?: (waveId: string) => boolean;
    },
  ) {
    this.hasLiveWaveExecution = options?.hasLiveWaveExecution;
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
      // The conversation that was handing out this goal ended with the process. Its tasks decide from here, but what
      // it had not handed out yet is missing: the goal cannot count as reached.
      if (this.store.getSetting('planning:' + wave.waveId)) {
        this.store.setSetting('planning:' + wave.waveId, undefined);
        this.store.setSetting('planningCut:' + wave.waveId, true);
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

  private pausedWaits(waveId:string, tasks:StoredTask[]) {
    const wait=blockedWait(this.store,tasks);
    if (!wait) return false;
    const key='pausedWait:'+waveId;
    if (this.store.getSetting(key)!==wait.key) this.store.transaction(()=>{
      this.store.setSetting(key,wait.key);
      this.store.appendEvent('wave.control_report',{waveId,agentId:'chief',taskId:wait.owners[0],
        text:wait.owners.join('、')+' 等待的分支均已暂停。请核对暂停原因后决定是否恢复任务 '+wait.targets.map(t=>t.taskId).join('、')+'。'});
    });
    return true;
  }

  /** Compute and persist the authoritative status and headless exit code. */
  evaluateWaveSummary(waveId: string, driving = false): WaveRunSummary {
    required(this.store.getWave(waveId), 'Wave', waveId);
    this.tryFlushPendingClosure(waveId);
    const wave = required(this.store.getWave(waveId), 'Wave', waveId);

    const tasks = this.store.listTasks({ waveId });
    const taskIds = new Set(tasks.map((t) => t.taskId));
    const activeDurationMs = this.getEffectiveActiveDurationMs(waveId);
    const pendingReconciliations = this.store.listExecutionIntents({ status: 'needs_reconciliation' })
      .filter((i) => taskIds.has(i.taskId)).map((i) => i.intentId);

    const pendingHumanInputs = this.store
      .listUserInputs({ status: 'pending' })
      .filter((u) => u.isBlocking && (taskIds.has(u.taskId) || u.waveId === waveId))
      .map((u) => u.inputId);

    const hasAwaitingHumanTask = tasks.some((t) => t.status === 'awaiting_human');
    const hasNeedsReconcileTask = tasks.some((t) => t.status === 'needs_reconciliation');

    // Check for any in-flight executions (active Attempts, unsettled ExecutionIntents, or active coordination turns)
    const hasLiveExec = Boolean(this.store.hasLiveWaveExecution(waveId) || this.hasLiveWaveExecution?.(waveId));
    const nonTerminalTasks = tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status));

    if (hasNeedsReconcileTask && pendingReconciliations.length === 0) {
      for (const t of tasks) {
        if (t.status === 'needs_reconciliation') pendingReconciliations.push(`task:${t.taskId}`);
      }
    }

    const exit = HEADLESS_EXIT_CODES;
    const settlement:Pick<WaveRunSummary,'assessment'|'undelivered'|'acceptance'>={};
    const acceptance=goalAcceptance(tasks.map(t=>({...t,parentTaskId:t.helper?.parent,
      acceptance:!t.helper?this.store.getSetting<Task['acceptance']>('acceptance:'+t.taskId+':'+t.revision):undefined})));
    if(acceptance) settlement.acceptance=acceptance;
    const finish = (status: WaveStatus, reason: WaveRunSummary['reason'], exitCode: WaveRunSummary['exitCode'],
      details: Partial<Pick<WaveRunSummary, 'modelRequests' | 'pendingHumanInputs'>> = {}): WaveRunSummary => {
      this.syncWaveStatus(waveId, wave.status, status);
      return {
        waveId, workspaceId: wave.workspaceId, status, reason, exitCode, pendingHumanInputs, pendingReconciliations,
        totalTurnsUsed: wave.totalTurnsUsed, activeDurationMs, ...settlement, ...details,
      };
    };

    // Rule D: Failure + needs_reconciliation / awaiting_human ALWAYS returns exit code 2 until reconciled!
    const uncertain = pendingReconciliations.length > 0 || hasNeedsReconcileTask;
    if (uncertain && !driving) {
      return finish('awaiting_human', 'needs_reconciliation', exit.AWAITING_HUMAN);
    }

    const modelRequests = (this.store.getSetting<ModelHold[]>('model.holds') ?? []).filter(h => h.waveId === waveId);
    // The driver can still schedule independent branches. Report the exact
    // blocker to a stopped driver without disabling healthy agents upstream.
    if (driving && !wave.cancelledByUser && (uncertain || modelRequests.length || pendingHumanInputs.length || hasAwaitingHumanTask))
      return finish('running','in_progress',exit.FAILED,{modelRequests});
    if (!wave.cancelledByUser && modelRequests.length) {
      return finish('awaiting_human', 'model_selection', exit.AWAITING_HUMAN, { modelRequests });
    }

    if (pendingHumanInputs.length > 0 || hasAwaitingHumanTask) {
      return finish('awaiting_human', 'user_input', exit.AWAITING_HUMAN);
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
      const allPaused = this.store.goalControl(waveId).paused || nonTerminalTasks.every(t => t.status === 'paused') ||
        (!driving && this.pausedWaits(waveId,nonTerminalTasks));
      const liveStatus: WaveStatus = allPaused ? 'paused' : 'running';
      return finish(liveStatus, allPaused ? 'paused' : 'in_progress', allPaused ? exit.AWAITING_HUMAN : exit.FAILED);
    }

    if (!tasks.length) {
      return finish('failed', 'no_tasks', exit.FAILED);
    }

    // All tasks are settled! Compute terminal verdict.
    const facts=this.store.deliveryFacts(tasks,waveId);
    const outcome=deliveryOutcome(tasks.map(t=>({...t,...facts.get(t.taskId),parentTaskId:t.helper?.parent})));
    if (outcome.assessment.length) settlement.assessment=outcome.assessment;
    if (outcome.undelivered) settlement.undelivered=outcome.undelivered;
    if (outcome.failed) return finish('failed','required_failed',exit.FAILED);

    if (this.store.getSetting<boolean>('planningCut:' + waveId)) {
      return finish('partial_success', 'planning_interrupted', exit.PARTIAL_SUCCESS);
    }

    if (outcome.partial) {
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
