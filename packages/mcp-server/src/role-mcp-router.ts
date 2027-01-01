import { acceptanceContext, deliveryContext, goalStatus, hasExchange, unresolved } from '@agora/core';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentPrincipal } from '@agora/protocol';
import { formatAgentActorKey, ModelChoiceSchema, ModelScopeSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator, catalogChoice, closest, givesOpinion, readLibrary, shareBuild, sharedBuilds, visibleResults, collaborate, chiefTask,
  PolicyForbiddenError, projectDocument,
} from '@agora/core';
import type { AgentTokenAuthority } from './token-auth.js';
import { sessionCatalog, toolParameters, type McpToolDescriptor } from './catalog.js';

/** The longest report returned in one piece. A longer one comes in pages. */
const REPORT_PAGE = 16000;
export type { McpToolDescriptor } from './catalog.js';

// Ignoring a misspelled restriction would run the call without it, so refuse the call and name the parameter.
// Engines do not check arguments against the schema. Some let the model write them freehand.

function checkParameters(tool: string, args: Record<string, unknown>) {
  const known = toolParameters.get(tool);
  if (!known) return;
  for (const [key, value] of Object.entries(args)) {
    if (value == null) continue;
    if (!known.has(key)) {
      const guess = tool==='agora_collaborate' && key==='model' ? 'members' : closest(key, known.keys());
      throw new PolicyForbiddenError(`不支持参数 ${key.slice(0, 80)}，${guess ? `是否想用 ${guess}` : '可用参数 ' + [...known.keys()].join('、')}。本次调用未执行。`);
    }
    if (known.get(key) === 'boolean' && typeof value !== 'boolean')
      throw new PolicyForbiddenError(`${key} 应为 true 或 false。本次调用未执行。`);
  }
}

function goalPage(org:AgoraOrchestrator,args:Record<string,unknown>) {
  const {store}=org;
  const {waveId,includeEnded=false,offset=0,limit=waveId?40:10}=args;
  if (Object.keys(args).some(k=>!['view','waveId','includeEnded','offset','limit','commandId'].includes(k)) ||
      (waveId!==undefined && (typeof waveId!=='string'||!waveId.trim())) || typeof includeEnded!=='boolean' ||
      typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0 ||
      typeof limit!=='number' || !Number.isSafeInteger(limit) || limit<1 || limit>100)
    throw new PolicyForbiddenError('goals 可传 waveId、includeEnded、offset 和 limit（1 至 100）');
  const all=goalStatus(org,waveId);
  const resources=new Map<string,string[]>();
  for (const h of store.heldResources()) resources.set(h.taskId,[...resources.get(h.taskId)??[],h.name]);
  const goals=[];
  let bytes=0;
  for (const {pausedTasks,ended,...g} of waveId?all:all.slice(offset,offset+limit)) {
    const tasks=store.listTasks({waveId:g.waveId});
    const finished=tasks.filter(t=>['succeeded','failed','cancelled','timed_out'].includes(t.status));
    const ids=new Set(finished.map(t=>t.taskId));
    const selected=tasks.filter(t=>!ids.has(t.taskId));
    if (includeEnded) selected.push(...finished.reverse());
    const paused=new Map(pausedTasks.map(t=>[t.taskId,t]));
    const from=waveId?offset:0;
    const rows=selected.slice(from,from+(waveId?limit:40)).map(t=>{
      const a=!t.helper && acceptanceContext(store,t);
      return {
        taskId:t.taskId,member:t.assignee,status:t.status,revision:t.revision,
        ...(a && {acceptance:{state:a.state,passed:a.passed,total:a.total,open:a.open}}),
        ...(!ids.has(t.taskId) && {...paused.get(t.taskId),resources:resources.get(t.taskId)??[],
          lastActivityAt:store.activity.get(t.taskId)?.at??t.updatedAt}),
      };
    });
    const goal={...g,...(includeEnded && {ended}),taskCount:tasks.length,endedTaskCount:finished.length,
      succeededCount:finished.filter(t=>t.status==='succeeded').length,
      failedCount:finished.filter(t=>t.status==='failed'||t.status==='timed_out').length,
      tasks:rows,nextTaskOffset:from+rows.length<selected.length?from+rows.length:null};
    // Return whole goals only. A busy overview can continue at the next
    // wave, while a single wave can be paged independently.
    bytes+=Buffer.byteLength(JSON.stringify(goal));
    if (!waveId && goals.length && bytes>18000) break;
    goals.push(goal);
  }
  return {goals,offset,nextOffset:waveId?goals[0]?.nextTaskOffset??null:offset+goals.length<all.length?offset+goals.length:null,
    control:'按 nextOffset 续查。单个目标有 nextTaskOffset 时，传 waveId 和该 offset 读取后续任务。整个目标的暂停仍受用户控制。'};
}

export class RoleScopedMcpRouter {
  constructor(private readonly orchestrator: AgoraOrchestrator, private readonly tokenAuthority: AgentTokenAuthority) {}

  authenticate(token: string): AgentPrincipal {
    const claimed = this.tokenAuthority.verify(token);
    return this.orchestrator.policyGate.assertPrincipalActive(claimed);
  }

  private menu(principal: AgentPrincipal) {
    const org = this.orchestrator, {store} = org;
    const {role,agentId} = principal;
    const active = org.getActiveExecutionContextForAgent(agentId);
    const task = active && store.getTask(active.taskId);
    const exchange = hasExchange();
    if (!task) {
      // Talking with the user or reading its messages, a member has one menu: both go on in the same session.
      const chat = !!org.chatOf(agentId);
      return sessionCatalog(role,role === 'worker' && !chat ? 'idle' : 'normal',{
        exchange, chat, stopReview:!!org.chatOf(agentId)?.stopReview, stall:!!org.chatOf(agentId)?.stall,
        configure:org.inChat(agentId) && role === 'chief', saveDocument:chat,
      });
    }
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
    const chat = !execution && !!org.chatOf(principal.agentId);
    if (toolName === 'agora_library') return readLibrary(org, args, principal, signal);
    switch (toolName) {
      case 'agora_context': {
        const activeExecution = execution;
        if(args.view==='unresolved'){
          if(principal.role!=='chief'||(!execution&&!chat) ||
            Object.keys(args).some(k=>!['view','cursor','limit','taskId','waveId','includeClosed','from','to','commandId'].includes(k)))
            throw new PolicyForbiddenError('仅 Chief 可以分页盘点历史来源');
          return unresolved(store,args,principal.agentId,execution?.waveId);
        }
        if (args.taskId!==undefined && (args.evidenceRef!==undefined || (args.view!==undefined && args.view!=='results') || !text('taskId')?.trim()))
          throw new PolicyForbiddenError('读取报告时请单传 taskId 或 evidenceRef，可附 offset 和 limit');
        const lookup=args.evidenceRef!==undefined || args.taskId!==undefined;
        const view=args.view==='results' && lookup ? undefined : args.view;
        if (view==='knowledge') {
          const {waveId,limit=3}=args;
          if (principal.role!=='chief'||(!execution&&!chat)||
              Object.keys(args).some(k=>!['view','waveId','limit','commandId'].includes(k))||
              waveId!==undefined && (typeof waveId!=='string'||!waveId.trim())||
              typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>20)
            throw new PolicyForbiddenError('仅 Chief 可查询知识沉淀，选传 waveId 和 limit（1 至 20）');
          return {captures:org.knowledge.history(waveId,limit)};
        }
        if (view === 'goals') {
          if (principal.role!=='chief' || (!execution && !chat))
            throw new PolicyForbiddenError('只有 Chief 可查看跨目标控制状态');
          return goalPage(org,args);
        }
        if (args.waveId!==undefined || args.includeEnded!==undefined) throw new PolicyForbiddenError('waveId 仅用于 knowledge 或 goals，includeEnded 仅用于 goals');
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
            !(view==='assignment' && k==='brief' && typeof args.brief==='boolean') &&
            !((lookup || view === 'history' || view === 'tasks' || view === 'results' || view === 'assignment') && (k === 'offset' || k === 'limit'))) ||
            (view !== undefined && (args.evidenceRef !== undefined || typeof view !== 'string' || !['assignment','tasks','history','roster','results'].includes(view))))
          throw new PolicyForbiddenError('请选择 assignment、tasks、history、roster、results 或单传 evidenceRef');
        if (view === 'assignment' || view === 'results' || lookup) {
          const task = execution && store.getTask(execution.taskId);
          if (!(chat && view!=='assignment') && (!task || task.status !== 'running' || task.assignee !== principal.agentId))
            throw new PolicyForbiddenError('只可查询当前任务的协作记录');
          const reader=task ?? {chiefId:principal.agentId};
          const {offset=0,limit=view==='results'?100:6000} = args;
          if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
              typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
            throw new PolicyForbiddenError('offset 必须是非负整数，limit 必须是正整数');
          const paged=args.offset!==undefined || args.limit!==undefined;
          const page=(total:number)=>paged?{offset,total,...(offset+limit<total&&{nextOffset:offset+limit})}:{};
          if (view==='assignment' && task) {
            const delivery=deliveryContext(store,task);
            if(args.brief) return {taskId:task.taskId,revision:task.revision,delivery};
            const body=task.acceptanceCriteria;
            return {taskId:task.taskId,title:task.title,revision:task.revision,delivery,acceptance:acceptanceContext(store,task),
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
          const body = result.evidence ?? '';
          // Only after verifying this exact report, include its own root receipt.
          // Following up grants no access to unrelated task histories.
          const delivered=store.getTask(result.taskId);
          const receipt=delivered && !delivered.helper && acceptanceContext(store,delivered);
          const acceptance=receipt && receipt.final?{state:receipt.state,total:receipt.total,passed:receipt.passed,
            open:receipt.open,items:receipt.items.map(i=>({id:i.id,title:i.title,state:i.state,build:i.candidate?.build,
              ...(i.decision && {due:i.decision.due,owner:i.decision.owner})}))}:undefined;
          // A long report comes a page at a time, unless the reader asks for more.
          if (!paged && body.length <= REPORT_PAGE) {
            if (execution) org.noteReportRead(execution.attemptId,ref!);
            return acceptance?{...result,acceptance}:result;
          }
          const size = paged ? limit : REPORT_PAGE;
          if (execution) org.noteReportRead(execution.attemptId,ref!,{offset,limit:size,total:body.length});
          return {...result,...(acceptance && {acceptance}),offset,total:body.length,...(offset+size<body.length && {nextOffset:offset+size}),
            evidence:body.slice(offset,offset+size)};
        }
        if (view === 'roster') {
          return {agents:store.listPrincipals().filter(p => p.active)
            .map(({agentId, role}) => ({agentId,role,busy:org.isAgentBusy(agentId)}))};
        }
        const chief = principal.role === 'chief';
        const mapTask = (task:ReturnType<typeof store.listTasks>[number]) => {
          const {taskId,waveId,status,revision,title,assignee}=task;
          const current=!!execution && execution.waveId===waveId;
          return {taskId,waveId,assignee,...(chief?{}:{title}),status,revision,...org.taskPhase(task),
            ...(current && {checkpoint:store.getSetting('checkpoint:'+taskId),
              devices:store.heldResources().filter(h=>h.taskId===taskId).map(h=>h.name),
              pauseNotice:store.getSetting('pauseNotice:'+taskId)})};
        };
        const waveId = view === 'history' ? undefined : org.memberWave(principal.agentId);
        let tasks = !waveId && view !== 'history' ? [] : store.listTasks({ waveId }).map(mapTask);
        const results=execution && !view ? visibleResults(store,store.getTask(execution.taskId)!) : undefined;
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

      case 'agora_task': return chiefTask(org,principal,commandId,args);
      case 'agora_collaborate': return collaborate(org,principal,commandId,args);

      case 'agora_board': {
        if (args.versioned!==undefined && (args.artifact===undefined || action!=='write'))
          throw new PolicyForbiddenError('versioned 仅适用于写入 artifact 文档');
        if (args.file!==undefined && args.artifact===undefined) {
          const active=execution && store.getTask(execution.taskId);
          if (!active || active.assignee!==principal.agentId || action!=='write' ||
              typeof args.file!=='string'||typeof args.versionRef!=='string'||!execution ||
              Object.keys(args).some(k=>!['file','versionRef','action','commandId'].includes(k)))
            throw new PolicyForbiddenError('执行中可单独传 file 和 versionRef 共享构建文件');
          return shareBuild(store,active,args.file,args.versionRef,signal);
        }
        const task = execution ? store.getTask(execution.taskId) : null;
        if (task && (task.status!=='running' || task.assignee!==principal.agentId)) throw new PolicyForbiddenError('任务已结束');
        if (action !== 'read' && action !== 'write') throw new PolicyForbiddenError('未知的看板操作');
        if (args.artifact === undefined)
          throw new PolicyForbiddenError('请用 artifact 指定共享文档（* 列出全部），执行中共享构建文件只传 file 和 versionRef');
        if (action === 'write' && !org.canSaveDocument(principal.agentId,task))
          throw new PolicyForbiddenError('仅执行中的任务和与用户的对话可以保存报告，请在最终答复中交付');
        return projectDocument(store,principal,task,args,signal);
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
        if (execution || principal.role !== 'chief' || !org.inChat(principal.agentId))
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
