import { usableResult } from '../runtime/delivery.js';
import { command } from '../store/command.js';
import { required, invalid, deny, fail, conflict, fields } from '../support.js';
import type { ActorKey, AgentPrincipal, ResumeIntent, TaskStatus, WaitGroup } from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import { reviewMaterial } from '../runtime/review-material.js';
import { clippedReply, type StoredDependency, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
import {
  findPendingMergeReacceptanceForTask,
  getMergeReacceptanceObligations,
} from '../worktree/reacceptance.js';
import { findUnsettledWorktreeOperationForTask } from '../worktree/worktree-manager.js';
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
  'cancelled',
  'superseded_by_quorum',
]);

// A failed optional helper answers its parent, but can never supply an adopted artifact.
function advisoryFailure(store: WorkspaceStateStore, dep: StoredDependency) {
  if (!dep.targetTaskId || !(open(dep) || dep.stage === 'rejected')) return false;
  const target = store.getTask(dep.targetTaskId);
  return !!target && !target.required && target.helper?.parent === dep.requesterTaskId &&
    TERMINAL_FAILED_TASK_STATUSES.has(target.status);
}

export interface TargetTaskInvalidation {
  readonly targetTaskId: string;
  readonly code: string;
  readonly message: string;
}

export interface TargetTaskValidationOptions {
  /**
   * When `true` (enforced at Wave readiness, all TurnDispatcher dispatch/resume gates, and resume prompt construction),
   * strictly requires the target task to exist, be `succeeded`, and have its LATEST artifact marked `accepted`
   * by an existing producing attempt with `attempt.status === 'succeeded' && attempt.taskRevision === targetTask.revision`.
   */
  readonly requireCompletedArtifact?: boolean;
}

export interface AdoptedTargetSnapshot {
  readonly targetTaskId: string;
  readonly status: StoredTask['status'] | null;
  readonly revision: number | null;
  readonly latestArtifactId: string | null;
  readonly latestArtifactVersionRef: string | null;
  readonly latestArtifactVerdict: string | null;
  readonly producingAttemptRevision: number | null;
  readonly producingAttemptStatus: string | null;
  readonly obligationFingerprint: string;
}

/** Collects all distinct adopted dependency `targetTaskId`s for a waitGroup and/or requester task. */
export function collectAdoptedTargetTaskIds(
  store: WorkspaceStateStore,
  params: { readonly waitGroupId?: string; readonly requesterTaskId?: string },
): string[] {
  const ids = new Set<string>();
  if (params.waitGroupId) {
    for (const dep of store.listDependencies({ waitGroupId: params.waitGroupId })) {
      if (dep.stage === 'adopted' && dep.targetTaskId) ids.add(dep.targetTaskId);
    }
  }
  if (params.requesterTaskId) {
    for (const dep of store.listDependencies({ requesterTaskId: params.requesterTaskId })) {
      if (dep.stage === 'adopted' && dep.targetTaskId) ids.add(dep.targetTaskId);
    }
  }
  return [...ids].sort();
}

/**
 * Shared single-source-of-truth target task validity check used across WaitGroup adoption/evaluation,
 * Wave readiness scheduling, prompt construction, and TurnDispatcher resume/dispatch gates.
 */
// Both prompt assembly and on-demand reads use the same adopted-edge and current-version checks.
export function acceptedDependencyResults(store: WorkspaceStateStore, task: StoredTask,
  resumedGroups?: ReadonlySet<string>, evidenceRef?: string) {
  const targets = new Map<string, boolean>();
  for (const dep of store.listDependencies({ requesterTaskId: task.taskId })) {
    if (!dep.targetTaskId || (dep.stage !== 'adopted' && !advisoryFailure(store, dep))) continue;
    const current = !resumedGroups || resumedGroups.has(dep.waitGroupId);
    targets.set(dep.targetTaskId, current || !!targets.get(dep.targetTaskId));
  }
  const results = [];
  // Bound automatic prompt injection only. Explicit evidence retrieval always returns the full record.
  let remaining = resumedGroups && !evidenceRef ? 8192 : Infinity;
  // New results get the prompt space first. Keep previous long reports by reference.
  for (const [taskId, current] of [...targets].sort((a,b) => Number(b[1]) - Number(a[1]))) {
    const child = store.getTask(taskId);
    if (!child || child.waveId !== task.waveId || (child.helper?.parent !== task.taskId &&
        (child.projectId !== task.projectId || child.projectEpoch !== task.projectEpoch))) continue;
    if (child.status !== 'succeeded') {
      if (!evidenceRef && current && !child.required && child.helper?.parent === task.taskId &&
          TERMINAL_FAILED_TASK_STATUSES.has(child.status)) results.push({taskId,author:child.assignee,status:child.status,advisory:true});
      continue;
    }
    const art = store.listArtifacts(taskId).at(-1);
    if (!art || (evidenceRef && art.artifactId !== evidenceRef) ||
        findTargetTaskInvalidation(store, taskId, { requireCompletedArtifact: true })) continue;
    const material = reviewMaterial(store,child,art.attemptId);
    const entry = {taskId,versionRef:art.versionRef,author:child.assignee,...(material && {material})};
    const size = art.evidence?.length ?? 0;
    const review = child.helper?.action === 'review' || !!material;
    if (!evidenceRef && ((!current && size > 512) || (review && size > 1024) ||
        size > remaining || art.evidence?.includes(clippedReply))) {
      const preview = current && remaining > 0 ? art.evidence?.slice(0, Math.min(remaining, 384)) : undefined;
      remaining -= preview?.length ?? 0;
      results.push({ ...entry, evidenceRef: art.artifactId, ...(preview ? { preview } : {}) });
    } else {
      remaining -= size;
      results.push({ ...entry, evidence: evidenceRef ? store.readEvidence(art) : art.evidence });
    }
  }
  return results;
}

export function findTargetTaskInvalidation(
  store: WorkspaceStateStore,
  targetTaskId: string,
  options?: TargetTaskValidationOptions,
): TargetTaskInvalidation | null {
  const targetTask = store.getTask(targetTaskId);
  if (!targetTask) {
    return {
      targetTaskId,
      code: 'TARGET_TASK_INVALID',
      message: `target task "${targetTaskId}" does not exist`,
    };
  }
  const unsettled = findUnsettledWorktreeOperationForTask(store, targetTask);
  if (unsettled) {
    return {
      targetTaskId,
      code: 'WORKTREE_OPERATION_UNKNOWN',
      message: `target task "${targetTaskId}" has unsettled worktree operation "${unsettled.intentId}" (${unsettled.operationType}:${unsettled.phase})`,
    };
  }
  const pendingReacceptance = findPendingMergeReacceptanceForTask(store, targetTask);
  if (pendingReacceptance) {
    return {
      targetTaskId,
      code: 'MERGE_REACCEPTANCE_REQUIRED',
      message: pendingReacceptance.reason,
    };
  }
  const conflictWt = store
    .listWorktreeRecords({ taskId: targetTask.taskId })
    .find((w) => w.status === 'conflict');
  if (conflictWt) {
    return {
      targetTaskId,
      code: 'WORKTREE_OPERATION_UNKNOWN',
      message: `target task "${targetTaskId}" has unresolved worktree merge conflict on "${conflictWt.worktreeId}"`,
    };
  }
  if (
    targetTask.status === 'needs_reconciliation' ||
    store.listExecutionIntents({ status: 'needs_reconciliation', taskId: targetTask.taskId }).length > 0
  ) {
    return {
      targetTaskId,
      code: 'TARGET_TASK_RECONCILING',
      message: `target task "${targetTaskId}" requires reconciliation before downstream can adopt or resume`,
    };
  }
  if (TERMINAL_FAILED_TASK_STATUSES.has(targetTask.status)) {
    return {
      targetTaskId,
      code: 'TARGET_TASK_INVALID',
      message: `target task "${targetTaskId}" is in non-succeeded terminal status "${targetTask.status}"`,
    };
  }
  const artifacts = store.listArtifacts(targetTask.taskId);
  if (options?.requireCompletedArtifact) {
    if (targetTask.status !== 'succeeded') {
      return {
        targetTaskId,
        code: 'TARGET_TASK_NOT_ACCEPTED',
        message: `target task "${targetTaskId}" is in non-succeeded status "${targetTask.status}" and has not been accepted`,
      };
    }
    const latest = artifacts.at(-1);
    if (!latest) {
      return {
        targetTaskId,
        code: 'TARGET_TASK_NOT_ACCEPTED',
        message: `target task "${targetTaskId}" (rev=${targetTask.revision}) has no accepted artifact`,
      };
    }
    if (!usableResult(latest)) {
      return {
        targetTaskId,
        code: 'TARGET_TASK_NOT_ACCEPTED',
        message: `target task "${targetTaskId}" (rev=${targetTask.revision}) latest artifact "${latest.artifactId}" has verdict "${latest.verdict}" instead of accepted`,
      };
    }
    const producingAttempt = store.getAttempt(latest.attemptId);
    if (
      !producingAttempt ||
      producingAttempt.taskId !== targetTask.taskId ||
      producingAttempt.status !== 'succeeded' ||
      producingAttempt.taskRevision !== targetTask.revision
    ) {
      return {
        targetTaskId,
        code: 'TARGET_TASK_NOT_ACCEPTED',
        message: `target task "${targetTaskId}" (rev=${targetTask.revision}) latest artifact "${latest.artifactId}" producing attempt "${latest.attemptId}" is not succeeded at current revision`,
      };
    }
    return null;
  }
  if (artifacts.length > 0) {
    if (targetTask.status !== 'succeeded') {
      const latest = artifacts.at(-1)!;
      return {
        targetTaskId,
        code: 'TARGET_TASK_NOT_ACCEPTED',
        message: `target task "${targetTaskId}" (status="${targetTask.status}") latest artifact "${latest.artifactId}" has verdict "${latest.verdict}" instead of accepted`,
      };
    }
    const hasAcceptedAtCurrentRevision = artifacts.some((a) => {
      if (!usableResult(a)) return false;
      const att = store.getAttempt(a.attemptId);
      return Boolean(att && att.taskId === targetTask.taskId && att.status === 'succeeded' && att.taskRevision === targetTask.revision);
    });
    if (!hasAcceptedAtCurrentRevision) {
      const latest = artifacts.at(-1)!;
      return {
        targetTaskId,
        code: 'TARGET_TASK_NOT_ACCEPTED',
        message: `target task "${targetTaskId}" (rev=${targetTask.revision}) has no accepted artifact for its current revision (latest="${latest.artifactId}" verdict="${latest.verdict}")`,
      };
    }
  }
  return null;
}

/** Shared resume target invalidation check covering all adopted targets of a waitGroup and/or requester task. */
export function findResumeTargetsInvalidation(
  store: WorkspaceStateStore,
  params: { readonly waitGroupId?: string; readonly requesterTaskId?: string; readonly requireCompletedArtifact?: boolean },
): TargetTaskInvalidation | null {
  for (const targetTaskId of collectAdoptedTargetTaskIds(store, params)) {
    const invalidation = findTargetTaskInvalidation(store, targetTaskId, {
      requireCompletedArtifact: params.requireCompletedArtifact,
    });
    if (invalidation) return invalidation;
  }
  return null;
}

/** Shared resume target validity assertion (throws 409 AgoraCoreError with exact invalidation code if any target is invalid/blocked). */
export function assertResumeTargetsValid(
  store: WorkspaceStateStore,
  params: {
    readonly waitGroupId?: string;
    readonly requesterTaskId?: string;
    readonly context?: string;
    readonly requireCompletedArtifact?: boolean;
  },
): void {
  const invalidation = findResumeTargetsInvalidation(store, {
    ...params,
    requireCompletedArtifact: params.requireCompletedArtifact ?? true,
  });
  if (!invalidation) return;
  const prefix = params.context
    ? `Cannot resume ${params.context}`
    : params.waitGroupId
      ? `Cannot resume waitGroup "${params.waitGroupId}"`
      : `Cannot resume task "${params.requesterTaskId ?? ''}"`;
  conflict(invalidation.code, `${prefix}: ${invalidation.message}`);
}

export function captureAdoptedTargetsSnapshot(
  store: WorkspaceStateStore,
  params: { readonly waitGroupId?: string; readonly requesterTaskId?: string },
): AdoptedTargetSnapshot[] {
  return collectAdoptedTargetTaskIds(store, params).map((targetTaskId) => {
    const target = store.getTask(targetTaskId);
    const latest = target ? store.listArtifacts(targetTaskId).at(-1) : undefined;
    const producingAttempt = latest ? store.getAttempt(latest.attemptId) : undefined;
    const obligationFingerprint = getMergeReacceptanceObligations(store, targetTaskId)
      .map(
        (ob) =>
          `${ob.worktreeId}:${ob.repoRoot ?? ''}:${ob.targetBranch === null ? 'detached' : (ob.targetBranch ?? '')}:${ob.mergedCommitSha}:${(ob.requiredCommitShas ?? []).join(',')}:${ob.status ?? 'pending'}`,
      )
      .join('|');
    return {
      targetTaskId,
      status: target?.status ?? null,
      revision: target?.revision ?? null,
      latestArtifactId: latest?.artifactId ?? null,
      latestArtifactVersionRef: latest?.versionRef ?? null,
      latestArtifactVerdict: latest?.verdict ?? null,
      producingAttemptRevision: producingAttempt?.taskRevision ?? null,
      producingAttemptStatus: producingAttempt?.status ?? null,
      obligationFingerprint,
    };
  });
}

export function haveAdoptedTargetsChanged(
  prev: readonly AdoptedTargetSnapshot[],
  current: readonly AdoptedTargetSnapshot[],
): boolean {
  if (current.length !== prev.length) return true;
  return current.some((cur, idx) => {
    const p = prev[idx]!;
    return (
      cur.targetTaskId !== p.targetTaskId ||
      cur.status !== p.status ||
      cur.revision !== p.revision ||
      cur.latestArtifactId !== p.latestArtifactId ||
      cur.latestArtifactVersionRef !== p.latestArtifactVersionRef ||
      cur.latestArtifactVerdict !== p.latestArtifactVerdict ||
      cur.producingAttemptRevision !== p.producingAttemptRevision ||
      cur.producingAttemptStatus !== p.producingAttemptStatus ||
      cur.obligationFingerprint !== p.obligationFingerprint
    );
  });
}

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

      // A direct helper request may address a sibling project sharing this checkout.
      for (const item of input.items) {
        const handler = this.store.getPrincipal(item.handlerAgentId);
        if (!handler || !handler.active) deny(`Unknown or inactive handler "${item.handlerAgentId}"`);
        if (verified.role === 'worker' && handler.projectId !== verified.projectId &&
            !(item.targetTaskId && this.store.getTask(item.targetTaskId)?.helper?.parent === task.taskId &&
              (this.policyGate.sharesCheckout(handler.projectId, verified.projectId) ||
                (this.policyGate.canContact(handler.projectId,verified.projectId) &&
                  this.store.getTask(item.targetTaskId)?.readOnly === true &&
                  this.store.getTask(item.targetTaskId)?.assignee === handler.agentId))))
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

  /** Checks whether a dependency target task is blocked by an unsettled worktree operation, pending merge reacceptance, or invalid target state. */
  private findTargetTaskBlock(targetTaskId: string): TargetTaskInvalidation | null {
    return findTargetTaskInvalidation(this.store, targetTaskId);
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
      if (input.stage === 'adopted' && dep.targetTaskId) {
        const block = this.findTargetTaskBlock(dep.targetTaskId);
        if (block) {
          conflict(
            block.code,
            `Cannot adopt dependency "${dep.requestId}" on target task "${dep.targetTaskId}": ${block.message}`,
          );
        }
      }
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
      this.store.setSetting('reviewHold:' + taskId, undefined);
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
            if (latestAttempt.status === 'failed') {
              const hasQueuedResume = this.store
                .listResumeIntents('queued')
                .some((ri) => ri.taskId === taskId && ri.taskRevision === task.revision);
              const latestIntent = this.store
                .listExecutionIntents({ taskId })
                .find((ei) => ei.attemptId === latestAttempt.attemptId);
              const wasUndispatchedRollback =
                latestIntent?.status === 'completed' &&
                latestIntent.stopEvidence === 'stopped_clean' &&
                latestIntent.nativeSessionId === null;
              restoredStatus = hasQueuedResume || wasUndispatchedRollback ? 'ready' : 'failed';
            }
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

  /** Trigger ④: Human block (`awaiting_human` / `needs_reconciliation` / worktree settle) resolved -> re-evaluates WaitGroups. */
  onHumanBlockResolved(taskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const touched = new Set<string>(
        this.store.listWaitGroups({ taskId, status: 'collecting' }).map((wg) => wg.waitGroupId),
      );
      for (const dep of this.store.listDependencies({ targetTaskId: taskId })) {
        const wg = this.store.getWaitGroup(dep.waitGroupId);
        if (wg?.status === 'collecting') touched.add(wg.waitGroupId);
        for (const reqWg of this.store.listWaitGroups({ taskId: dep.requesterTaskId, status: 'collecting' })) {
          touched.add(reqWg.waitGroupId);
        }
      }
      return [...touched].map((wgId) => this.evaluateWaitGroup(wgId));
    });
  }

  /** Resolves internal task-bound dependencies (`targetTaskId`) when that target task succeeds (used by presets & parallel branches). */
  onTargetTaskSucceeded(targetTaskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      if (this.findTargetTaskBlock(targetTaskId)) {
        return [];
      }
      const results: WaitGroupEvaluationResult[] = [];
      const deps = this.store.listDependencies({ targetTaskId });
      const touchedWgs = new Set<string>();
      for (const dep of deps) {
        if (open(dep)) {
          this.store.updateDependency(dep.requestId, { stage: 'adopted' });
          touchedWgs.add(dep.waitGroupId);
        } else if (dep.stage === 'adopted') {
          touchedWgs.add(dep.waitGroupId);
          for (const reqWg of this.store.listWaitGroups({ taskId: dep.requesterTaskId, status: 'collecting' })) {
            touchedWgs.add(reqWg.waitGroupId);
          }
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
        if (adoptedCount + deps.filter(d => advisoryFailure(this.store, d)).length >= wg.quorum.threshold) {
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
      // if a resume_intent was claimed without a corresponding execution_intent, re-queue it safely ONLY when its WaitGroup is legally satisfied!
      for (const claimed of this.store.listResumeIntents('claimed')) {
        const task = this.store.getTask(claimed.taskId);
        if (!task || task.status === 'succeeded' || task.status === 'cancelled' || task.revision !== claimed.taskRevision) {
          continue;
        }
        const wg = this.store.getWaitGroup(claimed.waitGroupId);
        if (
          !wg ||
          wg.taskId !== claimed.taskId ||
          wg.taskRevision !== claimed.taskRevision ||
          !wg.originTurnEnded ||
          wg.status !== 'satisfied'
        ) {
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

      const failedHelpers = deps.filter(d => advisoryFailure(this.store, d));
      for (const dep of failedHelpers) {
        if (open(dep)) this.store.updateDependency(dep.requestId, { stage: 'rejected' });
      }
      const replies = adoptedCount + failedHelpers.length;
      const pendingDeps = deps.filter(d => open(d) && !failedHelpers.includes(d));
      const hasTimedOutDeps = deps.some((d) => d.stage === 'timed_out');
      const quorumMet =
        replies >= threshold ||
        (wg.partialPolicy === 'use_partial' && adoptedCount > 0 && !pendingDeps.length && hasTimedOutDeps);

      if (quorumMet) {
        const hasBlockedAdoptedTarget = Boolean(
          findResumeTargetsInvalidation(this.store, { waitGroupId, requesterTaskId: wg.taskId }),
        );
        const blocked =
          ['paused', 'awaiting_human', 'needs_reconciliation'].includes(task.status) ||
          Boolean(findUnsettledWorktreeOperationForTask(this.store, task)) ||
          hasBlockedAdoptedTarget;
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
      if (replies + reachableRemaining >= threshold) return { ...result, reachableRemaining };

      // 3. Unreachable (S + R < K): accurately distinguish true deadlock from ordinary branch failure!
      const isTrueDeadlock = cycleBlockedPending > 0 && replies + reachableRemaining + cycleBlockedPending >= threshold;
      const reason = isTrueDeadlock ? 'deadlock' : 'branch_failed';
      const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, {
        status: 'unreachable',
        unreachableReason: reason,
      });
      if (!TERMINAL_FAILED_TASK_STATUSES.has(task.status) && task.status !== 'succeeded' && task.status !== 'needs_reconciliation') {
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

    // Cancel any excess un-adopted sibling branches & mark dedicated sibling tasks `superseded_by_quorum` (NOT failed!),
    // EXCEPT sibling tasks that already merged or have unsettled worktree / pending merge reacceptance obligations.
    for (const dep of deps) {
      if (open(dep)) {
        this.store.updateDependency(dep.requestId, { stage: 'cancelled' });
        if (dep.targetTaskId) {
          const shared = this.store.listDependencies({ targetTaskId: dep.targetTaskId }).some(other =>
            other.waitGroupId !== wg.waitGroupId && open(other) &&
            this.store.getWaitGroup(other.waitGroupId)?.status === 'collecting');
          if (shared) continue;
          const siblingTask = this.store.getTask(dep.targetTaskId);
          const hasUnclosedMergeObligation =
            Boolean(siblingTask) &&
            (Boolean(findUnsettledWorktreeOperationForTask(this.store, siblingTask!)) ||
              Boolean(findPendingMergeReacceptanceForTask(this.store, siblingTask!)) ||
              this.store
                .listWorktreeRecords({ taskId: siblingTask!.taskId })
                .some((w) => w.status === 'merged' || w.status === 'conflict'));
          if (
            siblingTask &&
            !hasUnclosedMergeObligation &&
            !TERMINAL_FAILED_TASK_STATUSES.has(siblingTask.status) &&
            siblingTask.status !== 'succeeded'
          ) {
            this.store.updateTask(siblingTask.taskId, { status: 'superseded_by_quorum' });
            supersededTaskIds.push(siblingTask.taskId);
          }
        }
      }
    }

    const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, { status: 'satisfied' });
    const { intent } = this.store.insertUniqueResumeIntent(fields(wg, 'taskId', 'waitGroupId', 'taskRevision'));
    const task = this.store.getTask(wg.taskId);
    // A second group can finish after the first resume has already submitted for review.
    // Its queued result must run before the artifact is eligible for acceptance.
    if (task?.revision === wg.taskRevision &&
        ['waiting_dependency', 'running', 'awaiting_review'].includes(task.status)) {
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
      dep.stage === 'adopted' || advisoryFailure(this.store, dep) || (open(dep) &&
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
