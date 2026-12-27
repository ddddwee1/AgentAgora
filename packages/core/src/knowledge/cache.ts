import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LibraryMount } from '@agora/protocol';
import { conflict, invalid } from '../support.js';
import { AgoraCoreError } from '../errors.js';
import { badSnapshot, parseArticleMeta, verifyBody, verifyManifest, type Article, type ArticleMeta } from './snapshot.js';
import { digest } from './snapshot.js';
import { verifyIdentity } from './identity.js';
import { libraryToken, fetchSnapshot } from './transport.js';

// Expand CJK sequences into 1-char and 2-char tokens so FTS5 unicode61 handles
// Chinese queries cleanly alongside space-delimited ASCII words.
export function tokenizeForFts(text: string): string {
  const folded = text.toLowerCase();
  const cjkTokens: string[] = [];
  for (const match of folded.matchAll(/[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
    const seg = match[0]!;
    for (let i = 0; i < seg.length; i++) {
      cjkTokens.push(seg[i]!);
      if (i + 1 < seg.length) cjkTokens.push(seg.slice(i, i + 2));
    }
  }
  return cjkTokens.length ? folded + '\n' + cjkTokens.join(' ') : folded;
}

export function ftsQueryForTerms(terms: string[]): string | undefined {
  const clauses: string[] = [];
  for (const raw of terms) {
    const term = raw.toLowerCase().trim();
    if (!term) continue;
    const parts: string[] = [];
    // Extract ASCII word segments and CJK 2-grams/1-grams from each search term.
    for (const seg of term.matchAll(/[a-z0-9]+|[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
      const token = seg[0]!;
      if (/^[a-z0-9]+$/.test(token)) {
        parts.push('"' + token + '"');
      } else if (token.length === 1) {
        parts.push('"' + token + '"');
      } else if (token.length <= 3) {
        for (let i = 0; i < token.length - 1; i++) parts.push('"' + token.slice(i, i + 2) + '"');
      } else {
        // Non-overlapping 2-char chunks allow compound Chinese queries like "复审流程"
        // to match "复审交接流程" in FTS5 while passage() ranks literal matches first.
        for (let i = 0; i < token.length; i += 2) {
          parts.push('"' + (i + 2 <= token.length ? token.slice(i, i + 2) : token.slice(-2)) + '"');
        }
      }
    }
    if (!parts.length) return undefined; // Symbols-only query falls back to exact scan.
    clauses.push(parts.join(' AND '));
  }
  return clauses.length ? clauses.join(' AND ') : undefined;
}

export function readerDomain(home:string,source:LibraryMount) {
  return digest(JSON.stringify([source.origin,source.id,source.reader??source.id,libraryToken(home,source.reader??source.id)]));
}
export const snapshotPath=(home:string,source:LibraryMount)=>join(home,'libraries',source.id+'-'+readerDomain(home,source)+'.sqlite');

function database(home: string, source: LibraryMount, write: boolean) {
  const dir = join(home, 'libraries'), path = snapshotPath(home,source);
  if (write) mkdirSync(dir, {recursive: true, mode: 0o700});
  const directory = lstatSync(dir, {throwIfNoEntry: false});
  if (directory && !directory.isDirectory()) badSnapshot();
  const file = lstatSync(path, {throwIfNoEntry: false});
  if (file && !file.isFile()) badSnapshot();
  if (!write && !file) return;
  const db = new DatabaseSync(path, {readOnly: !write});
  try {
    db.exec('PRAGMA busy_timeout=150');
    if (write) db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return db;
  } catch (error) { db.close(); throw error; }
}

function current(db: DatabaseSync, source: LibraryMount, syncing: boolean) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='head'").get()) return;
  const row = db.prepare('SELECT origin,manifest FROM head WHERE slot=1').get() as
    {origin: string; manifest: string} | undefined;
  if (!row) {
    // Revocation removes the head. Only an authenticated full sync can restore it.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='grant_state'").get() ||
        !db.prepare('SELECT 1 FROM grant_state WHERE slot=1 AND validated=0').get()) badSnapshot();
    if (!syncing) invalid('READ_REVOKED','阅读权限已撤销，请重新验证');
    return;
  }
  if (row.origin !== source.origin) invalid('LIBRARY_ORIGIN', '知识服务已变更，请核对并单独迁移本机快照');
  return verifyManifest(JSON.parse(row.manifest), source.id);
}

// A transaction pins exactly one edition across its index, excerpts and bytes.
export function localSnapshot(home: string, source: LibraryMount, syncing=false) {
  const domain=readerDomain(home,source);
  const db = database(home, source, false);
  if (!db) return;
  try {
    db.exec('BEGIN');
    const manifest = current(db, source, syncing);
    if (!manifest) { db.close(); return; }
    const row=db.prepare('SELECT value,validated FROM grant_state WHERE slot=1').get();
    if(!row || !Number.isSafeInteger(row.validated) || Number(row.validated)<=0) badSnapshot();
    const identity=verifyIdentity(manifest,JSON.parse(String(row.value)));
    if(identity.private!==!!source.private||source.libraryUid&&identity.uid!==source.libraryUid) badSnapshot();
    const hours=source.offlineHours ?? (source.private ? 168 : 'permanent');
    const valid=()=> {
      if(domain!==readerDomain(home,source)) conflict('READ_CHANGED','读取身份已变化');
      if(!syncing && hours!=='permanent' && Date.now()-Number(row.validated)>=hours*3600000)
        invalid('LEASE_EXPIRED','离线授权已到期，请重新同步');
    };
    valid();
    const readStmt = db.prepare('SELECT body FROM articles WHERE path=?');
    const hasMeta = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
    const hasLinks = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='links'").get();
    const hasFts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='articles_fts'").get();
    const metaStmt = hasMeta ? db.prepare('SELECT docId,title,kind,tags FROM meta WHERE path=?') : undefined;
    const backlinkStmt = hasLinks ? db.prepare('SELECT fromPath AS path, fromId AS docId FROM links WHERE toId=? ORDER BY fromPath') : undefined;
    const allMetaStmt = hasMeta ? db.prepare('SELECT path,kind,tags FROM meta') : undefined;
    const ftsStmt = hasFts ? db.prepare('SELECT path, bm25(articles_fts) AS rank FROM articles_fts WHERE articles_fts MATCH ? ORDER BY rank LIMIT 256') : undefined;
    const read = (article: Article) => {
      if(!syncing) valid();
      const row = readStmt.get(article.path) as {body: Uint8Array} | undefined;
      if (!row) badSnapshot();
      return verifyBody(article, Buffer.from(row.body));
    };
    return {
      manifest,identity,domain,valid,
      hasFts,
      read,
      meta(article: Article): ArticleMeta {
        if (metaStmt) {
          const row = metaStmt.get(article.path) as {docId: string; title: string | null; kind: string | null; tags: string | null} | undefined;
          if (row) return {id: row.docId, title: row.title ?? undefined, kind: row.kind ?? undefined,
            tags: row.tags ? JSON.parse(row.tags) : [], links: []};
        }
        return parseArticleMeta(read(article).toString());
      },
      metaMap(): Map<string, {kind?: string; tags: string[]}> | undefined {
        if (!allMetaStmt) return undefined;
        const out = new Map<string, {kind?: string; tags: string[]}>();
        for (const row of allMetaStmt.all() as {path: string; kind: string | null; tags: string | null}[]) {
          out.set(row.path, {kind: row.kind ?? undefined, tags: row.tags ? JSON.parse(row.tags) : []});
        }
        return out;
      },
      backlinks(docId: string): {path: string; docId: string}[] {
        if (!backlinkStmt) return [];
        return backlinkStmt.all(docId) as {path: string; docId: string}[];
      },
      searchFts(terms: string[]): Map<string, number> | undefined {
        if (!ftsStmt) return undefined;
        const expr = ftsQueryForTerms(terms);
        if (!expr) return undefined;
        try {
          const rows = ftsStmt.all(expr) as {path: string; rank: number}[];
          return new Map(rows.map(r => [r.path, r.rank]));
        } catch { return undefined; }
      },
      close: () => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}

export async function syncSnapshot(home: string, source: LibraryMount, signal: AbortSignal, guard: () => void) {
  guard();
  const domain=readerDomain(home,source);
  const cached = localSnapshot(home, source,true);
  const previous = cached?.manifest;
  let repair = false;
  if (cached) {
    try {
      for (const article of cached.manifest.articles) cached.read(article);
    } catch (error) {
      if (!(error instanceof AgoraCoreError && error.code === 'LIBRARY_SNAPSHOT')) throw error;
      repair = true;
    } finally { cached.close(); }
  }
  let incoming;
  try { incoming = await fetchSnapshot(home, source, repair ? undefined : previous?.version, signal, !repair && !!previous); }
  catch (error) {
    if (error instanceof AgoraCoreError && error.code==='READ_REVOKED' && domain===readerDomain(home,source)) revokeCache(home,source);
    if (error instanceof AgoraCoreError) throw error;
    invalid('LIBRARY_SYNC', '同步失败，请检查知识服务、网络和本机令牌');
  }
  signal.throwIfAborted();
  guard();
  if(domain!==readerDomain(home,source)) conflict('READ_CHANGED','读取身份已变化');
  if (!incoming) {
    if (!previous) badSnapshot();
    const db=database(home,source,true)!;
    try {
      db.exec('BEGIN IMMEDIATE');
      if(current(db,source,true)?.version!==previous.version) conflict('LIBRARY_CHANGED','重试同步');
      db.prepare('UPDATE grant_state SET validated=? WHERE slot=1').run(Date.now());
      db.exec('COMMIT');
      return previous;
    } finally { db.close(); }
  }
  const {manifest,identity} = incoming;
  if(identity.private!==!!source.private || source.libraryUid&&identity.uid!==source.libraryUid || cached && identity.uid!==cached.identity.uid) badSnapshot();
  if (previous && !(repair && previous.version === manifest.version) && (manifest.revision <= previous.revision ||
    (manifest.revision === previous.revision + 1 && manifest.parent !== previous.version))) badSnapshot();
  const db = database(home, source, true)!;
  try {
    db.exec('BEGIN IMMEDIATE');
    const livePrev = current(db, source,true);
    if (livePrev?.version !== previous?.version) conflict('LIBRARY_CHANGED', '本机快照已更新，请重试同步');
    let bodies: Buffer[];
    if ('delta' in incoming) {
      if (!livePrev || incoming.base !== livePrev.version) badSnapshot();
      const prevByHash = new Map<string, string>();
      for (const a of livePrev.articles) prevByHash.set(a.sha256, a.path);
      const getOld = db.prepare('SELECT body FROM articles WHERE path=?');
      bodies = manifest.articles.map(article => {
        const fresh = incoming.bodies[article.sha256];
        if (fresh) return verifyBody(article, fresh);
        const oldPath = prevByHash.get(article.sha256);
        const row = oldPath ? getOld.get(oldPath) as {body: Uint8Array} | undefined : undefined;
        if (!row) badSnapshot();
        return verifyBody(article, Buffer.from(row.body));
      });
    } else {
      bodies = incoming.bodies;
    }
    db.exec(
      'CREATE TABLE IF NOT EXISTS head(slot INTEGER PRIMARY KEY CHECK(slot=1),origin TEXT,manifest TEXT);' +
      'CREATE TABLE IF NOT EXISTS articles(path TEXT PRIMARY KEY,body BLOB NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS meta(path TEXT PRIMARY KEY,docId TEXT,title TEXT,kind TEXT,tags TEXT);' +
      'CREATE TABLE IF NOT EXISTS links(fromPath TEXT NOT NULL,fromId TEXT NOT NULL,toId TEXT NOT NULL);' +
      'CREATE INDEX IF NOT EXISTS links_by_target ON links(toId);' +
      'DELETE FROM articles; DELETE FROM meta; DELETE FROM links;'
    );
    let ftsReady = false;
    try {
      db.exec('DROP TABLE IF EXISTS articles_fts;' +
        "CREATE VIRTUAL TABLE articles_fts USING fts5(path UNINDEXED, pathText, docId, title, tags, body, tokenize='unicode61');");
      ftsReady = true;
    } catch { /* Build without FTS5 falls back to full scan cleanly. */ }
    const insertArticle = db.prepare('INSERT INTO articles VALUES(?,?)');
    const insertMeta = db.prepare('INSERT INTO meta VALUES(?,?,?,?,?)');
    const insertLink = db.prepare('INSERT INTO links VALUES(?,?,?)');
    const insertFts = ftsReady ? db.prepare('INSERT INTO articles_fts VALUES(?,?,?,?,?,?)') : undefined;
    manifest.articles.forEach((article, i) => {
      const bytes = bodies[i]!;
      const text = bytes.toString('utf8');
      const info = parseArticleMeta(text);
      insertArticle.run(article.path, bytes);
      insertMeta.run(article.path, article.id, info.title ?? null, info.kind ?? null, JSON.stringify(info.tags));
      for (const toId of info.links) insertLink.run(article.path, article.id, toId);
      if (insertFts) insertFts.run(
        article.path,
        tokenizeForFts(article.path),
        tokenizeForFts(article.id),
        tokenizeForFts(info.title ?? ''),
        tokenizeForFts(info.tags.join(' ')),
        tokenizeForFts(text),
      );
    });
    db.exec('CREATE TABLE IF NOT EXISTS grant_state(slot INTEGER PRIMARY KEY CHECK(slot=1),value TEXT,validated INTEGER)');
    db.prepare('INSERT OR REPLACE INTO grant_state VALUES(1,?,?)').run(JSON.stringify(identity),Date.now());
    db.prepare('INSERT OR REPLACE INTO head VALUES(1,?,?)').run(source.origin, JSON.stringify(manifest));
    signal.throwIfAborted();
    guard();
    db.exec('COMMIT');
    return manifest;
  } finally {
    // Closing without a commit rolls back cancellations, policy changes and failed writes.
    db.close();
  }
}

export function revokeCache(home:string,source:LibraryMount) {
  if(!lstatSync(snapshotPath(home,source),{throwIfNoEntry:false})) return;
  const db=database(home,source,true)!;
  try {
    db.exec('BEGIN IMMEDIATE; DELETE FROM head; DELETE FROM articles; DELETE FROM meta; DELETE FROM links; UPDATE grant_state SET validated=0;');
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='articles_fts'").get()) db.exec('DELETE FROM articles_fts');
    db.exec('COMMIT');
  } finally { db.close(); }
}
