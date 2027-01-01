import { formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { conflict, deny } from '../support.js';
import { pauseInfo, userPaused } from './goal-control.js';
import { jobDiagnostics, taskJobs } from './jobs.js';
import { checkpoint } from './checkpoints.js';
import { pendingReview, stopReview, type StopReview } from './stop-review.js';
import { coordinationSummary } from './observations.js';
import { givesOpinion } from './write-scope.js';

function controlTasks(org:AgoraOrchestrator,actor:AgentPrincipal,commandId:string,args:Record<string,unknown>,
    action:'pause'|'resume',scope?:string,own?:string,review?:StopReview) {
  const {store}=org, actorKey=formatAgentActorKey(actor.agentId);
  const ids=args.taskIds??[args.taskId];
  if (!Array.isArray(ids) || !ids.length || ids.some(id=>typeof id!=='string' || !id.trim()) ||
      (args.taskIds!==undefined && args.taskId!==undefined) || args.jobId!==undefined)
    deny('请指定一个 taskId 或一组 taskIds');
  const request={actorKey,commandId,commandType:'chief.task_control',payload:args};
  const {result,replayed}=store.executeIdempotentCommand({...request,handler:()=>{
    if (review && !pendingReview(store,review)) conflict('STALE_TASK','停止核验记录已变化');
    const goals=new Map<string,number>();
    const tasks=[...new Set<string>(ids)].map(id=>{
      const task=store.getTask(id);
      if (!task || (scope && scope!==task.waveId) || id===own || (review && review.taskId!==id))
        deny('请指定权限范围内的其他任务，执行中仅限本目标');
      if (args.revision!==undefined && args.revision!==task.revision) conflict('STALE_TASK','请核对当前任务修订');
      const {waveId}=task;
      const wave=store.getWave(waveId)!, gate=store.goalControl(waveId);
      const unchanged=(reason:string)=>({taskId:id,status:task.status,changed:false,reason});
      if(wave.cancelledByUser || ['succeeded','failed','partial_success','cancelled'].includes(wave.status) ||
          ['succeeded','failed','timed_out','cancelled'].includes(task.status)) return unchanged('任务或目标已结束');
      if (gate.paused) return unchanged('目标已暂停');
      const childId='chief-'+action+':'+commandId+':'+id;
      if (action==='pause') {
        if (userPaused(store,task) || (task.status==='paused' && !stopReview(store,id))) return unchanged('已经暂停');
        org.waitGroupEngine.pauseTask(actorKey,childId,id);
        store.onAfterCommit(()=>org.signalPause(waveId,id,'finish',undefined,true));
      } else {
        if (store.listExecutionIntents({taskId:id,status:'needs_reconciliation'}).length)
          return unchanged('正在核验旧执行，核实后再决定');
        if (task.status!=='paused') return unchanged('没有单独暂停');
        const point=checkpoint(store,id);
        if (point?.revision===task.revision && point.state==='offered') return unchanged('正在等待接手人答复');
        org.waitGroupEngine.unpauseTask(actorKey,childId,id);
        goals.set(waveId,gate.revision);
      }
      const current=store.getTask(id)!;
      store.appendEvent('task.chief_action',{waveId,taskId:id,revision:task.revision,action,agentId:actor.agentId});
      return {taskId:id,status:current.status,changed:true};
    });
    store.onAfterCommit(()=>{
      org.notifyWaveWakeups();
      for (const [id,revision] of goals) org.continueGoal(id,revision);
    });
    return {action,tasks};
  }});
  return {...result,replayed};
}

/** Use the caller's own authority. The host CLI and human stop attestations stay out of the model session. */
export function chiefTask(org:AgoraOrchestrator, actor:AgentPrincipal, commandId:string, args:Record<string,unknown>) {
  const {store}=org;
  const {taskId,action,revision,jobId}=args;
  const live=org.getActiveExecutionContextForAgent(actor.agentId);
  const origin=live && store.getTask(live.taskId);
  const review=org.chatOf(actor.agentId)?.stopReview;
  const stall=org.chatOf(actor.agentId)?.stall;
  if (actor.role!=='chief' || (live ? !origin || origin.status!=='running' || origin.assignee!==actor.agentId ||
      givesOpinion(store,origin) : !review && !stall && !org.inChat(actor.agentId))) deny('仅执行任务、处理调度通知或与用户直接对话的 Chief 可以排障');
  const scope=live?.waveId??review?.waveId??stall?.waveId;
  if (stall) {
    const ids=args.taskIds??[taskId];
    if (!['status','resume'].includes(String(action)) || !Array.isArray(ids) || !ids.length ||
        ids.some(id=>{
          const old=stall.targets.find(t=>t.taskId===id);
          const t=old && store.getTask(old.taskId), now=t && pauseInfo(store,t);
          return !old || !now || now.pausedBy==='user' || old.revision!==now.revision ||
            old.pausedBy!==now.pausedBy || old.pausedAt!==now.pausedAt;
        })) deny('仅可检查或恢复本次通知中仍处于原暂停状态的任务');
  }
  if (action==='pause' || action==='resume') return controlTasks(org,actor,commandId,args,action,scope,live?.taskId,review);
  if (args.taskIds!==undefined || (review && (taskId!==review.taskId || action!=='status')))
    deny('批量操作仅支持暂停或恢复，停止核验时只能处理通知中的任务');
  const task=typeof taskId==='string' && store.getTask(taskId);
  if (!task || scope && scope!==task.waveId) deny('请指定权限范围内的任务，执行中仅限本目标');
  const {waveId}=task;
  const current=()=>store.getTask(task.taskId)!;
  const interrupted=()=>store.listExecutionIntents({taskId:task.taskId,status:'needs_reconciliation'});
  const describe=()=>{
    const t=current(), control=store.goalControl(waveId);
    const attempt=store.listAttempts(t.taskId).at(-1);
    const jobs=org.jobs.refresh(t.taskId);
    const activity=store.activity.get(t.taskId);
    const now=store.now(), tools=activity?.tools?.running??[];
    const wave=store.getWave(waveId)!;
    const pending=store.listDependencies({requesterTaskId:t.taskId}).filter(d=>d.stage==='requested');
    return {
      taskId,waveId,member:t.assignee,revision:t.revision,status:t.status,...org.taskPhase(t),
      goalPaused:control.paused,userPaused:userPaused(store,t),
      ...pauseInfo(store,t),cancelled:wave.cancelledByUser || t.status==='cancelled',
      modelHold:org.models.holds.find(h=>h.agentId===t.assignee && h.waveId===waveId)?.reason,
      coordination:coordinationSummary(store,t),lastActivityAt:activity?.at??attempt?.endedAt??attempt?.startedAt,
      quietAfterMs:store.quietAfterMs(t.taskId,jobs),activeToolsCount:activity?.tools?.count??0,
      oldestToolElapsedMs:tools.length?Math.max(0,now-Math.min(...tools.map(tool=>tool.startedAt))):null,
      activeTools:tools.map(({label,startedAt})=>({label,elapsedMs:Math.max(0,now-startedAt)})),
      attempt:attempt && {attemptId:attempt.attemptId,status:attempt.status},
      waitingFor:[...new Set(pending.map(d=>d.targetTaskId).filter(Boolean))],
      pendingAnswers:store.listUserInputs({taskId:t.taskId,status:'pending'}).length,
      interrupted:interrupted().map(i=>({attemptId:i.attemptId,evidence:i.stopEvidence})),
      jobs:jobDiagnostics(jobs.filter(j=>j.status!=='exited' || j.attemptId===attempt?.attemptId),now),
    };
  };
  if (action==='status') return describe();
  if (action!=='recover' && action!=='stop_job' && action!=='cancel') deny('支持 status、pause、resume、recover、stop_job 或 cancel');
  if (action!=='stop_job' && jobId!==undefined) deny('只有 stop_job 接受 jobId');
  const request={actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'chief.task',payload:args};
  const previous=store.lookupIdempotentCommand<{taskId:string;action:string;requested:boolean;revision:number}>(request);
  if (previous.found) return {...previous.result,task:describe()};
  if (revision!==task.revision) conflict('STALE_TASK','请先用 status 核对任务，再传当前 revision');
  const wave=store.getWave(waveId)!;
  const control=store.goalControl(waveId);
  if (live?.taskId===taskId || control.paused || userPaused(store,task) || wave.cancelledByUser ||
      ['cancelled','succeeded','partial_success','failed'].includes(wave.status) ||
      (action!=='cancel' && task.status==='paused') ||
      ['cancelled','succeeded','failed','timed_out','awaiting_human'].includes(task.status))
    deny('不能操作自身、暂停、已结束或等待用户答复的任务');
  const pending=interrupted();
  const attemptId=task.status==='running' ? store.listAttempts(task.taskId).at(-1)?.attemptId : undefined;
  const recheckJobs=action==='recover' && attemptId && !pending.length &&
    taskJobs(store,task.taskId).some(j=>!j.external && j.pid && j.status==='unknown' &&
      j.attemptId===attemptId);
  if (action==='recover' && !recheckJobs && !pending.length && !['ready','waiting_dependency'].includes(task.status))
    deny('只能核验中断执行或重新调度可执行和等待依赖的任务，运行中的任务可发 message');
  const receipt=store.executeIdempotentCommand({...request,handler:()=>{
    if (action==='cancel') {
      // Retire one superseded assignment. This route must never signal a
      // process, release unverified work or consume a pending human answer.
      if (!task.helper || task.status!=='paused' || pauseInfo(store,task)?.pausedBy!=='chief' ||
          org.hasLiveTask(task.taskId) ||
          store.listAttempts(task.taskId).some(a=>['running','cancelling','needs_reconciliation'].includes(a.status)) ||
          store.listExecutionIntents({taskId:task.taskId}).some(i=>['pending_dispatch','dispatched','needs_reconciliation'].includes(i.status)) ||
          store.listDirectoryLocks().some(l=>l.taskId===taskId) ||
          store.listUserInputs({taskId:task.taskId,status:'pending'}).length ||
          org.jobs.refresh(task.taskId).some(j=>j.status!=='exited'))
        deny('只能取消 Chief 单独暂停且已核实停止、没有待答问题的子任务');
      org.cancelTask(request.actorKey,'chief-cancel:'+commandId,task.taskId);
      store.onAfterCommit(()=>{
        // Committed cancellation has now reevaluated the parent's waits.
        const summary=org.waveTracker.evaluateWaveSummary(waveId);
        if (summary.status==='running') org.continueGoal(waveId,control.revision);
      });
    } else if (action==='stop_job') {
      const job=org.jobs.refresh(task.taskId).find(j=>j.id===jobId && j.revision===revision);
      if (!attemptId || !job || job.attemptId!==attemptId)
        deny('请指定本次执行正在运行的本地 jobId');
      if (!org.jobs.stopLocal(job).requested) return {taskId,action,requested:false,revision};
    } else if (recheckJobs) {
      // A live task may only refresh its job records. Never dispatch a second attempt.
      org.jobs.refresh(task.taskId,attemptId);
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
