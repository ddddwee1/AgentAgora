import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import { hasLibrary, readLibrary } from '../library.js';
import { AgoraOrchestrator } from '../orchestrator.js';
import { KnowledgeStore } from '../knowledge/store.js';
import { knowledgeServer } from '../knowledge/transport.js';
import { localSnapshot, syncSnapshot, snapshotPath } from '../knowledge/cache.js';

const article = (name: string, value: string | Buffer) => ({path:'knowledge/' + name, bytes:Buffer.from(value)});

// readLibrary also serves exchange clients. These tests require the legacy
// snapshot response, including the scan budget and file-level references.
function expectSnapshotSearch(result: unknown): asserts result is {
  bytesRead: number; hits: Array<{path: string; ref: string; contentSha256: string}>;
} {
  expect(result).toMatchObject({bytesRead: expect.any(Number), hits: expect.any(Array)});
  if (!result || typeof result !== 'object' || !('hits' in result) || !Array.isArray(result.hits))
    throw new Error('Expected snapshot search hits');
  for (const hit of result.hits)
    expect(hit).toMatchObject({path:expect.any(String),ref:expect.any(String),contentSha256:expect.any(String)});
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'agora-library-'));
  const org = new AgoraOrchestrator({workspaceId:'books',dbPath:':memory:',providers:{}});
  const home = join(dir,'client');
  vi.stubEnv('AGORA_HOME', home);
  vi.stubEnv('AGORA_COMMONS_DIR', join(dir,'local'));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await org.shutdown();
    rmSync(dir,{recursive:true,force:true});
  });
  org.store.setSetting('root', dir);
  const put = (base: string, name: string, data: string | Buffer) => {
    const file = article(name,data);
    mkdirSync(join(base,'knowledge'),{recursive:true});
    writeFileSync(join(base,file.path),file.bytes);
  };
  const query = (args: Record<string, unknown>) => readLibrary(org,args);
  const sync = (sourceId?:string) => readLibrary(org,{action:'sync',sourceId},undefined,undefined,true);
  return {dir,org,home,put,query,sync};
}

async function service(ids=['team']) {
  const f = setup();
  const store = new KnowledgeStore(join(f.dir,'authority.sqlite'));
  const server = knowledgeServer(store,f.dir);
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const sources = ids.map(id=>({id,origin}));
  for (const root of [f.home, f.dir]) {
    mkdirSync(join(root,'tokens'),{recursive:true});
    for (const id of ids) writeFileSync(join(root,'tokens',id),id.padEnd(40,'a'),{mode:0o600});
  }
  const configure = (contents:unknown) => writeFileSync(join(f.home,'libraries.yaml'),
    typeof contents === 'string' ? contents : JSON.stringify({version:1,sources:contents}));
  configure(sources);
  const stop = () => new Promise<void>(ok=>server.close(()=>ok()));
  onTestFinished(async()=>{ if (server.listening) await stop(); store.close(); });
  return {...f,store,server,sources,origin,stop,configure};
}

it('publishes exact bytes, hides admin files, reads offline and rejects stale refs after sync', async()=>{
  const {store,dir,query,sync,stop}=await service();
  const raw='---\r\nid: leave\r\n---\r\n休假应提前 3 天申请。\r\n';
  const file=article('请 假.md',raw);
  const v1=store.publish('team',null,[file,{path:'README.md',bytes:Buffer.from('private')},
    article('_taxonomy.yaml','休假草案')],'reviewed');
  const search={action:'search',query:'休假 提前'};
  await expect(query(search)).rejects.toThrow(/尚未同步/);
  await expect(query({action:'sync'})).rejects.toThrow(/Chief/);
  await expect(sync()).resolves.toMatchObject({revision:1,version:v1.version});
  const ref='team@'+v1.version, path=file.path;
  const expected={ref,contentSha256:createHash('sha256').update(raw).digest('hex')};
  const original=await query(search);
  expect(original).toMatchObject({sourceId:'team',version:v1.version,truncated:false,
    hits:[{...expected,path,line:4,docId:'leave',excerpt:'休假应提前 3 天申请。'}]});
  expect(JSON.stringify(original)).not.toContain(dir);
  expect(await query({scope:'shared',query:'假'})).toMatchObject({ref,files:[path]});
  expect(await query({path,ref})).toMatchObject({...expected,content:raw});
  for (const bad of ['knowledge/_taxonomy.yaml','README.md','knowledge/.hidden','knowledge/../library.id','tools/x','knowledge/*'])
    await expect(query({scope:'shared',path:bad})).rejects.toThrow();
  const v2=store.publish('team',v1.version,[article('请 假.md','休假应提前 5 天申请。')],'update');
  expect(await query(search)).toEqual(original);
  expect(await sync()).toMatchObject({revision:2});
  expect(await sync()).toMatchObject({revision:2});
  await expect(query({path,ref})).rejects.toThrow(/重新搜索/);
  await stop();
  await expect(sync()).rejects.toThrow(/同步/);
  expect(await query(search)).toMatchObject({version:v2.version,hits:[{excerpt:'休假应提前 5 天申请。'}]});
});

it('rolls back as a new publication, requires the reviewed base and leaves previous data on failure', async()=>{
  const {home,store,origin,query,sync,configure}=await service();
  const file=article('a.md','first'), duplicate=article('b.md','---\nid: same\n---\ndraft');
  const first=store.publish('team',null,[file],'first');
  await sync();
  expect(()=>store.publish('team',null,[file],'bad base')).toThrow(/基版本/);
  for (const bad of [article('../private.md','secret'),article('nul.md',Buffer.from([0])),
    article('broken.md',Buffer.from([255])),article('big.md',Buffer.alloc(128*1024+1,65))])
    expect(()=>store.publish('team',first.version,[bad],'invalid')).toThrow();
  expect(()=>store.publish('team',first.version,[duplicate,{...duplicate,path:'knowledge/c.md'}],'dup')).toThrow();
  expect(()=>store.publish('team',first.version,[article('a.md','---\nid: a\nlinks: [missing]\n---\ntext')],'bad link')).toThrow(/引用/);
  const second=store.publish('team',first.version,[article('a.md','new')],'next');
  let checks=0;
  await expect(syncSnapshot(home,{id:'team',origin},new AbortController().signal,()=>{
    if (++checks===3) throw new Error('turn ended');
  })).rejects.toThrow('turn ended');
  expect(await query({sourceId:'team',path:file.path})).toMatchObject({content:'first'});
  const pinned = localSnapshot(home,{id:'team',origin})!;
  try {
    await sync();
    expect(pinned.read(first.articles[0]!).toString()).toBe('first');
    expect(await query({sourceId:'team',path:file.path})).toMatchObject({content:'new'});
  } finally { pinned.close(); }
  const third=store.rollback('team',second.version,1);
  expect(third).toMatchObject({revision:3,parent:second.version,articles:first.articles});
  expect(store.export('team',3)).toEqual([file]);
  expect(store.history('team')).toHaveLength(3);
  await sync();
  expect(await query({sourceId:'team',path:file.path})).toMatchObject({revision:3,content:'first'});
  configure([{id:'team',origin:'https://new.invalid'}]);
  await expect(query({sourceId:'team',path:file.path})).rejects.toThrow(/尚未同步/);
});

it('keeps identical paths separate, verifies refs, filters subtrees and reports incomplete coverage',async()=>{
  const {store,query,sync,home,origin}=await service(['a','b','c']);
  for (const id of ['a','b']) {
    store.publish(id,null,[article('docs/rule.md',id+' 即时生效'),article('docs2/rule.md','other')],'first');
    await sync(id);
  }
  const path='knowledge/docs/rule.md';
  const result=await query({action:'search',query:'生效',prefix:'knowledge/docs'});
  expect(result).toMatchObject({partial:true,truncated:true,scanned:2,hits:[{sourceId:'a'},{sourceId:'b'}]});
  expect(JSON.stringify(result)).not.toContain(origin);
  expectSnapshotSearch(result);
  const ref=result.hits[1]!.ref;
  expect(await query({ref,path})).toMatchObject({sourceId:'b',content:'b 即时生效'});
  expect(await query({scope:'shared',prefix:'knowledge/docs'})).toMatchObject({total:2,entries:[{sourceId:'a',path},{sourceId:'b',path}]});
  await expect(query({sourceId:'a',path,ref})).rejects.toThrow(/同一个库/);
  await expect(query({scope:'shared',path})).rejects.toThrow(/指定/);
  await expect(sync()).rejects.toThrow(/指定/);
  await expect(query({scope:'local',sourceId:'a'})).rejects.toThrow(/共享/);
  await expect(query({sourceId:'c'})).rejects.toThrow(/尚未同步/);
  await expect(query({sourceId:'absent'})).rejects.toThrow(/不可用/);
  await expect(query({sourceId:'b',prefix:'knowledge/../docs'})).rejects.toThrow();
  const db=new DatabaseSync(snapshotPath(home,{id:'b',origin}));
  db.exec("UPDATE articles SET body=x'61'");
  db.close();
  await expect(query({ref,path})).rejects.toThrow(/校验/);
  expect(await query({action:'search',query:'即时'})).toMatchObject({partial:true,hits:[{sourceId:'a'}]});
  await sync('b');
  expect(await query({ref,path})).toMatchObject({content:'b 即时生效'});
});

it('binds grants to workspace/project pairs and rejects invalid registries and disallowed transports',async()=>{
  const {dir,org,query,home,origin,configure,sources}=await service();
  const access=[{workspace:'books',projects:['core']},{workspace:'other',projects:['web']}];
  configure([{id:'team',origin,access}]);
  for (const projectId of ['web','core']) org.store.upsertProject({projectId,name:projectId,rootDir:dir,pmAgentId:null,status:'active'});
  expect(hasLibrary(undefined,'books','web')).toBe(false);
  expect(hasLibrary(undefined,'books','core')).toBe(true);
  expect(await query({action:'sources',projectId:'core'})).toMatchObject({sources:[{sourceId:'team'}]});
  expect(await query({action:'sources',projectId:'web'})).toMatchObject({sources:[]});
  await expect(query({sourceId:'team',projectId:'web'})).rejects.toThrow(/不可用/);
  await expect(query({action:'sources',projectId:'ghost'})).rejects.toThrow(/项目/);
  const withAccount = new URL('https://example.org');
  withAccount.username = 'tester';
  for (const content of [sources.concat(sources),[{id:'bad',origin,root:dir}],[{id:'bad',origin:'http://example.org'}],
    [{id:'bad',origin:withAccount.href}],[{id:'invalid',origin:'bad'}],
    'version: 1\nsources: []\nsources: []', 'version: 1\nsources: &anchor []']) {
    configure(content);
    await expect(query({action:'sources'})).rejects.toThrow(/libraries.yaml/);
  }
  rmSync(join(home,'libraries.yaml'));
  symlinkSync('missing',join(home,'libraries.yaml'));
  await expect(query({action:'sources'})).rejects.toThrow(/libraries.yaml/);
});

it('does not serve history, accept writes or follow redirects, and retains the last snapshot on a bad transfer',async()=>{
  const {origin,store,sync,query,home}=await service();
  store.publish('team',null,[article('guide.md','offline')],'base');
  const endpoint=origin+'/v1/libraries/team/snapshot';
  expect((await fetch(endpoint)).status).toBe(403);
  expect((await fetch(endpoint+'?revision=1')).status).toBe(404);
  expect((await fetch(endpoint,{method:'POST'})).status).toBe(404);
  await sync();
  const token=join(home,'tokens','team');
  const original = readFileSync(token);
  writeFileSync(token,'wrong'.repeat(8));
  await expect(sync()).rejects.toThrow(/拒绝/);
  await expect(query({action:'search',query:'offline'})).rejects.toThrow();
  writeFileSync(token,original);
  const mock=vi.spyOn(globalThis,'fetch');
  try {
    mock.mockResolvedValueOnce(new Response('{}'));
    await expect(sync()).rejects.toThrow();
    expect(mock.mock.calls[0]?.[1]?.redirect).toBe('error');
    mock.mockResolvedValueOnce(new Response(Buffer.from('wrong')));
    await expect(sync()).rejects.toThrow();
  } finally { mock.mockRestore(); }
  expect(await query({action:'search',query:'offline'})).toMatchObject({revision:1,scanned:1});
});

it('separates local documents from project drafts and shared results, and reports incomplete scans', async () => {
  const {dir,org,put,query} = setup();
  const root = join(dir,'.agora');
  put(join(dir,'local'),'private','本机休假');
  for (let i = 0; i < 30; i++) put(root,i + '.md','项目休假');
  const q = {action:'search',query:'休假'};
  await expect(query(q)).rejects.toThrow(/未配置/);
  expect(await query({...q,scope:'project'})).toMatchObject({truncated:true,scanned:30});
  const local = await query({...q,scope:'local'});
  expect(local).toMatchObject({hits:[{excerpt:'本机休假'}],label:expect.stringContaining('未发布')});
  await expect(query({...q,query:' '})).rejects.toThrow(/搜索内容/);
  await expect(query({...q,scope:'elsewhere'})).rejects.toThrow();
  const controller = new AbortController();
  const request = readLibrary(org,{...q,scope:'project'},undefined,controller.signal);
  controller.abort();
  await expect(request).rejects.toThrow(/取消/);
  const scans = Array.from({length:8}, () => query({...q,scope:'project'}));
  await expect(query(q)).rejects.toThrow(/繁忙/);
  org.beginUpgrade();
  expect((await Promise.allSettled(scans)).every(r=>r.status==='rejected')).toBe(true);
  org.cancelUpgrade();
  expect(await query({...q,scope:'local'})).toEqual(local);
});

it('reports byte-limited results and handles long Unicode lines and exact file limits', async () => {
  const {dir,put,query} = setup();
  const root = join(dir,'.agora');
  const body = Buffer.alloc(128 * 1024, 97);
  body.write('İİİ\n这是第二行，休假');
  put(root,'a.md',body);
  const search = {scope:'project',action:'search',query:'休假'};
  const first = await query(search);
  expect(first).toMatchObject({bytesRead:body.length,hits:[{line:2, excerpt:expect.stringContaining('休假')}]});
  for (let n=0; n<65; n++) put(root,'b'+n,Buffer.alloc(128 * 1024, 98));
  expect(await query({...search,query:'不存在'})).toMatchObject({bytesRead:8*1024*1024,scanned:64,truncated:true,hits:[]});
  await expect(query({scope:'project',path:'knowledge/a.md',commitSha:'untrusted'})).rejects.toThrow(/ref/);
  const list = await query({scope:'project',query:'a.md'});
  expect(list).toMatchObject({files:['knowledge/a.md']});
});

it('ranks shared topic cards and matching passages ahead of incidental mentions, even after 20 results', async () => {
  const {store,sync,query}=await service();
  const docs = Array.from({length:24},(_,n)=>article('index-'+n+'.md','# Directory\nCache guide\nSee other notes about flushing.'));
  docs.push(article('topic.md','cache name\nUse Flushing for Cache rollover.\n'));
  docs.push(article('z-manual.md','---\ntitle: Cache flushing\n---\nFull text'));
  const v=store.publish('team',null,docs,'reviewed');
  await sync();
  const result=await query({action:'search',query:'flushing CACHE',scope:'shared'});
  expect(result).toMatchObject({version:v.version,scanned:26,truncated:true});
  expectSnapshotSearch(result);
  expect(result.hits).toHaveLength(20);
  expect(result.hits[0]).toMatchObject({path:'knowledge/z-manual.md',line:2,excerpt:'title: Cache flushing'});
  expect(result.hits[1]).toMatchObject({path:'knowledge/topic.md',line:2,excerpt:'Use Flushing for Cache rollover.'});
  expect(result.hits[0]).not.toHaveProperty('priority');
  const {path,ref,contentSha256}=result.hits[0]!;
  expect(await query({action:'read',scope:'shared',path,ref})).toMatchObject({contentSha256,version:v.version});
});

it('uses FTS5 to skip unrelated blobs while enforcing aggregate scan budget across matching docs and policy recheck during sync', async()=>{
  const {store,query,sync,configure,sources}=await service(['large','small']);
  const full = Buffer.alloc(128 * 1024, 97);
  full.write('sharedword ');
  const large = Array.from({length:64},(_,n)=>article(n+'.md',full));
  store.publish('large',null,large,'large');
  const a=store.publish('small',null,[article('hit.md','sharedword 目标词')],'small');
  await sync('large');
  await sync('small');
  const focused=await query({action:'search',query:'目标词'});
  expect(focused).toMatchObject({truncated:false,partial:false,scanned:1,hits:[{sourceId:'small'}]});
  const broad=await query({action:'search',query:'sharedword'});
  expect(broad).toMatchObject({truncated:true,partial:false});
  expectSnapshotSearch(broad);
  expect(broad.bytesRead).toBeLessThanOrEqual(8*1024*1024);
  store.publish('small',a.version,[article('hit.md','updated')],'new');
  const pending=sync('small');
  configure([sources[0]]);
  await expect(pending).rejects.toThrow(/配置已改变/);
  configure(sources);
  expect(await query({action:'read',sourceId:'small',path:'knowledge/hit.md'})).toMatchObject({revision:1,content:'sharedword 目标词'});
});

it('supports FTS5 Chinese phrase matching, docId read, tag/kind filters, backlinks, delta+gzip sync, multi-lib import and verifyAll', async()=>{
  const {store,origin,query,sync,home}=await service(['team']);
  const docA='---\nid: review-handoff\ntitle: 复审交接\nkind: playbook\ntags: [协作, 验收]\nlinks: [lossless-migration]\n---\n# 复审交接\n如何做好复审交接流程。\n';
  const docB='---\nid: lossless-migration\ntitle: 无损迁移\nkind: guide\ntags: [工程, 迁移]\n---\n# 无损迁移\n保留原件与哈希校验。\n';
  const v1=store.publish('team',null,[article('a.md',docA),article('b.md',docB)],'v1');
  await sync('team');
  const zhHit=await query({action:'search',query:'复审流程'});
  expect(zhHit).toMatchObject({hits:[{docId:'review-handoff',kind:'playbook',tags:['协作','验收']}]});
  expect(await query({action:'list',scope:'shared',tag:'工程'})).toMatchObject({total:1,files:['knowledge/b.md']});
  expect(await query({action:'search',query:'校验',kind:'guide'})).toMatchObject({hits:[{docId:'lossless-migration'}]});
  expect(await query({action:'search',query:'校验',kind:'playbook'})).toMatchObject({hits:[]});
  const readB=await query({action:'read',scope:'shared',sourceId:'team',docId:'lossless-migration'});
  expect(readB).toMatchObject({path:'knowledge/b.md',docId:'lossless-migration',title:'无损迁移',kind:'guide',
    backlinks:[{path:'knowledge/a.md',docId:'review-handoff'}]});
  const docC='---\nid: extra\ntitle: 新增\n---\n新内容\n';
  const v2=store.publish('team',v1.version,[article('a.md',docA),article('b.md',docB),article('c.md',docC)],'v2');
  const tok=readFileSync(join(home,'tokens','team'),'utf8').trim();
  const deltaRes=await fetch(origin+'/v1/libraries/team/snapshot',{
    headers:{Authorization:'Bearer '+tok,'X-Agora-Base':v1.version,'X-Agora-Delta':'1','Accept-Encoding':'gzip'},
  });
  expect(deltaRes.status).toBe(200);
  const deltaJson=await deltaRes.json() as {delta:boolean;bodies:Record<string,string>;manifest:{version:string}};
  expect(deltaJson.delta).toBe(true);
  expect(deltaJson.manifest.version).toBe(v2.version);
  expect(Object.keys(deltaJson.bodies)).toHaveLength(1);
  expect(await sync('team')).toMatchObject({revision:2,version:v2.version,total:3});
  expect(await query({action:'read',scope:'shared',sourceId:'team',docId:'extra'})).toMatchObject({content:docC});
  store.reviews.grant('team','alice','contributor');
  expect(()=>store.publish('team',v2.version,[article('a.md',docA)],'sealed')).toThrow(/审核/);
  expect(store.publish('other',null,[article('x.md','# Other\n')],'import').revision).toBe(1);
  expect(store.libraries().map(l=>l.sourceId)).toEqual(['other','team']);
  expect(store.verifyAll()).toHaveLength(2);
});
