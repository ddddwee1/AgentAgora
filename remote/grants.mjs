import { createHash, randomUUID } from 'node:crypto';
import { Refused } from './accounts.mjs';
import { randomKey } from './auth.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const info = ({ id, name, share, host, write, expires, used }) =>
  ({ id, name, share, workspace: host.workspace, device: host.name, write, expires, used });

// A grant lives only as long as this exact terminal connection and the browser
// login that approved it. Neither the device key nor the cookie grants API access.
export class Grants {
  constructor(users, hosts, send) {
    this.users = users;
    this.hosts = hosts;
    this.send = send;
    this.entries = new Map();
    this.pending = new Map();
  }

  manage(req, action, body) {
    const session = this.users.session(req);
    const user = this.users.identity(session);
    if (!user || user.scope !== (body ? body.scope : req.headers['x-agora-scope'])) throw new Refused(401);
    this.review();
    const own = [...this.entries.values()].filter(g => g.uid === user.uid);
    if (action === 'list') return { grants: own.map(info) };
    if (action === 'revoke') {
      const grant = own.find(g => g.id === body.id);
      if (!grant) throw new Refused(404);
      this.drop(grant);
      return;
    }
    if (action !== 'create') throw new Refused(404);
    this.users.limit(req, 'grant', 20);
    const { share, name, write = false, hours = 1 } = body;
    const host = this.hosts.get(share);
    if (!host || host.uid !== user.uid || !this.users.connected(host)) throw new Refused(404);
    if (!host.external || host.restarting || host.ws.readyState !== 1) throw new Refused(409);
    if (typeof name !== 'string' || !name.trim() || name.length > 48 || /[\p{Cc}\p{Cf}]/u.test(name) ||
        typeof write !== 'boolean' || ![1, 8].includes(hours)) throw new Refused(400);
    if (own.length >= 16) throw new Refused(429);
    const token = 'agora_' + randomKey();
    const grant = { id: randomUUID(), uid: user.uid, session, hash: digest(token), name: name.trim(), share, host, write,
      expires: Math.min(user.expires, Date.now() + hours * 3600000), used: null };
    this.entries.set(grant.hash, grant);
    return { ...info(grant), token };
  }

  valid(g) {
    return this.entries.get(g.hash) === g && g.expires > Date.now() && this.hosts.get(g.share) === g.host &&
      !g.host.restarting && g.host.ws.readyState === 1 && this.users.valid(g.session) && this.users.connected(g.host);
  }

  authorize(req) {
    const token = /^Bearer (agora_[\w-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    const grant = token && this.entries.get(digest(token));
    if (!grant || !this.valid(grant)) {
      this.users.limit(req, 'invalid-grant', 60);
      throw new Refused(401);
    }
    const now = Date.now();
    if (!grant.until || grant.until <= now) Object.assign(grant, { until: now + 60000, calls: 0, sends: 0 });
    if (++grant.calls > 120) throw new Refused(429);
    grant.used = now;
    return grant;
  }

  drop(g) {
    this.entries.delete(g.hash);
    for (const p of this.pending.values()) if (p.grant === g) p.finish(401);
  }

  review() {
    for (const g of this.entries.values()) if (!this.valid(g)) this.drop(g);
  }

  disconnect(host) {
    for (const g of this.entries.values()) if (g.host === host) this.drop(g);
  }

  close() {
    for (const g of this.entries.values()) this.drop(g);
  }

  // Only one small, typed request crosses the user's existing outgoing
  // connection. Never subscribe the API client to a browser's workspace feed.
  call(grant, method, params, res) {
    if (!this.valid(grant)) throw new Refused(401);
    if (method === 'send') {
      if (!grant.write) throw new Refused(403);
      if (++grant.sends > 10) throw new Refused(429);
    }
    const { host } = grant;
    if (this.pending.size >= 64 || [...this.pending.values()].filter(p => p.grant.host === host).length >= 8)
      throw new Refused(429);
    if (res.destroyed || host.ws.bufferedAmount > 512000) throw new Refused(503);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (status, result) => {
        this.pending.delete(id);
        clearTimeout(timer);
        res.off('close', closed);
        if (status !== 200) return reject(new Refused(status));
        if (method === 'sessions') {
          resolve({ sessions: [{ id: grant.share, workspace: host.workspace, device: host.name,
            since: host.since, agents: result.agents }] });
        } else resolve(result);
      };
      const closed = () => finish(503);
      const timer = setTimeout(() => finish(504), 10000).unref();
      res.once('close', closed);
      this.pending.set(id, { grant, finish });
      try { this.send(host.ws, { type: 'external', id, grant: grant.id, method, params }); }
      catch { finish(503); }
    });
  }

  receive(host, { id, status, result }) {
    const call = this.pending.get(id);
    if (!call || call.grant.host !== host) return;
    if (!this.valid(call.grant)) return call.finish(401);
    if (status === 200 && result && typeof result === 'object') return call.finish(200, result);
    call.finish([400, 404, 409, 429, 503].includes(status) ? status : 502);
  }
}

const raster = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const component = name => encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));

// Browser downloads are independent of external Agent grants. A single-use
// ticket is tied to a login and a live viewer. No file is persisted here.
export class Downloads {
  constructor(users, hosts, connected, send) {
    this.users = users;
    this.hosts = hosts;
    this.connected = connected;
    this.send = send;
    this.items = new Map();
  }

  valid({ view, host, id }) {
    return (
      view.ws.readyState === 1 &&
      host.ws.readyState === 1 &&
      view.host === id &&
      this.hosts.get(id) === host &&
      !host.restarting &&
      this.connected(host) &&
      this.users.valid(view.session) &&
      view.uid === host.uid
    );
  }
  touch(item) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.close(item, item.res && '文件传输超时，请重试'), 45000).unref();
  }
  close(item, message) {
    if (!this.items.delete(item.ticket)) return;
    clearTimeout(item.timer);
    const { res, view, host, key } = item;
    if (res && !res.writableEnded) res.destroy();
    this.send(host.ws, { type: 'fileStop', viewer: view.id, body: { key } });
    if (message && view.host === item.id) this.send(view.ws, { type: 'fileError', host: item.id, body: { message } });
  }
  disconnect(client) {
    for (const item of this.items.values()) if (!client || item.host === client || item.view === client) this.close(item);
  }
  review() {
    for (const item of this.items.values()) if (!this.valid(item)) this.close(item);
  }

  offer(id, host, view, body) {
    const item = { id, host, view, key: body?.key, ticket: randomUUID(), size: body?.size, received: 0 };
    if (!view || !this.valid(item) || typeof item.key !== 'string' || !/^[0-9a-f-]{36}$/.test(item.key)) return;
    const { name, size, mime, zip } = body;
    const ok =
      typeof name === 'string' &&
      name.length <= 300 &&
      !/[/\\\p{Cc}\p{Cf}]/u.test(name) &&
      (zip === true ? size === null && !mime : Number.isSafeInteger(size) && size >= 0 && (!mime || raster.has(mime)));
    if (!ok || this.items.size >= 96 || [...this.items.values()].some(x => x.key === item.key && x.host === host)) {
      this.send(host.ws, { type: 'fileStop', viewer: view.id, body: { key: item.key } });
      return this.send(view.ws, {
        type: 'result',
        host: id,
        body: { id: body.id, ok: false, message: '暂时不能下载，请稍后再试' },
      });
    }
    item.name = name;
    item.mime = mime;
    item.zip = zip === true;
    this.items.set(item.ticket, item);
    this.touch(item);
    this.send(view.ws, {
      type: 'result',
      host: id,
      body: {
        id: body.id,
        ok: true,
        files: {
          ...body.files,
          ticket: item.ticket,
          mime,
          name,
          zip: item.zip,
        },
      },
    });
  }

  open(ticket, req, res) {
    const item = this.items.get(ticket);
    if (!item || item.res || this.users.session(req) !== item.view.session || !this.valid(item))
      return res.writeHead(404).end();
    item.res = res;
    res.once('close', () => this.close(item));
    res.once('error', () => this.close(item));
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Content-Type', item.mime || (item.zip ? 'application/zip' : 'application/octet-stream'));
    res.setHeader('Content-Disposition', (item.mime ? 'inline' : 'attachment') + "; filename*=UTF-8''" + component(item.name));
    if (item.size !== null) res.setHeader('Content-Length', item.size);
    if (item.size === 0) return res.end();
    this.pull(item);
  }

  pull(item) {
    if (!this.items.has(item.ticket)) return;
    if (!this.valid(item) || item.res.destroyed) return this.close(item);
    item.waiting = true;
    this.touch(item);
    this.send(item.host.ws, { type: 'filePull', viewer: item.view.id, body: { key: item.key } });
  }
  receive(host, viewer, body) {
    const item = [...this.items.values()].find(t => t.host === host && t.view.id === viewer && t.key === body?.key);
    if (!item?.waiting || !item.res) return;
    if (!this.valid(item)) return this.close(item);
    item.waiting = false;
    const { res, size } = item;
    if (body.done && (size === null || size === item.received)) {
      res.end();
      return this.close(item);
    }
    if (!body.data || typeof body.data !== 'string' || body.data.length > 262144)
      return this.close(item, '下载中断，文件可能已变化或目录过大');
    const bytes = Buffer.from(body.data, 'base64');
    item.received += bytes.length;
    if (!bytes.length || (size !== null && item.received > size)) return this.close(item, '文件大小已变化，请刷新');
    if (item.received === size) {
      res.end(bytes);
      return this.close(item);
    }
    if (res.write(bytes)) this.pull(item);
    else res.once('drain', () => this.pull(item));
  }
}
