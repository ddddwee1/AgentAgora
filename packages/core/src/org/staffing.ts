import { randomUUID } from 'node:crypto';
import { ModelChoiceSchema, type AgentPrincipal } from '@agora/protocol';
import { conflict, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { ModelInput } from './runtime.js';
import { validName } from './team.js';

// A single named reviewer is a hard constraint. Never guess a mapping for multiple models.
export function requestedModel(goal: string): ModelInput | undefined {
  const matches = [...goal.matchAll(/(?:gpt[\s-]*(\d+\.\d+)[\s-]+(astra|sol)|gemini[\s-]*(\d+)[\s-]+(neon|carbon|hydrogen))(?:[\s、,，-]+(?:with\s+)?(ultra|xhigh|max|high|medium|low|none))?(?![\w-])/gi)];
  if (matches.length !== 1 || !/拉起|使用|创建|指派|安排|请用|指定|reviewer|审核|评审|审查|审阅|互审|worker|\b(use|spawn|ask|review)\b/i.test(goal)) return;
  const [, gpt, variant, gemini, family, effort] = matches[0]!;
  return { engineKind: gpt ? 'codex-app-server' : 'agy-acp',
    model: (gpt ? 'gpt-' + gpt + '-' + variant : 'gemini-' + gemini + '-' + family).toLowerCase(),
    effort: effort?.toLowerCase() as ModelInput['effort'] };
}

export function workerSelections(ids: unknown, choices: unknown, goal: string) {
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id || /\s/.test(id)) ||
      new Set(ids).size !== ids.length) invalid('INVALID_WORKER_REQUEST', '请提供不重复的成员 ID');
  const overrides: Record<string, ModelInput> = Object.create(null);
  if (choices !== undefined && (!choices || typeof choices !== 'object' || Array.isArray(choices)))
    invalid('INVALID_MODEL_MAP', 'workerModels 必须按成员 ID 指定');
  for (const [name, raw] of Object.entries(choices ?? {})) {
    const found = ids.filter(id => id === name || id.split('/').at(-1) === name || name.split('/').at(-1) === id);
    if (found.length !== 1 || overrides[found[0]]) invalid('INVALID_MODEL_MAP', 'workerModels 的成员 ID 不对应或重复 ' + name);
    const { adapter, model, effort } = ModelChoiceSchema.strict().parse(raw);
    overrides[found[0]] = { engineKind: adapter, model, effort };
  }
  const direct = requestedModel(goal);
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

export function consult(org: AgoraOrchestrator, chief: AgentPrincipal, args: Record<string, unknown>) {
  if (chief.role !== 'chief') invalid('CHIEF_ONLY', '仅 Chief 可直接邀请审阅者');
  const { store } = org;
  const waveId = org.delegationWave(chief, args.waveId);
  const wave = required(store.getWave(waveId), 'Wave', waveId);
  org.budgetTracker.assertCanSpawnNewWork(waveId);
  const id = String(args.projectId ?? '');
  const pm = org.policyGate.resolveProjectPm(id);
  if (store.getProject(id)?.status !== 'active') conflict('PROJECT_INACTIVE', '只能邀请活跃项目的审阅者');
  if (typeof args.title !== 'string' || !args.title.trim() || args.targetDir || args.readOnly === false)
    invalid('INVALID_REVIEW', '直接审阅需提供标题且只允许只读任务');
  const name = String(args.reviewerWorkerId ?? ('reviewer-' + randomUUID().slice(0, 8)));
  const agentId = id + '/' + validName(name.startsWith(id + '/') ? name.slice(id.length + 1) : name, 'reviewer');
  if ((args.model || args.effort) && !args.workerModels)
    throw new Error('请通过 workerModels 按审阅者 ID 指定型号和强度');
  const choices = workerSelections([agentId], args.workerModels, wave.goal);
  org.ensureRequestedWorkers(waveId, pm, [agentId], choices);
  const reviewer = requireModel(org, store.getPrincipal(agentId)!, choices[agentId]);
  const task = store.createTask({ waveId, projectId: id, assignee: agentId, acceptor: chief.agentId,
    title: args.title, acceptanceCriteria: String(args.acceptanceCriteria ?? args.title), readOnly: true });
  // Copy just the explicitly selected revision. The reviewer cannot enumerate the council.
  const item = args.itemId ? required(store.getBoardItem('council', String(args.itemId)), 'Board item', String(args.itemId)) : null;
  store.setSetting('consult:' + task.taskId, { reviewer, item: item && {
    itemId: item.itemId, revision: item.revision, content: item.content,
  } });
  store.appendEvent('org.review_requested', { waveId, taskId: task.taskId, ...reviewer, itemId: item?.itemId, revision: item?.revision });
  return { task, reviewer };
}
