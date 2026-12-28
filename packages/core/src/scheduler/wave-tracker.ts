import { checkConstraints } from '../reconcile/constraints.js';
import { sharedBoard } from '../runtime/review-material.js';
import { required, invalid, deny } from '../support.js';
import {
  HEADLESS_EXIT_CODES, type Task, type ActorKey, type TaskStatus, type ModelHold, type WaveRunSummary, type WaveStatus,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { findPendingMergeReacceptanceForTask } from '../worktree/reacceptance.js';

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
]);

const FAILURE_TASK_STATUSES = new Set<TaskStatus>(['failed', 'timed_out', 'cancelled']);

// Share the terminal delivery rules with the read-only execution panel. The
// panel also shows the verdict when an unresolved writer blocks settlement.
type Delivery=Pick<Task,'taskId'|'required'|'status'|'checksPassed'|'assessment'|'interrupted'|'replacedBy'|'parentTaskId'>;
export function deliveryOutcome(tasks:readonly Delivery[]) {
  const current=tasks.filter(t=>!t.replacedBy);
  const failures=tasks.filter(t=>t.required && FAILURE_TASK_STATUSES.has(t.status));
  const stopped=failures.filter(t=>t.interrupted);
  const unresolved=stopped.filter(t=>!t.replacedBy).map(t=>t.taskId);
  return {
    current,
    exceptions:current.filter(t=>t.checksPassed===false||t.assessment?.some(v=>v!=='passed')).map(t=>t.taskId),
    interruptions:stopped.length?{total:stopped.length,covered:stopped.length-unresolved.length,unresolved}:undefined,
    failed:failures.some(t=>!t.interrupted || !t.replacedBy),
    partial:tasks.some(t=>!t.required && !t.parentTaskId && FAILURE_TASK_STATUSES.has(t.status)),
  };
}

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

  // All sources are checked against one snapshot before recording any link.
  linkEvidence(actor:ActorKey, ids:string[], proof:string | {evidenceRef:string;localOnly?:boolean}, reason:string, ownerId?:string) {
    if (!ids.length || new Set(ids).size!==ids.length || !reason.trim() || reason.length>600)
      invalid('INVALID_EVIDENCE','请提供不同的原任务和覆盖依据，最多 600 字');
    const proofId=typeof proof==='string' ? proof :
      required(this.store.getArtifact(proof.evidenceRef),'Artifact',proof.evidenceRef).taskId;
    const {waveId}=required(this.store.getTask(proofId),'Task',proofId);
    const wave=required(this.store.getWave(waveId),'Wave',waveId);
    if (wave.cancelledByUser || (!ownerId && !['failed','succeeded','partial_success'].includes(wave.status)))
      deny('手工关联需等目标结束');
    const tasks=this.store.listTasks({waveId});
    const facts=this.store.deliveryFacts(tasks,waveId);
    const report=facts.get(proofId);
    const localOnly=typeof proof!=='string' && proof.localOnly===true;
    if(localOnly && (!ownerId || !report?.localPassed || !report.assessment?.includes('unverified') ||
        report.assessment.includes('failed') || report.replacedBy))
      deny('局部关联需要复审人明确标注 local_passed 的有效报告，失败和中止不能作为本地通过');
    if (!report?.artifactId || (report.replacedBy && typeof proof==='string') || report.checksPassed===false ||
        (typeof proof!=='string' && proof.evidenceRef!==report.artifactId) ||
        (!localOnly && (!report.assessment?.includes('passed') || report.assessment.some(a=>a!=='passed'))))
      deny('需要本目标明确通过的有效交付，不能重复关联。仅本地通过的复审可用 localOnly:true 保留未验证项。');
    const artifactId=report.artifactId;
    const sources=ids.map(id=>{
      const task=tasks.find(t=>t.taskId===id);
      const old=facts.get(id);
      if (!task?.helper || !old || (localOnly && (old.interrupted || !old.assessment?.includes('failed'))) ||
          (old.replacedBy && (old.interrupted || task.helper.coverage || typeof proof==='string')) || id===proofId ||
          (ownerId && ownerId!==task.helper.parent) ||
          (!old.interrupted && !(task.helper.action==='review' && !task.helper.fix && old.artifactId &&
            (old.checksPassed===false || old.assessment?.some(v=>v!=='passed')))))
        deny('只能关联本目标尚未解决的评审例外或中止任务');
      const item=task.helper.itemId;
      const sourceRevision=item && !old.interrupted
        ? required(this.store.getBoardItem(sharedBoard(this.store,task),item),'Board item',item).revision : undefined;
      const coverage={taskId:proofId,artifactId,reason:reason.trim(),...(localOnly && {localOnly:true}),
        ...(!old.interrupted && {sourceArtifactId:old.artifactId,sourceRevision})};
      return {...task,helper:{...task.helper,coverage}};
    });
    const byId=new Map(sources.map(t=>[t.taskId,t]));
    const updated=this.store.deliveryFacts(tasks.map(t=>byId.get(t.taskId)??t),waveId);
    if (ids.some(id=>updated.get(id)?.replacedBy!==proofId))
      deny('需要同项目、同一委派人的有效后续交付，且复审或补交满足原要求');
    for (const source of sources) {
      this.store.recordCoverage(source,source.helper.coverage);
      this.store.appendEvent('task.evidence_linked',{actor,waveId,taskId:source.taskId,proofId,artifactId,reason:reason.trim(),localOnly});
    }
    return {waveId,taskId:ids[0]!,taskIds:ids,replacedBy:proofId,artifactId,...(localOnly&&{localOnly:true,remaining:report.assessment})};
  }

  /** Compute and persist the authoritative status and headless exit code. */
  evaluateWaveSummary(waveId: string, driving = false): WaveRunSummary {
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
      const refs = ['merge-reacceptance:' + t.taskId + ':' + pending.mergedCommitSha];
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
      ...tasks.filter(t=>!TERMINAL_TASK_STATUSES.has(t.status) && checkConstraints(this.store,t)).map(t=>'inputs:'+t.taskId),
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
          (e) => FAILURE_TASK_STATUSES.has(e.task.status),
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
    const settlement:Pick<WaveRunSummary,'interruptions'|'assessment'|'exceptions'>={};
    const finish = (status: WaveStatus, reason: WaveRunSummary['reason'], exitCode: WaveRunSummary['exitCode'],
      details: Partial<Pick<WaveRunSummary, 'modelRequests' | 'missingDeliveries' | 'pendingHumanInputs'>> = {}): WaveRunSummary => {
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
    if (driving && !wave.cancelledByUser && (uncertain || modelRequests.length || pendingHumanInputs.length || hasAwaitingHumanTask ||
        tasks.some(t=>t.status==='awaiting_review')))
      return finish('running','in_progress',exit.FAILED,{modelRequests});
    if (!wave.cancelledByUser && modelRequests.length) {
      return finish('awaiting_human', 'model_selection', exit.AWAITING_HUMAN, { modelRequests });
    }

    if (pendingHumanInputs.length > 0 || hasAwaitingHumanTask) {
      return finish('awaiting_human', 'user_input', exit.AWAITING_HUMAN);
    }

    if (!hasLiveExec && !wave.cancelledByUser && this.store.getSetting('root')) {
      const missingDeliveries = tasks.filter(t=>t.status==='awaiting_review').map(t=>t.taskId);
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
      const allPaused = this.store.goalControl(waveId).paused || nonTerminalTasks.every(t => t.status === 'paused');
      const liveStatus: WaveStatus = allPaused ? 'paused' : 'running';
      return finish(liveStatus, allPaused ? 'paused' : 'in_progress', allPaused ? exit.AWAITING_HUMAN : exit.FAILED);
    }

    if (!tasks.length) {
      return finish('failed', 'no_tasks', exit.FAILED);
    }

    // All tasks are settled! Compute terminal verdict.
    const facts=this.store.deliveryFacts(tasks,waveId);
    const outcome=deliveryOutcome(tasks.map(t=>({...t,...facts.get(t.taskId),parentTaskId:t.helper?.parent})));
    const flags=new Set(outcome.current.flatMap(t=>t.assessment??[]));
    if ([...flags].some(v=>v!=='passed')) flags.delete('passed');
    if (flags.size) settlement.assessment=[...flags];
    if (outcome.exceptions.length) settlement.exceptions=outcome.exceptions;
    if (outcome.interruptions) settlement.interruptions=outcome.interruptions;
    if (outcome.failed) return finish('failed','required_failed',exit.FAILED);

    // NEVER declare succeeded/partial_success while any unclosed merge reacceptance obligation remains in this Wave!
    if (pendingMergeReacceptanceEntries.length > 0) {
      for (const entry of pendingMergeReacceptanceEntries) {
        for (const ref of entry.refs) {
          if (!pendingReconciliations.includes(ref)) pendingReconciliations.push(ref);
        }
      }
      return finish('awaiting_human', 'needs_reconciliation', exit.AWAITING_HUMAN);
    }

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
