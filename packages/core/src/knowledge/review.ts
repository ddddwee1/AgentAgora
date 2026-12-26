import { uuid } from './identity.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LibraryIdSchema } from '@agora/protocol';
import { conflict, deny, invalid } from '../support.js';
import { fileLimit } from '../library-files.js';
import { digest, isArticle, isText, type Manifest } from './snapshot.js';
import type { PublicationFile } from './store.js';

type Role = 'contributor' | 'reviewer' | 'admin';
const validRole = (role: string): role is Role => ['contributor','reviewer','admin'].includes(role);
type Actor = {name: string; role: Role};
type Edit = {path: string; content: string | null};
type Proposal = {
  id: string; source: string; author: string; title: string; description?: string | null; base: string; baseRevision: number;
  appliedBase?: string | null; fingerprint: string; state: 'pending' | 'approved' | 'rejected' | 'withdrawn';
  created: string; payload: string; decisionMode?: 'review' | 'self' | 'direct'; reviewer?: string; reason?: string; decided?: string; version?: string;
};
type Catalog = {
  head(source: string): Manifest | undefined;
  export(source: string, revision: number): PublicationFile[];
  prepare(source: string, base: string, files: PublicationFile[], origin: string): () => Manifest;
};
const oldFields = 'id,source,author,title,base,baseRevision,fingerprint,state,created,reviewer,reason,decided,version';
const v2Fields = oldFields + ',decisionMode';
const fields = v2Fields + ',description,appliedBase';
function bad(): never { invalid('INVALID_PROPOSAL','请核对提案内容、说明和版本'); }
function checkKeys(input: unknown, required: string[], optional: string[] = []): asserts input is Record<string,unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad();
  const keys = Object.keys(input);
  const allowed = new Set([...required, ...optional]);
  if (!required.every(key => Object.hasOwn(input, key)) || keys.some(key => !allowed.has(key))) bad();
}
function label(value: unknown, length: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > length || /\p{C}/u.test(value)) return bad();
  return value.trim();
}
function noteText(value: unknown, length: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > length || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return bad();
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}
function edits(input: unknown): Edit[] {
  if (!Array.isArray(input) || !input.length || input.length > 64) return bad();
  const seen = new Set<string>();
  return input.map(item => {
    checkKeys(item, ['path','content']);
    const {path,content} = item;
    if (typeof path !== 'string' || !isArticle(path) || seen.has(path)) return bad();
    seen.add(path);
    if (content !== null && (typeof content !== 'string' || !content.trim() ||
        Buffer.byteLength(content) > fileLimit || Buffer.from(content).toString() !== content || !isText(Buffer.from(content)))) return bad();
    return {path, content};
  });
}
// Preserve exact v1/v2 fingerprint when description is absent so existing proposals stay valid.
const fingerprint = (p: Pick<Proposal,'source'|'author'|'base'|'title'|'payload'|'description'>) =>
  digest(JSON.stringify(p.description ? [p.source,p.author,p.base,p.title,p.payload,p.description] : [p.source,p.author,p.base,p.title,p.payload]));

// Proposal bytes never enter the published blob table before a decision.
// All identities come from a library-specific membership, never the request body.
export class ReviewQueue {
  constructor(private db: DatabaseSync, private catalog: Catalog) {
    // The original table forbids every self-approval. Rebuild it atomically,
    // preserving proposal IDs, fingerprints, audit records and the pending index.
    this.write(() => {
      db.exec('CREATE TABLE IF NOT EXISTS library_receipts(library TEXT,principal TEXT,op TEXT,request TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(library,principal,op))');
      const columns = db.prepare('PRAGMA table_info(proposals)').all();
      const migrate = columns.length > 0 && !columns.some(col => col.name === 'decisionMode');
      if (migrate) db.exec('ALTER TABLE proposals RENAME TO proposals_v1');
      db.exec(
        'CREATE TABLE IF NOT EXISTS members(source TEXT, name TEXT, role TEXT NOT NULL, tokenHash TEXT UNIQUE, ' +
        'updated TEXT NOT NULL, PRIMARY KEY(source,name));' +
        'CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,source TEXT NOT NULL,author TEXT NOT NULL,' +
        'title TEXT NOT NULL,base TEXT NOT NULL REFERENCES releases(version),baseRevision INTEGER NOT NULL,' +
        'fingerprint TEXT NOT NULL,payload TEXT NOT NULL,created TEXT NOT NULL,' +
        "state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','approved','rejected','withdrawn'))," +
        'reviewer TEXT,reason TEXT,decided TEXT,version TEXT REFERENCES releases(version),' +
        "decisionMode TEXT CHECK(decisionMode IN ('review','self','direct'))," +
        'description TEXT,appliedBase TEXT REFERENCES releases(version),' +
        "CHECK((state!='approved' AND decisionMode IS NULL AND version IS NULL) OR " +
        "(state='approved' AND reviewer IS NOT NULL AND version IS NOT NULL AND decisionMode IS NOT NULL AND " +
        "((reviewer!=author AND decisionMode='review') OR (reviewer=author AND decisionMode IN ('self','direct'))))));"
      );
      if (migrate) db.exec('INSERT INTO proposals(' + v2Fields + ',payload) SELECT ' + oldFields +
        ",CASE WHEN state='approved' THEN 'review' END,payload FROM proposals_v1; DROP TABLE proposals_v1");
      const currentCols = db.prepare('PRAGMA table_info(proposals)').all();
      if (!currentCols.some(col => col.name === 'description')) db.exec('ALTER TABLE proposals ADD COLUMN description TEXT');
      if (!currentCols.some(col => col.name === 'appliedBase')) db.exec('ALTER TABLE proposals ADD COLUMN appliedBase TEXT REFERENCES releases(version)');
      db.exec('CREATE INDEX IF NOT EXISTS queue_by_library ON proposals(source,state,created);' +
        "CREATE UNIQUE INDEX IF NOT EXISTS pending_submission ON proposals(source,fingerprint) WHERE state='pending';" +
        "CREATE TRIGGER IF NOT EXISTS approval_requires_admin BEFORE UPDATE OF state ON proposals " +
        "WHEN NEW.state='approved' AND NEW.reviewer=NEW.author AND NOT EXISTS " +
        "(SELECT 1 FROM members WHERE source=NEW.source AND name=NEW.reviewer AND role='admin' AND tokenHash IS NOT NULL) " +
        "BEGIN SELECT RAISE(ABORT,'admin required'); END;");
    });
  }

  // Local administration only. Revoking a key does not erase the author's identity.
  grant(source: string, name: string, role: string) {
    if (!this.catalog.head(source) || !LibraryIdSchema.safeParse(name).success ||
        !validRole(role)) return bad();
    const token = randomBytes(32).toString('base64url');
    const granted = this.db.prepare('INSERT INTO members VALUES(?,?,?,?,?) ON CONFLICT(source,name) DO UPDATE SET ' +
      'role=excluded.role,tokenHash=excluded.tokenHash,updated=excluded.updated WHERE members.tokenHash IS NULL')
      .run(source,name,role,digest(token),new Date().toISOString());
    if (!granted.changes) conflict('MEMBER_ACTIVE','该成员已有有效凭证，请先撤销旧凭证');
    return token;
  }

  setRole(source: string, name: string, role: string) {
    if (!validRole(role)) return bad();
    const result = this.db.prepare('UPDATE members SET role=?,updated=? WHERE source=? AND name=? AND tokenHash IS NOT NULL')
      .run(role,new Date().toISOString(),source,name);
    if (!result.changes) invalid('MEMBER_INACTIVE','未找到该库的有效成员');
  }

  revoke(source: string, name: string) {
    const result = this.db.prepare('UPDATE members SET tokenHash=NULL, updated=? WHERE source=? AND name=? AND tokenHash IS NOT NULL')
      .run(new Date().toISOString(),source,name);
    if (!result.changes) invalid('MEMBER_INACTIVE','未找到该库的有效成员');
  }

  members(source: string) {
    return this.db.prepare('SELECT name,role,updated FROM members WHERE source=? AND tokenHash IS NOT NULL ORDER BY name').all(source);
  }

  identify(source: string, token: string) {
    const actor = this.db.prepare('SELECT name,role FROM members WHERE source=? AND tokenHash=?')
      .get(source,digest(token)) as Actor | undefined;
    return actor ?? deny('需要此库的有效个人凭证');
  }

  private find(source: string, id: string, actor: Actor) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE source=? AND id=?').get(source,id) as Proposal | undefined;
    if (!row || (!['reviewer','admin'].includes(actor.role) && row.author !== actor.name)) deny('提案不可用');
    if (fingerprint(row) !== row.fingerprint) conflict('PROPOSAL_CHANGED','提案校验失败');
    return row;
  }

  list(source: string, token: string, page = 0, filter?: 'pending' | 'history') {
    const actor = this.identify(source,token);
    const {version,revision} = this.catalog.head(source) ?? bad();
    const stateClause = filter === 'pending' ? "AND state='pending'" : filter === 'history' ? "AND state!='pending'" : '';
    const rows = this.db.prepare('SELECT ' + fields + " FROM proposals WHERE source=? " + stateClause +
      " AND (? IN ('reviewer','admin') OR author=?) ORDER BY (state='pending') DESC,created DESC,id LIMIT 51 OFFSET ?")
      .all(source,actor.role,actor.name,page*50);
    return {actor,source,version,revision,items:rows.slice(0,50),more:rows.length > 50};
  }

  detail(source: string, token: string, id: string) {
    const row = this.find(source,id,this.identify(source,token));
    const {payload,...meta} = row;
    const files = new Map(this.catalog.export(source,row.baseRevision).map(f => [f.path,f.bytes]));
    const changes = edits(JSON.parse(payload)).map(edit => ({...edit,before:files.get(edit.path)?.toString() ?? null}));
    const current = this.catalog.head(source)?.version;
    let rebaseable = false;
    if (row.state === 'pending' && current && current !== row.base) {
      try { this.candidate(row, true); rebaseable = true; } catch { rebaseable = false; }
    }
    return {...meta,changes,current,rebaseable};
  }

  private candidate(row: Pick<Proposal,'source'|'base'|'baseRevision'|'id'|'payload'>, allowDisjointRebase = false) {
    const {source,base,baseRevision,id,payload} = row;
    const latest = this.catalog.head(source);
    if (!latest) conflict('STALE_PROPOSAL','基版本已更新，请对照最新正文重新提交');
    const items = edits(JSON.parse(payload));
    const sameBase = latest.version === base && latest.revision === baseRevision;
    if (!sameBase) {
      if (!allowDisjointRebase) conflict('STALE_PROPOSAL','基版本已更新，请对照最新正文重新提交');
      const baseFiles = new Map(this.catalog.export(source,baseRevision).map(f => [f.path,f.bytes]));
      const headFiles = new Map(this.catalog.export(source,latest.revision).map(f => [f.path,f.bytes]));
      for (const {path} of items) {
        const before = baseFiles.get(path), now = headFiles.get(path);
        const unchanged = (!before && !now) || (!!before && !!now && before.equals(now));
        if (!unchanged) conflict('STALE_PROPOSAL','基版本已改动同一路径，存在冲突，请重新提交');
      }
    }
    const files = new Map(this.catalog.export(source,latest.revision).map(f => [f.path,f.bytes]));
    for (const {path,content} of items) {
      if ((files.get(path)?.toString() ?? null) === content) invalid('EMPTY_CHANGE','提案含未变更的文档');
      if (content === null) files.delete(path);
      else files.set(path,Buffer.from(content));
    }
    return {
      appliedBase: latest.version,
      commit: this.catalog.prepare(source,latest.version,Array.from(files,([path,bytes]) => ({path,bytes})), 'review/' + id),
    };
  }

  // Wrap a queue mutation and its independent receipt in the same write transaction.
  operation(source:string,token:string,op:string,route?:string,body?:unknown,execute?:()=>unknown) {
    if(!uuid.test(op)) return bad();
    return this.write(()=>{
      const actor=this.identify(source,token);
      const library=this.db.prepare('SELECT uid FROM library_ids WHERE source=?').get(source)?.uid;
      if(!library) return bad();
      const principal=digest(JSON.stringify([actor.name,digest(token)]));
      const hash=digest(JSON.stringify([route,body]));
      const prior=this.db.prepare('SELECT request,result FROM library_receipts WHERE library=? AND principal=? AND op=?').get(library,principal,op);
      if(prior) {
        if(execute && prior.request!==hash) conflict('OPERATION_CHANGED','同一操作不能更换提交内容');
        const result=JSON.parse(String(prior.result));
        this.find(source,result.id,actor);
        return result;
      }
      if(!execute) invalid('NO_RECEIPT','尚未确认此操作');
      const result=execute();
      this.db.prepare('INSERT INTO library_receipts VALUES(?,?,?,?,?)').run(library,principal,op,hash,JSON.stringify(result));
      return result;
    });
  }

  private write<T>(run: () => T): T {
    if(this.db.isTransaction) return run();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  submit(source: string, token: string, body: unknown) {
    checkKeys(body,['base','title','changes'],['description']);
    return this.write(() => this.create(source,this.identify(source,token),body));
  }

  admit(source: string, token: string, body: unknown) {
    checkKeys(body,['base','title','changes','reason'],['description']);
    return this.write(() => {
      const actor = this.identify(source,token);
      if (actor.role !== 'admin') deny('只有本库管理员可直接准入');
      const reason = label(body.reason,500);
      const proposal = this.create(source,actor,body);
      return this.resolve(source,actor,proposal.id,'approve',proposal.fingerprint,reason,true,false);
    });
  }

  private create(source: string, actor: Actor, body: Record<string, unknown>) {
    const base = label(body.base,64), title = label(body.title,160);
    const description = noteText(body.description, 2000);
    const payload = JSON.stringify(edits(body.changes));
    if (Buffer.byteLength(payload) > 1024*1024) return bad();
    const baseRevision = this.catalog.head(source)?.revision ?? bad();
    const row = {id:randomUUID(),source,author:actor.name,base,baseRevision,title,description,payload};
    const hash = fingerprint(row);
    const duplicate = this.db.prepare("SELECT id FROM proposals WHERE source=? AND fingerprint=? AND state='pending'").get(source,hash);
    if (duplicate) return {id:String(duplicate.id), fingerprint:hash, state:'pending'};
    const count = this.db.prepare("SELECT count(*) AS n FROM proposals WHERE source=? AND author=? AND state='pending'")
      .get(source,actor.name);
    if (Number(count?.n) >= 50) conflict('PENDING_LIMIT','请先处理已有待审提案');
    this.candidate(row); // Validate without writing any release or published blobs.
    this.db.prepare('INSERT INTO proposals(id,source,author,title,description,base,baseRevision,fingerprint,payload,created) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(row.id,source,actor.name,title,description,base,baseRevision,hash,payload,new Date().toISOString());
    return {id:row.id, fingerprint:hash, state:'pending'};
  }

  decide(source: string, token: string, id: string, body: unknown) {
    checkKeys(body,['action','fingerprint','reason'],['rebase']);
    if (body.rebase !== undefined && typeof body.rebase !== 'boolean') return bad();
    return this.write(() => this.resolve(source,this.identify(source,token),id,body.action,body.fingerprint,label(body.reason,500),false,body.rebase === true));
  }

  private resolve(source: string, actor: Actor, id: string, action: unknown, hash: unknown, reason: string, direct = false, rebase = false) {
    const row = this.find(source,id,actor);
    const own = actor.name === row.author;
    if (action !== 'approve' && action !== 'reject' && action !== 'withdraw') return bad();
    if (action === 'withdraw' ? !own : own ? actor.role !== 'admin' || action !== 'approve'
      : !['reviewer','admin'].includes(actor.role))
      deny('作者可撤回，审核须由另一位审核员进行。仅管理员可自审通过');
    if (row.state !== 'pending' || row.fingerprint !== hash)
      conflict('STALE_DECISION','提案已处理或审阅版本不一致');
    const prepared = action === 'approve' ? this.candidate(row, rebase) : undefined;
    const published = prepared?.commit();
    const state = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'withdrawn';
    const decisionMode = !published ? null : direct ? 'direct' : own ? 'self' : 'review';
    const appliedBase = published && prepared && prepared.appliedBase !== row.base ? prepared.appliedBase : null;
    this.db.prepare('UPDATE proposals SET state=?,reviewer=?,reason=?,decided=?,version=?,decisionMode=?,appliedBase=? WHERE id=?')
      .run(state,actor.name,reason,new Date().toISOString(),published?.version ?? null,decisionMode,appliedBase,id);
    return {id,state,decisionMode,revision:published?.revision,version:published?.version,...(appliedBase && {appliedBase,rebased:true})};
  }
}
