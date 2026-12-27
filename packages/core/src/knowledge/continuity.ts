import { DatabaseSync } from 'node:sqlite';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { KnowledgeEdits } from './edits.js';
import { digest } from './snapshot.js';
import { libraryHome } from '../library-registry.js';
import type { Candidate } from './candidates.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

// Only a managed workspace owns a project store. A restored database is a consumer,
// never an authority for knowledge written since that backup.
export function projectStore(home:string, workspace:string, global=false, readOnly=false) {
  const dir=join(home,'libraries');
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file=join(dir,global?'preferences.sqlite':'projects-'+digest(workspace)+'.sqlite');
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if(!lstatSync(dir).isDirectory() || stat && (!stat.isFile() || stat.nlink!==1)) throw new Error('本机项目知识库路径无效');
  const db=new DatabaseSync(file,{readOnly});
  if (readOnly) return db;
  try {
    chmodSync(file,0o600);
    new KnowledgeEdits(db);
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS project_preferences(
        owner TEXT, project TEXT, epoch INTEGER, root TEXT, id TEXT, body TEXT NOT NULL, status TEXT NOT NULL,
        source TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(owner,project,epoch,root,id));
      CREATE TABLE IF NOT EXISTS preference_receipts(scope TEXT, op TEXT, digest TEXT, PRIMARY KEY(scope,op));
      CREATE TABLE IF NOT EXISTS preference_versions(
        owner TEXT, project TEXT, epoch INTEGER, root TEXT, version TEXT NOT NULL, PRIMARY KEY(owner,project,epoch,root));
      CREATE TABLE IF NOT EXISTS bindings(project TEXT,epoch INTEGER,root TEXT,PRIMARY KEY(project,epoch));
      CREATE TABLE IF NOT EXISTS lessons(project TEXT,epoch INTEGER,id TEXT,data TEXT,source TEXT,verified INTEGER,
        PRIMARY KEY(project,epoch,id));`);
    return db;
  } catch(e) {db.close();throw e;}
}

export function queueLessons(store:WorkspaceStateStore,project:string,epoch:number,items:Candidate[]) {
  if(store.dbPath!==join(libraryHome(),'workspaces',store.workspaceId,'state.sqlite')) return;
  // The workspace commit keeps the source records for retry. Never publish on a rolled-back delivery.
  store.onAfterCommit(()=>{
    const db=projectStore(libraryHome(),store.workspaceId);
    try{
      db.exec('BEGIN IMMEDIATE');
      const save=db.prepare(`INSERT INTO lessons VALUES(?,?,?,?,'',0)
        ON CONFLICT(project,epoch,id) DO UPDATE SET data=excluded.data`);
      for(const item of items) save.run(project,epoch,item.id,JSON.stringify(item));
      db.exec('COMMIT');
    } finally {db.close();}
  });
}

export function preserveKnowledge(home:string,id:string,snapshot:string,backup:string) {
  const db=projectStore(home,id);
  try {
    db.prepare('ATTACH DATABASE ? AS prior').run(snapshot);
    db.exec('BEGIN IMMEDIATE');
    for (const table of ['kb_edit','kb_request','kb_evidence_link']) {
      if(!db.prepare('SELECT 1 FROM prior.sqlite_master WHERE type=? AND name=?').get('table',table)) continue;
      db.exec('INSERT OR IGNORE INTO main.'+table+' SELECT * FROM prior.'+table);
      if(table==='kb_request') db.exec(`UPDATE main.kb_request AS m SET response=p.response FROM prior.kb_request AS p
        WHERE m.domain=p.domain AND m.op=p.op AND m.hash=p.hash AND m.response IS NULL AND p.response IS NOT NULL`);
      if(db.prepare('SELECT 1 FROM (SELECT * FROM prior.'+table+' EXCEPT SELECT * FROM main.'+table+') LIMIT 1').get())
        throw new Error('项目知识版本冲突，已停止重置 '+table);
    }
    for(const row of db.prepare('SELECT project_id AS id,epoch,root_dir AS root FROM prior.projects').all()){
      db.prepare('INSERT OR IGNORE INTO bindings VALUES(?,?,?)').run(row.id!,row.epoch!,row.root!);
      if(!db.prepare('SELECT 1 FROM bindings WHERE project=? AND epoch=? AND root=?').get(row.id!,row.epoch!,row.root!))
        throw new Error('项目知识绑定发生变化，请核对授权目录');
    }
    const valid=db.prepare(`SELECT 1 FROM prior.tasks t JOIN prior.artifacts a ON a.task_id=t.task_id
      JOIN prior.attempts b ON a.attempt_id=b.attempt_id AND b.task_id=t.task_id
      WHERE t.project_id=? AND t.project_epoch=? AND t.task_id=? AND t.revision=? AND t.status='succeeded'
      AND a.artifact_id=? AND a.attempt_id=? AND a.verdict IN ('accepted','delivered') AND b.status='succeeded'`);
    const save=db.prepare(`INSERT INTO lessons VALUES(?,?,?,?,?,?)
      ON CONFLICT(project,epoch,id) DO UPDATE SET data=excluded.data,source=excluded.source,verified=excluded.verified`);
    for(const row of db.prepare(`SELECT key,value FROM prior.workspace_settings
      WHERE key LIKE 'kb.candidates:%' OR key LIKE 'kb.retained:%'`).all()){
      const [project,epoch]=JSON.parse(String(row.key).split(':').slice(1).join(':'));
      for(const item of JSON.parse(String(row.value)) as Candidate[]){
        if(String(row.key).startsWith('kb.retained:')) {
          if(!db.prepare('UPDATE lessons SET data=? WHERE project=? AND epoch=? AND id=?')
            .run(JSON.stringify(item),project,epoch,item.id).changes) throw new Error('项目知识缺少原始证据关联');
        } else {
          const ok=valid.get(project,epoch,item.taskId,item.revision,item.evidenceRef,item.attemptId);
          save.run(project,epoch,item.id,JSON.stringify(item),backup,ok?1:0);
        }
      }
    }
    db.exec('COMMIT');
  } finally {db.close();}
}

export function loadKnowledge(home:string,id:string,target:DatabaseSync) {
  const db=projectStore(home,id);
  try {
    for(const table of ['kb_edit','kb_request','kb_evidence_link']) {
      target.exec('DELETE FROM '+table);
      const cols=table==='kb_edit'?4:table==='kb_request'?5:6;
      const insert=target.prepare('INSERT INTO '+table+' VALUES('+Array(cols).fill('?').join(',')+')');
      for(const row of db.prepare('SELECT * FROM '+table).iterate()) insert.run(...Object.values(row));
    }
    target.exec("DELETE FROM workspace_settings WHERE key LIKE 'kb.candidates:%' OR key LIKE 'kb.retained:%'");
    const lessons=db.prepare(`SELECT l.data,l.verified,l.source FROM lessons l JOIN bindings b USING(project,epoch)
      WHERE b.project=? AND b.epoch=? AND b.root=? AND l.source<>'' ORDER BY l.rowid DESC`);
    for(const p of target.prepare('SELECT project_id,epoch,root_dir FROM projects').all()){
      const rows=lessons.all(p.project_id!,p.epoch!,p.root_dir!).map(r=>({...JSON.parse(String(r.data)),
        archive:r.source,needsReview:!r.verified}));
      if(rows.length) target.prepare('INSERT INTO workspace_settings VALUES(?,?,?)')
        .run(id,'kb.retained:'+JSON.stringify([p.project_id,p.epoch]),JSON.stringify(rows));
    }
  } finally {db.close();}
}
