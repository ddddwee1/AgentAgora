import { workPlan, recordDelivery } from './work-plan.js';
import { ReportSchema, formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import { deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { addMembers, assignmentPlan, selectMembers, requestedResource, requireModel, startAssignment, usesRepository } from '../org/staffing.js';
import { delegatedScope, givesOpinion, narrowScope } from './write-scope.js';
import { findTargetTaskInvalidation, stopReason, visibleResults, waitsFor } from '../waitgroup/waitgroup-engine.js';

import { checkpoint, decideCheckpoint, dropCheckpoint, saveCheckpoint } from './checkpoints.js';
import { requirement } from './resources.js';
import { REPORT_LIMIT } from './delivery.js';
import { bindChecks, planAcceptance, prepareDeferral, validateChecks } from './acceptance.js';
import { prepareResolution, resolutionAction } from './resolution.js';

/** The longest chain of work handed on. */
const MAX_DEPTH = 8;

const actions = ['delivery','invite','archive','plan','split','associate','reopen','report','pause','job','checkpoint','accept','decline','resume','review','delegate','message','wait','continue','blocked','claim','release'];

function names(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.some(x => typeof x !== 'string' || !x.trim()))
    invalid('INVALID_ARGUMENT', '请选择成员或任务');
  return [...new Set<string>(input)];
}

function memberName(store: WorkspaceStateStore, projectId: string, arg: unknown) {
  if (arg===undefined) return;
  if (typeof arg!=='string'||!arg.trim()) invalid('INVALID_MEMBER','需要成员编号');
  return store.getPrincipal(arg)?arg:projectId+'/'+arg;
}

// Between its turns, in its own session, a member answers an offer or goes on with work that it saved.
function decideOutside(org: AgoraOrchestrator, actor: AgentPrincipal, commandId: string, args: Record<string,unknown>,
    action: 'accept'|'decline'|'resume') {
  const {store}=org;
  if (!org.chatOf(actor.agentId)) deny('当前成员需要在执行任务中协作');
  const ids=names(args.taskIds);
  if (ids.length!==1 || typeof args.checkpointId!=='string') invalid('INVALID_PROGRESS','请提供一个任务编号和 checkpointId');
  const task=required(store.getTask(ids[0]!),'Task',ids[0]!);
  const {result}=store.executeIdempotentCommand({actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'collaborate',payload:args,
    handler:()=>{
      const point=decideCheckpoint(store,actor,task.waveId,task.taskId,args.checkpointId as string,action,messageText(args));
      return {taskId:point.taskId,state:point.state};
    }});
  // The run of the goal picks the task up, or one starts for it.
  org.continueGoal(task.waveId,store.goalControl(task.waveId).revision);
  org.notifyWaveWakeups();
  return result;
}

function prepareCheckpoint(org:AgoraOrchestrator,taskId:string,attemptId:string,stopJobs:unknown) {
  const active=org.jobs.refresh(taskId,attemptId).some(j=>j.attemptId===attemptId &&
    (j.status==='starting' || j.status==='running'));
  if (!active) return;
  if (stopJobs!==true)
    deny('已有后台作业运行，直接结束本轮即可在作业退出后自动接续。只有确定要停止作业并暂停任务时，才用 checkpoint 加 stopJobs:true。');
  org.store.onAfterCommit(()=>org.jobs.stop(attemptId));
}

// While its job runs, a member looks after it from its own session: it looks at the job, stops it, or saves its progress.
function whileJobRuns(org: AgoraOrchestrator, actor: AgentPrincipal, commandId: string, args: Record<string,unknown>, action: 'job'|'checkpoint') {
  const {store}=org;
  const exec=org.chatOf(actor.agentId) ? org.waitingTask(actor.agentId,args.taskId) : undefined;
  if (!exec) deny('任务之外只能处理自己正在等作业的任务，请传 taskId');
  if (action==='job' && !['status','stop','receipt'].includes(String(args.jobAction))) deny('任务之外只能查看、停止作业或登记停止依据');
  const task=required(store.getTask(exec.taskId),'Task',exec.taskId);
  if (task.status!=='running' || task.assignee!==actor.agentId || required(store.getWave(task.waveId),'Wave',task.waveId).cancelledByUser)
    deny('任务已不在执行中');
  const {result}=store.executeIdempotentCommand({actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'collaborate',
    payload:{...args,attemptId:exec.attemptId},handler:()=>{
      if (action==='job') return org.jobs.operate(task,exec,store.project.rootDir,args);
      prepareCheckpoint(org,task.taskId,exec.attemptId,args.stopJobs);
      const point=saveCheckpoint(store,task,exec.attemptId,messageText(args),memberName(store,task.projectId,args.agent),
        memberName(store,task.projectId,args.wakeBy));
      store.appendEvent('wave.control_report',{agentId:'chief',waveId:task.waveId,text:task.assignee+' · 已保存进度，作业停止 · '+point.text.slice(0,300)});
      return {checkpointId:point.id,taskId:task.taskId,waiting:true};
    }});
  return result;
}

export function messageText(args: Record<string,unknown>) {
  if (typeof args.text !== 'string' || !args.text.trim()) invalid('MISSING_MESSAGE','请提供非空 text');
  return args.text.trim();
}

export function collaborate(org: AgoraOrchestrator, caller: AgentPrincipal, commandId: string, args: Record<string, unknown>) {
  const { store, policyGate } = org;
  const actor = policyGate.assertPrincipalActive(caller);
  const actorKey = formatAgentActorKey(actor.agentId);
  const active = org.getActiveExecutionContextForAgent(actor.agentId);
  const parent = active && store.getTask(active.taskId);
  const action = String(args.action);
  if(args.resolution!==undefined && (action!=='blocked'||args.user!==true||args.defer!==undefined || !active))deny('历史决定只能用 blocked 加 user:true 单独申请');
  const historical=['split','associate','reopen'].includes(action);
  if(historical && (!active||actor.role!=='chief'))deny('请由 Chief 在收尾任务内核对历史来源');
  if ((action==='plan' && !active) || (args.criteria!==undefined && action!=='plan') ||
    (args.checkIds!==undefined && (!active || !['delegate','review'].includes(action))) ||
    (args.checks!==undefined && action!=='report') || (args.defer!==undefined && (action!=='blocked'||args.user!==true)))
    invalid('INVALID_ARGUMENT','在执行中的根任务用 plan 约定清单，派单用 checkIds，报告用 checks，申请延期用 blocked 加 user:true');
  if (args.stopJobs!==undefined && (action!=='checkpoint' || typeof args.stopJobs!=='boolean'))
    invalid('INVALID_ARGUMENT','stopJobs 仅用于 checkpoint，值须为 true 或 false');
  if (!actions.includes(action)) invalid('INVALID_ACTION','未知协作操作，可用 '+actions.join('、'));
  if (args.mode!==undefined && (action!=='wait' || args.mode!=='any'))
    invalid('INVALID_ARGUMENT','wait 只支持 any，省略 mode 即可');
  if (args.followUp!==undefined && !['delegate','review'].includes(action))
    invalid('INVALID_ARGUMENT','followUp 只能用于 delegate 或 review');
  if (args.reviewOf!==undefined && (!active || action!=='review' || args.followUp!==undefined))
    invalid('INVALID_ARGUMENT','reviewOf 仅用于执行中的独立评审，请勿同时使用 followUp');
  if(action==='delivery') return recordDelivery(org,actor,commandId,parent,args);
  if (args.stopAfter!==undefined && (action!=='delegate' || active)) invalid('INVALID_ARGUMENT','交付终点仅在创建目标或 delivery 时指定');
  if(action==='invite' || action==='archive'){
    const chat=actor.role==='chief' && !active && org.inChat(actor.agentId);
    if(!chat && (action==='archive' || parent?.status!=='running' || store.goalControl(parent.waveId).paused))
      deny('请在当前任务邀请同事，归档由 Chief 在用户对话中办理');
    return store.executeIdempotentCommand({actorKey,commandId,commandType:'team.'+action,payload:args,handler:()=>{
      const members=selectMembers(org,args);
      if(action==='invite')addMembers(org,parent?.waveId,members);
      else for(const {id} of members)org.archiveMember(id);
      return {members:members.map(m=>m.id)};
    }}).result;
  }
  if (action==='pause') {
    // The words of the user that this turn received, in the conversation or in a message, are all that can pause a goal.
    const user=actor.role==='chief' ? org.userAsking(actor.agentId) : undefined;
    if(!user || typeof args.waveId!=='string') deny('仅 Chief 可按本轮收到的用户明确要求暂停指定目标');
    return org.pauseForUser(user.actor,args.waveId,commandId,args.taskIds===undefined?undefined:names(args.taskIds),user.text);
  }
  // A message says something and hands out nothing. Each recipient gets it as its own.
  const send = () => {
    const body = messageText(args);
    const members = selectMembers(org,args).map(m=>required(store.getPrincipal(m.id),'Member',m.id));
    if (args.taskId!==undefined && (members.length!==1 || typeof args.taskId!=='string' || !args.taskId) ||
        args.waveId!==undefined && (typeof args.waveId!=='string'||!args.waveId))invalid('INVALID_TARGET','请明确指定目标与一名任务接收人');
    if (members.some(m=>m.agentId===actor.agentId)) invalid('INVALID_MEMBERS','请选择其他成员');
    const receipts=members.map(m=>{
      // A member reading its inbox can steer a busy peer, but must not wake
      // another idle reader and start an endless exchange.
      const {message,mode}=org.sendChannelMessage({ fromActor:actorKey,toAgentId:m.agentId,
        scopeId:m.role==='chief'?'root':'project:'+m.projectId,body,contact:!org.chatOf(actor.agentId)?.contact,
        waveId:args.waveId as string|undefined,targetTaskId:args.taskId as string|undefined,expectedRecipientGeneration:m.generation,caller:actor });
      if (actor.role==='chief' && typeof args.taskId==='string') {
        const t=store.getTask(args.taskId);
        if(t && workPlan(store,t.waveId)) store.appendEvent('task.decision',{waveId:t.waveId,taskId:t.taskId,agentId:actor.agentId,text:body.slice(0,400)});
      }
      return {agent:m.agentId,messageId:message.messageId,mode};
    });
    return { agents:members.map(m=>m.agentId), queued:receipts.some(r=>r.mode==='queue'),receipts };
  };
  if (!active) {
    if (action==='accept' || action==='decline' || action==='resume') return decideOutside(org,actor,commandId,args,action);
    if (action==='checkpoint' || action==='job') return whileJobRuns(org,actor,commandId,args,action);
    if (action!=='message') return startAssignment(org,actor,commandId,args);
    const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'message', payload: args, handler: send });
    return { replayed, ...result };
  }
  const jobCleanup=action==='job' && ['status','stop','receipt'].includes(String(args.jobAction));
  // Winding down for a pause, a member still leaves word, saves its progress, or hands in work that it has finished.
  const windDown=['checkpoint','message','release','report'];
  if (!parent || !(parent.status==='running'|| (parent.status==='paused' && parent.prePauseStatus==='running' &&
      (store.getSetting('drainTask:'+parent.taskId) || jobCleanup || windDown.includes(action)))) || parent.assignee !== actor.agentId)
    deny('Collaboration requires an active project task');
  const {projectId, waveId, taskId} = parent;
  const { rootDir } = store.project;
  if (required(store.getWave(waveId), 'Wave', waveId).cancelledByUser) deny('目标已取消');
  // Progress saved in this turn is how it ends, unless a report or other progress replaces it.
  const saved=checkpoint(store,taskId)?.attemptId===active.attemptId;
  const finishing=saved || (store.goalControl(waveId).paused && !store.getSetting('drain:'+waveId) && !['delegate','review'].includes(action));
  if (finishing && !jobCleanup && !windDown.includes(action))
    deny(saved ? '本轮已保存进度，结束本轮即可' : '正在收尾，只可留言、保存进度、提交已完成的成果或归还已停用的资源');
  const request = requestedResource(args);
  if (request && (action === 'claim' || action === 'release')) {
    // Recheck on replay. An old receipt cannot grant a stale hold.
    return org.changeResource(active.attemptId, request, action);
  }
  const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'collaborate',
    payload: { ...args, attemptId: active.attemptId }, handler: () => {
      if (action==='plan') return planAcceptance(store,parent,args,messageText(args));
      if(historical) return resolutionAction(store,parent,action,args,messageText(args));
      if (action==='report') {
        // The last word of a turn counts: a report replaces an earlier one, and progress saved in the turn.
        const key='submission:'+active.attemptId;
        const report=ReportSchema.parse(args);
        if(report.checks) validateChecks(store,parent,report.checks);
        for (const ref of report.evidenceRefs??[]) {
          if(!visibleResults(store,parent,ref).length)deny('只能引用已授权的有效交付');
        }
        const body=messageText(args);
        if (body.length>REPORT_LIMIT) invalid('REPORT_TOO_LONG','报告正文超过 '+REPORT_LIMIT+' 字。请把详细内容存为文档（agora_board write），报告里写结论并引用');
        dropCheckpoint(store,parent,active.attemptId);
        store.setSetting(key,{...report,text:body});
        store.appendEvent('task.submitted',{waveId,taskId,attemptId:active.attemptId,evidenceRefs:report.evidenceRefs});
        return {taskId,submitted:true};
      }
      if (action==='job') return org.manageJob(active.attemptId,args);
      if (action==='checkpoint') {
        prepareCheckpoint(org,taskId,active.attemptId,args.stopJobs);
        const point=saveCheckpoint(store,parent,active.attemptId,messageText(args),
          memberName(store,projectId,args.agent),memberName(store,projectId,args.wakeBy));
        if(point.recipient && org.getActiveExecutionContextForAgent(point.recipient)?.waveId===waveId) {
          const invite=point.recipient;
          org.sendChannelMessage({fromActor:actorKey,toAgentId:invite,scopeId:'project:'+projectId,caller:actor,
            body:'请求移交。核对进度，用 accept 或 decline，传 taskIds、checkpointId 和 text。'+
              JSON.stringify({taskIds:[taskId],checkpointId:point.id,progress:point.text,pending:point.pending,criteria:parent.acceptanceCriteria})});
        }
        return {checkpointId:point.id,taskId,waiting:true,next:'进度已保存，请立即结束本轮，无需交付确认。'};
      }
      if (action==='accept'||action==='decline'||action==='resume') {
        const ids=names(args.taskIds);
        if(ids.length!==1 || typeof args.checkpointId!=='string') invalid('INVALID_PROGRESS','请提供一个任务编号和 checkpointId');
        const point=decideCheckpoint(store,actor,waveId,ids[0]!,args.checkpointId,action,messageText(args));
        return {taskId:point.taskId,state:point.state};
      }
      if (action === 'continue' || action === 'blocked') {
        if (action==='continue' && args.repoWrite!==undefined) {
          if (typeof args.repoWrite!=='boolean'||actor.role!=='chief'||parent.repoWrite===false||!store.getSetting('chiefTask:'+taskId))
            deny('只有具备项目写权限的 Chief 可调整下一轮写入权限');
          // The current attempt retains its lease until it has stopped.
          store.updateTask(taskId,{targetDir:args.repoWrite ? rootDir : null});
        }
        const note = messageText(args);
        if (note.length > 2000) invalid('INVALID_ARGUMENT','请简述下一步或需要回答的问题');
        if (action==='blocked' && !args.user && !parent.helper && actor.role!=='chief' && workPlan(store,waveId)) {
          prepareCheckpoint(org,taskId,active.attemptId,false);
          const key='consulted:'+taskId+':'+parent.revision;
          const asked=store.getSetting<string[]>(key)??[];
          if(asked.includes(note)) deny('Chief 已收到这个问题。请沿用答复、换方案或报告缺口，业务输入才用 user:true。');
          const point=saveCheckpoint(store,parent,active.attemptId,note,undefined,'chief');
          store.setSetting(key,[...asked,note]);
          org.sendChannelMessage({fromActor:actorKey,toAgentId:'chief',caller:actor,waveId,scopeId:'root',contact:true,
            body:'请决定技术问题，用 message 指定 agent='+actor.agentId+'、taskId='+taskId+' 回复原任务。'+note});
          return {taskId,checkpointId:point.id,waiting:true,next:'已保存进度并请 Chief 决定，结束本轮。'};
        }
        if(args.defer!==undefined) prepareDeferral(store,parent,active.attemptId,args.defer);
        else store.setSetting('deferDraft:'+active.attemptId,undefined);
        if(args.resolution!==undefined)prepareResolution(store,parent,active.attemptId,args.resolution);
        else store.setSetting('resolutionRequest:ui-step-'+active.attemptId,undefined);
        org.setNextTaskStep(active.attemptId, action, note, args.user === true, request);
        return {next:action === 'continue' ? '本轮结束后自动继续。' : parent.helper && args.user !== true ? '本轮结束后先请委派人解答，必要时再询问用户。' : '本轮结束后等待用户回答。'};
      }
      if (action === 'wait') {
        const pending = {waiting:true,mode:'any',next:'本轮结束后，任一任务有结果就接续一次。其余任务继续运行，需要时再次 wait。'};
        const group = store.listWaitGroups({taskId,originTurnId:active.turnId,status:'collecting'})[0];
        const pickedKey='waitPicked:'+taskId+':'+parent.revision;
        const picked=new Set(store.getSetting<string[]>(pickedKey));
        const ids = args.taskIds === undefined ? org.waitGroupEngine.unjoined(parent,false)
          .filter(t=>!picked.has(t.taskId)).map(t=>t.taskId) : names(args.taskIds);
        if (!ids.length) return group ? pending : {waiting:false,mode:'any',results:[],remainingTaskIds:[]};
        // Any task of the goal can be waited for, only not one that waits for this one.
        const tasks = ids.map(id => {
          const t = required(store.getTask(id), 'Task', id);
          if (t.taskId === taskId || t.waveId !== waveId) deny('只能等待本目标内的其他任务');
          if (waitsFor(store, t, taskId)) deny(t.taskId + ' 也在等待本任务，互相等待不会结束。请改用 message 协调');
          return t;
        });
        const ready = tasks.filter(t => ['failed','cancelled','timed_out'].includes(t.status) ||
          (t.status === 'succeeded' && !findTargetTaskInvalidation(store,t.taskId)));
        if (ready.length) {
          const remainingTaskIds=tasks.filter(t=>!ready.includes(t)).map(t=>t.taskId);
          // A later wait without IDs must not return the same synchronous
          // results forever. An explicit ID can always be read again.
          for (const t of ready) if (t.helper?.parent===taskId) picked.add(t.taskId);
          store.setSetting(pickedKey,[...picked]);
          return {waiting:false,mode:'any',remainingTaskIds,results:ready.map(t => {
            if (t.status !== 'succeeded') return {taskId:t.taskId, status:t.status, reason:stopReason(store,t.taskId)};
            const a = store.listArtifacts(t.taskId).at(-1)!;
            // Synchronous pickup needs no future wakeup. Keep optional advice detached.
            const long=(a.evidence?.length??0)>1024;
            if (t.required && !long && t.helper?.parent === taskId) {
              store.onAfterCommit(()=>org.noteReportRead(active.attemptId,a.artifactId));
              if (!group && t.helper?.background) store.updateTask(t.taskId,{helper:{...t.helper,background:false}});
            }
            return {taskId:t.taskId,author:t.assignee,versionRef:a.versionRef,evidenceRef:a.artifactId,
              ...(store.getSetting<boolean>('implicit:'+a.attemptId) && {implicit:true}),
              assessment:store.getSetting('assessment:'+a.attemptId),...(long ?
                {preview:a.evidence?.slice(0,384)} : {evidence:store.readEvidence(a)})};
          })};
        }
        if (args.taskIds!==undefined) store.setSetting('waitSubset:'+active.turnId,true);
        org.waitGroupEngine.join(parent,active.turnId,tasks);
        return pending;
      }
      if (action === 'message') {
        if (args.taskIds===undefined) return send();
        // The answer to a member that asked its principal for help.
        const [id,...others] = names(args.taskIds);
        const child = store.getTask(id!);
        if (others.length || !child || child.helper?.parent!==taskId || (args.agent!==undefined && args.agent!==child.assignee) ||
            !store.replyToHelper(parent,child,messageText(args))) {
          const open=store.listTasks({waveId}).filter(t=>t.helper?.parent===taskId && t.helper.parentRevision===parent.revision &&
            t.helper.question && (t.status==='waiting_dependency' || (t.status==='paused' && t.prePauseStatus==='waiting_dependency')))
            .slice(0,8).map(t=>({taskId:t.taskId,agent:t.assignee}));
          deny('请仅回复自己尚未解决的求助。可回复 '+JSON.stringify(open)+'。普通留言请使用 message 和 agent，去掉 taskIds。');
        }
        if (workPlan(store,waveId)) store.appendEvent('task.decision',{taskId:child.taskId,waveId,agentId:actor.agentId,text:messageText(args).slice(0,400)});
        return {agents:[child.assignee],answered:child.taskId};
      }
      if (action !== 'review' && action !== 'delegate') invalid('INVALID_ACTION','未知协作操作');
      const write = action === 'delegate';
      const text = messageText(args);
      const {selected,limits,previous}=assignmentPlan(org,actor,waveId,args,parent);
      // Work may go back up the chain, even to whoever handed it out. Only a chain without end is refused.
      let depth = 0;
      for (let t: StoredTask | null = parent; t?.helper; t = store.getTask(t.helper.parent)) depth++;
      if (depth >= MAX_DEPTH) deny('委派链已有 '+MAX_DEPTH+' 层。请用 message 联系相关成员，或在报告里把剩余工作交回委派人');
      // Provision only as part of an actual assignment. The enclosing command
      // rolls back the entire team if any task or binding is invalid.
      addMembers(org,waveId,selected);
      const members = selected.map(m => required(store.getPrincipal(m.id), 'Member', m.id));
      // A reviewer has no lock to share. What it hands out runs in directories of its own.
      const opinion = givesOpinion(store,parent);
      const focus = !write && args.scopeDir!==undefined ? narrowScope([rootDir],String(args.scopeDir)) : undefined;
      const reviewed = args.reviewOf===undefined ? undefined :
        visibleResults(store,parent,undefined,true).find(r=>r.taskId===args.reviewOf);
      if (args.reviewOf!==undefined) {
        const source=reviewed && store.getTask(reviewed.taskId);
        if (!source || source.waveId!==waveId || members.some(m=>m.agentId===source.assignee))
          deny('reviewOf 需要本目标内可读的有效交付，评审人必须独立。用 view=results 查看 taskId。');
      }
      const reviewOf = reviewed && {taskId:reviewed.taskId,evidenceRef:reviewed.evidenceRef,author:String(reviewed.author)};
      // Any valid delivery of the goal can be followed up, by any member, as any kind of work. A review stays independent.
      const prior = !previous && typeof args.followUp==='string' && store.getTask(args.followUp);
      if (!previous && args.followUp!==undefined && (!prior || prior.waveId!==waveId ||
          !visibleResults(store,parent,undefined,true).some(r=>r.taskId===prior.taskId)))
        deny('followUp 需要本目标内可读的有效交付，用 agora_context(view="results") 查看 taskId。');
      if (prior && action==='review' && prior.helper?.action!=='review' && members.some(m=>m.agentId===prior.assignee))
        deny('评审人必须独立于被审作者，接续自己的交付请用 delegate');
      const tasks = members.map((m,index) => {
        const original=prior || (previous && store.getTask(previous.taskId));
        const device=selected[index]!.resource ?? request ?? (original ? requirement(store,original.taskId) : undefined);
        const repoWrite = usesRepository(focus ? {...limits,scopeDir:undefined}:limits,selected[index]!.repoWrite,
          parent.repoWrite!==false && (write ? !opinion : !device));
        const targetDir = write && repoWrite ? delegatedScope(store, actor, parent, m, limits.scopeDir) : null;
        const goal = selected[index]!.text ?? text;
        let follow;
        if (prior) {
          const report=store.listArtifacts(prior.taskId).at(-1)!;
          const usage=store.getSetting<import('@agora/protocol').WorkProgress>('usage:task:'+prior.taskId)?.engines;
          const full=Object.values(usage ?? {}).some(u=>u.contextWindowSize && (u.contextUsedTokens??0)>=u.contextWindowSize*0.8);
          const thread=prior.helper?.thread ?? prior.taskId;
          // The member goes on in the engine session of its earlier task, as long as nothing sets the two apart.
          const reusable=write && !full && m.agentId===prior.assignee && prior.repoWrite!==false && repoWrite && !targetDir && !prior.targetDir &&
            !store.listTasks({waveId}).some(t=>t.helper?.followUp===prior.taskId && t.helper.thread===thread);
          follow={followUp:prior.taskId,contextRef:report.artifactId,...(reusable && {thread})};
        }
        const task = store.createTask({ waveId, projectId, title: goal, acceptanceCriteria: goal, targetDir,
          helper: { parent: taskId, parentRevision: parent.revision, action,
            background: true, ...(focus && {focusDir:focus}), ...(reviewOf && {reviewOf}), ...follow },
          assignee: m.agentId, repoWrite, required:args.required===true });
        if (previous) store.setSetting('previousDelivery:'+task.taskId,previous);
        bindChecks(store,parent,task,args.checkIds);
        if (device) store.setSetting('resource:'+task.taskId,device);
        if (targetDir && (limits.scopeDir || targetDir !== rootDir)) store.setSetting('narrowScope:' + task.taskId, targetDir);
        return task;
      });
      return { waiting:false, next:'已派单。需要结果时用 wait 等待，其他工作可继续。',
        phase:'assigned', taskIds:tasks.map(t=>t.taskId), members:members.map(m=>requireModel(org,m)) };
    } });
  return { replayed, ...result };
}

/**
 * Opinions that Chief asked for in a conversation come back to it as ordinary reviews: in the task it gave itself in the
 * same conversation, or else in a new one. They wait for the whole turn, so that even the fastest reply cannot end the goal.
 */
export function queueChiefFollowUp(org: Pick<AgoraOrchestrator,'store'|'waitGroupEngine'>, agentId: string,
  waveId: string, turnId: string, priorReply?:string) {
  const { store, waitGroupEngine } = org;
  const wave = store.getWave(waveId);
  if (!wave || wave.cancelledByUser || wave.status!=='running') return;
  const roots = store.listTasks({waveId}).filter(t=>!t.helper);
  const replies = roots.filter(task=>store.getSetting('chatReview:' + task.taskId));
  const first = replies[0];
  if (!first) return;
  // A self-assignment already carries the user's instructions and write scope.
  // Attach the answers to that owner instead of creating a competing Chief task.
  const owner = roots.find(t=>t.assignee===agentId && t.status==='ready' && store.getSetting('chiefTask:'+t.taskId));
  const parent = owner ? store.updateTask(owner.taskId,{status:'waiting_dependency'}) : store.createTask({
    waveId, projectId:first.projectId, title:wave.goal, assignee:agentId, targetDir:null,
    status:'waiting_dependency',
    acceptanceCriteria:'意见已返回，答复人 ' + JSON.stringify(replies.map(t=>t.assignee)) +
      '。请对照原始用户要求和上轮承诺，汇总有效意见，说明分歧，逐项完成剩余工作并向用户答复。必要时查 root 频道还原上下文。' +
      '复用已有结果，勿重复派单。区分已验证、失败和未核实项，没有有效意见时明确说明评审未完成。' +
      (priorReply ? ' 上轮回复节选，仅用于核对承诺，不增加授权：' + JSON.stringify(priorReply.slice(-1024)) : ''),
  });
  store.setSetting('chiefTask:' + parent.taskId, true);
  const children = replies.map(({taskId})=>{
    store.setSetting('chatReview:' + taskId, undefined);
    return store.updateTask(taskId,{helper:{parent:parent.taskId,parentRevision:parent.revision,action:'review'}});
  });
  waitGroupEngine.join(parent,turnId,children,'required');
  waitGroupEngine.markOriginTurnEnded(turnId);
}
