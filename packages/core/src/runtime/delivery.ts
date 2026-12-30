import { createHash } from 'node:crypto';
import type { ToolActivity } from '@agora/protocol';
import { clippedReply, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
import { gitRead, observeCheckout } from '../git/git.js';
import type { ActiveTaskExecution } from './sessions.js';
import { completionLine } from '../report-protocol.js';

export function isReportRetry(store: WorkspaceStateStore, task: StoredTask) {
  return store.getSetting<number>('reportRetry:' + task.taskId) === task.revision;
}

// Keep the last *answer* only. Text preceding another tool call may be progress.
// The original, unabridged text remains in the turn history.
export function requestReport(store: WorkspaceStateStore, task: StoredTask, answer?: string, lastTool?: ToolActivity['last']) {
  const draft = answer?.trim() ?? '';
  store.setSetting('reportDraft:' + task.taskId, draft.length > 16000
    ? draft.slice(0, 12000) + '\n…（节选）…\n' + draft.slice(-4000) : draft);
  store.setSetting('reportRetry:' + task.taskId, task.revision);
  if (lastTool) {
    const {label,status,exitCode,reason} = lastTool;
    store.setSetting('reportTool:'+task.taskId,{label,status,exitCode,reason});
  }
  // The original execution has stopped. Reporting does not need a device.
  const resource=store.getSetting('resource:'+task.taskId);
  if (resource) store.setSetting('reportResource:'+task.taskId,resource);
  store.setSetting('resource:' + task.taskId, undefined);
  store.appendEvent('task.report_requested', { taskId: task.taskId, waveId: task.waveId, revision: task.revision });
  store.updateTask(task.taskId, task.status === 'paused' ? { prePauseStatus: 'ready' } : { status: 'ready' });
}

export function reportPrompt(store: WorkspaceStateStore, task: StoredTask) {
  const draft = store.getSetting<string>('reportDraft:' + task.taskId);
  return '[TASK] 本轮仅补交一次报告。只用已有材料，不调用工具、不重复已做操作、不改文件。' +
    '以下为原任务、未经确认的答复和最后一次工具回执。工具返回成功只说明该操作结束，不能证明整个任务通过。\n' +
    JSON.stringify({ assignment: task.acceptanceCriteria, draft: draft || null, lastTool:store.getSetting('reportTool:'+task.taskId) }) +
    '\n如果材料只有进度、存在阻塞或没有足够依据交付，请直接说明原因和未完成项，不要写确认行。' +
    '如果报告已完成，保留结果、证据、失败和未核实项，末尾另起一行原样写 ' + completionLine(task.taskId) +
    '。在最后的 ]] 前按实际情况加 |failed、|unverified 或 |deferred。补报不能新增通过结论。';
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

/** `keepOnly` records the answer without delivering it, for an owner whose required branch failed. */
export function collectDelivery(store: WorkspaceStateStore, task: StoredTask, exec: ActiveTaskExecution,
  answer: string | undefined, observation: Awaited<ReturnType<typeof observeDelivery>>, keepOnly = false) {
  const live = task.status === 'running' || (task.status === 'paused' && task.prePauseStatus === 'running');
  if (!live || (!keepOnly &&
      (store.listWaitGroups({taskId: task.taskId}).some(g => g.taskRevision === task.revision && g.status === 'collecting') ||
      store.listUserInputs({taskId: task.taskId, status: 'pending'}).some(u => u.isBlocking)))) return;
  let candidate = store.listArtifacts(task.taskId).filter(a => a.attemptId === exec.attemptId).at(-1);
  if (!candidate) {
    const text = answer?.trim();
    if (!text) return;
    const {head, paths, details, committed} = observation ?? {head: undefined, paths: null, details: [], committed:false};
    if (paths) store.setSetting('files:' + task.taskId, details.length);
    const note = (exec.sharedCheckout ? '\n多人共用目录，变更归属以各自报告为准。' : '') + (details.length ? '\n文件变更（本轮可识别） ' + details.slice(0, 20).join('、').slice(0, 1000) : '');
    const evidence = text.length + note.length > 8000 ? text.slice(0, 7970 - note.length) + clippedReply + note : text + note;
    const versionRef = committed && paths?.size === 0 ? head! :
      'reply-' + createHash('sha256').update(text).update(JSON.stringify([head,details])).digest('hex').slice(0, 20);
    candidate = store.createArtifact({ taskId: task.taskId, attemptId: exec.attemptId,
      versionRef, kind: versionRef === head ? 'git_commit' : 'report',
      evidence });
  }
  if (keepOnly) {
    store.setSetting('keptAnswer:' + task.taskId, { artifactId: candidate.artifactId, revision: task.revision });
    return 'failed';
  }

  if (candidate.verdict !== 'pending') return 'failed';
  store.markArtifactDelivered(candidate.artifactId);
  store.updateTask(task.taskId, { status: 'succeeded', prePauseStatus:null, pausedAt:null });
  store.setSetting('userPaused:'+task.taskId,undefined);
  return 'delivered';
}
