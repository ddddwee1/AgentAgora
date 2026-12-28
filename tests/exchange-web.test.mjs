import assert from 'node:assert/strict';
import { test } from 'vitest';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { ExchangeStore, exchangeServer } from '../packages/core/dist/knowledge/index.js';
import { readCredential, Session, searchEntries } from '../packages/cli/knowledge-ui/session.js';

// Exercise the same request and receipt code the browser imports, against a
// loopback-only service and generated disposable credentials.
async function setup(t) {
  const home=mkdtempSync(join(tmpdir(),'agora-desk-'));
  const db=new ExchangeStore(':memory:');
  const server=exchangeServer(db,home,resolve('packages/cli/knowledge-ui'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const original=globalThis.fetch;
  const send=(path,opts)=>original(new URL(path,origin),opts);
  globalThis.fetch=send;
  t.onTestFinished(async()=>{
    globalThis.fetch=original;
    await new Promise(done=>server.close(done));
    db.close();
    rmSync(home,{recursive:true,force:true});
  });
  const users=(account,role='member',policy='allow')=>{
    const token=randomBytes(32).toString('base64url');
    db.grant(account,role,token);
    const json=JSON.stringify({account,origin,token,policy});
    const credentials=readCredential(json,origin);
    let expired=false;
    const session=new Session(credentials,()=>{expired=true;});
    return {session,json,expired:()=>expired};
  };
  return {send,home,db,users,origin};
}

test('only the login app is anonymous and credentials are bound to the exact service',async t=>{
  const {users,send,origin}=await setup(t);
  const {json,session}=users('alice');
  assert.throws(()=>readCredential(json,origin+'/different'));
  assert.throws(()=>readCredential('{}',origin));
  assert.throws(()=>readCredential('broken',origin));
  const page=await send('/');
  assert.equal(page.status,200);
  assert.match(page.headers.get('content-security-policy'),/script-src 'self'/);
  assert.match(await page.text(),/登录共享知识库/);
  for(const asset of ['exchange.js','screen.js','marked.js','reader.js','reader.css','session.js','exchange.css']) {
    const res=await send('/'+asset);
    assert.equal(res.status,200,asset);
    assert.match(res.headers.get('content-type'),asset.endsWith('js')?/javascript/:/css/);
    if(asset==='screen.js')assert.match(await res.text(),/export function sharingIssue/);
  }
  assert.equal((await send('/v1/me')).status,401);
  await session.sync();
  assert.equal(session.me.role,'member');
  await assert.rejects(session.request('/v1/admin/list'),{status:403});
  await assert.rejects(session.request(origin+'/v1/me'));
  assert.equal(JSON.stringify(session).includes(JSON.parse(json).token),false);
  session.close();
  await assert.rejects(session.sync());
});

test('two members edit, compare history, report, moderate and withdraw without stale overwrites',async t=>{
  const {users}=await setup(t);
  const a=users('alice').session,b=users('bob','admin').session;
  await a.sync();await b.sync();
  const draft={title:'离线快照',content:'中文内容',tags:['sync'],scope:'本机'};
  const {id}=await a.publish('POST','/v1/entries',draft);
  const path='/v1/entries/'+id;
  const get=s=>s.request(path);
  assert.equal((await get(a)).canWithdraw,true);
  assert.equal((await get(b)).canWithdraw,false);
  await a.publish('PUT',path,{...draft,content:'编辑结果',base:1});
  await assert.rejects(b.publish('PUT',path,{...draft,base:1}),{status:409});
  assert.equal(b.pending,undefined);
  const history=await b.request(path+'?history=1');
  assert.deepEqual(history.versions.map(v=>v.content),['编辑结果','中文内容']);
  const note=await b.publish('POST','/v1/entries',{title:'补充',content:'版本限制',kind:'note',target:id});
  assert.equal((await get(a)).canWithdraw,false);
  await assert.rejects(a.publish('DELETE',path,{base:2}),{status:403});
  await a.publish('POST',path+'/report',{reason:'incorrect'});
  await b.sync();
  const all=[...b.entries.values()];
  assert.deepEqual(searchEntries(all.filter(r=>!r.target),'版本限制','sync',all.filter(r=>r.target)).map(r=>r.id),[id]);
  assert.deepEqual(b.admin.items.find(r=>r.id===id).reasons,[{reason:'incorrect',total:1}]);
  assert.deepEqual(b.admin.maintainers,['alice','bob']);
  await b.publish('POST','/v1/admin/hide',{id,base:2});
  await a.sync();
  assert.equal(a.entries.size,0);
  assert.equal((await get(b)).state,'hidden');
  await b.publish('POST','/v1/admin/restore',{id,base:2});
  await b.publish('DELETE','/v1/entries/'+note.id,{base:1});
  assert.equal((await get(a)).canWithdraw,true);
  await a.publish('DELETE',path,{base:2});
  await b.sync();
  assert.equal(b.entries.size,0);
});

test('a lost response keeps one operation ID; full sync resets on restore and clears on revocation',async t=>{
  const {users,send,db}=await setup(t);
  const {session,expired}=users('alice');
  await session.sync();
  let writes=0;
  globalThis.fetch=async (path,opts)=>{
    const response=await send(path,opts);
    if(opts.method==='POST'){
      writes++;
      await response.text();
      throw Error('lost response');
    }
    return response;
  };
  await assert.rejects(session.publish('POST','/v1/entries',{title:'test',content:'original'}));
  const op=session.pending;
  assert.ok(op);
  await assert.rejects(session.publish('POST','/v1/entries',{title:'test',content:'changed'}));
  assert.equal((await session.recover()).op,op);
  assert.equal(writes,1);
  await session.sync();
  assert.equal(session.entries.size,1);
  db.restore();
  await session.sync();
  assert.equal(session.entries.size,1);
  db.revoke('alice');
  await assert.rejects(session.sync());
  assert.equal(expired(),true);
  assert.equal(session.entries.size,0);
});

test('operator freeze and off policy disable web writes before network submission',async t=>{
  const {users,home,db}=await setup(t);
  const s=users('alice','admin','off').session;
  await s.sync();
  assert.equal(s.me.readOnly,false);
  await assert.rejects(s.publish('POST','/v1/entries',{title:'a',content:'b'}));
  writeFileSync(join(home,'exchange-readonly'),'');
  const other=users('bob').session;
  await other.sync();
  assert.equal(other.me.readOnly,true);
  await assert.rejects(other.publish('POST','/v1/entries',{title:'a',content:'b'}));
  assert.equal(db.stats().seq,0);
});
