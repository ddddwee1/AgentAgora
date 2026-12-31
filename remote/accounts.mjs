import { DatabaseSync, backup } from 'node:sqlite';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { browserLabel, canonical, network, passwordKey, randomKey, shown } from './auth.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const key = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const lifetime = 8 * 3600;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const shortCode = () => Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
const text = (s, max) => typeof s === 'string' && s.length <= max && !!s.trim() &&
  !/[\p{Cc}\p{Cf}]/u.test(s) && s === s.trim();

export class Refused extends Error {
  constructor(status) { super('Request refused'); this.status = status; }
}
function requireThat(ok, status = 400) { if (!ok) throw new Refused(status); }

const schema = `
  CREATE TABLE site (origin TEXT PRIMARY KEY);
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, salt TEXT NOT NULL,
    verifier TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE invites (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL, reset TEXT REFERENCES users(id));
  CREATE TABLE devices (id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, seen INTEGER NOT NULL, revoked INTEGER);
  CREATE INDEX deviceOwner ON devices(uid,revoked);
  CREATE TABLE sessions (digest TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(id),
    scope TEXT NOT NULL, browser TEXT NOT NULL, at INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE INDEX sessionOwner ON sessions(uid,at);
  CREATE TABLE pairings (ticket TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, request TEXT NOT NULL,
    name TEXT NOT NULL, expires INTEGER NOT NULL, approved TEXT REFERENCES users(id), denied INTEGER DEFAULT 0);
  CREATE TABLE login_events (uid TEXT NOT NULL REFERENCES users(id), ok INTEGER NOT NULL,
    at INTEGER NOT NULL, browser TEXT NOT NULL, address TEXT NOT NULL, count INTEGER NOT NULL);
  CREATE INDEX byUser ON login_events(uid,ok);
  PRAGMA user_version=1;
`;

// Both the operator command and the relay use this store. Live authorization is
// read from SQLite, including when the operator revoked access in another process.
export class Accounts {
  constructor(path, origin, init = false) {
    if (!origin || new URL(origin).origin !== origin) throw Error('Invalid site');
    if (path !== ':memory:' && existsSync(path) === init)
      throw Error(init ? 'Account database already exists' : 'Initialize the account database first');
    this.origin = origin;
    this.cookie = origin.startsWith('https:') ? '__Host-agora' : 'agora-test';
    this.dummy = randomKey();
    this.db = new DatabaseSync(path);
    this.statements = new Map();
    this.rates = new Map();
    this.waiters = [];
    this.checking = 0;
    try {
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON');
      if (init) this.write(() => {
        this.db.exec(schema);
        this.run('INSERT INTO site VALUES(?)', origin);
      });
      if (this.get('PRAGMA user_version').user_version !== 1 || this.get('SELECT origin FROM site')?.origin !== origin)
        throw Error('Account store version or origin mismatch');
      this.write(() => this.cleanup());
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { if (this.db.isOpen) this.db.close(); }
  sql(query) {
    if (!this.statements.has(query)) this.statements.set(query, this.db.prepare(query));
    return this.statements.get(query);
  }
  get(query, ...values) { return this.sql(query).get(...values); }
  run(query, ...values) { return this.sql(query).run(...values); }
  write(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }
  cleanup() {
    for (const table of ['sessions', 'pairings', 'invites']) this.run('DELETE FROM ' + table + ' WHERE expires<=?', Date.now());
  }
  async backup(path) {
    if (existsSync(path)) throw Error('Choose a new backup path');
    await backup(this.db, path);
    const copy = new DatabaseSync(path, { readOnly: true });
    try {
      if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('Backup failed');
    } finally { copy.close(); }
  }
  // Restore into an empty database only. An old backup cannot attest to
  // current access, so restore the directory and history with all users off.
  restore(path) {
    if (!existsSync(path)) throw Error('Backup not found');
    const copy = new DatabaseSync(path, { readOnly: true });
    try {
      if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
        copy.prepare('PRAGMA user_version').get().user_version !== 1 ||
        copy.prepare('SELECT origin FROM site').get()?.origin !== this.origin) throw Error('Invalid backup');
      this.write(() => {
        requireThat(!this.get('SELECT 1 FROM users'));
        for (const u of copy.prepare('SELECT id,username,salt,verifier FROM users').iterate())
          this.run('INSERT INTO users VALUES(?,?,?,?,0)', u.id, u.username, u.salt, u.verifier);
        for (const e of copy.prepare('SELECT * FROM login_events ORDER BY rowid').iterate())
          this.run('INSERT INTO login_events VALUES(?,?,?,?,?,?)', e.uid, e.ok, e.at, e.browser, e.address, e.count);
      });
    } finally { copy.close(); }
  }
  migrate({ username, salt, verifier, deviceHash }, binding) {
    return this.write(() => {
      requireThat(!this.get('SELECT 1 FROM users') && text(username, 128) && key(salt) && /^[0-9a-f]{128}$/.test(verifier));
      const userId = randomUUID();
      this.run('INSERT INTO users(id,username,salt,verifier) VALUES(?,?,?,?)', userId, username, salt, verifier);
      if (!binding) return { userId, username };
      requireThat(text(binding.name, 60) && binding.digest !== deviceHash && /^[0-9a-f]{64}$/.test(binding.digest));
      const deviceId = this.bind(userId, binding.name, binding.digest);
      return { userId, username, deviceId, name: binding.name };
    });
  }
  invite(reset = null) {
    const token = randomKey();
    this.run('INSERT INTO invites VALUES(?,?,?)', hash(token), Date.now() + 86400000, reset);
    return token;
  }
  disable(username, reset = false) {
    return this.write(() => {
      const uid = this.get('SELECT id FROM users WHERE username=?', username)?.id;
      requireThat(uid, 404);
      this.run('UPDATE users SET active=0 WHERE id=?', uid);
      this.run('DELETE FROM sessions WHERE uid=?', uid);
      this.run('DELETE FROM invites WHERE reset=?', uid);
      this.run('DELETE FROM pairings WHERE approved=?', uid);
      this.run('UPDATE devices SET revoked=? WHERE uid=? AND revoked IS NULL', Date.now(), uid);
      if (reset) return this.invite(uid);
    });
  }
  list() {
    return this.sql('SELECT username,active,id FROM users ORDER BY username').all()
      .map(({ username, active, id }) => ({ id, username, active: !!active, devices: this.devices(id) }));
  }
  devices(uid) {
    return this.sql('SELECT id,name,seen FROM devices WHERE uid=? AND revoked IS NULL ORDER BY seen DESC').all(uid);
  }
  revoke(uid, id) {
    requireThat(typeof id === 'string' &&
      this.run('UPDATE devices SET revoked=? WHERE uid=? AND id=? AND revoked IS NULL', Date.now(), uid, id).changes, 404);
  }
  bind(uid, name, digest) {
    requireThat(this.get('SELECT count(*) AS n FROM devices WHERE uid=? AND revoked IS NULL', uid).n < 16, 409);
    const id = randomUUID();
    this.run('INSERT INTO devices VALUES(?,?,?,?,?,NULL)', id, uid, name, digest, Date.now());
    return id;
  }
  device(token) {
    if (!key(token)) return;
    const row = this.get(`SELECT d.uid,d.id AS deviceId,d.name FROM devices d JOIN users u ON u.id=d.uid
      WHERE d.digest=? AND d.revoked IS NULL AND u.active=1`, hash(token));
    if (row) this.run('UPDATE devices SET seen=? WHERE id=?', Date.now(), row.deviceId);
    return row;
  }
  connected({ uid, deviceId }) {
    return !!this.get(`SELECT 1 FROM devices d JOIN users u ON u.id=d.uid
      WHERE d.id=? AND d.uid=? AND d.revoked IS NULL AND u.active=1`, deviceId, uid);
  }

  session(req) {
    const raw = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(this.cookie + '='))?.slice(this.cookie.length + 1);
    return key(raw) ? hash(raw) : '';
  }
  identity(session) {
    return this.get(`SELECT s.uid,u.username,s.scope,s.browser,s.at,s.expires FROM sessions s JOIN users u ON u.id=s.uid
      WHERE s.digest=? AND s.expires>? AND u.active=1`, session, Date.now());
  }
  valid(session) { return !!this.identity(session); }
  label(session) {
    const info = this.identity(session);
    return info && { browser: info.browser, at: info.at };
  }
  setCookie(res, token) {
    res.setHeader('Set-Cookie', this.cookie + '=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
      (token ? lifetime : 0) + (this.origin.startsWith('https:') ? '; Secure' : ''));
  }
  logout(req, res) {
    this.run('DELETE FROM sessions WHERE digest=?', this.session(req));
    this.setCookie(res, '');
  }
  logins(session) {
    const who = this.identity(session);
    requireThat(who, 401);
    return this.sql('SELECT ok,at,browser,address,count FROM login_events WHERE uid=? ORDER BY rowid DESC').all(who.uid)
      .map(row => ({ ...row, ok: !!row.ok }));
  }
  note(uid, ok, req) {
    const at = Date.now(), address = shown(this.ip(req)), browser = browserLabel(req.headers['user-agent'] ?? '');
    const same = !ok && this.get('SELECT rowid,count FROM login_events WHERE uid=? AND ok=0 AND address=? AND at>? ORDER BY rowid DESC LIMIT 1',
      uid, address, at - 600000);
    const count = same ? same.count + 1 : 1;
    if (same) this.run('DELETE FROM login_events WHERE rowid=?', same.rowid);
    this.run('INSERT INTO login_events VALUES(?,?,?,?,?,?)', uid, Number(ok), at, browser, address, count);
    this.run('DELETE FROM login_events WHERE rowid IN (SELECT rowid FROM login_events WHERE uid=? AND ok=? ORDER BY rowid DESC LIMIT -1 OFFSET 50)', uid, Number(ok));
    return { ok, at, browser, address, count };
  }
  ip(req) {
    return canonical(String(req.headers['cf-connecting-ip'] ?? '')) || canonical(req.socket.remoteAddress) || 'unknown';
  }
  limit(req, kind, max) {
    const name = kind + ':' + network(this.ip(req)), now = Date.now();
    const prior = this.rates.get(name);
    if (prior?.until > now) {
      requireThat(++prior.count <= max, 429);
    } else {
      if (this.rates.size >= 4096) this.rates.delete(this.rates.keys().next().value);
      this.rates.set(name, { count: 1, until: now + 60000 });
    }
    return name;
  }
  async derive(value, salt) {
    requireThat(this.waiters.length < 24, 429);
    if (this.checking < 2) this.checking++;
    else await new Promise(resolve => this.waiters.push(resolve));
    try { return await passwordKey(value, salt); }
    finally {
      if (this.waiters.length) this.waiters.shift()();
      else this.checking--;
    }
  }
  async register(req, { username, password, invite }) {
    this.limit(req, 'register', 10);
    requireThat(key(invite) && text(username, 128) && typeof password === 'string' && password.length >= 12 && password.length <= 512);
    const digest = hash(invite);
    const invitation = () => this.get('SELECT reset FROM invites WHERE digest=? AND expires>?', digest, Date.now());
    requireThat(invitation());
    const salt = randomKey(), verifier = (await this.derive(password, salt)).toString('hex');
    this.write(() => {
      const item = invitation();
      requireThat(item);
      if (item.reset) {
        requireThat(this.run('UPDATE users SET salt=?,verifier=?,active=1 WHERE username=? AND id=? AND active=0',
          salt, verifier, username, item.reset).changes);
      } else {
        requireThat(/^[\p{L}\p{N}_.@-]{2,64}$/u.test(username));
        requireThat(!this.get('SELECT 1 FROM users WHERE username=?', username), 409);
        this.run('INSERT INTO users(id,username,salt,verifier) VALUES(?,?,?,?)', randomUUID(), username, salt, verifier);
      }
      this.run('DELETE FROM invites WHERE digest=?', digest);
    });
  }
  async login(req, res, body) {
    const { username, password } = body;
    requireThat(typeof username === 'string' && typeof password === 'string');
    const rate = this.limit(req, 'login', 6);
    const user = this.get('SELECT * FROM users WHERE username=? AND active=1', username);
    const proof = await this.derive(password, user?.salt ?? this.dummy);
    const valid = timingSafeEqual(proof, user ? Buffer.from(user.verifier, 'hex') : Buffer.alloc(64));
    if (!valid || !user) {
      if (user) this.write(() => this.note(user.id, false, req));
      throw new Refused(401);
    }
    const token = randomKey(), uid = user.id;
    const signin = this.write(() => {
      requireThat(this.get('SELECT 1 FROM users WHERE id=? AND active=1 AND verifier=?', uid, user.verifier), 401);
      this.run('DELETE FROM sessions WHERE digest=? OR expires<=?', this.session(req), Date.now());
      this.run('DELETE FROM sessions WHERE digest IN (SELECT digest FROM sessions WHERE uid=? ORDER BY rowid DESC LIMIT -1 OFFSET 31)', uid);
      const event = this.note(uid, true, req);
      this.run('INSERT INTO sessions VALUES(?,?,?,?,?,?)', hash(token), uid, randomUUID(), event.browser, event.at, event.at + lifetime * 1000);
      return event;
    });
    this.rates.delete(rate);
    this.setCookie(res, token);
    return { uid, signin };
  }

  // Device requests carry a private polling ticket. Only an authenticated
  // browser can approve a displayed code, and the terminal confirms the owner.
  pair(req, path, data) {
    const { name, ticket, code } = data;
    if (path === 'start') {
      this.limit(req, 'start', 12);
      requireThat(text(name, 60));
      return this.write(() => {
        this.cleanup();
        requireThat(this.get('SELECT count(*) AS n FROM pairings').n < 1024, 429);
        const ticket = randomKey(), code = shortCode(), expires = Date.now() + 300000;
        this.run('INSERT INTO pairings(ticket,code,request,name,expires) VALUES(?,?,?,?,?)',
          hash(ticket), hash(code), randomUUID(), name, expires);
        return { ticket, code, expires, interval: 3, origin: this.origin };
      });
    }
    if (path === 'review' || path === 'approve') {
      this.limit(req, 'review', 20);
      return this.write(() => {
        const user = this.identity(this.session(req));
        requireThat(user && data.scope === user.scope, 401);
        requireThat(typeof code === 'string');
        const row = this.get('SELECT request,name FROM pairings WHERE code=? AND approved IS NULL AND denied=0 AND expires>?',
          hash(code), Date.now());
        requireThat(row, 410);
        if (path === 'review') return row;
        requireThat(data.request === row.request && typeof data.approve === 'boolean');
        this.run('UPDATE pairings SET approved=?,denied=? WHERE request=?',
          data.approve ? user.uid : null, data.approve ? 0 : 1, row.request);
      });
    }
    requireThat(path === 'poll' || path === 'finish', 404);
    this.limit(req, 'poll', 180);
    requireThat(key(ticket));
    const read = () => {
      const row = this.get(`SELECT p.name,p.denied,p.approved,u.username,u.active FROM pairings p
        LEFT JOIN users u ON u.id=p.approved WHERE p.ticket=? AND p.expires>?`, hash(ticket), Date.now());
      requireThat(row && !row.denied && (!row.approved || row.active), 410);
      return row;
    };
    if (path === 'poll') {
      const row = read();
      return row.approved ? { status: 'approved', userId: row.approved, username: row.username } : { status: 'pending' };
    }
    return this.write(() => {
      const row = read();
      requireThat(row.approved && row.approved === data.userId, 409);
      const secret = randomKey();
      const deviceId = this.bind(row.approved, row.name, hash(secret));
      this.run('DELETE FROM pairings WHERE ticket=?', hash(ticket));
      return { userId: row.approved, username: row.username, name: row.name, deviceId, key: secret };
    });
  }
}
