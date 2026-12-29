import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  article, check, ExchangeError, fingerprint, hash, reports, screen, validId, votes,
  type Article, type Change, type Entry, type Method, type Page, type Principal,
  type Receipt, type RequestBody, type Seed,
} from './model.js';

type Head = {
  id: string; version: number; root: string; state: 'live'|'hidden'|'withdrawn'|'merged'|'purged';
  target: string|null; touch: number; fp: string; accepted: number|null;
};
type Account = Principal & { created: number };
type Document = Article & Pick<Entry, 'author'|'contributors'|'agent'>;
type Result = Pick<Receipt, 'id'|'version'|'status'|'seq'|'agent'>;
const day = 86400000;
const unique = (items: string[]) => [...new Set(items)];
const missing = '条目不可用';
const stale = '版本已变化，请核对最新内容';
const adminOnly = (p: Principal) => check(p.role === 'admin', '仅管理员可操作', 403);

const schema = `
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;
  PRAGMA secure_delete=ON;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS sync(epoch TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS users(
    name TEXT PRIMARY KEY, role TEXT NOT NULL, token TEXT UNIQUE, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS receipts(
    account TEXT, op TEXT, digest TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(account,op));
  CREATE INDEX IF NOT EXISTS daily ON receipts(account,at);
  -- The current body is the latest revision. Neither delivery nor dedup stores a second copy.
  CREATE TABLE IF NOT EXISTS heads(
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, root TEXT NOT NULL, state TEXT NOT NULL,
    target TEXT, touch INTEGER NOT NULL, fp TEXT, accepted INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS active_fp ON heads(fp) WHERE state='live';
  CREATE INDEX IF NOT EXISTS roots ON heads(root);
  CREATE INDEX IF NOT EXISTS notes ON heads(target);
  CREATE INDEX IF NOT EXISTS changed ON heads(touch);
  CREATE TABLE IF NOT EXISTS versions(id TEXT, version INTEGER, doc TEXT NOT NULL,
    PRIMARY KEY(id,version));
  CREATE TABLE IF NOT EXISTS origins(fp TEXT, id TEXT, PRIMARY KEY(fp,id));
  CREATE TABLE IF NOT EXISTS aliases(alias TEXT PRIMARY KEY,id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS signals(
    id TEXT, account TEXT, kind TEXT, choice TEXT NOT NULL, seq INTEGER NOT NULL, hardware TEXT,
    PRIMARY KEY(id,account,kind));
  CREATE TABLE IF NOT EXISTS merges(
    id TEXT PRIMARY KEY, source TEXT, destVersion INTEGER, sourceVersion INTEGER,
    branch TEXT NOT NULL, seq INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT, action TEXT, id TEXT, at INTEGER);
`;

// Bodies never enter the change log, receipts or the separate purge ledger. Projections
// are read under a single SQLite snapshot so an old cursor cannot reveal retired bytes.
export class ExchangeStore {
  private db: DatabaseSync;
  private ledger: DatabaseSync;

  constructor(public readonly path: string) {
    this.db = new DatabaseSync(path);
    this.ledger = new DatabaseSync(path === ':memory:' ? path : path + '.purges');
    try {
      this.ledger.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS removed(id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS revoked(digest TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS banned(fp TEXT PRIMARY KEY)`);
      this.db.exec(schema);
      this.transaction(() => {
        if (!this.get('SELECT epoch FROM sync')) this.run('INSERT INTO sync VALUES(?)', randomUUID());
        this.reapply();
      });
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close() {
    this.db.close();
    this.ledger.close();
  }

  private run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  private get<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T|undefined;
  }

  private all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }

  private transaction<T>(fn: () => T, read = false): T {
    this.db.exec(read ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private get epoch() {
    return this.get<{epoch:string}>('SELECT epoch FROM sync')!.epoch;
  }

  private event(actor: string, action: string, id: string) {
    const result = this.run('INSERT INTO events(actor,action,id,at) VALUES(?,?,?,?)', actor,action,id,Date.now());
    return Number(result.lastInsertRowid);
  }

  grant(name: string, role: Principal['role'], token: string) {
    check(validId(name) && (role === 'admin' || role === 'member') && /^[\w-]{32,128}$/.test(token),
      '账户、角色或令牌格式有误');
    this.transaction(() => {
      check(!this.ledger.prepare('SELECT 1 FROM revoked WHERE digest=?').get(hash(token)) &&
        !this.get('SELECT 1 FROM users WHERE (name=? AND token IS NOT NULL) OR token=?', name,hash(token)),
        '身份已存在，请先撤销旧授权',409);
      this.run(`INSERT INTO users VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET
        role=excluded.role,token=excluded.token`,name,role,hash(token),Date.now());
    });
  }

  revoke(name: string) {
    this.transaction(() => {
      const user = this.get<{token:string}>('SELECT token FROM users WHERE name=? AND token IS NOT NULL',name);
      check(user,'账号不存在或已停用',404);
      this.ledger.prepare('INSERT OR IGNORE INTO revoked VALUES(?)').run(user.token);
      this.run('UPDATE users SET token=NULL WHERE name=?',name);
    });
  }

  private soleOwner(h: Head, doc: Document, name: string) {
    const independent = (d: Document) => d.author===name && d.contributors.every(c=>c===name);
    if (!independent(doc)) return false;
    const notes = this.all<Head>(`SELECT * FROM heads WHERE state IN ('live','hidden') AND
      target IN (SELECT id FROM heads WHERE root=?)`,h.id);
    return notes.every(note=>independent(this.doc(note)));
  }

  quarantine(name: string) {
    return this.transaction(() => {
      check(this.get('SELECT 1 FROM users WHERE name=? AND token IS NULL',name),'请先停用账号',409);
      const hidden: string[] = [], mixed: string[] = [];
      let seq: number|undefined;
      for (const h of this.all<Head>("SELECT * FROM heads WHERE state='live'")) {
        const doc = this.doc(h);
        if (!doc.contributors.includes(name)) continue;
        if (this.soleOwner(h,doc,name)) {
          this.setState(h,'hidden',seq ??= this.event('system','quarantine',name));
          hidden.push(h.id);
        } else mixed.push(h.id);
      }
      return {hidden,mixed};
    });
  }

  members() {
    return this.all('SELECT name,role,created,token IS NOT NULL AS active FROM users ORDER BY name');
  }

  identify(token: string): Principal {
    const actor = this.get<Principal>('SELECT name,role FROM users WHERE token=?',hash(token));
    check(actor,'凭证无效或已撤销',401);
    return actor;
  }

  private head(id: string) {
    return this.get<Head>('SELECT * FROM heads WHERE id=?', id);
  }

  private byName(name: string) {
    const [base,fragment] = name.split('#');
    let id = base!.replace(/^agora:\/\/kb\//,'');
    if (base!.startsWith('agora://') && base===id) {
      const scoped = fragment && this.scopedAlias(base!+'#'+fragment);
      id = (scoped || this.get<{id:string}>('SELECT id FROM aliases WHERE alias=?',base!))?.id ?? '';
    }
    const h = this.head(id);
    return h && (h.root === id ? h : this.head(h.root));
  }

  private scopedAlias(key: string) {
    return this.get<{id:string;alias:string}>(`SELECT id,alias FROM aliases
      WHERE alias=? OR substr(alias,1,length(?)+1)=?||'#'`,key,key,key);
  }

  private doc(h: Head, version = h.version): Document {
    const row = this.get<{doc:string}>('SELECT doc FROM versions WHERE id=? AND version=?', h.id,version);
    check(row,missing,404);
    return JSON.parse(row.doc);
  }

  private publicHead(h: Head) {
    return h.state === 'live' && (!h.target || this.byName(h.target)?.state === 'live');
  }

  private published(id: string) {
    const h = this.byName(id);
    check(h && this.publicHead(h),missing,404);
    check(h.id === id, '别名只读，请按当前编号操作',409);
    return h;
  }

  private feedback(id: string) {
    // Reversible joins: votes keep their original id, and only the latest vote
    // per person and per kind counts while their articles are merged.
    const rows = this.all<{choice:string; total:number}>(`SELECT
      CASE WHEN kind='report' THEN 'reports' ELSE choice END AS choice, count(*) AS total
      FROM (SELECT s.*,row_number() OVER (PARTITION BY account,kind ORDER BY seq DESC) AS n
        FROM signals s JOIN heads h ON s.id=h.id WHERE h.root=?)
      WHERE n=1 GROUP BY 1`,id);
    return Object.fromEntries(rows.map(r=>[r.choice,r.total])) as Record<string,number>;
  }

  private entry(h: Head): Entry {
    const doc = this.doc(h);
    const aliases = this.all<{alias:string}>(`SELECT a.alias FROM aliases a JOIN heads h ON h.id=a.id WHERE h.root=?
      UNION SELECT id FROM heads WHERE root=? AND id<>? ORDER BY 1`,h.id,h.id,h.id);
    return {...doc,id:h.id,version:h.version,aliases:aliases.map(a=>a.alias),feedback:this.feedback(h.id),
      ...(h.target && {target:this.byName(h.target)!.id}),...(h.accepted && {accepted:h.accepted})};
  }

  // Project only the current text. Member records also contain account names,
  // moderation signals and the complete alias list.
  private guestRow(h: Head) {
    const {title,content,scope,tags,kind} = this.doc(h);
    return {id:h.id,version:h.version,title,content,scope,tags,kind,
      ...(h.target && {target:this.byName(h.target)!.id}),...(h.accepted && {accepted:h.accepted})};
  }

  guestPage(after = '') {
    return this.transaction(() => {
      const entries = [];
      let bytes = 0;
      const rows = this.db.prepare("SELECT * FROM heads WHERE state='live' AND id>? ORDER BY id");
      for (const row of rows.iterate(after)) {
        const h = row as Head;
        if (!this.publicHead(h)) continue;
        if (entries.length >= 128 || bytes >= 2*1024*1024) return {entries,next:entries.at(-1)!.id};
        const item = this.guestRow(h);
        bytes += Buffer.byteLength(JSON.stringify(item));
        entries.push(item);
      }
      return {entries,next:null};
    },true);
  }

  guestEntry(key: string) {
    return this.transaction(() => {
      const h = this.byName(key);
      check(h && this.publicHead(h),missing,404);
      // Recheck annotations with the article, even if the browser's search
      // index was downloaded before a moderation or merge.
      const notes = h.target ? [] : this.all<Head>(`SELECT * FROM heads WHERE state='live'
        AND target IN (SELECT id FROM heads WHERE root=?) ORDER BY touch`,h.id).map(n=>this.guestRow(n));
      const alias = key.includes('#') && this.scopedAlias(key);
      return {...this.guestRow(h),state:h.state,notes,anchor:alias ? alias.alias.split('#')[2] : undefined};
    },true);
  }

  private get clock() {
    return this.get<{seq:number}>('SELECT coalesce(max(seq),0) AS seq FROM events')!.seq;
  }

  stats() {
    const count = this.get<{entries:number; hidden:number; aliases:number; versions:number}>(`SELECT
      (SELECT count(*) FROM heads WHERE state='live' AND target IS NULL) AS entries,
      (SELECT count(*) FROM heads WHERE state='hidden') AS hidden,
      (SELECT count(*) FROM aliases) AS aliases,
      (SELECT count(*) FROM versions) AS versions`)!;
    return {...count,epoch:this.epoch,seq:this.clock};
  }

  private changes(url: URL): Page {
    const since = Number(url.searchParams.get('since') ?? 0), epoch = this.epoch;
    check(Number.isSafeInteger(since) && since >= 0 && since <= this.clock &&
      (!since && !url.searchParams.has('epoch') || url.searchParams.get('epoch') === epoch),
      '同步位置失效，请重新拉取',409);
    const page: Page = {since,epoch,next:since,more:false,changes:[]};
    // Subsequent revisions supersede earlier projections. Empty groups still
    // advance the cursor, and a transaction is never split across pages.
    let size = 0;
    for (const {seq} of this.all<{seq:number}>('SELECT seq FROM events WHERE seq>? ORDER BY seq LIMIT 256',since)) {
      const group: Change = {seq,entries:[],removed:[]};
      for (const h of this.all<Head>('SELECT * FROM heads WHERE touch=?',seq)) {
        if (this.publicHead(h)) group.entries.push(this.entry(h));
        else group.removed.push(h.id);
      }
      size += Buffer.byteLength(JSON.stringify(group));
      if (size > 4*1024*1024 && page.next > since) break;
      page.changes.push(group);
      page.next = seq;
    }
    page.more = page.next < this.clock;
    return page;
  }

  private read(who: Principal, path: string) {
    const url = new URL(path,'http://localhost');
    if (url.pathname === '/v1/changes') return this.changes(url);
    if (url.pathname === '/v1/admin/list') {
      adminOnly(who);
      const items = this.all<Head>(`SELECT * FROM heads WHERE state IN ('live','hidden','withdrawn')
        ORDER BY touch DESC`).map(h => {
        const {title,author,contributors} = this.doc(h);
        const reasons = this.all<{reason:string;total:number}>(`SELECT choice AS reason,count(*) AS total FROM
          (SELECT s.choice,row_number() OVER (PARTITION BY account ORDER BY seq DESC) AS n FROM signals s
          JOIN heads x ON x.id=s.id WHERE x.root=? AND s.kind='report') WHERE n=1 GROUP BY choice`,h.id);
        return {id:h.id,state:h.state,version:h.version,author,contributors,title,target:h.target,
          reports:reasons.reduce((n,r)=>n+r.total,0),reasons};
      });
      const maintainers = this.all<{name:string}>('SELECT name FROM users WHERE token IS NOT NULL ORDER BY name').map(u=>u.name);
      return {items,maintainers,merges:this.all('SELECT id,source,seq FROM merges')};
    }
    const match = /^\/v1\/(entries|receipts)\/([^/]+)$/.exec(url.pathname);
    check(match,'没有这个接口',404);
    let key: string;
    try { key = decodeURIComponent(match[2]!); } catch { throw new ExchangeError(400,'编号格式错误'); }
    if (match[1] === 'receipts') {
      const receipt = this.receipt(who.name,key);
      check(receipt,'尚无提交回执',404);
      return receipt;
    }
    const h = this.byName(key);
    check(h && (this.publicHead(h) || (h.state === 'hidden' &&
      (who.role === 'admin' || who.name === this.doc(h).author))),missing,404);
    if (url.searchParams.get('history') === '1') {
      const versions = this.all<{version:number;doc:string}>(
        'SELECT version,doc FROM versions WHERE id=? ORDER BY version DESC',h.id
      ).map(v=>({...JSON.parse(v.doc),version:v.version}));
      return {id:h.id,versions};
    }
    const entry = this.entry(h);
    return {...entry,state:h.state,canWithdraw:h.state==='live' && !h.accepted && this.soleOwner(h,entry,who.name)};
  }

  private receipt(user: string, op: string, digest?: string): (Receipt & {originalEpoch?:string})|undefined {
    const row = this.get<{digest:string;result:string}>(
      'SELECT digest,result FROM receipts WHERE account=? AND op=?',user,op);
    if (!row) return;
    check(digest === undefined || row.digest === digest,'同一请求号不能更改发送内容',409);
    const result: Receipt = JSON.parse(row.result);
    // A restored receipt is evidence only inside the restored prefix. Its
    // original record remains immutable. The client still has to pull the
    // matching epoch before settling, including any removals after that write.
    if (result.epoch!==this.epoch && this.get(`SELECT 1 FROM heads h JOIN events e ON e.seq=?
      WHERE h.id=? AND h.version>=? AND h.touch>=e.seq`,result.seq,result.id,result.version)) {
      return {...result,epoch:this.epoch,originalEpoch:result.epoch};
    }
    return result;
  }

  handle(principal: Principal, method: Method, path: string, body: RequestBody = {}): unknown {
    return this.transaction(() => {
      const actor = this.get<Account>('SELECT name,role,created FROM users WHERE name=? AND token IS NOT NULL',principal.name);
      check(actor && actor.role === principal.role, '账号已停用或权限已变更',401);
      if (method === 'GET') return this.read(actor,path);
      const {op} = body;
      check(typeof op === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(op),'需要 UUID 请求号');
      const digest = hash(JSON.stringify([method,path,Object.keys(body).sort().map(k=>[k,body[k]])]));
      const prior = this.receipt(actor.name,op,digest);
      if (prior) return prior;
      const now = Date.now();
      // The same publishing limits apply to administrators. The operator can
      // always withdraw a mistake or moderate the service, even at the limit.
      if (method !== 'DELETE' && !path.startsWith('/v1/admin/')) {
        const used = this.get<{n:number}>(`SELECT count(*) AS n FROM receipts WHERE account=? AND at>=?
          AND json_extract(result,'$.status') IN
          ('created','updated','merged','accepted','reused','incorporated','feedback','report')`,
          actor.name,now-now%day)!.n;
        check(used < (now-actor.created < 7*day ? 20 : 200),'已达到每日提交上限',429);
      }
      const result = this.write(actor,method,path,body);
      const receipt: Receipt = {...result,op,epoch:this.epoch};
      this.run('INSERT INTO receipts VALUES(?,?,?,?,?)',actor.name,op,digest,JSON.stringify(receipt),now);
      return receipt;
    },method==='GET');
  }

  private duplicate(fp: string, allow: string[] = []) {
    check(!this.ledger.prepare('SELECT 1 FROM banned WHERE fp=?').get(fp),'内容不可发布',422);
    const rows = this.all<Head>(`SELECT DISTINCT h.* FROM origins o JOIN heads s ON o.id=s.id
      JOIN heads h ON h.id=s.root WHERE o.fp=? AND h.state<>'withdrawn'
      ORDER BY h.fp=? DESC`,fp,fp);
    const collision = rows.find(h=>!allow.includes(h.id));
    if (collision) check(this.publicHead(collision),'内容不可发布',422);
    return collision;
  }

  private save(id: string, version: number, doc: Document, seq: number) {
    const fp = fingerprint(doc);
    this.run(`INSERT INTO heads(id,version,root,state,target,touch,fp) VALUES(?,?,?,'live',?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version,fp=excluded.fp,touch=excluded.touch`,
      id,version,id,doc.target ?? null,seq,fp);
    this.run('INSERT INTO versions VALUES(?,?,?)',id,version,JSON.stringify(doc));
    this.run('INSERT OR IGNORE INTO origins VALUES(?,?)',fp,id);
    if (doc.target) this.touchParent(doc.target,seq);
  }

  private touchParent(target: string, seq: number) {
    const parent = this.byName(target);
    if (parent) this.run('UPDATE heads SET touch=? WHERE id=?',seq,parent.id);
  }

  private touchFamily(id: string, seq: number) {
    this.run(`UPDATE heads SET touch=? WHERE root=? OR target IN (SELECT id FROM heads WHERE root=?)`,seq,id,id);
  }

  seed(owner: string, rows: Seed[]) {
    return this.transaction(() => {
      check(this.get("SELECT 1 FROM users WHERE name=? AND token IS NOT NULL AND role='admin'",owner),'需要已授权的维护人',403);
      check(Array.isArray(rows),'导入需要条目数组');
      let created = 0;
      for (const row of rows) {
        const a = article(row), {id} = row;
        screen(a);
        check(validId(id) && a.kind === 'article' && !this.ledger.prepare('SELECT 1 FROM removed WHERE id=?').get(id),
          '导入编号无效或条目已清除');
        check(Array.isArray(row.aliases) && row.aliases.every(v=>typeof v === 'string' &&
          /^agora:\/\/[\w.-]+\/[\w.-]+(?:#[^#\s]+){0,2}$/u.test(v)), '导入别名无效');
        check(!row.contributors || Array.isArray(row.contributors) && row.contributors.every(validId),'贡献者无效');
        const doc: Document = {...a,author:owner,contributors:unique([owner,...row.contributors ?? []])};
        const existing = this.head(id);
        if (existing) {
          check(existing.state === 'live' && JSON.stringify(this.doc(existing,1)) === JSON.stringify(doc),
            '该导入编号已用于另一份正文',409);
        } else {
          check(!this.duplicate(fingerprint(a)), '导入内容重复，请先确认去向',409);
          this.save(id,1,doc,this.event(owner,'import',id));
          created++;
        }
        for (const alias of row.aliases) {
          if (alias.includes('#')) {
            const scoped = this.scopedAlias(alias.split('#').slice(0,2).join('#'));
            check(!scoped || scoped.alias===alias,'同一旧锚点不能指向两个新位置',409);
          }
          const old = this.get<{id:string}>('SELECT id FROM aliases WHERE alias=?',alias);
          if (old || existing) check(old?.id === id,'旧编号与其他导入记录冲突',409);
          else this.run('INSERT INTO aliases VALUES(?,?)',alias,id);
        }
        for (const fp of row.fingerprints ?? []) {
          check(/^[a-f0-9]{64}$/.test(fp) && !this.duplicate(fp,[id]),'旧稿指纹有冲突',409);
          this.run('INSERT OR IGNORE INTO origins VALUES(?,?)',fp,id);
        }
      }
      return {created,...this.stats()};
    });
  }

  private write(p: Principal, method: Method, path: string, b: RequestBody): Result {
    const fields = (...allowed: string[]) => {
      check(Object.keys(b).every(k=>k==='op' || allowed.includes(k)),'包含不支持的字段');
    };
    const textFields = ['title','content','scope','tags','kind','target','agent'];
    check(b.agent === undefined || typeof b.agent === 'boolean','智能体标记无效');
    const create = method === 'POST' && path === '/v1/entries';
    if (create) {
      fields(...textFields);
      const a = article(b);
      screen(a);
      if (a.target) check(!this.published(a.target).target,'附注必须指向正文');
      const fp = fingerprint(a), other = this.duplicate(fp);
      if (other) {
        const current = this.doc(other);
        if (fp === other.fp) {
          check(a.title===current.title && a.content===current.content && a.scope===current.scope &&
            a.kind===current.kind && a.target===current.target,'条目字段不同，需人工核对',409);
        }
        check(a.tags.every(t=>current.tags.includes(t)),
          '条目 ' + other.id + ' 已存在，请保留本机稿并核对新增标签',409);
        return {id:other.id,version:other.version,status:fp===other.fp ? 'reused' : 'incorporated',seq:other.touch};
      }
      const id = randomUUID(), seq = this.event(p.name,'create',id);
      this.save(id,1,{...a,author:p.name,contributors:[p.name],agent:!!b.agent},seq);
      return {id,version:1,status:'created',seq};
    }
    const admin = /^\/v1\/admin\/(hide|restore|purge|undo|transfer|rollback)$/.exec(path);
    if (method === 'POST' && admin) {
      adminOnly(p);
      check(!b.agent,'管理操作需本人发起',403);
      fields('id','base','to','version','agent');
      check(validId(b.id),'无效的目标编号');
      const h = this.head(b.id);
      check(h && !['purged','merged'].includes(h.state),missing,404);
      check(h.version === b.base,stale,409);
      return this.moderate(p,h,admin[1]!,b);
    }
    const route = /^\/v1\/entries\/([\w.-]+)(?:\/(feedback|report))?$/.exec(path);
    check(route,'没有这个接口',404);
    const h = this.published(route[1]!);
    const id = h.id, version = h.version;
    if (method === 'POST' && route[2]) {
      const report = route[2] === 'report';
      if (report) fields('reason','agent');
      else fields('vote','hardware','agent');
      const choice = report ? b.reason : b.vote;
      check(typeof choice === 'string' && (report ? reports : votes).some(v=>v===choice),'反馈选项无效');
      check(b.hardware === undefined || (b.vote==='tested' && typeof b.hardware === 'string' &&
        ['ascend910','ascend950','cpu','gpu'].includes(b.hardware)),'硬件选项无效');
      const before = this.feedback(id);
      const seq = this.event(p.name,route[2],id);
      this.run('INSERT OR REPLACE INTO signals VALUES(?,?,?,?,?,?)',
        id,p.name,route[2],choice,seq,b.hardware ? String(b.hardware) : null);
      const counts = this.feedback(id);
      // Do not reverse an administrator's restoration on the next benign vote.
      const total = (row: Record<string,number>) => votes.reduce((sum,v)=>sum+(row[v] ?? 0),0);
      const majority = (row: Record<string,number>) => total(row)>=5 && (row.wrong ?? 0)*2>total(row);
      const newReports = (counts.reports ?? 0)>=3 && (counts.reports ?? 0)>(before.reports ?? 0);
      if (newReports || majority(counts) && (!majority(before) || (counts.wrong ?? 0)>(before.wrong ?? 0)))
        this.setState(h,'hidden',seq);
      else {
        this.run('UPDATE heads SET touch=? WHERE id=?',seq,id);
        if (h.target) this.touchParent(h.target,seq);
      }
      return {id,version,status:route[2],seq};
    }
    check(!route[2] && (method === 'PUT' || method === 'DELETE'),'没有这个接口',404);
    const prior = this.doc(h);
    const moderating = p.role === 'admin' && !b.agent;
    check(moderating || prior.author === p.name,'只能更新自己的条目',403);
    check(b.base === version,stale,409);
    check(!h.accepted,'已采纳附注不能直接修改',409);
    if (method === 'DELETE') {
      fields('base','agent');
      check(this.soleOwner(h,prior,p.name),'涉及其他贡献者，请联系管理员隐藏或转交',403);
      const seq = this.event(p.name,b.agent ? 'withdraw-agent' : 'withdraw',id);
      this.setState(h,'withdrawn',seq);
      return {id,version,status:'withdrawn',seq,...(b.agent && {agent:true})};
    }
    fields(...textFields,'base','merge','mergeBase','accept','acceptBase');
    const a = article(b);
    screen(a);
    check(a.kind===prior.kind && a.target===(h.target ? this.byName(h.target)?.id : undefined),
      '条目类型和附注对象不可变更');
    check(b.merge === undefined || validId(b.merge) && b.merge !== id && b.accept === undefined,'无效的合并来源');
    check(b.accept === undefined || validId(b.accept),'无效的采纳来源');
    check((b.accept || b.acceptBase===undefined) && (b.merge || b.mergeBase===undefined),'请同时指定来源编号与版本');
    check(!b.agent || !b.merge && !b.accept,'合并和采纳需本人发起',403);
    const other = this.duplicate(fingerprint(a),[id,...(validId(b.merge) ? [b.merge] : [])]);
    check(!other,'其他条目已有此内容，请核实后再合并',409);
    if (!b.merge && !b.accept && fingerprint(a)===h.fp && JSON.stringify(a.tags)===JSON.stringify(prior.tags)) {
      return {id,version,status:'reused',seq:h.touch};
    }
    const status = b.merge ? 'merged' : b.accept ? 'accepted' : 'updated';
    const seq = this.event(p.name,status,id);
    const contributors = [...prior.contributors,p.name];
    if (validId(b.merge)) {
      const src = this.published(b.merge), source = this.doc(src);
      check(!h.target && !src.target && b.mergeBase===src.version,stale,409);
      check(moderating || source.author===p.name,'跨作者合并仅限管理员',403);
      const branch = this.all<{id:string}>('SELECT id FROM heads WHERE root=?',src.id).map(x=>x.id);
      this.run('INSERT OR REPLACE INTO merges VALUES(?,?,?,?,?,?)',
        id,src.id,version,src.version,JSON.stringify(branch),seq);
      this.run("UPDATE heads SET state='merged' WHERE id=?",src.id);
      this.run('UPDATE heads SET root=? WHERE root=?',id,src.id);
      this.touchFamily(id,seq);
      contributors.push(...source.contributors);
      a.tags = unique([...a.tags,...prior.tags,...source.tags]).sort();
      check(a.tags.length<=32,'合并后的标签超过上限');
    }
    if (validId(b.accept)) {
      const note = this.published(b.accept);
      check(note.version===(b.acceptBase ?? 1),'附注已更新，请重新核对',409);
      check(!h.target && !note.accepted && note.target && this.byName(note.target)?.id===id,
        '无法采纳该附注',409);
      this.run('UPDATE heads SET accepted=?,touch=? WHERE id=?',version+1,seq,note.id);
      contributors.push(...this.doc(note).contributors);
    }
    this.save(id,version+1,{...a,author:prior.author,agent:!!b.agent,contributors:unique(contributors)},seq);
    return {id,version:version+1,status,seq};
  }

  private setState(h: Head, state: Head['state'], seq: number) {
    this.run('UPDATE heads SET state=?,touch=? WHERE id=?',state,seq,h.id);
    if (h.target) this.touchParent(h.target,seq);
    else this.touchFamily(h.id,seq);
  }

  private moderate(p: Principal,h: Head,action: string,b: RequestBody): Result {
    const id = h.id, seq = this.event(p.name,action,id);
    let version = h.version;
    switch (action) {
      case 'hide':
        check(h.state==='live','只能隐藏正常条目',409);
        this.setState(h,'hidden',seq);
        break;
      case 'restore':
        check(h.state==='hidden','只能恢复已隐藏条目',409);
        this.setState(h,'live',seq);
        break;
      case 'purge':
        this.purge(h,seq);
        break;
      case 'undo': {
        const merge = this.get<{source:string;destVersion:number;sourceVersion:number;branch:string;seq:number}>(
          'SELECT * FROM merges WHERE id=?',id);
        check(merge && merge.seq===h.touch && h.state==='live','存在后续操作，不能直接撤销合并',409);
        const src = this.head(merge.source);
        check(src && src.state==='merged' && src.root===id,'来源已改变',409);
        const prior = this.doc(h,merge.destVersion), original = this.doc(src,merge.sourceVersion);
        for (const source of JSON.parse(merge.branch)) this.run('UPDATE heads SET root=? WHERE id=?',src.id,source);
        this.run('DELETE FROM merges WHERE id=?',id);
        this.save(id,++version,prior,seq);
        this.run("UPDATE heads SET state='live' WHERE id=?",src.id);
        this.save(src.id,src.version+1,original,seq);
        this.touchFamily(src.id,seq);
        this.touchFamily(id,seq);
        break;
      }
      case 'rollback':
      case 'transfer': {
        check(h.state==='live' && !h.accepted,'先恢复条目后再操作',409);
        const old = this.doc(h);
        let next: Document;
        if (action==='transfer') {
          check(validId(b.to) && this.get('SELECT 1 FROM users WHERE name=? AND token IS NOT NULL',b.to),
            '维护账号不可用');
          next = {...old,author:b.to,contributors:unique([...old.contributors,b.to])};
        } else {
          check(typeof b.version==='number' && Number.isSafeInteger(b.version) && b.version<version,'请选择历史版本');
          const previous = this.doc(h,b.version);
          check(!this.duplicate(fingerprint(previous),[id]),'旧文与现有条目冲突',409);
          next = {...previous,author:old.author,contributors:unique([...old.contributors,p.name])};
          const reopened = this.all<{id:string}>(`SELECT id FROM heads WHERE accepted>? AND
            target IN (SELECT id FROM heads WHERE root=?)`, b.version,id);
          for (const note of reopened) this.run('UPDATE heads SET accepted=NULL,touch=? WHERE id=?',seq,note.id);
        }
        this.save(id,++version,next,seq);
        break;
      }
      default: check(false,'未知管理操作');
    }
    return {id,version,status:action,seq};
  }

  // Keep irreversible removal markers outside the restorable database. Commit
  // them first: an interrupted purge is completed on the next open, never lost.
  private purge(h: Head, seq: number) {
    check(!h.accepted,'已采纳附注的正文也在主条目历史中，请先清除主条目',409);
    const ids = this.all<{id:string}>(`SELECT id FROM heads WHERE root=? OR
      (accepted IS NOT NULL AND target IN (SELECT id FROM heads WHERE root=?))`,h.id,h.id);
    this.ledger.exec('BEGIN IMMEDIATE');
    try {
      const remove = this.ledger.prepare('INSERT OR IGNORE INTO removed VALUES(?)');
      const ban = this.ledger.prepare('INSERT OR IGNORE INTO banned VALUES(?)');
      for (const {id} of ids) {
        remove.run(id);
        for (const {fp} of this.all<{fp:string}>('SELECT fp FROM origins WHERE id=?',id)) ban.run(fp);
      }
      this.ledger.exec('COMMIT');
    } catch (err) {
      if (this.ledger.isTransaction) this.ledger.exec('ROLLBACK');
      throw err;
    }
    this.reapply(seq);
  }

  private reapply(seq?: number) {
    const revoke = this.db.prepare('UPDATE users SET token=NULL WHERE token=?');
    for (const row of this.ledger.prepare('SELECT digest FROM revoked').iterate()) revoke.run(row.digest!);
    for (const marker of this.ledger.prepare('SELECT id FROM removed').all()) {
      const id = String(marker.id), h = this.head(id);
      if (!h || h.state==='purged') continue;
      const touch = seq ?? this.event('system','purge',id);
      this.setState(h,'purged',touch);
      for (const table of ['versions','signals','origins','aliases']) this.run('DELETE FROM '+table+' WHERE id=?',id);
      this.run('DELETE FROM merges WHERE id=? OR source=?',id,id);
      this.run('UPDATE heads SET root=id,fp=NULL,target=NULL,accepted=NULL WHERE id=?',id);
    }
  }

  // Called by the operator after a database restore and before serving traffic.
  restore() {
    this.transaction(() => {
      this.reapply();
      this.run('UPDATE sync SET epoch=?',randomUUID());
    });
  }
}
