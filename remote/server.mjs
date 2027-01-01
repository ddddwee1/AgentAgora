import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { auth } from './auth.mjs';
import { Accounts, Refused } from './accounts.mjs';
import { Grants, Downloads } from './grants.mjs';
import { agentApi, agentRoute } from './agent-api.mjs';

const ASSETS = [
  ['/work.js', 'work.js', 'text/javascript'],
  ['/sync.js', 'sync.js', 'text/javascript'],
  ['/composer.js', 'composer.js', 'text/javascript'],
  ['/outbox.js', 'outbox.js', 'text/javascript'],
  ['/show.js', 'show.js', 'text/javascript'],
  ['/format.js', 'format.js', 'text/javascript'],
  ['/files.js', 'files.js', 'text/javascript'],
  ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'],
  ['/markdown.js', 'markdown.js', 'text/javascript'], ['/marked.js', pathToFileURL(createRequire(import.meta.url).resolve('marked')).href, 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'], ['/mark.svg', 'mark.svg', 'image/svg+xml'],
  ['/sw.js', 'sw.js', 'text/javascript'],
];
// Strangers may only occupy pairing places. Signed-in browsers and paired terminals never compete with them.
const PLACES = 96, PAIRING_PLACES = 32;
const HOST_EVENTS = new Set(['state', 'result', 'history']);
const VIEWER_EVENTS = new Set(['watch', 'action', 'history']);

function send(socket, object) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 2 ** 20) return socket.close(1013, 'Slow connection');
  const frame = JSON.stringify(object);
  // Nothing else gets through while a large frame is on its way. The browser must not take that silence for a dead link.
  if (frame.length > 64_000) socket.send('{"type":"beat","bytes":' + frame.length + '}');
  socket.send(frame);
}

export function createRelay({ origin, config, database, sessionFile, releaseId, pairingMs = 6000, beatMs = 6000, pingMs = 15000 }) {
  const site = new URL(origin);
  if (site.origin !== origin || (site.protocol !== 'https:' && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin))) {
    throw new Error('AGORA_ORIGIN must be an HTTPS origin (or a loopback test server)');
  }
  const multi = !!database;
  const users = multi ? new Accounts(database, origin) : auth(config, site.protocol === 'https:', sessionFile, origin);
  const identity = session => multi ? users.identity(session) : users.valid(session) ? { uid: 'single' } : undefined;
  const connected = host => !!host && (!multi || users.connected(host));
  // No transcripts, pending command queues, shell, or daemon ports on the relay.
  const hosts = new Map(), viewers = new Map(), pairing = new Set();
  const grants = multi ? new Grants(users, hosts, send) : undefined;
  const downloads = new Downloads(users, hosts, connected, send);
  const full = uid => hosts.size + viewers.size >= PLACES ||
    (multi && [...hosts.values(), ...viewers.values()].filter(client => client.uid === uid).length >= 24);
  const base = new URL('./public/', import.meta.url);
  const publicFiles = new Map(ASSETS.map(([route, name, type]) => [route, { type: type + '; charset=utf-8', body: readFileSync(new URL(name, base)) }]));
  const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  const fingerprint = createHash('sha256');
  for (const file of publicFiles.values()) fingerprint.update(file.body);
  const web = fingerprint.digest('hex');
  const release = { version, web, build: releaseId || web };
  const index = publicFiles.get('/');
  index.body = Buffer.from(index.body.toString().replace('__AGORA_WEB__', web));
  const securityHeaders = [
    ['Cache-Control', 'no-store'],
    ['X-Content-Type-Options', 'nosniff'],
    ['Content-Security-Policy', `default-src 'self'; connect-src 'self' ${origin.replace(/^http/, 'ws')}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'`],
    ['Referrer-Policy', 'no-referrer'],
  ];
  let stopped = false;
  const announce = (uid) => {
    if (stopped) return;
    const list = Array.from(hosts).filter(([, h]) => h.uid === uid && connected(h))
      .map(([id, h]) => ({ id, workspace: h.workspace, since: h.since, restarting: !!h.restarting,
        ...(multi && { device: h.name, ...(h.external && { external: true }) }) }));
    for (const view of viewers.values()) {
      if (view.uid !== uid || !users.valid(view.session)) continue;
      send(view.ws, { type: 'sessions', list, release, ...(multi && { identity: view.identity }) });
    }
  };
  const remove = (id, host) => {
    if (hosts.get(id) !== host) return;
    grants?.disconnect(host);
    downloads.disconnect(host);
    clearTimeout(host.timer);
    hosts.delete(id);
    for (const v of viewers.values()) if (v.host === id) v.host = null;
    announce(host.uid);
  };
  const revoke = () => {
    grants?.review();
    downloads.review();
    for (const viewer of viewers.values()) if (!users.valid(viewer.session)) viewer.ws.close(4001, 'Sign in again');
    for (const [id, host] of hosts) if (!connected(host)) {
      remove(id, host);
      host.ws.close(4003, 'Pairing revoked');
    }
  };
  const disconnectView = (view) => {
    downloads.disconnect(view);
    const host = hosts.get(view.host);
    if (!stopped && host?.uid === view.uid && connected(host)) send(host.ws, { type: 'leave', viewer: view.id });
    view.host = null;
  };
  function wireSocket(ws, { maxRate, maxBytes, onMessage, onClose }) {
    let count = 0, start = Date.now();
    ws.on('error', () => ws.terminate());
    ws.on('close', onClose);
    ws.on('message', (data, binary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (binary || (maxBytes && data.length > maxBytes)) return ws.close(1009);
      const now = Date.now();
      if (now - start > 1000) {
        count = 0;
        start = now;
      }
      if (++count > maxRate) return ws.close(1008);
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return ws.close(1007);
      }
      if (typeof msg?.type !== 'string') return ws.close(1008);
      if (msg.type === 'beat') return send(ws, { type: 'beat' });
      if (stopped) return;
      try { onMessage(msg); } catch { ws.close(1011, 'Service unavailable'); }
    });
  }
  function attachDevice(ws) {
    let id = randomUUID();
    // The newest caller always gets a place. A real terminal pairs within one round trip.
    for (const oldest of pairing) {
      if (pairing.size < PAIRING_PLACES) break;
      pairing.delete(oldest);
      oldest.terminate();
    }
    pairing.add(ws);
    // Only a refused key is final. Silence can be a slow link, so let that terminal retry.
    const timer = setTimeout(() => ws.terminate(), pairingMs);
    wireSocket(ws, {
      maxRate: 250,
      onClose() {
        clearTimeout(timer);
        pairing.delete(ws);
        const host = hosts.get(id);
        if (stopped || host?.ws !== ws) return;
        const expire = () => remove(id, host);
        // Only an explicit handoff can hold the slot. Never queue browser commands.
        if (host.restarting) host.timer = setTimeout(expire, 45000).unref();
        else expire();
      },
      onMessage(msg) {
        const host = hosts.get(id);
        if (host) {
          if (host.ws !== ws) return;
          if (!connected(host)) return ws.close(4003);
          if (msg.type === 'restarting') {
            host.restarting = true;
            grants?.disconnect(host);
            downloads.disconnect(host);
            announce(host.uid);
          } else if (msg.type==='fileOffer') {
            downloads.offer(id,host,viewers.get(msg.viewer),msg.body);
          } else if (msg.type==='fileData') {
            downloads.receive(host,msg.viewer,msg.body);
          } else if (msg.type === 'externalResult') {
            grants?.receive(host, msg);
          } else if (HOST_EVENTS.has(msg.type)) {
            const target = viewers.get(msg.viewer);
            if (target?.uid === host.uid && target.host === id && users.valid(target.session)) send(target.ws, { type: msg.type, host: id, body: msg.body });
          }
          return;
        }
        const owner = msg.type === 'pair' && users.device(msg.key);
        if (!owner || typeof msg.workspace !== 'string' || !msg.workspace || msg.workspace.length > 180) {
          return ws.close(4003, 'Pairing refused');
        }
        const principal = multi ? owner : { uid: 'single' };
        const { uid, deviceId } = principal;
        if (msg.share !== undefined && (typeof msg.share !== 'string' || !/^[0-9a-f-]{36}$/.test(msg.share)))
          return ws.close(4003);
        const share = msg.share ?? id;
        // Stable across relay restarts. Clients cannot choose the owner or device namespace.
        const next = multi ? createHash('sha256').update(JSON.stringify([uid, deviceId, share])).digest('hex') : share;
        const prior = hosts.get(next);
        if (prior && (prior.uid !== uid || prior.deviceId !== deviceId || prior.workspace !== msg.workspace)) return ws.close(4003);
        if (!prior && full(uid)) return ws.close(1013, 'No free place');
        clearTimeout(timer);
        clearTimeout(prior?.timer);
        pairing.delete(ws);
        id = next;
        if (prior) {
          grants?.disconnect(prior);
          downloads.disconnect(prior);
        }
        hosts.set(id, { ...principal, ws, workspace: msg.workspace, external: multi && msg.external === true, since: prior?.since ?? Date.now() });
        // The terminal changed its network. Its old connection may look alive here for a long time.
        prior?.ws.close(4009, 'Replaced');
        send(ws, { type: 'ready', ...(multi && { userId: uid, deviceId }) });
        send(ws, { type: 'beat' });
        for (const v of viewers.values()) {
          if (v.uid === uid && v.host === id && users.valid(v.session))
            send(ws, { type: 'watch', viewer: v.id, body: { agent: v.agent, updates: v.updates, rows: v.rows } });
        }
        announce(uid);
      },
    });
  }
  function attachViewer(ws, session) {
    const who = identity(session);
    if (!who || full(who.uid)) return ws.close(who ? 1013 : 4001);
    const { uid, username, scope } = who;
    const id = randomUUID(), view = { id, session, ws, uid, identity: { username, scope }, host: null };
    wireSocket(ws, {
      maxRate: 32, maxBytes: 32768,
      onClose() {
        disconnectView(view);
        viewers.delete(id);
      },
      onMessage(msg) {
        if (!users.valid(session)) return ws.close(4001);
        if (msg.type === 'watch') {
          disconnectView(view);
          if (hosts.get(msg.host)?.uid === uid) {
            view.host = msg.host;
            view.updates = msg.body?.updates === true;
            view.rows = msg.body?.rows === true;
            view.agent = typeof msg.body?.agent === 'string' ? msg.body.agent : undefined;
          }
        }
        const host = hosts.get(view.host);
        if (host?.uid !== uid || !connected(host) || msg.host !== view.host || !VIEWER_EVENTS.has(msg.type)) return;
        if (host.restarting) {
          if (msg.type === 'action') send(ws, { type: 'result', host: view.host, body: { id: msg.body?.id, ok: false, undelivered: true, message: '正在重启，操作未发送' } });
          return;
        }
        // The computer records which browser acted. A session from before this version has no name.
        const device = users.label(session)?.browser;
        send(host.ws, { type: msg.type, viewer: id, body: msg.body, ...(device && { device }) });
      },
    });
    viewers.set(id, view);
    announce(uid);
  }

  async function handle(req, res) {
    const json = body => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(body));
    };
    const reply = (status) => res.writeHead(status).end();
    for (const [k, v] of securityHeaders) res.setHeader(k, v);
    if (req.url === '/health') return reply(204);
    if (req.method==='GET' && req.url.startsWith('/api/download/'))
      return downloads.open(req.url.slice('/api/download/'.length),req,res);
    if (grants && agentRoute(req.url.split('?')[0])) return agentApi(req, res, json, grants, origin, version);
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (grants && req.url === '/api/grants') return json(grants.manage(req, 'list'));
      if (req.url === '/api/version') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(release));
      }
      if (req.url === '/api/session') return reply(users.valid(users.session(req)) ? 204 : 401);
      if (req.url === '/api/features') return json({ multi });
      if (req.url === '/api/devices' && multi) {
        const user = identity(users.session(req));
        if (!user || req.headers['x-agora-scope'] !== user.scope) return reply(401);
        return json({ devices: users.devices(user.uid) });
      }
      if (req.url === '/api/logins') {
        const session = users.session(req);
        const user = identity(session);
        if (!user || (multi && req.headers['x-agora-scope'] !== user.scope)) return reply(401);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(JSON.stringify({ logins: users.logins(session), current: users.label(session) ?? null }));
      }
      const file = publicFiles.get(req.url);
      if (!file) return reply(404);
      res.setHeader('Content-Type', file.type);
      return res.end(file.body);
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') return reply(403);
    if (req.url === '/api/logout') {
      try { users.logout(req, res); } catch { return reply(503); }
      revoke();
      return reply(204);
    }
    let data = '';
    req.setEncoding('utf8');
    for await (const part of req) {
      data += part;
      if (data.length > 4096) return reply(413);
    }
    let body;
    try { body = JSON.parse(data); } catch { return reply(400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400);
    if (req.url === '/api/login') {
      const result = await users.login(req, res, body);
      if (!multi && result !== 204) return reply(result);
      const { uid, signin } = multi ? result : { uid: 'single', signin: users.lastSignin() };
      revoke();
      for (const host of hosts.values()) if (host.uid === uid) send(host.ws, { type: 'login', body: signin });
      return reply(204);
    }
    if (!multi) return reply(404);
    if (req.url === '/api/grants/create') return json(grants.manage(req, 'create', body));
    if (req.url === '/api/grants/revoke') {
      grants.manage(req, 'revoke', body);
      return reply(204);
    }
    if (req.url === '/api/register') {
      await users.register(req, body);
      return reply(204);
    }
    if (req.url.startsWith('/api/pair/')) {
      const result = users.pair(req, req.url.slice('/api/pair/'.length), body);
      return result ? json(result) : reply(204);
    }
    if (req.url === '/api/devices/revoke') {
      const user = identity(users.session(req));
      if (!user || body.scope !== user.scope) return reply(401);
      users.revoke(user.uid, body.id);
      revoke();
      return reply(204);
    }
    if (req.url === '/api/device/status' || req.url === '/api/device/unpair') {
      const device = users.device(body.key);
      if (!device) return reply(401);
      if (req.url.endsWith('/unpair')) {
        users.revoke(device.uid, device.deviceId);
        revoke();
        return reply(204);
      }
      return json({ userId: device.uid, deviceId: device.deviceId, name: device.name });
    }
    return reply(404);
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(error instanceof Refused ? error.status : 503);
      res.end();
    });
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    // Node leaves an upgraded socket without an error listener. A client that hangs up early must not end the process.
    socket.on('error', () => socket.destroy());
    const device = req.url === '/agent', session = users.session(req);
    let who;
    try { who = device ? undefined : identity(session); } catch { return socket.destroy(); }
    const blocked = device ? req.headers.origin !== undefined
      : req.url !== '/ui' || req.headers.origin !== origin || !who || full(who.uid);
    if (blocked) {
      socket.once('finish', () => socket.destroy());
      return socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      // A browser receives whole workspaces, a terminal only short requests.
      Object.assign(ws, { raw: socket, patience: device ? 0 : 1 });
      if (device) attachDevice(ws);
      else try { attachViewer(ws, session); } catch { ws.close(1011); }
    });
  });
  const review = multi && setInterval(() => {
    try { revoke(); } catch { for (const ws of sockets.clients) ws.close(1011); }
  }, 1000).unref();
  const ping = setInterval(() => {
    if (!multi) revoke();
    for (const ws of sockets.clients) {
      // The answer to a ping waits behind a large frame on a slow link. Whatever arrives shows that the link works.
      const read = ws.raw.bytesRead;
      ws.silent = read === ws.read ? ws.silent + 1 : 0;
      ws.read = read;
      if (ws.silent > ws.patience) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, pingMs).unref();
  // A dead path closes nothing at either end. Both ends notice it because these stop arriving.
  const beat = setInterval(() => {
    // Behind a backlog it would come late and say nothing.
    for (const ws of sockets.clients) if (ws.bufferedAmount < 64_000) send(ws, { type: 'beat' });
  }, beatMs).unref();
  server.on('close', () => {
    stopped = true;
    downloads.disconnect();
    grants?.close();
    clearInterval(ping); clearInterval(beat); clearInterval(review);
    if (multi) users.close();
  });
  return {
    server,
    stop() {
      stopped = true;
      downloads.disconnect();
      grants?.close();
      clearInterval(review);
      clearInterval(ping);
      clearInterval(beat);
      for (const host of hosts.values()) clearTimeout(host.timer);
      for (const ws of sockets.clients) ws.terminate();
      server.closeAllConnections();
      server.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const relay = createRelay({
    origin: process.env.AGORA_ORIGIN, database: process.env.AGORA_ACCOUNTS,
    config: process.env.AGORA_ACCOUNTS ? undefined : JSON.parse(readFileSync(process.env.AGORA_AUTH, 'utf8')),
    sessionFile: process.env.AGORA_SESSIONS, releaseId: process.env.AGORA_RELEASE_ID,
  });
  relay.server.listen(Number(process.env.PORT || 12212), process.env.AGORA_BIND || '127.0.0.1');
  process.once('SIGTERM', relay.stop);
  process.once('SIGINT', relay.stop);
}
