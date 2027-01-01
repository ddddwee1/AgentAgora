import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import type { Report, ToolActivity } from '@agora/protocol';
import { settleAcceptance } from './acceptance.js';
import { clippedReply, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
import { gitRead, observeCheckout } from '../git/git.js';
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

/** The longest report kept whole, in characters. */
export const REPORT_LIMIT = 128 * 1024;

export function collectDelivery(store: WorkspaceStateStore, task: StoredTask, exec: ActiveTaskExecution,
  answer: string | undefined, observation: Awaited<ReturnType<typeof observeDelivery>>, report: Report | undefined, implicit: boolean) {
  const live = task.status === 'running' || (task.status === 'paused' && task.prePauseStatus === 'running');
  if (!live || store.listWaitGroups({taskId: task.taskId}).some(g => g.taskRevision === task.revision && g.status === 'collecting') ||
      store.listUserInputs({taskId: task.taskId, status: 'pending'}).some(u => u.isBlocking)) return;
  let candidate = store.listArtifacts(task.taskId).filter(a => a.attemptId === exec.attemptId).at(-1);
  if (!candidate) {
    const text = answer?.trim();
    if (!text) return;
    const {head, paths, details, committed} = observation ?? {head: undefined, paths: null, details: [], committed:false};
    if (paths) store.setSetting('files:' + task.taskId, details.length);
    const note = (exec.sharedCheckout ? '\n多人共用目录，变更归属以各自报告为准。' : '') + (details.length ? '\n文件变更（本轮可识别） ' + details.slice(0, 20).join('、').slice(0, 1000) : '');
    // The artifact keeps a preview. A longer report is kept whole beside it, up to the limit of a report.
    const clipped = text.length + note.length > 8000;
    const evidence = clipped ? text.slice(0, 7970 - note.length) + clippedReply + note : text + note;
    const versionRef = committed && paths?.size === 0 ? head! :
      'reply-' + createHash('sha256').update(text).update(JSON.stringify([head,details])).digest('hex').slice(0, 20);
    candidate = store.createArtifact({ taskId: task.taskId, attemptId: exec.attemptId,
      versionRef, kind: versionRef === head ? 'git_commit' : 'report',
      evidence });
    if (clipped) store.saveReport(candidate.artifactId, text.length > REPORT_LIMIT
      ? text.slice(0, REPORT_LIMIT) + '\n[超过 ' + REPORT_LIMIT + ' 字的部分未保存]' + note : text + note);
  }
  if (candidate.verdict !== 'pending') return 'failed';
  // Store names with the delivery, never file contents. A later revision
  // cannot inherit the previous attempt's output list.
  const dir = exec.targetDir;
  const observed = dir ? (observation?.details ?? []).map(name => relative(store.project.rootDir, join(dir, name))) : [];
  const files = [...new Set([...(report?.files ?? []), ...observed])].filter(name => name.length <= 1024 && !name.startsWith('../')).slice(0, 250);
  if (files.length) store.setSetting('outputFiles:' + candidate.artifactId, files);
  store.markArtifactDelivered(candidate.artifactId);
  settleAcceptance(store,task,candidate,report,implicit);
  store.updateTask(task.taskId, { status: 'succeeded', prePauseStatus:null, pausedAt:null });
  store.setSetting('userPaused:'+task.taskId,undefined);
  return 'delivered';
}
