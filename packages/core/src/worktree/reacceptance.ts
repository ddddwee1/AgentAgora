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
  /** Recorded target branch ref (`'refs/heads/...'`), `null` for positively verified detached HEAD, or omitted by a caller before binding. */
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
  const resolved = probeGit(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${trimmed}^{commit}`]);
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

type BranchError = 'TARGET_BRANCH_CHANGED' | 'MERGE_REACCEPTANCE_MISMATCH';
type MergeTarget = {
  repoRoot: string;
  targetBranch?: string | null;
  headCommitSha: string;
  sourceCommitSha?: string;
  branchMismatchCode?: BranchError;
};

function mismatch(message: string, code: BranchError = 'MERGE_REACCEPTANCE_MISMATCH'): never {
  throw new AgoraCoreError(code, 409, message);
}

export function collectObligationRequiredShas(binding: MergeReacceptanceBinding): string[] {
  return [...new Set([binding.mergedCommitSha, ...binding.requiredCommitShas ?? []].map(s => s.trim()).filter(Boolean))];
}

// Read HEAD's actual branch every time a durable boundary is crossed. A caller's
// branch is an assertion, including null for a positively identified detached HEAD.
function targetIdentity(root: string | null, expected?: string | null, code?: BranchError) {
  if (!root || !existsSync(root)) mismatch('Target repository is unavailable');
  const state = readGitBranchState(root);
  if (!state.ok) mismatch('Cannot verify live target branch: ' + state.error);
  if (expected !== undefined && state.branch !== expected) mismatch('Target branch changed in ' + root, code);
  return { root, branch: state.branch };
}

type Target = ReturnType<typeof targetIdentity>;

function fixedCommit(root: string, ref: string) {
  return resolveFixedCommitSha(root, ref) ?? mismatch('A fixed Git commit is required: ' + ref);
}

// A new merge may start on a previously rejected HEAD. Rebinding to, or
// delivering, that exact forbidden version is never permitted.
function checkCoverage(store: WorkspaceStateStore, target: Target, sha: string,
  records: readonly MergeReacceptanceBinding[], delivery: boolean, code?: BranchError) {
  const { root, branch } = target;
  const required = new Set<string>();
  const forbidden = new Set<string>();
  for (const ob of records) {
    if (resolveObligationRepoRoot(store, ob) !== root) mismatch('Merge records span different repositories');
    if (ob.targetBranch !== undefined && ob.targetBranch !== branch)
      mismatch('Target branch changed for ' + ob.mergedCommitSha, code);
    for (const ref of collectObligationRequiredShas(ob)) required.add(ref);
    if (delivery) for (const ref of ob.forbiddenVersionRefs ?? []) forbidden.add(ref);
  }
  const resolved = new Set<string>();
  for (const ref of required) {
    const prior = fixedCommit(root, ref);
    if (prior !== sha && !isAncestor(root, prior, sha)) mismatch('Commit ' + sha + ' does not include ' + prior);
    resolved.add(prior);
  }
  const blocked = new Set<string>();
  for (const ref of forbidden) {
    const oid = normalizeVersionRefForStorage(root, ref);
    if (oid === sha) mismatch('Previously excluded commit ' + sha + ' cannot be delivered');
    if (oid) blocked.add(oid);
  }
  return { required: resolved, forbidden: blocked };
}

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


export function assertMergeTargetMatchesObligations(store: WorkspaceStateStore, taskId: string, input: MergeTarget) {
  const code = input.branchMismatchCode ?? 'TARGET_BRANCH_CHANGED';
  const target = targetIdentity(canonicalRepoRoot(input.repoRoot), input.targetBranch, code);
  checkCoverage(store, target, fixedCommit(target.root, input.headCommitSha),
    getMergeReacceptanceObligations(store, taskId), false, code);
}

export function assertAffectedMergeTargetsValid(store: WorkspaceStateStore, wt: WorktreeRecord, input: MergeTarget) {
  const code = input.branchMismatchCode ?? 'TARGET_BRANCH_CHANGED';
  const target = targetIdentity(canonicalRepoRoot(input.repoRoot), input.targetBranch, code);
  const { root, branch } = target;
  if (root !== canonicalRepoRoot(wt.repoRoot)) mismatch('Worktree belongs to another repository');
  const head = fixedCommit(root, input.headCommitSha);
  if (head !== resolveCommitOid(root, 'HEAD')) mismatch('Target HEAD changed before merge');
  // Even --no-ff can leave HEAD unchanged if source is already integrated.
  const noOp = !!input.sourceCommitSha && isAncestor(root, input.sourceCommitSha, head);
  for (const id of collectAffectedReacceptanceTaskIds(store, wt)) {
    checkCoverage(store, target, head, getMergeReacceptanceObligations(store, id), noOp, code);
    const auto = store.getSetting<AutomaticTree>('autoTree:' + id);
    if (!auto) continue;
    const checkout = store.getWorktreeRecord(auto.id);
    if (checkout && (checkout.taskId !== id || canonicalRepoRoot(checkout.repoRoot) !== root))
      mismatch('Automatic worktree does not match merge target');
    if (branch !== auto.branch) mismatch('Automatic worktree target branch changed', code);
    if (auto.verify && !isAncestor(root, fixedCommit(root, auto.verify), head))
      mismatch('Target HEAD no longer contains the pending merge');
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

export function getMergeReacceptanceObligations(store: WorkspaceStateStore, taskId: string): MergeReacceptanceBinding[] {
  return store.getSetting<MergeReacceptanceBinding[]>('mergeReacceptance:' + taskId) ?? [];
}

export function saveMergeReacceptanceObligations(
  store: WorkspaceStateStore, taskId: string, obligations: readonly MergeReacceptanceBinding[],
): void {
  store.setSetting('mergeReacceptance:' + taskId, obligations.length ? obligations : undefined);
}

// Fold all outstanding commits into the new binding. Only a candidate
// covering their entire history in this repository and branch may replace it.
export function upsertMergeReacceptanceObligation(store: WorkspaceStateStore, taskId: string,
  incoming: MergeReacceptanceBinding): MergeReacceptanceBinding {
  const target = targetIdentity(resolveObligationRepoRoot(store, incoming), incoming.targetBranch);
  const sha = fixedCommit(target.root, incoming.mergedCommitSha);
  const previous = getMergeReacceptanceObligations(store, taskId);
  const records = [...previous, incoming];
  const {required, forbidden} = checkCoverage(store, target, sha, records, true);
  for (const prior of required) if (prior !== sha) forbidden.add(prior);
  const rejected = new Set(records.flatMap(ob => ob.rejectedArtifactIds ?? []));
  const normalized: MergeReacceptanceBinding = {
    ...incoming, obligationId: incoming.obligationId ?? 'mro-' + randomUUID().slice(0, 8),
    repoRoot: target.root, targetBranch: target.branch, mergedCommitSha: sha,
    requiredCommitShas: [...required], forbiddenVersionRefs: [...forbidden],
    ...(rejected.size ? { rejectedArtifactIds: [...rejected] } : {}),
  };
  saveMergeReacceptanceObligations(store, taskId, [normalized]);
  return normalized;
}

export function markMergeReacceptanceRejected(store: WorkspaceStateStore, taskId: string, artifactId: string) {
  const records = getMergeReacceptanceObligations(store, taskId);
  if (!records.length) return;
  const exact = records.some(ob => ob.artifactId === artifactId);
  const awaiting = records.some(ob => ob.status === 'awaiting_verification_submission');
  saveMergeReacceptanceObligations(store, taskId, records.map(ob => {
    const matches = exact ? ob.artifactId === artifactId :
      awaiting ? ob.status === 'awaiting_verification_submission' : ob === records.at(-1);
    return matches ? { ...ob, status: 'rejected_awaiting_superseding',
      rejectedArtifactIds: [...new Set([...(ob.rejectedArtifactIds ?? []), artifactId])] } : ob;
  }));
}

type Candidate = {mode: 'submit'; versionRef: string} |
  {mode: 'review'; artifactId: string; attemptId: string; versionRef: string; verdict?: 'accepted' | 'rejected'};

export function validateCandidateAgainstMergeObligations(store: WorkspaceStateStore,
  task: Pick<StoredTask, 'taskId' | 'revision'>, candidate: Candidate) {
  const records = getMergeReacceptanceObligations(store, task.taskId);
  if (!records.length) return {ok:true, matchesExactBinding:false} as const;
  const pending = records.filter(ob => ob.status === 'pending_reacceptance' && ob.taskRevision === task.revision);
  if (candidate.mode === 'submit' && pending.length) return {
    ok:false, code:'MERGE_REACCEPTANCE_LOCKED', reason:'Task is bound to merge artifact ' + pending.at(-1)!.artifactId,
  } as const;
  try {
    const root = resolveObligationRepoRoot(store, records[0]!);
    if (candidate.mode === 'review' && pending.length) {
      const matches = pending.some(ob => ob.artifactId === candidate.artifactId && ob.attemptId === candidate.attemptId &&
        (ob.mergedCommitSha === candidate.versionRef || (root && fixedCommit(root, ob.mergedCommitSha) === fixedCommit(root, candidate.versionRef))));
      if (!matches) mismatch('Merge artifact, attempt or version changed');
    }
    // A rejection keeps the obligation. A submission or acceptance must prove ancestry.
    if (candidate.mode === 'submit' || candidate.verdict !== 'rejected') {
      const target = targetIdentity(root);
      checkCoverage(store, target, fixedCommit(target.root, candidate.versionRef), records, true);
    }
    return {ok:true, matchesExactBinding:pending.length > 0} as const;
  } catch (error) {
    if (!(error instanceof AgoraCoreError)) throw error;
    return {ok:false, code:'MERGE_REACCEPTANCE_MISMATCH', reason:error.message} as const;
  }
}

export function reconcileMergeReacceptanceOnAcceptance(store: WorkspaceStateStore, task: StoredTask, artifact: Artifact) {
  if (!getMergeReacceptanceObligations(store, task.taskId).length) return;
  const check = validateCandidateAgainstMergeObligations(store, task, {
    mode:'review', artifactId:artifact.artifactId, attemptId:artifact.attemptId,
    versionRef:artifact.versionRef, verdict:'accepted',
  });
  if (!check.ok) throw new AgoraCoreError(check.code, 409, check.reason);
  saveMergeReacceptanceObligations(store, task.taskId, []);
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
  const target = targetIdentity(canonicalRepoRoot(wt.repoRoot), options?.targetBranch);
  const version = fixedCommit(target.root, mergedCommitSha);
  const affected = collectAffectedReacceptanceTaskIds(store, wt);

  return store.transaction(() => {
    const artifacts: Artifact[] = [];
    for (const taskId of affected) {
      const task = store.getTask(taskId);
      if (!task) continue;
      const auto = store.getSetting<AutomaticTree>('autoTree:' + taskId);
      const previous = store.listArtifacts(taskId);
      const latest = previous.at(-1);
      if (auto) {
        if (taskId !== wt.taskId && !auto.verify && task.status !== 'succeeded') continue;
        if (!['pending','ready','awaiting_review','succeeded'].includes(task.status)) continue;
        if (target.branch !== auto.branch) mismatch('Automatic worktree target branch changed');
      } else if (!getMergeReacceptanceObligations(store, taskId).length && latest?.verdict === 'accepted' &&
          resolveFixedCommitSha(target.root, latest.versionRef) === version) continue;

      const checkout = auto && store.getWorktreeRecord(auto.id);
      const forbidden = new Set<string>();
      for (const ref of [wt.baseCommitSha, wt.headCommitSha, checkout?.baseCommitSha, checkout?.headCommitSha,
          auto?.approved, auto?.verify, ...previous.map(a => a.versionRef)]) {
        const norm = ref && normalizeVersionRefForStorage(target.root, ref);
        if (norm && norm !== version) forbidden.add(norm);
      }

      const updated = store.updateTask(taskId, {status:auto ? 'ready' : 'awaiting_review', bumpRevision:true});
      let attemptId = '', artifactId = '';
      if (auto) {
        store.setSetting('autoTree:' + taskId, {...auto, approved:undefined, issue:undefined, verify:version});
        store.appendEvent('worktree.validation_required', { taskId, worktreeId:auto.id, version });
      } else {
        const attempt = store.createAttempt({
          taskId, taskRevision:updated.revision, executorAgentId:task.assignee,
          turnId:'merge-turn-' + randomUUID(), retryReason:'worktree_merge_reacceptance:' + wt.worktreeId,
        });
        attemptId = attempt.attemptId;
        store.updateAttemptStatus(attemptId, 'succeeded');
        const artifact = store.createArtifact({taskId, attemptId, kind:'git_commit', versionRef:version, checksPassed});
        artifactId = artifact.artifactId;
        artifacts.push(artifact);
      }
      upsertMergeReacceptanceObligation(store, taskId, {
        worktreeId:auto?.id ?? wt.worktreeId, repoRoot:target.root, targetBranch:target.branch, mergedCommitSha:version,
        requiredCommitShas:auto?.verify ? [auto.verify] : [], attemptId, artifactId, taskRevision:updated.revision,
        status:auto ? 'awaiting_verification_submission' : 'pending_reacceptance', forbiddenVersionRefs:[...forbidden],
      });
    }
    return artifacts;
  });
}
