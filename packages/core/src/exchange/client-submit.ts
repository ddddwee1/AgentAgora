import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { article, check, ExchangeError, hash, reports, screen, validId, votes,
  type ClientContext, type Receipt, type RequestBody } from './model.js';
import { atomic, cached, cursor, document, draft, isolateMissing, links, operation, put, settle,
  working, type Doc, type Frozen, type Operation } from './client-db.js';
import { payload, restricted } from './client-query.js';
import { pull, request } from './client-sync.js';

const positive = (n:unknown):n is number => typeof n==='number' && Number.isSafeInteger(n) && n>0;
const uuid = (op:unknown):op is string => typeof op==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(op);
const stale = '本机修订号已变化，请先读取并保留未提交的修改';
const changed = '共享版本已变化，请对照本机稿和最新正文再确认基准版本';
const personal = '该操作仅限本机本人';
const operator = (ctx:ClientContext) => check(ctx.operator && !ctx.agent, personal, 403);

// Similar titles are hints, never an automatic decision to overwrite or reuse.
function related(db:DatabaseSync,title:string,except?:string|null) {
  const folded=title.toLowerCase();
  const tokens=folded.match(/[\p{L}\p{N}_]{3,}/gu)??[];
  const rows=db.prepare(`SELECT id, json_extract(data,'$.title') AS title, base AS version
    FROM docs WHERE domain='shared' AND json_extract(data,'$.kind')='article'`).all() as
      {id:string; title:string; version:number}[];
  return rows.filter(r=>r.id!==except && (r.title.toLowerCase()===folded ||
      tokens.some(t=>r.title.toLowerCase().includes(t))))
    .sort((a,b)=>Number(b.title.toLowerCase()===folded)-Number(a.title.toLowerCase()===folded))
    .slice(0,5);
}

function checkPrivate(db:DatabaseSync,body:RequestBody) {
  const a=article(body);
  screen(a);
  const text=a.content.trim();
  const locked=db.prepare(`SELECT json_extract(data,'$.content') AS text FROM docs WHERE
    domain<>'shared' AND (isolated OR json_extract(data,'$.localOnly'))`);
  for (const row of locked.iterate()) {
    const other=String(row.text).trim();
    check(text!==other && !(other.length>=80 && text.includes(other)) &&
      !(text.length>=80 && other.includes(text)),'不可直接分享仅本机资料，请另行整理可共享的结论',403);
  }
}

export function write(db:DatabaseSync, ctx:ClientContext, args:RequestBody) {
  const {id,expected}=args;
  check(id===undefined || validId(id),'无效的工作稿编号');
  const old=id ? draft(db,id) : undefined;
  check(!old?.isolated, '已隔离的工作稿不能直接修改或分享',403);
  check(expected===(old?.rev??0),stale,409);
  if (id) check(!document(db,restricted(ctx),id),'受限项目资料不可直接修改或分享',403);
  const remote=old ? old.remote : id ? links(db,id)?.remote??id : null;
  const shared=remote ? document(db,cached,remote) : undefined;
  if (remote) {
    check(shared,'请先同步共享正文，新的私稿请省略编号',404);
    check(!ctx.agent || payload(shared).author===ctx.account,'请用补充或更正提供新证据',403);
    if (!old || args.base!==undefined) check(args.base===shared.base,changed,409);
  } else check(args.base===undefined || args.base===0,'新建不需要共享版本号');
  const base=Number(args.base??old?.base??0);
  const prior=old??shared;
  const current=prior ? payload(prior) : undefined;
  const {title=current?.title,content,tags=current?.tags,scope=current?.scope,
    kind=current?.kind,target=current?.target,localOnly=current?.localOnly??false}=args;
  check(typeof localOnly==='boolean','仅本机标记必须为布尔值');
  if (args.localOnly===false) operator(ctx);
  const a=article({title,content,tags,scope,kind,target});
  if (a.target) check(document(db,cached,a.target),'请先同步附注的目标条目',404);
  if (shared) check(a.kind===current!.kind && a.target===current!.target,'不能更改已发布条目的类型或目标');
  const key=old?.id??remote??randomUUID();
  const rev=(old?.rev??links(db,key)?.rev??0)+1;
  const frozen=db.prepare('SELECT phase FROM pending WHERE draft=?').get(key);
  if (frozen?.phase==='preview') db.prepare('DELETE FROM pending WHERE draft=?').run(key);
  else if (frozen) check(localOnly===current?.localOnly && base===old!.base,'请先查清未决操作再改分享策略或基准版本',409);
  const data={...a,localOnly};
  put(db,working,key,data,remote,rev,base);
  return {id:key,rev,base,localOnly,title:a.title,similar:related(db,a.title,remote)};
}

function build(db:DatabaseSync,ctx:ClientContext,args:RequestBody,op:string,agent:boolean):Frozen {
  const {id,action}=args;
  check(validId(id) && typeof action==='string','请指定有效的条目编号');
  const common={op,action,agent,epoch:cursor(db).epoch};
  const path='/v1/entries/'+id;
  if (action==='push') {
    const work=draft(db,id);
    check(work,'请先保存工作稿',404);
    check(!work.isolated && !payload(work).localOnly,'仅本机或隔离资料不能推送',403);
    check(args.expected===work.rev,stale,409);
    const a=article({...payload(work)});
    checkPrivate(db,{...a});
    if (a.target) check(document(db,cached,a.target),'附注目标不可用',409);
    const body:RequestBody={op,...a,agent};
    if (work.remote) {
      const shared=document(db,cached,work.remote);
      check(shared && shared.base===work.base,changed,409);
      check(!agent || payload(shared).author===ctx.account, '请提交补充或更正',403);
      body.base=work.base;
    }
    if (args.merge!==undefined || args.accept!==undefined || args.mergeBase!==undefined) {
      operator(ctx);
      check(work.remote && !agent,'此操作需要本人编辑已发布的条目');
      if (args.merge!==undefined) {
        check(validId(args.merge) && positive(args.mergeBase) && args.accept===undefined,'请指定来源和版本');
        check(document(db,cached,args.merge)?.base===args.mergeBase,changed,409);
        Object.assign(body,{merge:args.merge,mergeBase:args.mergeBase});
      } else {
        check(validId(args.accept) && args.mergeBase===undefined,'请选择附注编号');
        const note=document(db,cached,args.accept);
        check(note && payload(note).target===work.remote,'未找到此条目的附注',409);
        body.accept=args.accept;
        body.acceptBase=note.base;
      }
    }
    return {...common,draft:work.id,rev:work.rev,body,
      method:work.remote?'PUT':'POST',path:'/v1/entries'+(work.remote?'/'+work.remote:'')};
  }
  if (action==='feedback' || action==='report') {
    check(document(db,cached,id),'请先同步再反馈',404);
    const body:RequestBody={op};
    if (action==='feedback') {
      check(votes.some(v=>v===args.vote),'请选择有效的投票选项');
      body.vote=args.vote;
      if (args.hardware!==undefined) {
        check(args.vote==='tested' && ['ascend910','ascend950','cpu','gpu'].some(h=>h===args.hardware),'请使用预设硬件型号');
        body.hardware=args.hardware;
      }
    } else {
      operator(ctx);
      check(reports.some(r=>r===args.reason),'请选择预设的举报原因');
      body.reason=args.reason;
    }
    return {...common,path:path+'/'+action,method:'POST',body};
  }
  check(positive(args.base),'请指定当前版本号');
  if (action==='withdraw') {
    if (agent) {
      // A draft, an alias, or a private entry is never a withdrawal target.
      // The service checks ownership again, including any newly added or hidden notes.
      const shared=document(db,cached,id);
      check(shared,'请先同步并核对共享条目编号',404);
      check(shared.base===args.base,changed,409);
      const entry=payload(shared);
      check(!entry.accepted && entry.author===ctx.account && entry.contributors.every(c=>c===ctx.account),
        '只能撤回当前账号独立维护的知识',403);
    } else operator(ctx);
    return {...common,path,method:'DELETE',body:{op,base:args.base,...(agent && {agent:true})}};
  }
  operator(ctx);
  const {command,to,version}=args;
  check(action==='admin' && typeof command==='string' &&
    ['hide','restore','purge','undo','transfer','rollback'].includes(command),'未知的管理操作');
  const body:RequestBody={op,id,base:args.base};
  if (command==='transfer') { check(validId(to),'请选择账号'); body.to=to; }
  if (command==='rollback') { check(positive(version),'请选择版本'); body.version=version; }
  return {...common,path:'/v1/admin/'+command,method:'POST',body};
}

const confirmation = (ctx:ClientContext, frozen:string) => hash(JSON.stringify([ctx.origin,ctx.account,frozen]));

function freeze(db:DatabaseSync,ctx:ClientContext,args:RequestBody) {
  check(ctx.policy!=='off','共享写入已关闭',403);
  check(!cursor(db).revoked,'凭证已失效，请先重新授权并同步',401);
  if (args.op!==undefined) check(uuid(args.op),'请求号无效');
  if (args.confirm!==undefined) {
    operator(ctx);
    check(args.op,'确认需要原始请求号');
  }
  const work=args.action==='push' && validId(args.id) ? draft(db,args.id) : undefined;
  // Withdrawals have no local draft. Bind repeat calls to the original operation
  // by canonical ID, even if a pull has already removed the cached row.
  let prior=work && db.prepare('SELECT * FROM pending WHERE draft=?').get(work.id) as Operation|undefined;
  if (args.action==='withdraw' && validId(args.id)) {
    prior=db.prepare(`SELECT * FROM pending WHERE draft IS NULL
      AND json_extract(frozen,'$.method')='DELETE' AND json_extract(frozen,'$.path')=?
      AND (phase<>'preview' OR json_extract(frozen,'$.agent')=?)
      ORDER BY phase='preview',rowid DESC LIMIT 1`).get('/v1/entries/'+args.id,
        args.op ? null : Number(ctx.agent)) as Operation|undefined;
  }
  let old=args.op ? operation(db,args.op) : prior;
  if (args.op) check(old && (!prior || prior.op===args.op),'找不到该请求，请重新预览',409);
  // A fresh preview without an explicit operation may replace an unsent one.
  // A request that has reached the network is never superseded this way.
  if (!args.op && old?.phase==='preview') {
    const previous:Frozen=JSON.parse(old.frozen);
    if (previous.method!=='DELETE' || ctx.policy!=='ask' ||
        previous.body.base!==args.base || previous.epoch!==cursor(db).epoch) {
      db.prepare('DELETE FROM pending WHERE op=?').run(old.op);
      old=undefined;
    }
  }
  const original=old && JSON.parse(old.frozen) as Frozen;
  if (original) {
    check(original.action===args.action && original.draft===work?.id,'不可更换请求目标',409);
    check(!ctx.agent || original.agent,personal,403);
    if (old!.phase!=='preview') {
      if (original.method==='DELETE') {
        check(original.path==='/v1/entries/'+args.id && original.body.base===args.base,
          '请用原编号和版本核对未决撤回',409);
      } else if (!original.draft) {
        const current=build(db,ctx,args,original.op,original.agent);
        check(current.path===original.path && JSON.stringify(current.body)===JSON.stringify(original.body),
          '不可更换原操作的内容',409);
      } else check(args.merge===original.body.merge && args.accept===original.body.accept &&
        args.mergeBase===original.body.mergeBase,'不可更换原操作的内容',409);
      return {f:original,retry:true};
    }
  }
  const f=build(db,ctx,args,old?.op??randomUUID(),original?.agent??ctx.agent);
  const raw=JSON.stringify(f);
  const confirm=confirmation(ctx,raw);
  if (old) check(raw===old.frozen,'原操作已变化，请重新核对',409);
  if (args.confirm!==undefined) check(args.confirm===confirm,'确认内容已经变化，请重新预览',409);
  const ask=ctx.policy==='ask' || old?.phase==='preview';
  const phase=ask && !args.confirm?'preview':'sending';
  db.prepare('INSERT OR REPLACE INTO pending VALUES(?,?,?,?,NULL)').run(f.op,f.draft??null,raw,phase);
  if (phase==='preview') {
    if (ctx.agent) return {op:f.op,status:'pending',message:'仅留在本机，请本人用 agora kb pending 核对'};
    const preview={op:f.op,method:f.method,path:f.path,body:f.body,confirm,
      ...(work && {similar:related(db,payload(work).title,work.remote)})};
    return {preview,op:f.op,confirm};
  }
  return {f,retry:false,phase};
}

export function pending(db:DatabaseSync,ctx:ClientContext) {
  operator(ctx);
  const drafts=(db.prepare("SELECT * FROM docs WHERE domain='draft'").all() as Doc[])
    .map(d=>({id:d.id,rev:d.rev,base:d.base,remote:d.remote,isolated:!!d.isolated,
      ...(d.isolated?{}:{title:payload(d).title,localOnly:payload(d).localOnly})}));
  const requests=(db.prepare('SELECT * FROM pending').all() as Operation[]).map(row=>{
    const f=JSON.parse(row.frozen) as Frozen;
    const isolated=f.draft && document(db,working,f.draft)?.isolated;
    return {id:f.draft??f.body.id,op:f.op,phase:row.phase,action:f.action,expected:f.rev,path:f.path,
      ...(f.method==='DELETE' && {id:f.path.slice('/v1/entries/'.length),base:f.body.base,agent:f.agent}),
      ...(!isolated && row.phase!=='received' && {confirm:confirmation(ctx,row.frozen),body:f.body})};
  });
  return {drafts,requests};
}

async function receive(db:DatabaseSync,ctx:ClientContext,op:string,result:Receipt) {
  check(result && result.op===op && validId(result.id) && typeof result.epoch==='string' && result.epoch &&
    Number.isSafeInteger(result.seq) && result.seq>=0 && positive(result.version) &&
    typeof result.status==='string','回执无效，请保留请求号后重新查询',502);
  const receipt={op,id:result.id,epoch:result.epoch,seq:result.seq,version:result.version,status:result.status,
    ...(result.agent===true && {agent:true})};
  const outstanding=atomic(db,()=>{
    db.prepare("UPDATE pending SET result=?,phase='received' WHERE op=? AND phase<>'preview'")
      .run(JSON.stringify(receipt), op);
    settle(db);
    isolateMissing(db);
    return !!operation(db,op);
  });
  if (!outstanding) return receipt;
  try { await pull(db,ctx); }
  catch (error) {
    if (error instanceof ExchangeError && error.status===401) throw error;
    return {...receipt,syncWarning:'本机同步暂未完成，请执行 kb pull。保留原回执，不必重新推送。'};
  }
  if (operation(db,op)) return {...receipt,syncWarning:'回执与当前代次或位置不符，请核对历史。已保留工作稿。'};
  return receipt;
}

function lookup(db:DatabaseSync,ctx:ClientContext,op:string) {
  return request(db,ctx,'GET','/v1/receipts/'+op);
}

export async function submit(db:DatabaseSync,ctx:ClientContext,args:RequestBody) {
  if (args.action==='receipt') {
    operator(ctx);
    check(uuid(args.op),'请选择有效的请求号');
    return receive(db,ctx,args.op,await lookup(db,ctx,args.op));
  }
  const step=atomic(db,()=>freeze(db,ctx,args));
  if (!step.f) return step;
  const f=step.f;
  if (step.retry) {
    let result:Receipt|undefined;
    try { result=await lookup(db,ctx,f.op); }
    catch (error) {
      if (!(error instanceof ExchangeError) || error.status!==404) throw error;
      // A lookup can race a request still committing. Never mint a new op.
      const row=operation(db,f.op);
      check(row?.phase==='sending' && cursor(db).epoch===f.epoch && !cursor(db).revoked,
        '请求已变化或同步代次不同，请核对原请求',409);
      check(ctx.policy==='allow' || ctx.operator && args.confirm===confirmation(ctx,row.frozen),
        '请由本人确认原请求后重试',403);
      if (f.draft) {
        const work=document(db,working,f.draft);
        check(work && !work.isolated && !payload(work).localOnly,'工作稿已隔离，请核对原请求',409);
        checkPrivate(db,f.body);
      }
    }
    if (result) return receive(db,ctx,f.op,result);
  }
  let receipt:Receipt;
  try { receipt=await request(db,ctx,f.method,f.path,f.body); }
  catch (error) {
    // A definite business refusal did not publish; transport errors must keep
    // the frozen payload for an exact retry, even if its author keeps editing.
    ctx.guard();
    if (error instanceof ExchangeError && [400,403,404,409,413,422,429].includes(error.status))
      db.prepare("DELETE FROM pending WHERE op=? AND phase='sending'").run(f.op);
    throw error;
  }
  return receive(db,ctx,f.op,receipt);
}
