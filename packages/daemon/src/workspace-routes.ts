import type {
  ActorKey, DaemonRpcRequest, ApprovalDecision, PersistentWorkspaceEvent, TransientStreamDelta,
} from '@agora/protocol';
import {
  WaveControlSchema, PreferenceRequestSchema, ReviewChoicesSchema, InboxReconcileParamsSchema, ModelChoiceSchema, ProductionEngineKindSchema, ReconcileExecuteParamsSchema,
  WorktreeReconcileParamsSchema,
} from '@agora/protocol';
import { randomUUID } from 'node:crypto';
import {
  allowedChecks, catalogChoice, consult, type AgoraOrchestrator, type InboxDeliveryStatus, type WorktreeOperationPhase, UserWorkspace, validName,
  goalDirective, submissionControl, confirmLimits, inspectTask, preferences, preferenceOwner, reread, readLibrary, EntityNotFoundError, refuseDiscardedCopy,
} from '@agora/core';
import { RoleScopedMcpRouter } from '@agora/mcp-server';

type Params = Record<string, unknown>;

// Drain admission and operator checks must see the same request as UserWorkspace.
export function workspaceSubmission(p:Params) {
  if (typeof p.text!=='string') throw new Error('消息必须为文本');
  // A client that has not been restarted since the upgrade. Its restriction must not get lost on the way.
  if (p.readOnly===true) throw new Error('只读模式已移除，未执行。请重启客户端，只要分析时直接在消息里写明不修改文件');
  return {
    text:p.text, worktree:p.worktree===true, ...(p.repoWrite===false && {repoWrite:false}),
    projectId:typeof p.projectId==='string'?p.projectId:undefined,
    requestedWorkerIds:p.requestedWorkerIds as string[]|undefined,
    worker:typeof p.worker==='string'?p.worker:undefined, chief:p.chief===true,
  };
}

export function routeWorkspace(req: DaemonRpcRequest, ws: AgoraOrchestrator, userWorkspace: UserWorkspace,
  actorKey: ActorKey, commandId: string, router: RoleScopedMcpRouter | undefined,
  sendFrame: (frame: Params) => void, setAttachCleanup: (unsubscribe: () => void) => void, signal?: AbortSignal): unknown {
  const { params: p, method } = req;
  const { workspaceId, store } = ws;
  const local=actorKey==='user:cli' && p.actorKey===undefined && (p.operatorId===undefined||p.operatorId==='cli') && !p.remoteRead;
  const localOnly=()=>{if (!local) throw new Error('此操作仅供本机用户使用');};
  if (method === 'workspace.library') {
    // This RPC is only admitted after local proof. Explicit Remote/actor routing
    // must not acquire operator powers from a caller-supplied actorKey.
    const operator = actorKey === 'user:cli' && p.actorKey === undefined &&
      (p.operatorId === undefined || p.operatorId === 'cli') && p.remoteRead !== true;
    return readLibrary(ws, p, undefined, signal, operator);
  }
  const operator = () => {
    const id = typeof p.callerAgentId === 'string' ? p.callerAgentId : 'chief';
    const caller = store.getPrincipal(id) ?? store.listPrincipals().find(a => a.active && (a.role === 'chief' || a.role === 'pm'));
    if (!caller) throw new EntityNotFoundError('Principal', id);
    return caller;
  };
  switch (method) {
    case 'workspace.checks': {
      const workspaceRoot = store.getSetting<string>('root')!;
      if (p.refresh === true) {
        if (store.listPrincipals().some(m => ws.isAgentBusy(m.agentId)) || store.listDirectoryLocks().length)
          throw new Error('请在工作区空闲后刷新检查脚本');
        store.setSetting('local.checks', allowedChecks(workspaceRoot,true));
        for (const proj of store.listProjects('active')) {
          if (proj.rootDir !== workspaceRoot)
            store.setSetting('local.checks:' + proj.rootDir, allowedChecks(proj.rootDir, true));
        }
      }
      const projectChecks: Record<string, string[]> = {};
      for (const proj of store.listProjects('active')) {
        if (proj.rootDir === workspaceRoot) continue;
        const found = Object.keys(store.getSetting<Record<string,string>>('local.checks:' + proj.rootDir) ?? {});
        if (found.length) projectChecks[proj.projectId] = found;
      }
      return { workspaceId, checks: Object.keys(store.getSetting('local.checks') ?? {}),
        ...(Object.keys(projectChecks).length ? { projectChecks } : {}) };
    }
    case 'workspace.preferences': {
      const req=PreferenceRequestSchema.parse(p.request);
      if (!local && (p.actorKey!==undefined || !/^user:remote:[a-f0-9]{32}$/.test(actorKey) ||
          !preferenceOwner(actorKey,p.pairingOrigin) || req.global || !req.projectId || req.action==='suggest')) throw new Error('仅本人配对的设备可管理当前项目偏好');
      return preferences(store,req,commandId);
    }
    case 'task.inspect':
    case 'task.panel': {
      if (method==='task.inspect') localOnly();
      const before=typeof p.before==='number' && Number.isSafeInteger(p.before) ? p.before:undefined;
      return inspectTask(ws,String(p.taskId),method==='task.inspect',before);
    }
    case 'task.reference':
      localOnly();
      return reread(ws,String(p.taskId),String(p.key),signal);
    case 'task.constraints':
      localOnly();
      return store.executeIdempotentCommand({actorKey,commandId,commandType:method,payload:p,
        handler:()=>{
          const confirmed=confirmLimits(store,String(p.taskId),String(p.seen),ReviewChoicesSchema.parse(p.decisions));
          store.onAfterCommit(()=>ws.notifyWaveWakeups());
          return confirmed;
        }}).result;
    case 'reconcile.inspect':
      localOnly();
      return ws.reconciliationManager.inspect(String(p.intentId));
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
          const wave = store.createWave({ goal: title });
          const waveId = wave.waveId;
          store.appendChannelMessage({ scopeId: 'root', fromActor: actorKey, toActor: 'agent:' + chief.agentId,
            body: title, metadata: { waveId } });
          const reviewerWorkerId = String(p.worker ?? 'reviewer-' + randomUUID().slice(0, 8));
          const projectId = String(p.projectId);
          const id = reviewerWorkerId.startsWith(projectId + '/') ? reviewerWorkerId.slice(projectId.length+1) : reviewerWorkerId;
          const {reviewer} = consult(ws,chief,{waveId,projectId,text:title,agentId:projectId+'/'+validName(id,'reviewer'),
            model:chosen && {engineKind:chosen.adapter,model:chosen.model,effort:chosen.effort},
            itemId:typeof p.itemId === 'string' ? p.itemId : undefined});
          return { waveId, reviewer };
        } });
      return userWorkspace.run(result.waveId).then(summary => ({ ...summary as object, reviewer: result.reviewer }));
    })();
    case 'workspace.setup':
      ws.models.refresh();
      return userWorkspace.submit(actorKey, commandId, {
        setup: true, text: String(p.text ?? ''), dryRun: p.dryRun === true, applyPreview: p.applyPreview === true,
      });
    case 'workspace.submit': {
      if (!local && actorKey==='user:cli') throw new Error('提交用户与来源不符');
      const input=workspaceSubmission(p);
      if (p.actorKey!==undefined && submissionControl(input))
        throw new Error('目标控制必须由操作人直接发起');
      if (p.mode !== undefined || p.review !== undefined) throw new Error('消息自动处理，无需指定模式或验收策略');
      ws.models.refresh();
      return userWorkspace.submit(actorKey, commandId, {
        ...input,
        ...(!local && !p.actorKey && typeof p.pairingOrigin==='string' && {pairingOrigin:p.pairingOrigin}),
      });
    }
    case 'workspace.message': {
      const message=String(p.text??'');
      const control=p.agentId==='chief' && goalDirective(message);
      if (control) {
        if (p.actorKey!==undefined) throw new Error('目标控制必须由操作人直接发起');
        return ws.controlGoal(actorKey,commandId,control,message);
      }
      return ws.intervene(actorKey,String(p.agentId),message);
    }
    case 'model.default': {
      if (p.scope === undefined) {
        ws.models.refresh();
        return ws.models.profiles();
      } else {
        const choice = p.off === true ? false : ModelChoiceSchema.parse(p);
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
      return ws.evolution.handle(String(p.action), p);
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
          if (method === 'org.update_worker' && typeof p.active !== 'boolean' && p.retire !== true)
            throw new Error('请指定成员状态');
          const pm = ws.policyGate.projectCoordinator(projectId);
          if (method === 'org.create_worker') {
            const prior = store.getPrincipal(agentId);
            if (prior?.tenure === 'ephemeral' && prior.active && prior.projectId === projectId && prior.role === 'worker') {
              const yaml = JSON.stringify({ projects: { [projectId]: { workers: { [agentId]: {} } } } });
              ws.team.configure(chief, commandId + ':keep', yaml, false);
              return { worker: store.getPrincipal(agentId) };
            }
            if (!agentId || /\s/.test(agentId) || prior) throw new Error('Choose a distinct Worker ID without spaces');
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

    case 'wave.control': {
      if (p.actorKey!==undefined || !actorKey.startsWith('user:')) throw new Error('目标控制必须由操作人直接发起');
      return ws.controlGoal(actorKey,commandId,WaveControlSchema.parse(p));
    }
    case 'wave.summary': {
      const waveId = String(p.waveId);
      return ws.waveTracker.evaluateWaveSummary(waveId);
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

    case 'task.link': {
      if (!actorKey.startsWith('user:')) throw new Error('请使用委派人的协作入口关联交付');
      const {result}=store.executeIdempotentCommand({actorKey,commandId,commandType:method,payload:p,
        handler:()=>{
          const ids=p.taskIds??[p.taskId];
          if (!Array.isArray(ids) || ids.some(id=>typeof id!=='string' || !id)) throw new Error('请指定原任务');
          const proof=typeof p.evidenceRef==='string' ? {evidenceRef:p.evidenceRef} : String(p.proofId);
          const link=ws.waveTracker.linkEvidence(actorKey,ids,proof,typeof p.reason==='string'?p.reason:'');
          const summary=ws.waveTracker.evaluateWaveSummary(link.waveId);
          if (!['failed','succeeded','partial_success'].includes(summary.status)) throw new Error('请等待目标结束后再关联交付');
          return {...link,summary};
        }});
      return result;
    }
    case 'task.report': {
      const id = String(p.taskId);
      const task = store.getTask(id);
      if (!task) throw new EntityNotFoundError('Task', id);
      const {artifactId, deliveryState: verdict, ...facts} = store.deliveryFacts(store.listTasks({waveId:task.waveId}), task.waveId).get(id)!;
      const latest = artifactId && store.getArtifact(artifactId);
      if (!latest && facts.interrupted) return {report:{taskId:id,assignee:task.assignee,status:task.status,
        turnError:store.getSetting('turnError:'+id),...facts}};
      if (!latest) throw new Error('此任务尚无交付');
      return {report: {taskId: id, assignee: task.assignee, evidenceRef:artifactId, version: latest.versionRef, verdict, ...facts,
        evidence: store.readEvidence(latest), review: latest.verdictNote}};
    }
    case 'task.retry': {
      const taskId = String(p.taskId);
      const receipt = store.executeIdempotentCommand({
        actorKey, commandId, commandType: 'task.retry', payload: { taskId },
        handler: () => {
          const task = store.getTask(taskId);
          if (!task || !ws.waveTracker.evaluateWaveSummary(task.waveId).missingDeliveries?.includes(taskId)) {
            throw new Error('Only a finished attempt with a missing deliverable may be retried here');
          }
          refuseDiscardedCopy(store, taskId);
          return store.updateTask(taskId, { status: 'ready', bumpRevision: true });
        },
      });
      return receipt.result;
    }
    case 'task.scratch': {
      const taskId = String(p.taskId);
      return store.executeIdempotentCommand({actorKey,commandId,commandType:'task.scratch',payload:{taskId},
        handler:()=> {
          const {status} = store.restrictToScratch(taskId);
          return {taskId,status,repoWrite:false};
        }}).result;
    }
    case 'task.pause':
      return ws.waitGroupEngine.pauseTask(actorKey, commandId, String(p.taskId));

    case 'task.unpause': {
      const id=String(p.taskId);
      if (p.run!==true) return ws.waitGroupEngine.unpauseTask(actorKey, commandId, id);
      const owner=store.getTask(id);
      if (!owner || owner.helper || owner.status!=='failed' || !actorKey.startsWith('user:'))
        throw new Error('请选择已中断且可接续的负责人任务');
      ws.waitGroupEngine.unpauseTask(actorKey,commandId,id);
      return userWorkspace.run(owner.waveId);
    }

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
      }).then(receipt => {
        const {waveId} = receipt.record;
        if (receipt.action === 'trigger_single_resume' && waveId)
          return userWorkspace.run(waveId);
        return receipt;
      });
    }

    case 'reconcile.execute': {
      const parsed = ReconcileExecuteParamsSchema.parse(p);
      if (parsed.confirmedStopEvidence!==undefined || parsed.decisions!==undefined) localOnly();
      if (!actorKey.startsWith('user:')) throw new Error('核对操作需要用户身份');
      if (!parsed.seen && (!local || parsed.confirmedStopEvidence || !['observe','request-stop'].includes(parsed.action)))
        throw new Error('缺少核对版本，请先查看当前执行状态和写代次（unknown 时禁止裁决）');
      const result=ws.reconciliationManager.reconcileAsync(actorKey,commandId,parsed);
      return local?result:result.then(({action,lockReleased,resultingTaskStatus,replayed})=>
        ({action,lockReleased,resultingTaskStatus,replayed}));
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

    case 'worktree.operations': {
      const operations = ws.worktreeManager.listWorktreeOperations({
        ...(typeof p.worktreeId === 'string' ? { worktreeId: p.worktreeId } : {}),
        ...(typeof p.taskId === 'string' ? { taskId: p.taskId } : {}),
        ...(typeof p.phase === 'string' ? { phase: p.phase as WorktreeOperationPhase } : {}),
      });
      return { operations };
    }

    case 'worktree.discard': {
      if (typeof p.worktreeId !== 'string' || !p.worktreeId) throw new Error('worktreeId is required');
      return ws.worktreeManager.discardWorktree(operator(), commandId, { worktreeId: p.worktreeId, deleteIgnored: p.deleteIgnored === true });
    }

    case 'worktree.reconcile': {
      const caller = operator();
      const parsed = WorktreeReconcileParamsSchema.parse(p);
      return ws.worktreeManager.reconcileWorktreeOperation(caller, commandId, parsed);
    }


    case 'mcp.tools_list':
    case 'mcp.tools_call': {
      if (!router) throw new EntityNotFoundError('McpRouter', workspaceId);
      const token = String(p.token ?? '');
      if (method === 'mcp.tools_list') {
        const tools = router.listToolsForToken(token).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
        return { tools };
      }
      const args = typeof p.arguments === 'object' && p.arguments !== null ? p.arguments as Params : {};
      return Promise.resolve(router.invoke(token, String(p.name ?? ''), args, signal)).then(result => ({ result }));
    }
  }
}
