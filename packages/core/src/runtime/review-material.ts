import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';

export const sharedBoard = (store: WorkspaceStateStore, task: StoredTask) =>
  'wave:' + task.waveId + ':' + (store.getProject(task.projectId)?.rootDir ?? task.projectId);

// The first reviewer receives a council snapshot. Later reviews read the task
// board on demand. Revision numbers from these two boards are independent.
export function reviewMaterial(store: WorkspaceStateStore, task: StoredTask, attemptId: string) {
  const {helper} = task;
  if (!helper) {
    const item = store.getSetting<{item?:{itemId:string;revision:number}}>('consult:' + task.taskId)?.item;
    if (!item) return;
    const current = store.getBoardItem('council',item.itemId)?.revision;
    return {scope:'council',itemId:item.itemId, read:item.revision,current,needsReview:current !== item.revision};
  }
  if (helper.action !== 'review' || !helper.itemId) return;
  const current = store.getBoardItem(sharedBoard(store,task),helper.itemId)?.revision;
  const read = helper.read?.attemptId === attemptId ? helper.read.revision : undefined;
  return {scope:'task',itemId:helper.itemId,assigned:helper.itemRevision,read,current,
    needsReview:read === undefined || read !== current};
}
