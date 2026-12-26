import type { LibraryMount } from '@agora/protocol';
import { conflict, deny, invalid } from '../support.js';
import { localSnapshot, readerDomain, revokeCache } from './cache.js';
import { candidates } from './candidates.js';
import { keyOf } from './edits.js';
import { header, parentOf, uuid, verifyIdentity } from './identity.js';
import { passage } from './query.js';
import { verifyBody, verifyManifest, type Article } from './snapshot.js';
import { libraryToken } from './transport.js';
import { anchor, domainOf, layerState, type Context } from './working.js';
type Copy=NonNullable<ReturnType<typeof localSnapshot>>;

function page(text:string,args:Record<string,unknown>) {
  const offset=Number(args.offset??0),limit=Number(args.limit??16384);
  if(!Number.isSafeInteger(offset)||offset<0||offset>text.length||!Number.isSafeInteger(limit)||limit<1||limit>131072)
    invalid('LIBRARY_PAGE','无效的阅读范围');
  if(offset && !args.ref)invalid('LIBRARY_PAGE','翻页需要原文引用');
  let end=Math.min(offset+limit,text.length);
  if(end<text.length && /[\uD800-\uDBFF]/.test(text[end-1]!)) end++;
  return {content:text.slice(offset,end),offset,totalChars:text.length,...(end<text.length && {nextOffset:end})};
}

export async function historical(ctx:Context,s:LibraryMount,args:Record<string,unknown>,signal:AbortSignal) {
  const {at,uid,libraryUid}=args;
  if(typeof at!=='string'||!/^[a-f0-9]{64}$/.test(at)||typeof uid!=='string'||!uuid.test(uid)||
      typeof libraryUid!=='string'||!uuid.test(libraryUid)) invalid('INVALID_HISTORY','请指定版本摘要、库和文档的唯一身份');
  const domain=readerDomain(ctx.home,s);
  const res=await fetch(s.origin+'/v1/libraries/'+s.id+'/history/'+libraryUid+'/'+at+'/'+uid,{
    signal,redirect:'error',headers:{Authorization:'Bearer '+libraryToken(ctx.home,s.reader??s.id)}});
  ctx.guard();
  if(readerDomain(ctx.home,s)!==domain) deny('读授权已变化');
  if(res.status===401||res.status===403)revokeCache(ctx.home,s);
  if(!res.ok)deny('该历史版本不可用');
  const raw=await res.json() as ReturnType<import('./store.js').KnowledgeStore['historical']>;
  const m=verifyManifest(raw.manifest,s.id);
  const ident=verifyIdentity(m,raw.identity),a=m.articles[ident.docs.indexOf(uid)];
  if(m.version!==at||ident.uid!==libraryUid||s.libraryUid&&s.libraryUid!==libraryUid||!a||ident.private!==!!s.private)deny('历史记录身份不匹配');
  verifyBody(a,Buffer.from(raw.content));
  const ref='history:'+keyOf(domain,libraryUid,uid,at);
  if(args.ref && args.ref!==ref)conflict('STALE_REF','历史版本已改变');
  ctx.guard();
  return {view:'history',sourceId:s.id,path:a.path,version:at,docId:a.id,ref,...page(raw.content,args)};
}

export function projectView(ctx:Context,args:Record<string,unknown>) {
  const {sources,store,project}=ctx;
  const books=new Map<string,Copy>();
  const unavailable:string[]=[];
  const action=args.action??(args.path?'read':'list');
  const query=String(args.query??'').trim().toLowerCase();
  const terms=query.split(/\s+/);
  if(query.length>256||terms.length>12||action==='search'&&!query)invalid('INVALID_QUERY','请输入检索关键词');
  const effective=args.view==='effective'||(!args.view&&!args.sourceId);
  const rows:{s:LibraryMount;book:Copy;a:Article}[]=[];
  try {
    for(const s of sources) {
      try {
        const book=localSnapshot(ctx.home,s);
        if(!book) {unavailable.push(s.id);continue;}
        books.set(s.id,book);
        for(const a of book.manifest.articles)rows.push({s,book,a});
      }catch(error) {
        if(args.sourceId===s.id)throw error;
        unavailable.push(s.id);
      }
    }
    const selected=args.sourceId??(!effective?sources.find(s=>s.private)?.id:undefined);
    if(selected && !books.has(String(selected))) deny('所选来源不可用，请同步');
    const vector=keyOf(store.workspaceId,project,store.getProject(project)?.epoch,
      [...books.values()].map(b=>[b.domain,b.identity.uid,b.manifest.version]));
    const raw=(s:LibraryMount,book:Copy,a:Article)=>({sourceId:s.id,docId:a.id,path:a.path,
      version:book.manifest.version,revision:book.manifest.revision,size:a.size,contentSha256:a.sha256,
      ref:'layer:'+keyOf(vector,s.id,a.id,a.sha256),anchor:anchor(s,book,a)});
    const describe=({s,book,a}:typeof rows[number])=>{
      const info=book.meta(a);
      const meta=header(book.read(a).toString());
      const parent=parentOf(meta,!!s.private);
      const foreign=parent && books.get(parent.source);
      const status=parent?layerState(parent,foreign):rows.some(r=>r.s!==s&&r.a.id===a.id)?'same-id':'standalone';
      const layers=[raw(s,book,a)];
      if(parent&&foreign&&status==='matched'){
        const parentArticle=foreign.manifest.articles[foreign.identity.docs.indexOf(parent.docUid)]!;
        parentOf(header(foreign.read(parentArticle).toString()),false);
        layers.unshift(raw(sources.find(b=>b.id===parent.source)!,foreign,parentArticle));
      }
      const identity=keyOf(book.identity.uid,anchor(s,book,a).docUid);
      const evidence=s.private?store.knowledge.localHistory(domainOf(ctx,s),a.id,a.sha256,identity)
        .filter(ref=>store.getArtifact(ref)!==null):[];
      return {...raw(s,book,a),...(evidence.length&&{localEvidence:evidence}),title:info.title,kind:info.kind,tags:info.tags,status,parent,
        layers:status==='matched'||!parent?layers:[],isolated:!!parent&&status!=='matched'};
    };
    // Collapse only an explicit, live relation. An equal ID by itself never hides a result.
    const extensions=new Map<string,typeof rows>();
    if(effective && !selected) for(const row of rows.filter(r=>r.s.private)) {
      const p=parentOf(header(row.book.read(row.a).toString()),true);
      if(!p||layerState(p,books.get(p.source))!=='matched') continue;
      const key=keyOf(p.source,p.docUid);
      extensions.set(key,[...(extensions.get(key)??[]),row]);
    }
    const children=(r:typeof rows[number])=>extensions.get(keyOf(r.s.id,anchor(r.s,r.book,r.a).docUid))??[];
    const common={action,scope:'project',projectId:project,view:effective?'effective':'raw',unavailable,
      available:!!books.size,partial:!!unavailable.length,label:'项目知识 · SQL'};
    const matches=rows.filter(({s,a})=>(!selected||selected===s.id)&&(!args.docId||args.docId===a.id)&&
      (!args.path||args.path===a.path)&&(!args.prefix||a.path.startsWith(String(args.prefix))));
    if(action==='read') {
      if(!args.path&&!args.docId&&!args.ref)invalid('NO_DOCUMENT','请选择文档 ID、路径或引用');
      const items=args.ref?matches.filter(({s,book,a})=>raw(s,book,a).ref===args.ref):matches;
      if(args.ref&&!items.length)conflict('STALE_REF','引用已失效，请重新搜索');
      const resolved=items.filter(r=>!children(r).some(c=>items.includes(c)));
      if(resolved.length!==1)invalid('AMBIGUOUS_DOCUMENT','请选择唯一来源和文档，不能自动合并同名卡');
      const item=resolved[0]!;
      return {...common,...describe(item),...(!effective&&page(item.book.read(item.a).toString(),args))};
    }
    type Result=ReturnType<typeof describe>&{matchedIn:string}&Partial<NonNullable<ReturnType<typeof passage>>>;
    const ranked=(a:Result,b:Result)=>(b.priority??0)-(a.priority??0)||(b.density??0)-(a.density??0)||
      (b.bm25Boost??0)-(a.bm25Boost??0);
    const found=new Map<string,Result>();
    const scores=new Map([...books].map(([id,book])=>[id,query?book.searchFts(terms):undefined]));
    let bytes=0,truncated=false;
    for(const r of matches) {
      const {s,book,a}=r,info=book.meta(a);
      if(args.kind&&args.kind!==info.kind ||args.tag&&!info.tags.includes(String(args.tag)))continue;
      if((action==='list'&&found.size>=200)||(bytes+=a.size)>16*1024*1024){truncated=true;break;}
      const text=book.read(a).toString();
      const hit=query?passage(text,terms,scores.get(s.id)?.get(a.path)):undefined;
      if(query&&!hit)continue;
      const targets=children(r);
      for(const target of targets.length?targets:[r]){
        const item=describe(target);
        const row={...item,matchedIn:s.id,...(!item.isolated||!effective?hit:{})};
        const previous=found.get(item.ref);
        if(!previous||ranked(row,previous)<0)found.set(item.ref,row);
      }
    }
    const lessons=action==='list'?candidates(store,project,query,args.all===true):[];
    const entries=[...found.values()];
    if(action==='search'){
      const hits=entries.sort(ranked).slice(0,20).map(({priority,density,bm25Boost,...hit})=>hit);
      return {...common,truncated:truncated||entries.length>hits.length,bytesRead:bytes,total:entries.length,hits};
    }
    return {...common,truncated,bytesRead:bytes,total:entries.length,entries,candidates:lessons};
  } finally {
    try {
      ctx.guard();
      for(const [id,b] of books){
        b.valid();
        const latest=localSnapshot(ctx.home,sources.find(s=>s.id===id)!);
        try {if(latest?.manifest.version!==b.manifest.version)conflict('STALE_REF','读取期间版本已变更');}
        finally {latest?.close();}
      }
    }finally{for(const b of books.values())b.close();}
  }
}
