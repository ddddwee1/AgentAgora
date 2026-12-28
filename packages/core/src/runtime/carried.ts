import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';

/** Whether the last turn of a task broke off with an unknown result, and the user confirmed that it has stopped. */
function brokeOff(store: WorkspaceStateStore, taskId: string, attemptId: string) {
  const last = store.listAttempts(taskId).filter(a => a.attemptId !== attemptId).at(-1);
  return !!last && store.listExecutionIntents({ taskId }).some(i => i.attemptId === last.attemptId && i.status === 'reconciled' &&
    i.stopEvidence !== 'stopped_clean');
}

/**
 * A new engine session knows nothing of the turns before it. What the user added to them comes along as history, apart
 * from the present instruction: never as a request to repeat something, nor as a permission.
 */
export function carriedPrompt(store: WorkspaceStateStore, { taskId }: StoredTask, attemptId: string, fresh: boolean): string {
  if (!fresh) return '';
  const said = [
    ...store.taskUserDeliveries(taskId).filter(d => d.leaseAttemptId !== attemptId && (d.status === 'confirmed' || d.status === 'unknown'))
      .map(d => ({ at: d.createdAt, text: d.body })),
    ...store.listUserInputs({ taskId, status: 'answered' }).filter(u => u.deliveredAttemptId && u.deliveredAttemptId !== attemptId)
      .map(u => ({ at: u.updatedAt, text: JSON.stringify({ questions: u.questions, answers: u.answers }) })),
  ].sort((a, b) => a.at - b.at);
  return (brokeOff(store, taskId, attemptId) ? '\n上一轮中途断开，已确认停止，做到哪一步不确定。先核对文件、Git 和外部操作的实际状态，沿用已完成的部分，不要重做。' : '') +
    (said.length ? '\n历史补充按时间从早到晚排列。后来的明确要求优先，本轮要求优先于历史。仅保留有效限制，不重做旧操作、不授予任何权限。' +
      JSON.stringify(said) : '');
}
