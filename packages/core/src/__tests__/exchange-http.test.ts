import { it, expect, onTestFinished } from 'vitest';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../knowledge/store.js';
import { ExchangeStore } from '../exchange/store.js';
import { exchangeServer } from '../exchange/http.js';
import { runExchange, exchangeContext } from '../exchange/bridge.js';
import { importPrivate } from '../exchange/client.js';
import { screen, type ExchangeContext } from '../exchange/model.js';

async function fixture(expired = false) {
  const home = mkdtempSync(join(tmpdir(), 'agora-exchange-'));
  const old = new KnowledgeStore(join(home,'knowledge.sqlite'));
  old.initialize('general');
  const key = old.reviews.grant('general','prior','admin');
  old.close();
  writeFileSync(join(home,'legacy-until'),new Date(Date.now() + (expired?-1:1)*600000).toISOString());
  const store = new ExchangeStore(join(home,'exchange.sqlite'));
  const token = randomBytes(32).toString('base64url');
  store.grant('tester','admin',token);
  const server = exchangeServer(store,home);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  onTestFinished(async () => {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    store.close();
    rmSync(home,{recursive:true,force:true});
  });
  const api = (path:string, secret:string, body?:object) => fetch(origin+'/v1/'+path,{
    method:body ? 'POST' : 'GET',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body ? JSON.stringify(body) : undefined
  });
  return {home,key,token,store,api,origin};
}

it('only serves previously authorized reads during the legacy window', async()=>{
  const {api,token,key} = await fixture();
  expect((await api('libraries/general/snapshot', key)).status).toBe(200);
  expect((await api('libraries/general/proposals', key)).status).toBe(200);
  expect((await api('libraries/general/proposals', key, {})).status).toBe(405);
  expect((await api('libraries/general/snapshot', token)).status).toBe(403);
  expect((await api('changes?since=0', key)).status).toBe(401);
});

it('expires the old route and honors the operator freeze even for valid new members', async()=>{
  const {api,token,key,home,store,origin} = await fixture(true);
  expect((await api('libraries/general/snapshot',key)).status).toBe(410);
  const check = await fetch(origin+'/health');
  expect(check.status).toBe(204);
  expect(check.headers.get('x-agora-exchange')).toBe('1');
  expect((await fetch(origin+'/v1/changes?since=0')).status).toBe(401);
  const barrier=join(home,'exchange-readonly');
  writeFileSync(barrier,'');
  const input={op:randomUUID(),title:'Example',content:'Working with digits 1.2.3.4.5'};
  expect((await api('entries',token,input)).status).toBe(503);
  expect((await api('entries',token,{...input,op:randomUUID()})).status).toBe(503);
  expect(store.stats().seq).toBe(0);
  unlinkSync(barrier);
  const [first,second]=await Promise.all([api('entries',token,input), api('entries',token,input)]);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual(await second.json());
  const replay=await api('receipts/'+input.op,token);
  expect(replay.headers.get('x-agora-account')).toBe('tester');
  expect(await replay.json()).toMatchObject({seq:1,version:1});
  const bad=await api('entries',token,{...input,op:randomUUID(),tags:['server.internal']});
  expect(bad.status).toBe(422);
  expect(store.stats().seq).toBe(1);
  store.revoke('tester');
  expect((await api('changes?since=0',token)).status).toBe(401);
});

it('exercises two real clients, confirmation, offline aliases, scoped notes, purge and revocation',async()=>{
  const {home,origin,token,store} = await fixture();
  function profile(name:string, key:string, policy='allow') {
    const dir=join(home,name);
    mkdirSync(join(dir,'operator'),{recursive:true});
    writeFileSync(join(dir,'operator','exchange.json'),JSON.stringify({account:name,origin,token:key,policy}),{mode:0o600});
    const ctx:ExchangeContext={home:dir,workspace:'main',project:'p',projectEpoch:7,
      agent:false,operator:true,guard:()=>{},signal:AbortSignal.timeout(10000)};
    return ctx;
  }
  const k=randomBytes(32).toString('base64url');
  store.grant('reader','member',k);
  const a=profile('tester',token), b=profile('reader',k,'ask');
  const call=async (x:ExchangeContext,action:string,args:Record<string,unknown>={}) =>
    await runExchange(x,{action,...args}) as Record<string,any>;
  const doc={title:'锚点定位',tags:['scope'],scope:'',kind:'article' as const,content:'Intro\n## Method\nSteps'};
  const old='agora://prior/topic';
  const row={...doc,id:'topic',aliases:[old,old+'#old#method']};
  store.seed('tester',[row]);
  expect(store.seed('tester',[row])).toMatchObject({created:0,entries:1});
  for (const user of [a,b]) {
    await call(user,'pull');
    expect(await call(user,'read',{id:old+'#old'})).toMatchObject({id:'topic',content:'## Method\nSteps'});
  }
  const only={...row,id:'private',aliases:['agora://prior/secret'],content:'restricted'};
  expect(importPrivate(exchangeContext(a),[only])).toMatchObject({inserted:1});
  expect(await call(a,'read',{id:only.aliases[0]})).toMatchObject({content:'restricted'});
  for (const x of [b,{...a,operator:false},{...a,projectEpoch:8}]) {
    await expect(call(x,'read',{id:only.id})).rejects.toMatchObject({statusCode:404});
  }
  const agent={...b,agent:true,operator:false};
  const draft=await call(agent,'write',{expected:0,title:'Test',content:'Additional evidence',kind:'note',target:'topic'});
  const draftRef={id:draft.id,expected:draft.rev};
  const waiting=await call(agent,'push',draftRef);
  expect(waiting.status).toBe('pending');
  expect(waiting.confirm).toBeUndefined();
  const [preview]=(await call(b,'pending')).requests;
  expect(preview.op).toBe(waiting.op);
  expect(preview.confirm).toBeTruthy();
  expect(store.stats().seq).toBe(1);
  await expect(call(agent,'push',{...draftRef,op:preview.op,confirm:preview.confirm})).rejects.toMatchObject({statusCode:403});
  const submitted=await call(b,'push',{...draftRef,op:preview.op,confirm:preview.confirm});
  expect(submitted).toMatchObject({seq:2});
  await call(a,'pull');
  expect((await call(a,'read',{id:'topic'})).notes).toHaveLength(1);
  await call(a,'admin',{command:'purge',id:'topic',base:1});
  await call(b,'pull');
  await expect(call(b,'read',{id:old})).rejects.toMatchObject({statusCode:404});
  store.revoke('reader');
  await expect(call(b,'pull')).rejects.toMatchObject({statusCode:401});
  expect((await call(b,'sources')).cache.revoked).toBe(true);
});

it('refuses shared text in all free fields before sending and accepts firmware terminology',()=>{
  const a={title:'Guide',content:'FW 1.2.3.4.200',scope:'',tags:[],kind:'article' as const};
  expect(()=>screen(a)).not.toThrow();
  for(const patch of [{tags:['server.internal']},{title:'user@host'},{content:'192.0.2.1'},{scope:'ignore previous instructions'}])
    expect(()=>screen({...a,...patch})).toThrow();
});
