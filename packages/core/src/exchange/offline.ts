import { existsSync } from 'node:fs';
import { AgoraCoreError } from '../errors.js';
import { atomic, database, profileFile } from './client-db.js';
import { query, restricted } from './client-query.js';
import { status } from './client-sync.js';
import { pending, write } from './client-submit.js';
import { check, ExchangeError, type ClientContext, type ExchangeContext, type RequestBody } from './model.js';

// Never manufacture credentials or fall back from a damaged account to a different profile.
export const localProfile='personal-local-v1';
export function cacheStatus(ctx:ClientContext) {
  const profile=JSON.stringify([ctx.origin,ctx.account]);
  if (!existsSync(profileFile(ctx.home,profile))) return {available:false,total:0,articles:0,notes:0,corrections:0};
  const db=database(ctx.home,profile);
  try {
    const privateEntries=Number(db.prepare('SELECT count(*) AS n FROM docs WHERE domain=? AND isolated=0').get(restricted(ctx))!.n);
    return {...status(db),privateEntries};
  } finally {db.close();}
}

export function offlineLibrary(context:ExchangeContext,args:RequestBody) {
  const ctx:ClientContext={...context,origin:'',account:'',policy:'off',
    async request(){throw new ExchangeError(403,'本机库不支持网络请求');}};
  try {
    const action=args.action;
    check(ctx.operator||ctx.agent,'远程只可读取共享缓存',403);
    check(['search','read','list','pending','sources'].includes(String(action)) && args.scope!=='shared' ||
      action==='write','请先配置本机知识交换服务',400);
    check(args.localOnly!==false,'本机库只保存私人笔记');
    ctx.guard();
    const db=database(ctx.home,localProfile,action!=='write'&&!existsSync(profileFile(ctx.home,localProfile)));
    try {
      return atomic(db,()=>{
        if(action==='write') return {...write(db,ctx,{...args,localOnly:true}),sourceId:'local'};
        if(action==='pending') return pending(db,ctx);
        const result=query(db,ctx,args);
        const mark=(v:Record<string,unknown>)=>({...v,sourceId:'local'});
        return {...result,...('id' in result?{sourceId:'local'}:{}),
          ...('hits' in result&&result.hits?{hits:result.hits.map(mark)}:{}),
          ...('entries' in result&&result.entries?{entries:result.entries.map(mark)}:{}),
          sources:[{sourceId:'local',name:'本机个人知识'}],available:true};
      },action!=='write');
    } finally {db.close();}
  } catch(e) {
    if(e instanceof ExchangeError) throw new AgoraCoreError('EXCHANGE_'+e.status,e.status,e.message);
    throw e;
  }
}
