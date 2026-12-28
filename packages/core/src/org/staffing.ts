import { randomUUID } from 'node:crypto';
import { formatAgentActorKey, ResourceSchema, MembersSchema, type AgentPrincipal } from '@agora/protocol';
import { conflict, deny, invalid, required, validName } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { ModelInput } from './runtime.js';
import { narrowScope } from '../runtime/write-scope.js';
import { catalogChoice } from './model-directory.js';

export function requestedResource(args: Record<string,unknown>) {
  if (args.resource === undefined && args.access === undefined && !['claim','release'].includes(String(args.action))) return;
  const parsed = ResourceSchema.safeParse({name:args.resource, access:args.access});
  if (!parsed.success || !['delegate','continue','claim','release'].includes(String(args.action)))
    invalid('INVALID_RESOURCE','请使用 1–64 字的资源别名和 shared 或 exclusive，仅在 delegate、continue、claim 或 release 时指定');
  return {...parsed.data,name:parsed.data.name.normalize('NFC')};
}

// Validate the entire recipient list before the assignment creates temporary members.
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
    const model = choice.adapter ? {engineKind:choice.adapter, model:choice.model, effort:choice.effort} : undefined;
    return {id, model, text:m.text, repoWrite:m.repoWrite};
  });
}

/** Members join a goal when they are first asked, and leave with it. Checks the whole list before anybody joins. */
export function addMembers(org: AgoraOrchestrator, waveId: string, members: readonly { readonly id: string; readonly model?: ModelInput }[]) {
  const { store } = org;
  const { projectId, rootDir } = store.project;
  const missing = members.filter(({id, model}) => {
    const current = store.getPrincipal(id);
    if (!current || (!current.active && current.tenure === 'ephemeral')) return true;
    if (current.role !== 'worker' || !current.active) conflict('WORKER_ID_CONFLICT', '成员名 ' + id + ' 已被占用或停用，请换一个名称');
    if (current.tenure === 'ephemeral' && current.ownerWaveId !== waveId) conflict('WORKER_BUSY', '临时成员已绑定其他目标 ' + id);
    if (model) requireModel(org, current, model);
    return false;
  });
  if (!missing.length) return;
  const wave = required(store.getWave(waveId), 'Wave', waveId);
  if (wave.status !== 'running' || wave.cancelledByUser) conflict('WAVE_INACTIVE', '目标已结束，不能再加入成员');
  store.transaction(() => {
    for (const { id: agentId, model } of missing) {
      const member: AgentPrincipal = {
        workspaceId: store.workspaceId, agentId, role: 'worker', projectId, generation: (store.getPrincipal(agentId)?.generation ?? 0) + 1,
        tenure: 'ephemeral', ownerWaveId: waveId, allowedScopes: ['project:' + projectId],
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
  if (!write && args.scopeDir !== undefined) deny('使用独立临时目录的任务不能指定写入目录');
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
  if (actor.role!=='chief' || (action!=='review' && action!=='delegate')) deny('当前成员需要在执行任务中协作');
  const text = typeof args.text==='string' ? args.text.trim() : '';
  if (!text) invalid('MISSING_MESSAGE','请提供 text');
  const {replayed,result} = store.executeIdempotentCommand({
    actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'collaborate.start',payload:args,
    handler:()=>{
      const waveId = org.delegationWave(actor);
      const wave = required(store.getWave(waveId),'Wave',waveId);
      if (wave.cancelledByUser || wave.status!=='running') deny('当前目标不可派单');
      const {projectId, rootDir} = store.project;
      if (action==='delegate' && args.agent===actor.agentId) {
        // Omitted means coordination with authority to delegate. Explicit
        // false is a user-imposed restriction inherited by all descendants.
        const repoWrite = usesRepository(args);
        if (!org.inChiefChat || args.members || args.scopeDir) deny('自己接手时只传 text、resource 和 repoWrite');
        const task=store.createTask({waveId,projectId,assignee:actor.agentId,
          title:wave.goal,acceptanceCriteria:text,repoWrite,targetDir:args.repoWrite===true ? rootDir : null});
        store.setSetting('chiefTask:'+task.taskId,true);
        if (resource) store.setSetting('resource:'+task.taskId,resource);
        return {taskIds:[task.taskId],members:[requireModel(org,actor)]};
      }
      const selected = selectMembers(org,args);
      const focus = args.scopeDir===undefined ? undefined : narrowScope([rootDir],String(args.scopeDir));
      addMembers(org,waveId,selected);
      const members = selected.map(m=>requireModel(org,store.getPrincipal(m.id)!,m.model));
      if (action==='review') {
        const tasks = selected.map((m,i)=>{
          const goal = (m.text ?? text) + (focus ? '\n关注目录 '+JSON.stringify(focus)+'。' : '');
          // Chief goes on with what there is, also when an answer fails.
          const {taskId} = store.createTask({waveId,projectId,assignee:m.id,title:goal,acceptanceCriteria:goal,
            repoWrite:usesRepository({...args,scopeDir:undefined},m.repoWrite),required:false});
          store.setSetting('consult:'+taskId,{reviewer:members[i]});
          store.appendEvent('org.review_requested',{waveId,taskId,...members[i]});
          return taskId;
        });
        return {taskIds:tasks,members};
      }
      const tasks = selected.map(m=>{
        const goal = m.text ?? text;
        const {taskId} = store.createTask({waveId,projectId,title:goal,assignee:m.id,acceptanceCriteria:goal,
          repoWrite:usesRepository(args,m.repoWrite),targetDir:focus ?? null});
        if (resource) store.setSetting('resource:'+taskId,resource);
        if (focus) store.setSetting('narrowScope:'+taskId,focus);
        return taskId;
      });
      return {taskIds:tasks,members};
    }});
  return {replayed,phase:'assigned',...result};
}
