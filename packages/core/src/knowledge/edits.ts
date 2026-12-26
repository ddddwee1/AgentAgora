import type { DatabaseSync } from 'node:sqlite';
import { conflict, invalid } from '../support.js';
import { digest } from './snapshot.js';

export type Base = {version:string; uid:string; sha:string; path:string; text:string}|null;
export type Draft = {
  docId:string; path:string; rev:number; base:Base; target:string|null; version:string;
  discard?:boolean; actor:string;
};
export type Operation = {id:string; hash:string; request:string; response?:string};
export const keyOf=(...args:unknown[])=>digest(JSON.stringify(args));

export class KnowledgeEdits {
  constructor(private db:DatabaseSync) {
    db.exec('CREATE TABLE IF NOT EXISTS kb_edit(domain TEXT,doc TEXT,rev INTEGER,data TEXT NOT NULL,PRIMARY KEY(domain,doc,rev));'+
      'CREATE TABLE IF NOT EXISTS kb_request(domain TEXT,op TEXT,hash TEXT NOT NULL,request TEXT NOT NULL,response TEXT,PRIMARY KEY(domain,op));'+
      'CREATE TABLE IF NOT EXISTS kb_evidence_link(domain TEXT,doc TEXT,rev INTEGER,sha TEXT,dependency TEXT,artifact TEXT,PRIMARY KEY(domain,doc,rev,artifact))');
  }
  get(domain:string,id:string,rev?:number):Draft|undefined {
    const row=this.db.prepare('SELECT data FROM kb_edit WHERE domain=? AND doc=? '+(rev===undefined?'ORDER BY rev DESC LIMIT 1':'AND rev=?'))
      .get(domain,id,...(rev===undefined?[]:[rev]));
    if(row)return JSON.parse(String(row.data));
  }
  list(domain:string) {
    return this.db.prepare('SELECT data FROM kb_edit WHERE domain=? AND (doc,rev) IN (SELECT doc,max(rev) FROM kb_edit WHERE domain=? GROUP BY doc) ORDER BY doc')
      .all(domain,domain).map(row=>JSON.parse(String(row.data)) as Draft).filter(d=>!d.discard);
  }
  append(domain:string,prior:number,d:Draft,artifact?:string) {
    if((this.get(domain,d.docId)?.rev??0)!==prior || d.rev!==prior+1)
      conflict('STALE_DRAFT','已有新修订，请保留输入并重新读取草稿');
    this.db.prepare('INSERT INTO kb_edit VALUES(?,?,?,?)').run(domain,d.docId,d.rev,JSON.stringify(d));
    if(artifact) this.db.prepare('INSERT INTO kb_evidence_link VALUES(?,?,?,?,?,?)')
      .run(domain,d.docId,d.rev,digest(d.target??''),d.version,artifact);
  }
  evidence(domain:string,d:Draft) {
    return this.db.prepare('SELECT artifact FROM kb_evidence_link WHERE domain=? AND doc=? AND rev=? AND sha=? AND dependency=?')
      .all(domain,d.docId,d.rev,digest(d.target??''),d.version).map(r=>String(r.artifact));
  }
  bindHistory(domain:string,doc:string,sha:string,identity:string,artifact:string) {
    this.db.prepare('INSERT OR IGNORE INTO kb_evidence_link VALUES(?,?,0,?,?,?)').run(domain,doc,sha,identity,artifact);
  }
  localHistory(domain:string,doc:string,sha:string,identity:string) {
    return this.db.prepare('SELECT artifact FROM kb_evidence_link WHERE domain=? AND doc=? AND rev=0 AND sha=? AND dependency=?')
      .all(domain,doc,sha,identity).map(row=>String(row.artifact));
  }
  freeze(domain:string,id:string,request:string) {
    const hash=digest(request);
    const prior=this.operation(domain,id);
    if(prior && prior.hash!==hash) conflict('OPERATION_CHANGED','不能复用操作 ID 发送不同内容');
    if(!prior)this.db.prepare('INSERT INTO kb_request VALUES(?,?,?,?,NULL)').run(domain,id,hash,request);
    return prior;
  }
  operation(domain:string,id:string):Operation|undefined {
    const row=this.db.prepare('SELECT op AS id,hash,request,response FROM kb_request WHERE domain=? AND op=?').get(domain,id);
    if(!row)return;
    if(digest(String(row.request))!==row.hash)invalid('OPERATION_CHANGED','请求校验失败');
    return row as Operation;
  }
  operations(domain:string) {
    return this.db.prepare('SELECT op AS id,response FROM kb_request WHERE domain=? ORDER BY rowid DESC LIMIT 100')
      .all(domain).map(r=>({id:r.id,confirmed:!!r.response}));
  }
  acknowledge(domain:string,id:string,result:unknown) {
    this.db.prepare('UPDATE kb_request SET response=? WHERE domain=? AND op=? AND response IS NULL').run(JSON.stringify(result),domain,id);
  }
}
