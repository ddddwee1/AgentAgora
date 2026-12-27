import { article, check, validId, type ClientContext, type RequestBody, type Seed } from './model.js';
import { atomic, database, document, put } from './client-db.js';
import { query, restricted } from './client-query.js';
import { pull, request } from './client-sync.js';
import { pending, submit, write } from './client-submit.js';

const profile = (ctx:ClientContext) => JSON.stringify([ctx.origin,ctx.account]);

// The migration tool can put project-only material into an isolated collection.
// These rows never become ordinary drafts, including when an old URI is used.
export function importPrivate(ctx:ClientContext,rows:Seed[]) {
  ctx.guard();
  check(ctx.operator && !ctx.agent && ctx.workspace && ctx.project,'请在受权项目中由本人导入',403);
  const db=database(ctx.home,profile(ctx));
  try {
    return atomic(db,()=>{
      const domain=restricted(ctx);
      let inserted=0;
      for (const row of rows) {
        check(validId(row.id) && Array.isArray(row.aliases) && row.aliases.every(a=>typeof a==='string'),
          '请提供有效的私有条目和别名');
        const data={...article({...row}),aliases:row.aliases,localOnly:true};
        const old=document(db,domain,row.id);
        if (old) { check(old.data===JSON.stringify(data),'本机已有同名不同内容的受限资料',409); continue; }
        put(db,domain,row.id,data);
        inserted++;
      }
      ctx.guard();
      return {inserted,unchanged:rows.length-inserted,total:rows.length};
    });
  } finally { db.close(); }
}

// Background refresh is coalesced per account. An offline search never waits
// for the network; an explicit pull always surfaces errors to the operator.
const refreshing=new Set<string>();
function refresh(ctx:ClientContext) {
  const key=ctx.home+profile(ctx);
  if (refreshing.has(key)) return;
  refreshing.add(key);
  void (async()=>{
    const db=database(ctx.home,profile(ctx));
    try { await pull(db,ctx); }
    finally { db.close(); }
  })().catch(()=>{
    // Background refresh is best effort. Offline reads retain the last verified
    // snapshot and its timestamp; an explicit pull reports the actual failure.
  }).finally(()=>refreshing.delete(key));
}

export async function exchangeClient(ctx:ClientContext,args:RequestBody) {
  ctx.guard();
  ctx.signal.throwIfAborted();
  const action=String(args.action);
  const local=ctx.agent||ctx.operator;
  const read=['sources','search','read'].includes(action);
  check(read || local && (ctx.operator || ['write','push','feedback','withdraw'].includes(action)),
    '操作仅限本机本人',403);
  const db=database(ctx.home,profile(ctx));
  try {
    if (read || action==='list') {
      const result=atomic(db,()=>query(db,ctx,args),true);
      ctx.guard();
      if (action==='search' && Date.now()-result.cache.updated>5000) {
        refresh(ctx);
        if(!result.cache.available && !result.cache.revoked) return {...result,label:'正在尝试首次同步，共享缓存尚未就绪。可用 agora kb pull 核对结果'};
      }
      return result;
    }
    if (action==='write') return atomic(db,()=>write(db,ctx,args));
    if (action==='pull') return await pull(db,ctx);
    if (action==='pending') return atomic(db,()=>pending(db,ctx),true);
    if (action==='history') {
      check(validId(args.id),'请指定共享条目编号');
      return await request(db,ctx,'GET','/v1/entries/'+args.id+'?history=1') as RequestBody;
    }
    if (action==='admin' && args.command==='list') return await request(db,ctx,'GET','/v1/admin/list') as RequestBody;
    return await submit(db,ctx,args);
  } finally { db.close(); }
}
