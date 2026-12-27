import { editView, sqlMaterial, type Context } from './knowledge/working.js';
import { historical, projectView } from './knowledge/layers.js';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentPrincipal } from '@agora/protocol';
import type { AgoraOrchestrator } from './orchestrator.js';
import { AgoraCoreError } from './errors.js';
import { conflict, deny, invalid, physicalPath } from './support.js';
import { cacheStatus, offlineLibrary } from './exchange/offline.js';
import { exchangeContext, runExchange } from './exchange/bridge.js';
import { localBytes, localIndex, localRoot, projectRoot, validPath } from './library-files.js';
import { exchangeEnabled, libraryHome, libraryRegistry } from './library-registry.js';
import { candidates, resolveCandidate } from './knowledge/candidates.js';
import { assess, linkSubmission } from './knowledge/assessment.js';
import { draftMaterial, proposalMaterial } from './knowledge/material.js';
import { memberActions, memberRequest } from './knowledge/member.js';
import { passage, queryShared } from './knowledge/query.js';
import { byteLimit, digest, isText } from './knowledge/snapshot.js';

const stale = () => conflict('LIBRARY_CHANGED', '资料版本已改变，请重新搜索');
let active = 0;

const commons = (home:string) => resolve(process.env.AGORA_COMMONS_DIR || join(home, 'commons'));

export const hasExchange = () => exchangeEnabled(libraryHome());

// Discovery only. Reads still validate the actual project, checkout and file.
export function hasLibrary(root?: string, workspace = '', project = '') {
  const home = libraryHome();
  if (exchangeEnabled(home)) return true;
  if (existsSync(commons(home)) || root && ['knowledge','skills','tools'].some(section => existsSync(join(root,'.agora',section)))) return true;
  try { return libraryRegistry(home, workspace, project).sources.length > 0; }
  catch { return true; } // Let the query report a malformed policy without breaking the entire tool menu.
}

// Keep model input and Remote navigation separate from local CLI-only operations
// such as confirming a send, accepting an amendment and restoring a version.
const agentFields = new Map<string,string[]>([
  ['search',['query','tag','scope','limit']],
  ['read',['id','offset','limit','ref','scope']],
  ['write',['id','expected','title','content','tags','scope','kind','target','base','localOnly']],
  ['push',['id','expected']],
  ['feedback',['id','vote','hardware']],
  ['withdraw',['id','base']],
]);

function exchangeArgs(action:string,args:Record<string,unknown>,localAccess:boolean) {
  if (action==='sources') return {action};
  const scope = !localAccess || args.scope==='shared' ? 'shared' : undefined;
  if (action==='read') {
    const {id,docId,path,ref,offset,limit,sourceId} = args;
    const oldPath=typeof path==='string' ? path.replace(/^knowledge\/(.+)\.md$/,'$1') : undefined;
    const legacy=typeof sourceId==='string' && typeof docId==='string' ? 'agora://'+sourceId+'/'+docId : docId;
    return {action,id:id ?? legacy ?? oldPath,ref,offset,limit,scope};
  }
  if (action==='search' || action==='list') {
    const {query,tag,limit} = args;
    return {action,query,tag,limit,scope};
  }
  if (!localAccess) deny('远程只可读取共享缓存');
  const {workspaceId,projectId,operatorId,commandId,exchange,remoteRead,...params} = args;
  return params;
}

// The caller chooses a scope and an optional registered library ID.
export async function readLibrary(org: AgoraOrchestrator, args: Record<string,unknown>, actor?: AgentPrincipal, connection?: AbortSignal, operator = false) {
  if (active >= 8) conflict('LIBRARY_BUSY', '资料查询繁忙，请稍后重试');
  const actionName = String(args.action ?? (args.path != null ? 'read' : 'list'));
  const network = args.exchange === true || ['push','feedback','sync','assess'].includes(actionName) || memberActions.has(actionName);
  const signal = AbortSignal.any([org.librarySignal(actor?.agentId), AbortSignal.timeout(network ? 30000 : 8000), ...(connection ? [connection] : [])]);
  active++;
  try {
    signal.throwIfAborted();
    const execution=actor && actionName==='read' && org.getActiveExecutionContextForAgent(actor.agentId);
    const projectId=execution&&org.store.getTask(execution.taskId)?.projectId;
    const provenance=projectId?readProvenance(org,projectId):undefined;
    const result = await queryLibrary(org, args, actor, signal, operator);
    signal.throwIfAborted();
    if (actor) org.policyGate.assertPrincipalActive(actor);
    if (execution && actor && result && typeof result==='object' && 'content' in result && 'ref' in result) {
      if (org.getActiveExecutionContextForAgent(actor.agentId)?.attemptId!==execution.attemptId) stale();
      if (provenance) recordRead(org,execution,args,result as Record<string,unknown>,provenance);
    }
    return result;
  } catch (error) {
    if (signal.aborted) invalid('LIBRARY_CANCELLED', '资料查询已取消或超时，请缩小范围后重试');
    if (error instanceof AgoraCoreError) throw error;
    invalid('LIBRARY_UNAVAILABLE', '资料不可用，请检查文件与目录权限');
  } finally { active--; }
}

async function queryLibrary(org: AgoraOrchestrator, args: Record<string,unknown>, actor: AgentPrincipal | undefined, signal: AbortSignal, operator: boolean) {
  const caller = actor && org.policyGate.assertPrincipalActive(actor);
  const action = args.action ?? (args.path != null ? 'read' : 'list');
  const search = action === 'search';
  const sync = action === 'sync';
  const dismiss = action === 'dismiss';
  const assessment = action==='assess' || action==='review' && [args.proposalId,args.path,args.paths].some(v=>v!==undefined);
  const member = assessment || typeof action === 'string' && memberActions.has(action);
  const sharedOnly = member || sync || action === 'sources' || args.sourceId !== undefined || args.prefix !== undefined ||
    args.docId !== undefined || args.tag !== undefined || args.kind !== undefined ||
    (typeof args.ref === 'string' && args.ref.includes('@'));
  const scope = args.scope ?? (dismiss ? 'project' : sharedOnly || (search || args.ref) && !args.projectId ? 'shared' : 'project');
  if (dismiss && scope !== 'project') invalid('INVALID_SCOPE', '候选处理仅适用于项目范围');

  const task = caller && org.getActiveExecutionContextForAgent(caller.agentId);
  const assigned = caller?.projectId ?? (task && org.store.getTask(task.taskId)?.projectId);
  const choices = !assigned && !args.projectId ? org.store.listProjects('active') : [];
  const projectId = String(args.projectId ?? assigned ?? (choices.length===1 ? choices[0]!.projectId : ''));
  if (caller && caller.role !== 'chief' && projectId !== (assigned ?? '')) deny('请选择自己的项目');
  const path = typeof args.path === 'string' ? args.path : undefined;
  const assertWriter = () => {
    if (operator && !actor) return;
    const live = task && org.store.getTask(task.taskId);
    if (!live || !task || !caller || caller.role!=='chief' || org.isReadOnlyTask(live) || live.repoWrite===false ||
        !org.canSaveDocument(caller.agentId,live) || org.parallel.state(live.taskId)?.verify ||
        org.getActiveExecutionContextForAgent(caller.agentId)?.attemptId!==task.attemptId ||
        org.store.getSetting<string[]>('org.frozen')?.includes(live.projectId))
      deny('仅执行可写任务的 Chief 可以同步、写稿、推送、反馈或撤回');
    org.policyGate.assertPrincipalActive(caller);
  };
  const query = String(args.query ?? '').trim().toLowerCase();
  const terms = query.split(/\s+/);
  if ((search && !query) || query.length > 256 || (search && terms.length > 12))
    invalid('INVALID_LIBRARY_QUERY', '请输入搜索内容，最多 256 个字符、12 个关键词');

  const home = libraryHome();
  const project = projectId ? org.store.getProject(projectId) : undefined;
  if (projectId && project?.status !== 'active') deny('项目不可用');
  const enabled=exchangeEnabled(home);
  const offline=!enabled || (args.scope==='local' && ['search','read','list'].includes(String(action)));
  const freshMenu=!!caller && !enabled && ['search','read','write'].includes(String(action)) &&
    !args.path && !args.sourceId && !args.view && !args.docId &&
    !hasLibrary(project?.rootDir ?? org.store.getSetting<string>('root'),org.workspaceId,projectId);
  if (enabled || args.exchange===true || freshMenu) {
    // Only the authenticated local CLI can use operator actions. No request field
    // can upgrade a model or a Remote reader to that role.
    const local = operator && !actor;
    if (typeof action !== 'string') invalid('INVALID_LIBRARY_ACTION','请指定知识操作');
    if (caller && assigned && assigned !== projectId) deny('请使用当前任务所属项目');
    if (local && args.exchange !== true && (dismiss || action === 'list' && args.scope === 'project')) {
      if (!projectId) invalid('MISSING_PROJECT','请用 --project 选择项目');
      if (dismiss) {
        if (typeof args.candidateId !== 'string') invalid('INVALID_CANDIDATE','请指定候选 ID');
        return {scope,projectId,action,candidate:resolveCandidate(org.store,projectId,args.candidateId,'dismissed',
          typeof args.message==='string' ? args.message : undefined)};
      }
      return {scope,projectId,action,files:[],candidates:candidates(org.store,projectId,query,args.all===true)};
    }
    const read = ['sources','search','read','list'].includes(action);
    if (caller) {
      if (!task && caller.role !== 'chief') deny('请在当前任务中查阅知识');
      const fields = agentFields.get(action);
      if (!fields || Object.keys(args).some(k => !['action','projectId','commandId',...fields].includes(k)))
        deny('知识工具仅支持 search、read、write、push、feedback、withdraw，请使用当前动作的参数');
    } else if (!read && (!local || args.exchange !== true)) {
      deny('该操作仅可通过本机 agora kb 执行');
    }
    if (!local && !actor && (args.scope && args.scope !== 'shared' || args.view != null || args.all != null))
      deny('远程只可读取共享缓存');
    if (read && args.scope !== undefined && args.scope !== 'shared' && args.scope !== 'local')
      invalid('INVALID_SCOPE','查询已发布版请用 scope=shared，同时查个人稿件请省略 scope');
    if (args.view !== undefined && !['effective','raw'].includes(String(args.view)))
      invalid('INVALID_VIEW','请使用 agora kb show 或 history 查看工作稿与历史');
    const guard = () => {
      signal.throwIfAborted();
      const current = projectId && org.store.getProject(projectId);
      if (exchangeEnabled(home)!==enabled || project && (!current || current.status !== 'active' ||
        project.epoch !== current.epoch || project.rootDir !== current.rootDir)) stale();
      if (caller) {
        org.policyGate.assertPrincipalActive(caller);
        if (task && org.getActiveExecutionContextForAgent(caller.agentId)?.attemptId !== task.attemptId) stale();
        if (!read) {
          assertWriter();
          if (!task || org.parallel.state(task.taskId) || assigned !== projectId ||
              projectRoot(org, projectId, caller).checkout === 'worktree')
            deny('临时副本请通过本机候选交付');
        }
      }
    };
    guard();
    const params = exchangeArgs(action,args,local || !!actor);
    const ctx={home,workspace:org.workspaceId,project:projectId,projectEpoch:project?.epoch,
      operator:local,agent:!!actor,signal,guard};
    if (action==='status' && local) {
      const registry=libraryRegistry(home,org.workspaceId,projectId);
      return {workspace:org.workspaceId,project:projectId,projectEpoch:project?.epoch,
        sources:['local',...(enabled?['shared']:registry.sources.map(s=>s.id))],
        capture:registry.capture,captureSource:registry.captureSource,
        cache:enabled?cacheStatus(exchangeContext(ctx)):undefined};
    }
    const result = offline ? offlineLibrary(ctx,params) : await runExchange(ctx,params);
    guard();
    if (!result || typeof result !== 'object') invalid('EXCHANGE_RESPONSE','知识服务响应无效');
    if (action === 'sources') return {...result,exchange:true};
    if ((local || caller) && args.scope !== 'shared' && projectId && (search || action === 'read')) {
      const related = search ? candidates(org.store,projectId,query) :
        candidates(org.store,projectId,'').filter(c=>'id' in result && c.relatedId===result.id);
      if (related.length) return {...result,localCandidates:related.slice(0,10)};
    }
    return result;
  }
  if (args.commitSha !== undefined || args.version !== undefined || args.root !== undefined || args.remote !== undefined)
    invalid('INVALID_LIBRARY_REF', '共享库只接受已登记来源和搜索结果返回的 ref');
  if (scope !== 'shared' && scope !== 'project' && scope !== 'local') invalid('INVALID_SCOPE','请选择 shared、project 或 local');
  const registry=libraryRegistry(home,org.workspaceId,projectId);
  const owner=registry.rules?.projectLibrary;
  const localAccess=operator || !!actor;
  const targets=registry.sources.filter(s=>!s.private || localAccess && s.id===owner);
  const visible=targets.filter(s=>s.id===owner||!registry.rules?.imports||registry.rules.imports.includes(s.id));
  const guard=()=>{
    signal.throwIfAborted();
    registry.check();
    const current=projectId && org.store.getProject(projectId);
    if(project && (!current||current.status!=='active'||current.epoch!==project.epoch||current.rootDir!==project.rootDir))stale();
    if(actor)org.policyGate.assertPrincipalActive(actor);
  };
  const sql:Context|undefined=owner && localAccess && project?{home,project:projectId,store:org.store,sources:visible,guard}:undefined;
  const selected=visible.find(s=>s.id===(args.sourceId??owner));
  if(action==='save'||args.view==='draft'||args.view==='diff') {
    if(!sql||!selected)deny('请在已绑定 SQL 私库的本机项目操作');
    if(!['save','read','list'].includes(String(action)))invalid('INVALID_DRAFT','草稿仅可保存、列出或读取');
    if(actor||action==='save')assertWriter();
    if(actor && (assigned!==projectId||projectRoot(org,projectId,actor).checkout==='worktree'))deny('工作副本只能留下候选');
    if(action==='save' && org.store.getSetting<string[]>('org.frozen')?.includes(projectId))deny('项目已冻结');
    return editView(sql,selected,args,actor?'agent:'+actor.agentId:'user:cli');
  }
  if(args.view==='history'){
    if(!sql||!selected||action!=='read'||!operator)deny('请在本机读取已授权的历史版本');
    return historical(sql,selected,args,signal);
  }
  if(args.view!==undefined && !['raw','effective'].includes(String(args.view)))invalid('INVALID_VIEW','无此知识视图');
  const sqlRead=(search||action==='list'||action==='read') && scope!=='local' &&
    (!path||path.startsWith('knowledge/')) && (scope==='project'||args.view!==undefined||String(args.ref??'').startsWith('layer:')||
      args.scope===undefined && args.sourceId===undefined && !(typeof args.ref==='string'&&args.ref.includes('@'))||
      selected?.private && args.sourceId!==undefined);
  if(sql && sqlRead)return projectView(sql,{...args,action});
  if(args.view!==undefined)deny('请选择已绑定 SQL 私库的项目');
  if(sharedOnly && scope!=='shared')invalid('INVALID_SCOPE','这些参数仅适用于共享库');
  if (dismiss) {
    if (!operator && !actor) deny('候选处理仅限本机操作人或项目成员');
    if (actor) assertWriter();
    if (!projectId) invalid('MISSING_PROJECT', '请用 --project 指定要处理候选的项目');
    if (typeof args.candidateId !== 'string' || !args.candidateId.trim()) invalid('INVALID_CANDIDATE', '请指定候选 ID');
    const updated = resolveCandidate(org.store, projectId, args.candidateId, 'dismissed',
      typeof args.message === 'string' ? args.message : undefined);
    return { scope: 'project', projectId, action: 'dismiss', candidate: updated };
  }
  if (member) {
    if (actor && action==='assess' && (args.proposalId!==undefined || args.projectId!==undefined && args.projectId!==assigned))
      deny('服务端提案请由本机操作人执行 /library assess <提案ID> --source <库名>，Chief 仅可评审当前项目草稿');
    if (!operator && (!actor || action!=='assess')) deny('审核操作仅限本机操作人');
    assertWriter();
  } else if (sync) {
    const allowed = ['action','scope','commandId','sourceId',...(operator ? ['workspaceId','projectId','operatorId'] : [])];
    if (Object.keys(args).some(key=>!allowed.includes(key)))
      invalid('INVALID_LIBRARY_ACTION','sync 只同步已配置的共享库，无需路径、远端或版本参数');
    assertWriter();
  } else if (action === 'sources') {
    if (args.query != null || args.path != null || args.ref != null) invalid('INVALID_LIBRARY_ACTION', 'sources 只列出共享库');
  } else if (action === 'read') {
    const byDocId = scope === 'shared' && typeof args.docId === 'string' && !!args.docId.trim() && path === undefined;
    if (!byDocId && (!path || !validPath(path) || (scope === 'shared' && !path.startsWith('knowledge/'))))
      invalid('INVALID_LIBRARY_PATH', '需要所选资料库中的相对文件名');
  } else if ((!search && action !== 'list') || args.path != null || args.ref != null)
    invalid('INVALID_LIBRARY_ACTION', '请选择 list、search 或 read，只有 read 接受 path 和 ref');
  if (scope === 'shared') {
    const sources=sql?visible:targets.filter(s=>!s.private);
    if(sql && actor && (member||sync) && (assigned!==projectId||projectRoot(org,projectId,actor).checkout==='worktree'))
      deny('临时副本请通过候选交付');
    if(sql && actor && action==='assess' && selected?.private)deny('私库评审必须由本机操作人授权');
    const needsProject = action === 'submit' || action === 'admit' || (assessment && (action === 'assess' || args.proposalId === undefined));
    if (needsProject && !projectId && org.store.listProjects('active').length > 1)
      invalid('MISSING_PROJECT', '工作区有多个活跃项目，请用 --project 指定项目');
    const draft = action === 'submit' || action === 'admit' || assessment && args.proposalId===undefined
      ? projectRoot(org, projectId, caller) : undefined;
    const check = () => {
      signal.throwIfAborted();
      registry.check();
      if (project) {
        const current = org.store.getProject(projectId);
        if (current?.status !== 'active' || project.epoch !== current.epoch || project.rootDir !== current.rootDir) stale();
      }
      if (draft) {
        const current = projectRoot(org, projectId, caller);
        if (draft.root !== current.root || draft.binding !== current.binding) stale();
      }
      if (sync || member) assertWriter();
    };
    if (assessment) {
      const source=sources.find(s=>s.id===args.sourceId);
      if (!source) invalid('LIBRARY_ID','请用 --source 指定当前可用的库');
      const allowed=['action','sourceId','scope','commandId','workspaceId','projectId','operatorId',
        ...(draft ? ['paths','path'] : ['proposalId']),...(action==='assess' ? ['case','fresh','double'] : [])];
      if (Object.keys(args).some(k=>!allowed.includes(k)) || args.paths!==undefined && args.path!==undefined ||
          [args.double,args.fresh].some(v=>v!==undefined && typeof v!=='boolean') ||
          args.case!==undefined && (typeof args.case!=='string' || !registry.rules?.cases?.some(c=>c.id===args.case)))
        invalid('INVALID_LIBRARY_ACTION','请选择一个提案或一组草稿及已登记的用例');
      if (draft) {
        if(sql) {
          const {selected:m,binding}=sqlMaterial(sql,source,args.paths??[args.path]);
          return assess(org,m,projectId,binding,registry.rules,args,true,signal,check);
        }
        const m=await draftMaterial(home,source,draft.root,args.paths ?? [args.path],signal);
        return assess(org,m,projectId,draft.binding,registry.rules,args,true,signal,check);
      }
      const {proposal}=await memberRequest(home,sources,{action:'review',sourceId:source.id,proposalId:args.proposalId},!!actor,undefined,signal,check);
      const m=proposalMaterial(source,proposal);
      const report=await assess(org,m,projectId,project?.epoch,registry.rules,args,
        proposal.state==='pending' && proposal.current===m.base,signal,check);
      return action==='review' ? {...report,proposal} : {...report,author:m.proposal!.author,proposalId:m.proposal!.id};
    }
    if (member) {
      const response = await memberRequest(home,sources,args,!!actor,draft?.root,signal,check,
        (m,p)=>linkSubmission(org.store,projectId,m,p),async m=>{
          const {assessment}=await assess(org,m,projectId,sql && selected?sqlMaterial(sql,selected,args.paths??[args.path]).binding:draft?.binding,registry.rules,args,true,signal,check);
          if (!assessment) return '本机无评审记录';
          if (assessment.ready) return '准入前技术评审已完成';
          const gaps=[
            ...assessment.documents.filter(d=>d.state!=='本篇通过').map(d=>d.state),
            ...(assessment.reviewers.some(r=>r.flags?.some(f=>f!=='passed')) ? ['整批评审存在例外'] : []),
            ...(!assessment.current ? ['材料已过期'] : assessment.status!=='succeeded' ? ['评审未完成'] : []),
          ];
          return '管理员直接准入，技术证据仍有缺口 · '+[...new Set(gaps.length ? gaps : ['尚未满足技术条件'])].join('、');
        },sql);
      if (!('preview' in response) && (action === 'submit' || action === 'admit') && projectId && typeof args.candidateId === 'string' && args.candidateId.trim()) {
        try {
          resolveCandidate(org.store, projectId, args.candidateId, 'promoted', undefined, String((response.proposal as {id?:unknown})?.id ?? ''));
        } catch { /* Submission already succeeded; never fail it over candidate bookkeeping. */ }
      }
      return response;
    }
    const sharedResult = await queryShared(home, (sync||action==='sources'||args.sourceId)?sources:sources.filter(s=>!s.private), args, String(action), query, projectId, signal, check);
    if (action === 'read' && (operator || actor) && 'docId' in sharedResult && typeof sharedResult.docId === 'string') {
      const targetProjects = projectId ? [projectId] : org.store.listProjects('active').map(p => p.projectId);
      const related = targetProjects.flatMap(pid => candidates(org.store, pid, '').filter(c => c.relatedId === sharedResult.docId));
      if (related.length) return {...sharedResult, localCandidates: related};
    }
    return sharedResult;
  }
  const checkout = scope === 'project' ? projectRoot(org, projectId, caller) : undefined;
  const root = await localRoot(checkout?.root ?? commons(home));
  const location = checkout ? {scope, projectId: projectId || undefined, checkout: checkout.checkout, label: '项目草稿 · 未发布'}
    : {scope, label: '本机资料 · 未发布'};
  const checkBinding = () => {
    if (!checkout) return;
    const current = projectRoot(org, projectId, caller);
    if (checkout.root !== current.root || checkout.binding !== current.binding) stale();
  };
  if (path) {
    const bytes = await localBytes(root ?? deny('资料目录不可用'), path, signal);
    checkBinding();
    if (!isText(bytes)) deny('仅支持 UTF-8 文本资料');
    const contentSha256 = digest(bytes), ref = 'sha256:' + contentSha256;
    if (args.ref !== undefined && args.ref !== ref) stale();
    return {...location, path, ref, contentSha256, content: bytes.toString('utf8')};
  }
  const local = root ? await localIndex(root, search, signal) : undefined;
  const files = local?.files ?? [];
  let skipped = local?.skipped ?? 0, truncated = !!local?.truncated;
  const available = !!root;
  if (!search) {
    const filtered = files.filter(f => validPath(f) && f.toLowerCase().includes(query)).sort();
    checkBinding();
    const lessons=projectId && checkout && (operator || actor) ? candidates(org.store,projectId,query,args.all === true) : [];
    return {...location, available, ...(lessons.length && {candidates:lessons}), files: filtered.slice(0,200), total: filtered.length, skipped, truncated: truncated || filtered.length > 200};
  }
  const ranked: {path: string; line: number; excerpt: string; contentSha256: string; ref: string; priority: number; density: number}[] = [];
  let scanned = 0, bytesRead = 0;
  for (const path of files) {
    signal.throwIfAborted();
    if (bytesRead >= byteLimit) { truncated = true; break; }
    let bytes: Buffer;
    try { bytes = await localBytes(root!, path, signal); }
    catch { signal.throwIfAborted(); skipped++; continue; }
    if (bytesRead + bytes.length > byteLimit) { truncated = true; break; }
    bytesRead += bytes.length;
    if (!isText(bytes)) { skipped++; continue; }
    scanned++;
    const hit = passage(bytes.toString(), terms);
    if (!hit) continue;
    const contentSha256 = digest(bytes);
    ranked.push({path, line: hit.line, excerpt: hit.excerpt, contentSha256, ref: 'sha256:' + contentSha256,
      priority: hit.priority, density: hit.density});
  }
  checkBinding();
  ranked.sort((a, b) => b.priority - a.priority || b.density - a.density);
  const hits = ranked.slice(0, 20).map(({priority, density, ...hit}) => hit);
  return {...location, available, hits, scanned, skipped, bytesRead, truncated: truncated || ranked.length > hits.length};
}

// A receipt identifies one returned page, never a search, annotation, or a model decision.
interface ReadReceipt {
  key:string; taskId:string; revision:number; attemptId:string; projectId:string; epoch:number;
  source:string; identity:string; id:string; ref:string; offset:number; size:number; sha:string;
  request:Record<string,unknown>;
}
// Snapshot the binding before the read. A source registration unrelated to
// this page can change without invalidating the reference.
function readProvenance(org:AgoraOrchestrator,projectId:string) {
  const home=libraryHome(),project=org.store.getProject(projectId);
  if (!project || project.status!=='active') return stale();
  const root=physicalPath(project.rootDir);
  const enabled=exchangeEnabled(home);
  const ctx=enabled?exchangeContext({home,workspace:org.workspaceId,project:projectId,
    operator:true,agent:false,signal:new AbortController().signal,guard:()=>{}}):undefined;
  const registry=!enabled?libraryRegistry(home,org.workspaceId,projectId):undefined;
  const base=[org.workspaceId,projectId,project.epoch,root,home];
  const local=commons(home);
  return (request:Record<string,unknown>,source:string)=>{
    const legacy=registry?.sources.find(s=>s.id===source);
    const origin=request.exchange ? (request.scope==='local'?['offline']:ctx?[ctx.origin,ctx.account]:null)
      : legacy?[legacy.id,legacy.origin,legacy.libraryUid,legacy.reader]
      : request.scope==='local'?['local',local]:['project'];
    return digest(JSON.stringify([...base,source,origin]));
  };
}

function recordRead(org:AgoraOrchestrator,execution:{taskId:string;attemptId:string},args:Record<string,unknown>,
  result:Record<string,unknown>,provenance:ReturnType<typeof readProvenance>) {
  const {taskId,attemptId}=execution;
  const task=org.store.getTask(taskId), attempt=org.store.getAttempt(attemptId);
  const {content,ref}=result;
  if (!task || !attempt || task.revision!==attempt.taskRevision || attempt.status!=='running' ||
    typeof content!=='string' || typeof ref!=='string' || !ref || !content || result.target ||
    (args.projectId && args.projectId!==task.projectId)) return;
  const projectId=task.projectId;
  const source=String(result.sourceId??result.scope??'project');
  const id=String(result.id??result.docId??result.path??'');
  if (!id) return;
  const offset=Number(result.offset??0);
  const request:Record<string,unknown>={projectId,action:'read',ref};
  if (ref.startsWith('kb:')) {
    Object.assign(request,{exchange:true,id,offset,limit:content.length,
      ...(source==='local'?{scope:'local'}:source==='kb'||args.scope==='shared'?{scope:'shared'}:{})});
  } else {
    for (const k of ['scope','sourceId','docId','path','view','offset','limit']) {
      if (['string','number'].includes(typeof args[k])) request[k]=args[k];
    }
    if (typeof result.sourceId==='string') request.sourceId=result.sourceId;
    if (typeof result.offset==='number') request.offset=result.offset;
    if (result.scope==='shared'||result.scope==='local'||result.scope==='project') request.scope=result.scope;
  }
  // A disposable checkout must never be silently substituted with the project root.
  if (result.checkout==='worktree') return;
  const identity=provenance(request,source);
  if (identity!==readProvenance(org,projectId)(request,source)) stale();
  const sha=digest(content), size=content.length;
  const key=digest(JSON.stringify([taskId,attemptId,identity,source,id,ref,offset,size,sha]));
  const slot='readPages:'+taskId;
  const pages=org.store.getSetting<ReadReceipt[]>(slot)??[];
  if (pages.some(p=>p.key===key)) return;
  pages.push({key,taskId,revision:task.revision,attemptId,projectId,epoch:task.projectEpoch??1,source,identity,id,ref,offset,size,sha,request});
  org.store.setSetting(slot,pages);
  org.store.appendEvent('task.source_read',{taskId,attemptId});
}

export function readSources(org:AgoraOrchestrator, taskId:string) {
  return (org.store.getSetting<ReadReceipt[]>('readPages:'+taskId)??[])
    .map(({key,attemptId,revision,source,id,ref,offset,size})=>({key,attemptId,revision,source,id,ref,offset,size}));
}

export async function reread(org:AgoraOrchestrator,taskId:string,key:string,signal?:AbortSignal) {
  const page=org.store.getSetting<ReadReceipt[]>('readPages:'+taskId)?.find(p=>p.key===key);
  if (!page || page.taskId!==taskId || org.store.getProject(page.projectId)?.epoch!==page.epoch ||
    readProvenance(org,page.projectId)(page.request,page.source)!==page.identity) return stale();
  const result=await readLibrary(org,page.request,undefined,signal,true) as Record<string,unknown>;
  if (page.identity!==readProvenance(org,page.projectId)(page.request,page.source) || result.ref!==page.ref ||
    (result.sourceId??result.scope??'project')!==page.source || (result.id??result.docId??result.path)!==page.id ||
    typeof result.content!=='string' || digest(result.content)!==page.sha || Number(result.offset??0)!==page.offset) return stale();
  return {id:page.id,ref:page.ref,offset:page.offset,content:result.content};
}
