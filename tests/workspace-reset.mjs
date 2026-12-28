import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lab, addGoal, goals } from './fixtures/upgrade-lab.mjs';
import { AgoraDaemonClient } from '../packages/daemon/dist/index.js';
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
  writeFileSync(file('libraries.yaml'),'version: 1\nsources: []\ndefaults: {capture: true}\n');
  assert.equal(call('kb','status').capture,true);
  writeFileSync(file('libraries.yaml'),'version: 1\nsources: []\ndefaults: {capture: true}\npolicies: [{workspace: demo, project: main, capture: false}]\n');
  assert.equal(call('kb','status').capture,false);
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

test('both reset modes, durable project evidence, stale callers and restore without rolling back new notes',async t=>{
  const box=openBox(t);
  const {id,home,cwd,db,file,call,plan,apply,ok,stop,run}=box;
  const yaml=join(cwd,'agora.config.yaml');
  const original='version: 1\nruntime: {defaultPermissionMode: yolo, maxResidentProcesses: 9}\nprojects:\n  main: {rootDir: ., workers: {tester: {}}}\n  other: {rootDir: ., pm: null}\n';
  writeFileSync(yaml,original);
  writeFileSync(join(cwd,'source.txt'),'uncommitted');
  const artifacts=join(cwd,'.agora','artifacts');
  mkdirSync(artifacts,{recursive:true});
  writeFileSync(join(artifacts,'existing.md'),'another workspace');
  call('init');
  ok('init','--workspace','peer');
  stop();
  addGoal(db,'one');
  withDb(db,d=>{
    d.exec(`UPDATE projects SET epoch=7 WHERE project_id='main';
      UPDATE principals SET project_epoch=7 WHERE project_id='main';
      INSERT INTO tasks(task_id,wave_id,workspace_id,project_id,project_epoch,title,assignee,acceptance_criteria,status,created_at,updated_at)
      VALUES('original','wave-one','demo','main',7,'demo','chief','accept','succeeded',1,2);
      INSERT INTO attempts(attempt_id,workspace_id,task_id,task_revision,executor_agent_id,turn_id,status,started_at,ended_at)
      VALUES('a','demo','original',1,'chief','t','succeeded',1,2);
      INSERT INTO artifacts(artifact_id,workspace_id,task_id,attempt_id,kind,version_ref,verdict,created_at)
      VALUES('proof','demo','original','a','report','v','accepted',1);
      CREATE TABLE IF NOT EXISTS kb_evidence_link(domain TEXT,doc TEXT,rev INTEGER,sha TEXT,dependency TEXT,artifact TEXT,PRIMARY KEY(domain,doc,rev,artifact));
      INSERT INTO kb_evidence_link VALUES('fixture','doc',1,'hash','v','proof');`);
    const candidate={id:'abcdef123',claim:'tiling',scope:'device',evidence:'verified',relatedId:'',counterexample:'',
      taskId:'original',attemptId:'a',revision:1,evidenceRef:'proof',version:'v',status:'open'};
    d.prepare("INSERT INTO workspace_settings VALUES('demo',?,?)").run('kb.candidates:["main",7]',JSON.stringify([candidate]));
  });
  mkdirSync(file('operator'),{recursive:true});
  writeFileSync(file('operator','exchange.json'),JSON.stringify({origin:'http://127.0.0.1:1',account:'fixture',
    token:randomBytes(32).toString('base64url'),policy:'off'}),{mode:0o600});
  const seed={id:'manual',title:'fixture',content:'local operating guide',tags:[],kind:'article',scope:'project',aliases:[]};
  const ctx=exchangeContext({home,workspace:id,project:'main',projectEpoch:7,operator:true,agent:false,guard:()=>{},signal:AbortSignal.timeout(60000)});
  importPrivate(ctx,[seed]);
  ok('daemon','start');
  const client=new AgoraDaemonClient(file('daemon.sock'));
  await client.connect();
  t.after(()=>client.close());
  const peer=JSON.parse(ok('workspace','list'));
  const initial=plan('reset','--keep-config');
  assert.equal(initial.stats.candidates,1);
  assert.equal(initial.stats.evidence,1);
  assert.deepEqual(initial.blockers,[]);
  await assert.rejects(client.request('workspace.switch',{workspaceId:id,...initial.action,confirm:initial.confirm,operatorId:'remote:fake'}));
  const first=apply(initial,'reset','--keep-config');
  assert.deepEqual(apply(initial,'reset','--keep-config'),first);
  assert.deepEqual(goals(db),[]);
  assert(call('init').models.some(m=>m.agentId==='main/tester'));
  assert.equal(call('kb','show','manual','--project','main').content,seed.content);
  assert.equal(call('kb','status','--project','main').cache.privateEntries,1);
  assert.notEqual(run('kb','show','manual','--project','other','--workspace',id).status,0);
  const candidates=()=>call('library','list','--project','main','--scope','project').candidates;
  assert.equal(candidates()[0].needsReview,false);
  assert.equal(candidates()[0].archive,first.backup);
  const full=plan('reset');
  assert.deepEqual(full.bindings.map(p=>p.retained),[true,false]);
  const second=apply(full,'reset');
  assert.notEqual(first.generation,second.generation);
  assert.equal(JSON.parse(ok('workspace','list')).pid,peer.pid);
  assert.equal(JSON.parse(ok('init','--workspace','peer')).projects.length,2);
  await assert.rejects(client.request('workspace.submit',{workspaceId:id,expectedGeneration:first.generation,text:'old message'}),/重置/);
  assert.deepEqual(call('init').models.map(m=>m.agentId),['chief']);
  assert.equal(call('kb','show','manual').content,seed.content);
  assert.equal(candidates().length,1);
  const owned=join(artifacts,second.generation);
  mkdirSync(owned);
  writeFileSync(join(owned,'new.md'),'archived document');
  assert.equal(readFileSync(yaml,'utf8'),original);
  assert.equal(readFileSync(join(cwd,'source.txt'),'utf8'),'uncommitted');
  assert.equal(readFileSync(join(artifacts,'existing.md'),'utf8'),'another workspace');
  assert.deepEqual(JSON.parse(readFileSync(second.configFile,'utf8')),{version:1});
  stop();
  assert.deepEqual(call('init').models.map(m=>m.agentId),['chief']);
  const saved=call('kb','edit','--title','later','--file','source.txt');
  const restore=plan('restore',first.backup);
  const third=apply(restore,'restore',first.backup);
  assert.deepEqual(goals(db),['one']);
  assert.equal(call('kb','show',saved.id).content,'uncommitted');
  assert.equal(candidates().length,1);
  assert.equal(call('workspace','backups').length,3);
  assert.equal(call('init').models.some(m=>m.agentId==='main/tester'),true);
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
  // The project's file changed since the backup. The copy that is restored loses the approval mode, and nothing else.
  const old=apply(plan('restore',second.backup),'restore',second.backup);
  assert.notEqual(old.configFile,yaml);
  assert.match(readFileSync(old.configFile,'utf8'),/maxResidentProcesses: 9/);
  assert.doesNotMatch(readFileSync(old.configFile,'utf8'),/defaultPermissionMode/);
  assert.equal(readFileSync(yaml,'utf8'),original+'# edited\n');
});

test('startup rolls back incomplete replacements and finishes committed ones before accepting commands',t=>{
  const {id,db,dir,call,stop}=openBox(t);
  call('init');stop();addGoal(db,'old');
  for(const phase of ['prepared','committed']){
    renameSync(db,join(dir,'previous.sqlite'));
    copyFileSync(join(dir,'previous.sqlite'),db);
    const generation=randomUUID();
    withDb(db,d=>{
      d.prepare("INSERT INTO workspace_settings VALUES('demo','reset.generation',?)").run(JSON.stringify(generation));
      d.exec('DELETE FROM waves');
    });
    writeFileSync(join(dir,'switch.json'),JSON.stringify({phase,before:'initial',receipt:{generation,workspace:id}}));
    call('init');
    assert.deepEqual(goals(db),phase==='prepared'?['old']:[]);
    assert(!existsSync(join(dir,'switch.json')));
    assert(!existsSync(join(dir,'previous.sqlite')));
    stop();
  }
});
