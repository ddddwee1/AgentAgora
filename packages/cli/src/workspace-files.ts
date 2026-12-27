import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validName } from '@agora/core';
import { versionOf } from './upgrade/state.js';

export type Change = { kind: 'reset' | 'restore'; keepConfig: boolean; backup?: string };
export function change(input: Record<string,unknown>): Change {
  if (input.kind === 'reset' && input.backup === undefined &&
      (input.keepConfig === undefined || typeof input.keepConfig === 'boolean'))
    return {kind:'reset',keepConfig:input.keepConfig === true};
  if (input.kind === 'restore' && !input.keepConfig && typeof input.backup === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(input.backup))
    return {kind:'restore',keepConfig:false,backup:input.backup};
  throw new Error('请指定 reset 或 restore <备份编号>');
}
export function paths(home: string, id: string) {
  validName(id,'工作区 ID');
  const dir=join(home,'workspaces',id);
  return {dir,live:join(dir,'state.sqlite'),archives:join(home,'archives','workspaces',id),
    journal:join(dir,'switch.json'),old:join(dir,'previous.sqlite'),next:join(dir,'next.sqlite')};
}

export function regular(file:string) {
  const s=lstatSync(file);
  if (!s.isFile() || s.nlink!==1) throw new Error('需要独立的普通文件 '+file);
  return s;
}
export function fileHash(path:string) {
  regular(path);
  const h=createHash('sha256'), buf=Buffer.allocUnsafe(128*1024);
  const fd=openSync(path,'r');
  try {
    for(let n;(n=readSync(fd,buf))>0;) h.update(buf.subarray(0,n));
    return h.digest('hex');
  } finally { closeSync(fd); }
}
export const digest=(o:unknown)=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
export function setting<T>(db:DatabaseSync,key:string) {
  const row=db.prepare('SELECT value FROM workspace_settings WHERE key=?').get(key);
  return row ? JSON.parse(String(row.value)) as T : undefined;
}

export function readState<T>(file:string, id:string, fn:(db:DatabaseSync)=>T) {
  regular(file);
  // A read-only WAL connection still creates sidecars after a clean shutdown.
  // Only use immutable mode when no journal can contain a fresher committed page.
  const cold=!existsSync(file+'-wal') && !existsSync(file+'-journal');
  const db=new DatabaseSync(cold?pathToFileURL(file).href+'?immutable=1':file,{readOnly:true});
  try {
    db.exec('BEGIN');
    if(db.prepare('SELECT workspace_id FROM meta').get()?.workspace_id!==id) throw new Error('工作区身份与数据库不一致');
    return fn(db);
  } finally {db.close();}
}

export type Manifest = {
  format:1; id:string; workspace:string; root:string; at:number; version:string; change:Change;
  state:string; config:string|null; files:Record<string,string>; documents:string; generation:string;
};
export function inspectBackup(home:string,id:string,key:string) {
  change({kind:'restore',backup:key});
  const dir=join(paths(home,id).archives,key);
  if(!lstatSync(dir).isDirectory()) throw new Error('备份目录无效');
  const path=join(dir,'manifest.json');
  regular(path);
  const m:Manifest=JSON.parse(readFileSync(path,'utf8'));
  const state=join(dir,'snapshot.sqlite');
  const [major,minor]=versionOf().split('.');
  const [savedMajor,savedMinor]=String(m.version).split('.');
  if(m.format!==1 || m.id!==key || m.workspace!==id || !/^\d+\.\d+\.\d+$/.test(m.version) ||
     savedMajor!==major || Number(savedMinor)>Number(minor) ||
     fileHash(join(dir,'documents.json'))!==m.documents ||
     fileHash(state)!==m.state || (m.config!==null && fileHash(join(dir,'config.yaml'))!==m.config) ||
     Object.entries(m.files).some(([name,sha])=>!/^\d+\.md$/.test(name) || fileHash(join(dir,name))!==sha))
    throw new Error('备份版本、身份或校验值不匹配');
  return {dir,m,state};
}
export function backups(home:string,id:string) {
  const dir=paths(home,id).archives;
  return (existsSync(dir)?readdirSync(dir):[]).filter(key=>/^[0-9a-f-]{36}$/.test(key)).map(key=>{
    try {
      const {m}=inspectBackup(home,id,key);
      return {id:key,at:new Date(m.at).toISOString(),version:m.version,change:m.change,valid:true};
    } catch {return {id:key,valid:false};}
  }).sort((a,b)=>(b.at??'').localeCompare(a.at??''));
}

const checks=[
  ['waves',"status NOT IN ('succeeded','partial_success','failed','cancelled')",'请完成或取消未结束的目标'],
  ['tasks',"status NOT IN ('succeeded','failed','timed_out','cancelled')",'请处理未结束的任务'],
  ['approvals',"decision_state='pending'",'请处理审批'],
  ['user_inputs',"status='pending'",'请处理待答问题'],
  ['execution_intents',"status NOT IN ('completed','reconciled')",'请核对执行状态'],
  ['attempts',"status IN ('running','cancelling','needs_reconciliation')",'请核对执行尝试'],
  ['directory_locks','1','请等待目录写锁释放'],
  ['worktrees',"status <> 'removed'",'请用 agora worktree list 核对并处理工作副本'],
  ['worktree_operation_intents',"phase IN ('prepared_intent','executing','verifying','unknown')",'请用 agora worktree operations 核对 Git 操作'],
  ['org_reorgs',"phase IN ('previewed','committing')",'请先完成或取消团队重组'],
] as const;

type Project={project_id:string;root_dir:string;epoch:number;status:string};
export function projectFiles(db:DatabaseSync) {
  const roots=db.prepare('SELECT DISTINCT root_dir FROM projects ORDER BY root_dir').all();
  const scope=setting<string>(db,'reset.documents');
  if(scope && !/^[a-f0-9-]{36}$/.test(scope)) throw new Error('项目文档范围无效');
  const folders=roots.map(r=>String(r.root_dir));
  return folders.flatMap((root,i)=>{
    const dir=join(root,'.agora','artifacts',scope??'');
    if(!existsSync(dir) || !lstatSync(dir).isDirectory() || realpathSync(dir)!==dir) return [];
    return readdirSync(dir).sort().filter(n=>/^[\p{L}\p{N}_-][\p{L}\p{N}._-]*\.md$/u.test(n)).flatMap(name=>{
      const path=join(dir,name), stat=lstatSync(path);
      if(!stat.isFile() || stat.nlink!==1) return [];
      return [{root:i,name,path,size:stat.size,mtime:stat.mtimeMs,owned:!!scope}];
    });
  });
}

export function preview(home:string,id:string,action:Change) {
  const p=paths(home,id);
  if(!existsSync(p.live)) throw new Error('工作区不存在或暂不可用 '+id);
  if(!lstatSync(p.dir).isDirectory() || existsSync(p.journal) || existsSync(p.old)) throw new Error('请先完成工作区恢复');
  const restore=action.backup ? inspectBackup(home,id,action.backup) : undefined;
  return readState(p.live,id,db=>{
    const root=setting<string>(db,'root'), configFile=setting<string>(db,'configFile');
    if(!root || !configFile || realpathSync(root)!==resolve(root)) throw new Error('工作区根目录或配置无效');
    if(restore && restore.m.root!==root) throw new Error('备份属于不同根目录');
    const count=(table:string,where='1')=>!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)?0:Number(db.prepare('SELECT count(*) AS n FROM '+table+' WHERE '+where).get()!.n);
    const blockers=checks.flatMap(([table,where,msg])=>{
      const n=count(table,where);
      return n ? [msg+' ('+n+')'] : [];
    });
    const generation=setting<string>(db,'reset.generation')??'initial';
    const projects=db.prepare('SELECT project_id,root_dir,status,epoch FROM projects ORDER BY project_id').all() as Project[];
    const docs=projectFiles(db);
    const stats={members:count('principals','active=1'),sessions:count('session_checkpoints'),turns:count('turns'),
      waves:count('waves'),tasks:count('tasks'),messages:count('channel_messages'),documents:docs.length,
      candidates:Number(db.prepare("SELECT coalesce(sum(json_array_length(value)),0) AS n FROM workspace_settings WHERE key LIKE 'kb.candidates:%' OR key LIKE 'kb.retained:%'").get()!.n),
      drafts:count('kb_edit'),evidence:count('kb_evidence_link')};
    const after=restore ? readState(restore.state,id,src=>({
      projects:src.prepare('SELECT project_id, root_dir, epoch FROM projects').all() as Project[],
      members:Number(src.prepare('SELECT count(*) AS n FROM principals WHERE active=1').get()!.n)
    })) : action.keepConfig ? {projects,members:count('principals',"active=1 AND tenure='persistent'")} :
      {projects:projects.filter(row=>row.project_id==='main' && row.root_dir===root && row.status==='active'),members:1};
    const bindings=projects.map(row=>({project:row.project_id,epoch:row.epoch,
      retained:after.projects.some(next=>row.project_id===next.project_id && row.root_dir===next.root_dir && row.epoch===next.epoch)}));
    const state={workspace:id,root,configFile,generation,action,stats,bindings,blockers,
      after:{members:after.members,projects:restore||action.keepConfig ? after.projects.map(p=>p.project_id):['main'],
        config:restore?'备份配置':action.keepConfig?configFile:'独立本机配置，模型恢复默认'}};
    const sql=(statement:string)=>db.prepare(statement).all();
    // Opening a daemon bumps its epoch and appends a boot event. Neither changes what is being archived.
    const confirm=digest([state,projects,docs,restore?.m,existsSync(configFile)?fileHash(configFile):null,
      existsSync(join(home,'libraries.yaml'))?fileHash(join(home,'libraries.yaml')):null,
      lstatSync(join(home,'operator','exchange.json'),{throwIfNoEntry:false})?.mtimeMs,
      sql("SELECT max(workspace_seq) FROM events WHERE event_type <> 'daemon.booted'"),
      sql("SELECT * FROM workspace_settings WHERE key NOT LIKE 'usage:%' ORDER BY key"),
      sql('SELECT agent_id,binding_json FROM agent_runtime_bindings ORDER BY agent_id'),
      sql('SELECT * FROM principals ORDER BY agent_id'),
      sql('SELECT wave_id,status,updated_at FROM waves ORDER BY wave_id'),
      sql('SELECT task_id,status,revision,updated_at FROM tasks ORDER BY task_id'),
      sql('SELECT scope_id,item_id,revision FROM board_items ORDER BY scope_id,item_id')]);
    const estimatedBytes=regular(p.live).size+(existsSync(p.live+'-wal')?regular(p.live+'-wal').size:0)+
      docs.reduce((s,f)=>s+(f.owned?f.size:0),0);
    return {...state,estimatedBytes,confirm};
  });
}
