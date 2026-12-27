import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { pairComputer, deviceStatus, readBinding, bindingFile } from '../../packages/cli/dist/remote-pair.js';
import { RemoteSession, remoteArgs } from '../../packages/cli/dist/tui/remote.js';
import { Accounts } from '../accounts.mjs';
import { randomKey, credentials } from '../auth.mjs';

async function waitFor(read) {
  for (let i = 0; i < 200; i++) {
    const result = read();
    if (result) return result;
    await delay(15);
  }
  assert.fail('Missing event');
}

async function setup(t, local = false) {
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
  t.after(() => { relay.stop(); admin.close(); rmSync(dir, { recursive: true, force: true }); });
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
  async function connect(cookie, device, share) {
    const ws = new WebSocket('ws://' + base + (cookie ? '/ui' : '/agent'), cookie ? { origin, headers: { cookie } } : {});
    const events = [];
    const send = (type, data) => ws.send(JSON.stringify({ type, ...data }));
    const last = (type) => events.findLast(e => e.type === type);
    ws.on('message', data => events.push(JSON.parse(data)));
    const closed = once(ws, 'close');
    await once(ws, 'open');
    if (device) send('pair', { key: device.key, workspace: 'same', share });
    return { ws, send, last, events, closed };
  }
  const login = username => api('login', passwords.get(username), '', 204);
  return { dir, admin, login, api, user, pair, connect, restart, database, origin };
}

test('two accounts, three devices and the same share and workspace remain independent', async t => {
  const { admin, api, user, login, pair, connect, restart } = await setup(t);
  const a = await user('alice'), b = await user('bob');
  const da = await pair(a, 'one'), db = await pair(b, 'two'), dc = await pair(a, 'three');
  const share = randomUUID();
  const ha = await connect(null, da, share), hb = await connect(null, db, share), hc = await connect(null, dc, share);
  await waitFor(() => ha.last('ready') && hb.last('ready') && hc.last('ready'));
  const va = await connect(a), vb = await connect(b);
  const list = (await waitFor(() => va.last('sessions'))).list;
  const listB = (await waitFor(() => vb.last('sessions'))).list;
  assert.deepEqual(list.map(s => s.device).sort(), ['one', 'three']);
  assert.deepEqual(listB.map(s => s.device), ['two']);
  assert.notEqual(va.last('sessions').identity.scope, vb.last('sessions').identity.scope);
  await login('alice');
  await waitFor(() => ha.last('login') && hc.last('login'));
  assert.equal(hb.last('login'), undefined);
  const scopeA = va.last('sessions').identity.scope, scopeB = vb.last('sessions').identity.scope;
  assert.equal((await api('logins', undefined, a, 200, scopeA)).logins.length, 2);
  assert.equal((await api('logins', undefined, b, 200, scopeB)).logins.length, 1);
  await api('logins', undefined, b, 401, scopeA);
  const id = list.find(s => s.device === 'one').id, other = listB[0].id;
  vb.send('watch', { host: id });
  vb.send('action', { host: id, body: { approvalId: 'approval' } });
  vb.send('history', { host: id });
  vb.send('watch', { host: other });
  await waitFor(() => hb.last('watch'));
  assert.equal(ha.last('watch'), undefined);
  assert.equal(ha.last('history'), undefined);
  assert.equal(ha.last('action'), undefined);
  vb.send('action', { host: other, body: { id: 'b' } });
  assert.equal((await waitFor(() => hb.last('action'))).body.id, 'b');
  assert.equal(ha.last('action'), undefined);
  va.send('watch', { host: id });
  const viewer = (await waitFor(() => ha.last('watch'))).viewer;
  hb.send('state', { viewer, body: 'other' });
  ha.send('state', { viewer, body: 'own' });
  await waitFor(() => va.last('state'));
  assert.deepEqual(va.events.filter(x => x.type === 'state').map(x => x.body), ['own']);
  await api('devices/revoke', { id: da.deviceId, scope: vb.last('sessions').identity.scope }, b, 404);
  await api('devices/revoke', { id: da.deviceId, scope: va.last('sessions').identity.scope }, a, 204);
  assert.equal((await ha.closed)[0], 4003);
  assert.equal((await (await connect(null, da, share)).closed)[0], 4003);
  assert.equal(hc.ws.readyState, WebSocket.OPEN);
  assert.equal(hb.ws.readyState, WebSocket.OPEN);
  await restart();
  const rb = await connect(null, db, share);
  await waitFor(() => rb.last('ready'));
  const rv = await connect(b);
  assert.equal((await waitFor(() => rv.last('sessions'))).list[0].id, other);
  admin.disable('bob');
  await api('session', undefined, b, 401);
  await api('session', undefined, a, 204);
  rv.send('watch', { host: other });
  assert.equal((await rv.closed)[0], 4001);
  assert.equal(rb.last('watch'), undefined);
});

test('migration preserves login, retires legacy pairing, and invitation/reset races are single-use', async t => {
  const { api, admin, origin, database, connect } = await setup(t);
  const username = 'maintainer', password = randomKey(), oldKey = randomKey();
  const config = await credentials(username, password, oldKey);
  const { userId } = admin.migrate(config);
  assert.throws(() => admin.migrate(config));
  assert.equal(admin.device(oldKey), undefined);
  const cookie = await api('login', { username, password }, '', 204);
  const view = await connect(cookie);
  const scope = (await waitFor(() => view.last('sessions'))).identity.scope;
  const request = await api('pair/start', { name: 'test' });
  await api('pair/review', { code: request.code, scope: 'old' }, cookie, 401);
  const { request: id } = await api('pair/review', { code: request.code, scope }, cookie);
  await api('pair/approve', { code: request.code, request: id, approve: false, scope }, cookie, 204);
  await api('pair/poll', { ticket: request.ticket }, '', 410);
  const expiring = await api('pair/start', { name: 'test' });
  admin.run('UPDATE pairings SET expires=0');
  await api('pair/finish', { userId, ticket: expiring.ticket }, '', 410);
  const code = admin.disable(username, true);
  await api('session', undefined, cookie, 401);
  const newPassword = randomKey();
  const reset = { username, password: newPassword, invite: code };
  const races = await Promise.allSettled([admin.register({headers:{},socket:{}}, reset), admin.register({headers:{},socket:{}}, reset)]);
  assert.deepEqual(races.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  await api('login', { username, password }, '', 401);
  await api('login', { username, password: newPassword }, '', 204);
  const copy = database + '.backup';
  await admin.backup(copy);
  const restored = new Accounts(copy, origin);
  assert.equal(restored.list()[0].id, userId);
  restored.close();
  assert.throws(() => new Accounts(copy, 'https://other.test'));
  const isolated = new Accounts(':memory:', origin, true);
  isolated.restore(copy);
  assert.deepEqual(isolated.list(), [{ id: userId, username, active: false, devices: [] }]);
  assert.throws(() => isolated.restore(copy));
  isolated.close();
  for (const value of [oldKey, request.ticket, request.code, code, password, newPassword, cookie.split('=')[1]])
    assert.equal(readFileSync(copy).includes(value), false);
});

test('a paired CLI stays private until enabled, scopes receipts and approvals, then unpairs', { timeout: 20000 }, async t => {
  const { api, user, connect, origin, dir } = await setup(t, true);
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = dir;
  const controller = new AbortController();
  const url = origin.replace(/^http/, 'ws') + '/agent';
  const calls = [], approvals = [];
  const terminal = new RemoteSession({
    getViewState: () => ({ workspaceId: 'qa', orgNodes: [{ agentId: 'chief' }], lastSeq: 1, tasks: [],
      pendingApprovals: [{ approvalId: 'qa-approval' }], pendingUserInputs: [] }),
    remoteTranscript: () => ({ lines: [], dividers: [] }),
  }, {
    request: async (method, params) => { calls.push(params); return { claimed: true }; },
    decideApproval: async value => approvals.push(value),
  }, async () => ({ ok: true }), url);
  t.after(() => {
    controller.abort();
    terminal.disable();
    if (previous === undefined) delete process.env.AGORA_HOME;
    else process.env.AGORA_HOME = previous;
  });
  const cookie = await user('carol');
  const browser = await connect(cookie);
  const { identity: { scope } } = await waitFor(() => browser.last('sessions'));
  let code, confirm;
  const pairing = pairComputer(url, controller.signal, step => {
    code ??= step.message.match(/\b[A-Z2-9]{4}-[A-Z2-9]{4}\b/)?.[0].replace('-', '');
    confirm = step.confirm;
  }, 'Office');
  await waitFor(() => code);
  const { request } = await api('pair/review', { scope, code }, cookie);
  await api('pair/approve', { scope, request, code, approve: true }, cookie, 204);
  await api('pair/approve', { scope, request, code, approve: true }, cookie, 410);
  await waitFor(() => confirm);
  assert.equal(readBinding(origin), undefined);
  confirm(true);
  await pairing;
  assert.equal(readBinding('https://other.test'), undefined);
  const info = await deviceStatus(url);
  assert.equal(info.username, 'carol');
  assert.equal('key' in info, false);
  assert.ok(readFileSync(bindingFile(origin)).length);
  assert.deepEqual(browser.last('sessions').list, []);
  terminal.enable();
  const id = await waitFor(() => browser.last('sessions').list[0]?.id);
  browser.send('watch', { host: id });
  await waitFor(() => browser.last('state'));
  browser.send('action', { host: id, body: { id: 'decision', approvalId: 'qa-approval', decision: 'deny' } });
  await waitFor(() => approvals.length);
  assert.match(calls[0].operatorId, /^remote:[0-9a-f]{32}$/);
  assert.ok(approvals[0].operatorId.startsWith(calls[0].operatorId + ':'));
  assert.throws(() => remoteArgs(['remote', 'unpair']));
  assert.throws(() => remoteArgs(['prefs','list','--project','api']));
  assert.throws(() => remoteArgs(['task','inspect','t1']));
  assert.throws(() => remoteArgs(['reconcile','i','--action','observe','--confirmed-stop','stopped_clean']));
  assert.throws(() => remoteArgs(['reconcile','i','--action','retry-clean']));
  const sendPrivate=async (type,key,body)=>{
    browser.send(type,{host:id,body:{id:key,...body}});
    return waitFor(()=>browser.last('result')?.body?.id===key && browser.last('result').body);
  };
  const prefs=await sendPrivate('history','prefs',{prefs:{projectId:'api',action:'list'}});
  assert.equal(prefs.ok,true);
  assert.ok(calls.some(c=>c.request?.projectId==='api' && c.operatorId===calls[0].operatorId));
  const invalid=await sendPrivate('history','global',{prefs:{projectId:'api',action:'list',global:true}});
  assert.equal(invalid.ok,false);
  const denied=await sendPrivate('action','force',{review:{intentId:'i',seen:'a'.repeat(64),action:'observe',confirmedStopEvidence:'stopped_clean'}});
  assert.equal(denied.ok,false);
  assert.ok(!calls.some(c=>c.intentId==='i'||(c.request?.global)));
  assert.ok(!calls.some(c=>c.requestId==='prefs'||c.requestId==='force'));
  await deviceStatus(url, true);
  await waitFor(() => terminal.snapshot() === 'refused');
  assert.equal(readBinding(origin), undefined);
});

test('the connection budget and session expiry are independent per owner', async t => {
  const { user, admin, pair, connect, api } = await setup(t);
  const a = await user('amy'), b = await user('ben');
  const device = await pair(a, 'A');
  const amy = await connect(a);
  await waitFor(() => amy.last('sessions'));
  const connections = await Promise.all(Array.from({ length: 23 }, () => connect(null, device, randomUUID())));
  await waitFor(() => connections.every(x => x.last('ready')));
  const extra = await connect(null, device, randomUUID());
  assert.equal((await extra.closed)[0], 1013);
  const ben = await connect(b);
  assert.deepEqual((await waitFor(() => ben.last('sessions'))).list, []);
  admin.run("UPDATE sessions SET expires=0 WHERE uid=(SELECT id FROM users WHERE username='amy')");
  await api('session', undefined, a, 401);
  assert.equal((await amy.closed)[0], 4001);
  await api('session', undefined, b, 204);
  assert.equal(ben.ws.readyState, WebSocket.OPEN);
});
