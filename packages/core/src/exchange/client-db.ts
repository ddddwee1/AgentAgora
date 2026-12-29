import { DatabaseSync } from 'node:sqlite';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tokenizeForFts } from '../knowledge/text.js';
import { check, hash, type Article, type Entry, type Receipt, type Method, type RequestBody } from './model.js';

export type Cursor = {epoch:string; seq:number; updated:number; stamp:number; revoked:number};
export type Doc = {
  id:string; domain:string; data:string; remote:string|null; rev:number; base:number; isolated:number;
};
export type Frozen = {
  op:string; method:Method; path:string; body:RequestBody; draft?:string; rev?:number;
  epoch:string; agent:boolean; action:string;
};
export type Operation = {
  op:string; frozen:string; phase:'preview'|'sending'|'received'; result:string|null;
};

export const profileFile=(home:string,profile:string)=>join(home,'libraries','exchange-'+hash(profile)+'.sqlite');
export function database(home:string, profile:string, transient=false) {
  const dir = join(home, 'libraries');
  const file = profileFile(home,profile);
  if(!transient) mkdirSync(dir, {recursive:true, mode:0o700});
  const stat = lstatSync(file, {throwIfNoEntry:false});
  check(transient || lstatSync(dir).isDirectory() && (!stat || stat.isFile() && stat.nlink===1), '知识目录或文件类型无效');
  const db = new DatabaseSync(transient?':memory:':file);
  try {
    if(!transient) chmodSync(file, 0o600);
    db.exec(`
      PRAGMA busy_timeout=2500;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS cursor(slot INTEGER PRIMARY KEY, epoch TEXT, seq INTEGER,
        updated INTEGER, stamp INTEGER, revoked INTEGER);
      INSERT OR IGNORE INTO cursor VALUES (1,'',0,0,0,0);
      CREATE TABLE IF NOT EXISTS docs(domain TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        remote TEXT, rev INTEGER NOT NULL, base INTEGER NOT NULL, isolated INTEGER NOT NULL,
        UNIQUE(domain,id));
      CREATE INDEX IF NOT EXISTS binding ON docs(remote);
      CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(words);
      CREATE TRIGGER IF NOT EXISTS unindex AFTER DELETE ON docs
        BEGIN DELETE FROM terms WHERE rowid=old.rowid; END;
      CREATE TABLE IF NOT EXISTS pending(op TEXT PRIMARY KEY, draft TEXT UNIQUE,
        frozen TEXT NOT NULL, phase TEXT NOT NULL, result TEXT);
      CREATE TABLE IF NOT EXISTS links(local TEXT PRIMARY KEY, remote TEXT NOT NULL, rev INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS capture_receipts(batch TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capture_entries(fingerprint TEXT PRIMARY KEY, owner TEXT NOT NULL, draft TEXT NOT NULL, rev INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS capture_draft ON capture_entries(owner,draft,rev);
    `);
    return db;
  } catch (error) { db.close(); throw error; }
}

// Never hold a SQL transaction across a network wait.
export function atomic<T>(db: DatabaseSync, run:()=>T, read=false):T {
  db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

export function cursor(db:DatabaseSync) {
  return db.prepare('SELECT * FROM cursor WHERE slot=1').get() as Cursor;
}

export function document(db:DatabaseSync, domain:string, id:string) {
  return db.prepare('SELECT * FROM docs WHERE domain=? AND id=?').get(domain,id) as Doc|undefined;
}

export function put(db:DatabaseSync, domain:string, id:string, data:Article|Entry,
  remote:string|null=null, rev=0, base=0) {
  db.prepare('DELETE FROM docs WHERE domain=? AND id=?').run(domain,id);
  const row = db.prepare('INSERT INTO docs VALUES(?,?,?,?,?,?,0)')
    .run(domain,id,JSON.stringify(data),remote,rev,base);
  const text = [id,data.title,...data.tags,data.scope,data.content].join('\n');
  db.prepare('INSERT INTO terms(rowid,words) VALUES(?,?)').run(row.lastInsertRowid,tokenizeForFts(text));
}

export function operation(db:DatabaseSync, op:string) {
  return db.prepare('SELECT * FROM pending WHERE op=?').get(op) as Operation|undefined;
}

export const working = 'draft';
export const cached = 'shared';

export function links(db:DatabaseSync,id:string) {
  return db.prepare('SELECT remote,rev FROM links WHERE local=?').get(id) as {remote:string;rev:number}|undefined;
}

export function draft(db:DatabaseSync,id:string) {
  return db.prepare("SELECT * FROM docs WHERE domain='draft' AND (id=? OR remote=?) ORDER BY isolated ASC")
    .get(id,id) as Doc|undefined;
}

// Acknowledgements may arrive after a newer draft, DELETE, or a restored backup.
// Only a pull replaces shared bytes; receipts are never a source of cache content.
export function settle(db:DatabaseSync) {
  const head=cursor(db);
  for (const row of db.prepare("SELECT * FROM pending WHERE phase='received'").all() as Operation[]) {
    const result=JSON.parse(row.result!) as Receipt;
    const f=JSON.parse(row.frozen) as Frozen;
    if (head.revoked || result.epoch!==head.epoch || result.seq>head.seq) continue;
    if (f.draft) {
      const work=document(db,working,f.draft);
      db.prepare('INSERT OR REPLACE INTO links VALUES(?,?,?)').run(f.draft,result.id,f.rev!);
      if (work?.rev===f.rev) {
        db.prepare("DELETE FROM docs WHERE domain='draft' AND id=? AND rev=?").run(f.draft,f.rev!);
      } else if (work) {
        const target=document(db,cached,result.id);
        const other=db.prepare("SELECT 1 FROM docs WHERE domain='draft' AND id<>? AND remote=? AND isolated=0")
          .get(work.id,result.id);
        // New edits must keep the original operation's identity, not start a second creation.
        const isolated=!target || !!other;
        db.prepare("UPDATE docs SET remote=?,base=?,isolated=MAX(isolated,?) WHERE domain='draft' AND id=?")
          .run(result.id,result.version,isolated?1:0,work.id);
      }
    }
    db.prepare('DELETE FROM pending WHERE op=?').run(row.op);
  }
}

export function isolateMissing(db:DatabaseSync) {
  db.exec(`
    UPDATE docs SET isolated=1 WHERE domain='draft' AND (
      (remote IS NOT NULL AND NOT EXISTS (SELECT 1 FROM docs s WHERE s.domain='shared' AND s.id=docs.remote))
      OR (json_extract(data,'$.target') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM docs s WHERE s.domain='shared' AND s.id=json_extract(docs.data,'$.target')
      )));
    DELETE FROM terms WHERE rowid IN (SELECT rowid FROM docs WHERE isolated=1);
    DELETE FROM pending WHERE phase='preview' AND draft IN (SELECT id FROM docs WHERE isolated=1);
    DELETE FROM pending WHERE phase='preview' AND json_extract(frozen,'$.method')='DELETE'
      AND json_extract(frozen,'$.agent')=1 AND NOT EXISTS (
        SELECT 1 FROM docs WHERE domain='shared' AND '/v1/entries/'||id=json_extract(frozen,'$.path')
          AND base=json_extract(frozen,'$.body.base') AND (SELECT epoch FROM cursor)=json_extract(frozen,'$.epoch')
      );
  `);
}
