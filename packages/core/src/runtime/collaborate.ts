import { formatAgentActorKey, ReviewModeSchema, type AgentPrincipal } from '@agora/protocol';
import { RevisionConflictError } from '../errors.js';
import { deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { selectMembers, requireModel, requestedReviewer, startAssignment } from '../org/staffing.js';
import { validName } from '../org/team.js';
import { narrowScope } from './trust.js';
import { findTargetTaskInvalidation } from '../waitgroup/waitgroup-engine.js';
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
  if (!active) return startAssignment(org,actor,commandId,args);
  if (!parent || parent.status !== 'running' || parent.assignee !== actor.agentId ||
      store.getSetting('consult:' + parent.taskId) || store.getSetting('formalReview:' + parent.taskId))
    deny('Collaboration requires an active project task');
  const {projectId, waveId, taskId} = parent;
  const project = required(store.getProject(projectId), 'Project', projectId);
  const wave = required(store.getWave(waveId), 'Wave', waveId);
  if (project.status !== 'active' || (parent.projectEpoch ?? 1) !== (project.epoch ?? 1) ||
      wave.cancelledByUser || store.getSetting<string[]>('org.frozen')?.includes(projectId))
    deny('Project or goal is not active');
  const action = String(args.action);
  if (!['ask','review','delegate','spawn','message','wait'].includes(action)) invalid('INVALID_ACTION','未知协作操作');
  if (args.scopeId !== undefined || args.team !== undefined || args.targetDir !== undefined ||
      (args.projectId && args.projectId!==projectId)) invalid('INVALID_SCOPE','任务内请用完整成员名指定同伴');
  if (args.readOnly !== undefined && typeof args.readOnly!=='boolean') invalid('INVALID_SCOPE','readOnly 应为布尔值');
  const actorKey = formatAgentActorKey(actor.agentId);
  const pending = { waiting:true, next:'结果会自动送达，本轮简短确认即可。' };
  function wait(tasks: StoredTask[]) {
    org.waitGroupEngine.requestInternalDependencies(actor, commandId + ':wait', {
      taskId, originTurnId: active!.turnId, quorum: { mode: 'all', threshold: tasks.length },
      items: tasks.map(t => ({targetTaskId: t.taskId, handlerAgentId: t.assignee})),
    });
    // A background task may have completed before its caller decided to wait.
    for (const t of tasks) if (t.status === 'succeeded') org.waitGroupEngine.onTargetTaskSucceeded(t.taskId);
    return pending;
  }
  const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'collaborate',
    payload: { ...args, attemptId: active.attemptId }, handler: () => {
      if (action === 'wait') {
        const group = store.listWaitGroups({taskId,originTurnId:active.turnId,status:'collecting'})[0];
        if (group) {
          if (args.taskIds !== undefined) {
            const waiting = new Set(store.listDependencies({waitGroupId:group.waitGroupId}).map(d=>d.targetTaskId));
            if (!names(args.taskIds).every(id=>waiting.has(id))) deny('已在等待其他协作结果');
          }
          return pending;
        }
        const ids = args.taskIds === undefined ? store.listTasks({waveId})
          .filter(t=>t.helper?.parent===taskId && t.helper.background).map(t=>t.taskId) : names(args.taskIds);
        if (!ids.length) return {waiting:false,results:[]};
        const tasks = ids.map(id => {
          const t = required(store.getTask(id), 'Task', id);
          if (t.helper?.parent !== taskId || t.waveId !== waveId)
            deny('只能等待本任务发出的请求');
          return t;
        });
        if (tasks.every(t => (!t.required && ['failed','cancelled','timed_out'].includes(t.status)) ||
            (t.status === 'succeeded' && !findTargetTaskInvalidation(store, t.taskId, {requireCompletedArtifact:true})))) {
          return {waiting:false, results:tasks.map(t => {
            if (t.status !== 'succeeded') return {taskId:t.taskId, status:t.status};
            const a = store.listArtifacts(t.taskId).at(-1)!;
            // A finished background child has no adopted dependency edge yet.
            // Return its authorized answer directly, never an unusable evidenceRef.
            return {taskId:t.taskId,author:t.assignee,versionRef:a.versionRef,
              material:reviewMaterial(store,t,a.attemptId),evidence:store.readEvidence(a)};
          })};
        }
        return wait(tasks);
      }
      const review = action === 'ask' || (action === 'review' && args.fix !== true);
      const selected = selectMembers(org,projectId,args);
      const agents = selected.map(m=>m.id);
      for (const m of selected) {
        if (!m.projectId || m.projectId === projectId) continue;
        if (!policyGate.canContact(projectId,m.projectId)) deny('协作目标不属于当前仓库或已冻结');
        if (!policyGate.sharesCheckout(projectId,m.projectId) &&
            ((!review && action !== 'message') || m.model && !store.getPrincipal(m.id)?.active ||
             args.itemId !== undefined || args.scopeDir !== undefined || args.worktree || args.fix))
          deny('跨仓只可向已有成员发送问题或留言，不能转移看板和写权限');
      }
      const readOnly = org.isReadOnlyTask(parent) || args.readOnly === true;
      const models = Object.fromEntries(selected.filter(m=>m.model).map(m=>[m.id,m.model!]));
      const requested = action === 'spawn' ? agents :
        review || action === 'delegate' ? Object.keys(models).filter(id=>!store.getPrincipal(id)?.active) : [];
      for (const target of new Set(requested.map(id => id.split('/')[0]!))) {
        org.ensureRequestedWorkers(waveId, policyGate.projectCoordinator(target),
          requested.filter(id => id.startsWith(target + '/')), models, target);
      }
      if (action === 'spawn') {
        return {agents, temporary:true, members:agents.map(id => requireModel(org, store.getPrincipal(id)!, models[id]))};
      }
      const members = agents.map(id => {
        const member = required(store.getPrincipal(id), 'Member', id);
        if (id === actor.agentId || !member.active || (member.role !== 'chief' && (!member.projectId || !id.startsWith(member.projectId + '/') ||
            (member.projectEpoch ?? 1) !== (store.getProject(member.projectId)?.epoch ?? 1))) ||
            (member.ownerWaveId && member.ownerWaveId !== waveId)) deny('Choose another active member of this project');
        return member;
      });
      const bindings = members.filter(m => models[m.agentId]).map(m => requireModel(org, m, models[m.agentId]));
      const text = messageText(args);
      if (action === 'message') {
        for (const m of members) org.sendChannelMessage({ fromActor: actorKey, toAgentId: m.agentId,
          scopeId: m.role === 'chief' ? 'root' : 'project:' + m.projectId,
          body: text, expectedRecipientGeneration: m.generation, caller: actor });
        return { agents, queued: true };
      }
      if (action !== 'ask' && action !== 'review' && action !== 'delegate') invalid('INVALID_ACTION', 'Unknown collaboration action');
      if (args.wait !== undefined && typeof args.wait !== 'boolean') invalid('INVALID_WAIT', 'wait 应为布尔值');
      const peer = args.reviewerWorkerId;
      if (peer !== undefined && (action !== 'delegate' || typeof peer !== 'string' || !peer.trim()))
        invalid('INVALID_REVIEWER', '独立验收请在 delegate 时指定 reviewerWorkerId');
      const write = action === 'delegate' || (action === 'review' && args.fix === true);
      if (args.fix === true && (readOnly || action !== 'review')) deny('仅可写任务可邀请协作修复');
      const itemId = args.itemId === undefined ? undefined : validName(String(args.itemId), 'item');
      const itemRevision = itemId ? required(store.getBoardItem(sharedBoard(store, parent), itemId), 'Board item', itemId).revision : undefined;
      if (itemId && args.revision !== undefined && args.revision !== itemRevision)
        throw new RevisionConflictError('board:' + itemId,Number(args.revision),itemRevision!);
      if (args.required !== undefined && typeof args.required !== 'boolean') invalid('INVALID_REQUIRED', 'required 应为布尔值');
      if (args.worktree !== undefined && typeof args.worktree !== 'boolean') invalid('INVALID_WORKTREE','worktree 应为布尔值');
      if (args.worktree && (readOnly || !write || args.scopeDir)) deny('独立副本仅用于整个仓库的可写任务');
      const ancestry = new Set<string>();
      for (let t: StoredTask | null = parent; t;) {
        if (ancestry.has(t.assignee)) deny('检测到协作循环');
        ancestry.add(t.assignee);
        if (write && !readOnly && (t.delivery === 'required' || !t.delivery) && agents.includes(t.acceptor))
          deny('独立验收人不能参与实现。可请其只读评审，或另选执行者');
        t = t.helper ? store.getTask(t.helper.parent) : null;
      }
      const tasks = members.map((m,index) => {
        const projectId = m.projectId!;
        if (ancestry.has(m.agentId)) deny('请直接给上游成员留言，避免循环委派');
        const writable = write && !readOnly;
        let targetDir = null;
        if (writable) {
          if (store.getSetting('autoTree:' + taskId)) deny('不能从隔离副本转派写入');
          const scope = args.scopeDir ?? parent.targetDir;
          if (scope != null) {
            if (typeof scope !== 'string') invalid('INVALID_SCOPE', '需要项目内目录');
            targetDir = narrowScope(m.fileScope.writableRoots, scope);
            if (parent.targetDir) narrowScope([parent.targetDir], targetDir);
          }
          if (actor.role === 'worker' && !targetDir && m.fileScope.writableRoots.some(root => !actor.fileScope.writableRoots.includes(root)))
            deny('Cannot delegate work beyond your write scope');
          if (actor.role === 'worker' && targetDir) narrowScope(actor.fileScope.writableRoots, targetDir);
        }
        const reviewer = requestedReviewer(org, m, waveId, peer);
        const acceptor = reviewer ?? (m.role === 'pm' ? store.listPrincipals().find(p => p.active && p.role === 'chief')!.agentId :
          policyGate.projectCoordinator(projectId).agentId);
        const goal = selected[index]!.text ?? text;
        const task = store.createTask({ waveId, projectId, title: goal, acceptanceCriteria: goal, targetDir,
          required: !!reviewer || (typeof args.required === 'boolean' ? args.required : write),
          helper: { parent: taskId, action, itemId, itemRevision, background: args.wait === false },
          assignee: m.agentId, acceptor, readOnly: !writable,
          delivery: reviewer || ReviewModeSchema.optional().parse(args.review)==='required' ||
            store.getSetting('review.wave:'+waveId)==='required' ? 'required' : org.config.projects[projectId]?.review ?? 'auto' });
        if (!args.worktree && targetDir && (args.scopeDir || targetDir !== store.getProject(projectId)?.rootDir))
          store.setSetting('narrowScope:' + task.taskId, targetDir);
        return task;
      });
      org.parallel.allocate(tasks,args.worktree,taskId);
      const receipt = args.wait === false ? {taskIds: tasks.map(t => t.taskId), waiting:false} : wait(tasks);
      return bindings.length ? { ...receipt, members: bindings } : receipt;
    } });
  return { replayed, ...result };
}

/** A conversational Chief has no task to resume. Join a panel through the same
 * read-only task and dependency path used by in-task collaboration. */
export function queueReviewSummary(org: Pick<AgoraOrchestrator,'store'|'waitGroupEngine'>, agentId: string, waveId: string, turnId: string) {
  const { store, waitGroupEngine } = org;
  const tasks = store.listTasks({waveId});
  const first = tasks[0];
  if (!first || !tasks.every(t => t.projectId === first.projectId &&
      t.acceptor === agentId && store.getSetting('consult:' + t.taskId))) return;
  if (tasks.length === 1 && !store.getSetting<{summarize?: boolean}>('consult:' + first.taskId)?.summarize) return;
  const chief = required(store.getPrincipal(agentId), 'Chief', agentId);
  const project = required(store.getProject(first.projectId), 'Project', first.projectId);
  const reviewers = tasks.map(t => t.assignee);
  const itemIds = new Set<string>();
  const parent = store.createTask({
    waveId, projectId:first.projectId, title:store.getWave(waveId)!.goal, assignee:agentId,
    acceptor:project.pmAgentId ?? agentId, readOnly:true, delivery:'auto', status:'waiting_dependency',
    acceptanceCriteria:'已有首轮独立意见，审阅人 ' + JSON.stringify(reviewers) + '。只与受邀者按要求互审。给出简明建议和当前真正需要决定的事。',
  });
  store.setSetting('chiefTask:' + parent.taskId, true);
  for (const t of tasks) {
    const item = store.getSetting<{item?:{itemId:string;content:Record<string,unknown>}}>('consult:' + t.taskId)?.item;
    if (!item || itemIds.has(item.itemId)) continue;
    store.upsertBoardItem({scopeId:sharedBoard(store,parent), itemId:item.itemId,
      content:item.content, updatedBy:formatAgentActorKey(agentId), expectedRevision:0});
    itemIds.add(item.itemId);
  }
  waitGroupEngine.requestInternalDependencies(chief, 'summarize:' + waveId, {
    taskId:parent.taskId, originTurnId:turnId, quorum:{mode:'all',threshold:tasks.length},
    items:tasks.map(t=>({targetTaskId:t.taskId,handlerAgentId:t.assignee})),
  });
  waitGroupEngine.markOriginTurnEnded(turnId);
}
