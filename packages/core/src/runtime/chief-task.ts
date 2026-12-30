import { formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { conflict, deny } from '../support.js';
import { userPaused } from './goal-control.js';
import { taskJobs } from './jobs.js';
import { coordinationSummary } from './observations.js';
import { givesOpinion } from './write-scope.js';

/** Use the caller's own authority. The host CLI and human stop attestations stay out of the model session. */
export function chiefTask(org:AgoraOrchestrator, actor:AgentPrincipal, commandId:string, args:Record<string,unknown>) {
  const {store}=org;
  const {taskId,action,revision,jobId}=args;
  const live=org.getActiveExecutionContextForAgent(actor.agentId);
  const origin=live && store.getTask(live.taskId);
  if (actor.role!=='chief' || (live ? !origin || origin.status!=='running' || origin.assignee!==actor.agentId ||
      givesOpinion(store,origin) : !org.inChat(actor.agentId))) deny('仅执行任务或与用户直接对话的 Chief 可以排障');
  const task=typeof taskId==='string' && store.getTask(taskId);
  if (!task || live && live.waveId!==task.waveId) deny('请指定权限范围内的任务，执行中仅限本目标');
  const {waveId}=task;
  const current=()=>store.getTask(task.taskId)!;
  const interrupted=()=>store.listExecutionIntents({taskId:task.taskId,status:'needs_reconciliation'});
  const describe=()=>{
    const t=current(), control=store.goalControl(waveId);
    const attempt=store.listAttempts(t.taskId).at(-1);
    const activity=store.activity.get(t.taskId);
    const wave=store.getWave(waveId)!;
    const pending=store.listDependencies({requesterTaskId:t.taskId}).filter(d=>d.stage==='requested');
    return {
      taskId,waveId,member:t.assignee,revision:t.revision,status:t.status,...org.taskPhase(t),
      goalPaused:control.paused,userPaused:userPaused(store,t),cancelled:wave.cancelledByUser || t.status==='cancelled',
      modelHold:org.models.holds.find(h=>h.agentId===t.assignee && h.waveId===waveId)?.reason,
      coordination:coordinationSummary(store,t),lastActivityAt:activity?.at??attempt?.endedAt??attempt?.startedAt,
      attempt:attempt && {attemptId:attempt.attemptId,status:attempt.status},
      waitingFor:[...new Set(pending.map(d=>d.targetTaskId).filter(Boolean))],
      pendingAnswers:store.listUserInputs({taskId:t.taskId,status:'pending'}).length,
      interrupted:interrupted().map(i=>({attemptId:i.attemptId,evidence:i.stopEvidence})),
      jobs:taskJobs(store,t.taskId).filter(j=>j.status!=='exited' || j.attemptId===attempt?.attemptId)
        .map(j=>({jobId:j.id,attemptId:j.attemptId,external:!!j.external,status:j.status,exitCode:j.exitCode})),
    };
  };
  if (action==='status') return describe();
  if (action!=='recover' && action!=='stop_job') deny('支持 status、recover 或 stop_job');
  if (action==='recover' && jobId!==undefined) deny('recover 不接受 jobId');
  const request={actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'chief.task',payload:args};
  const previous=store.lookupIdempotentCommand<{taskId:string;action:string;requested:true;revision:number}>(request);
  if (previous.found) return {...previous.result,task:describe()};
  if (revision!==task.revision) conflict('STALE_TASK','请先用 status 核对任务，再传当前 revision');
  const wave=store.getWave(waveId)!;
  const control=store.goalControl(waveId);
  if (live?.taskId===taskId || control.paused || userPaused(store,task) || wave.cancelledByUser ||
      ['cancelled','succeeded','partial_success','failed'].includes(wave.status) ||
      ['paused','cancelled','succeeded','failed','timed_out','awaiting_human'].includes(task.status))
    deny('不能操作自身、暂停、已结束或等待用户答复的任务');
  const pending=interrupted();
  if (action==='recover' && !pending.length && !['ready','waiting_dependency'].includes(task.status))
    deny('只能核验中断执行或重新调度可执行和等待依赖的任务，运行中的任务可发 message');
  const receipt=store.executeIdempotentCommand({...request,handler:()=>{
    if (action==='stop_job') {
      const job=taskJobs(store,task.taskId).find(j=>j.id===jobId && j.revision===revision);
      if (task.status!=='running' || !job || job.attemptId!==store.listAttempts(task.taskId).at(-1)?.attemptId)
        deny('请指定本次执行正在运行的本地 jobId');
      org.jobs.stopLocal(job);
    } else if (!pending.length) {
      for (const group of store.listWaitGroups({taskId:task.taskId,status:'collecting'}))
        if (group.taskRevision===revision && group.originTurnEnded) org.waitGroupEngine.evaluateWaitGroup(group.waitGroupId);
      store.onAfterCommit(()=>{
        org.notifyWaveWakeups();
        org.continueGoal(waveId,control.revision);
      });
    }
    store.appendEvent('task.chief_action',{waveId,taskId,revision,action,jobId,agentId:actor.agentId});
    return {taskId,action,requested:true,revision};
  }}).result;
  if (!pending.length || action==='stop_job') return {...receipt,task:describe()};
  return Promise.all(pending.map(i=>org.reconciliationManager.check(i.intentId))).then(checks=>({
    ...receipt,checks,task:describe(),
  }));
}
