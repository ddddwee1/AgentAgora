import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exchangeClient, importPrivate } from '../exchange/client.js';
import { ExchangeError, type ClientContext, type Method, type RequestBody, type Seed } from '../exchange/model.js';
import { chiefStatus } from '../exchange/client-status.js';
import { ExchangeStore } from '../exchange/store.js';

const cleanups:Array<()=>void>=[];
afterEach(()=>{ vi.restoreAllMocks(); for(const close of cleanups.splice(0)) close(); });
const main:Seed={id:'parent',title:'使用向量',tags:['public'],kind:'article',scope:'v1',
  content:'old body\n<a id="anchor"></a>\n## 实用技巧\nVF_REDUCE_SUM\n',
  aliases:['agora://old/x','agora://old/x#first#anchor','agora://other/x#first#anchor']};
const inputs={title:'新稿',content:'首个内容',expected:0};
function fixture(seed=true) {
  const home=mkdtempSync(join(tmpdir(),'agora-exchange-test-'));
  const service=new ExchangeStore(':memory:');
  cleanups.push(()=>{service.close();rmSync(home,{recursive:true,force:true});});
  const actor={name:'alice',role:'admin'} as const;
  service.grant('alice','admin','a'.repeat(43));
  if(seed) service.seed('alice',[main]);
  const server=(method:Method,path:string,body?:RequestBody):any=>service.handle(actor,method,path,body);
  const request=vi.fn(async(method:Method,path:string,body?:RequestBody)=>server(method,path,body));
  const ctx:ClientContext={home,origin:'https://knowledge.invalid',account:'alice',project:'main',workspace:'w',
    projectEpoch:1,operator:true,agent:false,signal:new AbortController().signal,guard(){},policy:'allow',request};
  const run=(action:string,args:RequestBody={},other:Partial<ClientContext>={}):Promise<any>=>
    exchangeClient({...ctx,...other},{action,...args});
  return {run,request,service,server,ctx};
}
const agent={operator:false,agent:true};
const remote={operator:false,agent:false};

it('summarizes drafts and outstanding actions without exposing previews or private titles',async()=>{
  const {run,ctx,request}=fixture();
  ctx.policy='ask';
  await run('pull');
  importPrivate(ctx,[{...main,id:'hidden-guide',title:'hidden title',content:'hidden content'}]);
  const note=await run('write',{...inputs,localOnly:true,title:'personal title',content:'local scratch note'});
  const draft=await run('write',inputs,agent);
  await run('write',{...inputs,id:'parent',base:1,title:'edit'});
  const preview=await run('push',{id:draft.id,expected:1},agent);
  await run('feedback',{id:main.id,vote:'useful'},agent);
  const before=await run('pending');
  expect(before.requests).toHaveLength(2);
  request.mockClear();
  const page=chiefStatus(ctx.home,ctx,0,1);
  const next=chiefStatus(ctx.home,ctx,page.nextOffset!,1);
  expect(page).toMatchObject({configured:true,policy:'ask',cache:{available:true,total:1,updated:expect.any(Number)},
    restrictedCount:1,localOnlyDraftCount:1,personalCount:0,localOnlyCount:2,draftCount:2,nextOffset:1,
    requestCount:2,requests:[{action:'feedback',phase:'preview',count:1},{action:'push',phase:'preview',count:1}]});
  expect(next.nextOffset).toBeUndefined();
  expect([...page.drafts,...next.drafts]).toEqual(expect.arrayContaining([
    {id:draft.id,title:inputs.title,rev:1,base:0,state:'preview'},
    {id:'parent',title:'edit',rev:1,base:1,state:'edited',currentVersion:1},
  ]));
  const visible=JSON.stringify([page,next]);
  for (const value of [note.id,preview.op,before.requests[0].confirm,ctx.origin,ctx.account,inputs.content,'hidden','personal title',
    '"path":','"confirm":','"op":','"body":','"content":','"frozen":','"result":'])
    expect(visible).not.toContain(value);
  expect(chiefStatus(ctx.home,{...ctx,workspace:'elsewhere'},0,30).restrictedCount).toBe(0);
  expect(chiefStatus(ctx.home,{...ctx,projectEpoch:2},0,30).restrictedCount).toBe(0);
  expect(chiefStatus(ctx.home,{...ctx,account:'other'},0,30)).toMatchObject({
    cache:{available:false,total:0,articles:0,notes:0,corrections:0},drafts:[],requests:[]});
  expect(await run('pending')).toEqual(before);
  expect(request).not.toHaveBeenCalled();
});

it('distinguishes unresolved delivery, a newer working revision and receipt awaiting sync',async()=>{
  const {run,ctx,request,server}=fixture(false);
  const {id}=await run('write',inputs);
  const summary=()=>chiefStatus(ctx.home,ctx,0,10);
  expect(summary().drafts).toMatchObject([{state:'new'}]);
  request.mockRejectedValueOnce(new ExchangeError(503,'offline'));
  await expect(run('push',{id,expected:1})).rejects.toThrow('offline');
  expect(summary().drafts).toMatchObject([{state:'sending'}]);
  await run('write',{id,content:'second revision',expected:1});
  expect(summary().drafts).toMatchObject([{state:'new',rev:2,earlierPush:{rev:1,phase:'sending'}}]);
  await run('push',{id,expected:2});
  expect(summary().drafts).toMatchObject([{state:'edited',rev:2}]);
  request.mockImplementationOnce(async(method,path,body)=>server(method,path,body))
    .mockRejectedValueOnce(new ExchangeError(503,'cannot sync'));
  await run('push',{id,expected:2});
  expect(summary()).toMatchObject({requests:[{action:'push',phase:'received',count:1}],drafts:[{state:'received'}]});
  await run('pull');
  expect(summary()).toMatchObject({requestCount:0,draftCount:0,drafts:[],cache:{total:1}});
});

it('counts isolated and stale drafts without disclosing isolated metadata', async()=>{
  const {run,ctx,server,request}=fixture();
  await run('pull');
  await run('write',{...inputs,id:'parent',base:1,title:'changed'});
  const {id,aliases,...body}=main;
  server('PUT','/v1/entries/'+id,{...body,content:'updated',base:1,op:randomUUID()});
  await run('pull');
  expect(chiefStatus(ctx.home,ctx,0,5).drafts).toMatchObject([{state:'conflict',base:1,currentVersion:2}]);
  request.mockRejectedValueOnce(new ExchangeError(401,'expired'));
  await expect(run('pull')).rejects.toThrow('expired');
  const view=chiefStatus(ctx.home,ctx,0,5);
  expect(view).toMatchObject({cache:{available:false,revoked:true,total:0},drafts:[],isolatedDraftCount:1});
  expect(JSON.stringify(view)).not.toContain('changed');
});

it('imports project-only knowledge idempotently and scopes old aliases and anchors',async()=>{
  const {run,ctx}=fixture();
  const privateRow={...main,id:'playbook',aliases:['agora://old/playbook'],content:'local secret facts'};
  await run('pull');
  expect(importPrivate(ctx,[privateRow])).toMatchObject({inserted:1});
  expect(importPrivate(ctx,[privateRow])).toMatchObject({unchanged:1});
  expect(()=>importPrivate(ctx,[{...privateRow,content:'conflict'}])).toThrow(/同名/);
  for(const id of ['agora://old/x#first','agora://other/x#first','agora://kb/parent#anchor']) {
    const result=await run('read',{id});
    expect(result.id).toBe('parent');
    expect(result.content.startsWith('<a id="anchor">')).toBe(true);
  }
  await expect(run('read',{id:'agora://missing/parent'})).rejects.toMatchObject({status:404});
  await expect(run('read',{id:'parent#unknown'})).rejects.toMatchObject({status:404});
  expect((await run('read',{id:'agora://old/playbook'},agent)).content).toContain('secret facts');
  for(const caller of [remote,{workspace:'other'},{project:'other'},{projectEpoch:2}]) {
    await expect(run('read',{id:'playbook'},caller)).rejects.toMatchObject({status:404});
    expect((await run('search',{query:'secret'},caller)).hits).toEqual([]);
  }
  await expect(run('write',{id:'playbook',...inputs})).rejects.toMatchObject({status:403});
  await expect(run('push',{id:'playbook',expected:0})).rejects.toThrow();
});

it('uses an indexed private working copy shared between local workspaces and excludes Remote',async()=>{
  const {run,request}=fixture();
  await run('pull');
  request.mockClear();
  await run('write',{...inputs,id:'parent',base:1});
  await expect(run('write',{...inputs,id:'parent',base:1},{workspace:'other'})).rejects.toMatchObject({status:409});
  const found=await run('search',{query:'首个内容'},{workspace:'other'});
  expect(found.hits).toMatchObject([{id:'parent',rev:1,version:1}]);
  expect((await run('search',{query:'VF_REDUCE_SUM'})).hits).toHaveLength(0);
  expect((await run('search',{query:'VF_REDUCE_SUM'},remote)).hits).toHaveLength(1);
  const file=await run('read',{id:'knowledge/parent.md'},remote);
  expect(file.version).toBe('1');
  expect(file.content).toBe(main.content);
  expect((await run('read',{id:'parent',scope:'shared'})).content).toBe(main.content);
  await expect(run('read',{id:'parent',ref:found.hits[0].ref},remote)).rejects.toMatchObject({status:409});
  await expect(run('pending',{},remote)).rejects.toMatchObject({status:403});
  expect(request).not.toHaveBeenCalled();
});

it('does not transmit blocked content, actions, or free text in feedback',async()=>{
  const {run,request}=fixture();
  await run('pull');
  request.mockClear();
  const blocked=await run('write',{...inputs,localOnly:true});
  await expect(run('push',{id:blocked.id,expected:1})).rejects.toMatchObject({status:403});
  await expect(run('write',{...inputs,id:blocked.id,expected:1,localOnly:false},agent)).rejects.toMatchObject({status:403});
  const sensitive=await run('write',{...inputs,tags:['localhost']});
  await expect(run('push',{id:sensitive.id,expected:1})).rejects.toMatchObject({status:422});
  for (const action of ['push','feedback','withdraw'])
    await expect(run(action,{id:'parent',vote:'wrong'},{policy:'off'})).rejects.toMatchObject({status:403});
  // Reports, merging and moderation are on the web page. This client sends none of them.
  for (const action of ['report','admin','history','receipt'])
    await expect(run(action,{id:'parent',reason:'spam',command:'purge',base:1})).rejects.toThrow('未知的知识操作');
  await expect(run('withdraw',{id:'parent',base:1},{...agent,policy:'off'})).rejects.toMatchObject({status:403});
  await expect(run('withdraw',{id:'parent',base:1},remote)).rejects.toMatchObject({status:403});
  await expect(run('feedback',{id:'parent',vote:'wrong',hardware:'invalid'})).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  await run('feedback',{id:'parent',vote:'useful',comment:'secret'});
  expect(request.mock.calls[0]![2]).toEqual({op:expect.any(String),vote:'useful'});
});

it('binds the Chief withdrawal to a canonical shared ID, the operator confirmation and the current version',async()=>{
  const {run,ctx,request,service}=fixture();
  ctx.policy='ask';
  await run('pull');
  request.mockClear();
  const args={id:'parent',base:1};
  await expect(run('withdraw',{...args,id:main.aliases[0]},agent)).rejects.toMatchObject({status:400});
  await expect(run('withdraw',{...args,base:2},agent)).rejects.toMatchObject({status:409});
  const waiting=await run('withdraw',args,agent);
  expect(waiting).toMatchObject({status:'pending'});
  expect(waiting.confirm).toBeUndefined();
  expect((await run('withdraw',args,agent)).op).toBe(waiting.op);
  const [p]=(await run('pending')).requests;
  expect(p).toMatchObject({...args,action:'withdraw',agent:true,body:{op:waiting.op,base:1,agent:true}});
  const approved={...args,op:p.op,confirm:p.confirm};
  await expect(run('withdraw',approved,agent)).rejects.toMatchObject({status:403});
  await expect(run('withdraw',{...approved,confirm:'changed'})).rejects.toMatchObject({status:409});
  await expect(run('withdraw',{...approved,base:2})).rejects.toMatchObject({status:409});
  expect(request).not.toHaveBeenCalled();
  expect(await run('withdraw',approved)).toMatchObject({id:args.id,agent:true,status:'withdrawn',op:p.op});
  expect(request.mock.calls[0]).toEqual(['DELETE','/v1/entries/parent',p.body]);
  expect((await run('pending')).requests).toEqual([]);
  expect(service.stats()).toMatchObject({entries:0,versions:1,seq:2});
});

it.each([false,true])('recovers a Chief withdrawal with the original request number, committed=%s',async committed=>{
  const {run,server,request,service}=fixture();
  await run('pull');
  const args={id:'parent',base:1};
  request.mockImplementationOnce(async(method,path,body)=>{
    if (committed) server(method,path,body);
    throw new ExchangeError(503,'connection lost');
  });
  await expect(run('withdraw',args,agent)).rejects.toThrow('connection lost');
  const original=(await run('pending')).requests[0];
  expect(original.agent).toBe(true);
  if (committed) await run('pull');
  await expect(run('withdraw',{...args,base:2},agent)).rejects.toMatchObject({status:409});
  expect(await run('withdraw',args,agent)).toMatchObject({id:args.id,status:'withdrawn',op:original.op,agent:true});
  const deletions=request.mock.calls.filter(c=>c[0]==='DELETE');
  expect(deletions).toHaveLength(committed?1:2);
  for (const [, , body] of deletions) expect(body).toEqual(original.body);
  expect((await run('pending')).requests).toEqual([]);
  expect(service.stats()).toMatchObject({seq:2,versions:1});
});

it('discards an unsent withdrawal preview when a pull replaces the reviewed version',async()=>{
  const {run,ctx,server}=fixture();
  ctx.policy='ask';
  await run('pull');
  const args={id:main.id,base:1};
  await run('withdraw',args,agent);
  const [preview]=(await run('pending')).requests;
  const {aliases,id,...body}=main;
  server('PUT','/v1/entries/'+id,{...body,content:'updated',base:1,op:randomUUID()});
  await run('pull');
  expect((await run('pending')).requests).toEqual([]);
  await expect(run('withdraw',{...args,op:preview.op,confirm:preview.confirm})).rejects.toMatchObject({status:409});
  expect((await run('read',{id})).version).toBe(2);
});

it('requires confirmation of exactly the selected revision, preserving agent attribution',async()=>{
  const {run,ctx,request}=fixture();
  ctx.policy='ask';
  const {id}=await run('write',inputs,agent);
  const preview=await run('push',{id,expected:1},agent);
  expect(preview.status).toBe('pending');
  expect(preview.confirm).toBeUndefined();
  expect(preview.preview).toBeUndefined();
  const first=(await run('pending')).requests[0];
  expect(first.body.agent).toBe(true);
  const args={id,expected:1,op:preview.op,confirm:first.confirm};
  await expect(run('push',args,agent)).rejects.toMatchObject({status:403});
  await run('write',{id,expected:1,content:'second'});
  await expect(run('push',args)).rejects.toMatchObject({status:409});
  await run('push',{id,expected:2},agent);
  const p=(await run('pending')).requests[0];
  const operation={id,expected:2,op:p.op,confirm:p.confirm};
  await expect(run('push',{...operation,confirm:'changed'})).rejects.toMatchObject({status:409});
  expect(request).not.toHaveBeenCalled();
  const result=await run('push',operation);
  expect(result.status).toBe('created');
  expect((await run('read',{id})).content).toBe('second');
  expect(await run('pending')).toEqual({requests:[],drafts:[]});
});

it('attaches newer edits to the first id after a network timeout and retries the exact frozen payload',async()=>{
  const {run,request,service}=fixture(false);
  const {id}=await run('write',inputs);
  request.mockRejectedValueOnce(new ExchangeError(503,'offline'));
  await expect(run('push',{id,expected:1})).rejects.toThrow('offline');
  const body=request.mock.calls[0]![2];
  await run('write',{id,content:'changed while pending',expected:1});
  const first=await run('push',{id,expected:2});
  expect(request.mock.calls[2]![2]).toEqual(body);
  expect((await run('read',{id})).content).toBe('changed while pending');
  expect((await run('read',{id:first.id,scope:'shared'})).content).toBe(inputs.content);
  expect(await run('push',{id,expected:2})).toMatchObject({id:first.id,version:2});
  expect(service.stats()).toMatchObject({entries:1,versions:2});
});

it.each([true,false])('does not resurrect purged entries on a late receipt, modified=%s',async changed=>{
  const {run,request,server}=fixture(false);
  const {id}=await run('write',inputs);
  request.mockImplementationOnce(async(method,path,body)=>{
    server(method,path,body);
    throw new ExchangeError(503,'timeout');
  });
  await expect(run('push',{id,expected:1})).rejects.toThrow('timeout');
  const {op}=(await run('pending')).requests[0];
  if (changed) await run('write',{id,expected:1,content:'newer private text'});
  const post=server('GET','/v1/receipts/'+op);
  server('POST','/v1/admin/purge',{id:post.id,op:randomUUID(),base:1});
  const {seq}=await run('pull');
  expect(seq).toBeGreaterThan(post.seq);
  expect(await run('push',{id,expected:changed?2:1})).toMatchObject({...post,op});
  const res=await run('search',{query:inputs.content});
  expect(res.cache.seq).toEqual(seq);
  expect(res.hits).toEqual([]);
  expect((await run('search',{query:'newer'})).hits).toEqual([]);
  const {drafts,requests}=await run('pending');
  expect(requests).toEqual([]);
  expect(drafts).toHaveLength(changed?1:0);
  if(changed) expect(drafts[0].isolated).toBe(true);
});

it('returns local data during a failed pull, clearing only shared access on explicit revocation',async()=>{
  const {run,request}=fixture();
  await run('pull');
  const local=await run('write',inputs);
  await run('write',{...inputs,id:'parent',base:1});
  for (const status of [503,403]) {
    request.mockRejectedValueOnce(new ExchangeError(status,'failed'));
    await expect(run('pull')).rejects.toMatchObject({status});
    expect((await run('read',{id:'parent',scope:'shared'})).content).toBe(main.content);
  }
  request.mockRejectedValueOnce(new ExchangeError(401,'revoked'));
  await expect(run('pull')).rejects.toMatchObject({status:401});
  await expect(run('read',{id:'parent'})).rejects.toMatchObject({status:404});
  expect((await run('read',{id:local.id})).content).toBe(inputs.content);
  await run('pull');
  expect((await run('read',{id:'parent'})).content).toBe(main.content);
});

it('preserves drafts across remote updates, permission denial, and backup restoration',async()=>{
  const {run,service,server}=fixture();
  const first=await run('pull');
  await run('write',{...inputs,id:'parent',base:1});
  const {aliases,id,...body}=main;
  server('PUT','/v1/entries/parent',{...body,content:'different',base:1,op:randomUUID()});
  await expect(run('push',{id,expected:1})).rejects.toMatchObject({status:409});
  service.restore();
  const next=await run('pull');
  expect(next.epoch).not.toBe(first.epoch);
  expect(await run('read',{id})).toMatchObject({content:inputs.content,conflict:true,currentVersion:2});
  await run('write',{id,expected:1,base:2,content:'combined'});
  expect(await run('push',{id,expected:2})).toMatchObject({id,version:3});
});

it('does not send search terms, block local reads or apply paged changes partially',async()=>{
  const {run,request}=fixture();
  const head=await run('pull');
  request.mockResolvedValueOnce({epoch:head.epoch,since:1,next:2,more:true,changes:[{seq:2,entries:[],removed:['parent']}]});
  request.mockRejectedValueOnce(new ExchangeError(503,'offline'));
  await expect(run('pull')).rejects.toThrow('offline');
  expect((await run('read',{id:'parent'})).content).toBe(main.content);
  vi.spyOn(Date,'now').mockReturnValue(head.updated + 100000);
  request.mockClear();
  let release!:()=>void;
  request.mockImplementationOnce(()=>new Promise((_,reject)=>{release=()=>reject(new Error('offline'));}));
  try {
    expect((await run('search',{query:'VF_REDUCE_SUM'})).hits).toHaveLength(1);
    expect(JSON.stringify(request.mock.calls)).not.toContain('VF_REDUCE_SUM');
    expect(request.mock.calls).toHaveLength(1);
  } finally { release(); }
});

it('counts shared articles, notes and corrections separately without including drafts',async()=>{
  const {run,ctx}=fixture();
  await run('pull');
  for (const kind of ['note','correction']) {
    const local=await run('write',{...inputs,kind,target:'parent',content:'example '+kind},agent);
    await run('push',{id:local.id,expected:1},agent);
  }
  await run('write',inputs);
  const counts={articles:1,notes:1,corrections:1,total:3};
  expect((await run('sources')).cache).toMatchObject(counts);
  expect(chiefStatus(ctx.home,ctx,0,20).cache).toMatchObject(counts);
});

it('links notes to a single result, and hides one that was accepted',async()=>{
  const {run,server}=fixture();
  await run('pull');
  const local=await run('write',{...inputs,kind:'correction',target:'parent',content:'scope limits apply'},agent);
  const note=await run('push',{id:local.id,expected:1},agent);
  expect((await run('search',{query:'limits'})).hits).toMatchObject([{id:'parent',matchedNote:note.id}]);
  expect((await run('read',{id:'parent'})).notes).toMatchObject([{id:note.id}]);
  const {aliases,id,...body}=main;
  expect(server('PUT','/v1/entries/'+id,{...body,content:main.content+'\nscope limits apply',base:1,op:randomUUID(),accept:note.id,acceptBase:1}))
    .toMatchObject({version:2,status:'accepted'});
  await run('pull');
  expect((await run('search',{query:'limits'})).hits).toMatchObject([{id:'parent',version:2}]);
});

it('reports similar titles before sharing and resolves an absorbed id including old URI fragments',async()=>{
  const {run,server}=fixture();
  await run('pull');
  const work=await run('write',{...inputs,title:main.title});
  expect(work.similar).toMatchObject([{id:'parent'}]);
  const other=await run('push',{id:work.id,expected:1});
  const {aliases,id:parent,...body}=main;
  expect(server('PUT','/v1/entries/'+parent,{...body,content:main.content+'\n'+inputs.content,base:1,op:randomUUID(),merge:other.id,mergeBase:1}))
    .toMatchObject({version:2,status:'merged'});
  await run('pull');
  for (const id of [other.id,'agora://kb/'+other.id,work.id,'agora://old/x#first'])
    expect((await run('read',{id})).id).toBe('parent');
  expect((await run('list')).entries).toHaveLength(1);
});

it('requires a receipt validated against the restored epoch before clearing a draft',async()=>{
  const {run,request,service,server}=fixture(false);
  const {id}=await run('write',inputs);
  request.mockImplementationOnce(async(method,path,body)=>{
    const receipt=server(method,path,body);
    service.restore();
    return receipt;
  });
  const r=await run('push',{id,expected:1});
  expect(r.syncWarning).toBeTruthy();
  expect((await run('pending')).drafts).toHaveLength(1);
  // The same command again asks for the receipt first, and sends nothing twice.
  const verified=await run('push',{id,expected:1});
  expect(verified).toMatchObject({op:r.op,id:r.id,version:1});
  expect(verified.epoch).not.toBe(r.epoch);
  expect(request.mock.calls.filter(([method])=>method==='POST')).toHaveLength(1);
  expect(await run('pending')).toEqual({requests:[],drafts:[]});
});

it('blocks directly copying restricted project bytes and isolates credentials across origins',async()=>{
  const {run,ctx,request}=fixture();
  const source={...main,id:'private',content:'project records',aliases:[]};
  importPrivate(ctx,[source]);
  const {id}=await run('write',{...inputs,content:source.content},agent);
  await expect(run('push',{id,expected:1},agent)).rejects.toMatchObject({status:403});
  expect(request).not.toHaveBeenCalled();
  await expect(run('read',{id},{account:'bob'})).rejects.toMatchObject({status:404});
  await expect(run('read',{id},{origin:'https://other.invalid'})).rejects.toMatchObject({status:404});
});
