import { formatAgentActorKey, type AgentPrincipal } from '@agora/protocol';
import { deny, invalid, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { workerSelections } from '../org/staffing.js';
import { validName } from '../org/team.js';

// Requests and their wait are committed together. The model only names the people and the work.
export function collaborate(org: AgoraOrchestrator, caller: AgentPrincipal, commandId: string, args: Record<string, unknown>) {
  const { store, policyGate } = org;
  const actor = policyGate.assertPrincipalActive(caller);
  const active = org.getActiveExecutionContextForAgent(actor.agentId);
  const parent = active && store.getTask(active.taskId);
  if (!active || !parent || parent.status !== 'running' || parent.assignee !== actor.agentId ||
      store.getSetting('consult:' + parent.taskId) || store.getSetting('formalReview:' + parent.taskId))
    deny('Collaboration requires an active project task');
  const projectId = parent.projectId;
  const project = required(store.getProject(projectId), 'Project', projectId);
  if (project.status !== 'active' || (parent.projectEpoch ?? 1) !== (project.epoch ?? 1))
    deny('Project is not active');
  const action = String(args.action);
  const input = Array.isArray(args.agents) ? args.agents : [args.agent];
  if (!input.length || input.some(a => typeof a !== 'string' || !a)) invalid('INVALID_AGENT', 'Choose one or more project members');
  const agents: string[] = [...new Set<string>(input.map(name => name.includes('/') ? String(name) : projectId + '/' + validName(name, 'member')))];
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if (!text && action !== 'spawn') invalid('MISSING_MESSAGE', 'Provide the request text');
  const actorKey = formatAgentActorKey(actor.agentId);
  const { replayed, result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: 'collaborate',
    payload: { ...args, attemptId: active.attemptId }, handler: () => {
      if (action === 'spawn') {
        if (actor.role === 'worker' || org.isReadOnlyTask(parent)) deny('Only a project coordinator can add members');
        const manager = policyGate.projectCoordinator(projectId);
        const models = workerSelections(agents, args.workerModels, '', org.models.catalogs);
        org.ensureRequestedWorkers(parent.waveId, manager, agents, models, projectId);
        return { agents, temporary: true };
      }
      const members = agents.map(id => {
        const member = required(store.getPrincipal(id), 'Member', id);
        if (id === actor.agentId || member.projectId !== projectId || !member.active ||
            (member.projectEpoch ?? 1) !== (project.epoch ?? 1) ||
            (member.ownerWaveId && member.ownerWaveId !== parent.waveId)) deny('Choose another active member of this project');
        return member;
      });
      if (action === 'tell') {
        for (const target of members) org.sendChannelMessage({ fromActor: actorKey, toAgentId: target.agentId,
          scopeId: 'project:' + projectId,
          body: text, expectedRecipientGeneration: target.generation, caller: actor });
        return { agents, queued: true };
      }
      if (!['ask', 'review', 'delegate'].includes(action)) invalid('INVALID_ACTION', 'Unknown collaboration action');
      if (store.getSetting('helper:' + parent.taskId)) deny('Respond to the requester before opening further branches');
      const readOnly = action !== 'delegate' || org.isReadOnlyTask(parent);
      org.budgetTracker.assertCanSpawnNewWork(parent.waveId);
      const tasks = members.map(m => {
        if (m.role !== 'worker') deny('Choose a project Worker for this request');
        if (!readOnly && actor.role === 'worker' &&
            (parent.targetDir || m.fileScope.writableRoots.some(root => !actor.fileScope.writableRoots.includes(root))))
          deny('Cannot delegate work beyond your write scope');
        const acceptor = policyGate.projectCoordinator(projectId).agentId;
        const task = store.createTask({ waveId: parent.waveId, projectId, title: text, acceptanceCriteria: text,
          assignee: m.agentId, acceptor, readOnly, delivery: org.config.projects[projectId]?.review === 'required' ? 'required' : 'none' });
        store.setSetting('helper:' + task.taskId, { parent: parent.taskId, action });
        return task;
      });
      org.waitGroupEngine.requestInternalDependencies(actor, commandId + ':wait', {
        taskId: parent.taskId, originTurnId: active.turnId, quorum: { mode: 'all', threshold: tasks.length },
        items: tasks.map(t => ({ targetTaskId: t.taskId, handlerAgentId: t.assignee })),
      });
      return { taskIds: tasks.map(t => t.taskId), wait: '已登记等待，请结束本轮。全部结果到齐后自动继续。' };
    } });
  return { replayed, ...result };
}
