import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lab, addGoal, goals } from './fixtures/upgrade-lab.mjs';
import { AgoraDaemonClient } from '../packages/daemon/dist/index.js';
import { startOrgTreeTui } from '../packages/cli/dist/tui/index.js';
import { exchangeContext, importPrivate } from '../packages/core/dist/knowledge/index.js';

function openBox(t) {
  const box=lab(t);
  const id='demo';
  const call=(...args)=>JSON.parse(box.ok(...args,'--workspace',id,'--json'));
  const plan=(...args)=>call('workspace',...args,'--dry-run');
  const apply=(p,...args)=>call('workspace',...args,'--confirm',p.confirm);
  const dir=box.file('workspaces',id);
  return {...box,id,call,plan,apply,dir,db:join(dir,'state.sqlite')};
}
function withDb(file,fn) {
  const db=new DatabaseSync(file);
  try{return fn(db);} finally {db.close();}
}

test('offline defaults, source selection and read-only preview without a daemon',t=>{
  const {home,call,plan,run,stop,file,cwd,db}=openBox(t);
  assert.notEqual(run('workspace','reset','--dry-run','--workspace','absent').status,0);
  assert(!existsSync(home));
  assert.deepEqual(call('kb','search','tile').hits,[]);
  assert(!existsSync(file('libraries')));
  writeFileSync(join(cwd,'note.md'),'tile size in example');
  const note=call('kb','edit','--title','tiling','--file','note.md');
  assert.equal(note.localOnly,true);
  assert.equal(call('kb','search','tile').hits[0].id,note.id);
  assert.equal(call('kb','show',note.id).content,'tile size in example');
  assert.notEqual(run('kb','push',note.id,'--expected','1','--workspace','demo').status,0);
  stop();
  assert.equal(plan('reset').workspace,'demo');
  assert(!existsSync(file('daemon.pid')));
  assert(!existsSync(db+'-wal'));
  assert(!existsSync(file('archives')));
  assert.notEqual(run('workspace','reset','--workspace','demo').status,0);
  assert(!existsSync(file('daemon.pid')));
  addGoal(db,'blocked');
  withDb(db,d=>d.exec("UPDATE waves SET status='paused'"));
  assert.match(plan('reset').blockers.join(),/目标/);
  mkdirSync(file('operator'),{recursive:true});
  writeFileSync(file('operator','exchange.json'),'{}',{mode:0o600});
  assert.notEqual(run('kb','search','tile','--workspace','demo').status,0);
  assert.equal(call('kb','search','tile','--scope','local').hits[0].id,note.id);
});

test('both reset modes, notes bound to the project, stale callers and restore without rolling back new notes',async t=>{
  const box=openBox(t);
  const {id,home,cwd,db,file,call,plan,apply,ok,stop,run}=box;
  const yaml=join(cwd,'agora.config.yaml');
  const original='version: 1\nruntime: {maxResidentProcesses: 9}\n';
  writeFileSync(yaml,original);
  writeFileSync(join(cwd,'source.txt'),'uncommitted');
  const artifacts=join(cwd,'.agora','artifacts');
  mkdirSync(artifacts,{recursive:true});
  writeFileSync(join(artifacts,'existing.md'),'another workspace');
  call('status');
  ok('status','--workspace','peer');
  stop();
  addGoal(db,'one');
  withDb(db,d=>{
    d.exec("UPDATE projects SET epoch=7 WHERE project_id='main'");
  });
  mkdirSync(file('operator'),{recursive:true});
  writeFileSync(file('operator','exchange.json'),JSON.stringify({origin:'http://127.0.0.1:1',account:'fixture',
    token:randomBytes(32).toString('base64url'),policy:'off'}),{mode:0o600});
  const seed={id:'manual',title:'fixture',content:'local operating guide',tags:[],kind:'article',scope:'project',aliases:[]};
  const ctx=exchangeContext({home,workspace:id,project:'main',projectEpoch:7,operator:true,agent:false,guard:()=>{},signal:AbortSignal.timeout(60000)});
  importPrivate(ctx,[seed]);
  ok('workspace');
  const client=new AgoraDaemonClient(file('daemon.sock'));
  await client.connect();
  t.onTestFinished(()=>client.close());
  const peer=JSON.parse(ok('workspace'));
  const initial=plan('reset','--keep-config');
  assert.deepEqual(initial.blockers,[]);
  await assert.rejects(client.request('workspace.switch',{workspaceId:id,...initial.action,confirm:initial.confirm,operatorId:'remote:fake'}));
  const first=apply(initial,'reset','--keep-config');
  assert.deepEqual(apply(initial,'reset','--keep-config'),first);
  assert.deepEqual(goals(db),[]);
  // The new session keeps its boundary, whatever the version of the package: no later release may read it as foreign.
  const era=withDb(db,d=>d.prepare("SELECT value FROM workspace_settings WHERE key='session.era'").get()?.value);
  assert.equal(era,JSON.stringify((await import('../packages/core/dist/session.js')).ARCHIVE_BEFORE));
  assert.equal(call('kb','show','manual').content,seed.content);
  assert.equal(call('kb').cache.privateEntries,1);
  const second=apply(plan('reset'),'reset');
  assert.notEqual(first.generation,second.generation);
  assert.equal(JSON.parse(ok('workspace')).pid,peer.pid);
  assert.deepEqual(JSON.parse(ok('model','--workspace','peer')).members.map(m=>m.agentId),['chief']);
  await assert.rejects(client.request('workspace.submit',{workspaceId:id,expectedGeneration:first.generation,text:'old message'}),/重置/);
  assert.deepEqual(call('model').members.map(m=>m.agentId),['chief']);
  assert.equal(call('kb','show','manual').content,seed.content);
  const owned=join(artifacts,second.generation);
  mkdirSync(owned);
  writeFileSync(join(owned,'new.md'),'archived document');
  assert.equal(readFileSync(yaml,'utf8'),original);
  assert.equal(readFileSync(join(cwd,'source.txt'),'utf8'),'uncommitted');
  assert.equal(readFileSync(join(artifacts,'existing.md'),'utf8'),'another workspace');
  assert.deepEqual(JSON.parse(readFileSync(second.configFile,'utf8')),{version:1});
  stop();
  assert.deepEqual(call('model').members.map(m=>m.agentId),['chief']);
  const saved=call('kb','edit','--title','later','--file','source.txt');
  const restore=plan('restore',first.backup);
  const third=apply(restore,'restore',first.backup);
  assert.deepEqual(goals(db),['one']);
  assert.equal(call('kb','show',saved.id).content,'uncommitted');
  assert.equal(call('workspace').backups.length,3);
  const stale=plan('reset');
  writeFileSync(yaml,original+'# edited\n');
  assert.notEqual(run('workspace','reset','--workspace',id,'--confirm',stale.confirm).status,0);
  const archive=file('archives','workspaces',id,first.backup,'snapshot.sqlite');
  writeFileSync(archive,'corrupt');
  assert.notEqual(run('workspace','restore',first.backup,'--workspace',id,'--dry-run').status,0);
  assert.deepEqual(goals(db),['one']);
  writeFileSync(join(owned,'new.md'),'newer document');
  const latest=apply(plan('restore',third.backup),'restore',third.backup);
  assert.equal(readFileSync(join(artifacts,latest.generation,'new.md'),'utf8'),'archived document');
  assert.equal(readFileSync(join(owned,'new.md'),'utf8'),'newer document');
  // Restore the exact saved configuration without overwriting later edits to the project.
  const old=apply(plan('restore',second.backup),'restore',second.backup);
  assert.notEqual(old.configFile,yaml);
  assert.equal(readFileSync(old.configFile,'utf8'),original);
  assert.equal(readFileSync(yaml,'utf8'),original+'# edited\n');
});

test('a reset typed in the terminal interface shows its preview first and runs only with the code of that preview',async t=>{
  const {id,home,db,file,ok,stop}=openBox(t);
  ok('status','--workspace',id);stop();addGoal(db,'old');ok('workspace');
  vi.stubEnv('AGORA_HOME',home);
  const self=()=>stdin;
  const stdin=Object.assign(new PassThrough(),{isTTY:true,setRawMode:self,ref:self,unref:self});
  const stdout=Object.assign(new PassThrough(),{isTTY:true,columns:120,rows:40}).resume();
  const handed=[];
  const tui=await startOrgTreeTui({socketPath:file('daemon.sock'),workspaceId:id,stdin,stdout,
    control:{handoff:next=>handed.push(next)},startDaemon:async()=>{}});
  t.onTestFinished(()=>{tui.close();vi.unstubAllEnvs();});
  const type=async(line,answer)=>{
    for(const keys of ['/',line,'\r']) {stdin.write(keys);await new Promise(done=>setTimeout(done,35));}
    return vi.waitFor(()=>{
      const rows=tui.store.getViewState().focusedRows.map(row=>row.map(part=>part.text).join('')).join('\n');
      return answer.exec(rows) ?? assert.fail(rows);
    },{timeout:5000});
  };
  await type('workspace',/工作区\s+demo/);
  const [,code]=await type('workspace reset --keep-config',/仅清空历史 · demo[^]*确认执行请输入 \/workspace reset --keep-config --confirm ([0-9a-f]{10})\s/);
  await type('workspace reset --keep-config --confirm 0123456789',/确认码不符或状态已变化/);
  // The code belongs to what was previewed, not to a reset that also drops the configuration.
  await type('workspace reset --confirm '+code,/确认码不符[^]*确认码不符/);
  await type('workspace restore nothing',/请指定 reset 或 restore <备份编号>/);
  await type('remote pair',/请在本机终端运行 agora remote pair/);
  assert.deepEqual(goals(db),['old']);
  assert.deepEqual(handed,[]);
  for(const keys of ['/','workspace reset --keep-config --confirm '+code,'\r']) {stdin.write(keys);await new Promise(done=>setTimeout(done,35));}
  await tui.waitUntilExit();
  assert.match(handed[0].resetNote,/agora workspace restore [0-9a-f-]{36} --workspace demo/);
  assert.deepEqual(goals(db),[]);
});

test('startup rolls back incomplete replacements and finishes committed ones before accepting commands',t=>{
  const {id,db,dir,call,stop}=openBox(t);
  call('status');stop();addGoal(db,'old');
  for(const phase of ['prepared','committed']){
    renameSync(db,join(dir,'previous.sqlite'));
    copyFileSync(join(dir,'previous.sqlite'),db);
    const generation=randomUUID();
    withDb(db,d=>{
      d.prepare("INSERT INTO workspace_settings VALUES('demo','reset.generation',?)").run(JSON.stringify(generation));
      d.exec('DELETE FROM waves');
    });
    writeFileSync(join(dir,'switch.json'),JSON.stringify({phase,before:'initial',receipt:{generation,workspace:id}}));
    call('status');
    assert.deepEqual(goals(db),phase==='prepared'?['old']:[]);
    assert(!existsSync(join(dir,'switch.json')));
    assert(!existsSync(join(dir,'previous.sqlite')));
    stop();
  }
});
