import type { AutomaticTree } from './automatic-tree.js';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Artifact, WorktreeRecord } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { AgoraCoreError } from '../errors.js';
import { isAncestor, probeGit, readGitBranchState } from './git.js';

export interface MergeReacceptanceBinding {
  readonly obligationId?: string;
  readonly worktreeId: string;
  readonly repoRoot?: string;
  /** Recorded target branch ref (`'refs/heads/...'`), `null` for positively verified detached HEAD, or omitted by a caller before binding. */
  readonly targetBranch?: string | null;
  readonly mergedCommitSha: string;
  /** Cumulative set of all unclosed required merged commit SHAs that a single immutable candidate MUST descend from. */
  readonly requiredCommitShas?: readonly string[];
  readonly forbiddenVersionRefs?: readonly string[];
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
  // Verification survives removal of the checkout.
  const merged = new Set(store.listWorktreeRecords({})
    .filter(other => other.status === 'merged' && canonicalRepoRoot(other.repoRoot) === incomingRoot)
    .map(other => other.taskId));
  for (const task of store.listTasks({ waveId: primary.waveId })) {
    if (task.taskId === primary.taskId || ['cancelled', 'failed'].includes(task.status)) continue;
    if (merged.has(task.taskId) || getMergeReacceptanceObligations(store, task.taskId)
      .some(ob => resolveObligationRepoRoot(store, ob) === incomingRoot)) affected.add(task.taskId);
  }
  return [...affected];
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
  const normalized: MergeReacceptanceBinding = {
    ...incoming, obligationId: incoming.obligationId ?? 'mro-' + randomUUID().slice(0, 8),
    repoRoot: target.root, targetBranch: target.branch, mergedCommitSha: sha,
    requiredCommitShas: [...required], forbiddenVersionRefs: [...forbidden],
  };
  saveMergeReacceptanceObligations(store, taskId, [normalized]);
  return normalized;
}

// A combined verification is valid only for the live branch and all merged ancestors.
export function assertIntegrationVersion(store: WorkspaceStateStore, task: StoredTask, version: string) {
  const records = getMergeReacceptanceObligations(store,task.taskId);
  const tree = store.getSetting<AutomaticTree>('autoTree:' + task.taskId);
  if (!tree?.verify || tree.verify !== version || !records.length) mismatch('Missing or stale integration version');
  const target = targetIdentity(resolveObligationRepoRoot(store, records[0]!), tree.branch);
  checkCoverage(store, target, fixedCommit(target.root, version), records, true);
}

export function reconcileMergeReacceptanceOnAcceptance(store: WorkspaceStateStore, task: StoredTask, artifact: Artifact) {
  assertIntegrationVersion(store,task,artifact.versionRef);
  saveMergeReacceptanceObligations(store,task.taskId,[]);
}

export function findPendingMergeReacceptanceForTask(store: WorkspaceStateStore, task: Pick<StoredTask,'taskId'|'status'>) {
  const records = getMergeReacceptanceObligations(store, task.taskId);
  const tree = store.getSetting<AutomaticTree>('autoTree:' + task.taskId);
  const mergedCommitSha = records.at(-1)?.mergedCommitSha ?? tree?.verify ?? tree?.approved;
  return mergedCommitSha ? { mergedCommitSha, reason:'等待核验合并版本 ' + mergedCommitSha } : null;
}

export function requireReacceptance(store: WorkspaceStateStore, wt: WorktreeRecord, sha: string, branch: string | null) {
  const primary = store.getTask(wt.taskId);
  const wave = primary && store.getWave(primary.waveId);
  // A goal that the user cancelled while Git merged beside the Daemon verifies nothing more.
  if (!primary || !wave || settled(wave.status) || wave.cancelledByUser) return;
  const target = targetIdentity(canonicalRepoRoot(wt.repoRoot), branch);
  const version = fixedCommit(target.root,sha);
  for (const id of collectAffectedReacceptanceTaskIds(store,wt)) {
    const task = store.getTask(id);
    const tree = store.getSetting<AutomaticTree>('autoTree:' + id);
    if (!tree || !task) {
      if (id === wt.taskId) mismatch('Missing worktree owner');
      continue;
    }
    // Git merged beside the Daemon, and the task may have been cancelled meanwhile. It stays so.
    if (['cancelled', 'failed'].includes(task.status)) continue;
    if (id !== wt.taskId && !tree.verify && task.status !== 'succeeded') continue;
    if (target.branch !== tree.branch) mismatch('Automatic worktree target branch changed');
    const checkout = store.getWorktreeRecord(tree.id);
    const forbidden = new Set<string>();
    for (const ref of [wt.baseCommitSha, wt.headCommitSha, checkout?.baseCommitSha, checkout?.headCommitSha,
        tree.approved, tree.verify, ...store.listArtifacts(id).map(a=>a.versionRef)]) {
      const normalized = ref && normalizeVersionRefForStorage(target.root,ref);
      if (normalized && normalized !== version) forbidden.add(normalized);
    }
    upsertMergeReacceptanceObligation(store,id,{
      worktreeId:tree.id, repoRoot:target.root, targetBranch:target.branch, mergedCommitSha:version,
      requiredCommitShas:tree.verify ? [tree.verify] : [], forbiddenVersionRefs:[...forbidden],
    });
    // A task that a problem paused goes on to verify the combined version. Any other pause is a person's: it stays, and
    // the check of the merged version runs all the same.
    const blocked = task.status === 'paused' && tree.blockedAt !== undefined && tree.blockedAt === task.pausedAt;
    const userPaused = task.status === 'paused' && !blocked;
    store.updateTask(id,userPaused ? {prePauseStatus:'ready',bumpRevision:true} :
      {status:'ready',prePauseStatus:null,pausedAt:null,bumpRevision:true});
    store.setSetting('autoTree:'+id,{...tree, approved:undefined, issue:undefined, blockedAt:undefined, verify:version});
    store.appendEvent('worktree.validation_required',{taskId:id,worktreeId:tree.id,version});
  }
}
export function settled(status?: string) {
  return !!status && ['succeeded', 'partial_success', 'failed', 'cancelled'].includes(status);
}
