import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LibraryMount } from '@agora/protocol';
import { conflict, invalid } from '../support.js';
import { AgoraCoreError } from '../errors.js';
import { badSnapshot, verifyBody, verifyManifest, type Article } from './snapshot.js';
import { fetchSnapshot } from './transport.js';

function database(home: string, source: LibraryMount, write: boolean) {
  const dir = join(home, 'libraries'), path = join(dir, source.id + '.sqlite');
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

function current(db: DatabaseSync, source: LibraryMount) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='head'").get()) return;
  const row = db.prepare('SELECT origin,manifest FROM head WHERE slot=1').get() as
    {origin: string; manifest: string} | undefined;
  if (!row) badSnapshot();
  if (row.origin !== source.origin) invalid('LIBRARY_ORIGIN', '知识服务已变更，请核对并单独迁移本机快照');
  return verifyManifest(JSON.parse(row.manifest), source.id);
}

// A transaction pins exactly one edition across its index, excerpts and bytes.
export function localSnapshot(home: string, source: LibraryMount) {
  const db = database(home, source, false);
  if (!db) return;
  try {
    db.exec('BEGIN');
    const manifest = current(db, source);
    if (!manifest) { db.close(); return; }
    const read = db.prepare('SELECT body FROM articles WHERE path=?');
    return {
      manifest,
      read(article: Article) {
        const row = read.get(article.path) as {body: Uint8Array} | undefined;
        if (!row) badSnapshot();
        return verifyBody(article, Buffer.from(row.body));
      },
      close: () => db.close(),
    };
  } catch (error) { db.close(); throw error; }
}

export async function syncSnapshot(home: string, source: LibraryMount, signal: AbortSignal, guard: () => void) {
  guard();
  const cached = localSnapshot(home, source);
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
  try { incoming = await fetchSnapshot(home, source, repair ? undefined : previous?.version, signal); }
  catch (error) {
    if (error instanceof AgoraCoreError) throw error;
    invalid('LIBRARY_SYNC', '同步失败，请检查知识服务、网络和本机令牌');
  }
  signal.throwIfAborted();
  guard();
  if (!incoming) {
    if (!previous) badSnapshot();
    const latest = localSnapshot(home, source);
    if (!latest) badSnapshot();
    latest.close();
    return latest.manifest;
  }
  const {manifest, bodies} = incoming;
  if (previous && !(repair && previous.version === manifest.version) && (manifest.revision <= previous.revision ||
    (manifest.revision === previous.revision + 1 && manifest.parent !== previous.version))) badSnapshot();
  const db = database(home, source, true)!;
  try {
    db.exec('BEGIN IMMEDIATE');
    if (current(db, source)?.version !== previous?.version) conflict('LIBRARY_CHANGED', '本机快照已更新，请重试同步');
    db.exec('CREATE TABLE IF NOT EXISTS head(slot INTEGER PRIMARY KEY CHECK(slot=1),origin TEXT,manifest TEXT);' +
      'CREATE TABLE IF NOT EXISTS articles(path TEXT PRIMARY KEY,body BLOB NOT NULL); DELETE FROM articles');
    const insert = db.prepare('INSERT INTO articles VALUES(?,?)');
    manifest.articles.forEach((article, i) => insert.run(article.path, bodies[i]!));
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
