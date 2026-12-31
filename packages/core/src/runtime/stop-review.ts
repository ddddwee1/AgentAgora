import type { ExecutionIntent } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { userPaused } from './goal-control.js';

export type StopReview = Pick<ExecutionIntent,'intentId'|'attemptId'|'taskId'> & {
  waveId:string; revision:number; state:'pending'|'notified'|'failed';
  /** Missing on legacy failures, null once the single retry has been spent. */
  retryAt?:number|null;
};

export const stopReview = (store:WorkspaceStateStore,id:string)=>store.getSetting<StopReview>('stopReview:'+id);

export function requestStopReview(store:WorkspaceStateStore,task:StoredTask,intent:ExecutionIntent) {
  const {waveId,taskId,revision}=task;
  const {intentId,attemptId}=intent;
  // An operator hold never enters review. A previous Chief pause is now
  // superseded by this decision, including legacy records with both flags.
  if (store.getSetting('pausedBy:'+taskId)==='agent:chief') {
    store.setSetting('pausedBy:'+taskId,undefined);
    store.setSetting('userPaused:'+taskId,undefined);
    store.setSetting('drainTask:'+taskId,undefined);
  }
  if(task.status!=='paused')
    store.updateTask(taskId,{status:'paused',prePauseStatus:task.status,pausedAt:null});
  else if (task.pausedAt!=null) store.updateTask(taskId,{pausedAt:null});
  store.setSetting('stopReview:'+taskId,{waveId,taskId,revision,intentId,attemptId,state:'pending'} satisfies StopReview);
  store.appendEvent('task.stop_review',{waveId,taskId,attemptId,revision,state:'pending'});
  store.appendEvent('wave.control_report',{agentId:'chief',waveId,
    text:task.assignee+' 的旧执行已核实停止，交付结果未知。任务 '+taskId+' 等待 Chief 决定是否恢复。'});
}

export function pendingReview(store:WorkspaceStateStore,review:StopReview) {
  const t=store.getTask(review.taskId);
  const current=stopReview(store,review.taskId);
  const wave=store.getWave(review.waveId);
  return t?.status==='paused' && t.waveId===review.waveId && t.revision===review.revision &&
    current?.intentId===review.intentId && (current.state==='pending' ||
      (current.state==='failed' && current.retryAt!==null && (current.retryAt??0)<=store.now())) &&
    !!wave && !wave.cancelledByUser && !store.goalControl(review.waveId).paused &&
    !userPaused(store,t) &&
    !store.listExecutionIntents({taskId:t.taskId,status:'needs_reconciliation'}).length;
}
