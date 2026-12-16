import type { AutomaticTree } from './automatic-tree.js';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Artifact, WorktreeRecord } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { AgoraCoreError } from '../errors.js';
import { hasGitInProgressOperation, isAncestor, probeGit, readGitBranchState, runGit } from './git.js';

export interface MergeReacceptanceBinding {
  readonly obligationId?: string;
  readonly worktreeId: string;
  readonly repoRoot?: string;
  /** Recorded target branch ref (`'refs/heads/...'`), `null` for positively verified detached HEAD, or `undefined` for legacy records. */
  readonly targetBranch?: string | null;
  readonly mergedCommitSha: string;
  /** Cumulative set of all unclosed required merged commit SHAs that a single immutable candidate MUST descend from. */
  readonly requiredCommitShas?: readonly string[];
  readonly attemptId: string;
  readonly artifactId: string;
  readonly taskRevision: number;
  readonly status?: 'pending_reacceptance' | 'awaiting_verification_submission' | 'rejected_awaiting_superseding';
  readonly forbiddenVersionRefs?: readonly string[];
  readonly rejectedArtifactIds?: readonly string[];
}

export interface MergeReacceptanceState {
  readonly version: 2;
  readonly obligations: readonly MergeReacceptanceBinding[];
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_OID_PATTERN = /^[0-9a-f]{40}$/i;

function canonicalRepoRoot(dir?: string | null): string | null {
  if (!dir) return null;
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolveObligationRepoRoot(store: WorkspaceStateStore, binding: MergeReacceptanceBinding): string | null {
  return canonicalRepoRoot(binding.repoRoot ?? store.getWorktreeRecord(binding.worktreeId)?.repoRoot ?? null);
}

/** Resolves any commit ref to its canonical lowercase 40-char Git OID in `repoRoot`, or `null` if unresolvable. */
function resolveCommitOid(repoRoot: string | null, ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed || !repoRoot || !existsSync(repoRoot)) return null;
  const resolved = probeGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`]);
  if (!resolved) return null;
  const lower = resolved.trim().toLowerCase();
  return FULL_OID_PATTERN.test(lower) ? lower : null;
}

/** Resolves a fixed Git commit SHA (7..40 hex chars) to its canonical lowercase 40-char OID (rejects mutable refs). */
function resolveFixedCommitSha(repoRoot: string, ref: string): string | null {
  const trimmed = ref.trim();
  if (!COMMIT_SHA_PATTERN.test(trimmed)) return null;
  const oid = resolveCommitOid(repoRoot, trimmed);
  if (!oid || !oid.startsWith(trimmed.toLowerCase())) return null;
  return oid;
}

/** Normalizes a versionRef for persistent storage: full lowercase 40-char OID when resolvable, else trimmed literal. */
function normalizeVersionRefForStorage(repoRoot: string | null, ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const resolved = resolveCommitOid(repoRoot, trimmed);
  if (resolved) return resolved;
  return FULL_OID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/**
 * Checks whether `candidateRef` / `resolvedCandidateOid` matches ANY entry in `forbiddenRefs`,
 * resolving each stored forbidden ref live to a lowercase 40-char OID so abbreviated, full-length,
 * and uppercase/lowercase variants are NEVER able to bypass the forbidden set (including legacy DB entries).
 */
function isCandidateInForbiddenRefs(
  repoRoot: string | null,
  forbiddenRefs: readonly string[] | undefined,
  candidateRef: string,
  resolvedCandidateOid: string | null,
): boolean {
  if (!forbiddenRefs || forbiddenRefs.length === 0) return false;
  const rawCandidate = candidateRef.trim();
  if (!rawCandidate) return false;
  const lowerCandidate = rawCandidate.toLowerCase();
  const normCandidateOid =
    resolvedCandidateOid?.toLowerCase() ?? (FULL_OID_PATTERN.test(lowerCandidate) ? lowerCandidate : null);
  for (const rawForbidden of forbiddenRefs) {
    const fTrimmed = rawForbidden.trim();
    if (!fTrimmed) continue;
    if (fTrimmed === rawCandidate) return true;
    const fLower = fTrimmed.toLowerCase();
    if (COMMIT_SHA_PATTERN.test(fLower) && fLower === lowerCandidate) return true;
    if (normCandidateOid && fLower === normCandidateOid) return true;
    const resolvedForbiddenOid = resolveCommitOid(repoRoot, fTrimmed);
    if (resolvedForbiddenOid) {
      if (normCandidateOid && resolvedForbiddenOid === normCandidateOid) return true;
      if (resolvedForbiddenOid === lowerCandidate) return true;
    }
  }
  return false;
}

export function collectObligationRequiredShas(binding: MergeReacceptanceBinding): string[] {
  const shas = new Set<string>();
  if (binding.mergedCommitSha?.trim()) shas.add(binding.mergedCommitSha.trim());
  for (const sha of binding.requiredCommitShas ?? []) {
    if (sha?.trim()) shas.add(sha.trim());
  }
  return [...shas];
}

function formatTargetBranch(branch: string | null | undefined): string {
  return branch === null ? '<detached HEAD>' : branch === undefined ? '<unrecorded>' : branch;
}

/**
 * Unconditionally reads live Git branch state in `repoRoot` (failing closed on unreadable Git state).
 * Any explicit `expectedBranch` acts strictly as an extra assertion and NEVER substitutes for live reading.
 */
function readAndAssertLiveTargetBranch(
  repoRoot: string,
  expectedBranch?: string | null,
  mismatchCode: 'TARGET_BRANCH_CHANGED' | 'MERGE_REACCEPTANCE_MISMATCH' = 'MERGE_REACCEPTANCE_MISMATCH',
): string | null {
  if (!existsSync(repoRoot)) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Target repository "${repoRoot}" is unavailable to verify live branch state`,
    );
  }
  const branchState = readGitBranchState(repoRoot);
  if (!branchState.ok) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot verify live target branch state in "${repoRoot}": ${branchState.error}`,
    );
  }
  if (expectedBranch !== undefined && branchState.branch !== expectedBranch) {
    throw new AgoraCoreError(
      mismatchCode,
      409,
      `Target repository "${repoRoot}" live branch ${formatTargetBranch(branchState.branch)} does not match expected target branch ${formatTargetBranch(expectedBranch)}`,
    );
  }
  return branchState.branch;
}

/**
 * Unified target-identity verifier shared across ALL five entry points:
 * pre-merge guard, rebind (`requireReacceptance`/`upsert`), candidate submit, candidate review, and closure.
 * - Requires EVERY obligation to resolve to ONE SINGLE existing canonical `repoRoot` (missing or multiple roots => fail closed).
 * - Unconditionally reads live `readGitBranchState(repoRoot)` (explicit `expectedTargetBranch` only asserts equality, never substitutes).
 * - Enforces `.every(...)`: EVERY obligation with `targetBranch !== undefined` MUST strictly equal the live branch.
 */
export function verifyObligationsTargetIdentity(
  store: WorkspaceStateStore,
  taskId: string,
  obligations: readonly MergeReacceptanceBinding[],
  options?: {
    readonly expectedRepoRoot?: string;
    readonly expectedTargetBranch?: string | null;
    readonly branchMismatchCode?: 'TARGET_BRANCH_CHANGED' | 'MERGE_REACCEPTANCE_MISMATCH';
  },
):
  | { readonly ok: true; readonly repoRoot: string; readonly liveBranch: string | null }
  | { readonly ok: false; readonly code: 'TARGET_BRANCH_CHANGED' | 'MERGE_REACCEPTANCE_MISMATCH'; readonly reason: string } {
  const branchCode = options?.branchMismatchCode ?? 'MERGE_REACCEPTANCE_MISMATCH';
  const expectedRoot = options?.expectedRepoRoot !== undefined ? canonicalRepoRoot(options.expectedRepoRoot) : null;
  if (options?.expectedRepoRoot !== undefined && (!expectedRoot || !existsSync(expectedRoot))) {
    return {
      ok: false,
      code: 'MERGE_REACCEPTANCE_MISMATCH',
      reason: `target repository "${options.expectedRepoRoot}" for task "${taskId}" is unavailable to verify unclosed merge reacceptance obligations`,
    };
  }

  let unifiedRoot: string | null = expectedRoot;
  for (const ob of obligations) {
    const obRoot = resolveObligationRepoRoot(store, ob);
    if (!obRoot || !existsSync(obRoot)) {
      return {
        ok: false,
        code: 'MERGE_REACCEPTANCE_MISMATCH',
        reason: `cannot verify merge reacceptance obligation "${ob.mergedCommitSha}" for task "${taskId}" because repository root "${obRoot ?? '<unknown>'}" is unavailable`,
      };
    }
    if (unifiedRoot === null) {
      unifiedRoot = obRoot;
    } else if (obRoot !== unifiedRoot) {
      return {
        ok: false,
        code: 'MERGE_REACCEPTANCE_MISMATCH',
        reason: `merge reacceptance obligations for task "${taskId}" span conflicting repository roots ("${unifiedRoot}" vs "${obRoot}")`,
      };
    }
  }

  if (!unifiedRoot || !existsSync(unifiedRoot)) {
    return {
      ok: false,
      code: 'MERGE_REACCEPTANCE_MISMATCH',
      reason: `no valid repository root available to verify merge reacceptance obligations for task "${taskId}"`,
    };
  }

  const branchState = readGitBranchState(unifiedRoot);
  if (!branchState.ok) {
    return {
      ok: false,
      code: 'MERGE_REACCEPTANCE_MISMATCH',
      reason: `cannot verify live target branch state in "${unifiedRoot}": ${branchState.error}`,
    };
  }
  const liveBranch = branchState.branch;

  if (options?.expectedTargetBranch !== undefined && liveBranch !== options.expectedTargetBranch) {
    return {
      ok: false,
      code: branchCode,
      reason: `target repository "${unifiedRoot}" live branch ${formatTargetBranch(liveBranch)} does not match expected target branch ${formatTargetBranch(options.expectedTargetBranch)}`,
    };
  }

  for (const ob of obligations) {
    if (ob.targetBranch !== undefined && ob.targetBranch !== liveBranch) {
      return {
        ok: false,
        code: branchCode,
        reason: `target repository "${unifiedRoot}" live branch ${formatTargetBranch(liveBranch)} does not match recorded merge reacceptance target ${formatTargetBranch(ob.targetBranch)} for obligation "${ob.mergedCommitSha}"`,
      };
    }
  }

  return { ok: true, repoRoot: unifiedRoot, liveBranch };
}

function isStrictAncestor(repoRoot: string, maybeOlder: string, newer: string): boolean {
  if (!maybeOlder || !newer || !existsSync(repoRoot)) return false;
  const resolvedOlder = resolveCommitOid(repoRoot, maybeOlder);
  const resolvedNewer = resolveCommitOid(repoRoot, newer);
  if (!resolvedOlder || !resolvedNewer || resolvedOlder === resolvedNewer) return false;
  return isAncestor(repoRoot, resolvedOlder, resolvedNewer);
}

/**
 * Checks whether `candidateSha` conflicts with any existing unclosed obligation in the same canonical `repoRoot`
 * (either matching `forbiddenVersionRefs` after full 40-char lowercase OID resolution, or a strict historical ancestor of any required commit SHA).
 */
function findHistoricalConflictAgainstObligations(
  store: WorkspaceStateStore,
  obligations: readonly MergeReacceptanceBinding[],
  candidateRepoRoot: string | null,
  candidateSha: string,
): { readonly obligation: MergeReacceptanceBinding; readonly reason: string } | null {
  const ref = candidateSha.trim();
  if (!ref) return null;
  for (const ob of obligations) {
    const obRoot = resolveObligationRepoRoot(store, ob);
    if (candidateRepoRoot && obRoot && candidateRepoRoot !== obRoot) continue;
    const checkRoot =
      obRoot && existsSync(obRoot)
        ? obRoot
        : candidateRepoRoot && existsSync(candidateRepoRoot)
          ? candidateRepoRoot
          : null;
    const resolvedCandidate = resolveCommitOid(checkRoot, ref);
    if (isCandidateInForbiddenRefs(checkRoot, ob.forbiddenVersionRefs, ref, resolvedCandidate)) {
      return {
        obligation: ob,
        reason: `commit "${resolvedCandidate ?? ref}" is in forbiddenVersionRefs of unclosed merge obligation "${ob.mergedCommitSha}" and cannot be bound or accepted`,
      };
    }
    if (checkRoot && resolvedCandidate) {
      for (const reqSha of collectObligationRequiredShas(ob)) {
        if (isStrictAncestor(checkRoot, resolvedCandidate, reqSha)) {
          return {
            obligation: ob,
            reason: `commit "${resolvedCandidate}" is a strict historical ancestor of unclosed merge obligation "${reqSha}" and cannot be bound or accepted`,
          };
        }
      }
    }
  }
  return null;
}

/**
 * Shared affected task collector used identically by BOTH pre-merge checks (`assertAffectedMergeTargetsValid`)
 * and post-merge settlement (`requireReacceptance`): covers primary task plus all non-cancelled/non-failed
 * merged sibling tasks in the same Wave and canonical `repoRoot`.
 */
export function collectAffectedReacceptanceTaskIds(
  store: WorkspaceStateStore,
  wt: WorktreeRecord,
): string[] {
  const primary = store.getTask(wt.taskId);
  if (!primary) return [];
  const incomingRoot = canonicalRepoRoot(wt.repoRoot);
  if (!incomingRoot) return [primary.taskId];
  const affected = new Set<string>([primary.taskId]);
  // A monorepo can mix manual and automatic worktrees across projects. Cleanup
  // removes the checkout but cannot discharge a task's unaccepted merge.
  const merged = new Set(store.listWorktreeRecords({})
    .filter(other => other.status === 'merged' && canonicalRepoRoot(other.repoRoot) === incomingRoot)
    .map(other => other.taskId));
  for (const task of store.listTasks({ waveId: primary.waveId })) {
    if (task.taskId === primary.taskId || ['cancelled', 'failed', 'superseded_by_quorum'].includes(task.status)) continue;
    if (merged.has(task.taskId) || getMergeReacceptanceObligations(store, task.taskId)
      .some(ob => resolveObligationRepoRoot(store, ob) === incomingRoot)) affected.add(task.taskId);
  }
  return [...affected];
}

/**
 * Phase-1 pre-merge guard for a single task:
 * Unconditionally reads live Git branch state (explicit `targetBranch` only asserts equality), verifies
 * unified target identity across ALL unclosed obligations, and requires current `HEAD` to contain ALL required SHAs.
 */
export function assertMergeTargetMatchesObligations(
  store: WorkspaceStateStore,
  taskId: string,
  target: {
    readonly repoRoot: string;
    readonly targetBranch?: string | null;
    readonly headCommitSha: string;
    readonly branchMismatchCode?: 'TARGET_BRANCH_CHANGED' | 'MERGE_REACCEPTANCE_MISMATCH';
  },
): void {
  const targetRoot = canonicalRepoRoot(target.repoRoot);
  if (!targetRoot || !existsSync(targetRoot)) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot merge for task "${taskId}": target repository "${target.repoRoot}" is unavailable to verify unclosed merge reacceptance obligations`,
    );
  }
  const branchCode = target.branchMismatchCode ?? 'TARGET_BRANCH_CHANGED';
  const liveBranch = readAndAssertLiveTargetBranch(targetRoot, target.targetBranch, branchCode);

  const obligations = getMergeReacceptanceObligations(store, taskId);
  if (obligations.length === 0) return;

  const identity = verifyObligationsTargetIdentity(store, taskId, obligations, {
    expectedRepoRoot: targetRoot,
    expectedTargetBranch: liveBranch,
    branchMismatchCode: branchCode,
  });
  if (!identity.ok) {
    throw new AgoraCoreError(identity.code, 409, identity.reason);
  }

  const resolvedHead = resolveFixedCommitSha(identity.repoRoot, target.headCommitSha);
  if (!resolvedHead) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot merge for task "${taskId}": target HEAD "${target.headCommitSha}" is not a valid commit SHA in "${identity.repoRoot}"`,
    );
  }
  for (const ob of obligations) {
    for (const reqSha of collectObligationRequiredShas(ob)) {
      const resolvedReq = resolveCommitOid(identity.repoRoot, reqSha);
      if (!resolvedReq || !isAncestor(identity.repoRoot, resolvedReq, resolvedHead)) {
        throw new AgoraCoreError(
          'MERGE_REACCEPTANCE_MISMATCH',
          409,
          `Cannot merge for task "${taskId}": target HEAD "${resolvedHead}" does not contain unclosed merge obligation "${reqSha}"`,
        );
      }
    }
  }
}

/**
 * Full pre-merge guard (called both pre-lock and Phase-1 post-lock in `WorktreeManager.mergeWorktree`):
 * Covers the EXACT same affected task set (`collectAffectedReacceptanceTaskIds`) as `requireReacceptance`,
 * verifying every affected task's unclosed obligations AND automatic worktree `auto.branch`/`auto.verify` ancestry
 * BEFORE any Git merge is executed.
 */
export function assertAffectedMergeTargetsValid(
  store: WorkspaceStateStore,
  wt: WorktreeRecord,
  target: {
    readonly repoRoot: string;
    readonly targetBranch?: string | null;
    readonly headCommitSha: string;
    readonly sourceCommitSha?: string;
    readonly branchMismatchCode?: 'TARGET_BRANCH_CHANGED' | 'MERGE_REACCEPTANCE_MISMATCH';
  },
): void {
  const targetRoot = canonicalRepoRoot(target.repoRoot);
  if (!targetRoot || !existsSync(targetRoot) || targetRoot !== canonicalRepoRoot(wt.repoRoot)) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot merge worktree "${wt.worktreeId}": target repository "${target.repoRoot}" is unavailable`,
    );
  }
  const branchCode = target.branchMismatchCode ?? 'TARGET_BRANCH_CHANGED';
  const liveBranch = readAndAssertLiveTargetBranch(targetRoot, target.targetBranch, branchCode);
  const resolvedHead = resolveFixedCommitSha(targetRoot, target.headCommitSha);
  if (!resolvedHead || resolvedHead !== resolveCommitOid(targetRoot, 'HEAD')) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot merge worktree "${wt.worktreeId}": target HEAD "${target.headCommitSha}" is not a valid commit SHA in "${targetRoot}"`,
    );
  }

  // Even --no-ff produces no new commit if the source is already integrated.
  // Check that known result before recording an intent or taking either lock.
  const noOp = target.sourceCommitSha && isAncestor(targetRoot, target.sourceCommitSha, resolvedHead);
  const affectedTaskIds = collectAffectedReacceptanceTaskIds(store, wt);
  const checkIds = affectedTaskIds.length > 0 ? affectedTaskIds : [wt.taskId];
  for (const taskId of checkIds) {
    const task = store.getTask(taskId);
    if (!task) continue;
    assertMergeTargetMatchesObligations(store, taskId, {
      repoRoot: targetRoot,
      targetBranch: liveBranch,
      headCommitSha: resolvedHead,
      branchMismatchCode: branchCode,
    });
    if (noOp) {
      const conflict = findHistoricalConflictAgainstObligations(
        store, getMergeReacceptanceObligations(store, taskId), targetRoot, resolvedHead);
      if (conflict) throw new AgoraCoreError('MERGE_REACCEPTANCE_MISMATCH', 409, conflict.reason);
    }
    const auto = store.getSetting<AutomaticTree>('autoTree:' + taskId);
    if (auto) {
      const automaticTree = store.getWorktreeRecord(auto.id);
      if (automaticTree && (automaticTree.taskId !== taskId || canonicalRepoRoot(automaticTree.repoRoot) !== targetRoot)) {
        throw new AgoraCoreError('MERGE_REACCEPTANCE_MISMATCH', 409, 'Automatic worktree does not match merge target');
      }
      if (auto.branch && liveBranch !== auto.branch) {
        throw new AgoraCoreError(
          branchCode,
          409,
          `Cannot merge for automatic worktree task "${taskId}": target branch ${formatTargetBranch(liveBranch)} does not match expected branch "${auto.branch}"`,
        );
      }
      if (auto.verify) {
        const resolvedVerify = resolveCommitOid(targetRoot, auto.verify);
        if (!resolvedVerify || !isAncestor(targetRoot, resolvedVerify, resolvedHead)) {
          throw new AgoraCoreError(
            'MERGE_REACCEPTANCE_MISMATCH',
            409,
            `Cannot merge for automatic worktree task "${taskId}": target HEAD "${resolvedHead}" does not include automatic verification commit "${auto.verify}"`,
          );
        }
      }
    }
  }
}

/** Under the private checkout's execution lock, base manual rework on the
 * integrated version. Never rewrite a branch, move another checkout or discard work. */
export function prepareRejectedMergeRework(store: WorkspaceStateStore, taskId: string, dir: string): void {
  const obligations = getMergeReacceptanceObligations(store, taskId);
  if (!obligations.some(ob => ob.status === 'rejected_awaiting_superseding') ||
      store.getSetting('autoTree:' + taskId)) return;
  const wt = store.listWorktreeRecords({ taskId }).find(w => w.status === 'merged' &&
    canonicalRepoRoot(w.worktreePath) === canonicalRepoRoot(dir));
  if (!wt || canonicalRepoRoot(dir) === canonicalRepoRoot(wt.repoRoot)) return;
  const head = runGit(dir, ['rev-parse', 'HEAD']);
  if (obligations.every(ob => collectObligationRequiredShas(ob).every(sha => isAncestor(dir, sha, head)))) return;
  const target = runGit(wt.repoRoot, ['rev-parse', 'HEAD']);
  assertMergeTargetMatchesObligations(store, taskId, { repoRoot: wt.repoRoot, headCommitSha: target });
  const branch = readGitBranchState(dir);
  if (!branch.ok || (branch.branch !== null && branch.branch !== 'refs/heads/' + wt.branchName) ||
      head !== wt.headCommitSha || !isAncestor(dir, head, target) || hasGitInProgressOperation(dir) ||
      runGit(dir, ['status', '--porcelain'])) {
    throw new AgoraCoreError('WORKTREE_DIRTY', 409, 'Cannot fast-forward the private worktree for rework. Preserve local changes and reconcile its HEAD first.');
  }
  runGit(dir, ['merge', '--ff-only', '--no-autostash', target]);
}

/** Reads all unclosed cumulative merge reacceptance obligations for `taskId` (backward-compatible with legacy single binding). */
export function getMergeReacceptanceObligations(
  store: WorkspaceStateStore,
  taskId: string,
): MergeReacceptanceBinding[] {
  const raw = store.getSetting<MergeReacceptanceBinding | MergeReacceptanceState>('mergeReacceptance:' + taskId);
  if (!raw) return [];
  if ('version' in raw && raw.version === 2 && Array.isArray(raw.obligations)) {
    return [...raw.obligations];
  }
  if ('mergedCommitSha' in raw && typeof raw.mergedCommitSha === 'string') {
    return [raw];
  }
  return [];
}

export function saveMergeReacceptanceObligations(
  store: WorkspaceStateStore,
  taskId: string,
  obligations: readonly MergeReacceptanceBinding[],
): void {
  if (obligations.length === 0) {
    store.setSetting('mergeReacceptance:' + taskId, undefined);
    return;
  }
  store.setSetting('mergeReacceptance:' + taskId, {
    version: 2,
    obligations: [...obligations],
  } satisfies MergeReacceptanceState);
}

export function getMergeReacceptanceBinding(
  store: WorkspaceStateStore,
  taskId: string,
): MergeReacceptanceBinding | null {
  return getMergeReacceptanceObligations(store, taskId).at(-1) ?? null;
}

export function clearMergeReacceptanceBinding(store: WorkspaceStateStore, taskId: string): void {
  store.setSetting('mergeReacceptance:' + taskId, undefined);
}

/**
 * Strictly validates and records a merge reacceptance obligation:
 * - Unconditionally reads live `readGitBranchState(repoRoot)` (explicit `incoming.targetBranch` only asserts equality, never substitutes).
 * - Resolves `mergedCommitSha`, `requiredCommitShas`, and `forbiddenVersionRefs` to canonical lowercase 40-char Git OIDs when resolvable.
 * - If unclosed obligations already exist, verifies unified target identity (`verifyObligationsTargetIdentity`), checks full 40-char OID
 *   forbidden set + strict ancestor history, and requires `.every(...)` coverage of ALL existing required SHAs.
 * - Accumulates `requiredCommitShas` and `forbiddenVersionRefs` monotonically (never laundering forbidden refs).
 */
export function upsertMergeReacceptanceObligation(
  store: WorkspaceStateStore,
  taskId: string,
  incoming: MergeReacceptanceBinding,
): MergeReacceptanceBinding {
  const existing = getMergeReacceptanceObligations(store, taskId);
  const incomingRoot = resolveObligationRepoRoot(store, incoming);
  const incomingRef = incoming.mergedCommitSha.trim();
  if (!incomingRef) {
    throw new AgoraCoreError('MERGE_REACCEPTANCE_MISMATCH', 409, 'Merge reacceptance requires a non-empty commit SHA');
  }
  if (!incomingRoot || !existsSync(incomingRoot)) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot bind merge reacceptance for task "${taskId}" to "${incomingRef}": repository root is unavailable`,
    );
  }

  // Unconditionally read live Git branch state; any explicit incoming.targetBranch ONLY asserts equality!
  const incomingBranch = readAndAssertLiveTargetBranch(
    incomingRoot,
    incoming.targetBranch,
    'MERGE_REACCEPTANCE_MISMATCH',
  );

  const resolvedIncoming = resolveFixedCommitSha(incomingRoot, incomingRef);
  if (!resolvedIncoming) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot bind merge reacceptance for task "${taskId}": "${incomingRef}" is not a valid fixed Git commit SHA in "${incomingRoot}"`,
    );
  }

  const allRequired = new Set<string>([resolvedIncoming]);
  for (const sha of collectObligationRequiredShas(incoming)) {
    const resolvedReq = resolveCommitOid(incomingRoot, sha);
    if (!resolvedReq) {
      throw new AgoraCoreError(
        'MERGE_REACCEPTANCE_MISMATCH',
        409,
        `Cannot bind merge reacceptance for task "${taskId}": required commit "${sha}" does not exist in "${incomingRoot}"`,
      );
    }
    if (!isAncestor(incomingRoot, resolvedReq, resolvedIncoming)) {
      throw new AgoraCoreError(
        'MERGE_REACCEPTANCE_MISMATCH',
        409,
        `Cannot bind merge reacceptance for task "${taskId}": commit "${resolvedIncoming}" does not cover required commit "${resolvedReq}"`,
      );
    }
    allRequired.add(resolvedReq);
  }

  const forbidden = new Set<string>();
  for (const ref of incoming.forbiddenVersionRefs ?? []) {
    const norm = normalizeVersionRefForStorage(incomingRoot, ref);
    if (norm) forbidden.add(norm);
  }
  const rejectedIds = new Set<string>(incoming.rejectedArtifactIds ?? []);

  if (existing.length > 0) {
    const identity = verifyObligationsTargetIdentity(store, taskId, existing, {
      expectedRepoRoot: incomingRoot,
      expectedTargetBranch: incomingBranch,
      branchMismatchCode: 'MERGE_REACCEPTANCE_MISMATCH',
    });
    if (!identity.ok) {
      throw new AgoraCoreError('MERGE_REACCEPTANCE_MISMATCH', 409, identity.reason);
    }
    const historicalConflict = findHistoricalConflictAgainstObligations(
      store,
      existing,
      incomingRoot,
      resolvedIncoming,
    );
    if (historicalConflict) {
      throw new AgoraCoreError('MERGE_REACCEPTANCE_MISMATCH', 409, historicalConflict.reason);
    }

    for (const prev of existing) {
      for (const reqSha of collectObligationRequiredShas(prev)) {
        const resolvedReq = resolveCommitOid(incomingRoot, reqSha);
        if (!resolvedReq || !isAncestor(incomingRoot, resolvedReq, resolvedIncoming)) {
          throw new AgoraCoreError(
            'MERGE_REACCEPTANCE_MISMATCH',
            409,
            `Cannot rebind merge reacceptance for task "${taskId}" to "${resolvedIncoming}": commit does not cover existing unclosed merge obligation "${reqSha}"`,
          );
        }
        allRequired.add(resolvedReq);
        if (resolvedReq !== resolvedIncoming) {
          forbidden.add(resolvedReq);
        }
      }
      for (const ref of prev.forbiddenVersionRefs ?? []) {
        const norm = normalizeVersionRefForStorage(incomingRoot, ref);
        if (norm) forbidden.add(norm);
      }
      for (const artId of prev.rejectedArtifactIds ?? []) rejectedIds.add(artId);
    }
  }

  if (isCandidateInForbiddenRefs(incomingRoot, [...forbidden], resolvedIncoming, resolvedIncoming)) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Commit "${resolvedIncoming}" is forbidden by cumulative merge reacceptance obligations and cannot be bound`,
    );
  }

  const normalized: MergeReacceptanceBinding = {
    ...incoming,
    obligationId: incoming.obligationId ?? `mro-${randomUUID().slice(0, 8)}`,
    repoRoot: incomingRoot,
    targetBranch: incomingBranch,
    mergedCommitSha: resolvedIncoming,
    requiredCommitShas: [...allRequired],
    forbiddenVersionRefs: [...forbidden],
    ...(rejectedIds.size > 0 ? { rejectedArtifactIds: [...rejectedIds] } : {}),
  };
  saveMergeReacceptanceObligations(store, taskId, [normalized]);
  return normalized;
}

/** Preserves all cumulative merge reacceptance obligations after rejection until a single candidate covers all obligations. */
export function markMergeReacceptanceRejected(
  store: WorkspaceStateStore,
  taskId: string,
  bindingOrArtifactId: MergeReacceptanceBinding | string,
  maybeRejectedArtifactId?: string,
): MergeReacceptanceBinding | null {
  const rejectedArtifactId = typeof bindingOrArtifactId === 'string' ? bindingOrArtifactId : maybeRejectedArtifactId!;
  const targetBinding = typeof bindingOrArtifactId === 'string' ? null : bindingOrArtifactId;
  const obligations = getMergeReacceptanceObligations(store, taskId);
  if (obligations.length === 0) {
    if (!targetBinding) return null;
    return upsertMergeReacceptanceObligation(store, taskId, {
      ...targetBinding,
      status: 'rejected_awaiting_superseding',
      rejectedArtifactIds: [...new Set([...(targetBinding.rejectedArtifactIds ?? []), rejectedArtifactId])],
    });
  }
  let matchedAny = false;
  let updatedTarget: MergeReacceptanceBinding | null = null;
  const nextList = obligations.map((ob) => {
    const matches =
      (ob.artifactId !== '' && ob.artifactId === rejectedArtifactId) ||
      (targetBinding !== null &&
        ((ob.obligationId && targetBinding.obligationId && ob.obligationId === targetBinding.obligationId) ||
          (ob.artifactId === targetBinding.artifactId && ob.mergedCommitSha === targetBinding.mergedCommitSha)));
    if (!matches) return ob;
    matchedAny = true;
    updatedTarget = {
      ...ob,
      status: 'rejected_awaiting_superseding',
      rejectedArtifactIds: [...new Set([...(ob.rejectedArtifactIds ?? []), rejectedArtifactId])],
    };
    return updatedTarget;
  });
  if (!matchedAny) {
    let transitionedAwaiting = false;
    for (let i = 0; i < nextList.length; i++) {
      const ob = nextList[i]!;
      if (ob.status === 'awaiting_verification_submission') {
        transitionedAwaiting = true;
        updatedTarget = {
          ...ob,
          status: 'rejected_awaiting_superseding',
          rejectedArtifactIds: [...new Set([...(ob.rejectedArtifactIds ?? []), rejectedArtifactId])],
        };
        nextList[i] = updatedTarget;
      }
    }
    if (!transitionedAwaiting) {
      const lastIdx = nextList.length - 1;
      const last = nextList[lastIdx]!;
      updatedTarget = {
        ...last,
        status: 'rejected_awaiting_superseding',
        rejectedArtifactIds: [...new Set([...(last.rejectedArtifactIds ?? []), rejectedArtifactId])],
      };
      nextList[lastIdx] = updatedTarget;
    }
  }
  saveMergeReacceptanceObligations(store, taskId, nextList);
  return updatedTarget;
}

/** Records a post-rejection merge reacceptance obligation cumulatively (e.g. when a legacy automatic worktree's merged verify commit is rejected). */
export function setRejectedMergeReacceptanceObligation(
  store: WorkspaceStateStore,
  taskId: string,
  input: {
    readonly worktreeId: string;
    readonly repoRoot: string;
    readonly targetBranch?: string | null;
    readonly mergedCommitSha: string;
    readonly attemptId: string;
    readonly artifactId: string;
    readonly taskRevision: number;
    readonly forbiddenVersionRefs?: readonly string[];
  },
): MergeReacceptanceBinding {
  const repoRoot = canonicalRepoRoot(input.repoRoot);
  const resolvedMerged = repoRoot ? resolveCommitOid(repoRoot, input.mergedCommitSha) : null;
  const mergedKey = resolvedMerged ?? input.mergedCommitSha.trim().toLowerCase();
  const forbidden = new Set<string>();
  const addForbidden = (rawRef?: string | null) => {
    if (!rawRef) return;
    const norm = normalizeVersionRefForStorage(repoRoot, rawRef);
    if (norm && norm.toLowerCase() !== mergedKey) {
      forbidden.add(norm);
    }
  };
  for (const ref of input.forbiddenVersionRefs ?? []) addForbidden(ref);
  for (const existingArt of store.listArtifacts(taskId)) {
    addForbidden(existingArt.versionRef);
  }
  return upsertMergeReacceptanceObligation(store, taskId, {
    worktreeId: input.worktreeId,
    repoRoot: input.repoRoot,
    ...(input.targetBranch !== undefined ? { targetBranch: input.targetBranch } : {}),
    mergedCommitSha: resolvedMerged ?? input.mergedCommitSha,
    requiredCommitShas: [resolvedMerged ?? input.mergedCommitSha],
    attemptId: input.attemptId,
    artifactId: input.artifactId,
    taskRevision: input.taskRevision,
    status: 'rejected_awaiting_superseding',
    forbiddenVersionRefs: [...forbidden],
    rejectedArtifactIds: [input.artifactId],
  });
}

/**
 * Validates that a candidate artifact `versionRef` legitimately covers/supersedes ALL required SHAs of `binding`:
 * - Rejects pre-merge/historical forbidden refs (resolving stored & candidate SHAs to full lowercase 40-char OIDs).
 * - Rejects mutable refs or non-commit strings; requires a real fixed Git commit SHA in `repoRoot`.
 * - Requires EVERY required commit SHA in `binding` to be an ancestor of (or equal to) the candidate commit in `repoRoot`.
 */
export function validateSupersedingMergeVersion(
  store: WorkspaceStateStore,
  binding: MergeReacceptanceBinding,
  candidateVersionRef: string,
): { readonly ok: true; readonly resolvedSha: string } | { readonly ok: false; readonly reason: string } {
  const ref = candidateVersionRef.trim();
  if (!ref) {
    return {
      ok: false,
      reason: `merge reacceptance for commit "${binding.mergedCommitSha}" requires a non-empty commit SHA`,
    };
  }
  const repoRoot = resolveObligationRepoRoot(store, binding);
  if (!repoRoot || !existsSync(repoRoot)) {
    return {
      ok: false,
      reason: `cannot verify ancestry against merged commit "${binding.mergedCommitSha}" because repository root is unavailable`,
    };
  }
  if (isCandidateInForbiddenRefs(repoRoot, binding.forbiddenVersionRefs, ref, null)) {
    return {
      ok: false,
      reason: `version "${ref}" predates merged commit "${binding.mergedCommitSha}" and cannot replace merge reacceptance`,
    };
  }
  if (!COMMIT_SHA_PATTERN.test(ref)) {
    return {
      ok: false,
      reason: `version "${ref}" is not a fixed Git commit SHA covering merged commit "${binding.mergedCommitSha}"`,
    };
  }
  const resolvedSha = resolveFixedCommitSha(repoRoot, ref);
  if (!resolvedSha) {
    return {
      ok: false,
      reason: `commit "${ref}" does not exist in repository "${repoRoot}" to supersede merged commit "${binding.mergedCommitSha}"`,
    };
  }
  if (isCandidateInForbiddenRefs(repoRoot, binding.forbiddenVersionRefs, ref, resolvedSha)) {
    return {
      ok: false,
      reason: `commit "${resolvedSha}" predates merged commit "${binding.mergedCommitSha}" and cannot replace merge reacceptance`,
    };
  }
  const requiredShas = collectObligationRequiredShas(binding);
  for (const reqSha of requiredShas) {
    const resolvedReq = resolveCommitOid(repoRoot, reqSha);
    if (!resolvedReq || !isAncestor(repoRoot, resolvedReq, resolvedSha)) {
      return {
        ok: false,
        reason: `commit "${resolvedSha}" does not include/supersede required merged commit "${reqSha}"`,
      };
    }
  }
  return { ok: true, resolvedSha };
}

/**
 * Validates that a SINGLE immutable candidate satisfies ALL unclosed merge reacceptance obligations for `task`:
 * - `exactPendingList` matches ONLY `status === 'pending_reacceptance'` (or legacy `undefined`), NOT `'awaiting_verification_submission'` or `'rejected_awaiting_superseding'`.
 * - NEVER short-circuits on `exactPending` to skip checking other obligations.
 * - NEVER allows partial stripping (`.some`); enforces unified target identity (single canonical `repoRoot` + live branch matching EVERY obligation) and `.every(...)` coverage across ALL obligations and ALL required SHAs.
 * - Allows explicit `verdict === 'rejected'` to reject and preserve/transition obligations to `'rejected_awaiting_superseding'`.
 */
export function validateCandidateAgainstMergeObligations(
  store: WorkspaceStateStore,
  task: Pick<StoredTask, 'taskId' | 'revision'>,
  candidate: { readonly mode: 'submit'; readonly versionRef: string } | {
    readonly mode: 'review';
    readonly artifactId: string;
    readonly attemptId: string;
    readonly versionRef: string;
    readonly verdict?: 'accepted' | 'rejected';
  },
):
  | { readonly ok: true; readonly matchesExactBinding: boolean }
  | { readonly ok: false; readonly code: 'MERGE_REACCEPTANCE_LOCKED' | 'MERGE_REACCEPTANCE_MISMATCH'; readonly reason: string } {
  const obligations = getMergeReacceptanceObligations(store, task.taskId);
  if (obligations.length === 0) {
    return { ok: true, matchesExactBinding: false };
  }

  const exactPendingList = obligations.filter(
    (ob) => (ob.status ?? 'pending_reacceptance') === 'pending_reacceptance' && ob.taskRevision === task.revision,
  );
  let matchesExactBinding = false;
  if (candidate.mode === 'submit') {
    if (exactPendingList.length > 0) {
      const exactPending = exactPendingList.at(-1)!;
      return {
        ok: false,
        code: 'MERGE_REACCEPTANCE_LOCKED',
        reason: `Task "${task.taskId}" (rev=${task.revision}) is locked to merge reacceptance artifact "${exactPending.artifactId}" for merged commit "${exactPending.mergedCommitSha}"`,
      };
    }
  } else if (exactPendingList.length > 0) {
    const matched = exactPendingList.find((ob) => {
      if (candidate.artifactId !== ob.artifactId || candidate.attemptId !== ob.attemptId) return false;
      if (candidate.versionRef === ob.mergedCommitSha) return true;
      const obRoot = resolveObligationRepoRoot(store, ob);
      const candOid = resolveCommitOid(obRoot, candidate.versionRef);
      const obOid = resolveCommitOid(obRoot, ob.mergedCommitSha);
      return candOid !== null && obOid !== null && candOid === obOid;
    });
    if (!matched) {
      const expected = exactPendingList.at(-1)!;
      return {
        ok: false,
        code: 'MERGE_REACCEPTANCE_MISMATCH',
        reason: `task ${task.taskId} requires reacceptance of merged commit ${expected.mergedCommitSha} via artifact ${expected.artifactId}`,
      };
    }
    matchesExactBinding = true;
    // Allow explicit rejection of the bound pending merge reacceptance artifact to mark `rejected_awaiting_superseding`.
    if (candidate.verdict === 'rejected') {
      return { ok: true, matchesExactBinding: true };
    }
  } else if (candidate.verdict === 'rejected') {
    // Allow explicit rejection of submitted verification/superseding candidates while keeping all obligations active.
    return { ok: true, matchesExactBinding: false };
  }

  // Unified target identity verification across ALL obligations: single canonical repoRoot + live branch matching EVERY obligation.
  const targetIdentity = verifyObligationsTargetIdentity(store, task.taskId, obligations, {
    branchMismatchCode: 'MERGE_REACCEPTANCE_MISMATCH',
  });
  if (!targetIdentity.ok) {
    return {
      ok: false,
      code: 'MERGE_REACCEPTANCE_MISMATCH',
      reason: targetIdentity.reason,
    };
  }

  const historicalConflict = findHistoricalConflictAgainstObligations(
    store,
    obligations,
    targetIdentity.repoRoot,
    candidate.versionRef,
  );
  if (historicalConflict) {
    return {
      ok: false,
      code: 'MERGE_REACCEPTANCE_MISMATCH',
      reason: historicalConflict.reason,
    };
  }

  // Enforce strict `.every(...)` coverage: the SINGLE candidate MUST cover ALL obligations and ALL required SHAs!
  for (const ob of obligations) {
    const check = validateSupersedingMergeVersion(store, ob, candidate.versionRef);
    if (!check.ok) {
      return {
        ok: false,
        code: 'MERGE_REACCEPTANCE_MISMATCH',
        reason: check.reason,
      };
    }
  }

  return { ok: true, matchesExactBinding };
}

/**
 * Atomically clears ALL unclosed merge reacceptance obligations ONLY when the SINGLE accepted artifact
 * legitimately covers EVERY unclosed obligation and required SHA. Never strips obligations one by one.
 */
export function reconcileMergeReacceptanceOnAcceptance(
  store: WorkspaceStateStore,
  task: StoredTask,
  acceptedArtifact: Artifact,
): {
  readonly remainingCount: number;
  readonly nextTaskStatus?: StoredTask['status'];
  readonly nextArtifact?: Artifact;
} {
  const obligations = getMergeReacceptanceObligations(store, task.taskId);
  if (obligations.length === 0) {
    return { remainingCount: 0 };
  }
  const check = validateCandidateAgainstMergeObligations(store, task, {
    mode: 'review',
    artifactId: acceptedArtifact.artifactId,
    attemptId: acceptedArtifact.attemptId,
    versionRef: acceptedArtifact.versionRef,
    verdict: 'accepted',
  });
  if (!check.ok) {
    throw new AgoraCoreError(check.code, 409, `Cannot clear merge reacceptance obligations: ${check.reason}`);
  }
  clearMergeReacceptanceBinding(store, task.taskId);
  return { remainingCount: 0 };
}

export function findPendingMergeReacceptanceForTask(
  store: WorkspaceStateStore,
  task: Pick<StoredTask, 'taskId' | 'status' | 'revision'>,
): {
  readonly reason: string;
  readonly artifactId?: string;
  readonly mergedCommitSha?: string;
  readonly obligations?: readonly MergeReacceptanceBinding[];
} | null {
  const obligations = getMergeReacceptanceObligations(store, task.taskId);
  if (obligations.length > 0) {
    const primary = obligations.at(-1)!;
    const countNote = obligations.length > 1 ? ` (${obligations.length} cumulative unclosed merge obligations)` : '';
    return {
      reason:
        primary.status === 'rejected_awaiting_superseding'
          ? `task "${task.taskId}" awaits acceptance of commit "${primary.mergedCommitSha}" or a superseding commit after merge rejection${countNote}`
          : primary.status === 'awaiting_verification_submission'
            ? `task "${task.taskId}" awaits verification submission and acceptance of merged commit "${primary.mergedCommitSha}"${countNote}`
            : `task "${task.taskId}" awaits merge reacceptance of commit "${primary.mergedCommitSha}" (artifact "${primary.artifactId}")${countNote}`,
      ...(primary.artifactId ? { artifactId: primary.artifactId } : {}),
      mergedCommitSha: primary.mergedCommitSha,
      obligations,
    };
  }
  if (task.status === 'succeeded') return null;
  const allArtifacts = store.listArtifacts(task.taskId);
  const acceptedAttemptIds = new Set(allArtifacts.filter((a) => a.verdict === 'accepted').map((a) => a.attemptId));
  const pendingReaccArtifact = allArtifacts.find((a) => {
    if (a.verdict !== 'pending' || acceptedAttemptIds.has(a.attemptId)) return false;
    const att = store.getAttempt(a.attemptId);
    return Boolean(att?.retryReason?.startsWith('worktree_merge_reacceptance:'));
  });
  if (pendingReaccArtifact) {
    return {
      reason: `task "${task.taskId}" has pending merge reacceptance artifact "${pendingReaccArtifact.artifactId}" (version "${pendingReaccArtifact.versionRef}")`,
      artifactId: pendingReaccArtifact.artifactId,
      mergedCommitSha: pendingReaccArtifact.versionRef,
    };
  }
  const auto = store.getSetting<AutomaticTree>('autoTree:' + task.taskId);
  if (auto && (auto.verify || auto.approved)) {
    return {
      reason: auto.verify
        ? `task "${task.taskId}" awaits automatic worktree verification of merged commit "${auto.verify}"`
        : `task "${task.taskId}" awaits automatic worktree integration of approved commit "${auto.approved}"`,
      ...(auto.verify ? { mergedCommitSha: auto.verify } : {}),
    };
  }
  const latestAttempt = store.listAttempts(task.taskId).at(-1);
  if (
    latestAttempt &&
    latestAttempt.taskRevision === task.revision &&
    latestAttempt.retryReason?.startsWith('worktree_merge_reacceptance:')
  ) {
    return {
      reason: `task "${task.taskId}" awaits merge reacceptance for attempt "${latestAttempt.attemptId}"`,
    };
  }
  return null;
}

export function settled(status?: string) {
  return !!status && ['succeeded', 'partial_success', 'failed', 'cancelled'].includes(status);
}

// Keep historical verdicts immutable. Automatic worktrees verify the combined
// commit in their own sandbox AND persist durable task-level merge obligations that survive worktree cleanup.
// Manual merges create fresh review candidates locked to the merged commit.
export function requireReacceptance(
  store: WorkspaceStateStore,
  wt: WorktreeRecord,
  mergedCommitSha: string,
  executorAgentId: string,
  checksPassed: boolean | null,
  options?: { readonly targetBranch?: string | null },
): Artifact[] {
  const primary = store.getTask(wt.taskId);
  if (!primary || settled(store.getWave(primary.waveId)?.status)) return [];
  const incomingRoot = canonicalRepoRoot(wt.repoRoot);
  if (!incomingRoot || !existsSync(incomingRoot)) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot require merge reacceptance for "${mergedCommitSha}": repository root "${wt.repoRoot}" is unavailable`,
    );
  }
  // Unconditionally read live Git branch state; any explicit options.targetBranch ONLY asserts equality!
  const incomingTargetBranch = readAndAssertLiveTargetBranch(
    incomingRoot,
    options?.targetBranch,
    'MERGE_REACCEPTANCE_MISMATCH',
  );
  const normalizedMergedSha = resolveFixedCommitSha(incomingRoot, mergedCommitSha);
  if (!normalizedMergedSha) {
    throw new AgoraCoreError(
      'MERGE_REACCEPTANCE_MISMATCH',
      409,
      `Cannot require merge reacceptance: "${mergedCommitSha}" is not a valid fixed Git commit SHA in "${incomingRoot}"`,
    );
  }

  const autoTree = (id: string) => store.getSetting<AutomaticTree>('autoTree:' + id);
  const affected = collectAffectedReacceptanceTaskIds(store, wt);

  return store.transaction(() => {
    const artifacts: Artifact[] = [];
    for (const taskId of affected) {
      const task = store.getTask(taskId);
      if (!task) continue;
      const auto = autoTree(taskId);
      const existingObligations = getMergeReacceptanceObligations(store, taskId);
      if (existingObligations.length > 0) {
        assertMergeTargetMatchesObligations(store, taskId, {
          repoRoot: incomingRoot,
          targetBranch: incomingTargetBranch,
          headCommitSha: normalizedMergedSha,
          branchMismatchCode: 'MERGE_REACCEPTANCE_MISMATCH',
        });
        const histConflict = findHistoricalConflictAgainstObligations(
          store,
          existingObligations,
          incomingRoot,
          normalizedMergedSha,
        );
        if (histConflict) {
          throw new AgoraCoreError('MERGE_REACCEPTANCE_MISMATCH', 409, histConflict.reason);
        }
      }

      const buildNormalizedForbidden = (extraRefs: readonly (string | undefined | null)[]): string[] => {
        const forbidden = new Set<string>();
        const addRef = (raw?: string | null) => {
          if (!raw) return;
          const norm = normalizeVersionRefForStorage(incomingRoot, raw);
          if (norm && norm.toLowerCase() !== normalizedMergedSha) {
            forbidden.add(norm);
          }
        };
        for (const existingArt of store.listArtifacts(taskId)) {
          addRef(existingArt.versionRef);
        }
        addRef(wt.baseCommitSha);
        addRef(wt.headCommitSha);
        for (const extra of extraRefs) addRef(extra);
        return [...forbidden];
      };

      if (auto) {
        if (taskId !== wt.taskId && !auto.verify && task.status !== 'succeeded') continue;
        if (!['pending', 'ready', 'awaiting_review', 'succeeded'].includes(task.status)) continue;
        if (auto.branch && incomingTargetBranch !== auto.branch) {
          throw new AgoraCoreError(
            'MERGE_REACCEPTANCE_MISMATCH',
            409,
            `Automatic worktree task "${taskId}" target branch ${formatTargetBranch(incomingTargetBranch)} does not match expected branch "${auto.branch}"`,
          );
        }
        const autoRequired = new Set<string>([normalizedMergedSha]);
        let priorAutoVerifyNorm: string | null = null;
        if (auto.verify) {
          priorAutoVerifyNorm = resolveCommitOid(incomingRoot, auto.verify);
          if (!priorAutoVerifyNorm || !isAncestor(incomingRoot, priorAutoVerifyNorm, normalizedMergedSha)) {
            throw new AgoraCoreError(
              'MERGE_REACCEPTANCE_MISMATCH',
              409,
              `Commit "${normalizedMergedSha}" does not include/supersede automatic worktree verification commit "${auto.verify}" for task "${taskId}"`,
            );
          }
          autoRequired.add(priorAutoVerifyNorm);
        }
        const autoWt = store.getWorktreeRecord(auto.id);
        const forbidden = buildNormalizedForbidden([
          autoWt?.baseCommitSha,
          autoWt?.headCommitSha,
          auto.approved,
          priorAutoVerifyNorm && priorAutoVerifyNorm !== normalizedMergedSha ? priorAutoVerifyNorm : null,
        ]);
        const bumped = store.updateTask(taskId, { status: 'ready', bumpRevision: true });
        store.setSetting('autoTree:' + taskId, { ...auto, approved: undefined, issue: undefined, verify: normalizedMergedSha });
        upsertMergeReacceptanceObligation(store, taskId, {
          worktreeId: auto.id,
          repoRoot: incomingRoot,
          targetBranch: incomingTargetBranch,
          mergedCommitSha: normalizedMergedSha,
          requiredCommitShas: [...autoRequired],
          attemptId: '',
          artifactId: '',
          taskRevision: bumped.revision,
          status: 'awaiting_verification_submission',
          forbiddenVersionRefs: forbidden,
        });
        store.appendEvent('worktree.validation_required', { taskId, worktreeId: auto.id, version: normalizedMergedSha });
        continue;
      }
      const latest = store.listArtifacts(taskId).at(-1);
      const latestNorm = latest?.versionRef ? resolveCommitOid(incomingRoot, latest.versionRef) : null;
      if (
        existingObligations.length === 0 &&
        latest?.verdict === 'accepted' &&
        (latest.versionRef === normalizedMergedSha || latestNorm === normalizedMergedSha)
      ) {
        continue;
      }
      const forbidden = buildNormalizedForbidden([]);

      const bumped = store.updateTask(taskId, { status: 'awaiting_review', bumpRevision: true });
      const { attemptId } = store.createAttempt({
        taskId, taskRevision: bumped.revision, executorAgentId: task.assignee,
        turnId: `merge-turn-${wt.worktreeId}-${randomUUID().slice(0, 6)}`,
        retryReason: 'worktree_merge_reacceptance:' + wt.worktreeId,
      });
      store.updateAttemptStatus(attemptId, 'succeeded');
      const artifact = store.createArtifact({ taskId, attemptId, kind: 'git_commit', versionRef: normalizedMergedSha, checksPassed });
      upsertMergeReacceptanceObligation(store, taskId, {
        worktreeId: wt.worktreeId,
        repoRoot: incomingRoot,
        targetBranch: incomingTargetBranch,
        mergedCommitSha: normalizedMergedSha,
        requiredCommitShas: [normalizedMergedSha],
        attemptId,
        artifactId: artifact.artifactId,
        taskRevision: bumped.revision,
        status: 'pending_reacceptance',
        forbiddenVersionRefs: forbidden,
      });
      artifacts.push(artifact);
    }
    return artifacts;
  });
}
