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
