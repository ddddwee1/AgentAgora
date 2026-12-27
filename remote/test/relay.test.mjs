import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { credentials, randomKey } from '../auth.mjs';
import { stateReceiver } from '../public/sync.js';
import { RemoteSession, remoteArgs } from '../../packages/cli/dist/tui/remote.js';
import { WorkspaceStateStore } from '../../packages/core/dist/index.js';

async function waitFor(read) {
  for (let i = 0; i < 160; i++) {
    const result = read();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Expected a relay event');
}

test('remote commands remain scoped to one foreground workspace', () => {
  assert.deepEqual(remoteArgs(['model', 'list']), ['model', 'list']);
  assert.throws(() => remoteArgs(['daemon', 'stop']));
  assert.throws(() => remoteArgs(['auto', '--workspace', 'other']));
  assert.throws(() => remoteArgs(['project', 'add', 'docs', '/tmp']));
  assert.throws(() => remoteArgs(['status', '--socket', 'new']));
});

test('strangers cannot stop the relay or take the places of its owner', { timeout: 30000 }, async (t) => {
  const device = randomKey(), username = randomKey(), password = randomKey();
  const origin = 'https://example.test';
  const relay = createRelay({ origin, config: await credentials(username, password, device), pairingMs: 400 });
  t.after(() => relay.stop());
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const base = '127.0.0.1:' + relay.server.address().port;
  const login = (body, address) => fetch('http://' + base + '/api/login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': address }, body: JSON.stringify(body),
  });
  const open = (path, headers) => new Promise((resolve) => {
    const ws = new WebSocket('ws://' + base + path, { headers });
    ws.gone = once(ws, 'close');
    ws.once('open', () => resolve(ws));
    ws.once('error', () => resolve());
  });

  // Refused upgrades from clients that hang up before reading the answer.
  for (let n = 0; n < 200; n++) {
    await new Promise((done) => {
      const socket = connect(relay.server.address().port, '127.0.0.1', () => {
        socket.write('GET /anything HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
        socket.resetAndDestroy();
      });
      socket.on('error', () => {}).on('close', done);
    });
  }
  assert.equal((await fetch('http://' + base + '/health')).status, 204);

  // Thousands of empty logins must not close the door for the correct one.
  for (let n = 0; n < 2100; n += 100) {
    const replies = await Promise.all(Array.from({ length: 100 }, (_, i) => login({}, `203.0.${(n + i) >> 8}.${(n + i) & 255}`)));
    assert.ok(replies.every((r) => r.status === 400));
  }
  const cookie = (await login({ username, password }, '198.51.100.1')).headers.get('set-cookie').split(';')[0];
  // Addresses from one IPv6 network share a single allowance.
  for (let n = 1; n <= 7; n++)
    assert.equal((await login({ username, password: randomKey() }, `2001:db8:0:${n}::1`)).status, n <= 6 ? 401 : 429);
  // The owner waits behind other people's wrong guesses instead of being refused.
  const guesses = Array.from({ length: 8 }, (_, n) => login({ username, password: randomKey() }, `2001:db8:${n + 1}::1`));
  await delay(50);
  assert.equal((await login({ username, password }, '2001:db8:20::1')).status, 204);
  assert.ok((await Promise.all(guesses)).every((r) => r.status === 401));

  // Unpaired sockets only compete with each other.
  const crowd = (await Promise.all(Array.from({ length: 120 }, () => open('/agent')))).filter(Boolean);
  assert.ok(await open('/ui', { origin, cookie }));
  const terminal = await open('/agent');
  const ready = once(terminal, 'message');
  terminal.send(JSON.stringify({ type: 'pair', workspace: 'mine', key: device }));
  assert.deepEqual(JSON.parse((await ready)[0]), { type: 'ready' });
  // A silent socket is dropped without 4003, which a terminal treats as a refused key.
  for (const ws of crowd) assert.notEqual((await ws.gone)[0], 4003);
  await delay(100);
  assert.equal(terminal.readyState, WebSocket.OPEN);
  const wrong = await open('/agent');
  wrong.send(JSON.stringify({ type: 'pair', workspace: 'mine', key: randomKey() }));
  assert.equal((await wrong.gone)[0], 4003);
});

// A path between two ends that can go dead: both sockets stay open and nothing passes.
async function path(port) {
  const pairs = new Set(), connections = new Set();
  let dead = false;
  const link = {
    get dead() { return dead; },
    // A changed network: what was open on the old path carries nothing again, also what is still on its way.
    set dead(value) { dead = value; if (value) for (const connection of connections) connection.cut = true; },
    port: 0,
    close() { server.close(); for (const socket of pairs) socket.destroy(); },
  };
  const server = createServer((near) => {
    const far = connect(port, '127.0.0.1');
    const connection = { cut: dead };
    connections.add(connection);
    for (const [from, to] of [[near, far], [far, near]]) {
      pairs.add(from);
      from.on('error', () => {});
      from.on('data', (data) => { if (!connection.cut) to.write(data); });
      from.on('close', () => { pairs.delete(from); if (!connection.cut) to.destroy(); });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  link.port = server.address().port;
  return link;
}

test('a request runs once and is answered, although the terminal and the browser both lose their connection', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agora-link-'));
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = home;
  const device = randomKey(), password = randomKey(), origin = 'https://example.test';
  writeFileSync(join(home, 'remote.key'), device, { mode: 0o600 });
  const relay = createRelay({ origin, config: await credentials('owner', password, device), beatMs: 100 });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const { port } = relay.server.address();
  const laptop = await path(port);
  const journal = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
  const ran = [];
  let finish, started = 0;
  const host = new RemoteSession({
    getViewState: () => ({ workspaceId: 'one', orgNodes: [{ agentId: 'chief' }], lastSeq: 1, pendingApprovals: [], tasks: [] }),
    remoteTranscript: () => ({ lines: ['hello', 'x'.repeat(70_000)], dividers: [] }),
  }, { request: async (_, params) => journal.remoteReceipt('user:remote', params) }, async (args) => {
    ran.push(args.at(-1));
    await new Promise((resolve) => { finish = resolve; });
    return { ok: true, message: 'finished' };
  }, 'ws://127.0.0.1:' + laptop.port + '/agent', undefined, 600, async () => { started++; });
  t.after(() => {
    host.disable();
    relay.stop();
    laptop.close();
    journal.close();
    if (previous) process.env.AGORA_HOME = previous;
    else delete process.env.AGORA_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  const login = await fetch('http://127.0.0.1:' + port + '/api/login', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  host.enable();
  await waitFor(() => host.snapshot() === 'online');

  const open = async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ui', { origin, headers: { cookie } });
    const frames = [];
    ws.on('message', (data) => frames.push(JSON.parse(data)));
    const seen = (type, test = () => true) => frames.filter((frame) => frame.type === type && test(frame.body ?? frame));
    const [first] = await waitFor(() => { const lists = seen('sessions'); return lists.length && lists; });
    const id = first.list[0].id;
    const say = (type, body) => ws.send(JSON.stringify({ type, host: id, body }));
    say('watch', { updates: true });
    return { ws, id, say, seen, frames, result: (request) => seen('result', (body) => body.id === request).map((frame) => frame.body) };
  };
  const phone = await open();
  await waitFor(() => phone.seen('state').length);
  phone.ws.send('{"type":"beat"}');
  await waitFor(() => phone.seen('beat').length > 2);
  // On a slow link nothing else arrives for a while, and the browser has to know why.
  const large = phone.frames.findIndex((frame) => frame.type === 'state');
  assert.ok(phone.frames[large - 1].type === 'beat' && phone.frames[large - 1].bytes > 70_000);

  // The laptop changes its network. The relay still holds the old connection, and the request goes there.
  laptop.dead = true;
  const lost = { id: 'request-1', ack: true, agent: 'chief', args: ['auto', 'first'], verbatim: true };
  phone.say('action', lost);
  await waitFor(() => host.snapshot() === 'retrying');
  laptop.dead = false;
  const before = Date.now(), states = phone.seen('state').length;
  await waitFor(() => host.snapshot() === 'online');
  assert.ok(Date.now() - before < 3000, 'the relay must not keep the place for a dead connection');
  await waitFor(() => phone.seen('state').length > states);
  assert.equal(phone.seen('sessions').at(-1).list[0].id, phone.id);
  assert.deepEqual(ran, []);
  assert.deepEqual(phone.result('request-1'), []);

  phone.say('action', lost);
  await waitFor(() => phone.result('request-1').some((body) => body.accepted));
  await waitFor(() => ran.length === 1);
  // Now the phone changes its network while the work goes on, and asks again.
  phone.ws.terminate();
  const back = await open();
  back.say('action', lost);
  await waitFor(() => back.result('request-1').some((body) => body.accepted));
  finish();
  await waitFor(() => back.result('request-1').some((body) => body.message === 'finished'));
  // Even much later the same request only repeats its answer.
  back.say('action', lost);
  await waitFor(() => back.result('request-1').filter((body) => body.message === 'finished').length === 2);
  assert.deepEqual(ran, ['first']);

  // A refusal keeps its mark, so that a page that asks again still gives the words back.
  for (let i = 1; i <= 2; i++) {
    back.say('action', { id: 'request-2', ack: true, agent: 'chief', line: 'auto check --readonly' });
    await waitFor(() => back.result('request-2').filter((body) => body.refused === true && body.ok === false).length === i);
  }
  // A page from an earlier version asks for no confirmation and gets none.
  back.say('action', { id: 'request-3', agent: 'chief', args: ['auto', 'third'], verbatim: true });
  await waitFor(() => ran.length === 2);
  finish();
  await waitFor(() => back.result('request-3').length);
  assert.deepEqual(back.result('request-3'), [{ id: 'request-3', ok: true, message: 'finished' }]);

  // The laptop moves while the phone stays. The answer takes the new connection.
  const move = async (meanwhile) => {
    const views = back.seen('state').length;
    laptop.dead = true;
    meanwhile?.();
    await waitFor(() => host.snapshot() === 'retrying');
    laptop.dead = false;
    await waitFor(() => back.seen('state').length > views);
  };
  const done = (id) => () => back.result(id).some((body) => body.message === 'finished');
  const fourth = { id: 'request-4', ack: true, agent: 'chief', args: ['auto', 'fourth'], verbatim: true };
  back.say('action', fourth);
  await waitFor(() => ran.length === 3);
  await move();
  finish();
  await waitFor(done('request-4'));
  // It went into the old connection. The page asks for it again.
  const fifth = { ...fourth, id: 'request-5' };
  back.say('action', fifth);
  await waitFor(() => ran.length === 4);
  await move(finish);
  await delay(100);
  assert.equal(done('request-5')(), false);
  back.say('action', fifth);
  await waitFor(done('request-5'));
  assert.equal(ran.length, 4);

  // Looking something up does not bring back a service that the user has stopped.
  const startsBefore = started;
  back.say('history', { id: 'lookup', before: 1 });
  await waitFor(() => back.result('lookup').length);
  assert.equal(started, startsBefore);
});

test('a silent browser gets one interval more than a silent terminal', { timeout: 10000 }, async (t) => {
  const password = randomKey(), origin = 'https://example.test';
  const relay = createRelay({ origin, config: await credentials('owner', password, randomKey()), pingMs: 150 });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.stop());
  const { port } = relay.server.address();
  const login = await fetch('http://127.0.0.1:' + port + '/api/login', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const browser = new WebSocket('ws://127.0.0.1:' + port + '/ui', { origin, headers: { cookie }, autoPong: false });
  const terminal = new WebSocket('ws://127.0.0.1:' + port + '/agent', { autoPong: false });
  await Promise.all([once(browser, 'open'), once(terminal, 'open')]);
  await once(terminal, 'close');
  assert.equal(browser.readyState, WebSocket.OPEN);
  await once(browser, 'close');
});

test('a browser stays connected while it can be heard, although an answer to a ping is late', { timeout: 10000 }, async (t) => {
  const password = randomKey(), origin = 'https://example.test';
  const relay = createRelay({ origin, config: await credentials('owner', password, randomKey()), pingMs: 100 });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.stop());
  const { port } = relay.server.address();
  const login = await fetch('http://127.0.0.1:' + port + '/api/login', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const open = () => new WebSocket('ws://127.0.0.1:' + port + '/ui', { origin, headers: { cookie }, autoPong: false });
  const slow = open(), silent = open();
  await Promise.all([once(slow, 'open'), once(silent, 'open')]);
  const beats = setInterval(() => slow.send('{"type":"beat"}'), 60);
  t.after(() => clearInterval(beats));
  await once(silent, 'close');
  await delay(400);
  assert.equal(slow.readyState, WebSocket.OPEN);
});

test('authenticated viewers follow only shared sessions, including after a relay restart', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agora-pair-'));
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = home;
  const device = randomKey(),
    username = randomKey(),
    password = randomKey();
  const config = await credentials(username, password, device);
  const origin = 'https://example.test';
  const sessionFile = join(home, 'sessions.json');
  const source = join(home, 'src');
  mkdirSync(join(source, 'packages/cli/src'), { recursive: true });
  mkdirSync(join(source, 'scripts'));
  writeFileSync(join(source, 'package.json'), '{"name":"agent-agora"}');
  writeFileSync(join(source, 'packages/cli/src/bin.ts'), '');
  writeFileSync(join(source, 'scripts/release.mjs'), '');
  execFileSync('git', ['init', '-q'], { cwd: source });
  const hosts = [];
  let relay = createRelay({ origin, config, sessionFile });
  t.after(() => {
    hosts.forEach((h) => h.disable());
    relay.stop();
    if (previous) process.env.AGORA_HOME = previous;
    else delete process.env.AGORA_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  let port = relay.server.address().port;
  let base = '127.0.0.1:' + port;
  const post = (path, data, cookie = '') =>
    fetch('http://' + base + '/api/' + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie },
      body: JSON.stringify(data),
    });
  for (const file of ['/app.js', '/sync.js', '/work.js', '/composer.js', '/outbox.js', '/markdown.js', '/marked.js']) {
    const asset = await fetch('http://' + base + file);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.ok((await asset.text()).length > 0);
  }
  const login = await post('login', { username, password });
  assert.equal(login.status, 204);
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict;.*Secure/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const saved = readFileSync(sessionFile, 'utf8');
  for (const secret of [cookie.split('=')[1], username, password, device]) assert.equal(saved.includes(secret), false);
  const release = await (await fetch('http://' + base + '/api/version')).json();
  assert.match(release.web, /^[a-f0-9]{64}$/);
  assert.ok((await (await fetch('http://' + base)).text()).includes(release.web));
  const stopped = once(relay.server, 'close');
  relay.stop();
  await stopped;
  relay = createRelay({ origin, config, sessionFile });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  port = relay.server.address().port;
  base = '127.0.0.1:' + port;
  const session = () => fetch('http://' + base + '/api/session', { headers: { cookie } });
  assert.equal((await session()).status, 204);
  const viewer = new WebSocket('ws://' + base + '/ui', { origin, headers: { cookie } });
  const events = [];
  viewer.on('message', (data) => events.push(JSON.parse(data.toString())));
  const sessions = () => events.filter((e) => e.type === 'sessions').at(-1)?.list;
  await waitFor(sessions);
  assert.equal(sessions().length, 0);
  const actions = [];
  let upgrades = 0;
  for (const workspaceId of ['one', 'two']) {
    const journal = new WorkspaceStateStore({ workspaceId, dbPath: ':memory:' });
    t.after(() => journal.close());
    const store = {
      getViewState: () => ({
        workspaceId,
        orgNodes: [{ agentId: 'chief' }, { agentId: 'web/pm' }],
        lastSeq: 1,
        pendingApprovals: [],
        tasks: [{taskId: 'local-task', status: 'succeeded'}],
      }),
      remoteTranscript: () => ({ lines: [workspaceId], dividers: [] }),
    };
    const host = new RemoteSession(
      store,
      { request: async (method, params) => {
        if (method === 'workspace.library') {
          assert.equal(workspaceId, 'one');
          assert.equal(params.workspaceId, 'one');
          assert.equal(params.scope, 'shared');
          assert.equal(params.repository, undefined);
          if (params.exchange) {
            assert.equal(params.remoteRead,true);
            assert.equal(params.id,'entry');
            assert.equal(params.offset,32);
            assert.equal(params.ref,'kb:ref');
            assert.equal(params.action,'read');
            assert.equal(params.confirm,undefined);
            return {id:'entry',content:'page',ref:params.ref};
          }
          if (params.action === 'sources') return {sources:[{sourceId:'team'}]};
          assert.equal(params.sourceId, 'team');
          if (params.action === 'search') return {hits:[{path:'knowledge/a.md',ref:'team@123',sourceId:'team'}]};
          assert.equal(params.ref, 'team@123');
          return {content:'pinned'};
        }
        if (method === 'delivery.changes') {
          assert.equal(params.workspaceId, workspaceId);
          if (params.projectId === 'gone') throw new Error('项目不存在');
          const diff = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n' + '+一行改动，写着 "引号"\n'.repeat(params.projectId === 'large' ? 60_000 : 400);
          return {projectId:params.projectId, branch:'main', status:' M a.ts', diff, worktrees:[], tasks:[]};
        }
        if (method === 'task.report') {
          assert.deepEqual(params, {workspaceId, taskId:'local-task'});
          return {report:{taskId:params.taskId,evidence:'report-' + workspaceId}};
        }
        if (method === 'remote.receipt') return journal.remoteReceipt('user:remote', params);
        assert.equal(method, 'model.catalog');
        assert.deepEqual(params, { workspaceId, adapter: 'codex-app-server', refresh: true });
        return [{ adapter: params.adapter, models: [{ id: 'demo-model', label: 'Demo', efforts: ['high'] }], status: 'ready' }];
      } },
      async (args) => {
        actions.push([workspaceId, args]);
        if (args[1] === 'cannot-start') return { ok: false, message: 'AGY 会话未启动，本轮未发送给模型。' };
        if (args[1] === 'successful-task') writeFileSync(join(source, 'README.md'), 'changes');
        return { ok: args[1] !== 'failed-task', delivered: args[0] === 'auto' };
      },
      'ws://' + base + '/agent',
      workspaceId === 'two' ? source : undefined,
    );
    if (workspaceId === 'two')
      host.upgrade = async () => {
        upgrades++;
      };
    assert.equal(host.snapshot(), 'off');
    hosts.push(host);
  }
  hosts[0].enable();
  assert.equal(hosts[0].snapshot(), 'unpaired');
  writeFileSync(join(home, 'remote.key'), device, { mode: 0o600 });
  hosts.forEach((h) => h.enable());
  await waitFor(() => sessions().length === 2);
  const first = sessions().find((v) => v.workspace === 'one').id;
  const second = sessions().find((v) => v.workspace === 'two').id;
  const send = (type, host, body) => viewer.send(JSON.stringify({ type, host, body }));
  send('watch', first, { agent: 'web/pm' });
  const s = await waitFor(() => events.find((e) => e.type === 'state'));
  assert.deepEqual(s.body.lines, ['one']);
  // The page takes a frame with certain fields for an update. A whole state must have none of them.
  assert.deepEqual(stateReceiver()(s.body).lines, ['one']);
  send('action', second, { id: 'wrong', args: ['model', 'list'] });
  for (let n = 0; n < 2; n++) send('action', first, { id: 'a', args: ['model', 'list'] });
  await waitFor(() => events.find((e) => e.type === 'result'));
  assert.deepEqual(actions, [['one', ['model', 'list']]]);
  send('action', first, { id: 'catalog', catalog: 'codex-app-server', refresh: true, workspaceId: 'other' });
  const list = await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'catalog'));
  assert.equal(list.body.catalog.models[0].id, 'demo-model');
  send('history', first, {id:'books',library:{action:'sources',scope:'shared'}});
  const [book] = (await waitFor(() => events.find(e => e.body?.id === 'books'))).body.library.sources;
  send('history', first, {id:'search', library:{action:'search',scope:'shared',sourceId:book.sourceId,query:'休假',workspaceId:'two',repository:'other'}});
  const hit = (await waitFor(() => events.find(e => e.body?.id === 'search'))).body.library.hits[0];
  send('history', first, {id:'read', library:{action:'read',scope:'shared',...hit}});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'read'))).body.library.content,'pinned');
  const readPage = {exchange:true, action:'read',id:'entry',scope:'shared',ref:'kb:ref',offset:32,confirm:'ignored'};
  send('history', first, {id:'page',library:readPage});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'page'))).body.library.content,'page');
  for (const [id,params] of [['edit-kb',{action:'write'}],['local-kb',{scope:'project'}],['unpinned-kb',{ref:''}]]) {
    send('history', first, {id,library:{...readPage,...params}});
    assert.equal((await waitFor(() => events.find(e => e.body?.id === id))).body.ok,false);
  }
  send('history', first, {id:'export', library:{action:'export',scope:'council'}});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'export'))).body.ok,false);
  send('history', first, {id:'unbound', library:{action:'read',path:hit.path}});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'unbound'))).body.ok,false);
  assert.equal(actions.length,1);
  send('history', first, {id:'report', reportTaskId:'local-task', workspaceId:'two'});
  const report = await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'report'));
  assert.equal(report.body.report.evidence, 'report-one');
  // Hundreds of lines arrive whole, and what no frame can hold ends with a line and says so. No command runs for it.
  assert.equal(s.body.diffs, true);
  const changes = async (projectId) => {
    send('history', first, {id:'changes ' + projectId, changes:projectId, workspaceId:'two'});
    return (await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'changes ' + projectId))).body;
  };
  const small = await changes('web');
  assert.match(small.changes, /^web · main\n M a\.ts\ndiff --git /);
  assert.equal(small.changes.split('\n+').length, 401);
  const large = await changes('large');
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 950_000 && large.changes.length > 300_000);
  assert.match(large.changes, /\n\+一行改动，写着 "引号"\n…（改动较多，[^\n]+）$/);
  assert.deepEqual([(await changes('gone')).ok, (await changes('gone')).message], [false, '项目不存在']);
  send('history', first, {id:'gone', reportTaskId:'missing'});
  assert.equal((await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'gone'))).body.ok, false);
  assert.equal(actions.length, 1);
  send('action', first, { id: 'unknown', catalog: 'unsupported' });
  assert.equal((await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'unknown'))).body.ok, false);
  send('action', first, { id: 'local-only', args: ['upgrade'] });
  const refused = await waitFor(() => events.find((e) => e.type === 'result' && e.body.id === 'local-only'));
  assert.equal(refused.body.ok, false);
  const resume = hosts[0].handoff();
  hosts[0].disable();
  await waitFor(() => sessions().find((s) => s.id === first)?.restarting);
  send('action', first, { id: 'stale', args: ['auto', 'must not be replayed'] });
  await waitFor(() => events.find((e) => e.type === 'result' && e.body.id === 'stale'));
  hosts[0].enable(resume);
  await waitFor(() => events.filter((e) => e.type === 'state').length > 1);
  const restored = events.filter((e) => e.type === 'state').at(-1);
  assert.equal(restored.host, first);
  assert.equal(restored.body.agent, 'web/pm');
  assert.equal(actions.length, 1);
  assert.equal(sessions().length, 2);
  hosts[0].disable();
  assert.equal(hosts[0].handoff(), undefined);
  await waitFor(() => sessions().length === 1);
  assert.equal(sessions()[0].id, second);
  send('watch', second, { agent: 'chief' });
  send('action', second, { id: 'bad-mode', args: ['upgrade', '--package', '/tmp/file'] });
  assert.equal((await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'bad-mode'))).body.ok, false);
  for (const goal of ['failed-task', 'no-edit', 'successful-task']) {
    send('action', second, { id: goal, args: ['auto', goal], upgradeAfter: true });
    await waitFor(() => events.find((e) => e.type === 'result' && e.body.id === goal));
    assert.equal(upgrades, goal === 'successful-task' ? 1 : 0);
  }
  const rejected = { id: 'startup-failure', args: ['auto', 'cannot-start'] };
  for (let n = 1; n <= 2; n++) {
    send('action', second, rejected);
    const reply = await waitFor(() => events.filter(e => e.type === 'result' && e.body.id === rejected.id)[n - 1]);
    assert.equal(reply.body.ok, false);
    assert.equal(reply.body.message, 'AGY 会话未启动，本轮未发送给模型。');
  }
  assert.equal(actions.filter(([, args]) => args[1] === 'cannot-start').length, 1);
  assert.equal(upgrades, 1);
  const closed = once(viewer, 'close');
  assert.equal((await post('logout', {}, cookie)).status, 204);
  assert.equal((await closed)[0], 4001);
  relay.stop();
  await waitFor(() => hosts[1].snapshot() === 'retrying');
  await delay(1450);
  relay = createRelay({ origin, config, sessionFile });
  relay.server.listen(port, '127.0.0.1');
  await waitFor(() => hosts[1].snapshot() === 'online');
  assert.equal((await session()).status, 401);
  assert.equal(hosts[0].snapshot(), 'off');
});
