import { goalStatus, hasExchange } from '@agora/core';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentPrincipal } from '@agora/protocol';
import { formatAgentActorKey, ModelChoiceSchema, ModelScopeSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator, catalogChoice, closest, givesOpinion, readLibrary, shareBuild, sharedBuilds, visibleResults, collaborate,
  PolicyForbiddenError, writeBoardItem, sharedBoard, RevisionConflictError, projectDocument,
} from '@agora/core';
import type { AgentTokenAuthority } from './token-auth.js';
import { sessionCatalog, toolParameters, type McpToolDescriptor } from './catalog.js';
export type { McpToolDescriptor } from './catalog.js';

// Ignoring a misspelled restriction would run the call without it, so refuse the call and name the parameter.
// Engines do not check arguments against the schema. Some let the model write them freehand.
// A conversation from before the upgrade has them in its history.
const removed: Record<string, string> = {
  readOnly: '只要意见用 review，不改本地仓库用 repoWrite:false',
  itemId: '待审材料直接写进 text，或写明文件路径',
};

function checkParameters(tool: string, args: Record<string, unknown>) {
  const known = toolParameters.get(tool);
  if (!known) return;
  for (const [key, value] of Object.entries(args)) {
    if (value == null) continue;
    if (!known.has(key)) {
      if (Object.hasOwn(removed, key)) throw new PolicyForbiddenError(`${key} 已移除。${removed[key]}。本次调用未执行。`);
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

  /** A member that was asked only for its opinion, between the turns of its answer. */
  private idleConsultations(p: AgentPrincipal) {
    if (p.role !== 'worker') return;
    const {store} = this.orchestrator;
    const own = store.listTasks().filter(t => t.assignee === p.agentId);
    if (own.length && own.every(t => store.getSetting('consult:' + t.taskId))) return own;
  }

  private menu(principal: AgentPrincipal) {
    const org = this.orchestrator, {store} = org;
    const {role,agentId} = principal;
    const active = org.getActiveExecutionContextForAgent(agentId);
    const task = active && store.getTask(active.taskId);
    const exchange = hasExchange();
    if (!task) {
      if (this.idleConsultations(principal)) return sessionCatalog(role,'consult');
      const chat = role === 'chief' && org.inChiefChat;
      return sessionCatalog(role,role === 'worker' ? 'idle' : 'normal',{
        exchange, goals:chat, configure:chat, saveDocument:org.canSaveDocument(agentId),
      });
    }
    if (store.getSetting('consult:' + task.taskId)) return sessionCatalog(role,'consult');
    const opinion = givesOpinion(store,task);
    return sessionCatalog(role,'task',{
      exchange, opinion, repoWrite:task.repoWrite, saveDocument:org.canSaveDocument(agentId,task),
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
    const choices = name==='agora_configure' ? [args] : name==='agora_collaborate' && Array.isArray(args.members) ? args.members : [];
    const engines = new Set<'codex-app-server'|'agy-acp'|'claude-code'>();
    for (const m of choices) if (typeof m?.model==='string') {
      for (const engine of ['codex-app-server','agy-acp','claude-code'] as const)
        if (m.adapter===undefined || m.adapter===engine) engines.add(engine);
    }
    if (engines.size) {
      await Promise.allSettled([...engines].map(engine=>this.orchestrator.models.discover(engine)));
      signal?.throwIfAborted();
    }
    const result=this.callTool(token,name,args,signal);
    if(name==='agora_context' && args.view==='resources'){
      const {observeDevices}=await import('@agora/core');
      return {...await result as object,devices:await observeDevices()};
    }
    return result;
  }

  callTool(token: string, toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal): unknown {
    const principal = this.authenticate(token);
    checkParameters(toolName, args);
    const actorKey = formatAgentActorKey(principal.agentId);
    const commandId = typeof args.commandId === 'string' && args.commandId ? args.commandId : `cmd-${randomUUID().slice(0, 8)}`;

    const org = this.orchestrator;
    const { store, policyGate } = org;
    const text = (key: string) => typeof args[key] === 'string' ? args[key] : undefined;

    const action = String(args.action ?? (toolName === 'agora_board' ? 'read' : ''));
    const execution = org.getActiveExecutionContextForAgent(principal.agentId);
    const activeConsultTaskId = execution && store.getSetting('consult:' + execution.taskId) ? execution.taskId : null;
    const idleConsultTasks = !execution && this.idleConsultations(principal);
    if ((activeConsultTaskId || idleConsultTasks) && toolName !== 'agora_context' && !(toolName==='agora_collaborate' && action==='report' && activeConsultTaskId))
      throw new PolicyForbiddenError('直接审阅只可读取指定材料并向 Chief 回复');
    if (toolName === 'agora_library') return readLibrary(org, args, principal, signal);
    switch (toolName) {
      case 'agora_context': {
        const activeExecution = execution;
        if ((activeConsultTaskId || idleConsultTasks) &&
            Object.keys(args).length) throw new PolicyForbiddenError('仅可读取当前指定任务');
        if (args.taskId!==undefined && (args.evidenceRef!==undefined || (args.view!==undefined && args.view!=='results') || !text('taskId')?.trim()))
          throw new PolicyForbiddenError('读取报告时请单传 taskId 或 evidenceRef，可附 offset 和 limit');
        const lookup=args.evidenceRef!==undefined || args.taskId!==undefined;
        const view=args.view==='results' && lookup ? undefined : args.view;
        if (view==='knowledge') {
          const {waveId,limit=3}=args;
          if (principal.role!=='chief'||(!execution&&!org.inChiefChat)||
              Object.keys(args).some(k=>!['view','waveId','limit','commandId'].includes(k))||
              waveId!==undefined && (typeof waveId!=='string'||!waveId.trim())||
              typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>20)
            throw new PolicyForbiddenError('仅 Chief 可查询知识沉淀，选传 waveId 和 limit（1 至 20）');
          return {captures:org.knowledge.history(waveId,limit)};
        }
        if (args.waveId!==undefined) throw new PolicyForbiddenError('waveId 仅用于 knowledge 视图');
        if (view === 'goals') {
          if (principal.role!=='chief' || execution || !org.inChiefChat ||
              Object.keys(args).some(k=>!['view','commandId'].includes(k)))
            throw new PolicyForbiddenError('只有用户与 Chief 的直接对话可查看跨目标控制状态');
          return {goals:goalStatus(org).map(g=>({...g,tasks:store.listTasks({waveId:g.waveId}).map(t=>({
            taskId:t.taskId,member:t.assignee,status:t.status,revision:t.revision,
          }))})),control:'仅当前用户明确要求暂停时可调用 pause，指定 waveId。恢复需由用户本人确认。'};
        }
        if (view === 'resources') {
          return {holders:store.heldResources()};
        }
        if (view === 'channel') {
          if (args.evidenceRef !== undefined) throw new PolicyForbiddenError('请单独读取交付物');
          const scopeId = principal.role==='chief' ? 'root' : 'project:'+principal.projectId;
          policyGate.assertCanReadChannel(principal, scopeId);
          const limit = Number.isSafeInteger(args.limit) ? Math.max(1,Math.min(200,Number(args.limit))) : 20;
          return {scopeId,messages:store.listChannelMessages(scopeId,limit,0,actorKey)};
        }
        if (Object.keys(args).some(k => k !== 'view' && k !== 'commandId' && k !== 'evidenceRef' && k!=='taskId' &&
            !((lookup || view === 'history' || view === 'tasks' || view === 'results' || view === 'assignment') && (k === 'offset' || k === 'limit'))) ||
            (view !== undefined && (args.evidenceRef !== undefined || typeof view !== 'string' || !['assignment','tasks','history','roster','results'].includes(view))))
          throw new PolicyForbiddenError('请选择 assignment、tasks、history、roster、results 或单传 evidenceRef');
        if (view === 'assignment' || view === 'results' || lookup) {
          const task = execution && store.getTask(execution.taskId);
          const chat=!execution && principal.role==='chief' && org.inChiefChat && view!=='assignment';
          if (!chat && (!task || task.status !== 'running' || task.assignee !== principal.agentId))
            throw new PolicyForbiddenError('只可查询当前任务的协作记录');
          const reader=task ?? {chiefId:principal.agentId};
          const {offset=0,limit=view==='results'?100:6000} = args;
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
              typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
            throw new PolicyForbiddenError('offset 必须是非负整数，limit 必须是正整数');
          const paged=args.offset!==undefined || args.limit!==undefined;
          const page=(total:number)=>paged?{offset,total,...(offset+limit<total&&{nextOffset:offset+limit})}:{};
          if (view==='assignment' && task) {
            const body=task.acceptanceCriteria;
            return {taskId:task.taskId,title:task.title,revision:task.revision,
              acceptanceCriteria:paged?body.slice(offset,offset+limit):body,...page(body.length)};
          }
          if (view === 'results') {
            const builds=task ? sharedBuilds(store,task) : [];
            const results=visibleResults(store,reader);
            // A short first page should contain the most recent handoff, even
            // after months of Chief assignments. Keep worker ordering stable.
            if (principal.role==='chief') results.reverse();
            return {results:paged?results.slice(offset,offset+limit):results,...page(results.length),...(builds.length && {builds})};
          }
          const ref = args.taskId===undefined ? text('evidenceRef') :
            visibleResults(store,reader).find(r=>r.taskId===args.taskId)?.evidenceRef;
          const result = ref && visibleResults(store,reader,ref)[0];
          if (!result) {
            const refs=visibleResults(store,reader).slice(-8).map(({taskId,evidenceRef})=>({taskId,evidenceRef}));
            throw new PolicyForbiddenError('该引用不可读或已失效。请用 view=results 查询。可用引用 '+JSON.stringify(refs));
          }
          if (args.offset === undefined && args.limit === undefined) {
            if (execution) org.noteReportRead(execution.attemptId,ref!);
            return result;
          }
          const body = result.evidence ?? '';
          if (execution) org.noteReportRead(execution.attemptId,ref!,{offset,limit,total:body.length});
          return {...result,...page(body.length),evidence:body.slice(offset,offset+limit)};
        }
        if (view === 'roster') {
          const wave = org.memberWave(principal.agentId);
          return {agents:store.listPrincipals().filter(p => p.active)
            .map(({agentId, role}) => ({agentId,role,busy:org.isAgentBusy(agentId)}))};
        }
        const chief = principal.role === 'chief';
        const mapTask = (task:ReturnType<typeof store.listTasks>[number]) => {
          const {taskId,waveId,status,revision,title,assignee}=task;
          const current=!!execution && execution.waveId===waveId && !activeConsultTaskId;
          return {taskId,waveId,assignee,...(chief?{}:{title}),status,revision,...org.taskPhase(task),
            ...(current && {checkpoint:store.getSetting('checkpoint:'+taskId),
              devices:store.heldResources().filter(h=>h.taskId===taskId).map(h=>h.name),
              pauseNotice:store.getSetting('pauseNotice:'+taskId)})};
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
          tasks = !waveId && view !== 'history' ? [] : store.listTasks({ waveId }).map(mapTask);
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
            principal: {workspaceId: principal.workspaceId, agentId: principal.agentId, role: principal.role},
            activeExecution, tasks: tasks.slice(Math.max(0, end - size), end), totalTasks: count, offset, limit: size,
            ...(end > size && {moreTasks: 'view=' + view + ' offset=' + (offset + size) + ' limit=' + size}),
          };
        }
        return {
          principal: {workspaceId: principal.workspaceId, agentId: principal.agentId, role: principal.role},
          activeExecution, tasks,
          ...(tasks.length<count && {moreTasks:'view=tasks',totalTasks:count}),
          ...(results && {results:results.slice(-8),...(results.length>8 && {moreResults:'view=results',totalResults:results.length})}),
        };
      }

      case 'agora_collaborate': return collaborate(org,principal,commandId,args);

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
        const task = execution ? store.getTask(execution.taskId) : null;
        if (task && (task.status!=='running' || task.assignee!==principal.agentId)) throw new PolicyForbiddenError('任务已结束');
        if (action !== 'read' && action !== 'write') throw new PolicyForbiddenError('未知的看板操作');
        if (args.artifact !== undefined) {
          if (action === 'write' && !org.canSaveDocument(principal.agentId,task))
            throw new PolicyForbiddenError('仅执行中的任务和 Chief 对话可以保存报告，请在最终答复中交付');
          return projectDocument(store,principal,task,args,signal);
        }
        // A task has its own board. Chief keeps its notes from before a goal on the council board.
        const scopeId = task ? sharedBoard(store,task) : principal.role==='chief' ? 'council' : 'project:'+principal.projectId;
        if (!task) policyGate.assertCanReadChannel(principal,scopeId);
        if (action === 'read') {
          const itemId = text('itemId');
          if (!itemId) return {indexOnly:true,items:store.listBoardIndex(scopeId)};
          const item = store.getBoardItem(scopeId,itemId);
          if (!item) return {items:[]};
          if (args.revision !== undefined && args.revision !== item.revision)
            throw new RevisionConflictError('board:' + itemId,Number(args.revision),item.revision);
          return {itemId,revision:item.revision,content:item.content};
        }
        const {replayed,result} = store.executeIdempotentCommand({
          actorKey,commandId,commandType:'board.write',payload:{...args,scopeId},
          handler: () => writeBoardItem(store,scopeId,principal,args),
        });
        return {replayed,...result};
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
        if (execution || principal.role !== 'chief' || !org.inChiefChat)
          throw new PolicyForbiddenError('仅在用户与 Chief 的直接对话中调整模型');
        if (action === 'list') return {profiles:org.models.profiles(),catalogs:org.models.catalogs,members:org.models.list()};
        const agent = text('agent');
        if (action !== 'update' || !agent || !(args.adapter || args.model || args.effort))
          throw new PolicyForbiddenError('update 需要 agent 和 adapter、model 或 effort');
        const preset = ModelScopeSchema.safeParse(agent);
        if (preset.success) return org.models.refresh({scope:preset.data,choice:{adapter:args.adapter,model:args.model,effort:args.effort}});
        const choice = args.model && !args.adapter
          ? catalogChoice(String(args.model),org.models.catalogs,undefined,ModelChoiceSchema.shape.effort.parse(args.effort))
          : ModelChoiceSchema.parse(args);
        return org.models.select(agent,choice,principal);
      }
      default:
        throw new PolicyForbiddenError(`Unhandled MCP tool "${toolName}"`);
    }
  }
}
