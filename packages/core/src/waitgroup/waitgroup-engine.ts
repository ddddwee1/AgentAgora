import { command } from '../store/command.js';
import { required, invalid, deny, fail, conflict, fields } from '../support.js';
import type { ActorKey, AgentPrincipal, ResumeIntent, TaskStatus, WaitGroup } from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { StoredDependency, WorkspaceStateStore } from '../store/state-store.js';
import { ExternalDependencies, type WaitGroupEvaluationResult } from './external-dependencies.js';
export type { WaitGroupEvaluationResult } from './external-dependencies.js';

export interface InternalDependencyRequestItem {
  readonly handlerAgentId: string;
  readonly targetTaskId?: string | null;
  readonly contractId?: string | null;
  readonly versionConstraint?: string | null;
  readonly summary?: string;
}

const open = (d: StoredDependency) => d.stage === 'requested' || d.stage === 'offered';

const TERMINAL_FAILED_TASK_STATUSES = new Set<TaskStatus>([
  'failed',
  'timed_out',
  'budget_exhausted',
  'cancelled',
  'superseded_by_quorum',
]);

/** Coordinate local quorum, pause-aware deadlines and exactly one resume intent per task and wait group. */
export class WaitGroupEngine extends ExternalDependencies {
  private readonly maxPendingWaitGroups: number;

  constructor(params: {
    readonly store: WorkspaceStateStore;
    readonly policyGate: PolicyGate;
    readonly clock?: Clock;
    readonly maxPendingWaitGroups?: number;
  }) {
    super(params.store, params.policyGate, params.clock ?? SystemClock);
    this.maxPendingWaitGroups = params.maxPendingWaitGroups ?? 64;
  }

  /** Register dependencies atomically and enforce one blocking group per task revision and origin turn. */
  requestInternalDependencies(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly taskId: string;
      readonly originTurnId: string;
      readonly quorum: WaitGroup['quorum'];
      readonly deadlineMs?: number | null;
      readonly partialPolicy?: 'fail' | 'use_partial';
      readonly items: readonly InternalDependencyRequestItem[];
    },
  ): { readonly replayed: boolean; readonly waitGroup: WaitGroup; readonly dependencies: StoredDependency[] } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (input.items.length === 0) invalid('INVALID_ARGUMENT', 'WaitGroup must contain at least one dependency item');
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = command(this.store, actorKey, commandId, 'waitgroup.request_internal', input, () => {
      const task = required(this.store.getTask(input.taskId), 'Task', input.taskId);
      if (verified.role === 'worker' && task.projectId !== verified.projectId)
        deny(`Worker "${verified.agentId}" cannot register dependencies for task "${input.taskId}" in project "${task.projectId}"`);

      // Enforce maxPendingWaitGroups limit
      const openCount = this.store.listWaitGroups({ status: 'collecting' }).length;
      if (openCount >= this.maxPendingWaitGroups)
        fail('MAX_WAIT_GROUPS_EXCEEDED', 429, `Pending WaitGroup limit reached (${openCount}/${this.maxPendingWaitGroups})`);

      // v1 invariant: at most 1 active top-level blocking WaitGroup per (taskId, taskRevision, originTurnId)
      const existingSameTurn = this.store
        .listWaitGroups({ taskId: task.taskId, originTurnId: input.originTurnId })
        .find((wg) => wg.taskRevision === task.revision && wg.status === 'collecting');
      if (existingSameTurn) conflict('DUPLICATE_TURN_WAIT_GROUP',
        `Task "${task.taskId}" (rev=${task.revision}, turn=${input.originTurnId}) already has an active WaitGroup "${existingSameTurn.waitGroupId}"`);

      // Validate worker can only address own project's PM or same-project worker
      for (const item of input.items) {
        const handler = this.store.getPrincipal(item.handlerAgentId);
        if (!handler || !handler.active) deny(`Unknown or inactive handler "${item.handlerAgentId}"`);
        if (verified.role === 'worker' && handler.projectId !== verified.projectId)
          deny(`Worker "${verified.agentId}" cannot register dependency directly with cross-project agent "${item.handlerAgentId}"`);
      }

      const deadlineAt =
        input.deadlineMs != null ? this.clock.now() + input.deadlineMs : null;

      const waitGroup = this.store.createWaitGroup({
        taskId: task.taskId,
        taskRevision: task.revision,
        originTurnId: input.originTurnId,
        quorum: input.quorum,
        deadlineAt,
        partialPolicy: input.partialPolicy ?? 'fail',
      });

      const dependencies = input.items.map((item) =>
        this.store.createDependency({
          waitGroupId: waitGroup.waitGroupId,
          requesterTaskId: task.taskId,
          requesterAgentId: verified.agentId,
          handlerAgentId: item.handlerAgentId,
          targetTaskId: item.targetTaskId ?? null,
          contractId: item.contractId ?? null,
          versionConstraint: item.versionConstraint ?? null,
          summary: item.summary ?? null,
          deadlineAt,
        }),
      );

      return { waitGroup, dependencies };
    });

    return { replayed, ...result };
  }

  /** Resolve an internal dependency and immediately reevaluate its group. */
  resolveInternalDependency(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly requestId: string;
      readonly stage: 'adopted' | 'rejected' | 'cancelled' | 'timed_out';
      readonly adoptedRevision?: number;
    },
  ): { readonly replayed: boolean; readonly evaluation: WaitGroupEvaluationResult } {
    const { replayed, result } = command(this.store, actorKey, commandId, 'dependency.resolve_internal', input, () => {
      const dep = required(this.store.getDependency(input.requestId), 'Dependency', input.requestId);
      // Once adopted, never revert or double-count
      if (dep.stage !== 'adopted') {
        this.store.updateDependency(dep.requestId, {
          stage: input.stage,
          ...(input.adoptedRevision !== undefined ? { adoptedContractRevision: input.adoptedRevision } : {}),
        });
        if (input.stage === 'adopted' && dep.contractId && input.adoptedRevision !== undefined) {
          this.store.upsertTaskContractAdoption({
            taskId: dep.requesterTaskId,
            contractId: dep.contractId,
            adoptedContractRevision: input.adoptedRevision,
          });
        }
      }
      return this.evaluateWaitGroup(dep.waitGroupId);
    });
    return { replayed, evaluation: result };
  }

  /** When the origin ends, preserve dependency waits across pause and resume. */
  markOriginTurnEnded(turnId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const groups = this.store.listWaitGroups({ originTurnId: turnId });
      const results: WaitGroupEvaluationResult[] = [];
      for (const wg of groups) {
        this.store.updateWaitGroup(wg.waitGroupId, { originTurnEnded: true });
        const task = this.store.getTask(wg.taskId);
        if (task && wg.status === 'collecting') {
          if (task.status === 'running') {
            this.store.updateTask(task.taskId, { status: 'waiting_dependency' });
          } else if (task.status === 'paused' && task.prePauseStatus === 'running') {
            // Origin turn ended while task was paused: update prePauseStatus so unpause restores true state!
            this.store.updateTask(task.taskId, { prePauseStatus: 'waiting_dependency' });
          }
        }
        results.push(this.evaluateWaitGroup(wg.waitGroupId));
      }
      return results;
    });
  }

  /** Freeze remaining deadline time while retaining groups and queued resumes. */
  pauseTask(actorKey: ActorKey, commandId: string, taskId: string): { readonly replayed: boolean; readonly paused: boolean } {
    const { replayed, result } = command(this.store, actorKey, commandId, 'task.pause', { taskId }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      if (task.status === 'paused') return true;
      if (TERMINAL_FAILED_TASK_STATUSES.has(task.status) || task.status === 'succeeded') {
        return false;
      }
      const now = this.clock.now();
      this.store.updateTask(taskId, {
        status: 'paused',
        prePauseStatus: task.status,
        pausedAt: now,
      });
      for (const wg of this.store.listWaitGroups({ taskId, status: 'collecting' })) {
        if (wg.deadlineAt !== null) {
          const remaining = Math.max(0, wg.deadlineAt - now);
          this.store.updateWaitGroup(wg.waitGroupId, {
            deadlineAt: null,
            pausedRemainingMs: remaining,
          });
        }
      }
      return true;
    });
    return { replayed, paused: result };
  }

  /** Restore deadlines and reevaluate groups after unpausing. */
  unpauseTask(
    actorKey: ActorKey,
    commandId: string,
    taskId: string,
  ): { readonly replayed: boolean; readonly evaluations: WaitGroupEvaluationResult[] } {
    const { replayed, result } = command(this.store, actorKey, commandId, 'task.unpause', { taskId }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      if (task.status !== 'paused') return [];
      const now = this.clock.now();
      const taskGroups = this.store.listWaitGroups({ taskId });
      let restoredStatus: TaskStatus = task.prePauseStatus ?? 'ready';
      if (restoredStatus === 'awaiting_human') {
        const blockingInputs = this.store.listUserInputs({ taskId }).filter((u) => u.isBlocking);
        const hasPendingBlocking = blockingInputs.some((u) => u.status === 'pending');
        if (!hasPendingBlocking) {
          const latestBlocking = blockingInputs.at(-1);
          const hasEndedCollecting = taskGroups.some((wg) => wg.status === 'collecting' && wg.originTurnEnded);
          if (latestBlocking?.status === 'answered') {
            restoredStatus = hasEndedCollecting ? 'waiting_dependency' : 'ready';
          } else if (latestBlocking?.status === 'expired') {
            restoredStatus = 'timed_out';
          } else if (latestBlocking?.status === 'cancelled') {
            restoredStatus = 'cancelled';
          } else {
            restoredStatus = hasEndedCollecting ? 'waiting_dependency' : 'ready';
          }
        }
      } else if (restoredStatus === 'running') {
        const hasEndedCollecting = taskGroups.some((wg) => wg.status === 'collecting' && wg.originTurnEnded);
        if (hasEndedCollecting) {
          restoredStatus = 'waiting_dependency';
        } else {
          const attempts = this.store.listAttempts(taskId);
          const hasLiveAttempt = attempts.some((a) => a.status === 'running' || a.status === 'cancelling');
          if (!hasLiveAttempt && attempts.length > 0) {
            const latestAttempt = attempts.at(-1)!;
            if (latestAttempt.status === 'failed') restoredStatus = 'failed';
            else if (latestAttempt.status === 'cancelled') restoredStatus = 'cancelled';
            else if (latestAttempt.status === 'succeeded') restoredStatus = 'awaiting_review';
            else if (latestAttempt.status === 'needs_reconciliation') restoredStatus = 'needs_reconciliation';
          }
        }
      }
      this.store.updateTask(taskId, {
        status: restoredStatus,
        prePauseStatus: null,
        pausedAt: null,
      });
      const evaluations: WaitGroupEvaluationResult[] = [];
      for (const wg of taskGroups) {
        if (wg.status === 'collecting' && wg.pausedRemainingMs !== null && wg.pausedRemainingMs !== undefined) {
          this.store.updateWaitGroup(wg.waitGroupId, {
            deadlineAt: now + wg.pausedRemainingMs,
            pausedRemainingMs: null,
          });
        }
        if (wg.status === 'collecting') {
          evaluations.push(this.evaluateWaitGroup(wg.waitGroupId));
        }
      }
      return evaluations;
    });
    return { replayed, evaluations: result };
  }

  /** Trigger ④: Human block (`awaiting_human` / `needs_reconciliation`) resolved -> re-evaluates WaitGroups. */
  onHumanBlockResolved(taskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => this.store.listWaitGroups({ taskId, status: 'collecting' })
      .map(wg => this.evaluateWaitGroup(wg.waitGroupId)));
  }

  /** Resolves internal task-bound dependencies (`targetTaskId`) when that target task succeeds (used by presets & parallel branches). */
  onTargetTaskSucceeded(targetTaskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const results: WaitGroupEvaluationResult[] = [];
      const deps = this.store.listDependencies({ targetTaskId });
      const touchedWgs = new Set<string>();
      for (const dep of deps) {
        if (open(dep)) {
          this.store.updateDependency(dep.requestId, { stage: 'adopted' });
          touchedWgs.add(dep.waitGroupId);
        }
      }
      for (const wgId of touchedWgs) {
        results.push(this.evaluateWaitGroup(wgId));
      }
      return results;
    });
  }

  /** Trigger ⑤: Sweeps overdue collecting WaitGroups using the SAME satisfaction & originTurnEnded gate as evaluateWaitGroup. */
  sweepDeadlines(now = this.clock.now()): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const results: WaitGroupEvaluationResult[] = [];
      const openGroups = this.store.listWaitGroups({ status: 'collecting' });
      for (const wg of openGroups) {
        if (wg.deadlineAt === null || wg.deadlineAt > now) continue;
        const task = this.store.getTask(wg.taskId);
        if (task?.status === 'paused') continue;

        const deps = this.store.listDependencies({ waitGroupId: wg.waitGroupId });
        const adoptedCount = deps.filter((d) => d.stage === 'adopted').length;

        // If replies ALREADY reached quorum before deadline, NEVER time out!
        // Clear deadline and route through unified evaluateWaitGroup (still waits for originTurnEnded!).
        if (adoptedCount >= wg.quorum.threshold) {
          this.store.updateWaitGroup(wg.waitGroupId, { deadlineAt: null });
          results.push(this.evaluateWaitGroup(wg.waitGroupId));
          continue;
        }

        // Only settle still-missing replies as timed_out, then clear deadline
        for (const dep of deps) {
          if (open(dep)) {
            this.store.updateDependency(dep.requestId, { stage: 'timed_out' });
          }
        }
        this.store.updateWaitGroup(wg.waitGroupId, { deadlineAt: null });

        if (wg.partialPolicy === 'use_partial' && adoptedCount > 0) {
          // Partial adoption MUST still pass through unified originTurnEnded / pause / human-block checks!
          results.push(this.evaluateWaitGroup(wg.waitGroupId));
        } else {
          const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, {
            status: 'timed_out',
            unreachableReason: 'timed_out',
          });
          if (task && !TERMINAL_FAILED_TASK_STATUSES.has(task.status) && task.status !== 'succeeded') {
            this.store.updateTask(task.taskId, { status: 'timed_out' });
          }
          results.push({
            waitGroup: updatedWg,
            adoptedCount,
            reachableRemaining: 0,
            threshold: wg.quorum.threshold,
            supersededTaskIds: [],
          });
        }
      }
      return results;
    });
  }

  /** Recover orphaned resume claims, then reevaluate deadlines and open groups. */
  recoverOnStartup(now = this.clock.now()): {
    readonly evaluations: WaitGroupEvaluationResult[];
    readonly queuedResumeIntents: ResumeIntent[];
  } {
    return this.store.transaction(() => {
      // Defensive recovery for Crash Point 1 ("已领取续跑尚无外部意图"):
      // if a resume_intent was claimed without a corresponding execution_intent, re-queue it safely!
      for (const claimed of this.store.listResumeIntents('claimed')) {
        const task = this.store.getTask(claimed.taskId);
        if (!task || task.status === 'succeeded' || task.status === 'cancelled' || task.revision !== claimed.taskRevision) {
          continue;
        }
        const taskIntents = this.store.listExecutionIntents({ taskId: claimed.taskId });
        const hasExecutionIntentAfterClaim = taskIntents.some((ei) => ei.createdAt >= claimed.createdAt);
        if (!hasExecutionIntentAfterClaim) {
          this.store.requeueResumeIntent(claimed.intentId);
        }
      }

      const evaluations = this.sweepDeadlines(now);
      for (const wg of this.store.listWaitGroups({ status: 'collecting' })) {
        evaluations.push(this.evaluateWaitGroup(wg.waitGroupId));
      }
      return { evaluations, queuedResumeIntents: this.store.listResumeIntents('queued') };
    });
  }

  /** Recompute quorum, reachability and the origin-turn gate in one transaction. */
  override evaluateWaitGroup(waitGroupId: string): WaitGroupEvaluationResult {
    return this.store.transaction(() => {
      const wg = required(this.store.getWaitGroup(waitGroupId), 'WaitGroup', waitGroupId);

      const deps = this.store.listDependencies({ waitGroupId });
      const adoptedCount = deps.filter((d) => d.stage === 'adopted').length;
      const threshold = wg.quorum.threshold;
      const result: WaitGroupEvaluationResult = {
        waitGroup: wg, threshold, adoptedCount, reachableRemaining: 0, supersededTaskIds: [],
      };

      if (wg.status !== 'collecting') {
        const existingIntent = this.store.getResumeIntentByTaskAndWaitGroup(wg.taskId, wg.waitGroupId);
        return existingIntent ? { ...result, resumeIntent: existingIntent } : result;
      }

      const task = this.store.getTask(wg.taskId);
      if (!task || task.status === 'cancelled' || task.revision !== wg.taskRevision) {
        const cancelledWg = this.store.updateWaitGroup(wg.waitGroupId, {
          status: 'cancelled',
          unreachableReason: 'cancelled',
        });
        return { ...result, waitGroup: cancelledWg };
      }

      // 1. Check replies satisfied (either S >= K, OR deadline settled missing replies with partialPolicy='use_partial' and S > 0)
      const pendingDeps = deps.filter(open);
      const hasTimedOutDeps = deps.some((d) => d.stage === 'timed_out');
      const quorumMet =
        adoptedCount >= threshold ||
        (wg.partialPolicy === 'use_partial' && adoptedCount > 0 && !pendingDeps.length && hasTimedOutDeps);

      if (quorumMet) {
        const blocked = ['paused', 'awaiting_human', 'needs_reconciliation'].includes(task.status);
        return !wg.originTurnEnded || blocked ? result : this.satisfyWaitGroup(wg, adoptedCount, 0);
      }

      const progressable = this.computeProgressableTasks();
      let reachableRemaining = 0;
      let cycleBlockedPending = 0;
      for (const { targetTaskId } of pendingDeps) {
        const target = targetTaskId && this.store.getTask(targetTaskId);
        if (targetTaskId && (!target || TERMINAL_FAILED_TASK_STATUSES.has(target.status))) continue;
        if (!target || progressable.has(target.taskId)) reachableRemaining++;
        else cycleBlockedPending++;
      }
      if (adoptedCount + reachableRemaining >= threshold) return { ...result, reachableRemaining };

      // 3. Unreachable (S + R < K): accurately distinguish true deadlock from ordinary branch failure!
      const isTrueDeadlock = cycleBlockedPending > 0 && adoptedCount + reachableRemaining + cycleBlockedPending >= threshold;
      const reason = isTrueDeadlock ? 'deadlock' : 'branch_failed';
      const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, {
        status: 'unreachable',
        unreachableReason: reason,
      });
      if (!TERMINAL_FAILED_TASK_STATUSES.has(task.status) && task.status !== 'succeeded') {
        this.store.updateTask(task.taskId, { status: 'failed' });
      }
      this.store.appendEvent('wait_group.unreachable', {
        waitGroupId: wg.waitGroupId,
        taskId: wg.taskId,
        reason,
        adoptedCount,
        reachableRemaining,
        threshold,
      });

      return { ...result, waitGroup: updatedWg, reachableRemaining };
    });
  }

  private satisfyWaitGroup(
    wg: WaitGroup,
    adoptedCount: number,
    reachableRemaining: number,
  ): WaitGroupEvaluationResult {
    const deps = this.store.listDependencies({ waitGroupId: wg.waitGroupId });
    const supersededTaskIds: string[] = [];

    // Cancel any excess un-adopted sibling branches & mark dedicated sibling tasks `superseded_by_quorum` (NOT failed!)
    for (const dep of deps) {
      if (open(dep)) {
        this.store.updateDependency(dep.requestId, { stage: 'cancelled' });
        if (dep.targetTaskId) {
          const siblingTask = this.store.getTask(dep.targetTaskId);
          if (siblingTask && !TERMINAL_FAILED_TASK_STATUSES.has(siblingTask.status) && siblingTask.status !== 'succeeded') {
            this.store.updateTask(siblingTask.taskId, { status: 'superseded_by_quorum' });
            supersededTaskIds.push(siblingTask.taskId);
          }
        }
      }
    }

    const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, { status: 'satisfied' });
    const { intent } = this.store.insertUniqueResumeIntent(fields(wg, 'taskId', 'waitGroupId', 'taskRevision'));
    const task = this.store.getTask(wg.taskId);
    if (task && (task.status === 'waiting_dependency' || task.status === 'running')) {
      this.store.updateTask(task.taskId, { status: 'ready' });
    }

    return {
      waitGroup: updatedWg,
      adoptedCount,
      reachableRemaining,
      threshold: wg.quorum.threshold,
      resumeIntent: intent,
      supersededTaskIds,
    };
  }

  /** Grow the reachable set from unblocked tasks until no further quorum can be reached. */

  private computeProgressableTasks(): Set<string> {
    const groups = new Map<string, WaitGroup[]>();
    const replies = new Map<string, StoredDependency[]>();
    for (const wg of this.store.listWaitGroups({ status: 'collecting' })) {
      const list = groups.get(wg.taskId) ?? [];
      list.push(wg);
      groups.set(wg.taskId, list);
      replies.set(wg.waitGroupId, this.store.listDependencies({ waitGroupId: wg.waitGroupId }));
    }
    const live = this.store.listTasks().filter(t => !TERMINAL_FAILED_TASK_STATUSES.has(t.status));
    const reachable = new Set(live.filter(t => !groups.has(t.taskId)).map(t => t.taskId));
    const canReachThreshold = (wg: WaitGroup) => replies.get(wg.waitGroupId)!.filter(dep =>
      dep.stage === 'adopted' || (open(dep) &&
        (!dep.targetTaskId || reachable.has(dep.targetTaskId)))).length >= wg.quorum.threshold;
    let before;
    do {
      before = reachable.size;
      for (const { taskId } of live) {
        if (!reachable.has(taskId) && groups.get(taskId)?.every(canReachThreshold)) reachable.add(taskId);
      }
    } while (before !== reachable.size);
    return reachable;
  }
}
