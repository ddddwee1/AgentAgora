import { formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import { RevisionConflictError } from '../errors.js';
import { deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { selectMembers, requestedResource, requireModel, startAssignment, usesRepository } from '../org/staffing.js';
import { validName } from '../org/team.js';
import { canLeadProject, delegatedScope, narrowScope } from './write-scope.js';
import { findTargetTaskInvalidation, visibleResults } from '../waitgroup/waitgroup-engine.js';
import { reviewMaterial, sharedBoard } from './review-material.js';

function names(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.some(x => typeof x !== 'string' || !x.trim()))
    invalid('INVALID_ARGUMENT', '请选择成员或任务');
  return [...new Set<string>(input)];
}

// The caller chooses and authorizes the board. Both paths use the same atomic write and small receipt.
export function writeBoardItem(store: WorkspaceStateStore, scopeId: string, actor: AgentPrincipal, args: Record<string, unknown>) {
  if (typeof args.itemId !== 'string') invalid('INVALID_ITEM','请提供 itemId');
  const itemId = validName(args.itemId, 'item');
  const {revision, text, patch, content} = args;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
    invalid('INVALID_REVISION','请提供已读 revision，新建时传 0');
  if ([text,patch,content].filter(v=>v !== undefined).length !== 1 ||
      (text !== undefined && typeof text !== 'string'))
    invalid('INVALID_PATCH','请只传 text、patch 或 content 中的一项');
  const delta = text === undefined ? (content ?? patch) : {text};
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) invalid('INVALID_PATCH','需要对象');
  const old = store.getBoardItem(scopeId,itemId)?.content;
  const next = Object.assign(Object.create(null),content === undefined ? old : undefined);
  for (const [key,value] of Object.entries(delta)) {
    if (patch !== undefined && value === null) delete next[key];
    else next[key] = value;
  }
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
  const active = org.getActiveExecutionContextForAgent(actor.agentId);
  const parent = active && store.getTask(active.taskId);
  if (args.action==='reply') {
    if (!active || !Array.isArray(args.taskIds) || args.taskIds.length!==1 || args.scopeId!==undefined)
      invalid('INVALID_ARGUMENT','reply 需要一个待求助的 taskIds，普通留言用 message 和 agent');
    args={...args,action:'message'};
  }
  if (args.reviewOf!==undefined && (!active || args.action!=='review' || args.fix || args.followUp!==undefined))
    invalid('INVALID_ARGUMENT','reviewOf 仅用于执行中的独立只读评审，请勿同时使用 followUp');
  if (args.localOnly!==undefined && (!active || args.action!=='link' || typeof args.localOnly!=='boolean'))
    invalid('INVALID_ARGUMENT','localOnly 仅用于 link 局部复审');
  if (args.review !== undefined || args.reviewerWorkerId !== undefined)
    invalid('INVALID_ACTION','需要同伴评审时直接用 review 发出请求');
  if (args.evidenceRef!==undefined && (!active || args.action!=='link'))
    invalid('INVALID_ARGUMENT','请用 link 关联明确通过的交付');
  if (args.afterWaveId!==undefined && (!active || args.action!=='wait'))
    invalid('INVALID_ARGUMENT','afterWaveId 只能用于执行中的 wait');
  if (!active) return startAssignment(org,actor,commandId,args);
  if (!parent || parent.status !== 'running' || parent.assignee !== actor.agentId ||
      store.getSetting('consult:' + parent.taskId))
    deny('Collaboration requires an active project task');
  const {projectId, waveId, taskId} = parent;
  const project = required(store.getProject(projectId), 'Project', projectId);
  const wave = required(store.getWave(waveId), 'Wave', waveId);
  if (project.status !== 'active' || (parent.projectEpoch ?? 1) !== (project.epoch ?? 1) ||
      wave.cancelledByUser || store.getSetting<string[]>('org.frozen')?.includes(projectId))
    deny('Project or goal is not active');
  const action = String(args.action);
  if (!['ask','review','delegate','message','wait','continue','blocked','adjust','claim','release','link'].includes(action)) invalid('INVALID_ACTION','未知协作操作');
  if (args.scopeId !== undefined || args.team !== undefined || args.targetDir !== undefined ||
      (args.projectId && args.projectId!==projectId)) invalid('INVALID_SCOPE','任务内请用完整成员名指定同伴');
  if (args.readOnly !== undefined && typeof args.readOnly!=='boolean') invalid('INVALID_SCOPE','readOnly 应为布尔值');
  const request = requestedResource(args);
  if (request && (action === 'claim' || action === 'release')) {
    // Recheck on replay. An old receipt cannot grant a stale hold.
    return org.changeResource(active.attemptId, request, action);
  }
  const actorKey = formatAgentActorKey(actor.agentId);
  const pending = { waiting:true, next:'本轮结束后等待并接续，无需查询进度。' };
  function wait(tasks: StoredTask[]) {
    org.waitGroupEngine.join(parent!, active!.turnId, tasks);
    return pending;
  }
  const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'collaborate',
    payload: { ...args, attemptId: active.attemptId }, handler: () => {
      if (action === 'link') {
        if (actor.role!=='chief') deny('仅 Chief 可关联本目标已有交付');
        const ids=names(args.taskIds);
        if (typeof args.evidenceRef==='string' && args.evidenceRef)
          return org.waveTracker.linkEvidence(actorKey,ids,{evidenceRef:args.evidenceRef,localOnly:args.localOnly===true},messageText(args),taskId);
        if (args.localOnly || args.evidenceRef!==undefined || ids.length!==2) invalid('INVALID_EVIDENCE','请提供 taskIds、evidenceRef 和覆盖依据');
        return org.waveTracker.linkEvidence(actorKey,[ids[0]!],ids[1]!,messageText(args),taskId);
      }
      if (action === 'adjust') {
        const ids=names(args.taskIds);
        if (args.pause!==undefined && typeof args.pause!=='boolean') invalid('INVALID_PAUSE','pause 应为布尔值');
        if (args.repoWrite!==undefined && args.repoWrite!==false) deny('已有任务只可收窄写权限');
        if (args.agent!==undefined && (typeof args.agent!=='string'||ids.length!==1)) deny('一次只能改派一个任务');
        for (const id of ids) {
          const t=required(store.getTask(id),'Task',id);
          const helper=t.helper;
          if (!helper || helper.parent!==taskId || helper.parentRevision!==parent.revision || t.waveId!==waveId ||
              !['ready','waiting_dependency','running','paused','awaiting_human'].includes(t.status) ||
              store.getSetting('consult:'+id) || store.getProject(t.projectId)?.status!=='active')
            deny('只能调整本轮自己派出的未完成任务');
          const key=commandId+'-'+id;
          if (args.pause===true && t.status!=='paused') {
            org.waitGroupEngine.pauseTask(actorKey,key,id);
            store.updateTask(id,{helper:{...helper,pausedBy:taskId}});
          }
          if (args.agent || args.scopeDir!==undefined || args.repoWrite===false) {
            if (t.status==='running'||store.getSetting('autoTree:'+id)||store.listAttempts(id).some(a=>
              ['running','cancelling','needs_reconciliation'].includes(a.status))) deny('先让该成员结束当前轮次，保留执行现场');
            if (args.agent) {
              const member=selectMembers(org,t.projectId,args)[0]!;
              const runner=store.getPrincipal(member.id);
              if (!runner?.active || runner.role!=='worker' || runner.projectId!==t.projectId || member.model ||
                  (runner.ownerWaveId && runner.ownerWaveId!==waveId) || store.listAttempts(id).length ||
                  (runner.projectEpoch??1)!==(t.projectEpoch??1)) deny('仅可将未启动任务改派给同项目现有成员');
              for (let ancestor: StoredTask|null=parent;ancestor;ancestor=ancestor.helper?store.getTask(ancestor.helper.parent):null)
                if (ancestor.assignee===member.id) deny('不能改派给上游成员');
              if (t.targetDir) narrowScope(runner.fileScope.writableRoots,t.targetDir);
              store.updateTask(id,{assignee:member.id});
              for (const d of store.listDependencies({targetTaskId:id}))
                store.updateDependency(d.requestId,{handlerAgentId:member.id});
            }
            if (args.scopeDir!==undefined) {
              if (t.readOnly||t.repoWrite===false||args.repoWrite===false) deny('只读任务不能申请写入');
              const runner=store.getPrincipal(store.getTask(id)!.assignee)!;
              const dir=delegatedScope(store,actor,parent,runner,args.scopeDir)!;
              if (t.targetDir) narrowScope([t.targetDir],dir);
              store.setSetting('narrowScope:'+id,dir);
              store.updateTask(id,{targetDir:dir});
            }
            if (args.repoWrite===false) store.restrictToScratch(id);
          }
          if (args.pause===false && t.status==='paused') {
            if (helper.pausedBy!==taskId) deny('用户暂停的任务由用户恢复');
            org.waitGroupEngine.unpauseTask(actorKey,key,id);
            store.updateTask(id,{helper:{...helper,pausedBy:undefined}});
          }
        }
        return {taskIds:ids,adjusted:true};
      }
      if (action === 'continue' || action === 'blocked') {
        if (action==='continue' && args.repoWrite!==undefined) {
          if (typeof args.repoWrite!=='boolean'||actor.role!=='chief'||parent.repoWrite===false||
              org.isReadOnlyTask(parent)||!canLeadProject(actor,project)||!store.getSetting('chiefTask:'+taskId))
            deny('只有具备项目写权限的 Chief 可切换下一轮写锁');
          // The current attempt retains its lease until it has stopped.
          store.updateTask(taskId,{targetDir:args.repoWrite ? project.rootDir : null});
        }
        const note = messageText(args);
        if (note.length > 2000) invalid('INVALID_ARGUMENT','请简述下一步或需要回答的问题');
        org.setNextTaskStep(active.attemptId, action, note, args.user === true, request);
        return {next:action === 'continue' ? '本轮结束后自动继续。' : parent.helper && args.user !== true ? '本轮结束后先请委派人解答，必要时再询问用户。' : '本轮结束后等待用户回答。'};
      }
      if (action === 'wait' && args.afterWaveId !== undefined) {
        const id = args.afterWaveId;
        const waves = store.listWaves().map(w=>w.waveId);
        if (typeof id !== 'string' || !waves.includes(id) || waves.indexOf(id)>=waves.indexOf(waveId) ||
            (actor.role!=='chief' && !store.listTasks({waveId:id,projectId}).some(t=>t.projectEpoch===project.epoch)))
          deny('只能等待本工作区内可见的更早目标');
        if (Object.keys(args).some(k=>!['action','afterWaveId','text','commandId'].includes(k)))
          invalid('INVALID_ARGUMENT','跨目标等待只传 afterWaveId 和下一步 text');
        const note=messageText(args);
        if (note.length>2000) invalid('INVALID_ARGUMENT','下一步最多 2000 字');
        const status=store.getWave(id)!.status;
        if (['succeeded','partial_success','failed','cancelled'].includes(status))
          return {waiting:false, waveId:id,status,next:'前置目标已结束，请核对实际交付。'};
        org.setNextTaskStep(active.attemptId,'continue',note,false,undefined,id);
        return {...pending,afterWaveId:id};
      }
      if (action === 'wait') {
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
              assessment:store.getSetting('assessment:'+a.attemptId),
              material:reviewMaterial(store,t,a.attemptId),...(long ?
                {preview:a.evidence?.slice(0,384)} : {evidence:store.readEvidence(a)})};
          })};
        }
        if (args.taskIds!==undefined) store.setSetting('waitSubset:'+active.turnId,true);
        return wait(tasks);
      }
      const review = action === 'ask' || (action === 'review' && args.fix !== true);
      function invalidReply():never {
        const pending=store.listTasks({waveId}).filter(t=>t.helper?.parent===taskId && t.helper.parentRevision===parent!.revision &&
          t.helper.question && (t.status==='waiting_dependency' || (t.status==='paused' && t.prePauseStatus==='waiting_dependency')))
          .slice(0,8).map(t=>({taskId:t.taskId,agent:t.assignee}));
        deny('请仅回复自己尚未解决的求助。可回复 '+JSON.stringify(pending)+'。普通留言请使用 message 和 agent，去掉 taskIds。');
      }
      if (action==='message' && args.taskIds!==undefined && !args.agent && !args.members) {
        const target=store.getTask(names(args.taskIds)[0]!);
        if (!target || target.helper?.parent!==taskId) invalidReply();
        args={...args,agent:target.assignee};
      }
      const selected = selectMembers(org,projectId,args);
      const agents = selected.map(m=>m.id);
      for (const m of selected) {
        if (!m.projectId || m.projectId === projectId) continue;
        if (!policyGate.canContact(projectId,m.projectId)) deny('协作目标不属于当前仓库或已冻结');
        if (!policyGate.sharesCheckout(projectId,m.projectId) &&
            ((!review && action !== 'message') || !store.getPrincipal(m.id)?.active ||
             args.itemId !== undefined || args.scopeDir !== undefined || args.worktree || args.fix))
          deny('跨仓只可向已有成员发送问题或留言，不能转移看板和写权限');
      }
      const readOnly = org.isReadOnlyTask(parent) || args.readOnly === true;
      const models = Object.fromEntries(selected.filter(m=>m.model).map(m=>[m.id,m.model!]));
      // Provision only as part of an actual assignment. The enclosing command
      // rolls back the entire team if any task, binding or checkout is invalid.
      const requested = action === 'message' ? [] : agents.filter(id=>!store.getPrincipal(id)?.active);
      for (const target of new Set(requested.map(id => id.split('/')[0]!))) {
        org.ensureRequestedWorkers(waveId, policyGate.projectCoordinator(target),
          requested.filter(id => id.startsWith(target + '/')), models, target);
      }
      const members = agents.map(id => {
        const member = required(store.getPrincipal(id), 'Member', id);
        if (id === actor.agentId || !member.active || (member.role !== 'chief' && (!member.projectId || !id.startsWith(member.projectId + '/') ||
            (member.projectEpoch ?? 1) !== (store.getProject(member.projectId)?.epoch ?? 1))) ||
            (member.ownerWaveId && member.ownerWaveId !== waveId)) deny('Choose another active member of this project');
        return member;
      });
      const bindings = members.filter(m => models[m.agentId] || requested.includes(m.agentId))
        .map(m => requireModel(org, m, models[m.agentId]));
      const text = messageText(args);
      if (action === 'message') {
        if (args.taskIds!==undefined) {
          const ids=names(args.taskIds);
          const child=ids.length===1 && store.getTask(ids[0]!);
          if (!child || members.length!==1 || child.assignee!==members[0]!.agentId || !store.replyToHelper(parent,child,text))
            invalidReply();
          return {agents,answered:child.taskId};
        }
        for (const m of members) org.sendChannelMessage({ fromActor: actorKey, toAgentId: m.agentId,
          scopeId: m.role === 'chief' ? 'root' : 'project:' + m.projectId,
          body: text, expectedRecipientGeneration: m.generation, caller: actor });
        return { agents, queued: true };
      }
      if (action !== 'ask' && action !== 'review' && action !== 'delegate') invalid('INVALID_ACTION', 'Unknown collaboration action');
      if (args.wait !== undefined && typeof args.wait !== 'boolean') invalid('INVALID_WAIT', 'wait 应为布尔值');
      const write = action === 'delegate' || (action === 'review' && args.fix === true);
      if (args.fix === true && (readOnly || action !== 'review')) deny('仅可写任务可邀请协作修复');
      const itemId = args.itemId === undefined ? undefined : validName(String(args.itemId), 'item');
      const itemRevision = itemId ? required(store.getBoardItem(sharedBoard(store, parent), itemId), 'Board item', itemId).revision : undefined;
      if (itemId && args.revision !== undefined && args.revision !== itemRevision)
        throw new RevisionConflictError('board:' + itemId,Number(args.revision),itemRevision!);
      if (args.required !== undefined && typeof args.required !== 'boolean') invalid('INVALID_REQUIRED', 'required 应为布尔值');
      if (args.worktree !== undefined && typeof args.worktree !== 'boolean') invalid('INVALID_WORKTREE','worktree 应为布尔值');
      const focused=action==='review' && !write && args.scopeDir!==undefined;
      if (focused && (typeof args.scopeDir!=='string' || members.some(m=>m.projectId!==projectId)))
        deny('只读关注目录必须在本项目内');
      const focus=focused ? narrowScope([project.rootDir],String(args.scopeDir)) : undefined;
      if (!focused && args.scopeDir !== undefined && (readOnly || !write)) deny('scopeDir 仅用于可写委派或只读评审');
      const reviewed=args.reviewOf===undefined ? undefined :
        visibleResults(store,parent,undefined,true).find(r=>r.taskId===args.reviewOf);
      if (args.reviewOf!==undefined) {
        const source=reviewed && store.getTask(reviewed.taskId);
        if (!source || source.waveId!==waveId || source.projectId!==projectId || store.getSetting('consult:'+source.taskId) ||
            members.some(m=>m.projectId!==projectId || m.agentId===source.assignee))
          deny('reviewOf 需要本项目本目标内可读的有效交付，评审人必须独立。用 view=results 查看 taskId。');
      }
      if (args.worktree && (readOnly || !write || args.scopeDir)) deny('独立副本仅用于整个仓库的可写任务');
      // Required work can start immediately. Optional answers are collected by
      // default so they aren't discarded when a short-lived caller finishes.
      const mandatory = typeof args.required === 'boolean' ? args.required : write;
      const background = args.wait === false || (args.wait === undefined && mandatory && action !== 'ask');
      const prior = typeof args.followUp==='string' && store.getTask(args.followUp);
      if (args.followUp!==undefined && (!prior || members.length!==1 || !prior.helper ||
          prior.waveId!==waveId || prior.helper.action!==action || prior.helper.itemId!==itemId ||
          Boolean(prior.readOnly)!==Boolean(!write || readOnly) || (prior.required && !mandatory) ||
          prior.assignee!==members[0]!.agentId || prior.projectId!==members[0]!.projectId ||
          prior.projectEpoch!==(members[0]!.projectEpoch??1) || prior.status!=='succeeded' ||
          !(prior.helper.parent===taskId && prior.helper.parentRevision===parent.revision ||
            prior.helper.parent===parent.helper?.followUp && store.getTask(prior.helper.parent)?.assignee===actor.agentId) ||
          findTargetTaskInvalidation(store,prior.taskId)))
        deny('followUp 只能关联自己在本目标派给同一成员的同类有效交付。独立评审请去掉 followUp，传 reviewOf=被审任务编号。');
      if (args.fresh!==undefined && typeof args.fresh!=='boolean') invalid('INVALID_ARGUMENT','fresh 应为布尔值');
      const ancestry = new Set<string>();
      for (let t: StoredTask | null = parent; t;) {
        if (ancestry.has(t.assignee)) deny('检测到协作循环');
        ancestry.add(t.assignee);
        t = t.helper ? store.getTask(t.helper.parent) : null;
      }
      const tasks = members.map((m,index) => {
        const projectId = m.projectId!;
        if (ancestry.has(m.agentId)) deny('请直接给上游成员留言，避免循环委派');
        const writable = write && !readOnly;
        const repoWrite = usesRepository(focused ? {...args,scopeDir:undefined}:args,selected[index]!.repoWrite,parent.repoWrite!==false);
        const targetDir = writable && repoWrite ? delegatedScope(store, actor, parent, m, args.scopeDir) : null;
        if (args.worktree && targetDir) deny('受限范围不可转派为整个仓库的独立副本');
        const goal = selected[index]!.text ?? text;
        const reviewOf=reviewed && {taskId:reviewed.taskId,evidenceRef:reviewed.evidenceRef,author:String(reviewed.author)};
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
            returned.helper!.action!==action || returned.projectId!==projectId || !(args.required ?? write)))
          deny(reassign ? '改派须由同项目一名成员承担同类必需交付' : '关联中断任务时，须由原成员单独承担同类必需交付');
        if (returned && reassign && (returned.helper!.itemId!==itemId || !!returned.readOnly!==!writable ||
            returned.helper!.focusDir!==focus || returned.helper!.reviewOf?.evidenceRef!==reviewOf?.evidenceRef ||
            (returned.repoWrite===false && repoWrite) || store.getSetting('narrowScope:'+returned.taskId) && returned.targetDir!==targetDir))
          deny('改派须保留原任务的评审材料和写入范围');
        let follow;
        if (prior && prior.helper) {
          const report=store.listArtifacts(prior.taskId).at(-1)!;
          const usage=store.getSetting<import('@agora/protocol').WorkProgress>('usage:task:'+prior.taskId)?.engines;
          const full=Object.values(usage ?? {}).some(u=>u.contextWindowSize && (u.contextUsedTokens??0)>=u.contextWindowSize*0.8);
          const thread=prior.helper.thread ?? prior.taskId;
          const reusable=action==='delegate' && !args.fresh && !full && writable && !prior.readOnly &&
            prior.repoWrite!==false && repoWrite && !targetDir && !prior.targetDir && !args.worktree &&
            !store.getSetting('autoTree:'+prior.taskId) &&
            !store.listTasks({waveId}).some(t=>t.helper?.followUp===prior.taskId && t.helper.thread===thread);
          follow={followUp:prior.taskId,contextRef:report.artifactId,...(reusable && {thread})};
        }
        const task = store.createTask({ waveId, projectId, title: goal, acceptanceCriteria: goal, targetDir,
          required: mandatory,
          helper: { parent: taskId, parentRevision: parent.revision, action, itemId, itemRevision,
            background, batchId: background ? commandId : undefined, ...(focus && {focusDir:focus}), ...(reviewOf && {reviewOf}), ...follow },
          assignee: m.agentId, repoWrite, readOnly: !writable });
        if (returned && task.required)
          store.updateTask(returned.taskId,{helper:{...returned.helper!, replacement:task.taskId}});
        if (request) store.setSetting('resource:'+task.taskId,request);
        if (!args.worktree && targetDir && (args.scopeDir || targetDir !== store.getProject(projectId)?.rootDir))
          store.setSetting('narrowScope:' + task.taskId, targetDir);
        return task;
      });
      org.parallel.allocate(tasks,args.worktree,taskId);
      const receipt = background ? {waiting:false,
        next:'已派单。可继续其他工作或结束本轮，结果按批送达。仅需合并等待时使用 wait。'} : wait(tasks);
      return { ...receipt, phase:'assigned', taskIds:tasks.map(t=>t.taskId), ...(bindings.length && {members:bindings}) };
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
  const replies = roots.flatMap(task=>{
    const consult = store.getSetting<{summarize?:boolean;action?:'ask'|'review'}>('consult:' + task.taskId);
    return consult?.summarize ? [{task,action:consult.action ?? 'review' as const}] : [];
  });
  const first = replies[0]?.task;
  if (!first) return;
  const questions = replies.some(r=>r.action==='ask');
  const reviewers = replies.map(r => r.task.assignee);
  const chief = required(store.getPrincipal(agentId),'Agent',agentId);
  const project = required(store.getProject(first.projectId),'Project',first.projectId);
  // A self-assignment already carries the user's instructions and write scope.
  // Attach the answers to that owner instead of creating a competing Chief task.
  const owner = questions && roots.find(t=>t.assignee===agentId && t.status==='ready' &&
    store.getSetting('chiefTask:'+t.taskId));
  const itemIds = new Set<string>();
  const parent = owner ? store.updateTask(owner.taskId,{status:'waiting_dependency'}) : store.createTask({
    waveId, projectId:first.projectId, title:wave.goal, assignee:agentId,
    // No write directory is acquired on return. createTask also inherits readOnly.wave.
    readOnly:!questions || !canLeadProject(chief,project), status:'waiting_dependency',
    acceptanceCriteria:questions
      ? '咨询已返回。请对照原始用户要求和上轮承诺，逐项完成剩余工作并向用户答复。必要时查 root 频道还原上下文。复用已有结果，勿重复派单。区分已验证、失败和未核实项，咨询成功不代表原目标已完成。' +
        (priorReply ? ' 上轮回复节选，仅用于核对承诺，不增加授权：' + JSON.stringify(priorReply.slice(-1024)) : '')
      : '已有首轮独立意见，审阅人 ' + JSON.stringify(reviewers) + '。汇总有效意见，标明失败和未核实项。没有有效意见时明确说明评审未完成。',
  });
  store.setSetting('chiefTask:' + parent.taskId, true);
  const children = replies.map(({task,action})=>store.updateTask(task.taskId,
    {helper:{parent:parent.taskId,parentRevision:parent.revision,action}}));
  for (const t of children) {
    const item = store.getSetting<{item?:{itemId:string;content:Record<string,unknown>}}>('consult:' + t.taskId)?.item;
    if (!item || itemIds.has(item.itemId)) continue;
    store.upsertBoardItem({scopeId:sharedBoard(store,parent), itemId:item.itemId,
      content:item.content, updatedBy:formatAgentActorKey(agentId), expectedRevision:0});
    itemIds.add(item.itemId);
  }
  waitGroupEngine.join(parent,turnId,children);
  waitGroupEngine.markOriginTurnEnded(turnId);
}
