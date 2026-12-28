import { command } from '../store/command.js';
import { required, conflict, invalid, deny, fields, plannedPath } from '../support.js';
import type { AutomaticTree } from './automatic-tree.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { type ActorKey, type AgentPrincipal, formatAgentActorKey, type WorktreeReconcileAction, type WorktreeRecord } from '@agora/protocol';
export type { WorktreeReconcileAction };
import { type Clock, SystemClock } from '../clock.js';
import { EntityNotFoundError, IdempotencyConflictError, PolicyForbiddenError } from '../errors.js';
import { openWorktreePhases } from '../store/schema.js';
import { givesOpinion } from '../runtime/write-scope.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type {
  DirectoryLockRecord, StoredTask, WorktreeOperationIntentRecord, WorktreeOperationPhase, WorktreeOperationType,
  WorkspaceStateStore,
} from '../store/state-store.js';
import {
  runGit, gitReason, probeGit, readGitBranchState, hasGitInProgressOperation, isAncestor, alreadyMerged, verifyRemoval,
  verifyPrepareDepsReceipt, isProcessAlive, filesInTheWay, gitWorkingDirectories, readGitLimited,
  gitAsync, gitRaw, probeGitAsync, gitInProgress, readGitBranchStateAsync, type GitFailure, gitLimits, spoken,
  trustRepository, forgetRepository, knownRepository, copyGitDir, discoverRepository, populatedSubmodules, populatedSubmodulesNow,
  refuseForeignSubmodules, NO_REPOSITORY,
  nestedRepository, ownTop,
} from './git.js';
import { assertAffectedMergeTargetsValid, requireReacceptance, settled } from './reacceptance.js';
import { logFailure } from '@agora/protocol';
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

export const UNSETTLED_WORKTREE_OPERATION_PHASES: ReadonlySet<WorktreeOperationPhase> = new Set(openWorktreePhases);

export function isWorktreeOperationUnsettled(phase: WorktreeOperationPhase): boolean {
  return UNSETTLED_WORKTREE_OPERATION_PHASES.has(phase);
}

/** Finds any unsettled worktree operation affecting a task directly, via its worktrees/targetDir, or via a sibling merge on the same repo root in the same wave. */
export function findUnsettledWorktreeOperationForTask(
  store: WorkspaceStateStore,
  task: Pick<StoredTask, 'taskId' | 'waveId' | 'targetDir'>,
): WorktreeOperationIntentRecord | null {
  const unsettledOps = store.listUnsettledWorktreeOperations();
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

async function mergeCommitForSource(repoDir: string, headSha: string, originalHeadSha: string | null, pinnedSourceSha: string | null) {
  if (!headSha || !originalHeadSha || !pinnedSourceSha) return false;
  const parentsLine = await probeGitAsync(repoDir, ['rev-list', '--parents', '-n', '1', headSha]);
  const parents = parentsLine ? parentsLine.split(/\s+/).slice(1) : [];
  if (parents.length === 2 && parents[0] === originalHeadSha && parents[1] === pinnedSourceSha) return true;
  return headSha === originalHeadSha &&
    await probeGitAsync(repoDir, ['merge-base', '--is-ancestor', pinnedSourceSha, headSha]) !== null;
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
interface MergeReceipt {
  readonly merged: boolean;
  readonly worktree: WorktreeRecord;
  readonly mergedCommitSha: string | null;
  readonly conflictedFiles: readonly string[];
}

type CommitOptions = {
  readonly unchanged?: boolean;
  readonly finishing?: boolean;
  /** The task explicitly selected previously dirty files. Bind that selection to this checkout. */
  readonly existing?: {readonly head?:string; readonly branch?:string};
};

export class WorktreeManager {
  readonly worktreeBaseDir: string;
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly lockManager: DirectoryWriteLockManager;
  private readonly clock: Clock;
  private readonly activeOperations = new Set<string>();
  /** Copies that Git is removing now. Their records change only when it has finished. */
  private readonly removing = new Set<string>();
  /** The last commit queued in each checkout. */
  private readonly commits = new Map<string, Promise<unknown>>();
  /** Git that works for the Daemon now: merges, removals and preparations of copies, and commits. */
  private readonly working = new Set<Promise<unknown>>();
  private stopping = false;
  private closing = false;

  /**
   * Runs Git work of the Daemon, which a stop waits for. Once the Daemon stops, no new work starts, apart from what
   * finishes a turn that has ended: its save keeps the member's work.
   */
  async track<T>(work: () => Promise<T>, finishing = false): Promise<T> {
    if (this.closing || (this.stopping && !finishing)) conflict('DAEMON_STOPPING', 'Daemon 正在停止，Git 操作留到重新启动以后');
    const run = work();
    this.working.add(run);
    try {
      return await run;
    } finally {
      this.working.delete(run);
    }
  }

  /**
   * Starts no new Git work and resolves when Git has finished what it does. A merge stopped halfway would need a person
   * to reconcile it, so the store closes only after this. The last stop, just before the store closes, refuses the save
   * at the end of a turn as well.
   */
  async stop(last = false): Promise<void> {
    this.stopping = true;
    if (last) this.closing = true;
    while (this.working.size) await Promise.allSettled([...this.working]);
  }

  get stopped(): boolean {
    return this.stopping;
  }

  /**
   * Commits in one checkout run one after another. Members that share it may commit at the same moment, and Git takes
   * the index of the checkout for each commit.
   */
  private async inTurn<T>(cwd: string, work: () => Promise<T>): Promise<T> {
    const key = await probeGitAsync(cwd, ['rev-parse', '--show-toplevel']) ?? resolve(cwd);
    const run = (this.commits.get(key) ?? Promise.resolve()).then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    this.commits.set(key, settled);
    void settled.then(() => { if (this.commits.get(key) === settled) this.commits.delete(key); });
    return run;
  }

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
    for (const op of this.store.listUnsettledWorktreeOperations()) {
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
  /**
   * The Git folders of the projects and their copies, for every Git command Agora runs there. A project's folder is
   * found once and kept: a member could later put a `.git` of their own into a project that is a directory of its
   * repository. A copy's folder comes from the repository it belongs to.
   */
  trustRepositories(): void {
    const saved = { ...this.store.getSetting<Record<string, { top: string; gitDir: string }>>('git.repositories') };
    let changed = false;
    // Looked for again: a project that had none may be a repository now.
    for (const project of this.store.listProjects()) {
      if (project.rootDir && knownRepository(project.rootDir)?.gitDir === NO_REPOSITORY) forgetRepository(project.rootDir);
    }
    const fresh: { root: string; found: { top: string; gitDir: string } }[] = [];
    for (const project of this.store.listProjects()) {
      const root = project.rootDir;
      if (!root || !existsSync(root)) continue;
      const known = saved[root];
      if (known && existsSync(known.top) && existsSync(known.gitDir)) { trustRepository(known.top, known.gitDir); continue; }
      // By itself: a project may be a repository of its own inside another project, whose folder is known already.
      const found = discoverRepository(root);
      if (found) fresh.push({ root, found });
    }
    // Only a repository whose top holds the `.git` naming it, which no setting of the repository can move (ownTop).
    // Outer ones first. Inside a known repository, a found one counts only when it is one of its own (nestedRepository):
    // a `.git` that a member put into a folder of the outer repository does not change whose files those are.
    const owned = fresh.filter(({ root, found }) => ownTop(found, root));
    for (const { root, found } of owned.sort((a, b) => a.found.top.length - b.found.top.length)) {
      const outer = knownRepository(root);
      const known = outer ? nestedRepository(outer, found) ?? outer : found;
      saved[root] = known;
      changed = true;
      trustRepository(known.top, known.gitDir);
    }
    if (changed) this.store.setSetting('git.repositories', saved);
    // A repository found for a project that Agora cannot stand by, such as one whose settings put its work tree where no
    // `.git` names it: Git finds none there either, rather than that one again. So for a copy of a project without a
    // known repository, whose own `.git` a member may have rewritten. Not saved: the next start, or a change of the
    // project, looks again. A project folder that is no repository yet stays as it is, to become one later.
    for (const { root } of fresh) if (!knownRepository(root)) trustRepository(root, NO_REPOSITORY);
    for (const wt of this.store.listWorktreeRecords()) {
      if (wt.status === 'removed' || !existsSync(wt.worktreePath)) continue;
      const repo = knownRepository(wt.repoRoot);
      trustRepository(wt.worktreePath, repo && repo.gitDir !== NO_REPOSITORY ? copyGitDir(repo.gitDir, wt.worktreePath) : NO_REPOSITORY);
    }
  }

  recoverOperationsOnBoot(): string[] {
    return this.store.transaction(() => {
      const recovered: string[] = [];
      for (const op of this.store.listUnsettledWorktreeOperations()) {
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
        const task = this.store.getTask(op.taskId);
        const now = this.clock.now();
        const pausing = !!task && ['pending', 'ready'].includes(task.status);
        if (auto && auto.id === op.worktreeId && (!auto.issue || pausing)) {
          // A pause made here is a problem's, which the next merged version of the goal supersedes.
          this.store.setSetting('autoTree:' + op.taskId, {
            ...auto,
            issue: auto.issue ?? `WORKTREE_OPERATION_UNKNOWN · ${note}`,
            ...(pausing ? { blockedAt: now } : {}),
          });
        }
        if (task && pausing) {
          this.store.updateTask(task.taskId, {
            status: 'paused',
            prePauseStatus: task.status,
            pausedAt: now,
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
    const { intentId, holderAgentId, sourceTargetDir, sourceWriteGeneration } = intent;
    const locks: [string, number][] = [[intent.targetDir, intent.writeGeneration]];
    if (sourceTargetDir && sourceWriteGeneration !== null) locks.push([sourceTargetDir, sourceWriteGeneration]);
    for (const [dir, generation] of locks) {
      const lock = this.store.getDirectoryLock(resolve(dir));
      if (!lock) conflict('WORKTREE_LOCK_MISSING', `Lock for intent ${intentId} on ${dir} is missing (generation ${generation})`);
      if (lock.intentId !== intentId || lock.holderAgentId !== holderAgentId || lock.writeGeneration !== generation)
        conflict('WORKTREE_LOCK_OWNERSHIP_MISMATCH', `Lock on ${dir} held by intent ${lock.intentId} at generation ${lock.writeGeneration}, expected ${intentId} at ${generation}`);
    }
    for (const [dir, generation] of locks) {
      if (!this.lockManager.release(dir, generation, {intentId, holderAgentId}))
        conflict('WORKTREE_LOCK_RELEASE_FAILED', 'Failed to release lock for ' + intentId + ' on ' + dir);
    }
    return true;
  }

  // Normal completion and recovery must persist the same source SHA, delivery
  // requirements and idempotency receipt before either directory is unlocked.
  private settleMerge(intent: WorktreeOperationIntentRecord, mergedCommitSha: string, headCommitSha: string,
    reconciliationNote?: string) {
    const {store} = this;
    const {intentId, worktreeId, writeGeneration, actorKey, commandId, commandType, payloadHash} = intent;
    const reconciled = reconciliationNote !== undefined;
    const worktree = store.updateWorktreeRecord(worktreeId, {
      headCommitSha, mergedIntoCommitSha: mergedCommitSha, conflictedFiles: [], status: 'merged',
    });
    requireReacceptance(store, worktree, mergedCommitSha, intent.originalBranch);
    const updatedIntent = store.updateWorktreeOperationIntent(intentId, {
      phase:reconciled ? 'reconciled' : 'completed', targetVersion:mergedCommitSha, processStopped:true,
      processPid:null, outcomeNote:reconciliationNote ?? null,
    });
    const receipt: MergeReceipt = {merged:true, worktree, mergedCommitSha, conflictedFiles:[]};
    if (actorKey && commandId && commandType && payloadHash) {
      const prior = store.getIdempotentCommandEntry(actorKey as ActorKey, commandId);
      if (prior && (prior.commandType !== commandType || prior.payloadHash !== payloadHash))
        throw new IdempotencyConflictError(actorKey as ActorKey, commandId);
      if (!prior) store.recordIdempotentCommand({actorKey:actorKey as ActorKey, commandId, commandType, payloadHash, response:receipt});
    }
    const lockReleased = this.assertAndReleaseIntentLocks(intent);
    store.appendEvent('worktree.merged', {
      ...fields(worktree, 'worktreeId', 'projectId', 'taskId', 'branchName'),
      headCommitSha, mergedCommitSha, intentId, writeGeneration, reconciled,
    });
    return {receipt, updatedIntent, lockReleased};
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
        const task = this.store.getTask(intent.taskId);
        if (task?.status === 'paused' && (task.prePauseStatus === 'pending' || task.prePauseStatus === 'ready')) {
          this.store.updateTask(task.taskId, { status: task.prePauseStatus, prePauseStatus: null, pausedAt: null });
        }
        const {updatedIntent, lockReleased} = this.settleMerge(intent, mergedCommitSha, intent.approvedSha,
          input.note ?? 'Confirmed merged state via reconciliation');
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
        return { intent: updatedIntent, inspection, lockReleased };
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

  async changes(projectId: string) {
    const project = required(this.store.getProject(projectId), 'Project', projectId);
    const cwd = project.rootDir;
    const branch = runGit(cwd, ['branch', '--show-current']);
    let head: string | null = null;
    try { head = runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']); } catch { /* unborn branch */ }
    // A diff of any size, but no more than a screen and a page can hold. The rest stays a command away.
    const [status, diff] = await Promise.all([readGitLimited(cwd, ['status', '--porcelain', '-uall', '--', '.'], 256 * 1024),
      readGitLimited(cwd, ['diff', '--no-ext-diff', ...(head ? ['HEAD'] : []), '--', '.'], 1024 * 1024)]);
    const size = (part: { bytes: number; more: boolean }) => (part.more ? '超过 ' : '共 ') + part.bytes + ' 字节';
    return {
      projectId, branch, head,
      status: status.text + (status.truncated ? '\n…（' + size(status) + '，完整列表请在项目目录运行 git status）' : ''),
      diff: diff.text + (diff.truncated ? '\n…（改动' + size(diff) + '，以上只显示前 1 MiB。完整内容请在项目目录运行 git diff' +
        (head ? ' HEAD' : '') + '）' : ''),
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

  /**
   * With `unchanged` the files may have been committed meanwhile, for example by the member while the turn ended: when none
   * of them has a change left once it is its turn, nothing is committed and the result says so.
   */
  async commitAttempt(agentId: string, attemptId: string, cwd: string, initial: Set<string>, files: string[], message: string,
    options: CommitOptions = {}) {
    const lock = this.store.listDirectoryLocks().find(l=>l.attemptId===attemptId && l.targetDir===resolve(cwd));
    if (lock?.status !== 'held' || lock.attemptId !== attemptId || lock.holderAgentId !== agentId ||
        lock.workspaceId !== this.store.workspaceId) throw new PolicyForbiddenError('This attempt does not hold the project lock');
    const task = this.store.getTask(lock.taskId)!;
    if (!options.existing && files.some(f=>initial.has(f)))
      throw new PolicyForbiddenError('Selected files already had changes when the attempt started. 已核对且获准提交这些已有改动时，逐项指定 files 并传 includeExisting:true，无需 git add。');
    return this.commitPaths(cwd, task.projectId, files, message, formatAgentActorKey(agentId), options);
  }

  /** Commit only explicit paths. Unrelated staged and unstaged user changes stay untouched. */
  async commit(projectId: string, files: string[], message: string, actor: string) {
    const project = required(this.store.getProject(projectId), 'Project', projectId);
    const cwd = project.rootDir;
    const intentId = 'commit-' + randomUUID();
    const lock = this.lockManager.acquire({ targetDir: cwd, intentId, taskId: intentId,
      attemptId: intentId, holderAgentId: actor });
    try {
      return await this.commitPaths(cwd, projectId, files, message, actor);
    } finally {
      this.lockManager.release(cwd, lock.writeGeneration);
    }
  }

  /**
   * Releases the directories of commits that the daemon could not see through. No task and no record belongs to them,
   * so nobody could decide about them, and nobody has to: Git finishes the commit alone or leaves the branch as it was.
   * Returns whether Git still works on one.
   */
  releaseInterruptedCommits(): boolean {
    let busy = false, working: string[] | undefined | null = null;
    for (const { intentId, targetDir, writeGeneration } of this.store.listDirectoryLocks()) {
      if (!intentId.startsWith('commit-') || this.store.getExecutionIntent(intentId)) continue;
      // A Git process that works there: its hooks may still run, after Git has given up the index. After a power cut
      // none does, and a leftover index.lock stays for Git to name when it is next used.
      working ??= gitWorkingDirectories();
      const top = probeGit(targetDir, ['rev-parse', '--show-toplevel']) ?? resolve(targetDir);
      const index = probeGit(targetDir, ['rev-parse', '--git-path', 'index.lock']);
      const running = working ? working.some(dir => dir === top || dir.startsWith(top + sep))
        : !!index && existsSync(resolve(targetDir, index));
      if (running) busy = true;
      else this.lockManager.release(targetDir, writeGeneration, { intentId });
    }
    return busy;
  }

  private async commitPaths(cwd: string, projectId: string, files: string[], message: string, actor: string,
    options: CommitOptions = {}) {
    if (!files.length || !message.trim() || files.some(f => typeof f !== 'string' || !f.trim() ||
      f.startsWith('/') || f.split('/').some(s => !s || s === '.' || s === '..' || s === '.git'))) {
      invalid('INVALID_COMMIT', 'Specify individual project-relative paths and a commit message');
    }
    return this.track(() => this.inTurn(cwd, () => this.commitNow(cwd, projectId, files, message, actor, options)), options.finishing);
  }

  private async commitNow(cwd: string, projectId: string, files: string[], message: string, actor: string,
    options: CommitOptions = {}) {
    const git = (...args: string[]) => gitAsync(cwd, ['--literal-pathspecs', ...args]);
    // Asked first: with nothing to commit, Git itself would show what changed, and look into submodules to do so.
    if (!await gitRaw(cwd, ['--literal-pathspecs', 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...files])) {
      if (!options.unchanged) invalid('NOTHING_TO_COMMIT', '所选文件没有改动，无需提交');
      return { projectId, files: [] as string[], commit: await git('rev-parse', 'HEAD'), unchanged: true };
    }
    // Before the index changes: Git may look into each submodule while it commits.
    await refuseForeignSubmodules(cwd, 'commit');
    const paths = (await git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...files)).split('\0');
    if (files.some(f => !paths.includes(f)) || paths.some(f => f && !files.includes(f)))
      invalid('INVALID_COMMIT', 'Select individual tracked or untracked files');
    if (await git('diff', '--cached', '--name-only', '--', ...files))
      conflict('STAGED_CHANGES', 'Selected files contain staged user changes');
    const newFiles = (await git('ls-files', '--others', '--exclude-standard', '-z', '--', ...files)).split('\0').filter(Boolean);
    const before = await probeGitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (options.existing) {
      // Inside the checkout's commit queue, before touching the index.
      const branch=await probeGitAsync(cwd,['symbolic-ref','--quiet','HEAD']);
      if (!options.existing.branch || branch!=='refs/heads/'+options.existing.branch ||
          before!==(options.existing.head??null))
        conflict('COMMIT_BASE_CHANGED','分支或 HEAD 已变化。请重新核对版本和指定文件后再开一轮提交。');
    }
    if (newFiles.length) await git('add', '--intent-to-add', '--', ...newFiles);
    // New files that no commit took go back to untracked. Left as intended additions, they made the user's `git stash` fail.
    const untrack = async () => {
      let committed = new Set<string>();
      try { committed = new Set((await git('ls-tree', '--name-only', '-z', 'HEAD', '--', ...newFiles)).split('\0')); } catch { /* no commit yet */ }
      const back = newFiles.filter((file) => !committed.has(file)), taken = newFiles.filter((file) => committed.has(file));
      try {
        if (back.length) await git('rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...back);
        // A commit made meanwhile took them. The index follows it.
        if (taken.length) await git('reset', '-q', '--', ...taken);
      } catch { /* the commit error says more */ }
    };
    // Someone committed meanwhile, as the user may in a terminal of their own, and the commit took these files or others.
    // The index follows HEAD for them, or the user's next commit would undo them. A file the user staged meanwhile stays
    // as it is.
    // Paths from the top of the repository, which may hold the project in a folder; a rename counts as both of its paths.
    const follow = async () => {
      try {
        const top = await git('rev-parse', '--show-toplevel');
        const prefix = await git('rev-parse', '--show-prefix');
        const list = async (...args: string[]) =>
          (await gitRaw(top, ['--literal-pathspecs', ...args])).split('\0').filter(Boolean);
        const changed = before ? await list('diff', '--name-only', '-z', '--no-renames', before, 'HEAD') : [];
        const staged = new Set(before && changed.length
          ? await list('diff', '--cached', '--name-only', '-z', '--no-renames', before, '--', ...changed) : []);
        await gitAsync(top, ['--literal-pathspecs', 'reset', '-q', '--',
          ...new Set([...files.map((file) => prefix + file), ...changed.filter((file) => !staged.has(file))])]);
      } catch { /* the commit error says more */ }
    };
    let note: string | undefined;
    try {
      // Git runs beside the Daemon, which serves every workspace meanwhile. A commit of a large checkout, or one a signing
      // key waits for, may take long; past the limit Git is stopped together with what it started. No hook runs.
      await gitAsync(cwd, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...files], gitLimits.long);
    } catch (error) {
      const late = (error as GitFailure).code === 'ETIMEDOUT';
      const after = await probeGitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      // Git may report an error after the commit is made. Then the files belong to it and stay in the index.
      if (after !== before) {
        if (!late) throw error;
        // Ours only when it carries our message on top of what was there. Someone else may have committed meanwhile.
        const ours = (await probeGitAsync(cwd, ['log', '-1', '--format=%B', 'HEAD']))?.trim() === message.trim() &&
          (await probeGitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^'])) === before;
        if (!ours) {
          await follow();
          conflict('COMMIT_REJECTED', '提交 ' + spoken(gitLimits.long) + '内没有完成。其间 HEAD 被别的提交改动了（现在是 ' + (after ?? '').slice(0, 12) +
            '），本次提交没有完成，Git 已停止。请在项目目录用 git log 和 git status 核对后再提交');
        }
        note = '提交已完成。Git 在提交之后超过 ' + spoken(gitLimits.long) + '仍未结束，已停止';
      } else {
        if (newFiles.length) await untrack();
        const said = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error instanceof Error ? error.message : String(error));
        conflict('COMMIT_REJECTED', (late
          ? '提交 ' + spoken(gitLimits.long) + '内没有完成，没有提交任何内容，Git 和它启动的程序已停止。请用 git status 核对，' +
            '再在项目目录直接用 git commit 提交。'
          : '提交没有完成，文件保持原样。') + 'Git 的回复：' + said.slice(0, 2000));
      }
    }
    const commit = await git('rev-parse', 'HEAD');
    this.store.appendEvent('delivery.committed', { projectId, files, commit, actor,
      ...(options.existing && {includeExisting:true}) });
    return { projectId, files, commit, ...(note && { note }) };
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
      if (givesOpinion(this.store, task) || task.repoWrite === false || task.assignee !== input.agentId || task.status === 'running' || task.status === 'needs_reconciliation') {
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
      trustRepository(worktreePath, copyGitDir(knownRepository(repoRoot)?.gitDir ?? runGit(repoRoot, ['rev-parse', '--absolute-git-dir']), worktreePath));

      this.store.onRollback(() => {
        // Only remove a branch we just created if it is still clean and unchanged.
        try {
          if (runGit(worktreePath, ['rev-parse', 'HEAD']) !== baseCommitSha) return;
          runGit(repoRoot, ['worktree', 'remove', worktreePath]);
          runGit(repoRoot, ['branch', '-d', branchName]);
          forgetRepository(worktreePath);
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
  async mergeWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly worktreeId: string;
      readonly approvedSha?: string;
      readonly crashPoint?: WorktreeOperationCrashPoint;
      /** Asked under both locks just before Git runs. A reason given holds the merge back: nothing is merged. */
      readonly hold?: () => string | undefined;
    },
  ): Promise<MergeReceipt & {readonly replayed:boolean}> {
    return this.track(async () => {
      const mergeIntentId = `wt-merge-${randomUUID().slice(0, 8)}`;
      // Git works beside the Daemon now. Until the merge returns, others see it running here, not interrupted.
      this.activeOperations.add(mergeIntentId);
      try {
        return await this.merge(mergeIntentId, caller, commandId, input);
      } finally {
        this.activeOperations.delete(mergeIntentId);
      }
    });
  }

  private async merge(
    mergeIntentId: string,
    caller: AgentPrincipal,
    commandId: string,
    input: Parameters<WorktreeManager['mergeWorktree']>[2],
  ): Promise<MergeReceipt & {readonly replayed:boolean}> {
    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);
    const idempotencyPayload = {
      worktreeId: input.worktreeId,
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
    const expectedSource = (wt: WorktreeRecord) => {
      const tree = this.store.getSetting<AutomaticTree>('autoTree:' + wt.taskId);
      if (tree?.id !== wt.worktreeId || !tree.approved) conflict('WORKTREE_NOT_APPROVED', 'No pinned source for ' + wt.worktreeId);
      if (input.approvedSha !== undefined && input.approvedSha !== tree.approved)
        conflict('APPROVED_SHA_MISMATCH', 'Source differs from the pinned commit for ' + wt.worktreeId);
      return tree.approved;
    };
    const earlyExpectedSha = expectedSource(existing);
    if (existing.status === 'merged' && existing.mergedIntoCommitSha && await alreadyMerged(existing)) {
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

    const repoInProgress = await gitInProgress(existing.repoRoot);
    if (repoInProgress) {
      conflict('DIRTY_MERGE_TARGET', `Target repository has in-progress Git operation "${repoInProgress}"; resolve before merging`);
    }
    const wtInProgress = await gitInProgress(existing.worktreePath);
    if (wtInProgress) {
      conflict('WORKTREE_DIRTY', `Worktree "${existing.worktreeId}" has in-progress Git operation "${wtInProgress}"`);
    }
    if (await gitAsync(existing.repoRoot, ['status', '--porcelain', '--untracked-files=no'])) {
      conflict('DIRTY_MERGE_TARGET', 'Preserve tracked changes in the target branch before merging');
    }

    const validateApprovalAndSource = async (wt: WorktreeRecord) => {
      this.assertWorktreeBranch(wt);
      const branchState = await readGitBranchStateAsync(wt.repoRoot);
      if (!branchState.ok) {
        conflict('DIRTY_MERGE_TARGET', `Cannot verify target repository branch state in "${wt.repoRoot}": ${branchState.error}`);
      }
      const originalBranch = branchState.branch;
      const originalHeadSha = await gitAsync(wt.repoRoot, ['rev-parse', 'HEAD']);
      const wtHead = await gitAsync(wt.worktreePath, ['rev-parse', 'HEAD']);
      const wtStatus = await gitAsync(wt.worktreePath, ['status', '--porcelain']);
      assertAffectedMergeTargetsValid(this.store, wt, {
        repoRoot: wt.repoRoot,
        targetBranch: originalBranch,
        headCommitSha: originalHeadSha,
        ...(!wtStatus ? { sourceCommitSha: wtHead } : {}),
      });
      const requiredApprovedSha = expectedSource(wt);
      if (wtStatus.length) conflict('WORKTREE_DIRTY', '请先提交副本修改');
      if (!requiredApprovedSha || wtHead !== requiredApprovedSha)
        conflict('APPROVED_SHA_MISMATCH', '副本已改变，不能合并未确认的提交');
      // Before anything is recorded: Git may look into each submodule while it merges.
      await refuseForeignSubmodules(wt.repoRoot, 'merge');
      const files = await filesInTheWay(wt.repoRoot, requiredApprovedSha);
      if (files.length) conflict('MERGE_WOULD_OVERWRITE', '合并会覆盖没有纳入 Git 的文件 ' + files.slice(0, 5).join('、') +
        (files.length > 5 ? ' 等 ' + files.length + ' 个' : '') + '。请先移走或改名，再继续目标');
      return {
        originalBranch,
        originalHeadSha,
        wtHead,
        wtStatus,
        pinnedSourceSha: requiredApprovedSha,
      };
    };

    // Git runs outside SQLite and beside the Daemon. What it sees here is recorded with the intent and seen again under
    // the locks below.
    const checked = await validateApprovalAndSource(existing);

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

      const lockedState = checked;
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
        payloadHash: lookup.payloadHash,
      };
    });

    if (started.replayed) {
      return { replayed: true, ...started.receipt };
    }

    const { wt, rootLock, sourceLock, payloadHash } = started;
    const { originalBranch, originalHeadSha } = checked;
    const headCommitSha = checked.pinnedSourceSha;

    if (input.crashPoint === 'after_intent_before_git') {
      throw new WorktreeSimulatedCrashError('merge', input.crashPoint, mergeIntentId);
    }

    const currentIntent = () => required(this.store.getWorktreeOperationIntent(mergeIntentId), 'Merge intent', mergeIntentId);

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
      } catch (error) {
        // SQLite is unavailable altogether. The next start of the Daemon locks the directory again from its intent.
        logFailure('worktree', '没能保护待核对的目录', 'error')(error);
      }
    };

    // Again under both locks: no writer of Agora can change either checkout now. Whatever changed since the first look
    // ends the merge before Git changes anything, and the same command may run again.
    try {
      const locked = await validateApprovalAndSource(wt);
      if (locked.originalBranch !== originalBranch || locked.originalHeadSha !== originalHeadSha || locked.pinnedSourceSha !== headCommitSha)
        conflict('MERGE_TARGET_MOVED', `目标分支或副本在合并前改变了（${wt.worktreeId}），稍后重新合并`);
      const held = input.hold?.();
      if (held) conflict('MERGE_HELD', held);
    } catch (changed) {
      try {
        this.store.transaction(() => {
          this.store.updateWorktreeOperationIntent(mergeIntentId, {
            phase: 'failed_clean',
            outcomeNote: 'Merge stopped before Git ran: ' + (changed instanceof Error ? changed.message : String(changed)),
          });
          this.assertAndReleaseIntentLocks(currentIntent());
        });
      } catch (settleError) {
        protectUnknown(`Merge could not settle after its checks failed under lock for "${wt.worktreeId}": ${settleError instanceof Error ? settleError.message : String(settleError)}`);
      }
      throw changed;
    }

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

    try {
      // Strictly merge the pinned immutable commit SHA — never a mutable branch ref!
      await gitAsync(wt.repoRoot, ['merge', '--no-ff', '--no-edit', headCommitSha], gitLimits.long);
      mergedCommitSha = await gitAsync(wt.repoRoot, ['rev-parse', 'HEAD']);
    } catch (mergeError) {
      const conflictRaw = await probeGitAsync(wt.repoRoot, ['diff', '--name-only', '--diff-filter=U']) ?? '';
      conflictedFiles = conflictRaw
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      // A hook or a cancelled signature refuses the commit after Git has prepared the merge. That merge is ours to undo.
      const prepared = await probeGitAsync(wt.repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']) === headCommitSha;

      if (conflictedFiles.length > 0 || prepared) {
        // Attempt clean merge --abort and POSITIVELY VERIFY pre-merge Git state before releasing lock!
        let abortError: unknown = null;
        try {
          await gitAsync(wt.repoRoot, ['merge', '--abort'], gitLimits.long);
        } catch (err) {
          abortError = err;
        }
        const postAbortInProgress = await gitInProgress(wt.repoRoot);
        const postAbortHead = await probeGitAsync(wt.repoRoot, ['rev-parse', 'HEAD']);
        const postAbortBranchState = await readGitBranchStateAsync(wt.repoRoot);
        const postAbortTrackedDirty = await probeGitAsync(wt.repoRoot, ['status', '--porcelain', '--untracked-files=no']);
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

        if (!conflictedFiles.length) {
          const refusal = gitReason(mergeError);
          try {
            this.store.transaction(() => {
              this.store.updateWorktreeOperationIntent(mergeIntentId, {
                phase: 'failed_clean',
                outcomeNote: `Merge commit refused and undone: ${refusal}`,
              });
              this.assertAndReleaseIntentLocks(currentIntent());
            });
          } catch (settleError) {
            protectUnknown(`Refused merge state settlement failed after clean abort for "${wt.worktreeId}": ${settleError instanceof Error ? settleError.message : String(settleError)}`);
            throw settleError;
          }
          // No receipt is recorded, so the same command merges again once the cause is gone.
          conflict('MERGE_REFUSED', `Git 没有完成合并，目标分支已还原。${refusal}`);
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
            this.assertAndReleaseIntentLocks(currentIntent());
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

    const verifyLiveMergedGitState = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const postInProgress = await gitInProgress(wt.repoRoot);
      const postTrackedDirty = await probeGitAsync(wt.repoRoot, ['status', '--porcelain', '--untracked-files=no']);
      const postBranchState = await readGitBranchStateAsync(wt.repoRoot);
      const postHead = await probeGitAsync(wt.repoRoot, ['rev-parse', 'HEAD']);
      const ok =
        mergedCommitSha !== null &&
        postHead !== null &&
        postHead === mergedCommitSha &&
        postInProgress === null &&
        postTrackedDirty === '' &&
        postBranchState.ok &&
        postBranchState.branch === originalBranch &&
        await mergeCommitForSource(wt.repoRoot, postHead, originalHeadSha, headCommitSha);
      if (ok) return { ok: true };
      return {
        ok: false,
        reason: `Post-merge Git verification failed for "${wt.worktreeId}" (liveHead=${postHead}, expectedHead=${mergedCommitSha}, inProgress=${postInProgress}, branchReadable=${postBranchState.ok}, branch=${postBranchState.ok ? postBranchState.branch : 'UNREADABLE'}, branchError=${postBranchState.ok ? null : postBranchState.error}, expectedBranch=${originalBranch}, dirtyTracked=${postTrackedDirty !== ''})`,
      };
    };

    // The last look at Git, under both locks. Nothing of the Daemon runs between it and the settlement below.
    const preSettleCheck = await verifyLiveMergedGitState();
    if (!preSettleCheck.ok) {
      protectUnknown(preSettleCheck.reason, { targetVersion: mergedCommitSha, approvedSha: headCommitSha });
      conflict('WORKTREE_OPERATION_UNKNOWN', preSettleCheck.reason);
    }

    try {
      const finalReceipt = this.store.transaction<MergeReceipt>(() =>
        this.settleMerge(currentIntent(), mergedCommitSha!, headCommitSha!).receipt);
      return { replayed: false, ...finalReceipt };
    } catch (settleError) {
      const reason = `Post-merge state settlement failed after Git merge "${mergedCommitSha}": ${settleError instanceof Error ? settleError.message : String(settleError)}`;
      protectUnknown(reason, { targetVersion: mergedCommitSha, approvedSha: headCommitSha });
      throw settleError;
    }
  }

  /** Preserve dirty and unmerged work during cleanup. Remove task and principal write bindings on cleanup. */
  cleanupWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: { readonly worktreeId: string },
  ): Promise<{ readonly replayed: boolean; readonly worktree: WorktreeRecord }> {
    return this.track(() => this.cleanup(caller, commandId, input));
  }

  private async cleanup(
    caller: AgentPrincipal,
    commandId: string,
    input: { readonly worktreeId: string },
  ): Promise<{ readonly replayed: boolean; readonly worktree: WorktreeRecord }> {
    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);
    const request = { actorKey, commandId, commandType: 'worktree.cleanup', payload: { worktreeId: input.worktreeId } };
    const earlier = this.store.lookupIdempotentCommand<WorktreeRecord>(request);
    if (earlier.found) return { replayed: true, worktree: earlier.result };

    const free = (wt: WorktreeRecord) => {
      const unsettledOp = this.findUnsettledOperation({ worktreeId: wt.worktreeId });
      if (unsettledOp) {
        conflict('WORKTREE_OPERATION_UNKNOWN',
          `Cannot remove worktree "${wt.worktreeId}" while operation "${unsettledOp.intentId}" is in phase "${unsettledOp.phase}"`);
      }
      const lock = this.lockManager.inspect(wt.worktreePath);
      if (lock)
        conflict('WORKTREE_IN_USE', `Cannot remove worktree "${wt.worktreeId}" while held by task "${lock.taskId}"`);
      if (this.removing.has(wt.worktreeId)) conflict('WORKTREE_IN_USE', `Worktree "${wt.worktreeId}" is being removed`);
    };
    const wt = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
    if (wt.status !== 'removed') {
      free(wt);
      // Removing a large checkout takes seconds. Git does it outside SQLite and beside the Daemon, and only then is the
      // record changed. Interrupted, the same command finishes what Git left.
      this.removing.add(wt.worktreeId);
      try {
        await verifyRemoval(wt, () => this.assertWorktreeBranch(wt));
        // Git checks a copy for changes before it removes it, looking into submodules too: with their own settings.
        const submodules = existsSync(wt.worktreePath) ? await populatedSubmodules(wt.worktreePath) : [];
        if (submodules.length) conflict('WORKTREE_HAS_SUBMODULES', `副本 ${wt.worktreeId} 中检出了子模块 ` +
          submodules.join('、') + `，Agora 不替你删除。请核对后在项目目录运行 git worktree remove ${wt.worktreePath}`);
        if (existsSync(wt.worktreePath)) await gitAsync(wt.repoRoot, ['worktree', 'remove', wt.worktreePath], 120_000);
        if (await probeGitAsync(wt.repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + wt.branchName]) !== null)
          await gitAsync(wt.repoRoot, ['branch', '-d', wt.branchName]);
      } finally {
        this.removing.delete(wt.worktreeId);
      }
    }
    const { replayed, result } = this.store.executeIdempotentCommand({
      ...request,
      handler: () => {
        const live = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
        if (live.status === 'removed') {
          return live;
        }
        const updated = this.forgetWorktree(live);
        this.store.appendEvent('worktree.removed', {
          ...fields(updated, 'worktreeId', 'projectId', 'taskId'),
        });
        return updated;
      },
    });
    return { replayed, worktree: result };
  }

  /**
   * Takes away the copy of a task that has ended, such as a failed `--worktree` task, which otherwise keeps its
   * project from being archived and its member from leaving. Nothing that Git can keep is lost: uncommitted changes
   * are committed in the copy first, and every commit the project lacks stays on a branch that the result names.
   * What Git cannot keep stops the discard instead: nested repositories, submodules, and ignored files other than
   * rebuildable ones such as `node_modules`, unless `deleteIgnored` says that they may go.
   */
  discardWorktree(caller: AgentPrincipal, commandId: string, input: { readonly worktreeId: string; readonly deleteIgnored?: boolean }) {
    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const record = (outcome: { keptBranches: string[]; savedChanges: boolean; deletedIgnored: number; workBranch: string | null }) =>
      this.store.executeIdempotentCommand({
        actorKey: formatAgentActorKey(verified.agentId), commandId, commandType: 'worktree.discard',
        payload: { worktreeId: input.worktreeId, deleteIgnored: input.deleteIgnored === true },
        handler: () => {
          const wt = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
          const updated = wt.status === 'removed' ? wt : this.forgetWorktree(wt);
          if (wt.status !== 'removed') {
            this.store.setSetting('discardedCopy:' + wt.taskId, wt.worktreeId);
            this.store.appendEvent('worktree.discarded', { ...fields(updated, 'worktreeId', 'projectId', 'taskId'), ...outcome });
          }
          return { worktree: updated, keptBranch: outcome.keptBranches[0] ?? null, ...outcome };
        },
      });
    const wt = existing;
    if (wt.status === 'removed') {
      const { replayed, result } = record({ keptBranches: [], savedChanges: false, deletedIgnored: 0, workBranch: null });
      return { replayed, ...result };
    }
    const task = this.store.getTask(wt.taskId);
    if (task && !['failed', 'succeeded', 'cancelled', 'timed_out'].includes(task.status))
      conflict('WORKTREE_TASK_ACTIVE', `任务 ${task.taskId} 还没有结束（${task.status}），不能丢弃它的副本。需要时先取消任务`);
    const unsettled = this.findUnsettledOperation({ worktreeId: wt.worktreeId });
    if (unsettled) conflict('WORKTREE_OPERATION_UNKNOWN', `副本 ${wt.worktreeId} 的操作 ${unsettled.intentId} 结果未知，请先核对`);
    const lock = this.lockManager.inspect(wt.worktreePath);
    if (lock) conflict('WORKTREE_IN_USE', `副本 ${wt.worktreeId} 正被任务 ${lock.taskId} 使用`);

    // What Git knows of every checkout of this repository, the copy included, even when its directory is gone.
    const listed = worktreeList(wt.repoRoot);
    const same = (path: string) => plannedPath(path) === plannedPath(wt.worktreePath);
    const entry = listed.find(w => same(w.path));
    if (entry?.locked) conflict('WORKTREE_LOCKED', `副本 ${wt.worktreeId} 已被 git worktree lock 锁定。确认后运行 git worktree unlock ${wt.worktreePath}，再丢弃`);
    // The first `-saved` name that no branch has yet.
    const freeSaved = () => {
      let name = wt.branchName + '-saved';
      for (let n = 2; probeGit(wt.repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + name]) !== null; n++) name = wt.branchName + '-saved-' + n;
      return name;
    };
    const present = existsSync(wt.worktreePath);
    let savedChanges = false, deletedIgnored = 0;
    let tip: string | null = null;
    if (present) {
      const busy = hasGitInProgressOperation(wt.worktreePath);
      if (busy) conflict('WORKTREE_GIT_BUSY', `副本 ${wt.worktreeId} 里有进行中的 Git 操作（${busy}），请先在 ${wt.worktreePath} 处理`);
      // Checked out submodules by the index as well: Git would look into them, with their own settings, to add changes.
      const nested = [...new Set([...nestedRepositories(wt.worktreePath), ...populatedSubmodulesNow(wt.worktreePath)])].sort();
      if (nested.length) conflict('WORKTREE_NESTED_REPOSITORY', `副本 ${wt.worktreeId} 里有嵌套仓库或子模块：${nested.slice(0, 8).join('、')}。` +
        '丢弃会删除其中的提交和改动。请先把它们移到别处或推送到远端，再丢弃');
      const inCopy = (...args: string[]) => runGit(wt.worktreePath, ['--literal-pathspecs', ...args]);
      const ignored = inCopy('status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=all').split('\0')
        .filter(line => line.startsWith('!! ')).map(line => line.slice(3).replace(/\/$/, ''));
      const keepable = ignored.filter(path => !path.split('/').some(part => rebuildable.has(part)));
      if (keepable.length && !input.deleteIgnored)
        conflict('WORKTREE_IGNORED_FILES', `副本 ${wt.worktreeId} 里有被 Git 忽略的文件：${keepable.slice(0, 8).join('、')}` +
          (keepable.length > 8 ? ' 等 ' + keepable.length + ' 项' : '') + '。丢弃会删除它们。先把需要的移走，确认其余不要后加 --delete-ignored 再丢弃');
      deletedIgnored = ignored.length;
      if (inCopy('status', '--porcelain', '--untracked-files=all')) {
        // Never onto a branch that someone else may use, such as one the member switched to. A branch of its own takes it.
        if (entry?.branch && entry.branch !== 'refs/heads/' + wt.branchName) inCopy('switch', '-q', '-c', freeSaved());
        inCopy('add', '-A', '--', '.');
        inCopy('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '--quiet',
          '-m', `agora: 丢弃副本 ${wt.worktreeId} 时保存的未提交改动`);
        savedChanges = true;
      }
      tip = inCopy('rev-parse', 'HEAD');
    } else {
      tip = entry?.head ?? null;
    }
    const ref = 'refs/heads/' + wt.branchName;
    const branchTip = probeGit(wt.repoRoot, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']);
    const elsewhere = listed.some(w => w.branch === ref && !same(w.path));
    // The copy's own branches: its branch, and those that an earlier discard saved for it.
    const own = (name: string) => name === wt.branchName || name === wt.branchName + '-saved' || name.startsWith(wt.branchName + '-saved-');
    // Full names: a tag of the same name makes Git shorten a branch to `heads/…`. A few names are enough to decide.
    const holders = (commit: string) =>
      runGit(wt.repoRoot, ['for-each-ref', '--contains', commit, '--count=64', '--format=%(refname)', 'refs/heads/']).split('\n')
        .filter(Boolean).map(name => name.slice('refs/heads/'.length));
    // Safe means on a branch of the project's own. A detached checkout keeps nothing once it moves on.
    const unmerged = (commit: string | null) => !!commit && !holders(commit).some(name => !own(name));
    // Everything the project lacks stays on a branch, made before the copy goes. A name in use is never taken over.
    const kept = new Set<string>();
    if (branchTip && (unmerged(branchTip) || elsewhere)) kept.add(wt.branchName);
    if (unmerged(tip) && tip !== branchTip && !holders(tip!).some(name => own(name) && (name !== wt.branchName || kept.has(name))))
      runGit(wt.repoRoot, ['branch', freeSaved(), tip!]);
    // Saved branches that still hold work, including one saved by an earlier attempt that stopped halfway.
    for (const ref of runGit(wt.repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads/' + wt.branchName + '-saved*']).split('\n')) {
      const name = ref.slice('refs/heads/'.length);
      if (ref && own(name) && unmerged(probeGit(wt.repoRoot, ['rev-parse', '--verify', '--quiet', ref]))) kept.add(name);
    }
    // A branch that the member switched to in the copy holds its work. It stays as it is, and the result names it.
    const workBranch = entry?.branch?.startsWith('refs/heads/') && !own(entry.branch.slice('refs/heads/'.length))
      ? entry.branch.slice('refs/heads/'.length) : null;
    if (present) runGit(wt.repoRoot, ['worktree', 'remove', '--force', wt.worktreePath]);
    else if (entry) runGit(wt.repoRoot, ['worktree', 'prune']);
    if (branchTip && !kept.has(wt.branchName)) {
      try { runGit(wt.repoRoot, ['branch', '-D', wt.branchName]); } catch { kept.add(wt.branchName); }
    }
    const { replayed, result } = record({ keptBranches: [...kept], savedChanges, deletedIgnored, workBranch });
    return { replayed, ...result };
  }

  /** Takes a removed copy out of its task and its member's write scope. */
  private forgetWorktree(wt: WorktreeRecord): WorktreeRecord {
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
    forgetRepository(wt.worktreePath);
    return this.store.updateWorktreeRecord(wt.worktreeId, { status: 'removed' });
  }
}

/** A task whose copy was discarded never runs again: without its copy it would write to the project itself. */
export function refuseDiscardedCopy(store: WorkspaceStateStore, taskId: string) {
  const id = store.getSetting<string>('discardedCopy:' + taskId);
  if (id) conflict('WORKTREE_DISCARDED', `任务 ${taskId} 的副本 ${id} 已丢弃，不能再重试或接续。需要时重新提交这项工作`);
}

// Directories that tools rebuild: they may go with a discarded copy without a word.
const rebuildable = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox',
  '.turbo', '.next', '.parcel-cache', '.gradle']);

/** Every checkout Git has registered for a repository, with its HEAD and branch, including those whose directory is gone. */
function worktreeList(root: string) {
  const entries: { path: string; head?: string; branch?: string; locked: boolean }[] = [];
  for (const block of runGit(root, ['worktree', 'list', '--porcelain']).split(/\n\n+/)) {
    const lines = block.split('\n'), path = lines.find(l => l.startsWith('worktree '))?.slice(9);
    if (!path) continue;
    entries.push({ path, head: lines.find(l => l.startsWith('HEAD '))?.slice(5),
      branch: lines.find(l => l.startsWith('branch '))?.slice(7), locked: lines.some(l => l === 'locked' || l.startsWith('locked ')) });
  }
  return entries;
}

/** Repositories inside a checkout, submodules included: their history is not in the checkout's own repository. */
function nestedRepositories(top: string): string[] {
  const found: string[] = [], pending = [top];
  while (pending.length && found.length < 20) {
    const dir = pending.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    if (dir !== top && entries.some(e => e.name === '.git')) { found.push(relative(top, dir)); continue; }
    for (const e of entries) if (e.isDirectory() && e.name !== '.git' && !rebuildable.has(e.name)) pending.push(join(dir, e.name));
  }
  return found.sort();
}
