import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ddl } from './store/schema.js';

export const sessionVersion = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version as string;
/**
 * Sessions recorded under an earlier boundary are archived when a workspace opens. Every release up to the next
 * boundary opens them as they are. Move it only in a release whose notes say that it starts a new session.
 */
export const ARCHIVE_BEFORE = '0.46.0';
const read = (db:DatabaseSync,id:string,key:string) => JSON.parse(String(db.prepare(
  'SELECT value FROM workspace_settings WHERE workspace_id=? AND key=?').get(id,key)?.value ?? 'null'));
const semver = /^\d+\.\d+\.\d+$/;

/** The boundary of a session. A session of 0.46.0 recorded only its version, which was its boundary. */
export function sessionEra(setting:(key:string)=>unknown):string|undefined {
  const era=setting('session.era') ?? setting('session.version');
  return typeof era==='string' ? era : undefined;
}

/** Whether a session or backup of this boundary opens without an archive. A later boundary belongs to a newer release. */
export function eraState(era:string|undefined):'current'|'earlier'|'later' {
  if (era===ARCHIVE_BEFORE) return 'current';
  if (era===undefined) return 'earlier';
  if (!semver.test(era)) return 'later';
  return era.localeCompare(ARCHIVE_BEFORE,'en',{numeric:true})<0 ? 'earlier' : 'later';
}

export type ResourceReview = {id:string; directory?:string; resources:string[]};

// Retain only locations requiring an independent stop check. No old task,
// principal, counter or execution lease can enter the new scheduler.
function unresolved(db:DatabaseSync, workspace:string):ResourceReview[] {
  const checks:ResourceReview[]=read(db,workspace,'session.review')??[];
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='execution_intents'").get())return checks;
  for(const row of db.prepare("SELECT * FROM execution_intents WHERE workspace_id=? AND status IN ('dispatched','needs_reconciliation')").all(workspace)){
    if(String(row.stop_evidence).startsWith('stopped_'))continue;
    const r=read(db,workspace,'allocation:'+row.task_id)??read(db,workspace,'resource:'+row.task_id);
    const resources:string[]=r?.names??(r?.name?[r.name]:[]);
    const directory=typeof row.target_dir==='string'?row.target_dir:undefined;
    if(directory||resources.length) checks.push({id:'archive-'+randomUUID(),directory,resources});
  }
  return checks;
}

export type SessionStart = { root:string; file:string; archive:string; previous:string; at:number };

function sync(path:string) {
  const fd=openSync(path,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function regular(file:string) {
  const s=lstatSync(file);
  if (!s.isFile() || s.nlink!==1) throw new Error('需要独立的普通文件 '+file);
  return s;
}
export function fileHash(path:string) {
  regular(path);
  const fd=openSync(path,'r'), h=createHash('sha256'), buf=Buffer.alloc(128*1024);
  try { for(let n; (n=readSync(fd,buf))>0;)h.update(buf.subarray(0,n)); }
  finally {closeSync(fd)}
  return h.digest('hex');
}

// Never boot an old schema. The only handoff is a verified, sealed snapshot and
// an atomic rename of a blank database on the same filesystem. A crash before
// rename leaves the old file authoritative, after rename the bootstrap record is.
export function prepareSession(path:string,id:string):SessionStart|undefined {
  if(path===':memory:' || !existsSync(path))return;
  const original=regular(path);
  if(!original.size)throw Error('工作区数据文件为空或无效');
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if(db.prepare('SELECT workspace_id FROM meta').get()?.workspace_id!==id)throw Error('工作区身份与数据库不一致');
    const era=sessionEra(key=>read(db,id,key)), state=eraState(era);
    if(state==='current')return read(db,id,'session.start') ?? undefined;
    if(state==='later')throw Error('工作区来自更新的版本，请用更新的 Agora 打开');
    const version=read(db,id,'session.version');
    const root=read(db,id,'root'),file=read(db,id,'configFile')??join(root||'.','agora.config.yaml');
    if(!root || realpathSync(root)!==resolve(root) || !db.prepare('SELECT 1 FROM projects WHERE workspace_id=?').get(id))
      throw Error('数据文件缺少项目目录记录，保留原文件');
    if(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode!=='delete')throw Error('旧会话仍在使用');
    db.exec('BEGIN EXCLUSIVE');
    if(lstatSync(path).ino!==original.ino)throw Error('工作区已切换，请重新打开');
    if(db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok')throw Error('旧会话完整性校验失败');
    const hash=fileHash(path), parent=dirname(path), base=join(parent,'archives'), dest=join(base,hash);
    mkdirSync(base,{recursive:true,mode:0o700});
    if(!lstatSync(base).isDirectory())throw Error('归档目录无效');
    const info:SessionStart={root,file,previous:version??'unversioned',archive:hash,at:Date.now()};
    if(!existsSync(dest)){
      const tmp=join(base,'.'+randomUUID());
      mkdirSync(tmp,{mode:0o700});
      const files:Record<string,string>={};
      const save=(from:string,name:string)=>{
        const target=join(tmp,name);
        copyFileSync(from,target);
        sync(target);
        files[name]=fileHash(target);
        if(files[name]!==fileHash(from))throw Error('会话归档校验失败 '+name);
      };
      save(path,'snapshot.sqlite');
      const scope=read(db,id,'reset.documents')??'';
      if(scope && !/^[a-f0-9-]{36}$/.test(scope))throw Error('文档范围无效');
      const docs=join(root,'.agora','artifacts',scope);
      if(existsSync(docs) && realpathSync(docs)===docs)
        for(const name of readdirSync(docs))if(name.endsWith('.md') && lstatSync(join(docs,name)).isFile())save(join(docs,name),name);
      writeFileSync(join(tmp,'manifest.json'),JSON.stringify({...info,workspace:id,files}),{mode:0o600,flush:true});
      sync(tmp);renameSync(tmp,dest);sync(base);
    }
    if(!lstatSync(dest).isDirectory())throw Error('归档目录无效');
    const manifest=join(dest,'manifest.json');
    regular(manifest);
    const saved=JSON.parse(readFileSync(manifest,'utf8'));
    if(saved.workspace!==id || saved.files['snapshot.sqlite']!==hash ||
      Object.entries(saved.files).some(([name,sum])=>name.includes('/') || fileHash(join(dest,name))!==sum))throw Error('原会话归档校验失败');
    info.at=saved.at;
    const next=path+'.'+randomUUID();
    const fresh=new DatabaseSync(next);
    try {
      fresh.exec(ddl);
      fresh.prepare('INSERT INTO meta(workspace_id) VALUES(?)').run(id);
      const generation=randomUUID();
      for(const [key,value] of Object.entries({'session.version':sessionVersion,'session.era':ARCHIVE_BEFORE,'session.start':info,
        'session.review':unresolved(db,id),'reset.documents':generation,'reset.generation':generation}))
        fresh.prepare('INSERT INTO workspace_settings VALUES(?,?,?)').run(id,key,JSON.stringify(value));
    } finally {fresh.close()}
    sync(next);renameSync(next,path);sync(parent);
    return info;
  } finally {db.close()}
}
