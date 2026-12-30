import { randomUUID } from 'node:crypto';
import { formatAgentActorKey, MembersSchema, type AgentPrincipal } from '@agora/protocol';
import { conflict, deny, invalid, required, validName } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { ModelInput } from './runtime.js';
import { narrowScope } from '../runtime/write-scope.js';
import { visibleResults } from '../waitgroup/waitgroup-engine.js';
import type { PreviousDelivery } from '../store/dependencies.js';
import type { StoredTask } from '../store/records.js';
import { catalogChoice } from './model-directory.js';

import { requestedResource, requirement } from '../runtime/resources.js';
export { requestedResource };

// Validate the entire recipient list before the assignment creates members.
export function selectMembers(org: AgoraOrchestrator, args: Record<string,unknown>) {
  if (args.agent !== undefined && args.members !== undefined)
    invalid('INVALID_MEMBERS','请选择单一 agent 或 members 列表');
  const parsed = MembersSchema.safeParse(args.agent === undefined ? args.members : [{id:args.agent}]);
  if (!parsed.success) invalid('INVALID_MEMBERS','指定 agent 或非空 members 数组，成员可指定 id、adapter、model、effort、text、repoWrite');
  const prefix = org.store.project.projectId + '/';
  const seen = new Set<string>();
  return parsed.data.map(m => {
    const name = m.id ?? 'helper-' + randomUUID().slice(0,8);
    const known = org.store.getPrincipal(name);
    const id = known ? name : prefix + validName(name.startsWith(prefix) ? name.slice(prefix.length) : name, 'member');
    if (args.action !== 'message' && (known?.role === 'chief' || id.toLowerCase() === prefix + 'chief'))
      deny('请指定 Chief 以外的成员');
    if (seen.has(id)) invalid('DUPLICATE_MEMBER','成员重复 ' + id);
    seen.add(id);
    const choice = m.model ? catalogChoice(m.model,org.models.catalogs,m.adapter,m.effort) : m;
    const model:ModelInput | undefined = choice.adapter ? {engineKind:choice.adapter, model:choice.model, effort:choice.effort} : undefined;
    const resource=requestedResource({...m,action:args.action});
    if (resource && requestedResource(args)) invalid('INVALID_RESOURCE','设备需求请在 members 中分别指定，或使用统一声明');
    return {id, model, text:m.text, repoWrite:m.repoWrite, resource};
  });
}

/** Explicit cross-goal continuation. Never infer identity or permission from a
 * reused display name. Same-goal followUp is checked by the active caller. */
export function assignmentPlan(org:AgoraOrchestrator, actor:AgentPrincipal, waveId:string,
  args:Record<string,unknown>, parent?:StoredTask) {
  const {store}=org;
  const old=typeof args.followUp==='string' ? store.getTask(args.followUp) : null;
  if (args.followUp===undefined || (parent && old?.waveId===waveId))
    return {selected:selectMembers(org,args),limits:args,previous:undefined};
  if (actor.role!=='chief' || (!parent && !org.inChat(actor.agentId)))
    deny('只有 Chief 能接续自己在其他目标的委派');
  if (!old || old.waveId===waveId || old.assignee===actor.agentId || old.projectId!==store.project.projectId ||
      args.taskIds!==undefined)
    deny('跨目标接续需要 Chief 直接委派的有效历史交付');
  const result=visibleResults(store,{chiefId:actor.agentId}).find(r=>r.taskId===old.taskId);
  if (!result) deny('跨目标接续需要 Chief 直接委派的有效历史交付');
  const report=required(store.getArtifact(result.evidenceRef),'Artifact',result.evidenceRef);
  const selected=selectMembers(org,args.agent===undefined && args.members===undefined ? {...args,agent:old.assignee} : args);
  const member=selected[0]!;
  if (selected.length!==1 || member.id!==old.assignee)
    deny('跨目标接续只能交给原成员，省略 agent 可沿用原成员');
  const binding=store.deliveryModel(report.attemptId);
  if (!binding?.engineKind || !org.hasProvider(binding.engineKind) ||
      (binding.engineKind!=='scripted-mock' && !binding.model))
    conflict('MODEL_UNAVAILABLE','旧交付的模型记录缺失或引擎不可用，请明确选择模型重新派单');
  if (member.model) {
    // Normalize aliases (including Gemini's effort suffix) before comparing.
    const principal=required(store.getPrincipal(old.assignee),'Member',old.assignee);
    const requested=org.resolveMemberModel(principal,{...binding,...member.model,effort:member.model.effort??binding.effort});
    if (requested.engineKind!==binding.engineKind || (member.model.model && requested.model!==binding.model) ||
        (member.model.effort && requested.effort!==binding.effort))
      conflict('MODEL_MISMATCH','跨目标接续沿用原模型，换模型请另行派单');
  }
  member.model=binding;
  const limits={...args};
  const wasReview=old.helper?.action==='review';
  if (args.action!==(wasReview?'review':'delegate') && !(wasReview && old.repoWrite===false && args.action==='delegate'))
    deny('跨目标接续需要相同的协作类型，独立评审请另行派单');
  if (old.repoWrite===false) {
    if (args.repoWrite===true || member.repoWrite===true) deny('接续任务不能扩大原任务的仓库写权限');
    limits.repoWrite=false;
  }
  // Resolve both old and new paths against today's checkout. The normal
  // delegation path also intersects this with the current parent's lease.
  if (args.action==='delegate' && old.targetDir && limits.repoWrite!==false &&
      member.repoWrite!==false && parent?.repoWrite!==false) {
    const roots=[store.project.rootDir];
    const original=narrowScope(roots,old.targetDir);
    if (original!==old.targetDir) deny('原写入目录已改变，请重新确认任务范围');
    if (args.scopeDir!==undefined) {
      if (typeof args.scopeDir!=='string') invalid('INVALID_SCOPE','需要项目内目录');
      limits.scopeDir=narrowScope([original],narrowScope(roots,args.scopeDir));
    } else limits.scopeDir=original;
  }
  const previous:PreviousDelivery={taskId:old.taskId,evidenceRef:report.artifactId};
  return {selected,limits,previous};
}

/** Members join a goal when they are first asked, and leave with it. Checks the whole list before anybody joins. */
export function addMembers(org: AgoraOrchestrator, waveId: string | undefined, members: readonly { readonly id: string; readonly model?: ModelInput }[]) {
  const { store } = org;
  const { projectId, rootDir } = store.project;
  const missing = members.filter(({id, model}) => {
    const current = store.getPrincipal(id);
    if (!current) return true;
    if (current.role !== 'worker' || !current.active) conflict('WORKER_ID_CONFLICT', '成员名 ' + id + ' 已被占用或停用，请换一个名称');
    if (model) requireModel(org, current, model);
    return false;
  });
  if (!missing.length) return;
  const wave = waveId && required(store.getWave(waveId), 'Wave', waveId);
  if (wave && (wave.status !== 'running' || wave.cancelledByUser)) conflict('WAVE_INACTIVE', '目标已结束，不能再加入成员');
  store.transaction(() => {
    for (const { id: agentId, model } of missing) {
      const member: AgentPrincipal = {
        workspaceId: store.workspaceId, agentId, role: 'worker', projectId, generation: (store.getPrincipal(agentId)?.generation ?? 0) + 1,
        allowedScopes: ['project:' + projectId],
        fileScope: { projectRoots: [rootDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [rootDir] },
      };
      const binding = org.resolveMemberModel(member, model);
      org.registerAgent(member, binding);
      store.appendEvent('org.worker_created', { agentId, projectId, generation: member.generation, model: binding.model, effort: binding.effort,
        engineKind: binding.engineKind, principal: { ...member, active: true } });
    }
  });
}

// A task or member can give up checkout writes, never restore an inherited restriction.
export function usesRepository(args:Record<string,unknown>, member?:boolean, inherited=true) {
  if (args.repoWrite !== undefined && typeof args.repoWrite !== 'boolean')
    invalid('INVALID_SCOPE','repoWrite 应为布尔值');
  if ((!inherited && args.repoWrite === true) || ((!inherited || args.repoWrite === false) && member === true))
    deny('不能扩大上游任务的仓库写权限');
  const write = inherited && args.repoWrite !== false && member !== false;
  if (!write && args.scopeDir !== undefined) deny('使用独立临时目录的任务不能指定写入目录。请保留 repoWrite:false 并省略 scopeDir。');
  return write;
}

export function requireModel(org: AgoraOrchestrator, member: AgentPrincipal, choice?: ModelInput) {
  const binding = org.store.listAgentRuntimeBindings().find(b => b.agentId === member.agentId)?.binding;
  if (!binding) invalid('MISSING_MODEL', '未配置成员模型 ' + member.agentId);
  if (choice) {
    const wanted = org.resolveMemberModel(member, choice);
    if (binding.engineKind !== wanted.engineKind || (choice.model && binding.model !== wanted.model) ||
        (choice.effort && binding.effort !== wanted.effort)) {
      conflict('MODEL_MISMATCH', member.agentId + ' 当前模型与指定值不符，请选择新成员或明确切换模型');
    }
  }
  return { agentId: member.agentId, engineKind: binding.engineKind, model: binding.model, effort: binding.effort };
}

/** Starts the work of a conversation: a task for Chief itself, tasks for members, or opinions that come back to Chief. */
export function startAssignment(org: AgoraOrchestrator, actor: AgentPrincipal, commandId:string, args:Record<string,unknown>) {
  const {store} = org;
  const {action} = args;
  const resource = requestedResource(args);
  const chat = org.chatOf(actor.agentId);
  if ((action!=='review' && action!=='delegate') || !chat) deny('当前成员需要在执行任务中协作');
  // Reading its messages, a member answers and may take work on. Opinions it asks for would have nobody to come back to.
  if (chat.contact && action!=='delegate') deny('读留言时不发起评审：可以派单，或在答复里请发信人发起');
  // Asked by the user, a member takes the work on itself. Handing work out to the team is for Chief.
  const self = args.agent===actor.agentId || (actor.role!=='chief' && args.agent===actor.agentId.split('/').at(-1));
  if (actor.role!=='chief' && (action!=='delegate' || !self)) deny('在对话中只能自己接手：delegate 传 agent='+actor.agentId);
  const text = typeof args.text==='string' ? args.text.trim() : '';
  if (!text) invalid('MISSING_MESSAGE','请提供 text');
  const {replayed,result} = store.executeIdempotentCommand({
    actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'collaborate.start',payload:args,
    handler:()=>{
      const waveId = org.delegationWave(actor, chat.contact && typeof args.waveId==='string' ? args.waveId : undefined);
      const wave = required(store.getWave(waveId),'Wave',waveId);
      if (wave.cancelledByUser || wave.status!=='running') deny('当前目标不可派单');
      const {projectId, rootDir} = store.project;
      if (action==='delegate' && self) {
        // Omitted means coordination with authority to delegate. Explicit
        // false is a user-imposed restriction inherited by all descendants.
        const repoWrite = usesRepository(args);
        if (args.members || args.scopeDir || args.followUp!==undefined) deny('自己接手时只传 text、resource 和 repoWrite');
        // Chief only coordinates unless it asks to write. Any other member writes in the project, under a lock.
        const chief = actor.role==='chief';
        // Work a member takes on for a peer helps the peer's goal. It does not decide the outcome of that goal.
        const lateral = chat.contact && !chief;
        const task=store.createTask({waveId,projectId,assignee:actor.agentId,title:chat.contact ? text : wave.goal,
          acceptanceCriteria:text,repoWrite,targetDir:chief && args.repoWrite===true ? rootDir : null,...(lateral && {required:false})});
        if (chief) store.setSetting('chiefTask:'+task.taskId,true);
        if (chat.contact) store.setSetting('delegatedBy:'+task.taskId,org.messageAuthor(actor.agentId,waveId) ?? actor.agentId);
        if (resource) store.setSetting('resource:'+task.taskId,resource);
        return {taskIds:[task.taskId],members:[requireModel(org,actor)]};
      }
      const {selected,limits,previous}=assignmentPlan(org,actor,waveId,args);
      const focus = limits.scopeDir===undefined ? undefined : narrowScope([rootDir],String(limits.scopeDir));
      addMembers(org,waveId,selected);
      const members = selected.map(m=>requireModel(org,store.getPrincipal(m.id)!,m.model));
      if (action==='review') {
        const tasks = selected.map((m,i)=>{
          const goal = (m.text ?? text) + (focus ? '\n关注目录 '+JSON.stringify(focus)+'。' : '');
          // Chief goes on with what there is, also when an answer fails.
          const {taskId} = store.createTask({waveId,projectId,assignee:m.id,title:goal,acceptanceCriteria:goal,
            repoWrite:usesRepository({...limits,scopeDir:undefined},m.repoWrite),required:false});
          if (previous) store.setSetting('previousDelivery:'+taskId,previous);
          store.setSetting('chatReview:'+taskId,true);
          store.appendEvent('org.review_requested',{waveId,taskId,...members[i]});
          return taskId;
        });
        return {taskIds:tasks,members};
      }
      const tasks = selected.map(m=>{
        const goal = m.text ?? text;
        const {taskId} = store.createTask({waveId,projectId,title:goal,assignee:m.id,acceptanceCriteria:goal,
          repoWrite:usesRepository(limits,m.repoWrite),targetDir:focus ?? null});
        // Chat delegations have no parent task. Keep the actual delegator, who takes over what stops without a delivery.
        store.setSetting('delegatedBy:'+taskId,actor.agentId);
        if (previous) store.setSetting('previousDelivery:'+taskId,previous);
        const device=m.resource??resource??(previous && requirement(store,previous.taskId));
        if (device) store.setSetting('resource:'+taskId,device);
        if (focus) store.setSetting('narrowScope:'+taskId,focus);
        return taskId;
      });
      return {taskIds:tasks,members};
    }});
  // Work taken on while reading messages joins a goal that may have no run of its own any more.
  const waveId=chat.contact && !replayed && result.taskIds[0] ? store.getTask(result.taskIds[0])?.waveId : undefined;
  if (waveId) store.onAfterCommit(()=>{
    org.continueGoal(waveId,store.goalControl(waveId).revision);
    org.notifyWaveWakeups();
  });
  return {replayed,phase:'assigned',...result};
}
