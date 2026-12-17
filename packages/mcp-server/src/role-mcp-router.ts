import { createHash, randomUUID } from 'node:crypto';
import type { AgentPrincipal } from '@agora/protocol';
import { DependencyRequestSchema, formatAgentActorKey, ModelChoiceSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator, catalogChoice, hasLibrary, readLibrary, acceptedDependencyResults, taskChecks, deliveryMode, collaborate, teamInstructions, PolicyForbiddenError, writeBoardItem, messageText, sharedBoard, RevisionConflictError,
} from '@agora/core';
import type { AgentTokenAuthority } from './token-auth.js';

import { sessionCatalog, type McpToolDescriptor } from './catalog.js';
export type { McpToolDescriptor } from './catalog.js';

export class RoleScopedMcpRouter {
  constructor(private readonly orchestrator: AgoraOrchestrator, private readonly tokenAuthority: AgentTokenAuthority) {}

  authenticate(token: string): AgentPrincipal {
    const claimed = this.tokenAuthority.verify(token);
    return this.orchestrator.policyGate.assertPrincipalActive(claimed);
  }

  private idleConsultations(p: AgentPrincipal) {
    if (p.role !== 'worker' || !p.projectId) return;
    const {store} = this.orchestrator;
    const own = store.listTasks({projectId:p.projectId})
      .filter(t => t.projectEpoch === (p.projectEpoch ?? 1) && t.assignee === p.agentId);
    if (own.length && own.every(t => store.getSetting('consult:' + t.taskId))) return own;
  }

  private menu(principal: AgentPrincipal) {
    const org = this.orchestrator, {store} = org;
    const {role,agentId,projectId} = principal;
    if (org.isReviewing(agentId)) return sessionCatalog(role, 'review');
    const active = org.getActiveExecutionContextForAgent(agentId);
    const task = active && store.getTask(active.taskId);
    const frozen = !!projectId && store.getSetting<string[]>('org.frozen')?.includes(projectId);
    if (!task) {
      if (this.idleConsultations(principal)) return sessionCatalog(role,'consult');
      return sessionCatalog(role,role === 'worker' ? 'idle' : 'normal',{
        configure:role==='pm' || (role==='chief' && org.userConversationActive), frozen,
        requests:role==='pm' && org.answeringRequest(agentId),
      });
    }
    const fixed = deliveryMode(store,task) === 'fixed' || !!org.parallel.state(task.taskId)?.verify;
    if (store.getSetting('consult:' + task.taskId)) return sessionCatalog(role,'consult',{fixed});
    const readOnly = org.isReadOnlyTask(task);
    return sessionCatalog(role,readOnly ? 'readonly' : 'task',{
      library:role!=='chief' && hasLibrary(org.parallel.state(task.taskId) ? task.targetDir ?? undefined : store.getProject(task.projectId)?.rootDir),
      fixed, frozen, checks:taskChecks(store,task,readOnly),
      commit:!readOnly && (fixed || !!store.getSetting('narrowScope:'+task.taskId) || !!org.parallel.state(task.taskId)),
    });
  }

  catalogDigest(principal: AgentPrincipal) {
    return createHash('sha256').update(JSON.stringify(this.menu(principal))).digest('hex');
  }

  listToolsForToken(token: string): McpToolDescriptor[] {
    return this.menu(this.authenticate(token));
  }

  // Discovery belongs to the actual selection, not to arbitrary user text.
  async invoke(token:string, name:string, args:Record<string,unknown>, signal?:AbortSignal) {
    this.authenticate(token);
    const choices = name==='agora_configure' ? [args] : name==='agora_collaborate'
      ? [args.members,args.team].flatMap(v=>Array.isArray(v)?v:[]) : [];
    const engines = new Set<'codex-app-server'|'agy-acp'>();
    for (const m of choices) if (typeof m?.model==='string') {
      if (m.adapter!=='agy-acp') engines.add('codex-app-server');
      if (m.adapter!=='codex-app-server') engines.add('agy-acp');
    }
    if (engines.size) {
      await Promise.allSettled([...engines].map(engine=>this.orchestrator.models.discover(engine)));
      signal?.throwIfAborted();
    }
    return this.callTool(token,name,args,signal);
  }

  callTool(token: string, toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal): unknown {
    const principal = this.authenticate(token);
    const review = this.orchestrator.activeReview(principal.agentId);
    if (review) {
      if (toolName === 'agora_context' && Object.keys(args).length === 1 && typeof args.evidenceRef === 'string')
        return this.orchestrator.reviewEvidence(principal, args.evidenceRef);
      if (toolName !== 'agora_handoff' || args.action !== 'review_artifact' ||
          typeof args.artifactId !== 'string' || !review.artifactIds.includes(args.artifactId))
        throw new PolicyForbiddenError('独立验收轮只能查看或裁决本轮指定的交付物');
    }
    const actorKey = formatAgentActorKey(principal.agentId);
    const commandId = typeof args.commandId === 'string' && args.commandId ? args.commandId : `cmd-${randomUUID().slice(0, 8)}`;

    const org = this.orchestrator;
    const { store, policyGate, waitGroupEngine, topologyManager } = org;
    const text = (key: string) => typeof args[key] === 'string' ? args[key] : undefined;
    const optional = (...keys: string[]) => Object.fromEntries(keys.filter(k => text(k) !== undefined).map(k => [k, text(k)]));
    const action = String(args.action ?? (toolName === 'agora_board' ? 'read' : ''));
    const frozen = store.getSetting<string[]>('org.frozen');
    const execution = org.getActiveExecutionContextForAgent(principal.agentId);
    const activeConsultTaskId = execution && store.getSetting('consult:' + execution.taskId) ? execution.taskId : null;
    const idleConsultTasks = !execution && !review && this.idleConsultations(principal);
    if (activeConsultTaskId) {
      const allowedSubmit = toolName === 'agora_handoff' && action === 'submit_artifact';
      if (!allowedSubmit && toolName !== 'agora_context') {
        throw new PolicyForbiddenError('直接审阅只可读取指定材料并向 Chief 提交报告');
      }
      if (allowedSubmit) {
        const reqTaskId = text('taskId');
        const reqAttemptId = text('attemptId');
        if ((reqTaskId && reqTaskId !== activeConsultTaskId) || (reqAttemptId && reqAttemptId !== execution!.attemptId)) {
          throw new PolicyForbiddenError('直接审阅只可向当前审阅任务提交报告');
        }
      }
    } else if (idleConsultTasks && toolName !== 'agora_context') {
      throw new PolicyForbiddenError('直接审阅只可读取指定材料并向 Chief 提交报告');
    }
    if (principal.projectId && frozen?.includes(principal.projectId) &&
        !['agora_context','agora_library'].includes(toolName) &&
        !(toolName === 'agora_board' && action === 'read'))
      throw new PolicyForbiddenError('结项期间只允许读取资料');
    if (toolName === 'agora_library') return readLibrary(org, args, principal, signal);
    switch (toolName) {
      case 'agora_context': {
        const activeExecution = execution;
        if ((activeConsultTaskId || idleConsultTasks) &&
            Object.keys(args).length) throw new PolicyForbiddenError('仅可读取当前指定任务');
        const {view} = args;
        if (view === 'channel') {
          if (args.evidenceRef !== undefined) throw new PolicyForbiddenError('请单独读取交付物');
          const scopeId = text('scopeId') ?? '';
          policyGate.assertCanReadChannel(principal, scopeId);
          const limit = Number.isSafeInteger(args.limit) ? Math.max(1,Math.min(200,Number(args.limit))) : 20;
          return {scopeId,messages:store.listChannelMessages(scopeId,limit,policyGate.channelStart(scopeId),actorKey)};
        }
        if (Object.keys(args).some(k => k !== 'view' && k !== 'evidenceRef') ||
            (view !== undefined && (args.evidenceRef !== undefined || typeof view !== 'string' || !['tasks','history','roster','results'].includes(view))))
          throw new PolicyForbiddenError('请选择 tasks、history、roster、results 或单传 evidenceRef');
        if (view === 'results') {
          const task = execution && store.getTask(execution.taskId);
          if (!task || task.assignee!==principal.agentId) throw new PolicyForbiddenError('只可查询当前任务的协作记录');
          return {results:acceptedDependencyResults(store,task,new Set(),undefined,true)};
        }
        if (view === 'roster') {
          const wave = org.memberWave(principal.agentId);
          return {agents:policyGate.filterVisibleRoster(principal)
            .filter(p => !p.ownerWaveId || p.ownerWaveId === wave).map(({agentId, role, projectId}) =>
            ({agentId,role,projectId,busy:org.isAgentBusy(agentId)}))};
        }
        if (args.evidenceRef !== undefined) {
          const task = activeExecution && store.getTask(activeExecution.taskId);
          const ref = text('evidenceRef');
          const result = !activeConsultTaskId && task?.assignee === principal.agentId && ref
            ? acceptedDependencyResults(store, task, undefined, ref)[0] : null;
          if (!result) throw new PolicyForbiddenError('只能读取当前任务已采纳且仍有效的项目内交付物');
          return result;
        }
        const chief = principal.role === 'chief';
        const mapTask = ({ taskId, waveId, projectId, status, revision, title, assignee, acceptor }: ReturnType<typeof store.listTasks>[number]) => ({
          taskId, waveId, projectId, ...(chief ? {} : { title, assignee, acceptor }), status, revision,
        });
        let tasks;
        if (activeConsultTaskId) {
          // Consult reviewers MUST only see their currently executing review task — never sibling project task metadata.
          const currentTask = store.getTask(execution!.taskId);
          tasks = currentTask ? [mapTask(currentTask)] : [];
        } else if (idleConsultTasks) {
          tasks = idleConsultTasks.map(mapTask);
        } else {
          const waveId = view === 'history' ? undefined : org.memberWave(principal.agentId);
          tasks = !waveId && view !== 'history' ? [] : store.listTasks({ waveId, ...(chief ? {} : { projectId: principal.projectId! }) })
            .filter(t => chief || t.projectEpoch === (principal.projectEpoch ?? 1))
            .map(mapTask);
        }
        return {
          principal: {
            workspaceId: principal.workspaceId,
            agentId: principal.agentId,
            role: principal.role,
            projectId: principal.projectId,
          },
          activeExecution,
          tasks,
        };
      }

      case 'agora_collaborate': {
        if (action === 'message' && (args.scopeId !== undefined || !execution)) {
          if (Object.keys(args).some(k => !['scopeId','agent','text','action','commandId'].includes(k)) ||
              ('agent' in args && (typeof args.agent !== 'string' || !args.agent.trim())))
            throw new PolicyForbiddenError('定向留言请传完整 agent，广播只传 scopeId 和 text');
          const toAgentId = text('agent');
          const recipient = toAgentId ? store.getPrincipal(toAgentId) : undefined;
          const scopeId = text('scopeId') ?? (recipient?.projectId ? 'project:'+recipient.projectId :
            recipient?.role==='chief' ? 'root' : undefined);
          if (!scopeId || (toAgentId && !recipient?.active)) throw new PolicyForbiddenError('请指定有效的收件人或频道');
          const {message,delivery} = org.sendChannelMessage({caller:principal, fromActor:actorKey,scopeId,toAgentId,body:messageText(args)});
          return delivery ? {message,delivery} : {message};
        }
        return collaborate(org,principal,commandId,args);
      }

      case 'agora_board': {
        const task = execution && !args.scopeId ? store.getTask(execution.taskId) : null;
        if (task && (task.status!=='running' || task.assignee!==principal.agentId)) throw new PolicyForbiddenError('任务已结束');
        const scopeId = task ? sharedBoard(store,task) : String(args.scopeId ?? (principal.projectId ? 'project:'+principal.projectId : 'council'));
        if (action !== 'read' && action !== 'write') throw new PolicyForbiddenError('未知的看板操作');
        if (!task) policyGate.assertCanReadChannel(principal,scopeId);
        if (action === 'read') {
          const itemId = text('itemId');
          if (!itemId) return {indexOnly:true,items:store.listBoardIndex(scopeId)};
          const item = store.getBoardItem(scopeId,itemId);
          if (!item) return {items:[]};
          if (args.revision !== undefined && args.revision !== item.revision)
            throw new RevisionConflictError('board:' + itemId,Number(args.revision),item.revision);
          const helper = task?.helper;
          if (task && helper?.action==='review' && helper.itemId===itemId) {
            store.recordReviewRead(task,execution!.attemptId,item.revision);
            if (helper.itemRevision!==item.revision)
              return {itemId,revision:item.revision,content:item.content,assigned:helper.itemRevision,notice:'派单后材料已更新，请按本次版本核对。'};
          }
          return {itemId,revision:item.revision,content:item.content};
        }
        const {replayed,result} = store.executeIdempotentCommand({
          actorKey,commandId,commandType:'board.write',payload:{...args,scopeId},
          handler: () => writeBoardItem(store,scopeId,principal,args),
        });
        return {replayed,...result};
      }

      case 'agora_check': return org.verifyCurrentTask(principal, String(args.name), args.fresh === true);
      case 'agora_handoff': {
        if (action === 'submit_artifact') {
          const activeCtx = org.getActiveExecutionContextForAgent(principal.agentId);
          const taskId = text('taskId') || activeCtx?.taskId || '';
          const attemptId = text('attemptId') || activeCtx?.attemptId || '';
          const submitted = org.submitArtifact(principal, commandId, {
            taskId,
            attemptId,
            kind: (args.kind as 'git_commit' | 'diff' | 'file_snapshot' | 'report') ?? 'report',
            versionRef: String(args.versionRef ?? ''),
            evidence: text('evidence'),
            checksPassed: typeof args.checksPassed === 'boolean' ? args.checksPassed : null,
          });
          const { evidence, ...artifact } = submitted.artifact;
          return { replayed: submitted.replayed, artifact, evidenceChars: evidence?.length ?? 0 };
        }

        if (action === 'review_artifact') {
          if (args.verdict !== 'accepted' && args.verdict !== 'rejected') {
            throw new PolicyForbiddenError('验收需要明确指定 accepted 或 rejected');
          }
          if (principal.role === 'worker') {
            throw new PolicyForbiddenError('Worker 可直接回复评审意见');
          }
          const reviewed = org.reviewArtifact(principal, commandId, {
            artifactId: String(args.artifactId),
            verdict: args.verdict === 'accepted' ? 'accepted' : 'rejected',
            ...optional('note'),
          });
          const { evidence: _evidence, verdictNote: _note, ...artifact } = reviewed.artifact;
          return { ...reviewed, artifact };
        }

        if (action === 'request') {
          const parent = execution && store.getTask(execution.taskId);
          if (!execution || !parent || deliveryMode(store,parent)!=='fixed')
            throw new PolicyForbiddenError('只为固定版本交付登记正式依赖，普通问答请直接协作');
          const request = DependencyRequestSchema.parse(args);
          const {items, deadlineMs, partialPolicy} = request;
          const quorum = request.quorum ?? {mode:'all', threshold:items.length};
          if (quorum.threshold > items.length || (quorum.mode === 'all' && quorum.threshold !== items.length))
            throw new Error('等待数量须与目标数量相符');
          const seen = new Set<string>();
          for (const item of items) {
            const key = item.targetTaskId ? 'task:' + item.targetTaskId : item.handlerAgentId;
            if (seen.has(key)) throw new Error('请勿重复登记同一依赖');
            seen.add(key);
            if (!item.targetTaskId) continue;
            const target = store.getTask(item.targetTaskId);
            if (!target || target.waveId !== execution.waveId || target.taskId === execution.taskId ||
                target.assignee !== item.handlerAgentId) throw new PolicyForbiddenError('依赖必须指向本轮其他任务的执行人');
          }
          return store.transaction(() => {
            const result = waitGroupEngine.requestInternalDependencies(principal, commandId, {
              taskId:execution.taskId, originTurnId:execution.turnId, items, quorum, deadlineMs, partialPolicy,
            });
            if (!result.replayed) for (const {targetTaskId} of items) {
              if (targetTaskId && store.getTask(targetTaskId)?.status === 'succeeded')
                waitGroupEngine.onTargetTaskSucceeded(targetTaskId);
            }
            return result;
          });
        }

        if (principal.role!=='pm' || !org.answeringRequest(principal.agentId))
          throw new PolicyForbiddenError('仅本轮收到请求的负责人可以操作');
        const waveId=org.memberWave(principal.agentId);
        const current = (id:string) => {
          const dep=store.getDependency(id);
          return waveId && dep && !dep.targetTaskId &&
            store.getTask(dep.requesterTaskId)?.waveId===waveId ? dep : undefined;
        };
        const assigned = (id:string) => {
          const dep=current(id);
          if (dep?.handlerAgentId!==principal.agentId) throw new PolicyForbiddenError('只能处理本轮指派给自己的正式请求');
          return dep;
        };
        if (action === 'list') {
          const internal=store.listDependencies().filter(d=>d.handlerAgentId===principal.agentId && current(d.requestId));
          return {internal};
        }
        if (action === 'resolve_internal') {
          const requestId = String(args.requestId);
          if (typeof args.stage !== 'string' || !['adopted','rejected','cancelled','timed_out'].includes(args.stage))
            throw new Error('请指定有效的依赖处理结果');
          assigned(requestId);
          return waitGroupEngine.resolveInternalDependency(actorKey, commandId, {
            requestId,
            stage: args.stage as 'adopted' | 'rejected' | 'cancelled' | 'timed_out',
          });
        }

        throw new PolicyForbiddenError(`Unsupported handoff action "${action}"`);
      }

      case 'agora_commit': {
        return store.executeIdempotentCommand({
          actorKey, commandId, commandType: 'delivery.commit', payload: args,
          handler: () => org.commitCurrentTask(principal, Array.isArray(args.files) ? args.files : [], String(args.message ?? '')),
        }).result;
      }
      case 'agora_configure': {
        const chief = principal.role==='chief';
        if (!(chief && org.userConversationActive) && !(principal.role==='pm' && !execution))
          throw new PolicyForbiddenError('请在 Chief 用户对话或项目协调时管理团队');
        const id = text('agent');
        const projectId = principal.projectId ?? text('projectId') ?? id?.split('/')[0];
        if (action==='list') return chief ? {...org.team.inspect(),instructions:teamInstructions}
          : {members:store.listPrincipals().filter(p=>p.projectId===projectId).map(({agentId,role,active})=>({agentId,role,active}))};
        if (chief && (action==='preview' || action==='apply')) {
          const {yaml:_document,...receipt}=org.team.configure(principal,commandId,text('yaml')??'',action==='preview');
          return receipt;
        }
        if (!projectId || (!chief && args.projectId && args.projectId!==projectId))
          throw new PolicyForbiddenError('请选择获准的项目');
        const agentId = id && (id.includes('/') ? id : projectId+'/'+id);
        if (agentId && !agentId.startsWith(projectId+'/')) throw new PolicyForbiddenError('成员不属于该项目');
        const choice = args.model && !args.adapter
          ? catalogChoice(String(args.model),org.models.catalogs,undefined,ModelChoiceSchema.shape.effort.parse(args.effort))
          : args.adapter || args.model || args.effort ? ModelChoiceSchema.parse(args) : undefined;
        const model = choice ? {engineKind:choice.adapter,model:choice.model,effort:choice.effort} : {};
        if (chief && agentId && (action==='create'||action==='remove')) {
          if (store.getProject(projectId)?.status!=='active') throw new Error('请选择活跃项目');
          if (action==='create' && store.getPrincipal(agentId) && store.getPrincipal(agentId)?.tenure!=='ephemeral') throw new Error('成员已存在，请使用 update');
          const patch = action==='create' ? {workers:{[agentId]:choice??{}}} : {removeWorkers:[agentId]};
          const {yaml:_document,...receipt}=org.team.configure(principal,commandId,JSON.stringify({projects:{[projectId]:patch}}),false);
          return receipt;
        }
        if (action==='create') {
          if (agentId) {
            const ownerWaveId = org.memberWave(principal.agentId);
            if (!ownerWaveId && store.getSetting('root'))
              throw new PolicyForbiddenError('固定成员用 preview/apply，临时成员用 spawn');
            return topologyManager.createWorker(principal,commandId,{agentId,ownerWaveId,...model});
          }
          if (chief && text('rootDir')) return topologyManager.createProject(principal,commandId,
            {projectId,name:text('name')??projectId,rootDir:String(args.rootDir),...model});
        }
        if (action==='update' && choice) {
          if (args.active!==undefined) throw new Error('请分别调整型号和活跃状态');
          const target=agentId??policyGate.projectCoordinator(projectId).agentId;
          if (!target.startsWith(projectId+'/')) throw new PolicyForbiddenError('请指定项目成员');
          return org.models.select(target,choice,principal);
        }
        if (action==='remove'||(action==='update' && typeof args.active==='boolean')) {
          if (agentId) {
            if (chief) throw new PolicyForbiddenError('持久团队调整请用 preview/apply');
            return topologyManager.setWorkerActive(principal,commandId,{agentId,active:action==='update' && args.active===true,retire:action==='remove'});
          }
          if (chief) return topologyManager.setProjectStatus(principal,commandId,{
            projectId,status:action==='remove'?'archived':args.active?'active':'paused',
          });
        }
        throw new PolicyForbiddenError('无效的团队操作或参数');
      }
      default:
        throw new PolicyForbiddenError(`Unhandled MCP tool "${toolName}"`);
    }
  }
}
