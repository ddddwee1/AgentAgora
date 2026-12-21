import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { publishedLibrary } from '../published-library.js';
import { readLibrary } from '../library.js';
import { AgoraOrchestrator } from '../orchestrator.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'agora-library-'));
  const org = new AgoraOrchestrator({workspaceId:'books',dbPath:':memory:',providers:{}});
  const home = (name: string) => vi.stubEnv('AGORA_HOME',join(dir,name));
  home('a');
  vi.stubEnv('AGORA_COMMONS_DIR', join(dir, 'local'));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await org.shutdown();
    rmSync(dir,{recursive:true,force:true});
  });
  org.store.setSetting('root', dir);
  const put = (base: string, name: string, data: string | Buffer) => {
    const path = join(base,'knowledge',name);
    mkdirSync(join(base,'knowledge'),{recursive:true});
    writeFileSync(path,data);
  };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c','user.name=Test','-c',
    'user.email=test@agora.invalid','-c','commit.gpgSign=false', ...args],
    {cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const repo = join(dir,'source');
  const clone = (machine: string) => {
    const copy = join(dir,machine,'published');
    git(dir,'clone','--no-checkout','--single-branch','--branch','published',repo,copy);
    return copy;
  };
  const commit = () => {
    git(repo,'add','-A');
    git(repo,'commit','-m','reviewed');
    return git(repo,'rev-parse','HEAD');
  };
  const query = (args: Record<string, unknown>) => readLibrary(org,args);
  return {dir,org,repo,git,clone,commit,put,home,query};
}

it('pins two independent readers to the published bytes, excluding working drafts and historical versions', async () => {
  const {dir,repo,git,clone,commit,put,home,query} = setup();
  git(dir,'init','-b','published',repo);
  writeFileSync(join(repo,'library.id'),'team-notes\n');
  const raw = '申请须知\r\n休假应提前 3 天申请。\r\n';
  put(repo,'请 假.md',raw);
  put(repo,'binary',Buffer.from([255,0,62]));
  put(repo,'invalid',Buffer.from([255,251]));
  put(repo,'large',Buffer.alloc(128 * 1024 + 1));
  put(repo,'.hidden','休假');
  symlinkSync('请 假.md',join(repo,'knowledge','link'));
  const v1 = commit();
  const a = clone('a'), b = clone('b');
  put(a,'请 假.md','休假提前 10 天');
  put(a,'private','休假草案');
  const search = {action:'search',query:'休假 提前'};
  const ref = 'team-notes@' + v1;
  const path = 'knowledge/请 假.md';
  const expected = {ref, contentSha256:createHash('sha256').update(raw).digest('hex')};
  const original = await query(search);
  expect(original).toMatchObject({version:v1, sourceId:'team-notes', truncated:false,
    hits:[{...expected, path, line:2, excerpt:'休假应提前 3 天申请。'}]});
  expect(JSON.stringify(original)).not.toContain(dir);
  expect(await query({scope:'shared',query:'假'})).toMatchObject({ref,files:[path]});
  expect(await query({path,ref})).toMatchObject({...expected,content:raw});
  for (const path of ['knowledge/link','knowledge/large','knowledge/binary','knowledge/invalid',
    'knowledge/private','knowledge/.hidden','knowledge/../library.id','tools/x','knowledge/*'])
    await expect(query({scope:'shared',path})).rejects.toThrow();
  home('b');
  expect(await query(search)).toEqual(original);
  put(repo,'请 假.md','休假应提前 5 天申请。');
  const v2 = commit();
  git(b,'fetch','origin');
  await expect(query({path,ref})).rejects.toThrow(/重新搜索/);
  expect(await query(search)).toMatchObject({version:v2,hits:[{excerpt:'休假应提前 5 天申请。'}]});
  // A missing ref must not fall through to HEAD or any file on disk.
  git(b,'update-ref','refs/heads/refs/remotes/origin/published',v1);
  git(b,'update-ref','-d','refs/remotes/origin/published');
  put(b,'请 假.md','休假提前 10 天');
  await expect(query(search)).rejects.toThrow(/发布版本/);
  home('a');
  expect(await query(search)).toEqual(original);
});

it('syncs only a fast-forward of the same published library, leaving drafts and old refs alone',async()=>{
  const {dir,repo,git,clone,commit,put,query}=setup();
  git(dir,'init','-b','published',repo);
  writeFileSync(join(repo,'library.id'),'team\n');
  put(repo,'note.md','before');
  const first=commit(), copy=clone('a');
  put(copy,'note.md','local draft');
  put(repo,'note.md','after');
  const second=commit();
  git(repo,'tag','irrelevant');
  const update=(guard=()=>{})=>publishedLibrary(join(dir,'a'),new AbortController().signal,undefined,guard);
  const search={action:'search',query:'after'};
  expect(await query(search)).toMatchObject({version:first,hits:[]});
  await expect(query({action:'sync'})).rejects.toThrow(/Chief/);
  let checks=0;
  await expect(update(()=>{ if(++checks===2)throw new Error('turn ended'); })).rejects.toThrow('turn ended');
  expect(await query(search)).toMatchObject({version:first,hits:[]});
  expect(await update()).toMatchObject({version:second});
  expect(await update()).toMatchObject({version:second});
  expect(await query(search)).toMatchObject({version:second,hits:[{excerpt:'after'}]});
  expect(git(copy,'rev-parse','HEAD')).toBe(first);
  expect(git(copy,'tag')).toBe('');
  expect(readFileSync(join(copy,'knowledge/note.md'),'utf8')).toBe('local draft');
  await expect(query({path:'knowledge/note.md',ref:'team@'+first})).rejects.toThrow(/重新搜索/);
  writeFileSync(join(repo,'library.id'),'other\n');
  commit();
  await expect(update()).rejects.toThrow(/库名称/);
  git(repo,'update-ref','refs/heads/published',first);
  await expect(update()).rejects.toThrow(/快进/);
  expect(await query(search)).toMatchObject({version:second});
});

it('separates local documents from project drafts and shared results, and reports incomplete scans', async () => {
  const {dir,org,put,query} = setup();
  const root = join(dir,'.agora');
  put(join(dir,'local'),'private','本机休假');
  for (let i = 0; i < 30; i++) put(root,i + '.md','项目休假');
  const q = {action:'search',query:'休假'};
  await expect(query(q)).rejects.toThrow(/未配置/);
  expect(await query({...q,scope:'project'})).toMatchObject({truncated:true,scanned:20});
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
  const {dir,repo,git,clone,commit,put,query} = setup();
  git(dir,'init','-b','published',repo);
  writeFileSync(join(repo,'library.id'),'team-manual\n');
  for (let n=0;n<24;n++) put(repo,'index-'+n+'.md','# Directory\nCache guide\nSee other notes about flushing.');
  put(repo,'topic.md','cache name\nUse Flushing for Cache rollover.\n');
  put(repo,'z-manual.md','---\ntitle: Cache flushing\n---\nFull text');
  const v=commit();
  clone('a');
  const result=await query({action:'search',query:'flushing CACHE',scope:'shared'});
  expect(result).toMatchObject({version:v,scanned:26,truncated:true});
  if (!('hits' in result)) throw new Error('expected search result');
  expect(result.hits).toHaveLength(20);
  expect(result.hits[0]).toMatchObject({path:'knowledge/z-manual.md',line:2,excerpt:'title: Cache flushing'});
  expect(result.hits[1]).toMatchObject({path:'knowledge/topic.md',line:2,excerpt:'Use Flushing for Cache rollover.'});
  expect(result.hits[0]).not.toHaveProperty('priority');
  const {path,ref,contentSha256}=result.hits[0]!;
  expect(await query({action:'read',scope:'shared',path,ref})).toMatchObject({contentSha256,version:v});
});
