import { createHash } from 'node:crypto';
import type { Artifact, ReviewMode } from '@agora/protocol';
import { clippedReply, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
import { getMergeReacceptanceObligations } from '../worktree/reacceptance.js';
import { gitRead, observeCheckout } from '../worktree/git.js';
import type { ParallelWorktrees } from '../worktree/parallel-worktrees.js';
import type { ActiveTaskExecution } from './sessions.js';

// Low-level tasks and collaboration presets keep their explicit acceptance contract.
// Only user/workspace tasks carrying a delivery policy can finish on a normal reply.
export function deliveryMode(store: WorkspaceStateStore, task: StoredTask): ReviewMode | 'fixed' {
  const mode = task.delivery;
  if (!mode || store.getSetting('formalReview:' + task.taskId)) return 'fixed';
  if (store.getSetting('autoTree:' + task.taskId)) return mode === 'auto' ? mode : 'fixed';
  if (getMergeReacceptanceObligations(store, task.taskId).length ||
      store.listWorktreeRecords({taskId: task.taskId}).some(w => w.status !== 'removed')) return 'fixed';
  return mode;
}

export function usableResult(artifact: Artifact) {
  return artifact.verdict === 'accepted' || artifact.verdict === 'delivered';
}

export async function observeDelivery(dir: string, exec: ActiveTaskExecution) {
  const state = await observeCheckout(dir, exec.abortController.signal);
  if (!state) return null;
  const {head, paths} = state;
  const details = [...paths].filter(path => !exec.initialChanges?.has(path));
  if (!head || !exec.baseCommit || head === exec.baseCommit) return {head, paths, details, committed:false};
  try {
    const diff = await gitRead(dir, ['diff', '--relative', '--name-only', '-z', exec.baseCommit, head, '--', '.'], exec.abortController.signal);
    const latest = await observeCheckout(dir, exec.abortController.signal);
    if (!latest || latest.head !== head || latest.paths.size !== paths.size ||
        [...paths].some(p => !latest.paths.has(p))) return null;
    return {head, paths, details:[...new Set([...diff.split('\0').filter(Boolean), ...details])], committed:true};
  } catch { return null; }
}

export function collectDelivery(store: WorkspaceStateStore, task: StoredTask, exec: ActiveTaskExecution,
  answer: string | undefined, observation: Awaited<ReturnType<typeof observeDelivery>>,
  parallel: Pick<ParallelWorktrees, 'state' | 'deliver' | 'evidence'>) {
  const mode = deliveryMode(store, task);
  if (mode === 'fixed' || task.status !== 'running' ||
      store.listWaitGroups({taskId: task.taskId}).some(g => g.taskRevision === task.revision && g.status === 'collecting') ||
      store.listUserInputs({taskId: task.taskId, status: 'pending'}).some(u => u.isBlocking)) return;
  const all = store.listArtifacts(task.taskId);
  const tree = parallel.state(task.taskId);
  let candidate = all.filter(a => a.attemptId === exec.attemptId).at(-1);
  if (!candidate) {
    const text = answer?.trim();
    if (!text || tree?.verify) return tree ? 'failed' : undefined;
    const {head, paths, details, committed} = observation ?? {head: undefined, paths: null, details: [], committed:false};
    if (tree && (!head || paths?.size !== 0)) return 'failed';
    if (paths) store.setSetting('files:' + task.taskId, details.length);
    const checks = exec.checks && [...exec.checks].map(([name, { ok }]) => name + (ok ? ' ✓' : ' ✗')).join(' · ');
    const note = (checks ? '\n检查记录 ' + checks : '') + (details.length ? '\n文件变更（本轮可识别） ' + details.slice(0, 20).join('、').slice(0, 1000) : '');
    const evidence = text.length + note.length > 8000 ? text.slice(0, 7970 - note.length) + clippedReply + note : text + note;
    const versionRef = (tree || committed) && paths?.size === 0 ? head! :
      'reply-' + createHash('sha256').update(text).update(JSON.stringify([head,details])).digest('hex').slice(0, 20);
    candidate = store.createArtifact({ taskId: task.taskId, attemptId: exec.attemptId,
      versionRef, kind: versionRef === head ? 'git_commit' : 'report',
      evidence: tree ? parallel.evidence(task, {versionRef, evidence, checksPassed:null}) : evidence,
      checksPassed: exec.checks?.size && head && paths?.size === 0 &&
        [...exec.checks.values()].every(c => c.ok && c.version === head) ? true : null });
    store.setSetting('artifact.submitter:' + candidate.artifactId, task.assignee);
  }

  if (tree && mode === 'auto' && candidate.verdict === 'pending' && candidate.kind !== 'contract')
    return parallel.deliver(task, tree, candidate);
  if (task.acceptor === task.assignee && (candidate.checksPassed === false || candidate.kind === 'contract')) {
    return 'failed';
  }
  if (candidate.verdict !== 'pending' || mode === 'required' || candidate.checksPassed === false ||
      candidate.kind === 'contract' || all.some(a => a.verdict === 'rejected')) return;
  store.markArtifactDelivered(candidate.artifactId);
  store.updateTask(task.taskId, { status: 'succeeded' });
  return 'delivered';
}
