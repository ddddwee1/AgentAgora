import type { DatabaseSync } from 'node:sqlite';
import { article, check, ExchangeError, validId, type ClientContext, type Entry, type Method,
  type Page, type RequestBody } from './model.js';
import { atomic, cached, cursor, document, isolateMissing, put, settle, type Cursor } from './client-db.js';

export async function request(db:DatabaseSync, ctx:ClientContext, method:Method, path:string, body?:RequestBody) {
  ctx.guard();
  ctx.signal.throwIfAborted();
  try {
    const result=await ctx.request(method,path,body);
    ctx.guard();
    ctx.signal.throwIfAborted();
    return result;
  } catch (error) {
    // The transport differentiates explicit revocation from insufficient privileges
    // on one operation (403), and from transport failures.
    if (error instanceof ExchangeError && error.status===401) {
      atomic(db,()=>{
        db.exec("DELETE FROM docs WHERE domain='shared'; UPDATE cursor SET epoch='',seq=0,updated=0,stamp=stamp+1,revoked=1");
        isolateMissing(db);
      });
    }
    throw error;
  }
}

async function download(db:DatabaseSync, ctx:ClientContext, seq:number, epoch:string) {
  const changes=new Map<string,Entry|null>();
  for (;;) {
    const suffix=epoch ? '&epoch='+encodeURIComponent(epoch) : '';
    const page:Page=await request(db,ctx,'GET','/v1/changes?since='+seq+suffix);
    check(page && typeof page.epoch==='string' && page.epoch && (!epoch || page.epoch===epoch)
      && page.since===seq && Array.isArray(page.changes) && typeof page.more==='boolean', '同步代次或起点变化',409);
    epoch=page.epoch;
    for (const row of page.changes) {
      check(row.seq===++seq && Array.isArray(row.entries) && Array.isArray(row.removed),'同步序号不连续',409);
      for (const id of row.removed) {
        check(validId(id),'同步移除编号无效');
        changes.set(id,null);
      }
      for (const entry of row.entries) {
        check(validId(entry.id) && Number.isSafeInteger(entry.version) && entry.version>0 &&
          typeof entry.author==='string' && Array.isArray(entry.aliases) && entry.aliases.every(a=>typeof a==='string'),
          '无效的同步条目');
        article({...entry});
        changes.set(entry.id,entry);
      }
    }
    check(page.next===seq && (!page.more || seq>page.since),'同步分页缺口',409);
    if (!page.more) return {changes,seq,epoch};
  }
}

export function status(db:DatabaseSync, c:Cursor=cursor(db)) {
  const rows=db.prepare(`SELECT json_extract(data,'$.kind') AS kind,count(*) AS n
    FROM docs WHERE domain='shared' GROUP BY 1`).all();
  const count=(kind:string)=>Number(rows.find(row=>row.kind===kind)?.n??0);
  return {epoch:c.epoch,seq:c.seq,updated:c.updated,revoked:!!c.revoked,available:!!c.epoch&&!c.revoked,
    total:rows.reduce((n,row)=>n+Number(row.n),0),articles:count('article'),notes:count('note'),corrections:count('correction')};
}

// Stage the latest version of each changed entry. Rebuilds, including all their
// pages, become visible in one transaction. A concurrent pull cannot regress it.
export async function pull(db:DatabaseSync,ctx:ClientContext) {
  const start=cursor(db);
  let reset=!start.epoch;
  let incoming;
  try { incoming=await download(db,ctx,start.seq,start.epoch); }
  catch(error) {
    if (reset || !(error instanceof ExchangeError) || error.status!==409) throw error;
    reset=true;
    incoming=await download(db,ctx,0,'');
  }
  return atomic(db,()=>{
    ctx.guard();
    check(cursor(db).stamp===start.stamp,'同步期间本机缓存已更新，请重试',409);
    if (reset) db.exec("DELETE FROM docs WHERE domain='shared'");
    for (const [id,entry] of incoming.changes) {
      if (!entry) {
        db.prepare("DELETE FROM docs WHERE domain='shared' AND id=?").run(id);
        continue;
      }
      const old=document(db,cached,id);
      check(!old || entry.version>=old.base,'同步版本倒退',409);
      put(db,cached,id,entry,null,0,entry.version);
    }
    db.prepare('UPDATE cursor SET epoch=?,seq=?,updated=?,stamp=stamp+1,revoked=0')
      .run(incoming.epoch,incoming.seq,Date.now());
    settle(db);
    isolateMissing(db);
    ctx.guard();
    return status(db);
  });
}
