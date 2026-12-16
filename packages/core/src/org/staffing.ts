import { randomUUID } from 'node:crypto';
import { ModelChoiceSchema, type AgentPrincipal } from '@agora/protocol';
import { conflict, deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { ModelInput } from './runtime.js';
import { validName } from './team.js';

import { catalogChoice, namedModel as requestedModel } from './model-directory.js';
export { requestedModel };

export function workerSelections(ids: unknown, choices: unknown, goal: string, catalogs: import('@agora/protocol').ModelCatalog[] = []) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id || /\s/.test(id)) ||
      new Set(ids).size !== ids.length) invalid('INVALID_WORKER_REQUEST', '请提供不重复的成员 ID');
  const overrides: Record<string, ModelInput> = Object.create(null);
  if (choices !== undefined && (!choices || typeof choices !== 'object' || Array.isArray(choices)))
    invalid('INVALID_MODEL_MAP', 'workerModels 必须按成员 ID 指定');
  for (const [name, raw] of Object.entries(choices ?? {})) {
    const found = ids.filter(id => id === name || id.split('/').at(-1) === name || name.split('/').at(-1) === id);
    if (found.length !== 1 || overrides[found[0]]) invalid('INVALID_MODEL_MAP', 'workerModels 的成员 ID 不对应或重复 ' + name);
    const supplied = ModelChoiceSchema.strict().parse(raw);
    const { adapter, model, effort } = supplied.model && catalogs.length
      ? catalogChoice(supplied.model, catalogs, supplied.adapter, supplied.effort) : supplied;
    overrides[found[0]] = { engineKind: adapter, model, effort };
  }
  const direct = requestedModel(goal, catalogs);
  if (ids.length === 1 && direct) {
    const id = ids[0]!;
    const chosen = overrides[id];
    if (chosen && (chosen.engineKind !== direct.engineKind || (chosen.model && chosen.model !== direct.model) ||
        (chosen.effort && direct.effort && chosen.effort !== direct.effort)))
      invalid('REQUESTED_MODEL_CONFLICT', '派单参数与用户明确指定的 ' + direct.model + ' ' + (direct.effort ?? '') + ' 不符');
    overrides[id] = { ...direct, effort: direct.effort ?? chosen?.effort };
  }
  return overrides;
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

/** The same independent reviewer rules apply to project routing and to direct collaboration. */
export function requestedReviewer(org: AgoraOrchestrator, author: AgentPrincipal, waveId: string,
  peer?: string, acceptor?: string) {
  const id = peer ? (peer.includes('/') ? peer : author.projectId + '/' + peer) : acceptor;
  if (!id) return;
  const reviewer = org.store.getPrincipal(id);
  if (peer && (author.role !== 'worker' || reviewer?.role !== 'worker' || (acceptor && acceptor !== id)))
    deny('直接互审需要指定同项目作者和唯一验收人');
  if (!reviewer?.active || reviewer.agentId === author.agentId ||
      (reviewer.role !== 'chief' && (reviewer.projectId !== author.projectId ||
        (reviewer.projectEpoch ?? 1) !== (author.projectEpoch ?? 1))) ||
      (reviewer.ownerWaveId && reviewer.ownerWaveId !== waveId)) deny('验收人必须是当前项目内的其他活跃成员');
  return id;
}

export function consult(org: AgoraOrchestrator, chief: AgentPrincipal, args: Record<string, unknown>) {
  if (chief.role !== 'chief') invalid('CHIEF_ONLY', '仅 Chief 可直接邀请审阅者');
  const { store } = org;
  const waveId = org.delegationWave(chief, args.waveId);
  const wave = required(store.getWave(waveId), 'Wave', waveId);
  const id = String(args.projectId ?? '');
  const pm = org.policyGate.projectCoordinator(id);
  if (store.getProject(id)?.status !== 'active') conflict('PROJECT_INACTIVE', '只能邀请活跃项目的审阅者');
  if (typeof args.title !== 'string' || !args.title.trim() || args.targetDir || args.readOnly === false)
    invalid('INVALID_REVIEW', '直接审阅需提供标题且只允许只读任务');
  const name = String(args.reviewerWorkerId ?? ('reviewer-' + randomUUID().slice(0, 8)));
  const agentId = id + '/' + validName(name.startsWith(id + '/') ? name.slice(id.length + 1) : name, 'reviewer');
  if ((args.model || args.effort) && !args.workerModels)
    throw new Error('请通过 workerModels 按审阅者 ID 指定型号和强度');
  const choices = workerSelections([agentId], args.workerModels, wave.goal, org.models.catalogs);
  org.ensureRequestedWorkers(waveId, pm, [agentId], choices, id);
  const reviewer = requireModel(org, store.getPrincipal(agentId)!, choices[agentId]);
  const task = store.createTask({ waveId, projectId: id, assignee: agentId, acceptor: chief.agentId,
    title: args.title, acceptanceCriteria: String(args.acceptanceCriteria ?? args.title), readOnly: true,
    delivery: store.getSetting('review.wave:' + waveId) === 'required' ? 'required' : org.config.projects[id]?.review ?? 'auto' });
  // Copy just the explicitly selected revision. The reviewer cannot enumerate the council.
  const item = args.itemId ? required(store.getBoardItem('council', String(args.itemId)), 'Board item', String(args.itemId)) : null;
  store.setSetting('consult:' + task.taskId, { reviewer, item: item && {
    itemId: item.itemId, revision: item.revision, content: item.content,
  } });
  store.appendEvent('org.review_requested', { waveId, taskId: task.taskId, ...reviewer, itemId: item?.itemId, revision: item?.revision });
  return { task, reviewer };
}
