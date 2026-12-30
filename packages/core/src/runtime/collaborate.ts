import { ReportSchema, formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import { RevisionConflictError } from '../errors.js';
import { deny, invalid, required, validName } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { addMembers, assignmentPlan, selectMembers, requestedResource, requireModel, startAssignment, usesRepository } from '../org/staffing.js';
import { delegatedScope, givesOpinion, narrowScope } from './write-scope.js';
import { findTargetTaskInvalidation, visibleResults } from '../waitgroup/waitgroup-engine.js';

import { checkpoint, decideCheckpoint, saveCheckpoint } from './checkpoints.js';
import { isDeepStrictEqual } from 'node:util';
import { currentJob } from './jobs.js';
import { requirement } from './resources.js';

const actions = ['invite','archive','report','pause','job','checkpoint','accept','decline','resume','review','delegate','message','wait','continue','blocked','claim','release','link'];

function names(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.some(x => typeof x !== 'string' || !x.trim()))
    invalid('INVALID_ARGUMENT', '请选择成员或任务');
  return [...new Set<string>(input)];
}

/** The board that the tasks of one goal share. */
export const sharedBoard = (store: WorkspaceStateStore, task: StoredTask) =>
  'wave:' + task.waveId + ':' + (store.getProject(task.projectId)?.rootDir ?? task.projectId);

// The caller chooses and authorizes the board. Both paths use the same atomic write and small receipt.
export function writeBoardItem(store: WorkspaceStateStore, scopeId: string, actor: AgentPrincipal, args: Record<string, unknown>) {
  if (typeof args.itemId !== 'string') invalid('INVALID_ITEM','请提供 itemId');
  const itemId = validName(args.itemId, 'item');
  const {revision, text, content} = args;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
    invalid('INVALID_REVISION','请提供已读 revision，新建时传 0');
  if ((text === undefined) === (content === undefined) || (text !== undefined && typeof text !== 'string'))
    invalid('INVALID_CONTENT','请只传 text 或 content 中的一项');
  const delta = text === undefined ? content : {text};
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) invalid('INVALID_CONTENT','需要对象');
  const old = store.getBoardItem(scopeId,itemId)?.content;
  // `text` replaces the text of an item and keeps its other fields.
  const next = Object.assign(Object.create(null),content === undefined ? old : undefined,delta);
  const result = store.upsertBoardItem({scopeId, itemId, content:next, expectedRevision:revision,
    updatedBy:formatAgentActorKey(actor.agentId)});
  if (!result.ok) throw new RevisionConflictError('board:' + itemId,revision,result.actualRevision);
  const changed = (content === undefined ? Object.keys(delta) : Object.keys({...old,...next}))
    .filter(key => JSON.stringify(old?.[key]) !== JSON.stringify(next[key]));
  return {itemId, revision:result.record.revision, changed};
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
  if (!actions.includes(action)) invalid('INVALID_ACTION','未知协作操作，可用 '+actions.join('、'));
  if (args.followUp!==undefined && !['delegate','review'].includes(action))
    invalid('INVALID_ARGUMENT','followUp 只能用于 delegate 或 review');
  if (args.reviewOf!==undefined && (!active || action!=='review' || args.followUp!==undefined))
    invalid('INVALID_ARGUMENT','reviewOf 仅用于执行中的独立评审，请勿同时使用 followUp');
  if (args.localOnly!==undefined && (!active || action!=='link' || typeof args.localOnly!=='boolean'))
    invalid('INVALID_ARGUMENT','localOnly 仅用于 link 局部复审');
  if (args.evidenceRef!==undefined && (!active || action!=='link'))
    invalid('INVALID_ARGUMENT','请用 link 关联明确通过的交付');
  if(action==='invite' || action==='archive'){
    const chat=actor.role==='chief' && !active && org.inChiefChat;
    if(!chat && (action==='archive' || parent?.status!=='running' || store.getSetting('consult:'+parent.taskId) ||
        store.goalControl(parent.waveId).paused))deny('请在当前任务邀请同事，归档由 Chief 在用户对话中办理');
    return store.executeIdempotentCommand({actorKey,commandId,commandType:'team.'+action,payload:args,handler:()=>{
      const members=selectMembers(org,args);
      if(action==='invite')addMembers(org,parent?.waveId,members);
      else for(const {id} of members)org.archiveMember(id);
      return {members:members.map(m=>m.id)};
    }}).result;
  }
  if (action==='pause') {
    if(active || actor.role!=='chief' || !org.inChiefChat || typeof args.waveId!=='string')
      deny('仅 Chief 可在当前用户对话中记录指定目标的暂停');
    return org.pauseForUser(args.waveId,commandId,args.taskIds===undefined?undefined:names(args.taskIds));
  }
  // A message says something and hands out nothing. Each recipient gets it as its own.
  const send = () => {
    const body = messageText(args);
    const members = selectMembers(org,args).map(m=>required(store.getPrincipal(m.id),'Member',m.id));
    if (args.taskId!==undefined && (members.length!==1 || typeof args.taskId!=='string' || !args.taskId) ||
        args.waveId!==undefined && (typeof args.waveId!=='string'||!args.waveId))invalid('INVALID_TARGET','请明确指定目标与一名任务接收人');
    if (members.some(m=>m.agentId===actor.agentId)) invalid('INVALID_MEMBERS','请选择其他成员');
    const receipts=members.map(m=>{
      const {message}=org.sendChannelMessage({ fromActor:actorKey,toAgentId:m.agentId,
        scopeId:m.role==='chief'?'root':'project:'+m.projectId,body,contact:true,
        waveId:args.waveId as string|undefined,targetTaskId:args.taskId as string|undefined,expectedRecipientGeneration:m.generation,caller:actor });
      return {agent:m.agentId,messageId:message.messageId};
    });
    return { agents:members.map(m=>m.agentId), queued:true,receipts };
  };
  if (!active) {
    if (action!=='message') return startAssignment(org,actor,commandId,args);
    const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'message', payload: args, handler: send });
    return { replayed, ...result };
  }
  const jobCleanup=action==='job' && ['status','stop','receipt'].includes(String(args.jobAction));
  if (!parent || !(parent.status==='running'|| (parent.status==='paused' && parent.prePauseStatus==='running' &&
      (store.getSetting('drainTask:'+parent.taskId) || jobCleanup || ['checkpoint','message','release'].includes(action)))) || parent.assignee !== actor.agentId ||
      (action!=='report' && store.getSetting('consult:' + parent.taskId)))
    deny('Collaboration requires an active project task');
  const {projectId, waveId, taskId} = parent;
  const { rootDir } = store.project;
  if (required(store.getWave(waveId), 'Wave', waveId).cancelledByUser) deny('目标已取消');
  const finishing=checkpoint(store,taskId)?.attemptId===active.attemptId ||
    (store.goalControl(waveId).paused && !store.getSetting('drain:'+waveId) && !['delegate','review'].includes(action));
  if (finishing && !jobCleanup && !['checkpoint','message','release'].includes(action)) deny('正在收尾，只可留言、保存进度或归还已停用的资源');
  const request = requestedResource(args);
  if (request && (action === 'claim' || action === 'release')) {
    // Recheck on replay. An old receipt cannot grant a stale hold.
    return org.changeResource(active.attemptId, request, action);
  }
  const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'collaborate',
    payload: { ...args, attemptId: active.attemptId }, handler: () => {
      if (action==='report') {
        const key='submission:'+active.attemptId;
        if(store.getSetting(key)) deny('本轮已提交成果');
        const report=ReportSchema.parse(args);
        if(report.localPassed && parent.helper?.action!=='review')deny('仅独立复审可以记录局部通过');
        if(report.evidenceRefs?.length && store.getSetting('consult:'+taskId))deny('直接审阅仅可回复指定材料');
        for (const ref of report.evidenceRefs??[]) {
          if(!visibleResults(store,parent,ref).length)deny('只能引用已授权的有效交付');
        }
        store.setSetting(key,{...report,text:messageText(args)});
        store.appendEvent('task.submitted',{waveId,taskId,attemptId:active.attemptId,evidenceRefs:report.evidenceRefs});
        return {taskId,submitted:true};
      }
      if (action==='job') return org.manageJob(active.attemptId,args);
      if (action==='checkpoint') {
        const name=(arg:unknown)=>{
          if (arg===undefined) return;
          if(typeof arg!=='string'||!arg.trim())invalid('INVALID_MEMBER','需要成员编号');
          return store.getPrincipal(arg)?arg:projectId+'/'+arg;
        };
        const point=saveCheckpoint(store,parent,active.attemptId,messageText(args),name(args.agent),name(args.wakeBy));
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
      if (action === 'link') {
        if (actor.role!=='chief') deny('仅 Chief 可关联本目标已有交付');
        const ids=names(args.taskIds);
        if (typeof args.evidenceRef==='string' && args.evidenceRef)
          return org.waveTracker.linkEvidence(actorKey,ids,{evidenceRef:args.evidenceRef,localOnly:args.localOnly===true},messageText(args),taskId);
        if (args.localOnly || args.evidenceRef!==undefined || ids.length!==2) invalid('INVALID_EVIDENCE','请提供 taskIds、evidenceRef 和覆盖依据');
        return org.waveTracker.linkEvidence(actorKey,[ids[0]!],ids[1]!,messageText(args),taskId);
      }
      if (action === 'continue' || action === 'blocked') {
        if (action==='continue' && args.repoWrite!==undefined) {
          if (typeof args.repoWrite!=='boolean'||actor.role!=='chief'||parent.repoWrite===false||!store.getSetting('chiefTask:'+taskId))
            deny('只有具备项目写权限的 Chief 可切换下一轮写锁');
          // The current attempt retains its lease until it has stopped.
          store.updateTask(taskId,{targetDir:args.repoWrite ? rootDir : null});
        }
        const note = messageText(args);
        if (note.length > 2000) invalid('INVALID_ARGUMENT','请简述下一步或需要回答的问题');
        org.setNextTaskStep(active.attemptId, action, note, args.user === true, request);
        return {next:action === 'continue' ? '本轮结束后自动继续。' : parent.helper && args.user !== true ? '本轮结束后先请委派人解答，必要时再询问用户。' : '本轮结束后等待用户回答。'};
      }
      if (action === 'wait') {
        const pending = { waiting:true, next:'本轮结束后等待并接续，无需查询进度。' };
        const group = store.listWaitGroups({taskId,originTurnId:active.turnId,status:'collecting'})[0];
        const joined = new Set(store.listDependencies({requesterTaskId:taskId}).map(d=>d.targetTaskId));
        const ids = args.taskIds === undefined ? store.listTasks({waveId})
          .filter(t=>t.helper?.parent===taskId && t.helper.parentRevision===parent.revision && t.helper.background &&
            !joined.has(t.taskId)).map(t=>t.taskId) : names(args.taskIds);
        if (!ids.length) return group ? pending : {waiting:false,results:[]};
        const tasks = ids.map(id => {
          const t = required(store.getTask(id), 'Task', id);
          if (t.helper?.parent !== taskId || t.waveId !== waveId)
            deny('只能等待本任务发出的请求');
          return t;
        });
        if (tasks.every(t => (!t.required && ['failed','cancelled','timed_out'].includes(t.status)) ||
            (t.status === 'succeeded' && !findTargetTaskInvalidation(store, t.taskId)))) {
          return {waiting:false, results:tasks.map(t => {
            if (t.status !== 'succeeded') return {taskId:t.taskId, status:t.status};
            const a = store.listArtifacts(t.taskId).at(-1)!;
            // Synchronous pickup needs no future wakeup. Keep optional advice detached.
            const long=(a.evidence?.length??0)>1024;
            if (t.required && !long) {
              store.onAfterCommit(()=>org.noteReportRead(active.attemptId,a.artifactId));
              if (!group && t.helper?.background) store.updateTask(t.taskId,{helper:{...t.helper,background:false}});
            }
            const engineSwitch=store.getSetting('engineSwitch:'+t.taskId);
            return {taskId:t.taskId,author:t.assignee,versionRef:a.versionRef,evidenceRef:a.artifactId,
              ...(store.getSetting<boolean>('localPass:'+a.attemptId) && {localPassed:true}),...(engineSwitch!==undefined && {engineSwitch}),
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
        return {agents:[child.assignee],answered:child.taskId};
      }
      if (action !== 'review' && action !== 'delegate') invalid('INVALID_ACTION','未知协作操作');
      const write = action === 'delegate';
      const text = messageText(args);
      const {selected,limits,previous}=assignmentPlan(org,actor,waveId,args,parent);
      const ancestry = new Set<string>();
      for (let t: StoredTask | null = parent; t;) {
        if (ancestry.has(t.assignee)) deny('检测到协作循环');
        ancestry.add(t.assignee);
        t = t.helper ? store.getTask(t.helper.parent) : null;
      }
      if (selected.some(m=>ancestry.has(m.id))) deny('请直接给上游成员留言，避免循环委派');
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
        if (!source || source.waveId!==waveId || store.getSetting('consult:'+source.taskId) || members.some(m=>m.agentId===source.assignee))
          deny('reviewOf 需要本目标内可读的有效交付，评审人必须独立。用 view=results 查看 taskId。');
      }
      const reviewOf = reviewed && {taskId:reviewed.taskId,evidenceRef:reviewed.evidenceRef,author:String(reviewed.author)};
      const prior = !previous && typeof args.followUp==='string' && store.getTask(args.followUp);
      if (!previous && args.followUp!==undefined && (!prior || members.length!==1 || !prior.helper ||
          prior.waveId!==waveId || prior.helper.action!==action ||
          prior.assignee!==members[0]!.agentId || prior.status!=='succeeded' ||
          !(prior.helper.parent===taskId && prior.helper.parentRevision===parent.revision ||
            prior.helper.parent===parent.helper?.followUp && store.getTask(prior.helper.parent)?.assignee===actor.agentId) ||
          findTargetTaskInvalidation(store,prior.taskId)))
        deny('followUp 只能关联自己在本目标派给同一成员的同类有效交付。独立评审请去掉 followUp，传 reviewOf=被审任务编号。');
      const tasks = members.map((m,index) => {
        const repoWrite = usesRepository(focus ? {...limits,scopeDir:undefined}:limits,selected[index]!.repoWrite,
          parent.repoWrite!==false && !(write && opinion));
        const targetDir = write && repoWrite ? delegatedScope(store, actor, parent, m, limits.scopeDir) : null;
        const goal = selected[index]!.text ?? text;
        const interrupted = store.listTasks({waveId,status:'failed'}).filter(t=>
          t.helper?.parent===taskId && !!t.helper.replacement);
        const returned = args.taskIds===undefined ? undefined : interrupted.find(t=>names(args.taskIds).includes(t.taskId));
        if (returned && (returned.helper?.replacement!=='pending' || returned.helper.coverage || interrupted.some(t=>t.helper?.replacement===returned.taskId)))
          deny('已有后续任务或再次中止，不再派发。保留未完成项并向用户说明。');
        // A missing report may be reassigned, and so may work that Codex refused, to a member on another engine.
        const refused = returned?.helper?.refused;
        const reassign = returned?.helper?.missingReport || refused;
        if (refused && requireModel(org,m).engineKind==='codex-app-server')
          deny('Codex 已拒绝这项任务。请选用其他引擎的成员，或在 members 里为新成员写明 adapter');
        if (interrupted.some(t=>t.acceptanceCriteria.trim()===goal.trim() && !(reassign && t===returned)))
          deny('不会重放已中断的请求。仅继续允许的独立工作，保留未完成事项。');
        if (returned && (members.length!==1 || names(args.taskIds).length!==1 || (!reassign && returned.assignee!==m.agentId) ||
            returned.helper!.action!==action))
          deny(reassign ? '改派须由一名成员承担同类交付' : '关联中断任务时，须由原成员单独承担同类交付');
        if (returned && reassign && (
            returned.helper!.focusDir!==focus || returned.helper!.reviewOf?.evidenceRef!==reviewOf?.evidenceRef ||
            (returned.repoWrite===false && repoWrite) || store.getSetting('narrowScope:'+returned.taskId) && returned.targetDir!==targetDir))
          deny('改派须保留原任务的评审材料和写入范围');
        let follow;
        if (prior && prior.helper) {
          const report=store.listArtifacts(prior.taskId).at(-1)!;
          const usage=store.getSetting<import('@agora/protocol').WorkProgress>('usage:task:'+prior.taskId)?.engines;
          const full=Object.values(usage ?? {}).some(u=>u.contextWindowSize && (u.contextUsedTokens??0)>=u.contextWindowSize*0.8);
          const thread=prior.helper.thread ?? prior.taskId;
          // The member goes on in the engine session of its earlier task, as long as nothing sets the two apart.
          const reusable=write && !full && prior.repoWrite!==false && repoWrite && !targetDir && !prior.targetDir &&
            !store.listTasks({waveId}).some(t=>t.helper?.followUp===prior.taskId && t.helper.thread===thread);
          follow={followUp:prior.taskId,contextRef:report.artifactId,...(reusable && {thread})};
        }
        const task = store.createTask({ waveId, projectId, title: goal, acceptanceCriteria: goal, targetDir,
          helper: { parent: taskId, parentRevision: parent.revision, action,
            background: true, ...(focus && {focusDir:focus}), ...(reviewOf && {reviewOf}), ...follow },
          assignee: m.agentId, repoWrite, required:args.required===true || !!returned });
        if (previous) store.setSetting('previousDelivery:'+task.taskId,previous);
        if (returned) store.updateTask(returned.taskId,{helper:{...returned.helper!, replacement:task.taskId}});
        const original=returned || prior || (previous && store.getTask(previous.taskId));
        const inherited=original ? requirement(store,original.taskId) : undefined;
        const device=selected[index]!.resource ?? request ?? inherited;
        if (returned && inherited && !isDeepStrictEqual(inherited,device)) deny('改派须保留原设备需求');
        if (device) store.setSetting('resource:'+task.taskId,device);
        if (returned?.helper?.missingReport) {
          store.setSetting('nextStep:'+task.taskId, '接手任务，核实原结果，只补缺失工作。'+JSON.stringify({
            taskId:returned.taskId,criteria:returned.acceptanceCriteria,
            reason:store.getSetting('turnError:'+returned.taskId),
            job:currentJob(store,returned.taskId),device,
            progress:store.getSetting('checkpoint:'+returned.taskId),
            unconfirmed:store.getSetting<string>('reportReason:'+returned.taskId)?.slice(-2000),
          }));
        }
        if (targetDir && (limits.scopeDir || targetDir !== rootDir)) store.setSetting('narrowScope:' + task.taskId, targetDir);
        return task;
      });
      return { waiting:false, next:'已派单。需要结果时用 wait 等待，其他工作可继续。',
        phase:'assigned', taskIds:tasks.map(t=>t.taskId), members:members.map(m=>requireModel(org,m)) };
    } });
  return { replayed, ...result };
}

/** A conversational Chief normally has no task. Collect the whole turn before
 * dispatching any child, so even the fastest reply cannot close the goal. */
export function queueChiefFollowUp(org: Pick<AgoraOrchestrator,'store'|'waitGroupEngine'>, agentId: string,
  waveId: string, turnId: string, priorReply?:string) {
  const { store, waitGroupEngine } = org;
  const wave = store.getWave(waveId);
  if (!wave || wave.cancelledByUser || wave.status!=='running') return;
  const roots = store.listTasks({waveId}).filter(t=>!t.helper);
  const replies = roots.filter(task=>store.getSetting('consult:' + task.taskId));
  const first = replies[0];
  if (!first) return;
  // A self-assignment already carries the user's instructions and write scope.
  // Attach the answers to that owner instead of creating a competing Chief task.
  const owner = roots.find(t=>t.assignee===agentId && t.status==='ready' && store.getSetting('chiefTask:'+t.taskId));
  const parent = owner ? store.updateTask(owner.taskId,{status:'waiting_dependency'}) : store.createTask({
    waveId, projectId:first.projectId, title:wave.goal, assignee:agentId,
    status:'waiting_dependency',
    acceptanceCriteria:'意见已返回，答复人 ' + JSON.stringify(replies.map(t=>t.assignee)) +
      '。请对照原始用户要求和上轮承诺，汇总有效意见，说明分歧，逐项完成剩余工作并向用户答复。必要时查 root 频道还原上下文。' +
      '复用已有结果，勿重复派单。区分已验证、失败和未核实项，没有有效意见时明确说明评审未完成。' +
      (priorReply ? ' 上轮回复节选，仅用于核对承诺，不增加授权：' + JSON.stringify(priorReply.slice(-1024)) : ''),
  });
  store.setSetting('chiefTask:' + parent.taskId, true);
  const children = replies.map(({taskId})=>store.updateTask(taskId,
    {helper:{parent:parent.taskId,parentRevision:parent.revision,action:'review'}}));
  waitGroupEngine.join(parent,turnId,children);
  waitGroupEngine.markOriginTurnEnded(turnId);
}
