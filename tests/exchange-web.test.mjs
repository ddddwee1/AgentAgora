import assert from 'node:assert/strict';
import { test } from 'vitest';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { ExchangeStore, exchangeServer } from '../packages/core/dist/knowledge/index.js';
import { GuestSession, readCredential, Session, searchEntries } from '../packages/cli/knowledge-ui/session.js';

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

test('guest access defaults off and credentials are bound to the exact service',async t=>{
  const {users,send,origin}=await setup(t);
  const {json,session}=users('alice');
  assert.throws(()=>readCredential(json,origin+'/different'));
  assert.throws(()=>readCredential('{}',origin));
  assert.throws(()=>readCredential('broken',origin));
  const page=await send('/');
  assert.equal(page.status,200);
  assert.match(page.headers.get('content-security-policy'),/script-src 'self'/);
  const html=await page.text();
  assert.match(html,/登录共享知识库/);
  assert.doesNotMatch(html,/data-public-read/);
  assert.equal((await send('/v1/public/entries')).status,403);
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

test('guest access is GET-only and never grants access to member APIs, history or account data',async t=>{
  const {users,home,send,db}=await setup(t);
  const admin=users('maintainer','admin').session;
  const draft={title:'数据复核',tags:['review'],scope:'测试集',content:'早期版本'};
  const {id,op}=await admin.publish('POST','/v1/entries',draft);
  const path='/v1/entries/'+id;
  await admin.publish('PUT',path,{...draft,base:1,content:'最终版本'});
  await admin.publish('POST',path+'/report',{reason:'incorrect'});
  const before=db.stats();
  const marker=join(home,'exchange-public-read');
  writeFileSync(marker,'');
  for (const route of ['/','/read']) {
    const html=await (await send(route)).text();
    assert.match(html,/data-public-read/);
    assert.match(html,/免凭证只读浏览/);
  }
  const pub='/v1/public/entries';
  for (const url of ['/v1/me','/v1/changes?since=0',path,path+'?history=1','/v1/admin/list','/v1/receipts/'+op])
    assert.equal((await send(url)).status,401,url);
  for (const url of [pub+'?history=1',pub+'/'+id+'?history=1','/v1/public/admin/list','/v1/public/receipts/'+op])
    assert.equal((await send(url)).status,404,url);
  for (const method of ['POST','PUT','DELETE']) {
    assert.equal((await send(pub+'/'+id,{method})).status,405);
    assert.equal((await send(path,{method})).status,401);
  }
  for (const url of ['/v1/entries',path+'/feedback',path+'/report','/v1/admin/hide'])
    assert.equal((await send(url,{method:'POST'})).status,401,url);
  assert.equal((await send(pub,{headers:{authorization:'Bearer invalid'}})).status,400);
  const {createdAt,editedAt}=await admin.read(id);
  assert.ok(Number.isSafeInteger(createdAt) && Number.isSafeInteger(editedAt));
  const row={id,version:2,createdAt,editedAt,title:draft.title,tags:draft.tags,scope:draft.scope,kind:'article',content:'最终版本'};
  const guest=new GuestSession();
  globalThis.fetch=async (url,opts)=>{
    assert.equal(opts.method,'GET');
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers,undefined);
    assert.ok(url.startsWith(pub));
    const res=await send(url,opts);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(res.headers.has('x-agora-account'),false);
    return res;
  };
  await guest.sync();
  assert.equal(guest.locked,true);
  assert.equal(guest.publish,undefined);
  assert.deepEqual([...guest.entries.values()],[row]);
  assert.deepEqual(await guest.read('agora://kb/'+id),{...row,state:'live',notes:[]});
  rmSync(marker);
  await assert.rejects(guest.read(id),{status:403});
  assert.equal(guest.entries.size,0);
  await assert.rejects(guest.sync(),{name:'AbortError'});
  assert.deepEqual(db.stats(),before);
});

test('guests follow old links and merged notes, and lose hidden, withdrawn and purged text',async t=>{
  const {users,home,db}=await setup(t);
  const admin=users('curator','admin').session;
  const article={id:'topic',kind:'article',tags:['kb'],title:'主题',content:'原文',scope:''};
  db.seed('curator',[{...article,aliases:['agora://old/topic#prior#now']}]);
  const {id:src}=await admin.publish('POST','/v1/entries',{title:'旧条目',content:'合并前'});
  const {id:note}=await admin.publish('POST','/v1/entries',{title:'更正',content:'新证据',kind:'correction',target:src});
  await admin.publish('PUT','/v1/entries/topic',{title:'主题',content:'整合',tags:['kb'],base:1,merge:src,mergeBase:1});
  writeFileSync(join(home,'exchange-public-read'),'');
  const guest=new GuestSession();
  await guest.sync();
  const rows=[...guest.entries.values()];
  assert.equal(rows.length,2);
  assert.deepEqual(searchEntries(rows.filter(r=>!r.target),'新证据','kb',rows.filter(r=>r.target)).map(r=>r.id),['topic']);
  assert.equal((await guest.read('agora://old/topic#prior')).anchor,'now');
  const detail=await guest.read('agora://kb/'+src);
  assert.equal(detail.content,'整合');
  assert.equal(detail.notes[0].target,'topic');
  assert.deepEqual(detail.notes,[guest.entries.get(note)]);
  await admin.publish('POST','/v1/admin/hide',{id:note,base:1});
  assert.deepEqual((await guest.read('topic')).notes,[]);
  await admin.publish('POST','/v1/admin/restore',{id:note,base:1});
  await admin.publish('POST','/v1/admin/hide',{id:'topic',base:2});
  for (const id of ['topic',note,src,'agora://old/topic#prior']) await assert.rejects(guest.read(id),{status:404});
  await guest.sync();
  assert.equal(guest.entries.size,0);
  await admin.publish('POST','/v1/admin/restore',{id:'topic',base:2});
  await admin.publish('DELETE','/v1/entries/'+note,{base:1});
  await assert.rejects(guest.read(note),{status:404});
  await admin.publish('POST','/v1/admin/purge',{id:'topic',base:2});
  await assert.rejects(guest.read('topic'),{status:404});
  await guest.sync();
  assert.equal(guest.entries.size,0);
});

test('guest search refreshes across bounded pages without retaining retired items',async t=>{
  const {users,home,db}=await setup(t);
  const admin=users('curator','admin').session;
  db.seed('curator',Array.from({length:131},(_,i)=>({
    id:'topic-'+i,kind:'article',tags:[],title:'主题 '+i,content:'正文 '+i,scope:'',aliases:[]
  })));
  writeFileSync(join(home,'exchange-public-read'),'');
  const guest=new GuestSession();
  await guest.sync();
  assert.equal(guest.entries.size,131);
  await admin.publish('DELETE','/v1/entries/topic-1',{base:1});
  await guest.sync();
  assert.equal(guest.entries.has('topic-1'),false);
  assert.equal(guest.entries.size,130);
  guest.close();
  assert.equal(guest.entries.size,0);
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
