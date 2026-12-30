import type { ExecutionIntent } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';

export type StopReview = Pick<ExecutionIntent,'intentId'|'attemptId'|'taskId'> & {
  waveId:string; revision:number; state:'pending'|'notified'|'failed';
};

export const stopReview = (store:WorkspaceStateStore,id:string)=>store.getSetting<StopReview>('stopReview:'+id);

export function requestStopReview(store:WorkspaceStateStore,task:StoredTask,intent:ExecutionIntent) {
  const {waveId,taskId,revision}=task;
  const {intentId,attemptId}=intent;
  if(task.status!=='paused')
    store.updateTask(taskId,{status:'paused',prePauseStatus:task.status,pausedAt:null});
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
    current?.intentId===review.intentId && current.state==='pending' &&
    !!wave && !wave.cancelledByUser && !store.goalControl(review.waveId).paused &&
    !store.getSetting('userPaused:'+t.taskId) &&
    !store.listExecutionIntents({taskId:t.taskId,status:'needs_reconciliation'}).length;
}
