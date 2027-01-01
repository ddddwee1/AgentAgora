import type { ActorKey, DaemonRpcRequest, PersistentWorkspaceEvent, TransientStreamDelta } from '@agora/protocol';
import { logFailure, ModelChoiceSchema, ProductionEngineKindSchema, WaveControlSchema } from '@agora/protocol';
import {
  savePreferences, unresolved, resolutionDetail, acceptanceHistory, observeDevices, coordinationSummary, type AgoraOrchestrator, UserWorkspace, inspectTask, reread, readLibrary, EntityNotFoundError,
} from '@agora/core';
import { RoleScopedMcpRouter } from '@agora/mcp-server';

type Params = Record<string, unknown>;

// Drain admission and operator checks must see the same request as UserWorkspace.
export function workspaceSubmission(p:Params) {
  if (typeof p.text!=='string') throw new Error('消息必须为文本');
  // A client that has not been restarted since the upgrade. Its restriction must not get lost on the way.
  if (p.readOnly===true) throw new Error('只读模式已移除，未执行。请重启客户端，只要分析时直接在消息里写明不修改文件');
  if (p.worktree===true) throw new Error('独立副本已移除，未执行。需要隔离时请自己建 Git worktree，作为新工作区打开');
  if (p.projectId!==undefined || p.worker!==undefined || p.requestedWorkerIds!==undefined)
    throw new Error('项目和成员选项已移除，未执行。请重启客户端，直接告诉 Chief 要谁来做');
  return { text:p.text, ...(p.repoWrite===false && {repoWrite:false}) };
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
  switch (method) {
    case 'workspace.unresolved': {
      localOnly();
      return unresolved(store,p);
    }
    case 'workspace.file_context': {
      localOnly();
      const rootDir=store.project.rootDir;
      if (p.taskId===undefined) return {rootDir};
      if (typeof p.taskId!=='string') throw Error('请指定任务');
      const task=store.getTask(p.taskId);
      if (!task) throw new EntityNotFoundError('Task',p.taskId);
      const delivery=store.deliveryFacts(store.listTasks({waveId:task.waveId}),task.waveId).get(p.taskId)?.artifactId;
      const paths=delivery && store.getSetting<string[]>('outputFiles:'+delivery);
      const scope=store.getSetting<string>('reset.documents');
      const prefix='.agora/artifacts/'+(scope?scope+'/':'');
      const docs=store.getSetting<string[]>('taskDocuments:'+p.taskId+':'+task.revision)??[];
      return {rootDir,paths:paths||[],documents:docs.filter(path=>path.startsWith(prefix) &&
        /^[^/\\]+\.md$/i.test(path.slice(prefix.length)))};
    }
    case 'task.inspect':
    case 'task.panel': {
      if (method==='task.inspect') localOnly();
      const before=typeof p.before==='number' && Number.isSafeInteger(p.before) ? p.before:undefined;
      const panel=inspectTask(ws,String(p.taskId),method==='task.inspect',before);
      return method==='task.panel' && panel.interrupted.length && !panel.automaticStop ? {...panel,canConfirmStopped:true} : panel;
    }
    case 'task.reference':
      localOnly();
      return reread(ws,String(p.taskId),String(p.key),signal);
    case 'remote.receipt': return store.remoteReceipt(actorKey, p);
    case 'workspace.submit': {
      if (!local && actorKey==='user:cli') throw new Error('提交用户与来源不符');
      const input=workspaceSubmission(p);
      if (p.mode !== undefined || p.review !== undefined) throw new Error('消息自动处理，无需指定模式或验收策略');
      ws.models.refresh();
      return userWorkspace.submit(actorKey, commandId, input);
    }
    case 'preferences.set':
      return store.executeIdempotentCommand({actorKey,commandId,commandType:method,payload:{value:p.value},
        handler:()=>savePreferences(ws,p.value)}).result;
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
      const requested = p.inherit === true ? 'inherit' : ModelChoiceSchema.parse(p);
      const { result } = store.executeIdempotentCommand({
        actorKey, commandId, commandType: 'model.set', payload: { agentId, requested },
        handler: () => ws.models.select(agentId, requested),
      });
      return result;
    }
    case 'delivery.changes':
      return ws.git.changes();
    case 'delivery.commit':
      return ws.git.commit(Array.isArray(p.files) ? p.files : [], String(p.message ?? ''), actorKey);
    case 'message.status': {
      const [receipt] = store.messageReceipts(String(p.messageId));
      if (!receipt) throw new EntityNotFoundError('Message', String(p.messageId));
      return receipt;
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
      const summary=ws.waveTracker.evaluateWaveSummary(waveId);
      const tasks=ws.buildWorkspaceSnapshot('refresh').tasks.filter(t=>t.waveId===waveId);
      return {...summary,team:tasks.map(({taskId,assignee,status,resource,queueReason,coordination,deliveryState,assessment,workKind,implicit,acceptance,checkReceipt,resolution})=>
        ({taskId,assignee,status,resource,queueReason,coordination,deliveryState,assessment,workKind,implicit,acceptance,checkReceipt,resolution}))};
    }

    case 'wave.run':
      return userWorkspace.run(String(p.waveId));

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
      const {artifactId, deliveryState: verdict, ...facts} = store.deliveryFacts(store.listTasks({waveId:task.waveId}), task.waveId).get(id)!;
      const latest = artifactId && store.getArtifact(artifactId);
      Object.assign(facts,resolutionDetail(store,task,Number.isSafeInteger(p.resolutionBefore)?Number(p.resolutionBefore):undefined));
      const history=acceptanceHistory(store,task,typeof p.before==='number'?p.before:undefined);
      if(!latest && (history||facts.resolution)) return {report:{taskId:id,assignee:task.assignee,status:task.status,history,...facts,
        turnError:store.getSetting('turnError:'+id)}};
      const coordination=coordinationSummary(store,task);
      if(!latest && coordination)return {report:{taskId:id,assignee:task.assignee,status:task.status,coordination,
        turnError:store.getSetting('turnError:'+id),...facts}};
      if (!latest && task.status==='failed') return {report:{taskId:id,assignee:task.assignee,status:task.status,
        turnError:store.getSetting('turnError:'+id),...facts}};
      if (!latest) throw new Error('此任务尚无交付');
      return {report: {taskId: id, assignee: task.assignee, coordination, evidenceRef:artifactId, version: latest.versionRef, verdict, history, ...facts,
        evidence: store.readEvidence(latest)}};
    }
    case 'task.pause': {
      const mode=WaveControlSchema.shape.mode.parse(p.mode);
      const id=String(p.taskId);
      const receipt=ws.waitGroupEngine.pauseTask(actorKey,commandId,id,mode);
      if (receipt.paused && !receipt.replayed) ws.signalPause(store.getTask(id)!.waveId,id,mode);
      return receipt;
    }

    case 'task.confirm_stopped':
      localOnly();
      if(String(p.taskId).startsWith('archive-'))return store.executeIdempotentCommand({
        actorKey,commandId,commandType:method,payload:{taskId:p.taskId},handler:()=>{
          const entries=store.pendingResources();
          if(!entries.some(e=>e.id===p.taskId))throw new Error('无此核对项');
          store.setSetting('session.review',entries.filter(e=>e.id!==p.taskId));
          store.appendEvent('resource.changed',{action:'confirmed',id:p.taskId});
          store.onAfterCommit(()=>ws.scheduler.emitCapacityReleased());
          return {confirmed:p.taskId};
        }}).result;
      return ws.reconciliationManager.confirmStopped(actorKey,commandId,String(p.taskId),true);
    case 'job.status': {
      localOnly();
      if(!p.jobId)return observeDevices().then(devices=>({jobs:ws.jobs.list(),pending:store.pendingResources(),
        archive:store.getSetting('session.archive'),devices}));
      return store.executeIdempotentCommand({actorKey,commandId,commandType:method,payload:{jobId:p.jobId,text:p.text},handler:()=>{
        const job=ws.jobs.list().find(j=>j.id===p.jobId);
        if(!job)throw new Error('找不到作业');
        return ws.jobs.receipt(job,p.text);
      }}).result;
    }

    case 'task.unpause': {
      const id=String(p.taskId);
      const task=store.getTask(id);
      if (!task) throw new EntityNotFoundError('Task', id);
      const follow=<T,>(receipt:T)=>{
        if (p.run===true) return userWorkspace.run(task.waveId);
        void userWorkspace.run(task.waveId).catch(logFailure('goal','目标没能继续执行'));
        return receipt;
      };
      if(store.listExecutionIntents({taskId:id,status:'needs_reconciliation'}).length)
        throw new Error('请先在任务详情确认旧执行已停止，或运行 agora confirm-stopped '+id+'，再单独恢复任务');
      return follow(ws.waitGroupEngine.unpauseTask(actorKey,commandId,id));
    }

    case 'task.cancel':
      return ws.cancelTask(actorKey, commandId, String(p.taskId));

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

    case 'runtime.hibernate_idle': {
      const thresholdMs = typeof p.idleThresholdMs === 'number' ? p.idleThresholdMs : undefined;
      return ws.hibernateIdleWorkers(ws.clock.now(), thresholdMs).then(hibernated => ({ hibernated }));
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
