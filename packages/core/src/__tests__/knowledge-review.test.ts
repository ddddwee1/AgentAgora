import { describe, expect, it, onTestFinished } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { KnowledgeStore } from '../knowledge/store.js';
import { knowledgeServer } from '../knowledge/transport.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agora-review-'));
  const file = join(dir,'kb.sqlite');
  const store = new KnowledgeStore(file);
  const v1 = store.initialize('team');
  store.initialize('other');
  const queue = store.reviews;
  const writer = queue.grant('team','alice','contributor');
  const reviewer = queue.grant('team','bea','reviewer');
  const peer = queue.grant('team','chen','reviewer');
  const item = {base:v1.version, title:'复核规则',changes:[{path:'knowledge/rules.md',content:'# 未发布的规则\r\n'}]};
  onTestFinished(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,file,store,v1,queue,writer,reviewer,peer,item};
}
const decision=(p:{fingerprint:string},action='approve')=>({action,fingerprint:p.fingerprint,reason:'已核对原始依据'});

describe('reviewed editions', () => {
  it('keeps proposals private and publishes exactly what an independent reviewer inspected',()=>{
    const {queue,writer,reviewer,item,store,v1}=fixture();
    const pending=queue.submit('team',writer,item);
    expect(queue.submit('team',writer,item)).toEqual(pending);
    const detail=queue.detail('team',reviewer,String(pending.id));
    expect(detail).toMatchObject({author:'alice',changes:[{...item.changes[0],before:null}]});
    expect(store.head('team')).toEqual(v1);
    expect(JSON.parse(store.encode(v1).toString()).bodies).toEqual([]);
    expect(()=>queue.decide('team',reviewer,detail.id,{...decision(detail),fingerprint:'changed'})).toThrow(/不一致/);
    expect(()=>queue.decide('team',writer,detail.id,decision(detail))).toThrow(/审核员/);
    expect(()=>queue.decide('team',reviewer,detail.id,{...decision(detail),reason:''})).toThrow();
    expect(queue.decide('team',reviewer,detail.id,decision(detail))).toMatchObject({revision:2,state:'approved'});
    expect(store.export('team',2).find(f=>f.path===item.changes[0]!.path)?.bytes.toString()).toBe(item.changes[0]!.content);
    expect(queue.detail('team',writer,detail.id)).toMatchObject({state:'approved',reviewer:'bea',version:store.head('team')!.version});
    expect(store.history('team')[1]?.origin).toBe('review/'+detail.id);
    expect(()=>queue.decide('team',reviewer,detail.id,decision(detail))).toThrow(/已处理/);
    expect(()=>store.rollback('team',store.head('team')!.version,1)).toThrow(/审核/);
    expect(store.history('team')).toHaveLength(2);
  });

  it('requires different identities, honors revocation, rejects stale proposals and never trusts claimed roles',()=>{
    const {queue,writer,reviewer,peer,item,store}=fixture();
    expect(()=>queue.submit('team',writer,{...item,author:'bea'})).toThrow();
    expect(()=>queue.submit('team',writer,{...item,changes:[{path:'knowledge/../file.md',content:'test'}]})).toThrow();
    const first=queue.submit('team',reviewer,item);
    const second=queue.submit('team',writer,{...item,title:'second'});
    expect(queue.list('team',writer).items).toHaveLength(1);
    expect(()=>queue.detail('team',writer,String(first.id))).toThrow();
    expect(()=>queue.detail('other',peer,String(first.id))).toThrow();
    expect(()=>queue.decide('team',reviewer,String(first.id),decision(first))).toThrow(/审核员/);
    queue.revoke('team','bea');
    expect(()=>queue.decide('team',reviewer,String(second.id),decision(second))).toThrow();
    const newKey = queue.grant('team','bea','reviewer');
    expect(()=>queue.decide('team',newKey,String(first.id),decision(first))).toThrow(/审核员/);
    queue.decide('team',peer,String(first.id),decision(first));
    expect(()=>queue.decide('team',peer,String(second.id),decision(second))).toThrow(/基版本/);
    queue.decide('team',peer,String(second.id),decision(second,'reject'));
    expect(queue.detail('team',writer,String(second.id)).state).toBe('rejected');
    const deletion=queue.submit('team',writer,{...item,base:store.head('team')!.version,changes:[{path:item.changes[0]!.path,content:null}]});
    expect(queue.detail('team',peer,String(deletion.id)).changes[0]?.before).toBe(item.changes[0]!.content);
    queue.decide('team',writer,String(deletion.id),decision(deletion,'withdraw'));
    expect(()=>queue.decide('team',peer,String(deletion.id),decision(deletion))).toThrow();
    expect(store.history('team')).toHaveLength(2);
  });

  it('rolls the publication back if recording the reviewer fails',()=>{
    const {queue,writer,reviewer,item,store,v1,file}=fixture();
    const p=queue.submit('team',writer,item);
    const db=new DatabaseSync(file);
    db.exec("CREATE TRIGGER force_failure BEFORE UPDATE ON proposals BEGIN SELECT RAISE(ABORT, 'failure'); END;");
    db.close();
    expect(()=>queue.decide('team',reviewer,String(p.id),decision(p))).toThrow(/failure/);
    expect(store.head('team')).toEqual(v1);
    expect(queue.detail('team',reviewer,String(p.id)).state).toBe('pending');
  });

  it('separates member requests from downloads and rejects writes after a grant is withdrawn',async()=>{
    const {dir,store,queue,writer,reviewer,item}=fixture();
    const server=knowledgeServer(store,dir);
    await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/libraries/team/';
    const request=(key:string,path:string,body?:unknown)=>fetch(url+path,{
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
    try {
      expect((await request('invalid','proposals')).status).toBe(403);
      const added=await request(writer,'proposals',item);
      expect(added.status).toBe(201);
      const p=await added.json() as {id:string;fingerprint:string};
      expect((await request(writer,'snapshot')).status).toBe(200);
      expect((await request(reviewer,'proposals?page=0')).status).toBe(200);
      const pendingList=await (await request(reviewer,'proposals?state=pending&page=0')).json() as {items:unknown[]};
      expect(pendingList.items).toHaveLength(1);
      const emptyHistory=await (await request(reviewer,'proposals?state=history&page=0')).json() as {items:unknown[]};
      expect(emptyHistory.items).toHaveLength(0);
      expect((await request(writer,'proposals/'+p.id,decision(p))).status).toBe(403);
      expect((await request(reviewer,'proposals/'+p.id,decision(p))).status).toBe(200);
      const doneHistory=await (await request(reviewer,'proposals?state=history&page=0')).json() as {items:unknown[]};
      expect(doneHistory.items).toHaveLength(1);
      const afterPending=await (await request(reviewer,'proposals?state=pending&page=0')).json() as {items:unknown[]};
      expect(afterPending.items).toHaveLength(0);
      queue.revoke('team','alice');
      expect((await request(writer,'snapshot')).status).toBe(403);
      expect((await request(writer,'proposals',item)).status).toBe(403);
    } finally { await new Promise<void>(ok=>server.close(()=>ok())); }
  });
});

it('records both admin self-review and direct admission without extending reviewer rights',()=>{
  const {queue,reviewer,writer,peer,item,store}=fixture();
  const p=queue.submit('team',reviewer,item);
  const request={...item,reason:'已核对来源'};
  for (const key of [reviewer,writer]) expect(()=>queue.admit('team',key,request)).toThrow(/管理员/);
  queue.setRole('team','bea','admin');
  expect(queue.list('team',reviewer).actor.role).toBe('admin');
  expect(()=>queue.decide('team',reviewer,p.id,decision(p,'reject'))).toThrow();
  expect(queue.decide('team',reviewer,p.id,decision(p))).toMatchObject({revision:2,decisionMode:'self'});
  expect(queue.detail('team',peer,p.id)).toMatchObject({author:'bea',reviewer:'bea',decisionMode:'self',reason:'已核对原始依据'});
  expect(()=>queue.admit('team',reviewer,request)).toThrow(/基版本/);
  const next={...request,base:store.head('team')!.version,changes:[{path:'knowledge/two.md',content:'第二版'}]};
  expect(()=>queue.admit('team',reviewer,{...next,reason:' '})).toThrow();
  expect(queue.list('team',reviewer).items).toHaveLength(1);
  const direct=queue.admit('team',reviewer,next);
  expect(direct).toMatchObject({state:'approved',revision:3,decisionMode:'direct'});
  expect(queue.detail('team',peer,direct.id)).toMatchObject({author:'bea',reviewer:'bea',reason:request.reason,decisionMode:'direct'});
  expect(store.history('team')[2]?.origin).toBe('review/'+direct.id);
  queue.setRole('team','bea','reviewer');
  expect(()=>queue.admit('team',reviewer,next)).toThrow(/管理员/);
  expect(()=>queue.admit('other',reviewer,next)).toThrow();
});

it('migrates old decisions and pending items without rewriting their fingerprints',()=>{
  const {queue,writer,reviewer,item,store,file}=fixture();
  const p=queue.submit('team',writer,item);
  queue.decide('team',reviewer,p.id,decision(p));
  const pending=queue.submit('team',reviewer,{...item,base:store.head('team')!.version,
    changes:[{path:'knowledge/a.md',content:'核对中'}]});
  const db=new DatabaseSync(file);
  db.exec('ALTER TABLE proposals RENAME TO before_change;' +
    'CREATE TABLE proposals AS SELECT id,source,author,title,base,baseRevision,fingerprint,payload,' +
    'created,state,reviewer,reason,decided,version FROM before_change; DROP TABLE before_change;');
  db.close();
  const newStore=new KnowledgeStore(file);
  try {
    expect(newStore.reviews.detail('team',reviewer,p.id)).toMatchObject({decisionMode:'review',fingerprint:p.fingerprint});
    expect(newStore.reviews.detail('team',reviewer,pending.id)).toMatchObject({state:'pending',fingerprint:pending.fingerprint});
    expect(()=>newStore.reviews.decide('team',reviewer,pending.id,decision(pending))).toThrow(/审核员/);
    newStore.reviews.setRole('team','bea','admin');
    expect(newStore.reviews.decide('team',reviewer,pending.id,decision(pending))).toMatchObject({revision:3,decisionMode:'self'});
  } finally { newStore.close(); }
});

it('supports proposal descriptions and disjoint rebase while blocking overlapping edits',()=>{
  const {queue,writer,reviewer,peer,store,v1}=fixture();
  const a=queue.submit('team',writer,{base:v1.version,title:'新增 A',description:'第一行背景\n第二行依据',
    changes:[{path:'knowledge/a.md',content:'# A\n'}]});
  const b=queue.submit('team',reviewer,{base:v1.version,title:'新增 B',
    changes:[{path:'knowledge/b.md',content:'# B\n'}]});
  const c=queue.submit('team',writer,{base:v1.version,title:'同时改 A',
    changes:[{path:'knowledge/a.md',content:'# A2\n'}]});
  expect(queue.detail('team',reviewer,a.id)).toMatchObject({description:'第一行背景\n第二行依据',rebaseable:false});
  const pubA=queue.decide('team',reviewer,a.id,decision(a));
  expect(pubA).toMatchObject({revision:2,state:'approved'});
  // Disjoint proposal B is rebaseable; overlapping proposal C is NOT.
  const detailB=queue.detail('team',peer,b.id);
  const detailC=queue.detail('team',peer,c.id);
  expect(detailB.rebaseable).toBe(true);
  expect(detailC.rebaseable).toBe(false);
  expect(()=>queue.decide('team',peer,b.id,decision(b))).toThrow(/基版本/);
  expect(()=>queue.decide('team',peer,c.id,{...decision(c),rebase:true})).toThrow(/冲突/);
  const pubB=queue.decide('team',peer,b.id,{...decision(b),rebase:true});
  expect(pubB).toMatchObject({revision:3,state:'approved',rebased:true,appliedBase:pubA.version});
  expect(store.export('team',3).map(f=>f.path)).toEqual(['README.md','knowledge/a.md','knowledge/b.md']);
});
