import { assessmentPage, goalStatus, hasExchange } from '@agora/core';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentPrincipal } from '@agora/protocol';
import { formatAgentActorKey, ModelChoiceSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator, catalogChoice, closest, givesOpinion, hasLibrary, readLibrary, shareBuild, sharedBuilds, visibleResults, taskChecks, collaborate, teamInstructions, PolicyForbiddenError, writeBoardItem, messageText, sharedBoard, RevisionConflictError, projectDocument,
} from '@agora/core';
import type { AgentTokenAuthority } from './token-auth.js';
import { sessionCatalog, toolParameters, type McpToolDescriptor } from './catalog.js';
export type { McpToolDescriptor } from './catalog.js';

// Ignoring a misspelled restriction would run the call without it, so refuse the call and name the parameter.
// Engines do not check arguments against the schema. Some let the model write them freehand.
function checkParameters(tool: string, args: Record<string, unknown>) {
  const known = toolParameters.get(tool);
  if (!known) return;
  for (const [key, value] of Object.entries(args)) {
    if (value == null) continue;
    if (!known.has(key)) {
      // A conversation from before the upgrade has it in its history.
      if (key === 'readOnly') throw new PolicyForbiddenError('readOnly 已移除。只要意见用 ask 或 review，不改本地仓库用 repoWrite:false。本次调用未执行。');
      const guess = closest(key, known.keys());
      throw new PolicyForbiddenError(`不支持参数 ${key.slice(0, 80)}，${guess ? `是否想用 ${guess}` : '可用参数 ' + [...known.keys()].join('、')}。本次调用未执行。`);
    }
    if (known.get(key) === 'boolean' && typeof value !== 'boolean')
      throw new PolicyForbiddenError(`${key} 应为 true 或 false。本次调用未执行。`);
  }
}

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

  private managesTeam(role: AgentPrincipal['role']) {
    return role === 'pm' || (role === 'chief' && this.orchestrator.inChiefChat);
  }

  private menu(principal: AgentPrincipal) {
    const org = this.orchestrator, {store} = org;
    const {role,agentId,projectId} = principal;
    const active = org.getActiveExecutionContextForAgent(agentId);
    const task = active && store.getTask(active.taskId);
    const frozen = !!projectId && store.getSetting<string[]>('org.frozen')?.includes(projectId);
    const root=store.getSetting<string>('root');
    const offline=!!root && !hasLibrary(task ? store.getProject(task.projectId)?.rootDir : root,org.workspaceId,task?.projectId??projectId??'');
    if (!task) {
      if (this.idleConsultations(principal)) return sessionCatalog(role,'consult');
      return sessionCatalog(role,role === 'worker' ? 'idle' : 'normal',{
        offline, goals:org.inChiefChat, configure:this.managesTeam(role), frozen, saveDocument:org.canSaveDocument(agentId), exchange:hasExchange(),
      });
    }
    const parallel = org.parallel.state(task.taskId);
    const verify = !!parallel?.verify;
    if (store.getSetting('consult:' + task.taskId)) return sessionCatalog(role,'consult',{verify,pages:!!store.getSetting('kb.wave:'+task.waveId)});
    const opinion = givesOpinion(store,task);
    const exchange = hasExchange();
    return sessionCatalog(role,'task',{
      offline, exchange, opinion, frozenLibrary:(exchange||offline) && (!!parallel || store.getSetting<string[]>('org.frozen')?.includes(task.projectId)),
      library:role!=='chief' && (offline || exchange || hasLibrary(parallel ? task.targetDir ?? undefined :
        store.getProject(task.projectId)?.rootDir, org.workspaceId, task.projectId)),
      repoWrite:task.repoWrite, verify, frozen, checks:taskChecks(store,task), saveDocument:org.canSaveDocument(agentId,task),
      commit:!opinion && task.repoWrite!==false && (role!=='chief' || !!task.targetDir),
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
    const engines = new Set<'codex-app-server'|'agy-acp'|'claude-code'>();
    for (const m of choices) if (typeof m?.model==='string') {
      for (const engine of ['codex-app-server','agy-acp','claude-code'] as const)
        if (m.adapter===undefined || m.adapter===engine) engines.add(engine);
    }
    if (engines.size) {
      await Promise.allSettled([...engines].map(engine=>this.orchestrator.models.discover(engine)));
      signal?.throwIfAborted();
    }
    return this.callTool(token,name,args,signal);
  }

  callTool(token: string, toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal): unknown {
    const principal = this.authenticate(token);
    checkParameters(toolName, args);
    const actorKey = formatAgentActorKey(principal.agentId);
    const commandId = typeof args.commandId === 'string' && args.commandId ? args.commandId : `cmd-${randomUUID().slice(0, 8)}`;

    const org = this.orchestrator;
    const { store, policyGate, topologyManager } = org;
    const text = (key: string) => typeof args[key] === 'string' ? args[key] : undefined;

    const action = String(args.action ?? (toolName === 'agora_board' ? 'read' : ''));
    const frozen = store.getSetting<string[]>('org.frozen');
    const execution = org.getActiveExecutionContextForAgent(principal.agentId);
    const activeConsultTaskId = execution && store.getSetting('consult:' + execution.taskId) ? execution.taskId : null;
    const idleConsultTasks = !execution && this.idleConsultations(principal);
    if ((activeConsultTaskId || idleConsultTasks) && toolName !== 'agora_context')
      throw new PolicyForbiddenError('直接审阅只可读取指定材料并向 Chief 回复');
    if (principal.projectId && frozen?.includes(principal.projectId) &&
        !['agora_context','agora_library'].includes(toolName) &&
        !(toolName === 'agora_board' && action === 'read'))
      throw new PolicyForbiddenError('结项期间只允许读取资料');
    if (toolName === 'agora_library') return readLibrary(org, args, principal, signal);
    switch (toolName) {
      case 'agora_context': {
        const activeExecution = execution;
        if(activeConsultTaskId && execution && args.offset!==undefined && Object.keys(args).length===1)
          return assessmentPage(store,activeConsultTaskId,execution.attemptId,args.offset);
        if ((activeConsultTaskId || idleConsultTasks) &&
            Object.keys(args).length) throw new PolicyForbiddenError('仅可读取当前指定任务');
        if (args.taskId!==undefined && (args.evidenceRef!==undefined || (args.view!==undefined && args.view!=='results') || !text('taskId')?.trim()))
          throw new PolicyForbiddenError('读取报告时请单传 taskId 或 evidenceRef，可附 offset 和 limit');
        const lookup=args.evidenceRef!==undefined || args.taskId!==undefined;
        const view=args.view==='results' && lookup ? undefined : args.view;
        if (view === 'goals') {
          if (principal.role!=='chief' || execution || !org.inChiefChat ||
              Object.keys(args).some(k=>!['view','commandId'].includes(k)))
            throw new PolicyForbiddenError('只有用户与 Chief 的直接对话可查看跨目标控制状态');
          return {goals:goalStatus(org),control:'实际暂停和恢复由用户在对话中直接发送“暂停目标 wave-ID”或“恢复目标 wave-ID”。'};
        }
        if (view === 'resources') {
          return {holders:store.heldResources().filter(r => principal.role==='chief' || r.projectId===principal.projectId)};
        }
        if (view === 'channel') {
          if (args.evidenceRef !== undefined) throw new PolicyForbiddenError('请单独读取交付物');
          const scopeId = text('scopeId') ?? (principal.projectId ? 'project:'+principal.projectId : 'root');
          policyGate.assertCanReadChannel(principal, scopeId);
          const limit = Number.isSafeInteger(args.limit) ? Math.max(1,Math.min(200,Number(args.limit))) : 20;
          return {scopeId,messages:store.listChannelMessages(scopeId,limit,policyGate.channelStart(scopeId),actorKey)};
        }
        if (Object.keys(args).some(k => k !== 'view' && k !== 'commandId' && k !== 'evidenceRef' && k!=='taskId' &&
            !((lookup || view === 'history' || view === 'tasks' || view === 'results' || view === 'assignment') && (k === 'offset' || k === 'limit'))) ||
            (view !== undefined && (args.evidenceRef !== undefined || typeof view !== 'string' || !['assignment','tasks','history','roster','results'].includes(view))))
          throw new PolicyForbiddenError('请选择 assignment、tasks、history、roster、results 或单传 evidenceRef');
        if (view === 'assignment' || view === 'results' || lookup) {
          const task = execution && store.getTask(execution.taskId);
          if (!task || task.status !== 'running' || task.assignee !== principal.agentId ||
              (task.projectEpoch ?? 1) !== store.getProject(task.projectId)?.epoch)
            throw new PolicyForbiddenError('只可查询当前任务的协作记录');
          const {offset=0,limit=view==='results'?100:6000} = args;
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
              typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
            throw new PolicyForbiddenError('offset 必须是非负整数，limit 必须是正整数');
          const paged=args.offset!==undefined || args.limit!==undefined;
          const page=(total:number)=>paged?{offset,total,...(offset+limit<total&&{nextOffset:offset+limit})}:{};
          if (view==='assignment') {
            const body=task.acceptanceCriteria;
            return {taskId:task.taskId,title:task.title,revision:task.revision,
              acceptanceCriteria:paged?body.slice(offset,offset+limit):body,...page(body.length)};
          }
          if (view === 'results') {
            const builds=sharedBuilds(store,task);
            const results=visibleResults(store,task);
            return {results:paged?results.slice(offset,offset+limit):results,...page(results.length),...(builds.length && {builds})};
          }
          const ref = args.taskId===undefined ? text('evidenceRef') :
            visibleResults(store,task).find(r=>r.taskId===args.taskId)?.evidenceRef;
          const result = ref && visibleResults(store,task,ref)[0];
          if (!result) {
            const refs=visibleResults(store,task).slice(-8).map(({taskId,evidenceRef})=>({taskId,evidenceRef}));
            throw new PolicyForbiddenError('该引用不可读或已失效。请用 view=results 查询。可用引用 '+JSON.stringify(refs));
          }
          if (args.offset === undefined && args.limit === undefined) {
            org.noteReportRead(execution!.attemptId,ref!);
            return result;
          }
          const body = result.evidence ?? '';
          org.noteReportRead(execution!.attemptId,ref!,{offset,limit,total:body.length});
          return {...result,...page(body.length),evidence:body.slice(offset,offset+limit)};
        }
        if (view === 'roster') {
          const wave = org.memberWave(principal.agentId);
          return {agents:policyGate.filterVisibleRoster(principal)
            .filter(p => !p.ownerWaveId || p.ownerWaveId === wave).map(({agentId, role, projectId}) =>
            ({agentId,role,projectId,busy:org.isAgentBusy(agentId)}))};
        }
        const chief = principal.role === 'chief';
        const mapTask = (task:ReturnType<typeof store.listTasks>[number]) => {
          const {taskId,waveId,projectId,status,revision,title,assignee}=task;
          return {taskId,waveId,projectId,assignee,...(chief?{}:{title}),status,revision,...org.taskPhase(task)};
        };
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
        const results=!activeConsultTaskId && execution && !view ? visibleResults(store,store.getTask(execution.taskId)!) : undefined;
        const count=tasks.length;
        if (!view && count>12) tasks=tasks.filter((t,i)=>i>=count-8 || t.status!=='succeeded');
        // History grows without end: a page at a time, newest first. Offset counts back from the newest task.
        if ((view === 'history' || view === 'tasks') && (view === 'history' || args.offset !== undefined || args.limit !== undefined)) {
          const {offset=0,limit=view === 'history' ? 100 : Math.max(count, 1)} = args;
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
              typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
            throw new PolicyForbiddenError('offset 必须是非负整数，limit 必须是正整数');
          const size = Math.min(limit, 200), end = Math.max(0, count - offset);
          return {
            principal: {workspaceId: principal.workspaceId, agentId: principal.agentId, role: principal.role, projectId: principal.projectId},
            activeExecution, tasks: tasks.slice(Math.max(0, end - size), end), totalTasks: count, offset, limit: size,
            ...(end > size && {moreTasks: 'view=' + view + ' offset=' + (offset + size) + ' limit=' + size}),
          };
        }
        return {
          principal: {
            workspaceId: principal.workspaceId,
            agentId: principal.agentId,
            role: principal.role,
            projectId: principal.projectId,
          },
          activeExecution, tasks,
          ...(tasks.length<count && {moreTasks:'view=tasks',totalTasks:count}),
          ...(results && {results:results.slice(-8),...(results.length>8 && {moreResults:'view=results',totalResults:results.length})}),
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
          const {result:{message,delivery}}=store.executeIdempotentCommand({actorKey,commandId,
            commandType:'message',payload:{...args,turnId:execution?.turnId},
            handler:()=>org.sendChannelMessage({caller:principal,fromActor:actorKey,scopeId,toAgentId,body:messageText(args)})});
          return delivery ? {message,delivery} : {message};
        }
        return collaborate(org,principal,commandId,args);
      }

      case 'agora_board': {
        if (args.versioned!==undefined && (args.artifact===undefined || action!=='write'))
          throw new PolicyForbiddenError('versioned 仅适用于写入 artifact 文档');
        if (args.file!==undefined && args.artifact===undefined) {
          const active=execution && store.getTask(execution.taskId);
          if (!active || active.assignee!==principal.agentId || action!=='write' ||
              typeof args.file!=='string'||typeof args.versionRef!=='string'||activeConsultTaskId||!execution ||
              Object.keys(args).some(k=>!['file','versionRef','action','commandId'].includes(k)))
            throw new PolicyForbiddenError('执行中可单独传 file 和 versionRef 共享构建文件');
          return shareBuild(store,active,args.file,args.versionRef,signal);
        }
        const task = execution && (!args.scopeId || args.artifact !== undefined) ? store.getTask(execution.taskId) : null;
        if (task && (task.status!=='running' || task.assignee!==principal.agentId)) throw new PolicyForbiddenError('任务已结束');
        if (action !== 'read' && action !== 'write') throw new PolicyForbiddenError('未知的看板操作');
        if (args.artifact !== undefined) {
          if (action === 'write' && !org.canSaveDocument(principal.agentId,task))
            throw new PolicyForbiddenError('仅执行中的任务和 Chief 对话可以保存报告，请在最终答复中交付');
          return projectDocument(store,principal,task,args,signal);
        }
        if (args.projectId !== undefined) throw new PolicyForbiddenError('projectId 仅用于共享文档');
        const scopeId = task ? sharedBoard(store,task) : String(args.scopeId ?? (principal.projectId ? 'project:'+principal.projectId : 'council'));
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

      case 'agora_check': {
        if (Object.keys(args).some(k=>!['name','background','fresh','offset','limit','commandId'].includes(k)) ||
            typeof args.name!=='string' || (args.background!==undefined && typeof args.background!=='boolean') ||
            (args.fresh!==undefined && typeof args.fresh!=='boolean')) throw new PolicyForbiddenError('仅接受已登记的检查名和执行选项');
        const {offset=0,limit=2048}=args;
        if (typeof offset!=='number' || typeof limit!=='number') throw new PolicyForbiddenError('日志区间需要整数');
        return org.verifyCurrentTask(principal,args.name,args.fresh===true,args.background===true,
          args.offset!==undefined || args.limit!==undefined ? {offset,limit} : undefined);
      }
      case 'agora_handoff': {
        if (action !== 'submit_artifact' || !execution || !org.parallel.state(execution.taskId)?.verify ||
            (args.taskId !== undefined && args.taskId !== execution.taskId) ||
            (args.attemptId !== undefined && args.attemptId !== execution.attemptId))
          throw new PolicyForbiddenError('仅允许在当前副本的合并验证轮提交检查结果');
        const {replayed,artifact} = org.submitArtifact(principal, commandId, {
          taskId:execution.taskId,attemptId:execution.attemptId,kind:'git_commit',
          versionRef:String(args.versionRef ?? ''),evidence:text('evidence'),
          checksPassed:typeof args.checksPassed==='boolean' ? args.checksPassed : null,
        });
        return {replayed,artifactId:artifact.artifactId};
      }

      case 'agora_commit': return (async () => {
        // Git commits beside the daemon with hooks disabled. Record the receipt only after it finishes.
        const request = { actorKey, commandId, commandType: 'delivery.commit', payload: args };
        const earlier = store.lookupIdempotentCommand(request);
        if (earlier.found) return earlier.result;
        const result = await org.commitCurrentTask(principal, Array.isArray(args.files) ? args.files : [],
          String(args.message ?? ''), {includeExisting:args.includeExisting===true});
        store.transaction(() => store.recordIdempotentCommand({ actorKey, commandId, commandType: 'delivery.commit',
          payloadHash: earlier.payloadHash, response: result }));
        return result;
      })();
      case 'agora_configure': {
        const chief = principal.role==='chief';
        if (execution || !this.managesTeam(principal.role))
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
              throw new PolicyForbiddenError('固定成员用 preview/apply，临时成员在派单时自动创建');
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
