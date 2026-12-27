import { captureLesson } from '../knowledge/candidates.js';
import { createHash } from 'node:crypto';
import { clippedReply, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
import { gitRead, observeCheckout } from '../worktree/git.js';
import type { ParallelWorktrees } from '../worktree/parallel-worktrees.js';
import type { ActiveTaskExecution } from './sessions.js';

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

/** `keepOnly` records the answer without delivering it, for an owner whose required branch failed. */
export function collectDelivery(store: WorkspaceStateStore, task: StoredTask, exec: ActiveTaskExecution,
  answer: string | undefined, observation: Awaited<ReturnType<typeof observeDelivery>>,
  parallel: Pick<ParallelWorktrees, 'state' | 'deliver' | 'evidence' | 'ownership'>, lessons: readonly string[], keepOnly = false) {
  const live = task.status === 'running' || (keepOnly && task.status === 'paused' && task.prePauseStatus === 'running');
  if (!live || (!keepOnly &&
      (store.listWaitGroups({taskId: task.taskId}).some(g => g.taskRevision === task.revision && g.status === 'collecting') ||
      store.listUserInputs({taskId: task.taskId, status: 'pending'}).some(u => u.isBlocking)))) return;
  const all = store.listArtifacts(task.taskId);
  const tree = parallel.state(task.taskId);
  if (keepOnly && tree) return 'failed';
  let candidate = all.filter(a => a.attemptId === exec.attemptId).at(-1);
  if (!candidate) {
    const text = answer?.trim();
    if (!text || tree?.verify) return tree ? 'failed' : undefined;
    const {head, paths, details, committed} = observation ?? {head: undefined, paths: null, details: [], committed:false};
    if (tree && (!head || paths?.size !== 0)) return 'failed';
    if (paths) store.setSetting('files:' + task.taskId, details.length);
    const checks = exec.checks && [...exec.checks].map(([name, { ok }]) => name + (ok ? ' ✓' : ' ✗')).join(' · ');
    const ownership = !tree && parallel.ownership(task,details);
    const note = (exec.sharedCheckout ? '\n多人共用目录，变更归属以各自报告为准。' : '') + (ownership ? '\n' + ownership.slice(0,1000) : '') + (checks ? '\n检查记录 ' + checks : '') + (details.length ? '\n文件变更（本轮可识别） ' + details.slice(0, 20).join('、').slice(0, 1000) : '');
    const evidence = text.length + note.length > 8000 ? text.slice(0, 7970 - note.length) + clippedReply + note : text + note;
    const versionRef = (tree || committed) && paths?.size === 0 ? head! :
      'reply-' + createHash('sha256').update(text).update(JSON.stringify([head,details])).digest('hex').slice(0, 20);
    candidate = store.createArtifact({ taskId: task.taskId, attemptId: exec.attemptId,
      versionRef, kind: versionRef === head ? 'git_commit' : 'report',
      evidence: tree ? parallel.evidence(task, {versionRef, evidence, checksPassed:null}) : evidence,
      checksPassed: exec.checks && [...exec.checks.values()].some(c=>!c.ok) ? false :
        exec.checks?.size && head && paths?.size === 0 &&
        [...exec.checks.values()].every(c => c.ok && c.version === head) ? true : null });
  }
  if (keepOnly) {
    store.setSetting('keptAnswer:' + task.taskId, { artifactId: candidate.artifactId, revision: task.revision });
    return 'failed';
  }

  if (!tree?.verify && candidate.verdict==='pending') captureLesson(store,task,lessons,candidate);
  if (tree && candidate.verdict === 'pending')
    return parallel.deliver(task, tree, candidate);
  if (candidate.verdict !== 'pending' || (candidate.checksPassed === false && !exec.checks?.size)) return 'failed';
  store.markArtifactDelivered(candidate.artifactId);
  store.updateTask(task.taskId, { status: 'succeeded' });
  return 'delivered';
}
