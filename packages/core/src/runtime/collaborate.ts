import { formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import { conflict, deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { workerSelections, requireModel, requestedReviewer } from '../org/staffing.js';
import { validName } from '../org/team.js';
import { narrowScope } from './trust.js';
import { findTargetTaskInvalidation } from '../waitgroup/waitgroup-engine.js';

export const sharedBoard = (task: StoredTask) => 'wave:' + task.waveId + ':' + task.projectId;

function names(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.some(x => typeof x !== 'string' || !x.trim()))
    invalid('INVALID_ARGUMENT', '请选择成员或任务');
  return [...new Set<string>(input)];
}

// The board owns the text and revision. Only changed sections cross the tool boundary on writes.
function share(store: WorkspaceStateStore, task: StoredTask, actor: AgentPrincipal, args: Record<string, unknown>) {
  const scopeId = sharedBoard(task);
  if (!args.itemId && !args.patch) return {items: store.listBoardIndex(scopeId)};
  const itemId = validName(String(args.itemId ?? ''), 'item');
  const item = store.getBoardItem(scopeId, itemId);
  if (args.patch === undefined) return required(item, 'Board item', itemId);
  if (!args.patch || typeof args.patch !== 'object' || Array.isArray(args.patch) || !Number.isSafeInteger(args.revision))
    invalid('INVALID_PATCH', '提交改动时传入当前 revision 和需要修改的字段，新建时 revision 为 0');
  const content = Object.assign(Object.create(null), item?.content);
  for (const [key, value] of Object.entries(args.patch)) {
    if (value === null) delete content[key];
    else content[key] = value;
  }
  const result = store.upsertBoardItem({scopeId, itemId, content, expectedRevision: Number(args.revision),
    updatedBy: formatAgentActorKey(actor.agentId)});
  if (!result.ok) conflict('BOARD_REVISION_CONFLICT', '共享内容已更新，请先读取第 ' + result.actualRevision + ' 版');
  return {itemId, revision: result.record.revision, changed: Object.keys(args.patch)};
}

export function collaborate(org: AgoraOrchestrator, caller: AgentPrincipal, commandId: string, args: Record<string, unknown>) {
  const { store, policyGate } = org;
  const actor = policyGate.assertPrincipalActive(caller);
  const active = org.getActiveExecutionContextForAgent(actor.agentId);
  const parent = active && store.getTask(active.taskId);
  if (!active || !parent || parent.status !== 'running' || parent.assignee !== actor.agentId ||
      store.getSetting('consult:' + parent.taskId) || store.getSetting('formalReview:' + parent.taskId))
    deny('Collaboration requires an active project task');
  const {projectId, waveId, taskId} = parent;
  const project = required(store.getProject(projectId), 'Project', projectId);
  const wave = required(store.getWave(waveId), 'Wave', waveId);
  if (project.status !== 'active' || (parent.projectEpoch ?? 1) !== (project.epoch ?? 1) ||
      wave.cancelledByUser || store.getSetting<string[]>('org.frozen')?.includes(projectId))
    deny('Project or goal is not active');
  const action = String(args.action);
  if (action === 'share' && args.patch === undefined) return share(store, parent, actor, args);
  const actorKey = formatAgentActorKey(actor.agentId);
  function wait(tasks: StoredTask[]) {
    org.waitGroupEngine.requestInternalDependencies(actor, commandId + ':wait', {
      taskId, originTurnId: active!.turnId, quorum: { mode: 'all', threshold: tasks.length },
      items: tasks.map(t => ({targetTaskId: t.taskId, handlerAgentId: t.assignee})),
    });
    // A background task may have completed before its caller decided to wait.
    for (const t of tasks) if (t.status === 'succeeded') org.waitGroupEngine.onTargetTaskSucceeded(t.taskId);
    return {taskIds: tasks.map(t => t.taskId), wait: '请结束本轮，结果到齐后自动继续。'};
  }
  const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'collaborate',
    payload: { ...args, attemptId: active.attemptId }, handler: () => {
      if (action === 'share') return share(store, parent, actor, args);
      if (action === 'wait') {
        const tasks = names(args.taskIds).map(id => {
          const t = required(store.getTask(id), 'Task', id);
          if (t.helper?.parent !== taskId || t.waveId !== waveId || t.projectId !== projectId)
            deny('只能等待本任务发出的请求');
          return t;
        });
        if (tasks.every(t => t.status === 'succeeded' && !findTargetTaskInvalidation(store, t.taskId, {requireCompletedArtifact:true}))) {
          return {waiting:false, results:tasks.map(t => {
            const a = store.listArtifacts(t.taskId).at(-1)!;
            return {taskId:t.taskId, versionRef:a.versionRef, evidence:a.evidence};
          })};
        }
        return wait(tasks);
      }
      const agents = names(args.agents ?? [args.agent]).map(name => {
        if (name === 'chief' && action === 'message') return name;
        const id = name.startsWith(projectId + '/') ? name.slice(projectId.length + 1) : name;
        return projectId + '/' + validName(id, 'member');
      });
      if (new Set(agents).size !== agents.length) invalid('DUPLICATE_MEMBER', '成员重复');
      const readOnly = org.isReadOnlyTask(parent);
      if (action === 'spawn') {
        if (readOnly) deny('只读任务不能新增成员');
        if (parent.helper) {
          const active = new Set(store.listPrincipals().filter(p => p.active && p.ownerWaveId === waveId).map(p => p.agentId));
          if (agents.some(id => !active.has(id)) && new Set([...active,...agents]).size > org.config.runtime.concurrency.worker)
            deny('当前目标已有足够的临时成员，请复用或联系发起人');
        }
        const models = workerSelections(agents, args.workerModels, wave.goal, org.models.catalogs);
        org.ensureRequestedWorkers(waveId, policyGate.projectCoordinator(projectId), agents, models, projectId);
        return {agents, temporary: true, members: agents.map(id => requireModel(org, store.getPrincipal(id)!, models[id]))};
      }
      const members = agents.map(id => {
        const member = required(store.getPrincipal(id), 'Member', id);
        if (id === actor.agentId || !member.active || (member.role !== 'chief' && (member.projectId !== projectId ||
            (member.projectEpoch ?? 1) !== (project.epoch ?? 1))) ||
            (member.ownerWaveId && member.ownerWaveId !== waveId)) deny('Choose another active member of this project');
        return member;
      });
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!text) invalid('MISSING_MESSAGE', 'Provide the request text');
      if (action === 'message') {
        for (const m of members) org.sendChannelMessage({ fromActor: actorKey, toAgentId: m.agentId,
          scopeId: m.role === 'chief' ? 'root' : 'project:' + projectId,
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
      if (itemId) required(store.getBoardItem(sharedBoard(parent), itemId), 'Board item', itemId);
      const ancestry = new Set<string>();
      for (let t: StoredTask | null = parent; t;) {
        if (ancestry.has(t.assignee)) deny('检测到协作循环');
        ancestry.add(t.assignee);
        t = t.helper ? store.getTask(t.helper.parent) : null;
      }
      const tasks = members.map(m => {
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
        const task = store.createTask({ waveId, projectId, title: text, acceptanceCriteria: text, targetDir,
          helper: { parent: taskId, action, itemId, background: args.wait === false },
          assignee: m.agentId, acceptor, readOnly: !writable, delivery: reviewer ? 'required' : org.config.projects[projectId]?.review ?? 'auto' });
        if (targetDir) store.setSetting('narrowScope:' + task.taskId, targetDir);
        return task;
      });
      return args.wait === false ? {taskIds: tasks.map(t => t.taskId), waiting:false} : wait(tasks);
    } });
  return { replayed, ...result };
}
