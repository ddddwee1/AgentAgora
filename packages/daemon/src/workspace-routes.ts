import type {
  ActorKey, DaemonRpcRequest, ApprovalDecision, PersistentWorkspaceEvent, TransientStreamDelta,
} from '@agora/protocol';
import {
  ReviewModeSchema, WorkspaceTrustSchema, InboxReconcileParamsSchema, ModelChoiceSchema, ProductionEngineKindSchema, ReconcileExecuteParamsSchema,
  WorktreeReconcileParamsSchema,
} from '@agora/protocol';
import { randomUUID } from 'node:crypto';
import {
  allowedChecks, catalogChoice, consult, type AgoraOrchestrator, type InboxDeliveryStatus, type WorktreeOperationPhase, UserWorkspace, validName,
  CommonsCoordinator, EntityNotFoundError,
} from '@agora/core';
import { RoleScopedMcpRouter } from '@agora/mcp-server';

type Params = Record<string, unknown>;

function commonsRoute(method: string, p: Params, actor: ActorKey, commons: CommonsCoordinator | null) {
  if (method === 'commons.status') return commons?.getStatus() ?? null;
  if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
  const git = {
    ...(typeof p.remote === 'string' ? { remote: p.remote } : {}),
    ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
  };
  const filter = {
    ...(typeof p.name === 'string' ? { name: p.name } : {}),
    ...(typeof p.onlyEnabled === 'boolean' ? { onlyEnabled: p.onlyEnabled } : {}),
  };
  switch (method) {
    case 'commons.reindex': return commons.rebuildDerivedIndex();
    case 'commons.sync': return commons.sync(git);
    case 'commons.kb_read': return { entry: commons.readKnowledge(String(p.entryId)) };
    case 'commons.kb_search':
      return { entries: commons.searchKnowledge(String(p.query ?? ''), {
        ...(typeof p.includeSuperseded === 'boolean' ? { includeSuperseded: p.includeSuperseded } : {}),
        ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
      }) };
    case 'commons.tools_list': return { tools: commons.listL2Tools(filter), localPolicy: commons.getLocalPolicy() };
    case 'commons.skills_list': return { skills: commons.listL2Skills(filter) };
    case 'commons.tool_rollback': return commons.rollbackLocalTool(String(p.name));
    case 'commons.tool_enable':
    case 'commons.skill_enable': {
      const enable = method === 'commons.tool_enable' ? 'enableLocalTool' : 'enableLocalSkill';
      return commons[enable](String(p.name), String(p.version)).then(policy => ({ policy }));
    }
    case 'commons.tool_revoke':
    case 'commons.skill_revoke': {
      const tool = method === 'commons.tool_revoke';
      const name = String(p.name);
      const version = String(p.version);
      const reason = typeof p.reason === 'string' && p.reason ? p.reason : 'Revoked by operator';
      if (p.global === true) {
        const revoke = tool ? 'revokeGlobalTool' : 'revokeGlobalSkill';
        return commons[revoke]({ name, version, reason, revokedBy: actor, ...git }).then(res => ({ scope: 'global', ...res }));
      }
      const revoke = tool ? 'revokeLocalTool' : 'revokeLocalSkill';
      return commons[revoke](name, version, reason).then(policy => ({ scope: 'local', policy }));
    }
  }
}

export function routeWorkspace(req: DaemonRpcRequest, ws: AgoraOrchestrator, userWorkspace: UserWorkspace,
  actorKey: ActorKey, commandId: string, fallback: CommonsCoordinator | null, router: RoleScopedMcpRouter | undefined,
  sendFrame: (frame: Params) => void, setAttachCleanup: (unsubscribe: () => void) => void): unknown {
  const { params: p, method } = req;
  const { workspaceId, store } = ws;
  if (method.startsWith('commons.')) return commonsRoute(method, p, actorKey, ws.getCommonsCoordinator() ?? fallback);
  const operator = () => {
    const id = typeof p.callerAgentId === 'string' ? p.callerAgentId : 'chief';
    const caller = store.getPrincipal(id) ?? store.listPrincipals().find(a => a.active && (a.role === 'chief' || a.role === 'pm'));
    if (!caller) throw new EntityNotFoundError('Principal', id);
    return caller;
  };
  switch (method) {
    case 'workspace.trust': {
      if (p.level !== undefined) {
        const level = WorkspaceTrustSchema.parse(p.level);
        if (ws.config.runtime.fileIsolationMode === 'strict' && level !== 'strict')
          throw new Error('当前工作区要求严格隔离');
        const members = store.listPrincipals();
        if (members.some(m => ws.isAgentBusy(m.agentId)) || store.listDirectoryLocks().length)
          throw new Error('请在工作区空闲后切换信任设置');
        store.transaction(() => {
          store.setSetting('local.trust', level);
          const scripts = level === 'autonomous' || (level === 'trusted' && p.checks === true)
            ? allowedChecks(store.getSetting<string>('root')!) : undefined;
          store.setSetting('local.checks', scripts);
          for (const m of members) store.clearSessionCheckpoint(workspaceId + ':' + m.agentId);
          store.appendEvent('workspace.trust_changed', { level });
        });
      }
      return { workspaceId, level: store.getSetting('local.trust') ?? 'strict', checks: Object.keys(store.getSetting('local.checks') ?? {}) };
    }
    case 'remote.receipt': return store.remoteReceipt(actorKey, p);
    case 'workspace.consult': return (async () => {
      ws.models.refresh();
      const chief = store.listPrincipals().find(a => a.active && a.role === 'chief');
      if (!chief) throw new EntityNotFoundError('Chief', workspaceId);
      const title = String(p.text ?? '').trim();
      const chosen = p.model ? await (async () => {
        const adapter = p.adapter ? ProductionEngineKindSchema.parse(p.adapter) : undefined;
        const list = adapter ? [adapter] : ProductionEngineKindSchema.options;
        const catalogs = await Promise.all(list.map(id => ws.models.discover(id)));
        const choice = ModelChoiceSchema.parse({adapter: adapter ?? 'codex-app-server', model: p.model, effort: p.effort});
        return catalogChoice(choice.model!, catalogs, adapter, choice.effort);
      })() : undefined;
      if (!title || !p.projectId) throw new Error('请指定项目和审阅要求');
      const { result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: method, payload: p,
        handler: () => {
          const wave = store.createWave({ goal: title, budget: ws.config.runtime.waveBudget });
          const waveId = wave.waveId;
          store.setSetting('readOnly.wave:' + waveId, true);
          store.appendChannelMessage({ scopeId: 'root', fromActor: actorKey, toActor: 'agent:' + chief.agentId,
            body: title, metadata: { waveId } });
          const reviewerWorkerId = String(p.worker ?? 'reviewer-' + randomUUID().slice(0, 8));
          const workerModels = chosen ? { [reviewerWorkerId]: chosen } : undefined;
          const { reviewer } = consult(ws, chief, { waveId, projectId: p.projectId, title, reviewerWorkerId, workerModels, itemId: p.itemId });
          return { waveId, reviewer };
        } });
      return userWorkspace.run(result.waveId).then(summary => ({ ...summary as object, reviewer: result.reviewer }));
    })();
    case 'workspace.submit': {
      ws.models.refresh();
      return userWorkspace.submit(actorKey, commandId, {
        text: String(p.text ?? ''), mode: p.mode === 'chat' || p.mode === 'auto' || p.mode === 'setup' ? p.mode : 'run',
        readOnly: p.readOnly === true, dryRun: p.dryRun === true, applyPreview: p.applyPreview === true,
        projectId: typeof p.projectId === 'string' ? p.projectId : undefined,
        requestedWorkerIds: p.requestedWorkerIds as string[] | undefined,
        worker: typeof p.worker === 'string' ? p.worker : undefined,
        chief: p.chief === true, review: ReviewModeSchema.optional().parse(p.review),
      });
    }
    case 'workspace.message':
      return ws.intervene(actorKey, String(p.agentId), String(p.text ?? ''));
    case 'model.default': {
      if (p.scope === undefined) {
        ws.models.refresh();
        return ws.models.profiles();
      } else {
        const choice = ModelChoiceSchema.parse(p);
        return ws.models.refresh({ scope: p.scope, choice });
      }
    }
    case 'model.catalog': {
      const adapters = p.adapter === undefined ? ProductionEngineKindSchema.options : [ProductionEngineKindSchema.parse(p.adapter)];
      return Promise.all(adapters.map(adapter => ws.models.discover(adapter, p.refresh === true)));
    }
    case 'model.list': {
      ws.models.refresh();
      return ws.models.list();
    }
    case 'model.set': {
      const agentId = String(p.agentId);
      if (p.inherit === true) ws.models.refresh();
      const requested = p.inherit === true ? 'inherit' : typeof p.backup === 'number' ? p.backup : ModelChoiceSchema.parse(p);
      const { result } = store.executeIdempotentCommand({
        actorKey, commandId, commandType: 'model.set', payload: { agentId, requested },
        handler: () => ws.models.select(agentId, requested),
      });
      return result;
    }
    case 'org.reorg':
      return ws.evolution.handle(String(p.action), p, actorKey);
    case 'org.create_project':
    case 'org.update_project':
    case 'org.create_worker':
    case 'org.update_worker': {
      const projectId = validName(String(p.projectId ?? ''), 'project');
      const agentId = String(p.agentId ?? '');
      const chief = store.listPrincipals().find(a => a.active && a.role === 'chief');
      if (!chief) throw new EntityNotFoundError('Chief', workspaceId);
      const org = ws.topologyManager;
      const { result } = store.executeIdempotentCommand({ actorKey, commandId, commandType: method, payload: p,
        handler: () => {
          if (method === 'org.create_project') {
            if (!p.rootDir) throw new Error('Missing project directory');
            return org.createProject(chief, commandId, { projectId, rootDir: String(p.rootDir), name: String(p.name ?? projectId) });
          }
          if (method === 'org.update_project') {
            const status = p.status;
            if (status !== 'active' && status !== 'archived' && status !== 'paused') throw new Error('Invalid project status');
            return org.setProjectStatus(chief, commandId, { projectId, status });
          }
          if (p.promote && store.getPrincipal(agentId)?.projectId === projectId) {
            return ws.team.promote(chief, agentId, {
              persistRuntimeModel: p.persistRuntimeModel === true,
              pinRuntimeModel: p.pinRuntimeModel === true,
            });
          }
          const pm = ws.policyGate.projectCoordinator(projectId);
          if (method === 'org.create_worker') {
            if (!agentId || /\s/.test(agentId) || store.getPrincipal(agentId)) throw new Error('Choose a distinct Worker ID without spaces');
            return org.createWorker(pm, commandId, { agentId, projectId });
          }
          return org.setWorkerActive(pm, commandId, { agentId, projectId, active: p.active === true, retire: p.retire === true });
        },
      });
      return result;
    }
    case 'delivery.changes':
      return ws.worktreeManager.changes(String(p.projectId));
    case 'delivery.commit': {
      return ws.worktreeManager.commit(String(p.projectId), Array.isArray(p.files) ? p.files : [],
        String(p.message ?? ''), actorKey);
    }
    case 'workspace.status': {
      const status = ws.scheduler.getStatusSnapshot(store);
      return { workspaceId, daemonEpoch: store.daemonEpoch, status };
    }

    case 'workspace.snapshot':
      return ws.buildWorkspaceSnapshot(p.view === 'tui' ? 'refresh' : undefined);

    case 'workspace.events_page': {
      const afterSeq = typeof p.afterSeq === 'number' ? p.afterSeq : 0;
      const upToSeq = typeof p.upToSeq === 'number' ? p.upToSeq : store.getLatestWorkspaceSeq();
      const limit = typeof p.limit === 'number' ? p.limit : 500;
      return store.listEventsPage(afterSeq, upToSeq, limit);
    }

    case 'workspace.attach': {
      const fromSeq = typeof p.fromSeq === 'number' ? p.fromSeq : undefined;
      const handlers = p.subscribe === false ? undefined : {
        onPersistentEvent: (event: PersistentWorkspaceEvent) => sendFrame({ notification: 'workspace.event', event }),
        ...(p.includeTransientDeltas !== false && {
          onTransientDelta: (delta: TransientStreamDelta) => sendFrame({ notification: 'workspace.delta', delta }),
        }),
      };
      const { snapshot, missedEvents, unsubscribe } = ws.attach(fromSeq, handlers, p.view === 'tui' ? 'tui' : undefined);
      if (handlers) setAttachCleanup(unsubscribe);
      return { snapshot, missedEvents };
    }

    case 'wave.summary': {
      const waveId = String(p.waveId);
      return ws.budgetTracker.evaluateWaveSummary(waveId);
    }

    case 'wave.run': {
      const waveId = String(p.waveId);
      if (p.requestedWorkerIds !== undefined) {
        const projectId = String(p.projectId ?? '');
        if (!projectId || !store.listTasks({ waveId, projectId }).length) {
          throw new EntityNotFoundError('WaveProject', projectId);
        }
        ws.ensureRequestedWorkers(waveId, ws.policyGate.projectCoordinator(projectId), p.requestedWorkerIds, {}, projectId);
      }
      return userWorkspace.run(waveId);
    }

    case 'wave.cancel': {
      const waveId = String(p.waveId);
      const res = ws.cancelWave(actorKey, commandId, waveId);
      if (p.wait === false) return res;
      return ws.waitForWaveCancellation(waveId).then(summary => ({ replayed: res.replayed, summary }));
    }

    case 'task.report': {
      const id = String(p.taskId);
      const task = store.getTask(id);
      if (!task) throw new EntityNotFoundError('Task', id);
      const latest = store.listArtifacts(id).at(-1);
      if (!latest) throw new Error('此任务尚无交付');
      return {report: {taskId: id, assignee: task.assignee, version: latest.versionRef, verdict: latest.verdict,
        evidence: latest.evidence, review: latest.verdictNote}};
    }
    case 'task.retry': {
      const taskId = String(p.taskId);
      const receipt = store.executeIdempotentCommand({
        actorKey, commandId, commandType: 'task.retry', payload: { taskId },
        handler: () => {
          const task = store.getTask(taskId);
          if (!task || !ws.budgetTracker.evaluateWaveSummary(task.waveId).missingDeliveries?.includes(taskId)) {
            throw new Error('Only a finished attempt with a missing deliverable may be retried here');
          }
          ws.budgetTracker.assertCanSpawnNewWork(task.waveId);
          return store.updateTask(taskId, { status: 'ready', bumpRevision: true });
        },
      });
      return receipt.result;
    }
    case 'task.pause':
      return ws.waitGroupEngine.pauseTask(actorKey, commandId, String(p.taskId));

    case 'task.unpause':
      return ws.waitGroupEngine.unpauseTask(actorKey, commandId, String(p.taskId));

    case 'task.cancel':
      return ws.cancelTask(actorKey, commandId, String(p.taskId));

    case 'approval.decide': {
      return ws.decideApproval(actorKey, commandId, {
        approvalId: String(p.approvalId),
        decision: p.decision as ApprovalDecision,
      });
    }

    case 'user_input.answer': {
      return ws.answerUserInput(actorKey, commandId, {
        inputId: String(p.inputId),
        answers: (p.answers as Record<string, string[]>) ?? {},
      });
    }

    case 'reconcile.execute': {
      const parsed = ReconcileExecuteParamsSchema.parse(p);
      return ws.reconciliationManager.reconcileAsync(actorKey, commandId, parsed);
    }

    case 'inbox.list': {
      const deliveries = ws.listInboxDeliveries({
        ...(typeof p.recipientAgentId === 'string' ? { recipientAgentId: p.recipientAgentId } : {}),
        ...(typeof p.status === 'string' ? { status: p.status as InboxDeliveryStatus } : {}),
        ...(typeof p.scope === 'string' ? { scope: p.scope } : {}),
        ...(typeof p.turnLease === 'string' ? { turnLease: p.turnLease } : {}),
        ...(typeof p.generation === 'number' && Number.isSafeInteger(p.generation) && p.generation > 0
          ? { generation: p.generation }
          : {}),
        ...(p.staleOnly === true ? { staleOnly: true } : {}),
      });
      return { deliveries };
    }

    case 'inbox.reconcile': {
      const parsed = InboxReconcileParamsSchema.parse(p);
      return ws.reconcileInboxDelivery(actorKey, commandId, parsed);
    }

    case 'runtime.hibernate_idle': {
      const thresholdMs = typeof p.idleThresholdMs === 'number' ? p.idleThresholdMs : undefined;
      return ws.hibernateIdleWorkers(ws.clock.now(), thresholdMs).then(hibernated => ({ hibernated }));
    }

    case 'worktree.list': {
      const worktrees = store.listWorktreeRecords({
        ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}),
        ...(typeof p.taskId === 'string' ? { taskId: p.taskId } : {}),
      });
      return { worktrees };
    }

    case 'worktree.create': {
      const caller = operator();
      return ws.worktreeManager.createWorktree(caller, commandId, {
        projectId: String(p.projectId),
        taskId: String(p.taskId),
        agentId: String(p.agentId),
        ...(typeof p.baseRef === 'string' ? { baseRef: p.baseRef } : {}),
      });
    }

    case 'worktree.merge': {
      const caller = operator();
      return ws.worktreeManager.mergeWorktree(caller, commandId, {
        worktreeId: String(p.worktreeId),
        ...(typeof p.autoCommitMessage === 'string' ? { autoCommitMessage: p.autoCommitMessage } : {}),
        ...(typeof p.resolvedFiles === 'object' && p.resolvedFiles !== null
          ? { resolvedFiles: p.resolvedFiles as Record<string, string> }
          : {}),
        ...(typeof p.postMergeChecksPassed === 'boolean'
          ? { postMergeChecksPassed: p.postMergeChecksPassed }
          : {}),
        ...(typeof p.approvedSha === 'string' ? { approvedSha: p.approvedSha } : {}),
      });
    }

    case 'worktree.cleanup': {
      const caller = operator();
      return ws.worktreeManager.cleanupWorktree(caller, commandId, {
        worktreeId: String(p.worktreeId),
        ...(p.force === true ? { force: true } : {}),
      });
    }

    case 'worktree.operations': {
      const operations = ws.worktreeManager.listWorktreeOperations({
        ...(typeof p.worktreeId === 'string' ? { worktreeId: p.worktreeId } : {}),
        ...(typeof p.taskId === 'string' ? { taskId: p.taskId } : {}),
        ...(typeof p.phase === 'string' ? { phase: p.phase as WorktreeOperationPhase } : {}),
      });
      return { operations };
    }

    case 'worktree.reconcile': {
      const caller = operator();
      const parsed = WorktreeReconcileParamsSchema.parse(p);
      return ws.worktreeManager.reconcileWorktreeOperation(caller, commandId, parsed);
    }

    case 'preset.run':
      return ws.presetService.fromRequest(operator(), commandId, p);

    case 'mcp.tools_list':
    case 'mcp.tools_call': {
      if (!router) throw new EntityNotFoundError('McpRouter', workspaceId);
      const token = String(p.token ?? '');
      if (method === 'mcp.tools_list') {
        const tools = router.listToolsForToken(token).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
        return { tools };
      }
      const args = typeof p.arguments === 'object' && p.arguments !== null ? p.arguments as Params : {};
      return Promise.resolve(router.callTool(token, String(p.name ?? ''), args)).then(result => ({ result }));
    }
  }
}
