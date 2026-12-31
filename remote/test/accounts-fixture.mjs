import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { Accounts } from '../accounts.mjs';
import { randomKey } from '../auth.mjs';

export async function waitFor(read) {
  for (let i = 0; i < 200; i++) {
    const result = read();
    if (result) return result;
    await delay(15);
  }
  assert.fail('Missing event');
}

export async function setup(t, local = false) {
  const dir = mkdtempSync(join(tmpdir(), 'agora-accounts-'));
  const database = join(dir, 'accounts.sqlite');
  let port = 0;
  if (local) {
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    port = probe.address().port;
    probe.close();
    await once(probe, 'close');
  }
  const origin = local ? 'http://127.0.0.1:' + port : 'https://example.test';
  const admin = new Accounts(database, origin, true);
  let relay, base;
  async function restart() {
    if (relay) {
      const closed = once(relay.server, 'close');
      relay.stop();
      await closed;
    }
    relay = createRelay({ origin, database });
    relay.server.listen(port, '127.0.0.1');
    await once(relay.server, 'listening');
    base = '127.0.0.1:' + relay.server.address().port;
  }
  await restart();
  t.onTestFinished(() => { relay.stop(); admin.close(); rmSync(dir, { recursive: true, force: true }); });
  async function api(path, body, cookie = '', status = 200, scope = '') {
    const res = await fetch('http://' + base + '/api/' + path, { method: body ? 'POST' : 'GET',
      headers: { origin, cookie, 'x-agora-scope': scope, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, status, path);
    if (status === 204) return res.headers.get('set-cookie')?.split(';')[0];
    if (status === 200) return res.json();
  }
  const passwords = new Map();
  async function user(username) {
    const invite = admin.invite();
    const creds = { username, password: randomKey() };
    passwords.set(username, creds);
    await api('register', { ...creds, invite }, '', 204);
    await api('register', { ...creds, invite }, '', 400);
    return api('login', creds, '', 204);
  }
  const scopes = new Map();
  async function pair(cookie, name) {
    if (!scopes.has(cookie)) {
      const view = await connect(cookie);
      scopes.set(cookie, (await waitFor(() => view.last('sessions'))).identity.scope);
      view.ws.close();
    }
    const scope = scopes.get(cookie);
    const { code, ticket } = await api('pair/start', { name });
    assert.equal((await api('pair/poll', { ticket })).status, 'pending');
    const review = await api('pair/review', { code, scope }, cookie);
    assert.equal(review.name, name);
    await api('pair/approve', { code, scope, approve: true, request: review.request }, cookie, 204);
    const { userId } = await api('pair/poll', { ticket });
    const result = await api('pair/finish', { ticket, userId });
    await api('pair/finish', { ticket, userId }, '', 410);
    return result;
  }
  async function connect(cookie, device, share, external = false) {
    const ws = new WebSocket('ws://' + base + (cookie ? '/ui' : '/agent'), cookie ? { origin, headers: { cookie } } : {});
    const events = [];
    const send = (type, data) => ws.send(JSON.stringify({ type, ...data }));
    const last = (type) => events.findLast(e => e.type === type);
    ws.on('message', data => events.push(JSON.parse(data)));
    const closed = once(ws, 'close');
    await once(ws, 'open');
    if (device) send('pair', { key: device.key, workspace: 'same', share, external });
    return { ws, send, last, events, closed };
  }
  const login = username => api('login', passwords.get(username), '', 204);
  return { dir, admin, login, api, user, pair, connect, restart, database, origin };
}
