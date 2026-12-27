import { randomUUID } from 'node:crypto';
import { constants, readFileSync, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync, realpathSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { planConfig, KnowledgeEdits, loadKnowledge, openWorkspace, preserveKnowledge, type AgoraOrchestratorOptions } from '@agora/core';
import { fileHash, inspectBackup, paths, preview, projectFiles, readState, setting, type Change, type Manifest } from './workspace-files.js';
import { flush, versionOf } from './upgrade/state.js';
import { installedProviders } from './workspace-providers.js';

type Options={home:string;id:string;action:Change;confirm:string};
export type Receipt={action:Change;confirm:string;workspace:string;backup:string;restore:string;generation:string;configFile:string};

function check(db:DatabaseSync) {
  if(db.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok') throw new Error('数据库完整性检查未通过');
}
function closeJournal(file:string) {
  const db=new DatabaseSync(file);
  try {
    if(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode!=='delete')
      throw new Error('数据库仍被使用，请稍后重试');
    check(db);
  } finally {db.close();}
}

function archive(options:Options, backup:string) {
  const {home,id,action,confirm}=options, p=paths(home,id);
  closeJournal(p.live);
  const info=preview(home,id,action);
  if(info.blockers.length || info.confirm!==confirm) throw new Error('工作区已变化，请重新预览');
  const {root,configFile,generation}=info;
  const dir=join(p.archives,backup);
  for(const folder of [join(home,'archives'),dirname(p.archives),p.archives,dir]){
    if(!existsSync(folder)) mkdirSync(folder,{mode:0o700});
    if(!lstatSync(folder).isDirectory()) throw new Error('归档目录无效');
  }
  const state=join(dir,'snapshot.sqlite');
  let complete=false;
  try {
    copyFileSync(p.live,state);
    const sha=fileHash(state);
    if(sha!==fileHash(p.live)) throw new Error('备份与原数据库不一致');
    const config=existsSync(configFile)?fileHash(configFile):null;
    if(config!==null) copyFileSync(configFile,join(dir,'config.yaml'));
    const files:Record<string,string>={};
    readState(state,id,db=>{
      check(db);
      const docs=projectFiles(db);
      for(const [i,f] of docs.entries()) if(f.owned) {
        const name=i+'.md';
        copyFileSync(f.path,join(dir,name));
        files[name]=fileHash(f.path);
      }
      writeFileSync(join(dir,'documents.json'),JSON.stringify(docs.map(({path,...info})=>info)),{mode:0o600,flush:true});
    });
    const data:Manifest={format:1,id:backup,workspace:id,root,at:Date.now(),version:versionOf(),
      change:action,state:sha,config,files,generation,documents:fileHash(join(dir,'documents.json'))};
    for(const name of ['snapshot.sqlite',...Object.keys(files),...(config?['config.yaml']:[])]) flush(join(dir,name));
    writeFileSync(join(dir,'manifest.json'),JSON.stringify(data),{mode:0o600,flush:true});
    flush(dir);
    flush(p.archives);
    const verified=inspectBackup(home,id,backup);
    complete=true;
    return verified;
  } finally {if(!complete) rmSync(dir,{recursive:true,force:true});}
}

// Start a new schema and copy an allow-list. No task, command receipt or session
// checkpoint can sneak into a reset through a new table or setting.
function keepTeam(db:DatabaseSync,source:string) {
  db.prepare('ATTACH DATABASE ? AS prior').run(source);
  // Migrated schemas may have the same columns in a different physical order.
  for(const [table,where] of [['principals',"tenure='persistent'"],
    ['agent_runtime_bindings','agent_id IN (SELECT agent_id FROM main.principals)'],['projects','1']] as const) {
    const columns=db.prepare('PRAGMA main.table_info('+table+')').all().map(c=>c.name).join(',');
    db.exec('DELETE FROM main.'+table+'; INSERT INTO main.'+table+' SELECT '+columns+' FROM prior.'+table+' WHERE '+where);
  }
  db.exec(`UPDATE projects SET epoch_started_seq=0;
    DELETE FROM workspace_settings;
    INSERT INTO workspace_settings SELECT * FROM prior.workspace_settings WHERE key IN
      ('root','config','configFile','configBase','config.fingerprint','config.version','implicitMain','local.checks','git.repositories');
    DELETE FROM events; DELETE FROM idempotency_keys;`);
}

export async function prepare(options:Options, providers:AgoraOrchestratorOptions['providers']) {
  const {home,id,action,confirm}=options,p=paths(home,id);
  const backup=randomUUID(),generation=randomUUID();
  const current=archive(options,backup);
  const {root}=current.m;
  const config=join(p.dir,'config-'+generation+'.yaml');
  const policy=readState(current.state,id,db=>{
    const prev=setting<{runtime:{defaultPermissionMode:string}}>(db,'config');
    const main=db.prepare("SELECT epoch FROM projects WHERE project_id='main' AND root_dir=? AND status='active'").get(root);
    return {permission:prev?.runtime.defaultPermissionMode??'plan',checks:setting(db,'local.checks')??{},
      main:Number(main?.epoch??0),epoch:Number(db.prepare('SELECT daemon_epoch FROM meta').get()!.daemon_epoch),
      floor:Math.max(Date.now(),(setting<number>(db,'reset.epochFloor')??0)+1,
        Number(db.prepare('SELECT max(epoch) AS n FROM projects').get()!.n)+1)};
  });
  const restore=action.backup?inspectBackup(home,id,action.backup):undefined;
  if(restore && restore.m.root!==root) throw new Error('备份属于不同根目录');
  preserveKnowledge(home,id,current.state,backup);
  for(const ext of ['','-wal','-shm','-journal']) rmSync(p.next+ext,{force:true});
  if(restore) copyFileSync(restore.state,p.next);
  else {
    writeFileSync(config,JSON.stringify({version:1,runtime:{defaultPermissionMode:policy.permission}})+'\n',
      {flag:'wx',mode:0o600,flush:true});
    const blank=openWorkspace({workspaceId:id,rootDir:root,dbPath:p.next,configFile:config,providers});
    await blank.shutdown();
  }
  const db=new DatabaseSync(p.next);
  let configFile=config;
  try {
    if(action.keepConfig) keepTeam(db,current.state);
    if(restore || action.keepConfig) {
      configFile=setting<string>(db,'configFile')!;
      if(!configFile || setting(db,'root')!==root) throw new Error('配置或根目录不匹配');
      const restricted=restore && policy.permission==='plan'
        ?planConfig(restore.m.config?readFileSync(join(restore.dir,'config.yaml'),'utf8'):undefined):undefined;
      if(restricted) {
        writeFileSync(config,restricted,{mode:0o600,flag:'wx',flush:true});
        configFile=config;
      } else if(restore && (existsSync(configFile)?fileHash(configFile):null)!==restore.m.config){
        if(restore.m.config) copyFileSync(join(restore.dir,'config.yaml'),config);
        else writeFileSync(config,'version: 1\n',{mode:0o600,flag:'wx',flush:true});
        configFile=config;
      }
    }
    if(action.keepConfig) rmSync(config);
    const receipt:Receipt={action,confirm,workspace:id,backup,generation,configFile,
      restore:'agora workspace restore '+backup+' --workspace '+id};
    new KnowledgeEdits(db);
    db.exec('BEGIN IMMEDIATE');
    const put=(key:string,v:unknown)=>db.prepare('INSERT OR REPLACE INTO workspace_settings VALUES(?,?,?)').run(id,key,JSON.stringify(v));
    if(restore){
      db.exec(`DELETE FROM session_checkpoints; DELETE FROM resume_intents;
        DELETE FROM idempotency_keys WHERE command_type='remote.action';
        DELETE FROM workspace_settings WHERE key LIKE 'taskSessions:%' OR key LIKE 'remote:%'
          OR key IN ('upgrade.resume','team.preview','model.holds','org.active','org.frozen');`);
      // The restored history remains inspectable but cannot instruct another execution.
      if(db.prepare("SELECT 1 FROM waves WHERE status IN ('running','paused','awaiting_human')").get())
        throw new Error('备份中存在未结束目标');
    } else {
      if(!action.keepConfig){
        db.prepare("UPDATE projects SET epoch=? WHERE project_id='main'").run(policy.main||policy.floor);
        put('configBase',root);
      }
      put('reset.documents',generation);
    }
    for(const row of db.prepare("SELECT root_dir FROM projects WHERE status='active'").all())
      if(realpathSync(String(row.root_dir))!==row.root_dir) throw new Error('原项目目录已变更');
    if(restore && setting(db,'reset.documents')){
      // Restore owned files into a new namespace. Old shares and newer files keep their own directories.
      const roots=db.prepare('SELECT DISTINCT root_dir FROM projects ORDER BY root_dir').all();
      const docs: Array<{name:string;root:number}>=JSON.parse(readFileSync(join(restore.dir,'documents.json'),'utf8'));
      for(const [key,sha] of Object.entries(restore.m.files)){
        const doc=docs[Number(key.split('.')[0])];
        if(!doc || !/^[\p{L}\p{N}_-][\p{L}\p{N}._-]*\.md$/u.test(doc.name) || !roots[doc.root])
          throw new Error('备份文档清单无效');
        let path=String(roots[doc.root]!.root_dir);
        if(realpathSync(path)!==path) throw new Error('项目目录已变化');
        for(const part of ['.agora','artifacts',generation]){
          path=join(path,part);
          if(!existsSync(path)) mkdirSync(path,{mode:0o700});
          if(!lstatSync(path).isDirectory() || path!==realpathSync(path)) throw new Error('文档目录无效');
        }
        const dest=join(path,doc.name);
        copyFileSync(join(restore.dir,key),dest,constants.COPYFILE_EXCL);
        if(fileHash(dest)!==sha) throw new Error('项目文档恢复校验失败');
      }
      put('reset.documents',generation);
    }
    if(configFile===config && restore) put('configBase',setting(db,'configBase')??dirname(setting<string>(db,'configFile')!));
    put('configFile',configFile);
    put('local.checks',policy.checks);
    put('reset.generation',generation);
    put('reset.epochFloor',policy.floor);
    put('reset.receipt',receipt);
    db.prepare('UPDATE meta SET daemon_epoch=?').run(policy.epoch);
    loadKnowledge(home,id,db);
    db.exec('COMMIT');
    check(db);
    return receipt;
  } finally {db.close();}
}

if(parentPort && workerData?.confirm) parentPort.postMessage(await prepare(workerData,installedProviders()));
