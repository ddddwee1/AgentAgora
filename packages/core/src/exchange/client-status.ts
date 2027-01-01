import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomic, profileFile } from './client-db.js';
import { restricted } from './client-query.js';
import { status } from './client-sync.js';
import { check, type ClientContext } from './model.js';
import { localProfile } from './offline.js';

// The Chief reads existing data only. In particular, do not initialise a new
// profile, refresh the cache, settle a receipt or construct an operator preview.
export function profileSnapshot<T>(home:string, profile:string, read:(db:DatabaseSync)=>T) {
  const path=profileFile(home,profile);
  const dir=lstatSync(dirname(path),{throwIfNoEntry:false});
  if (!dir) return;
  check(dir.isDirectory(),'知识目录类型无效');
  const file=lstatSync(path,{throwIfNoEntry:false});
  if (!file) return;
  check(file.isFile() && file.nlink===1,'知识文件类型无效');
  const db=new DatabaseSync(path,{readOnly:true});
  try {return atomic(db,()=>read(db),true);}
  finally {db.close();}
}

function accountSummary(db:DatabaseSync, ctx:ClientContext, offset:number, limit:number) {
  const {total,articles,notes,corrections,updated,available,revoked}=status(db);
  const restrictedCount=Number(db.prepare('SELECT count(*) n FROM docs WHERE domain=? AND isolated=0')
    .get(restricted(ctx))!.n);
  const groups=db.prepare(`SELECT count(*) n,
      CASE WHEN isolated THEN 'isolated' WHEN json_extract(data,'$.localOnly') THEN 'localOnly'
        ELSE 'visible' END AS kind
    FROM docs WHERE domain='draft' GROUP BY kind`).all();
  const count=(kind:string)=>Number(groups.find(g=>g.kind===kind)?.n??0);
  // Project private material, isolated drafts, and personal notes are counts only.
  // Only the current revision of a push can describe this draft's publication.
  const drafts=db.prepare(`SELECT d.id,json_extract(d.data,'$.title') AS title,d.rev,d.base,
      s.base AS currentVersion,
      CASE WHEN p.phase IN ('preview','sending','received') THEN p.phase END AS phase,
      CAST(json_extract(p.frozen,'$.rev') AS INTEGER) AS pendingRev
    FROM docs d LEFT JOIN docs s ON s.domain='shared' AND d.remote=s.id
    LEFT JOIN pending p ON p.draft=d.id
    WHERE d.domain='draft' AND d.isolated=0 AND NOT coalesce(json_extract(d.data,'$.localOnly'),0)
    ORDER BY d.id LIMIT ? OFFSET ?`).all(limit,offset).map(r=>({
      id:r.id,title:r.title,rev:r.rev,base:r.base,
      state:r.phase && r.pendingRev===r.rev ? r.phase :
        !r.base?'new':r.currentVersion===r.base?'edited':'conflict',
      ...(r.currentVersion!=null && {currentVersion:r.currentVersion}),
      ...(r.phase && r.pendingRev!==r.rev && {earlierPush:{rev:r.pendingRev,phase:r.phase}}),
    }));
  // Keep even older operation formats behind a fixed vocabulary. No request
  // identifiers, destinations, frozen bodies, digests or previews leave here.
  const requests=db.prepare(`SELECT
      CASE json_extract(frozen,'$.action') WHEN 'push' THEN 'push' WHEN 'withdraw' THEN 'withdraw'
        WHEN 'feedback' THEN 'feedback' ELSE 'other' END AS action,
      CASE WHEN phase IN ('preview','sending','received') THEN phase ELSE 'unknown' END AS stage,
      count(*) AS n FROM pending GROUP BY 1,2 ORDER BY 1,2`).all()
    .map(r=>({action:r.action,phase:r.stage,count:Number(r.n)}));
  return {cache:{total,articles,notes,corrections,updated,available,revoked},restrictedCount,localOnlyDraftCount:count('localOnly'),
    isolatedDraftCount:count('isolated'),draftCount:count('visible'),drafts,requests};
}

export function chiefStatus(home:string, ctx:ClientContext|undefined, offset:number, limit:number) {
  ctx?.guard();
  const personalCount=profileSnapshot(home,localProfile,db=>
    Number(db.prepare("SELECT count(*) n FROM docs WHERE domain='draft' AND isolated=0").get()!.n))??0;
  const summary=ctx && profileSnapshot(home,JSON.stringify([ctx.origin,ctx.account]),db=>accountSummary(db,ctx,offset,limit));
  ctx?.guard();
  const data=summary??{cache:{total:0,articles:0,notes:0,corrections:0,updated:0,available:false,revoked:false},
    restrictedCount:0,localOnlyDraftCount:0,isolatedDraftCount:0,draftCount:0,drafts:[],requests:[]};
  return {action:'status',configured:!!ctx,policy:ctx?.policy??'off',personalCount,...data,
    localOnlyCount:personalCount+data.restrictedCount+data.localOnlyDraftCount,
    requestCount:data.requests.reduce((n,r)=>n+r.count,0),offset,
    ...(offset+limit<data.draftCount && {nextOffset:offset+limit})};
}
