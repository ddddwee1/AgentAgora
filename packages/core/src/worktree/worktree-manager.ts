import { command } from '../store/command.js';
import { required, conflict, invalid, deny, fields } from '../support.js';
import type { AutomaticTree } from './automatic-tree.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type ActorKey, type AgentPrincipal, type Artifact, formatAgentActorKey, type WorktreeReconcileAction, type WorktreeRecord } from '@agora/protocol';
export type { WorktreeReconcileAction };
import { type Clock, SystemClock } from '../clock.js';
import { assertSafeRelativePath, computeFileMapDigest } from '../commons/tool-snapshot.js';
import { EntityNotFoundError, IdempotencyConflictError, PolicyForbiddenError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type {
  DirectoryLockRecord, StoredTask, WorktreeOperationIntentRecord, WorktreeOperationPhase, WorktreeOperationType,
  WorkspaceStateStore,
} from '../store/state-store.js';
import {
  runGit, probeGit, readGitBranchState, hasGitInProgressOperation, isAncestor, alreadyMerged, verifyRemoval,
  verifyPrepareDepsReceipt, isProcessAlive,
} from './git.js';
import { assertAffectedMergeTargetsValid, requireReacceptance, settled } from './reacceptance.js';
export { runGit } from './git.js';

export type WorktreeOperationCrashPoint = 'after_intent_before_git' | 'during_install' | 'after_git_before_commit';

export class WorktreeSimulatedCrashError extends Error {
  constructor(
    readonly operationType: WorktreeOperationType,
    readonly crashPoint: WorktreeOperationCrashPoint,
    readonly intentId: string,
  ) {
    super(`Simulated crash during worktree ${operationType} at "${crashPoint}" (intent=${intentId})`);
    this.name = 'WorktreeSimulatedCrashError';
  }
}

export const UNSETTLED_WORKTREE_OPERATION_PHASES: ReadonlySet<WorktreeOperationPhase> = new Set([
  'prepared_intent',
  'executing',
  'verifying',
  'unknown',
]);

export function isWorktreeOperationUnsettled(phase: WorktreeOperationPhase): boolean {
  return UNSETTLED_WORKTREE_OPERATION_PHASES.has(phase);
}

/** Finds any unsettled worktree operation affecting a task directly, via its worktrees/targetDir, or via a sibling merge on the same repo root in the same wave. */
export function findUnsettledWorktreeOperationForTask(
  store: WorkspaceStateStore,
  task: Pick<StoredTask, 'taskId' | 'waveId' | 'targetDir'>,
): WorktreeOperationIntentRecord | null {
  const unsettledOps = store
    .listWorktreeOperationIntents()
    .filter((op) => isWorktreeOperationUnsettled(op.phase));
  if (unsettledOps.length === 0) return null;
  const taskWorktrees = store.listWorktreeRecords({ taskId: task.taskId }).filter((w) => w.status !== 'removed');
  const taskWorktreeIds = new Set(taskWorktrees.map((w) => w.worktreeId));
  const auto = store.getSetting<AutomaticTree>('autoTree:' + task.taskId);
  if (auto?.id) taskWorktreeIds.add(auto.id);
  const normalizedTargetDir = task.targetDir ? resolve(task.targetDir) : null;
  const mergedRepoRoots = new Set(
    taskWorktrees.filter((w) => w.status === 'merged').map((w) => resolve(w.repoRoot)),
  );
  for (const op of unsettledOps) {
    if (op.taskId === task.taskId) return op;
    if (taskWorktreeIds.has(op.worktreeId)) return op;
    if (normalizedTargetDir) {
      if (resolve(op.targetDir) === normalizedTargetDir) return op;
      if (op.sourceTargetDir && resolve(op.sourceTargetDir) === normalizedTargetDir) return op;
    }
    if (op.operationType === 'merge' && mergedRepoRoots.has(resolve(op.targetDir))) {
      const opTask = store.getTask(op.taskId);
      if (opTask && opTask.waveId === task.waveId) return op;
    }
  }
  return null;
}

const VALID_RECONCILE_ACTIONS: ReadonlySet<string> = new Set(['observe', 'confirm_completed', 'confirm_aborted']);

function isMergeCommitForSource(
  repoDir: string,
  headSha: string,
  originalHeadSha: string | null,
  pinnedSourceSha: string | null,
): boolean {
  if (!headSha || !originalHeadSha || !pinnedSourceSha) return false;
  const parentsLine = probeGit(repoDir, ['rev-list', '--parents', '-n', '1', headSha]);
  const parents = parentsLine ? parentsLine.split(/\s+/).slice(1) : [];
  if (parents.length === 2 && parents[0] === originalHeadSha && parents[1] === pinnedSourceSha) {
    return true;
  }
  return headSha === originalHeadSha && isAncestor(repoDir, pinnedSourceSha, headSha);
}

export interface WorktreeOperationInspection {
  readonly intent: WorktreeOperationIntentRecord;
  readonly lock: DirectoryLockRecord | null;
  readonly sourceLock: DirectoryLockRecord | null;
  readonly depsReceiptValid: boolean;
  readonly processRunning: boolean;
  readonly processStopped: boolean;
  readonly git: {
    readonly branch: string | null;
    readonly branchReadable: boolean;
    readonly branchError: string | null;
    readonly headSha: string | null;
    readonly dirty: boolean;
    readonly dirtyTracked: boolean;
    readonly inProgressOp: string | null;
    readonly matchesOriginalHead: boolean;
    readonly matchesTargetVersion: boolean;
    readonly branchMergedIntoHead: boolean;
  };
  readonly suggestedAction: 'confirm_completed' | 'confirm_aborted' | 'manual_cleanup_required';
}

export interface WorktreeManagerOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly lockManager: DirectoryWriteLockManager;
  readonly worktreeBaseDir: string;
  readonly clock?: Clock;
}

/** Separate physical write roots allow parallel work. Project read boundaries remain an adapter responsibility. */
export class WorktreeManager {
  readonly worktreeBaseDir: string;
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly lockManager: DirectoryWriteLockManager;
  private readonly clock: Clock;
  private readonly activeOperations = new Set<string>();

  constructor(options: WorktreeManagerOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.lockManager = options.lockManager;
    this.worktreeBaseDir = resolve(options.worktreeBaseDir);
    this.clock = options.clock ?? SystemClock;
  }

  markOperationActive(intentId: string): void {
    this.activeOperations.add(intentId);
  }

  markOperationInactive(intentId: string): void {
    this.activeOperations.delete(intentId);
  }

  isOperationActive(intentId: string): boolean {
    return this.activeOperations.has(intentId);
  }

  private isOperationProcessRunning(intent: WorktreeOperationIntentRecord): boolean {
    if (this.activeOperations.has(intent.intentId)) return true;
    if (intent.processPid !== null && isProcessAlive(intent.processPid)) return true;
    return false;
  }

  private isOperationProcessStopped(intent: WorktreeOperationIntentRecord): boolean {
    if (this.isOperationProcessRunning(intent)) return false;
    if (intent.processPid !== null && !isProcessAlive(intent.processPid)) return true;
    return intent.processStopped;
  }

  /** Finds any unsettled (`prepared_intent` / `executing` / `verifying` / `unknown`) worktree operation for the scope. */
  findUnsettledOperation(filter: {
    readonly worktreeId?: string;
    readonly taskId?: string;
    readonly targetDir?: string;
  }): WorktreeOperationIntentRecord | null {
    const normalizedTarget = filter.targetDir ? resolve(filter.targetDir) : undefined;
    for (const op of this.store.listWorktreeOperationIntents()) {
      if (!isWorktreeOperationUnsettled(op.phase)) continue;
      if (filter.worktreeId && op.worktreeId === filter.worktreeId) return op;
      if (filter.taskId && op.taskId === filter.taskId) return op;
      if (normalizedTarget) {
        if (resolve(op.targetDir) === normalizedTarget) return op;
        if (op.sourceTargetDir && resolve(op.sourceTargetDir) === normalizedTarget) return op;
        const wt = this.store.getWorktreeRecord(op.worktreeId);
        if (wt && (resolve(wt.worktreePath) === normalizedTarget || resolve(wt.repoRoot) === normalizedTarget)) {
          return op;
        }
      }
    }
    return null;
  }

  listWorktreeOperations(filter?: {
    readonly worktreeId?: string;
    readonly taskId?: string;
    readonly phase?: WorktreeOperationPhase;
  }): WorktreeOperationIntentRecord[] {
    return this.store.listWorktreeOperationIntents(filter);
  }

  /** Startup recovery check: transitions crash-interrupted worktree operations to `unknown`, preserves protected locks, and pauses bound tasks (manual & automatic). */
  recoverOperationsOnBoot(): string[] {
    return this.store.transaction(() => {
      const recovered: string[] = [];
      for (const op of this.store.listWorktreeOperationIntents()) {
        if (!isWorktreeOperationUnsettled(op.phase)) continue;
        this.lockManager.markReconciliationProtected(op.targetDir, op.writeGeneration);
        if (op.sourceTargetDir && op.sourceWriteGeneration !== null) {
          this.lockManager.markReconciliationProtected(op.sourceTargetDir, op.sourceWriteGeneration);
        }
        const note =
          op.outcomeNote ??
          `Worktree ${op.operationType} interrupted during phase "${op.phase}"; verify Git state and reconcile before retrying`;
        if (op.phase !== 'unknown') {
          const stopped =
            op.phase === 'prepared_intent'
              ? true
              : op.processPid !== null
                ? !isProcessAlive(op.processPid)
                : op.processStopped;
          this.store.updateWorktreeOperationIntent(op.intentId, {
            phase: 'unknown',
            outcomeNote: note,
            processStopped: stopped,
            ...(stopped ? { processPid: null } : {}),
          });
          this.store.appendEvent('worktree.operation_unknown', {
            intentId: op.intentId,
            operationType: op.operationType,
            worktreeId: op.worktreeId,
            taskId: op.taskId,
            targetDir: op.targetDir,
            writeGeneration: op.writeGeneration,
            reason: note,
          });
        }
        const auto = this.store.getSetting<AutomaticTree>('autoTree:' + op.taskId);
        if (auto && auto.id === op.worktreeId && !auto.issue) {
          this.store.setSetting('autoTree:' + op.taskId, {
            ...auto,
            issue: `WORKTREE_OPERATION_UNKNOWN · ${note}`,
          });
        }
        const task = this.store.getTask(op.taskId);
        if (task && ['pending', 'ready'].includes(task.status)) {
          this.store.updateTask(task.taskId, {
            status: 'paused',
            prePauseStatus: task.status,
            pausedAt: this.clock.now(),
          });
        }
        recovered.push(op.intentId);
      }
      return recovered;
    });
  }

  /** Non-mutating live Git + lock inspection for an unsettled or reconciled worktree operation intent. */
  inspectWorktreeOperation(intentId: string): WorktreeOperationInspection {
    const intent = required(this.store.getWorktreeOperationIntent(intentId), 'WorktreeOperationIntent', intentId);
    const lock = this.lockManager.inspect(intent.targetDir);
    const sourceLock = intent.sourceTargetDir ? this.lockManager.inspect(intent.sourceTargetDir) : null;
    const processRunning = this.isOperationProcessRunning(intent);
    const processStopped = this.isOperationProcessStopped(intent);
    const depsReceiptValid =
      intent.operationType === 'prepare' ? verifyPrepareDepsReceipt(intent.targetDir, intent) : true;
    const inProgressOp = existsSync(intent.targetDir) ? hasGitInProgressOperation(intent.targetDir) : 'dir_missing';
    const branchState =
      inProgressOp === 'dir_missing'
        ? ({ ok: false, error: 'Target directory is missing' } as const)
        : readGitBranchState(intent.targetDir);
    const branch = branchState.ok ? branchState.branch : null;
    const branchReadable = branchState.ok;
    const branchError = branchState.ok ? null : branchState.error;
    const headSha = inProgressOp === 'dir_missing' ? null : probeGit(intent.targetDir, ['rev-parse', 'HEAD']);
    const dirtyPorcelain = inProgressOp === 'dir_missing' ? null : probeGit(intent.targetDir, ['status', '--porcelain', '--untracked-files=normal']);
    const dirtyTrackedPorcelain = inProgressOp === 'dir_missing' ? null : probeGit(intent.targetDir, ['status', '--porcelain', '--untracked-files=no']);
    const dirty = dirtyPorcelain === null ? true : dirtyPorcelain.length > 0;
    const dirtyTracked = dirtyTrackedPorcelain === null ? true : dirtyTrackedPorcelain.length > 0;
    const matchesOriginalHead = Boolean(headSha && intent.originalHeadSha && headSha === intent.originalHeadSha);
    const matchesTargetVersion = Boolean(headSha && intent.targetVersion && headSha === intent.targetVersion);
    // Exact branch/detached-HEAD consistency: branch state MUST be readable, and if originally detached (`null`), current MUST be verified detached (`null`).
    const branchMatches = inProgressOp !== 'dir_missing' && branchReadable && branch === intent.originalBranch;
    const matchesExpectedMergeTarget = !intent.targetVersion || headSha === intent.targetVersion;
    const branchMergedIntoHead = Boolean(
      intent.operationType === 'merge' &&
      headSha &&
      inProgressOp === null &&
      branchMatches &&
      matchesExpectedMergeTarget &&
      isMergeCommitForSource(intent.targetDir, headSha, intent.originalHeadSha, intent.approvedSha),
    );
    let suggestedAction: WorktreeOperationInspection['suggestedAction'] = 'manual_cleanup_required';
    if (!processRunning && inProgressOp === null && branchMatches) {
      if (intent.operationType === 'prepare') {
        if (!dirty && matchesTargetVersion && depsReceiptValid) suggestedAction = 'confirm_completed';
        else if (!dirty && matchesOriginalHead && processStopped) suggestedAction = 'confirm_aborted';
      } else {
        if (!dirtyTracked && branchMergedIntoHead) suggestedAction = 'confirm_completed';
        else if (!dirtyTracked && matchesOriginalHead && processStopped) suggestedAction = 'confirm_aborted';
      }
    }
    return {
      intent,
      lock,
      sourceLock,
      depsReceiptValid,
      processRunning,
      processStopped,
      git: {
        branch,
        branchReadable,
        branchError,
        headSha,
        dirty,
        dirtyTracked,
        inProgressOp,
        matchesOriginalHead,
        matchesTargetVersion,
        branchMergedIntoHead,
      },
      suggestedAction,
    };
  }

  private assertAndReleaseIntentLocks(intent: WorktreeOperationIntentRecord): boolean {
    const verifyOwned = (dir: string, expectedGen: number, label: string) => {
      const normalized = resolve(dir);
      const persisted = this.store.getDirectoryLock(normalized);
      if (!persisted) {
        conflict(
          'WORKTREE_LOCK_MISSING',
          `Expected ${label} lock on "${normalized}" for intent "${intent.intentId}" (gen=${expectedGen}) is missing`,
        );
      }
      if (
        persisted.intentId !== intent.intentId ||
        persisted.holderAgentId !== intent.holderAgentId ||
        persisted.writeGeneration !== expectedGen
      ) {
        conflict(
          'WORKTREE_LOCK_OWNERSHIP_MISMATCH',
          `${label} lock on "${normalized}" is held by intent="${persisted.intentId}" holder="${persisted.holderAgentId}" gen=${persisted.writeGeneration}; expected intent="${intent.intentId}" holder="${intent.holderAgentId}" gen=${expectedGen}`,
        );
      }
    };

    verifyOwned(intent.targetDir, intent.writeGeneration, 'primary');
    if (intent.sourceTargetDir && intent.sourceWriteGeneration !== null) {
      verifyOwned(intent.sourceTargetDir, intent.sourceWriteGeneration, 'source');
    }

    const owner = { intentId: intent.intentId, holderAgentId: intent.holderAgentId };
    const primaryReleased = this.lockManager.release(intent.targetDir, intent.writeGeneration, owner);
    if (!primaryReleased) {
      conflict(
        'WORKTREE_LOCK_RELEASE_FAILED',
        `Failed to release primary lock on "${intent.targetDir}" for intent "${intent.intentId}" (gen=${intent.writeGeneration})`,
      );
    }
    if (intent.sourceTargetDir && intent.sourceWriteGeneration !== null) {
      const sourceReleased = this.lockManager.release(intent.sourceTargetDir, intent.sourceWriteGeneration, owner);
      if (!sourceReleased) {
        conflict(
          'WORKTREE_LOCK_RELEASE_FAILED',
          `Failed to release source lock on "${intent.sourceTargetDir}" for intent "${intent.intentId}" (gen=${intent.sourceWriteGeneration})`,
        );
      }
    }
    return true;
  }

  /** Generation-fenced, Git-verified reconciliation path for unknown/crash-interrupted worktree operations. */
  reconcileWorktreeOperation(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly intentId: string;
      readonly action: WorktreeReconcileAction;
      readonly expectedWriteGeneration?: number;
      readonly confirmedStopped?: boolean;
      readonly note?: string;
    },
  ): {
    readonly replayed: boolean;
    readonly intent: WorktreeOperationIntentRecord;
    readonly inspection: WorktreeOperationInspection;
    readonly lockReleased: boolean;
    readonly reacceptanceArtifacts?: readonly Artifact[];
  } {
    if (typeof input?.intentId !== 'string' || !input.intentId.trim()) {
      invalid('INVALID_RECONCILE_INPUT', 'Worktree reconcile requires a non-empty intentId');
    }
    if (typeof input.action !== 'string' || !VALID_RECONCILE_ACTIONS.has(input.action)) {
      invalid(
        'INVALID_RECONCILE_ACTION',
        `Invalid worktree reconcile action "${String(input.action)}"; expected one of observe, confirm_completed, confirm_aborted`,
      );
    }
    if (input.expectedWriteGeneration !== undefined) {
      if (
        typeof input.expectedWriteGeneration !== 'number' ||
        !Number.isSafeInteger(input.expectedWriteGeneration) ||
        input.expectedWriteGeneration <= 0
      ) {
        invalid(
          'INVALID_WRITE_GENERATION',
          `expectedWriteGeneration must be a positive safe integer (got ${String(input.expectedWriteGeneration)})`,
        );
      }
    } else if (input.action !== 'observe') {
      invalid(
        'WRITE_GENERATION_REQUIRED',
        `Worktree reconcile action "${input.action}" requires a numeric expectedWriteGeneration`,
      );
    }
    if (input.confirmedStopped !== undefined && typeof input.confirmedStopped !== 'boolean') {
      invalid('INVALID_RECONCILE_INPUT', 'confirmedStopped must be a boolean');
    }
    if (input.action === 'observe' && input.confirmedStopped !== undefined) {
      invalid(
        'OBSERVE_READ_ONLY',
        'Worktree reconcile action "observe" is strictly read-only and does not accept confirmedStopped; pass confirmedStopped=true with "confirm_aborted" and expectedWriteGeneration',
      );
    }

    const existingIntent = required(this.store.getWorktreeOperationIntent(input.intentId), 'WorktreeOperationIntent', input.intentId);
    const verified = this.assertCanManageProjectWorktrees(caller, existingIntent.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = command(this.store, actorKey, commandId, 'worktree.reconcile', input, () => {
      const intent = required(this.store.getWorktreeOperationIntent(input.intentId), 'WorktreeOperationIntent', input.intentId);
      if (input.expectedWriteGeneration !== undefined && input.expectedWriteGeneration !== intent.writeGeneration) {
        conflict('STALE_WRITE_GENERATION',
          `Stale writeGeneration ${input.expectedWriteGeneration} (current intent writeGeneration is ${intent.writeGeneration})`);
      }

      if (input.action === 'observe') {
        const inspection = this.inspectWorktreeOperation(intent.intentId);
        this.store.appendEvent('worktree.operation_observed', {
          intentId: intent.intentId,
          operationType: intent.operationType,
          worktreeId: intent.worktreeId,
          actorKey,
          suggestedAction: inspection.suggestedAction,
          depsReceiptValid: inspection.depsReceiptValid,
          processStopped: inspection.processStopped,
          note: input.note ?? null,
        });
        return { intent, inspection, lockReleased: false };
      }

      if (intent.phase !== 'unknown') {
        conflict('WORKTREE_OPERATION_NOT_UNKNOWN',
          `Worktree operation "${intent.intentId}" is in phase "${intent.phase}", expected "unknown"`);
      }

      const inspection = this.inspectWorktreeOperation(intent.intentId);
      if (inspection.processRunning) {
        conflict('WORKTREE_PROCESS_STILL_RUNNING',
          `Cannot reconcile "${intent.intentId}" while the previous worktree operation process is still running`);
      }

      const wt = required(this.store.getWorktreeRecord(intent.worktreeId), 'Worktree', intent.worktreeId);
      const { git } = inspection;

      if (input.action === 'confirm_completed') {
        if (git.inProgressOp !== null) {
          conflict('WORKTREE_RECONCILE_MISMATCH',
            `Cannot confirm completion while Git operation "${git.inProgressOp}" is still in progress in "${intent.targetDir}"`);
        }
        if (intent.operationType === 'prepare') {
          this.assertWorktreeBranch(wt);
          if (!git.branchReadable || git.branch !== intent.originalBranch || git.dirty || !intent.targetVersion || git.headSha !== intent.targetVersion) {
            conflict('WORKTREE_RECONCILE_MISMATCH',
              `Worktree "${wt.worktreeId}" is not cleanly prepared at "${intent.targetVersion}" (head=${git.headSha}, branchReadable=${git.branchReadable}, branch=${git.branch}, dirty=${git.dirty})`);
          }
          if (!inspection.depsReceiptValid) {
            conflict('WORKTREE_RECONCILE_MISMATCH',
              `Worktree "${wt.worktreeId}" lacks a verifiable dependency installation completion receipt for intent "${intent.intentId}"; confirm the old process stopped and reconcile with confirm_aborted to safely re-prepare`);
          }
          const auto = this.store.getSetting<AutomaticTree>('autoTree:' + intent.taskId);
          if (auto && auto.id === wt.worktreeId) {
            this.store.setSetting('autoTree:' + intent.taskId, {
              ...auto,
              prepared: intent.targetVersion,
              issue: undefined,
            });
          }
          const task = this.store.getTask(intent.taskId);
          if (task?.status === 'paused' && task.prePauseStatus === 'ready') {
            this.store.updateTask(task.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });
          }
          const updatedIntent = this.store.updateWorktreeOperationIntent(intent.intentId, {
            phase: 'reconciled',
            processStopped: true,
            processPid: null,
            outcomeNote: input.note ?? 'Confirmed prepared state via reconciliation',
          });
          const lockReleased = this.assertAndReleaseIntentLocks(intent);
          this.store.appendEvent('worktree.prepared', {
            taskId: intent.taskId,
            worktreeId: wt.worktreeId,
            version: intent.targetVersion,
            intentId: intent.intentId,
            reconciled: true,
          });
          this.store.appendEvent('worktree.operation_reconciled', {
            intentId: intent.intentId,
            operationType: intent.operationType,
            worktreeId: wt.worktreeId,
            taskId: intent.taskId,
            action: input.action,
            actorKey,
            writeGeneration: intent.writeGeneration,
            lockReleased,
          });
          return { intent: updatedIntent, inspection, lockReleased };
        }

        // operationType === 'merge'
        if (
          git.dirtyTracked ||
          !git.branchReadable ||
          git.branch !== intent.originalBranch ||
          !git.headSha ||
          !intent.approvedSha ||
          !git.branchMergedIntoHead
        ) {
          conflict('WORKTREE_RECONCILE_MISMATCH',
            `Repository "${intent.targetDir}" does not show an un-drifted completed merge of "${intent.approvedSha}" (head=${git.headSha}, expectedTarget=${intent.targetVersion}, branchReadable=${git.branchReadable}, branchError=${git.branchError}, branch=${git.branch}, expectedBranch=${intent.originalBranch}, dirtyTracked=${git.dirtyTracked})`);
        }
        const mergedCommitSha = git.headSha;
        // Strictly record the actual merged source commit SHA pinned in the intent — NEVER a later HEAD on the worktree branch!
        const mergedSourceSha = intent.approvedSha;
        const updatedWt = this.store.updateWorktreeRecord(wt.worktreeId, {
          headCommitSha: mergedSourceSha,
          mergedIntoCommitSha: mergedCommitSha,
          conflictedFiles: [],
          status: 'merged',
        });
        const task = this.store.getTask(intent.taskId);
        if (task?.status === 'paused' && (task.prePauseStatus === 'pending' || task.prePauseStatus === 'ready')) {
          this.store.updateTask(task.taskId, { status: task.prePauseStatus, prePauseStatus: null, pausedAt: null });
        }
        const reacceptanceArtifacts = requireReacceptance(
          this.store,
          updatedWt,
          mergedCommitSha,
          verified.agentId,
          intent.postMergeChecksPassed ?? null,
          { targetBranch: intent.originalBranch },
        );
        const updatedIntent = this.store.updateWorktreeOperationIntent(intent.intentId, {
          phase: 'reconciled',
          targetVersion: mergedCommitSha,
          processStopped: true,
          processPid: null,
          outcomeNote: input.note ?? 'Confirmed merged state via reconciliation',
        });
        // Atomically restore the original `worktree.merge` idempotency receipt in the SAME transaction!
        if (intent.actorKey && intent.commandId && intent.commandType && intent.payloadHash) {
          const origReceipt = {
            merged: true,
            worktree: updatedWt,
            mergedCommitSha,
            conflictedFiles: [] as string[],
            reacceptanceArtifacts,
          };
          const existingOrig = this.store.getIdempotentCommandEntry(intent.actorKey as ActorKey, intent.commandId);
          if (existingOrig) {
            if (existingOrig.commandType !== intent.commandType || existingOrig.payloadHash !== intent.payloadHash) {
              throw new IdempotencyConflictError(intent.actorKey as ActorKey, intent.commandId);
            }
          } else {
            this.store.recordIdempotentCommand({
              actorKey: intent.actorKey as ActorKey,
              commandId: intent.commandId,
              commandType: intent.commandType,
              payloadHash: intent.payloadHash,
              response: origReceipt,
            });
          }
        }
        const lockReleased = this.assertAndReleaseIntentLocks(intent);
        this.store.appendEvent('worktree.merged', {
          ...fields(updatedWt, 'worktreeId', 'projectId', 'taskId', 'branchName'),
          headCommitSha: mergedSourceSha,
          mergedCommitSha,
          reacceptanceArtifactIds: reacceptanceArtifacts.map((a) => a.artifactId),
          reconciled: true,
        });
        if (reacceptanceArtifacts.length > 0) {
          this.store.appendEvent('worktree.reacceptance_required', {
            worktreeId: updatedWt.worktreeId,
            projectId: updatedWt.projectId,
            mergedCommitSha,
            artifacts: reacceptanceArtifacts.map((a) => fields(a, 'artifactId', 'taskId', 'versionRef')),
          });
        }
        this.store.appendEvent('worktree.operation_reconciled', {
          intentId: intent.intentId,
          operationType: intent.operationType,
          worktreeId: wt.worktreeId,
          taskId: intent.taskId,
          action: input.action,
          actorKey,
          writeGeneration: intent.writeGeneration,
          lockReleased,
          mergedCommitSha,
        });
        return { intent: updatedIntent, inspection, lockReleased, reacceptanceArtifacts };
      }

      if (input.action === 'confirm_aborted') {
        if (!inspection.processStopped && input.confirmedStopped !== true) {
          conflict('WORKTREE_PROCESS_STOP_UNCONFIRMED',
            `Cannot confirm abort for "${intent.intentId}" until previous process termination is confirmed (pass confirmedStopped=true after verifying the old process exited)`);
        }
        if (git.inProgressOp !== null) {
          conflict('WORKTREE_RECONCILE_MISMATCH',
            `Cannot confirm abort while Git operation "${git.inProgressOp}" is still in progress in "${intent.targetDir}"; clean Git state manually first`);
        }
        const dirtyCheck = intent.operationType === 'prepare' ? git.dirty : git.dirtyTracked;
        if (
          dirtyCheck ||
          !git.branchReadable ||
          git.branch !== intent.originalBranch ||
          (intent.originalHeadSha && git.headSha !== intent.originalHeadSha)
        ) {
          conflict('WORKTREE_RECONCILE_MISMATCH',
            `Directory "${intent.targetDir}" does not match clean pre-operation state (expected head=${intent.originalHeadSha}, branch=${intent.originalBranch}; got head=${git.headSha}, branchReadable=${git.branchReadable}, branchError=${git.branchError}, branch=${git.branch}, dirty=${dirtyCheck})`);
        }
        const auto = this.store.getSetting<AutomaticTree>('autoTree:' + intent.taskId);
        if (auto && auto.id === wt.worktreeId && auto.issue) {
          this.store.setSetting('autoTree:' + intent.taskId, { ...auto, issue: undefined });
        }
        const updatedIntent = this.store.updateWorktreeOperationIntent(intent.intentId, {
          phase: 'reconciled',
          processStopped: true,
          processPid: null,
          outcomeNote: input.note ?? 'Confirmed clean pre-operation state (aborted) via reconciliation',
        });
        const lockReleased = this.assertAndReleaseIntentLocks(intent);
        this.store.appendEvent('worktree.operation_reconciled', {
          intentId: intent.intentId,
          operationType: intent.operationType,
          worktreeId: wt.worktreeId,
          taskId: intent.taskId,
          action: input.action,
          actorKey,
          writeGeneration: intent.writeGeneration,
          lockReleased,
        });
        return { intent: updatedIntent, inspection, lockReleased };
      }

      invalid('INVALID_RECONCILE_ACTION', `Unsupported worktree reconcile action "${String(input.action)}"`);
    });

    return { replayed, ...result };
  }

  /** Reject detached or switched HEADs before merging or removing an assigned worktree. */
  assertWorktreeBranch(wt: WorktreeRecord): void {
    let current: string;
    try {
      current = runGit(wt.worktreePath, ['symbolic-ref', '--quiet', 'HEAD']);
    } catch {
      conflict('WORKTREE_HEAD_UNBOUND',
        `Worktree "${wt.worktreeId}" HEAD is detached or unreadable; cannot confirm assigned branch "${wt.branchName}"`);
    }
    if (current !== `refs/heads/${wt.branchName}`) conflict('WORKTREE_BRANCH_CHANGED',
      `Worktree "${wt.worktreeId}" is currently on "${current}" instead of assigned branch "refs/heads/${wt.branchName}"`);
  }

  changes(projectId: string) {
    const project = required(this.store.getProject(projectId), 'Project', projectId);
    const cwd = project.rootDir;
    const branch = runGit(cwd, ['branch', '--show-current']);
    let head: string | null = null;
    try { head = runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']); } catch { /* unborn branch */ }
    return {
      projectId, branch, head,
      status: runGit(cwd, ['status', '--porcelain', '-uall', '--', '.']),
      diff: runGit(cwd, ['diff', '--no-ext-diff', ...(head ? ['HEAD'] : []), '--', '.']),
      worktrees: this.store.listWorktreeRecords({ projectId }),
      tasks: this.store.listTasks({ projectId }).map(t => ({
        taskId: t.taskId, status: t.status, version: this.store.listArtifacts(t.taskId).at(-1)?.versionRef,
      })),
    };
  }

  dirtyPaths(dir: string): Set<string> | null {
    try {
      const paths = runGit(dir, ['ls-files', '-z', '--modified', '--others', '--exclude-standard', '--', '.']);
      return new Set(paths.split('\0').filter(Boolean));
    } catch { return null; }
  }

  commitAttempt(agentId: string, attemptId: string, cwd: string, initial: Set<string>, files: string[], message: string) {
    const lock = this.lockManager.inspect(cwd);
    if (lock?.status !== 'held' || lock.attemptId !== attemptId || lock.holderAgentId !== agentId ||
        lock.workspaceId !== this.store.workspaceId) throw new PolicyForbiddenError('This attempt does not hold the project lock');
    const task = this.store.getTask(lock.taskId)!;
    if (files.some(f => initial.has(f))) throw new PolicyForbiddenError('Selected files already had changes when the attempt started');
    return this.commitPaths(cwd, task.projectId, files, message, formatAgentActorKey(agentId));
  }

  /** Commit only explicit paths. Unrelated staged and unstaged user changes stay untouched. */
  commit(projectId: string, files: string[], message: string, actor: string) {
    const project = required(this.store.getProject(projectId), 'Project', projectId);
    const cwd = project.rootDir;
    const intentId = 'commit-' + randomUUID();
    const lock = this.lockManager.acquire({ targetDir: cwd, intentId, taskId: intentId,
      attemptId: intentId, holderAgentId: actor });
    try {
      return this.commitPaths(cwd, projectId, files, message, actor);
    } finally {
      this.lockManager.release(cwd, lock.writeGeneration);
    }
  }

  private commitPaths(cwd: string, projectId: string, files: string[], message: string, actor: string) {
    if (!files.length || !message.trim() || files.some(f => typeof f !== 'string' || !f.trim() ||
      f.startsWith('/') || f.split('/').some(s => !s || s === '.' || s === '..' || s === '.git'))) {
      invalid('INVALID_COMMIT', 'Specify individual project-relative paths and a commit message');
    }
    const git = (...args: string[]) => runGit(cwd, ['--literal-pathspecs', ...args]);
    const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...files).split('\0');
    if (files.some(f => !paths.includes(f)) || paths.some(f => f && !files.includes(f)))
      invalid('INVALID_COMMIT', 'Select individual tracked or untracked files');
    if (git('diff', '--cached', '--name-only', '--', ...files))
      conflict('STAGED_CHANGES', 'Selected files contain staged user changes');
    const newFiles = git('ls-files', '--others', '--exclude-standard', '-z', '--', ...files).split('\0').filter(Boolean);
    if (newFiles.length) git('add', '--intent-to-add', '--', ...newFiles);
    git('commit', '--only', '-m', message, '--', ...files);
    const commit = git('rev-parse', 'HEAD');
    this.store.appendEvent('delivery.committed', { projectId, files, commit, actor });
    return { projectId, files, commit };
  }

  private assertCanManageProjectWorktrees(caller: AgentPrincipal, projectId: string): AgentPrincipal {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') return verified;
    if (verified.role === 'pm' && verified.projectId === projectId) return verified;
    deny(`Only project "${projectId}" PM or Chief may allocate/merge/remove worktrees (caller="${verified.agentId}")`);
  }

  private resolveProjectRepoRoot(projectId: string, explicitRoot?: string): string {
    const proj = this.store.getProject(projectId);
    const candidateRoot = explicitRoot ? resolve(explicitRoot) : proj?.rootDir ? resolve(proj.rootDir) : null;
    if (!candidateRoot || !existsSync(candidateRoot)) {
      throw new EntityNotFoundError('ProjectRepoRoot', projectId);
    }
    let root: string;
    try {
      root = runGit(candidateRoot, ['rev-parse', '--show-toplevel']);
    } catch {
      invalid('NOT_A_GIT_REPOSITORY', `Project "${projectId}" root "${candidateRoot}" is not a Git repository`);
    }
    if (proj && realpathSync(proj.rootDir) !== realpathSync(root))
      deny('Worktree requires the registered repository root. Use focusPaths for module ownership.');
    return root;
  }

  /** Allocates an isolated Git worktree for a PM or Worker task and binds `task.targetDir` + worker `writableRoots`. */
  createWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly projectId: string;
      readonly taskId: string;
      readonly agentId: string;
      readonly baseRef?: string;
      readonly repoRoot?: string;
    },
  ): { readonly replayed: boolean; readonly worktree: WorktreeRecord } {
    const verified = this.assertCanManageProjectWorktrees(caller, input.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = command(this.store, actorKey, commandId, 'worktree.create', input, () => {
      const task = this.store.getTask(input.taskId);
      if (!task || task.projectId !== input.projectId) {
        throw new EntityNotFoundError('Task', input.taskId);
      }
      const unsettledForTask = this.findUnsettledOperation({ taskId: task.taskId });
      if (unsettledForTask) {
        conflict('WORKTREE_OPERATION_UNKNOWN',
          `Task "${task.taskId}" has unsettled worktree operation "${unsettledForTask.intentId}" (${unsettledForTask.phase}); reconcile before creating a new worktree`);
      }
      const worker = this.store.getPrincipal(input.agentId);
      if (task.readOnly || task.assignee !== input.agentId || task.status === 'running' || task.status === 'needs_reconciliation') {
        throw new PolicyForbiddenError('Worktree requires an idle writable task owned by this member');
      }
      if (!worker || !worker.active || worker.projectId !== input.projectId)
        deny(`Agent "${input.agentId}" is not an active member of project "${input.projectId}"`);

      const repoRoot = this.resolveProjectRepoRoot(input.projectId, input.repoRoot);
      if (this.store.getSetting('root') && !worker.fileScope.writableRoots.some(dir => realpathSync(dir) === repoRoot)) {
        throw new PolicyForbiddenError('Member does not have repository write access');
      }
      const baseRef = input.baseRef ?? 'HEAD';
      const baseCommitSha = runGit(repoRoot, ['rev-parse', baseRef]);

      const worktreeId = `wt-${randomUUID().slice(0, 8)}`;
      const safeProj = input.projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
      const safeTask = input.taskId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
      const branchName = `agora/${safeProj}/${safeTask}/${worktreeId}`;
      const worktreesDir = join(this.worktreeBaseDir, 'projects', safeProj, 'worktrees');
      mkdirSync(worktreesDir, { recursive: true });
      const worktreePath = join(worktreesDir, worktreeId);

      runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseCommitSha]);

      this.store.onRollback(() => {
        // Only remove a branch we just created if it is still clean and unchanged.
        try {
          if (runGit(worktreePath, ['rev-parse', 'HEAD']) !== baseCommitSha) return;
          runGit(repoRoot, ['worktree', 'remove', worktreePath]);
          runGit(repoRoot, ['branch', '-d', branchName]);
        } catch { /* Preserve any changed checkout for inspection. */ }
      });
      const record = this.store.createWorktreeRecord({
        worktreeId,
        ...fields(input, 'projectId', 'taskId', 'agentId'),
        repoRoot,
        worktreePath,
        branchName,
        baseCommitSha,
        headCommitSha: baseCommitSha,
        status: 'active',
      });

      // Bind task.targetDir to this isolated worktree so DirectoryWriteLock enables parallel multi-writer execution!
      this.store.updateTaskTargetDir(task.taskId, worktreePath);

      // Extend this worker's own-project writableRoots with the allocated worktree path (never crosses projects!)
      const nextWritable = [...new Set([...worker.fileScope.writableRoots, worktreePath])];
      this.store.upsertPrincipal(
        {
          ...worker,
          fileScope: {
            ...worker.fileScope,
            writableRoots: nextWritable,
          },
        },
        true,
      );

      this.store.appendEvent('worktree.created', fields(record,
        'worktreeId', 'projectId', 'taskId', 'agentId', 'branchName', 'worktreePath', 'baseCommitSha'));
      return record;
    });
    return { replayed, worktree: result };
  }

  listWorktrees(caller: AgentPrincipal, filter?: { readonly projectId?: string; readonly taskId?: string }): WorktreeRecord[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') {
      return this.store.listWorktreeRecords(filter);
    }
    if (!verified.projectId) return [];
    if (filter?.projectId && filter.projectId !== verified.projectId)
      deny(`Agent "${verified.agentId}" cannot list worktrees of project "${filter.projectId}"`);
    return this.store.listWorktreeRecords({
      ...filter,
      projectId: verified.projectId,
    });
  }

  /** Merge under a persisted intent + root/source locks. Protect unknown outcomes and require fresh acceptance on success. */
  mergeWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly worktreeId: string;
      readonly autoCommitMessage?: string;
      readonly resolvedFiles?: Readonly<Record<string, string>>;
      readonly postMergeChecksPassed?: boolean | null;
      readonly approvedSha?: string;
      readonly crashPoint?: WorktreeOperationCrashPoint;
    },
  ): {
    readonly replayed: boolean;
    readonly merged: boolean;
    readonly worktree: WorktreeRecord;
    readonly mergedCommitSha: string | null;
    readonly conflictedFiles: readonly string[];
    readonly reacceptanceArtifacts: readonly Artifact[];
  } {
    type MergeReceipt = {
      readonly merged: boolean;
      readonly worktree: WorktreeRecord;
      readonly mergedCommitSha: string | null;
      readonly conflictedFiles: readonly string[];
      readonly reacceptanceArtifacts: readonly Artifact[];
    };

    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);
    const idempotencyPayload = {
      worktreeId: input.worktreeId,
      autoCommitMessage: input.autoCommitMessage ?? null,
      resolvedFilesDigest: input.resolvedFiles ? computeFileMapDigest(input.resolvedFiles) : null,
      postMergeChecksPassed: input.postMergeChecksPassed ?? null,
      ...(input.approvedSha !== undefined ? { approvedSha: input.approvedSha } : {}),
    };

    const initialLookup = this.store.lookupIdempotentCommand<MergeReceipt>({
      actorKey,
      commandId,
      commandType: 'worktree.merge',
      payload: idempotencyPayload,
    });
    if (initialLookup.found) {
      return { replayed: true, ...initialLookup.result };
    }

    // Refuse blind retry while an unsettled/unknown worktree operation exists on this worktree, task, or target repo.
    const unsettled =
      this.findUnsettledOperation({ worktreeId: existing.worktreeId, taskId: existing.taskId }) ??
      this.findUnsettledOperation({ targetDir: existing.repoRoot }) ??
      this.findUnsettledOperation({ targetDir: existing.worktreePath });
    if (unsettled) {
      conflict('WORKTREE_OPERATION_UNKNOWN',
        `Worktree operation "${unsettled.intentId}" (${unsettled.operationType}) is in phase "${unsettled.phase}"; inspect and reconcile before retrying`);
    }

    // Pre-validate immutable/read-only invariants BEFORE persisting intent or mutating Git.
    if (existing.status === 'removed' || existing.status === 'abandoned') {
      conflict('WORKTREE_NOT_MERGEABLE', `Worktree "${existing.worktreeId}" is "${existing.status}"`);
    }
    this.assertWorktreeBranch(existing);
    const preAutoTree = this.store.getSetting<AutomaticTree>('autoTree:' + existing.taskId);
    const isPreAutoTree = Boolean(preAutoTree && preAutoTree.id === existing.worktreeId);
    if (isPreAutoTree) {
      if (!preAutoTree!.approved) {
        conflict('WORKTREE_NOT_APPROVED', `Automatic worktree "${existing.worktreeId}" has no approved SHA to merge`);
      }
      if (input.approvedSha !== undefined && input.approvedSha !== preAutoTree!.approved) {
        conflict(
          'APPROVED_SHA_MISMATCH',
          `Requested approvedSha "${input.approvedSha}" does not match recorded autoTree approved SHA "${preAutoTree!.approved}" for "${existing.worktreeId}"`,
        );
      }
    }
    const earlyExpectedSha = isPreAutoTree ? preAutoTree!.approved : input.approvedSha;
    if (existing.status === 'merged' && existing.mergedIntoCommitSha && alreadyMerged(existing)) {
      if (earlyExpectedSha !== undefined && (!earlyExpectedSha.trim() || existing.headCommitSha !== earlyExpectedSha)) {
        conflict(
          'APPROVED_SHA_MISMATCH',
          `Worktree "${existing.worktreeId}" merged HEAD "${existing.headCommitSha}" does not match approved SHA "${earlyExpectedSha}"`,
        );
      }
      const { replayed, result } = this.store.executeIdempotentCommand<MergeReceipt>({
        actorKey,
        commandId,
        commandType: 'worktree.merge',
        payload: idempotencyPayload,
        handler: () => ({
          merged: true,
          worktree: existing,
          mergedCommitSha: existing.mergedIntoCommitSha!,
          conflictedFiles: [] as string[],
          reacceptanceArtifacts: [] as Artifact[],
        }),
      });
      return { replayed, ...result };
    }

    const primaryTaskPre = this.store.getTask(existing.taskId);
    const wavePre = primaryTaskPre ? this.store.getWave(primaryTaskPre.waveId) : null;
    if (wavePre && settled(wavePre.status)) {
      conflict('WAVE_ALREADY_TERMINAL',
        `Cannot merge worktree "${existing.worktreeId}" because wave "${wavePre.waveId}" is already frozen in terminal status "${wavePre.status}"`);
    }

    const activeWtLockPre = this.lockManager.inspect(existing.worktreePath);
    if (activeWtLockPre) {
      conflict('WORKTREE_IN_USE', `Worktree "${existing.worktreeId}" is currently locked by task "${activeWtLockPre.taskId}"`);
    }

    const repoInProgress = hasGitInProgressOperation(existing.repoRoot);
    if (repoInProgress) {
      conflict('DIRTY_MERGE_TARGET', `Target repository has in-progress Git operation "${repoInProgress}"; resolve before merging`);
    }
    const wtInProgress = hasGitInProgressOperation(existing.worktreePath);
    if (wtInProgress) {
      conflict('WORKTREE_DIRTY', `Worktree "${existing.worktreeId}" has in-progress Git operation "${wtInProgress}"`);
    }
    if (runGit(existing.repoRoot, ['status', '--porcelain', '--untracked-files=no'])) {
      conflict('DIRTY_MERGE_TARGET', 'Preserve tracked changes in the target branch before merging');
    }

    const validateApprovalAndSource = (wt: WorktreeRecord) => {
      this.assertWorktreeBranch(wt);
      const branchState = readGitBranchState(wt.repoRoot);
      if (!branchState.ok) {
        conflict('DIRTY_MERGE_TARGET', `Cannot verify target repository branch state in "${wt.repoRoot}": ${branchState.error}`);
      }
      const originalBranch = branchState.branch;
      const originalHeadSha = runGit(wt.repoRoot, ['rev-parse', 'HEAD']);
      const wtHead = runGit(wt.worktreePath, ['rev-parse', 'HEAD']);
      const wtStatus = runGit(wt.worktreePath, ['status', '--porcelain']);
      assertAffectedMergeTargetsValid(this.store, wt, {
        repoRoot: wt.repoRoot,
        targetBranch: originalBranch,
        headCommitSha: originalHeadSha,
        ...(!wtStatus ? { sourceCommitSha: wtHead } : {}),
      });
      const autoTree = this.store.getSetting<AutomaticTree>('autoTree:' + wt.taskId);
      const isAutoTree = Boolean(autoTree && autoTree.id === wt.worktreeId);
      let requiredApprovedSha: string | undefined;

      if (isAutoTree) {
        if (!autoTree!.approved) {
          conflict('WORKTREE_NOT_APPROVED', `Automatic worktree "${wt.worktreeId}" has no approved SHA to merge`);
        }
        if (input.approvedSha !== undefined && input.approvedSha !== autoTree!.approved) {
          conflict(
            'APPROVED_SHA_MISMATCH',
            `Requested approvedSha "${input.approvedSha}" does not match recorded autoTree approved SHA "${autoTree!.approved}" for "${wt.worktreeId}"`,
          );
        }
        if (autoTree!.branch && originalBranch !== autoTree!.branch) {
          conflict('TARGET_BRANCH_CHANGED',
            `Target repository branch "${originalBranch}" does not match expected branch "${autoTree!.branch}"`);
        }
        requiredApprovedSha = autoTree!.approved;
      } else {
        requiredApprovedSha = input.approvedSha;
      }

      if (requiredApprovedSha !== undefined) {
        if (wtStatus.length > 0) {
          conflict('WORKTREE_DIRTY',
            `Worktree "${wt.worktreeId}" has uncommitted changes after approval of "${requiredApprovedSha}"`);
        }
        if (!requiredApprovedSha.trim() || wtHead !== requiredApprovedSha) {
          conflict('APPROVED_SHA_MISMATCH',
            `Worktree "${wt.worktreeId}" HEAD "${wtHead}" does not match approved SHA "${requiredApprovedSha}"`);
        }
      } else if (wtStatus.length > 0 && !input.autoCommitMessage) {
        conflict('WORKTREE_DIRTY',
          `Worktree "${wt.worktreeId}" has uncommitted changes; commit inside worktree or pass autoCommitMessage`);
      }

      const needsAutoCommit = Boolean(wtStatus.length > 0 && input.autoCommitMessage);
      return {
        originalBranch,
        originalHeadSha,
        wtHead,
        wtStatus,
        needsAutoCommit,
        // Never record the pre-autoCommit wtHead as approvedSha; leave null until Phase 2 actually commits the pending changes.
        pinnedSourceSha: needsAutoCommit ? null : (requiredApprovedSha ?? wtHead),
      };
    };

    validateApprovalAndSource(existing);
    const mergeIntentId = `wt-merge-${randomUUID().slice(0, 8)}`;

    // Phase 1 (Committed BEFORE any Git mutation): persist operation intent + acquire BOTH root & source DirectoryWriteLocks atomically!
    const started = this.store.transaction(() => {
      const lookup = this.store.lookupIdempotentCommand<MergeReceipt>({
        actorKey,
        commandId,
        commandType: 'worktree.merge',
        payload: idempotencyPayload,
      });
      if (lookup.found) return { replayed: true as const, receipt: lookup.result };

      const wt = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
      if (wt.status === 'removed' || wt.status === 'abandoned') {
        conflict('WORKTREE_NOT_MERGEABLE', `Worktree "${wt.worktreeId}" is "${wt.status}"`);
      }
      const raceUnsettled =
        this.findUnsettledOperation({ worktreeId: wt.worktreeId, taskId: wt.taskId }) ??
        this.findUnsettledOperation({ targetDir: wt.repoRoot }) ??
        this.findUnsettledOperation({ targetDir: wt.worktreePath });
      if (raceUnsettled) {
        conflict('WORKTREE_OPERATION_UNKNOWN',
          `Worktree operation "${raceUnsettled.intentId}" (${raceUnsettled.operationType}) is in phase "${raceUnsettled.phase}"; inspect and reconcile before retrying`);
      }
      const freshTask = this.store.getTask(wt.taskId);
      const freshWave = freshTask ? this.store.getWave(freshTask.waveId) : null;
      if (freshWave && settled(freshWave.status)) {
        conflict('WAVE_ALREADY_TERMINAL',
          `Cannot merge worktree "${wt.worktreeId}" because wave "${freshWave.waveId}" is already frozen in terminal status "${freshWave.status}"`);
      }
      const activeWtLock = this.lockManager.inspect(wt.worktreePath);
      if (activeWtLock) {
        conflict('WORKTREE_IN_USE', `Worktree "${wt.worktreeId}" is currently locked by task "${activeWtLock.taskId}"`);
      }

      const rootLock = this.lockManager.acquire({
        targetDir: wt.repoRoot,
        intentId: mergeIntentId,
        attemptId: `att-${mergeIntentId}`,
        taskId: wt.taskId,
        holderAgentId: verified.agentId,
      });
      const distinctSource = resolve(wt.worktreePath) !== resolve(wt.repoRoot);
      const sourceLock = distinctSource
        ? this.lockManager.acquire({
            targetDir: wt.worktreePath,
            intentId: mergeIntentId,
            attemptId: `att-${mergeIntentId}`,
            taskId: wt.taskId,
            holderAgentId: verified.agentId,
          })
        : null;

      // Re-validate source HEAD & approval AFTER holding both root and source locks so no concurrent writer can slip in!
      const lockedState = validateApprovalAndSource(wt);

      this.store.createWorktreeOperationIntent({
        intentId: mergeIntentId,
        operationType: 'merge',
        worktreeId: wt.worktreeId,
        taskId: wt.taskId,
        projectId: wt.projectId,
        targetDir: wt.repoRoot,
        writeGeneration: rootLock.writeGeneration,
        holderAgentId: verified.agentId,
        originalBranch: lockedState.originalBranch,
        originalHeadSha: lockedState.originalHeadSha,
        approvedSha: lockedState.pinnedSourceSha,
        targetVersion: null,
        phase: 'prepared_intent',
        actorKey,
        commandId,
        commandType: 'worktree.merge',
        payloadHash: lookup.payloadHash,
        postMergeChecksPassed: input.postMergeChecksPassed ?? null,
        sourceTargetDir: sourceLock ? wt.worktreePath : null,
        sourceWriteGeneration: sourceLock ? sourceLock.writeGeneration : null,
        processStopped: true,
      });
      this.store.appendEvent('worktree.operation_started', {
        intentId: mergeIntentId,
        operationType: 'merge',
        worktreeId: wt.worktreeId,
        taskId: wt.taskId,
        targetDir: wt.repoRoot,
        writeGeneration: rootLock.writeGeneration,
        originalBranch: lockedState.originalBranch,
        originalHeadSha: lockedState.originalHeadSha,
        approvedSha: lockedState.pinnedSourceSha,
      });
      return {
        replayed: false as const,
        wt,
        rootLock,
        sourceLock,
        lockedState,
        payloadHash: lookup.payloadHash,
      };
    });

    if (started.replayed) {
      return { replayed: true, ...started.receipt };
    }

    const { wt, rootLock, sourceLock, lockedState, payloadHash } = started;
    const { originalBranch, originalHeadSha, needsAutoCommit } = lockedState;
    let headCommitSha: string | null = lockedState.pinnedSourceSha;

    if (input.crashPoint === 'after_intent_before_git') {
      throw new WorktreeSimulatedCrashError('merge', input.crashPoint, mergeIntentId);
    }

    const releaseBothLocksInTx = () => {
      const owner = { intentId: mergeIntentId, holderAgentId: verified.agentId };
      const releasedRoot = this.lockManager.release(wt.repoRoot, rootLock.writeGeneration, owner);
      if (!releasedRoot) {
        conflict('WORKTREE_LOCK_RELEASE_FAILED',
          `Failed to release root lock on "${wt.repoRoot}" for intent "${mergeIntentId}"`);
      }
      if (sourceLock) {
        const releasedSource = this.lockManager.release(wt.worktreePath, sourceLock.writeGeneration, owner);
        if (!releasedSource) {
          conflict('WORKTREE_LOCK_RELEASE_FAILED',
            `Failed to release source lock on "${wt.worktreePath}" for intent "${mergeIntentId}"`);
        }
      }
    };

    const protectUnknown = (
      reason: string,
      patch?: { readonly targetVersion?: string | null; readonly approvedSha?: string | null },
    ): void => {
      try {
        this.store.transaction(() => {
          const current = this.store.getWorktreeOperationIntent(mergeIntentId);
          // Never regress an already-settled terminal intent (`completed`/`failed_clean`/`reconciled`) back to `unknown`.
          if (!current || !isWorktreeOperationUnsettled(current.phase)) {
            return;
          }
          this.lockManager.markReconciliationProtected(wt.repoRoot, rootLock.writeGeneration);
          if (sourceLock) {
            this.lockManager.markReconciliationProtected(wt.worktreePath, sourceLock.writeGeneration);
          }
          this.store.updateWorktreeOperationIntent(mergeIntentId, {
            phase: 'unknown',
            outcomeNote: reason,
            processStopped: true,
            ...(patch?.targetVersion !== undefined ? { targetVersion: patch.targetVersion } : {}),
            ...(patch?.approvedSha !== undefined ? { approvedSha: patch.approvedSha } : {}),
          });
          this.store.appendEvent('worktree.operation_unknown', {
            intentId: mergeIntentId,
            operationType: 'merge',
            worktreeId: wt.worktreeId,
            taskId: wt.taskId,
            targetDir: wt.repoRoot,
            writeGeneration: rootLock.writeGeneration,
            reason,
          });
        });
      } catch {
        // Best-effort secondary protection if SQLite is completely unavailable; boot recovery will enforce locks on restart.
      }
    };

    // Phase 2 (External Git operations OUTSIDE SQLite transaction): execute and verify!
    try {
      this.store.updateWorktreeOperationIntent(mergeIntentId, { phase: 'executing' });
    } catch (execPhaseErr) {
      const reason = `Failed to mark merge executing for "${wt.worktreeId}": ${execPhaseErr instanceof Error ? execPhaseErr.message : String(execPhaseErr)}`;
      protectUnknown(reason);
      throw execPhaseErr;
    }

    let mergedCommitSha: string | null = null;
    let conflictedFiles: string[] = [];

    if (needsAutoCommit) {
      try {
        runGit(wt.worktreePath, ['add', '-A']);
        runGit(wt.worktreePath, ['commit', '-m', input.autoCommitMessage!]);
        const committedSha = runGit(wt.worktreePath, ['rev-parse', 'HEAD']);
        if (committedSha === lockedState.wtHead) {
          throw new Error(`Auto-commit did not produce a new commit in worktree "${wt.worktreeId}"`);
        }
        headCommitSha = committedSha;
        this.store.updateWorktreeOperationIntent(mergeIntentId, {
          approvedSha: headCommitSha,
        });
      } catch (err) {
        const reason = `Auto-commit inside worktree "${wt.worktreeId}" failed: ${err instanceof Error ? err.message : String(err)}`;
        protectUnknown(reason, headCommitSha ? { approvedSha: headCommitSha } : undefined);
        conflict('WORKTREE_OPERATION_UNKNOWN', reason);
      }
    }

    if (!headCommitSha) {
      const reason = `Missing pinned source commit SHA for worktree "${wt.worktreeId}"`;
      protectUnknown(reason);
      conflict('WORKTREE_OPERATION_UNKNOWN', reason);
    }

    try {
      // Strictly merge the pinned immutable commit SHA — never a mutable branch ref!
      runGit(wt.repoRoot, ['merge', '--no-ff', '--no-edit', headCommitSha]);
      mergedCommitSha = runGit(wt.repoRoot, ['rev-parse', 'HEAD']);
    } catch (mergeError) {
      const conflictRaw = probeGit(wt.repoRoot, ['diff', '--name-only', '--diff-filter=U']) ?? '';
      conflictedFiles = conflictRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const canResolveAll =
        conflictedFiles.length > 0 &&
        input.resolvedFiles !== undefined &&
        conflictedFiles.every((f) => f in input.resolvedFiles!);

      if (canResolveAll) {
        try {
          for (const rel of conflictedFiles) {
            const safeRel = assertSafeRelativePath(rel);
            const absPath = join(wt.repoRoot, safeRel);
            mkdirSync(dirname(absPath), { recursive: true });
            writeFileSync(absPath, input.resolvedFiles![rel]!, 'utf8');
            runGit(wt.repoRoot, ['add', '--', safeRel]);
          }
          runGit(wt.repoRoot, ['commit', '--no-edit']);
          mergedCommitSha = runGit(wt.repoRoot, ['rev-parse', 'HEAD']);
          conflictedFiles = [];
        } catch (resolveErr) {
          const reason = `Conflict resolution commit failed for worktree "${wt.worktreeId}": ${resolveErr instanceof Error ? resolveErr.message : String(resolveErr)}`;
          protectUnknown(reason);
          conflict('WORKTREE_OPERATION_UNKNOWN', reason);
        }
      } else if (conflictedFiles.length > 0) {
        // Attempt clean merge --abort and POSITIVELY VERIFY pre-merge Git state before releasing lock!
        let abortError: unknown = null;
        try {
          runGit(wt.repoRoot, ['merge', '--abort']);
        } catch (err) {
          abortError = err;
        }
        const postAbortInProgress = hasGitInProgressOperation(wt.repoRoot);
        const postAbortHead = probeGit(wt.repoRoot, ['rev-parse', 'HEAD']);
        const postAbortBranchState = readGitBranchState(wt.repoRoot);
        const postAbortTrackedDirty = probeGit(wt.repoRoot, ['status', '--porcelain', '--untracked-files=no']);
        const verifiedCleanAbort =
          abortError === null &&
          postAbortInProgress === null &&
          postAbortHead === originalHeadSha &&
          postAbortBranchState.ok &&
          postAbortBranchState.branch === originalBranch &&
          postAbortTrackedDirty === '';

        if (!verifiedCleanAbort) {
          const reason = `Merge conflict abort could not be verified clean for "${wt.worktreeId}" (inProgress=${postAbortInProgress}, head=${postAbortHead}, expectedHead=${originalHeadSha})`;
          protectUnknown(reason);
          conflict('WORKTREE_OPERATION_UNKNOWN', reason);
        }

        try {
          const conflictReceipt = this.store.transaction<MergeReceipt>(() => {
            const conflictRecord = this.store.updateWorktreeRecord(wt.worktreeId, {
              headCommitSha,
              conflictedFiles,
              status: 'conflict',
            });
            this.store.updateWorktreeOperationIntent(mergeIntentId, {
              phase: 'failed_clean',
              outcomeNote: `Merge conflict aborted cleanly: ${conflictedFiles.join(', ')}`,
            });
            releaseBothLocksInTx();
            this.store.appendEvent('worktree.merge_conflict', {
              ...fields(wt, 'worktreeId', 'projectId', 'taskId', 'branchName'),
              conflictedFiles,
              intentId: mergeIntentId,
            });
            const receipt: MergeReceipt = {
              merged: false,
              worktree: conflictRecord,
              mergedCommitSha: null,
              conflictedFiles,
              reacceptanceArtifacts: [] as Artifact[],
            };
            this.store.recordIdempotentCommand({
              actorKey,
              commandId,
              commandType: 'worktree.merge',
              payloadHash,
              response: receipt,
            });
            return receipt;
          });
          return { replayed: false, ...conflictReceipt };
        } catch (conflictSettleError) {
          const reason = `Merge conflict state settlement failed after clean abort for "${wt.worktreeId}": ${conflictSettleError instanceof Error ? conflictSettleError.message : String(conflictSettleError)}`;
          protectUnknown(reason);
          throw conflictSettleError;
        }
      } else {
        const reason = `Git merge failed without a verifiable clean conflict state for "${wt.worktreeId}": ${mergeError instanceof Error ? mergeError.message : String(mergeError)}`;
        protectUnknown(reason);
        conflict('WORKTREE_OPERATION_UNKNOWN', reason);
      }
    }

    // Phase 3: Verify completed Git state BEFORE settling SQLite & releasing lock!
    try {
      this.store.updateWorktreeOperationIntent(mergeIntentId, {
        phase: 'verifying',
        targetVersion: mergedCommitSha,
        approvedSha: headCommitSha,
      });
    } catch (verifyWriteError) {
      const reason = `Failed to persist verifying phase after Git merge "${mergedCommitSha}": ${verifyWriteError instanceof Error ? verifyWriteError.message : String(verifyWriteError)}`;
      protectUnknown(reason, { targetVersion: mergedCommitSha, approvedSha: headCommitSha });
      throw verifyWriteError;
    }

    if (input.crashPoint === 'after_git_before_commit') {
      throw new WorktreeSimulatedCrashError('merge', input.crashPoint, mergeIntentId);
    }

    const verifyLiveMergedGitState = (): { ok: true } | { ok: false; reason: string } => {
      const postInProgress = hasGitInProgressOperation(wt.repoRoot);
      const postTrackedDirty = probeGit(wt.repoRoot, ['status', '--porcelain', '--untracked-files=no']);
      const postBranchState = readGitBranchState(wt.repoRoot);
      const postHead = probeGit(wt.repoRoot, ['rev-parse', 'HEAD']);
      const ok =
        mergedCommitSha !== null &&
        postHead !== null &&
        postHead === mergedCommitSha &&
        postInProgress === null &&
        postTrackedDirty === '' &&
        postBranchState.ok &&
        postBranchState.branch === originalBranch &&
        isMergeCommitForSource(wt.repoRoot, postHead, originalHeadSha, headCommitSha);
      if (ok) return { ok: true };
      return {
        ok: false,
        reason: `Post-merge Git verification failed for "${wt.worktreeId}" (liveHead=${postHead}, expectedHead=${mergedCommitSha}, inProgress=${postInProgress}, branchReadable=${postBranchState.ok}, branch=${postBranchState.ok ? postBranchState.branch : 'UNREADABLE'}, branchError=${postBranchState.ok ? null : postBranchState.error}, expectedBranch=${originalBranch}, dirtyTracked=${postTrackedDirty !== ''})`,
      };
    };

    const preSettleCheck = verifyLiveMergedGitState();
    if (!preSettleCheck.ok) {
      protectUnknown(preSettleCheck.reason, { targetVersion: mergedCommitSha, approvedSha: headCommitSha });
      conflict('WORKTREE_OPERATION_UNKNOWN', preSettleCheck.reason);
    }

    try {
      const finalReceipt = this.store.transaction<MergeReceipt>(() => {
        // Re-read live HEAD, branch/detached state, and cleanliness inside the settlement transaction before committing & releasing locks!
        const liveCheck = verifyLiveMergedGitState();
        if (!liveCheck.ok) {
          conflict('WORKTREE_OPERATION_UNKNOWN', liveCheck.reason);
        }
        const updatedWt = this.store.updateWorktreeRecord(wt.worktreeId, {
          headCommitSha,
          mergedIntoCommitSha: mergedCommitSha,
          conflictedFiles: [],
          status: 'merged',
        });

        const reacceptanceArtifacts = requireReacceptance(
          this.store,
          updatedWt,
          mergedCommitSha!,
          verified.agentId,
          input.postMergeChecksPassed ?? null,
          { targetBranch: originalBranch },
        );
        this.store.updateWorktreeOperationIntent(mergeIntentId, {
          phase: 'completed',
          targetVersion: mergedCommitSha,
          outcomeNote: null,
        });
        releaseBothLocksInTx();
        this.store.appendEvent('worktree.merged', {
          ...fields(updatedWt, 'worktreeId', 'projectId', 'taskId', 'branchName'),
          headCommitSha,
          mergedCommitSha,
          intentId: mergeIntentId,
          writeGeneration: rootLock.writeGeneration,
          reacceptanceArtifactIds: reacceptanceArtifacts.map((a) => a.artifactId),
        });
        if (reacceptanceArtifacts.length > 0) {
          this.store.appendEvent('worktree.reacceptance_required', {
            worktreeId: updatedWt.worktreeId,
            projectId: updatedWt.projectId,
            mergedCommitSha,
            artifacts: reacceptanceArtifacts.map((a) => fields(a, 'artifactId', 'taskId', 'versionRef')),
          });
        }

        const receipt: MergeReceipt = {
          merged: true,
          worktree: updatedWt,
          mergedCommitSha,
          conflictedFiles: [],
          reacceptanceArtifacts,
        };
        this.store.recordIdempotentCommand({
          actorKey,
          commandId,
          commandType: 'worktree.merge',
          payloadHash,
          response: receipt,
        });
        return receipt;
      });
      return { replayed: false, ...finalReceipt };
    } catch (settleError) {
      const reason = `Post-merge state settlement failed after Git merge "${mergedCommitSha}": ${settleError instanceof Error ? settleError.message : String(settleError)}`;
      protectUnknown(reason, { targetVersion: mergedCommitSha, approvedSha: headCommitSha });
      throw settleError;
    }
  }

  /** Preserve dirty and unmerged work unless force is explicit. Remove task and principal write bindings on cleanup. */
  cleanupWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: { readonly worktreeId: string; readonly deleteBranch?: boolean; readonly force?: boolean },
  ): { readonly replayed: boolean; readonly worktree: WorktreeRecord } {
    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'worktree.cleanup',
      payload: {
        worktreeId: input.worktreeId,
        deleteBranch: input.deleteBranch !== false,
        force: input.force === true,
      },
      handler: () => {
        const wt = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
        if (wt.status === 'removed') {
          return wt;
        }
        const unsettledOp = this.findUnsettledOperation({ worktreeId: wt.worktreeId });
        if (unsettledOp) {
          conflict('WORKTREE_OPERATION_UNKNOWN',
            `Cannot remove worktree "${wt.worktreeId}" while operation "${unsettledOp.intentId}" is in phase "${unsettledOp.phase}"`);
        }
        const lock = this.lockManager.inspect(wt.worktreePath);
        if (lock)
          conflict('WORKTREE_IN_USE', `Cannot remove worktree "${wt.worktreeId}" while held by task "${lock.taskId}"`);

        const forceDiscard = input.force === true;
        if (!forceDiscard) verifyRemoval(wt, () => this.assertWorktreeBranch(wt));

        if (existsSync(wt.worktreePath)) {
          if (forceDiscard) {
            try {
              runGit(wt.repoRoot, ['worktree', 'remove', '--force', wt.worktreePath]);
            } catch {
              rmSync(wt.worktreePath, { recursive: true, force: true });
              try {
                runGit(wt.repoRoot, ['worktree', 'prune']);
              } catch {
                // ignore
              }
            }
          } else {
            runGit(wt.repoRoot, ['worktree', 'remove', wt.worktreePath]);
          }
        }

        if (input.deleteBranch !== false) {
          try {
            runGit(wt.repoRoot, ['branch', forceDiscard ? '-D' : '-d', wt.branchName]);
          } catch {
            // branch may already be deleted
          }
        }

        // Unbind removed directory from task.targetDir and worker principal's writableRoots (W3)!
        const task = this.store.getTask(wt.taskId);
        if (task && task.targetDir === wt.worktreePath) {
          const project = this.store.getProject(wt.projectId);
          this.store.updateTaskTargetDir(task.taskId, project?.rootDir ?? null);
        }
        const worker = this.store.getPrincipal(wt.agentId);
        if (worker && worker.fileScope.writableRoots.includes(wt.worktreePath)) {
          this.store.upsertPrincipal(
            {
              ...worker,
              fileScope: {
                ...worker.fileScope,
                writableRoots: worker.fileScope.writableRoots.filter((r) => r !== wt.worktreePath),
              },
            },
            worker.active,
          );
        }

        // Remove autoTree sandbox metadata on cleanup, while STRICTLY preserving any durable task-level
        // `mergeReacceptance:<taskId>` obligations so merged commits can never bypass reacceptance after cleanup.
        if (this.store.getSetting<AutomaticTree>('autoTree:' + wt.taskId)?.id === wt.worktreeId) {
          this.store.setSetting('autoTree:' + wt.taskId, undefined);
        }
        const updated = this.store.updateWorktreeRecord(wt.worktreeId, { status: 'removed' });
        this.store.appendEvent('worktree.removed', {
          ...fields(updated, 'worktreeId', 'projectId', 'taskId'),
          forced: forceDiscard,
        });
        return updated;
      },
    });
    return { replayed, worktree: result };
  }
}
