import type { LibraryMount } from '@agora/protocol';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { invalid, deny, conflict } from '../support.js';
import { fileLimit } from '../library-files.js';
import { candidates } from './candidates.js';
import { localSnapshot, readerDomain } from './cache.js';
import { keyOf, type Base, type Draft } from './edits.js';
import { header, parentOf, type Parent } from './identity.js';
import { digest, isText, isArticle, type Article } from './snapshot.js';
import { material, type Change, unsafeKnowledge } from './material.js';

type Snapshot = NonNullable<ReturnType<typeof localSnapshot>>;
export type Context = {home:string; store:WorkspaceStateStore; project:string; sources:LibraryMount[]; guard:()=>void};
export const domainOf=(ctx:Context,s:LibraryMount)=>keyOf(ctx.store.workspaceId,ctx.project,
  ctx.store.getProject(ctx.project)?.epoch,ctx.store.getProject(ctx.project)?.rootDir,s.libraryUid,readerDomain(ctx.home,s));

export function reconcile(base:Base,local:string|null,now:Base|undefined,path:string) {
  if(now===undefined)return 'unknown';
  if(base && now && base.uid!==now.uid)return 'replaced';
  if(now && now.path!==path)return 'moved';
  if((base?.sha??null)===(now?.sha??null))return 'editable';
  if((now?.text??null)===local)return 'same-content';
  return 'conflict';
}

export function layerState(p:Parent,parent:Snapshot|undefined) {
  if(!parent)return 'unavailable';
  const {identity,manifest}=parent;
  if(identity.private || identity.uid!==p.libraryUid)return 'broken';
  if(manifest.revision<p.revision)return 'behind';
  if(manifest.revision===p.revision && manifest.version!==p.version)return 'history-mismatch';
  const a=manifest.articles[identity.docs.indexOf(p.docUid)];
  if(!a)return 'broken';
  if(p.mode==='extension' && a.sha256!==p.sha256)return 'needs-review';
  return 'matched';
}

export function anchor(s:LibraryMount,snap:Snapshot,a:Article):Parent {
  const {identity,manifest}=snap;
  return {source:s.id,libraryUid:identity.uid,docUid:identity.docs[manifest.articles.indexOf(a)]!,
    revision:manifest.revision,version:manifest.version,sha256:a.sha256,mode:'extension'};
}

function withTarget<T>(ctx:Context,s:LibraryMount,fn:(snap:Snapshot|undefined,domain:string)=>T) {
  const snap=localSnapshot(ctx.home,s), domain=domainOf(ctx,s);
  try {
    const result=fn(snap,domain);
    snap?.valid();
    ctx.guard();
    return result;
  } finally {snap?.close();}
}

function current(snap:Snapshot|undefined,id:string,path:string):Base|undefined {
  if(!snap)return;
  const a=snap.manifest.articles.find(x=>x.id===id);
  const occupied=snap.manifest.articles.find(x=>x.path===path);
  if(occupied && occupied.id!==id && !a)return null;
  if(!a)return null;
  return {uid:snap.identity.docs[snap.manifest.articles.indexOf(a)]!,path:a.path,
    version:snap.manifest.version,text:snap.read(a).toString(),sha:a.sha256};
}

export function parentState(ctx:Context,fields:Record<string,unknown>,s:LibraryMount) {
  const p=parentOf(fields,!!s.private);
  if(!p)return;
  const parent=ctx.sources.find(v=>v.id===p.source && !v.private);
  if(!parent)return 'inaccessible';
  return withTarget(ctx,parent,snap=>layerState(p,snap));
}

function state(ctx:Context,s:LibraryMount,snap:Snapshot|undefined,domain:string,id:string,path:string) {
  const latest=ctx.store.knowledge.get(domain,id);
  const d=latest?.discard ? undefined : latest;
  const rev=latest?.rev??0;
  const remote=current(snap,id,path);
  const collision=snap?.manifest.articles.find(a=>a.path===path&&a.id!==id);
  const status=collision?'path-conflict':d ? reconcile(d.base,d.target,remote,path) : 'clean';
  const ref='edit:'+keyOf(domain,snap?.identity.uid,id,path,rev,collision?.sha256,remote?.uid,remote?.path,remote?.sha,remote===undefined);
  const dependency=d?.target ? parentState(ctx,header(d.target),s) : undefined;
  return {d,remote,rev,ref,status,dependency};
}

export function editView(ctx:Context,s:LibraryMount,args:Record<string,unknown>,actor:string) {
  const {store,project}=ctx;
  return withTarget(ctx,s,(snap,domain)=>{
    const edits=store.knowledge;
    const common={sourceId:s.id,projectId:project,view:args.view??'draft',action:args.action};
    if(args.action==='list') {
      const rows=edits.list(domain).map(d=>{
        const {ref,status,dependency}=state(ctx,s,snap,domain,d.docId,d.path);
        return {docId:d.docId,path:d.path,rev:d.rev,ref,status,dependency,deleted:d.target===null};
      });
      return {...common,drafts:rows,requests:edits.operations(domain)};
    }
    const saving=args.action==='save';
    const text=args.content;
    const fields=typeof text==='string'?header(text):{};
    const atPath=args.path===undefined?undefined:edits.list(domain).find(d=>d.path===args.path)?.docId;
    const docId=args.docId??fields.id??atPath??snap?.manifest.articles.find(a=>a.path===args.path)?.id??args.path;
    if(typeof docId!=='string'||!docId.trim()||docId.length>1024||/\p{C}/u.test(docId))
      invalid('INVALID_DRAFT','请选择文档 ID 或路径');
    const path=args.path??edits.get(domain,docId)?.path??snap?.manifest.articles.find(a=>a.id===docId)?.path;
    if(typeof path!=='string'||!isArticle(path)) invalid('INVALID_DRAFT','需要 knowledge/ 下的 Markdown 逻辑路径');
    if(!saving) {
      if(args.revision!==undefined && (!Number.isSafeInteger(Number(args.revision))||Number(args.revision)<1))
        invalid('INVALID_REVISION','无效的草稿修订');
      const {d,remote,rev,ref,status,dependency}=state(ctx,s,snap,domain,docId,path);
      if(args.ref!==undefined && args.ref!==ref) conflict('STALE_DRAFT','草稿或基线已改变');
      const selected=args.revision!==undefined ? edits.get(domain,docId,Number(args.revision)) : d;
      if(args.revision!==undefined && !selected)invalid('NO_DRAFT','未找到指定草稿修订');
      return {...common,path,docId,rev,ref,status,dependency,revision:selected?.rev,
        content:selected?selected.target:remote?.text,deleted:selected?.target===null,
        evidence:selected?edits.evidence(domain,selected):[],
        ...(args.view==='diff' && {base:selected?.base?.text,remote:remote?.text,remoteVersion:remote?.version})};
    }
    const {expected,resolve,candidateId}=args;
    if(!Number.isSafeInteger(expected)||Number(expected)<0) invalid('EXPECTED_REVISION','保存需指定预期修订，新建用 0');
    if(resolve!==undefined && !['rebase','discard','delete','restore'].includes(String(resolve)))invalid('INVALID_DRAFT','未知的草稿操作');
    const command=String(args.commandId??keyOf(domain,args));
    if(resolve==='restore' && !Number.isSafeInteger(Number(args.revision)))invalid('NO_DRAFT','请指定修订号');
    return store.executeIdempotentCommand({actorKey:actor as import('@agora/protocol').ActorKey,commandId:command,commandType:'knowledge.save',
      payload:{domain,args},handler:()=>{
        ctx.guard();
        const {d,remote,rev,ref,status}=state(ctx,s,snap,domain,docId,path);
        if(d && d.path!==path)conflict('ID_COLLISION','请使用草稿的原路径');
        if(expected!==rev || (rev || remote || args.ref!==undefined) && ref!==args.ref)
          conflict('STALE_DRAFT','请先用 read --view draft 核对最新修订与 ref');
        const discard=resolve==='discard';
        if(!discard && (status==='path-conflict'||remote && remote.path!==path))conflict('ID_COLLISION','目标 ID 或路径已被占用');
        if(!discard && d && (d.path!==path || status==='replaced'||status==='moved'))
          conflict('IDENTITY_CHANGED','文档已换代或移动，请另存新 ID 或明确放弃旧稿');
        if(!discard && d && (status==='conflict'||status==='same-content') && resolve!=='rebase')
          conflict('EDIT_CONFLICT','请对照三方正文，然后明确换基或另存');
        if(resolve==='rebase' && (remote===undefined || d?.base && !remote))
          conflict('UNKNOWN_BASE','缺少可换基的目标身份');
        if(discard && !d) invalid('NO_DRAFT','没有可放弃的修订');
        const prior=resolve==='restore'?edits.get(domain,docId,Number(args.revision)):undefined;
        if(resolve==='restore' && !prior)invalid('NO_DRAFT','请指定要恢复的修订');
        const target=discard||resolve==='delete'?null:prior?prior.target:text;
        if(target===null && !discard && !remote)invalid('NO_DOCUMENT','删除需指定已发布的文档');
        if(target!==null) {
          if(typeof target!=='string'||!target.trim()||Buffer.byteLength(target)>fileLimit||
             !isText(Buffer.from(target))||Buffer.from(target).toString()!==target || unsafeKnowledge(path,target))
            invalid('INVALID_DRAFT','草稿必须是脱敏的 UTF-8 正文，最多 128 KiB');
          const meta=header(target);
          if((meta.id??path)!==docId)invalid('INVALID_ID','草稿 ID 与目标不同');
          if(!s.private && (meta.scope==='project'||meta.localEvidence || meta.evidenceRef))
            deny('共享稿必须独立提炼，不能含项目证据引用');
          if(meta.links!==undefined && (!Array.isArray(meta.links)||meta.links.some(k=>typeof k!=='string')))
            invalid('INVALID_LINKS','links 需要文档 ID 数组');
          const dependency=parentState(ctx,meta,s);
          if(dependency && dependency!=='matched') conflict('PARENT_CHANGED','请核对父项 · '+dependency);
        }
        const candidate=candidateId ? candidates(store,project,'').find(c=>c.id===candidateId) : undefined;
        if(candidateId && !candidate)invalid('INVALID_CANDIDATE','候选不存在或已失效');
        if(edits.list(domain).some(other=>other.path===path && other.docId!==docId))
          conflict('ID_COLLISION','本地已有其他同路径草稿');
        const base=resolve==='rebase'||!d?remote??null:d.base;
        const next:Draft={docId,path,rev:rev+1,base,target,actor,discard,
          version:resolve==='rebase'||!d?snap?.manifest.version??'':d.version};
        edits.append(domain,rev,next,candidate ? candidate.evidenceRef:undefined);
        const nextRef=state(ctx,s,snap,domain,docId,path).ref;
        return {...common,path,docId,rev:next.rev,ref:nextRef,discard,local:true};
      }}).result;
  });
}

export function sqlMaterial(ctx:Context,s:LibraryMount,paths:unknown) {
  if(!Array.isArray(paths)||!paths.length||paths.length>64||paths.some(p=>typeof p!=='string'||!isArticle(p)))
    invalid('INVALID_DRAFT','需要一组 SQL 草稿的逻辑路径');
  return withTarget(ctx,s,(snap,domain)=>{
    if(!snap)invalid('NO_SNAPSHOT','请先同步目标库');
    const drafts=ctx.store.knowledge.list(domain);
    const revisions:number[]=[];
    const changes:Change[]=paths.map(path=>{
      const row=drafts.find(d=>d.path===path);
      if(!row)invalid('NO_DRAFT','没有此目标库的 SQL 草稿，请先 save');
      const {status,dependency,remote}=state(ctx,s,snap,domain,row.docId,path);
      if(status!=='editable'||dependency && dependency!=='matched'||!row.version)
        conflict('EDIT_CONFLICT','目标或父项需核对 · '+(dependency??status));
      revisions.push(row.rev);
      return {path,content:row.target,before:remote?.text??null};
    });
    const result=material(s,snap.manifest.version,changes);
    return {selected:result,binding:keyOf(domain,snap.identity.uid,revisions,paths)};
  });
}
