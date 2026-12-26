import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parse } from 'yaml';
import { LibraryIdSchema } from '@agora/protocol';
import { conflict, invalid } from '../support.js';
import { digest, badSnapshot, type Manifest } from './snapshot.js';

export type Parent = { mode:'reference'|'extension'; source:string; libraryUid:string; docUid:string;
  revision:number; version:string; sha256:string };
export type Identity = {uid:string; private:boolean; docs:string[]; checksum:string};
export const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function header(text:string) {
  const front=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!front) return {};
  try {
    const meta=parse(front[1]!,{maxAliasCount:0});
    if (meta && typeof meta==='object' && !Array.isArray(meta)) return meta as Record<string,unknown>;
    return {};
  } catch { invalid('LIBRARY_HEADER','请检查卡片 YAML 格式'); }
}

export function parentOf(fields:Record<string,unknown>, privateLibrary:boolean):Parent|undefined {
  if (!Object.hasOwn(fields,'inherit')) return;
  const p=fields.inherit as Parent;
  if (!privateLibrary || !p || !['reference','extension'].includes(p.mode) ||
      Object.keys(p).length!==7 || !LibraryIdSchema.safeParse(p.source).success ||
      ![p.libraryUid,p.docUid].every(s=>typeof s==='string' && uuid.test(s)) ||
      !Number.isSafeInteger(p.revision) || p.revision<1 ||
      ![p.version,p.sha256].every(s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s)))
    invalid('INVALID_PARENT','只允许在项目私库声明一个有效的直接父项');
  return p;
}

// A versioned identity sidecar keeps the original release bytes and hashes stable.
export function verifyIdentity(m:Manifest,i:Identity) {
  if(!i || !uuid.test(i.uid) || typeof i.private!=='boolean' || !Array.isArray(i.docs) ||
     i.docs.length!==m.articles.length || new Set(i.docs).size!==i.docs.length ||
     !i.docs.every(id=>typeof id==='string' && uuid.test(id)) ||
     i.checksum!==digest(JSON.stringify([m.version,i.uid,i.private,i.docs]))) badSnapshot();
  return i;
}

export class Identities {
  constructor(private db:DatabaseSync,readOnly:boolean) {
    if(readOnly) return;
    db.exec('CREATE TABLE IF NOT EXISTS library_ids(source TEXT PRIMARY KEY, uid TEXT UNIQUE NOT NULL, private INTEGER NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS release_ids(version TEXT PRIMARY KEY REFERENCES releases(version), identity TEXT NOT NULL)');
    db.exec('BEGIN IMMEDIATE');
    try {
      const missing=db.prepare('SELECT manifest FROM releases LEFT JOIN release_ids USING(version) WHERE identity IS NULL ORDER BY source,revision').all();
      for(const row of missing) this.record(JSON.parse(String(row.manifest)));
      db.exec('COMMIT');
    } catch(e) {db.exec('ROLLBACK'); throw e;}
  }

  register(source:string,privateLibrary=false) {
    if(!LibraryIdSchema.safeParse(source).success) badSnapshot();
    this.db.prepare('INSERT OR IGNORE INTO library_ids VALUES(?,?,?)').run(source,randomUUID(),Number(privateLibrary));
    const row=this.db.prepare('SELECT uid,private FROM library_ids WHERE source=?').get(source)!;
    if(privateLibrary && !row.private) conflict('LIBRARY_KIND','已有同名共享库');
    return {uid:String(row.uid),private:!!row.private};
  }

  get(m:Manifest) {
    const row=this.db.prepare('SELECT identity FROM release_ids WHERE version=?').get(m.version);
    if(!row) badSnapshot();
    return verifyIdentity(m,JSON.parse(String(row.identity)));
  }

  record(m:Manifest) {
    const {uid,private:restricted}=this.register(m.sourceId);
    const prior=new Map<string,string>();
    if(m.parent) {
      const row=this.db.prepare('SELECT manifest FROM releases WHERE source=? AND version=?').get(m.sourceId,m.parent);
      if(!row) badSnapshot();
      const base:Manifest=JSON.parse(String(row.manifest));
      const previous=this.get(base);
      if(previous.uid!==uid) badSnapshot();
      base.articles.forEach((a,i)=>prior.set(a.id,previous.docs[i]!));
    }
    const docs=m.articles.map(a=>prior.get(a.id) ?? randomUUID());
    const identity={uid,private:restricted,docs,checksum:digest(JSON.stringify([m.version,uid,restricted,docs]))};
    this.db.prepare('INSERT INTO release_ids VALUES(?,?)').run(m.version,JSON.stringify(identity));
  }
}
