import { DatabaseSync } from 'node:sqlite';
import { Identities, header, parentOf } from './identity.js';
import { ReviewQueue } from './review.js';
import { conflict, invalid } from '../support.js';
import { validPath } from '../library-files.js';
import { badSnapshot, digest, isArticle, manifestFor, verifyBody, verifyManifest, wireLimit, type Manifest } from './snapshot.js';

export type PublicationFile = {path: string; bytes: Buffer};
type Release = {revision: number; version: string; origin: string; publishedAt: string};

function metadata(path: string, bytes: Buffer, restricted:boolean): {id: string; links: string[]} {
  const fields=header(bytes.toString());
  parentOf(fields,restricted);
  if(!restricted && (fields.scope==='project'||fields.localEvidence!==undefined||fields.evidenceRef!==undefined))
    invalid('PROJECT_ONLY','共享库不能接收项目私有元数据');
  if(fields.id!==undefined && typeof fields.id!=='string') badSnapshot();
  const links = fields?.links ?? [];
  if (!Array.isArray(links) || links.some(item => typeof item !== 'string'))
    invalid('LIBRARY_LINKS', 'links 必须列出本库的文档 ID');
  return {id: fields?.id ?? path, links};
}

// Include administrative files in the release identity without distributing them.
const treeDigest = (files: {path: string; sha256: string}[]) =>
  digest(JSON.stringify(files.map(f => [f.path, f.sha256]).sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0)));

// A complete edition, its parent and the review decision are
// committed together. The highest committed revision is the published head.
export class KnowledgeStore {
  private readonly db: DatabaseSync;
  readonly identities:Identities;
  private queue?: ReviewQueue;
  get reviews() {
    return this.queue ??= new ReviewQueue(this.db, {
      head: id => this.head(id),
      export: (id, revision) => this.export(id, revision),
      prepare: (id, base, files, origin) => this.prepare(id, base, files, origin),
    });
  }
  constructor(path: string, readOnly = false) {
    this.db = new DatabaseSync(path, {readOnly});
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000');
    if (!readOnly) this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;' +
      'CREATE TABLE IF NOT EXISTS releases (' +
        'source TEXT NOT NULL, revision INTEGER NOT NULL, version TEXT NOT NULL UNIQUE, manifest TEXT NOT NULL,' +
        'origin TEXT NOT NULL, publishedAt TEXT NOT NULL, PRIMARY KEY(source,revision));' +
      'CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, body BLOB NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS files (' +
        'version TEXT REFERENCES releases(version), path TEXT NOT NULL, docId TEXT, hash TEXT REFERENCES blobs(hash),' +
        'PRIMARY KEY(version,path), UNIQUE(version,docId));');
    this.identities=new Identities(this.db,readOnly);
  }

  close() { this.db.close(); }

  history(source: string) {
    return this.db.prepare('SELECT revision,version,origin,publishedAt FROM releases WHERE source=? ORDER BY revision')
      .all(source) as Release[];
  }

  libraries() {
    const sources = this.db.prepare('SELECT DISTINCT source FROM releases ORDER BY source').all() as {source: string}[];
    const hasProposals = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposals'").get();
    return sources.map(({source}) => {
      const head = this.head(source)!;
      const latest = this.db.prepare('SELECT publishedAt FROM releases WHERE source=? AND revision=?').get(source, head.revision) as {publishedAt: string};
      const pending = hasProposals
        ? Number((this.db.prepare("SELECT count(*) AS n FROM proposals WHERE source=? AND state='pending'").get(source) as {n: number}).n)
        : 0;
      return {sourceId: source, revision: head.revision, version: head.version, publishedAt: latest.publishedAt, articles: head.articles.length, pending};
    });
  }

  verifyAll(source?: string) {
    const list = source ? [source] : (this.db.prepare('SELECT DISTINCT source FROM releases ORDER BY source').all() as {source: string}[]).map(r => r.source);
    const checked: {sourceId: string; revisions: number; files: number; head: string}[] = [];
    for (const id of list) {
      const releases = this.history(id);
      if (!releases.length) invalid('LIBRARY_REVISION', '未找到知识库 ' + id);
      let prev: string | null = null;
      let files = 0;
      for (const rel of releases) {
        const exported = this.export(id, rel.revision);
        const row = this.db.prepare('SELECT manifest FROM releases WHERE source=? AND revision=?').get(id, rel.revision) as {manifest: string};
        const manifest = verifyManifest(JSON.parse(row.manifest), id);
        if (manifest.parent !== prev) badSnapshot();
        prev = manifest.version;
        files += exported.length;
      }
      checked.push({sourceId: id, revisions: releases.length, files, head: prev!});
    }
    return checked;
  }

  head(source: string) {
    const row = this.db.prepare('SELECT manifest FROM releases WHERE source=? ORDER BY revision DESC LIMIT 1')
      .get(source) as {manifest: string} | undefined;
    return row && verifyManifest(JSON.parse(row.manifest), source);
  }

  memberAccess(source: string, token: string) {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='members'").get()) return false;
    return Boolean(this.db.prepare('SELECT 1 FROM members WHERE source=? AND tokenHash=?').get(source,digest(token)));
  }

  hasVersion(source: string, version: string) {
    return !!this.db.prepare('SELECT 1 FROM releases WHERE source=? AND version=?').get(source, version);
  }

  // Export includes administrative files. The HTTP endpoint only serves articles.
  export(source: string, revision: number): PublicationFile[] {
    const release = this.db.prepare('SELECT manifest FROM releases WHERE source=? AND revision=?')
      .get(source, revision) as {manifest: string} | undefined;
    if (!release) invalid('LIBRARY_REVISION', '未找到该库的发布版本');
    const manifest = verifyManifest(JSON.parse(release.manifest), source);
    const rows = this.db.prepare('SELECT f.path, f.hash, b.body FROM releases r JOIN files f ON f.version=r.version ' +
      'LEFT JOIN blobs b ON b.hash=f.hash WHERE r.source=? AND r.revision=? ORDER BY f.path')
      .all(source, revision) as {path: string; hash: string; body: Uint8Array | null}[];
    if (treeDigest(rows.map(r => ({path:r.path, sha256:r.hash}))) !== manifest.treeSha256) badSnapshot();
    return rows.map(({path, hash, body}) => {
      if (!body) badSnapshot();
      const bytes = Buffer.from(body);
      if (digest(bytes) !== hash) badSnapshot();
      return {path, bytes};
    });
  }

  historical(source:string,uid:string,version:string,docUid:string) {
    const row=this.db.prepare('SELECT manifest,revision FROM releases WHERE source=? AND version=?').get(source,version);
    if (!row) invalid('LIBRARY_REVISION','历史版本不存在');
    const manifest=verifyManifest(JSON.parse(String(row.manifest)),source);
    const identity=this.identities.get(manifest);
    const article=manifest.articles[identity.docs.indexOf(docUid)];
    if(!article || identity.uid!==uid) invalid('LIBRARY_REVISION','该版本没有此身份的文档');
    const file=this.export(source,Number(row.revision)).find(f=>f.path===article.path);
    if(!file) badSnapshot();
    return {manifest,identity,article,content:verifyBody(article,file.bytes).toString()};
  }

  initialize(source: string, privateLibrary=false) {
    if(privateLibrary) this.identities.register(source,true);
    return this.commit(source, null, [{path:'README.md',bytes:Buffer.from('# ' + source + '\n')}], 'initialize');
  }

  // Offline migration only. Opening the review queue permanently seals the import path.
  publish(source: string, base: string | null, files: PublicationFile[], origin: string) {
    return this.commit(source,base,files,origin,true);
  }

  private commit(source: string, base: string | null, files: PublicationFile[], origin: string, importing = false) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (importing) {
        const hasProposals = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposals'").get();
        const hasMembers = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='members'").get();
        const sealed = (hasProposals && !!this.db.prepare('SELECT 1 FROM proposals WHERE source=? LIMIT 1').get(source)) ||
          (hasMembers && !!this.db.prepare('SELECT 1 FROM members WHERE source=? LIMIT 1').get(source));
        if (sealed) conflict('REVIEW_REQUIRED','已启用审核，请提交提案');
      }
      const release = this.prepare(source,base,files,origin)();
      this.db.exec('COMMIT');
      return release;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private prepare(source: string, base: string | null, files: PublicationFile[], origin: string) {
    if (!files.length) invalid('LIBRARY_EMPTY', '没有选定发布文件');
    const registration=this.identities.register(source);
    const ordered = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const entries = ordered.map(({path, bytes}) => {
      if (!['README.md','library.id'].includes(path) && !(path.startsWith('knowledge/') && validPath(path))) badSnapshot();
      const sha256 = digest(bytes), size = bytes.length;
      const info = isArticle(path) ? metadata(path, bytes,registration.private) : undefined;
      const article = info && {path, id: info.id, sha256, size};
      if (article) verifyBody(article, bytes);
      return {path, bytes, sha256, article, links: info?.links ?? []};
    });
    const articles = entries.flatMap(e => e.article ?? []);
    const ids = new Set(articles.map(a => a.id));
    for (const entry of entries) {
      if (entry.links.some(id => !ids.has(id))) invalid('LIBRARY_LINKS', entry.path + ' 引用了不存在的文档 ID');
    }
    const last = this.head(source);
    if ((last?.version ?? null) !== base) conflict('LIBRARY_CHANGED', '发布基版本已改变，请重新核对差异');
    const manifest = manifestFor(source, (last?.revision ?? 0) + 1, base, treeDigest(entries), articles);
    return () => {
      this.db.prepare('INSERT INTO releases VALUES(?,?,?,?,?,?)')
        .run(source, manifest.revision, manifest.version, JSON.stringify(manifest), origin, new Date().toISOString());
      const blob = this.db.prepare('INSERT OR IGNORE INTO blobs VALUES(?,?)');
      const item = this.db.prepare('INSERT INTO files VALUES(?,?,?,?)');
      for (const entry of entries) {
        blob.run(entry.sha256, entry.bytes);
        item.run(manifest.version, entry.path, entry.article?.id ?? null, entry.sha256);
      }
      this.identities.record(manifest);
      this.encode(manifest); // Verify the full wire representation before committing it.
      return manifest;
    };
  }

  rollback(source: string, base: string, revision: number) {
    return this.publish(source, base, this.export(source, revision), 'restore v' + revision);
  }

  encode(manifest: Manifest) {
    const get = this.db.prepare('SELECT body FROM blobs WHERE hash=?');
    const bodies = manifest.articles.map(article => {
      const row = get.get(article.sha256) as {body: Uint8Array} | undefined;
      if (!row) badSnapshot();
      return verifyBody(article, Buffer.from(row.body)).toString('base64');
    });
    const wire = Buffer.from(JSON.stringify({manifest, identity:this.identities.get(manifest), bodies}));
    if (wire.length > wireLimit) badSnapshot();
    return wire;
  }

  encodeDelta(baseVersion: string, manifest: Manifest) {
    const row = this.db.prepare('SELECT manifest FROM releases WHERE source=? AND version=?').get(manifest.sourceId, baseVersion) as {manifest: string} | undefined;
    if (!row) badSnapshot();
    const baseManifest = verifyManifest(JSON.parse(row.manifest), manifest.sourceId);
    const known = new Set(baseManifest.articles.map(a => a.sha256));
    const get = this.db.prepare('SELECT body FROM blobs WHERE hash=?');
    const bodies: Record<string, string> = {};
    for (const article of manifest.articles) {
      if (known.has(article.sha256) || Object.hasOwn(bodies, article.sha256)) continue;
      const blob = get.get(article.sha256) as {body: Uint8Array} | undefined;
      if (!blob) badSnapshot();
      bodies[article.sha256] = verifyBody(article, Buffer.from(blob.body)).toString('base64');
    }
    const wire = Buffer.from(JSON.stringify({manifest, identity:this.identities.get(manifest), delta: true, base: baseVersion, bodies}));
    if (wire.length > wireLimit) badSnapshot();
    return wire;
  }
}
