import { randomUUID } from 'node:crypto';
import { formatAgentActorKey, MembersSchema, type AgentPrincipal } from '@agora/protocol';
import { conflict, deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { ModelInput } from './runtime.js';
import { validName } from './team.js';
import { narrowScope } from '../runtime/write-scope.js';
import { catalogChoice } from './model-directory.js';

// Resolve the whole request before creating any member. A bare name identifies
// an existing peer; only an explicit spawn or model selection provisions one.
export function selectMembers(org: AgoraOrchestrator, project: string, args: Record<string,unknown>) {
  if (args.agent !== undefined && args.members !== undefined)
    invalid('INVALID_MEMBERS','请选择单一 agent 或 members 列表');
  const parsed = MembersSchema.safeParse(args.agent === undefined ? args.members : [{id:args.agent}]);
  if (!parsed.success || args.model !== undefined || args.effort !== undefined)
    invalid('INVALID_MEMBERS','指定 agent 或非空 members 数组，成员可指定 id、adapter、model、effort');
  const seen = new Set<string>();
  return parsed.data.map(m => {
    const name = m.id ?? 'helper-' + randomUUID().slice(0,8);
    const parts = name.split('/');
    if (parts.length > 2) invalid('INVALID_MEMBER','成员名应为 项目/成员');
    const projectId = parts.length === 2 ? validName(parts[0]!, 'project') : project;
    const exact = org.store.getPrincipal(name);
    const id = ((name === 'chief' && args.action === 'message') || (exact && exact.projectId===projectId)) ? name :
      projectId + '/' + validName(parts.at(-1)!, 'member');
    if (seen.has(id)) invalid('DUPLICATE_MEMBER','成员重复 ' + id);
    seen.add(id);
    const choice = m.model ? catalogChoice(m.model,org.models.catalogs,m.adapter,m.effort) : m;
    const model = choice.adapter ? {engineKind:choice.adapter, model:choice.model, effort:choice.effort} : undefined;
    return {id, projectId, model, text:m.text};
  });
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

export function consult(org: AgoraOrchestrator, chief: AgentPrincipal, args: {
  waveId:string; projectId:string; agentId:string; text:string; model?:ModelInput; itemId?:string; summarize?:boolean; required?:boolean;
}) {
  if (chief.role !== 'chief') invalid('CHIEF_ONLY','仅 Chief 可直接邀请审阅者');
  const {store} = org;
  const {waveId,projectId:id,agentId,model} = args;
  required(store.getWave(waveId),'Wave',waveId);
  const pm = org.policyGate.projectCoordinator(id);
  if (!agentId.startsWith(id + '/') || store.getProject(id)?.status !== 'active')
    conflict('PROJECT_INACTIVE','请选择活跃项目内的审阅者');
  org.ensureRequestedWorkers(waveId, pm, [agentId], model ? {[agentId]:model} : {}, id);
  const reviewer = requireModel(org, store.getPrincipal(agentId)!, model);
  const task = store.createTask({ waveId, projectId: id, assignee: agentId, acceptor: chief.agentId,
    title: args.text, acceptanceCriteria: args.text, readOnly: true, required:args.required,
    delivery: 'auto' });
  // Copy just the explicitly selected revision. The reviewer cannot enumerate the council.
  const item = args.itemId ? required(store.getBoardItem('council', String(args.itemId)), 'Board item', String(args.itemId)) : null;
  store.setSetting('consult:' + task.taskId, { reviewer, summarize:args.summarize, item: item && {
    itemId: item.itemId, revision: item.revision, content: item.content,
  } });
  store.appendEvent('org.review_requested', { waveId, taskId: task.taskId, ...reviewer, itemId: item?.itemId, revision: item?.revision });
  return { task, reviewer };
}

/** Start the first assignment of a conversation or a coordinator turn.
 * The model uses the same action and recipient shape as a running task. */
export function startAssignment(org: AgoraOrchestrator, actor: AgentPrincipal, commandId:string, args:Record<string,unknown>) {
  const {store,policyGate} = org;
  const action = args.action;
  if (actor.role==='worker' || !['ask','review','delegate'].includes(String(action)) ||
      (action!=='delegate' && actor.role!=='chief')) deny('当前成员需要在执行任务中协作');
  const text = typeof args.text==='string' ? args.text.trim() : '';
  if (!text) invalid('MISSING_MESSAGE','请提供 text');
  const id = String(args.projectId ?? actor.projectId ?? '');
  const projects = store.listProjects('active');
  const root = store.getSetting<string>('root');
  const project = id || (projects.length===1 || projects.every(p=>p.rootDir===root) ? projects[0]?.projectId ?? '' : '');
  if (args.required!==undefined && typeof args.required!=='boolean') invalid('INVALID_REQUIRED','required 应为布尔值');
  if (args.worktree !== undefined && typeof args.worktree !== 'boolean') invalid('INVALID_SCOPE','worktree 应为布尔值');
  const {replayed,result} = store.executeIdempotentCommand({
    actorKey:formatAgentActorKey(actor.agentId),commandId,commandType:'collaborate.start',payload:args,
    handler:()=>{
      const waveId = org.delegationWave(actor,args.waveId);
      const wave=required(store.getWave(waveId),'Wave',waveId);
      if (wave.cancelledByUser || wave.status!=='running') deny('当前目标不可派单');
      if (action==='delegate' && args.agent===actor.agentId && actor.role==='chief') {
        const target = project ? store.getProject(project) : projects.find(p=>p.rootDir===root);
        if (!org.userConversationActive || !root || target?.status!=='active' || target.rootDir!==root ||
            !actor.fileScope.projectRoots.includes(root) || store.getSetting('readOnly.wave:'+waveId) ||
            args.members || args.team || args.scopeDir || args.targetDir || args.worktree || args.readOnly || args.model)
          deny('请指定有写权限的项目成员');
        const task=store.createTask({waveId,projectId:target.projectId,assignee:actor.agentId,
          title:wave.goal,acceptanceCriteria:text,acceptor:target.pmAgentId??actor.agentId,targetDir:root,delivery:'auto'});
        store.setSetting('chiefTask:'+task.taskId,true);
        return {taskIds:[task.taskId],members:[requireModel(org,actor)]};
      }
      const selected = selectMembers(org,project,args);
      for (const m of selected) {
        if (!m.projectId || (id && m.projectId!==id) || store.getProject(m.projectId)?.status!=='active' ||
            (actor.projectId && actor.projectId!==m.projectId)) deny('请选择获准的活跃项目成员');
      }
      if (action!=='delegate') {
        if (args.targetDir || args.scopeDir || args.worktree || args.readOnly===false || args.fix || args.team)
          deny('直接咨询只能只读');
        if (selected.some(m=>m.projectId!==selected[0]!.projectId))
          deny('一次直接审阅请选同一项目，跨项目可在任务中直接询问');
        const reviews = selected.map(m=>consult(org,actor,{waveId,projectId:m.projectId,agentId:m.id,model:m.model,
          text:m.text ?? text,itemId:args.itemId===undefined?undefined:validName(String(args.itemId),'item'),summarize:action==='review',required:args.required!==false}));
        return {taskIds:reviews.map(r=>r.task.taskId),members:reviews.map(r=>r.reviewer)};
      }
      if (selected.length > 1 && args.team)
        invalid('INVALID_ASSIGNMENT','指定随行成员时，请选一名负责人');
      const assignments = selected.map(member => {
        const {id:assignee,projectId,model} = member;
        const goal = member.text ?? text;
        const team = args.team===undefined ? [] : selectMembers(org,projectId,{members:args.team});
        if (team.some(m=>m.projectId!==projectId)) deny('增员仅限目标项目');
        if (model) team.push(member);
        if (team.length) org.ensureRequestedWorkers(waveId,policyGate.projectCoordinator(projectId),
          team.map(m=>m.id),Object.fromEntries(team.filter(m=>m.model).map(m=>[m.id,m.model!])),projectId);
        const target = store.getPrincipal(assignee);
        const entry = store.getProject(projectId)!;
        if (!target?.active || target.role==='chief' || target.projectId!==projectId ||
            (target.ownerWaveId && target.ownerWaveId!==waveId) || (target.projectEpoch??1)!==(entry.epoch??1))
          deny('执行人必须是当前项目和目标的活跃成员');
        const readOnly = args.readOnly===true || !!store.getSetting('readOnly.wave:'+waveId);
        if (args.worktree && (args.scopeDir || args.targetDir || readOnly)) deny('独立副本不能与目录限制或只读同时指定');
        if (args.scopeDir && (target.role!=='worker' || args.targetDir || readOnly)) deny('scopeDir 仅用于可写 Worker');
        const targetDir = args.scopeDir ? narrowScope(target.fileScope.writableRoots,String(args.scopeDir)) :
          typeof args.targetDir==='string' ? args.targetDir : null;
        if (targetDir && !args.scopeDir && !target.fileScope.writableRoots.includes(targetDir)) deny('目标目录不属于执行人');
        if (args.acceptor !== undefined && args.acceptor !== actor.agentId)
          deny('协作默认自动交付，不能另行指定验收人');
        const acceptor = target.role==='pm' ? policyGate.validatePmTask(target,{
          projectId,targetDir,acceptor:actor.role==='chief'?actor.agentId:undefined,
        }) : actor.agentId;
        if (acceptor===assignee || args.acceptor===assignee) deny('执行人不能自行验收');
        const criteria=String(args.acceptanceCriteria??goal);
        const task=store.createTask({waveId,projectId,title:goal,assignee,acceptor,acceptanceCriteria:criteria,
          readOnly,delivery:'auto',required:args.required!==false,targetDir});
        if (args.scopeDir) store.setSetting('narrowScope:'+task.taskId,targetDir);
        return {task,member:requireModel(org,target,model)};
      });
      const tasks = assignments.map(a=>a.task);
      org.parallel.allocate(tasks,args.worktree);
      return {taskIds:tasks.map(t=>t.taskId), members:assignments.map(a=>a.member)};
    }});
  return {replayed,...result};
}
