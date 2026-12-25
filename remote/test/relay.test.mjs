import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { credentials, randomKey } from '../auth.mjs';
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
  for (const file of ['/app.js', '/sync.js', '/work.js', '/composer.js', '/markdown.js', '/marked.js']) {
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
          if (params.action === 'search') return {hits:[{path:'knowledge/a.md',ref:'team@123'}]};
          assert.equal(params.ref, 'team@123');
          return {content:'pinned'};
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
  send('action', second, { id: 'wrong', args: ['model', 'list'] });
  for (let n = 0; n < 2; n++) send('action', first, { id: 'a', args: ['model', 'list'] });
  await waitFor(() => events.find((e) => e.type === 'result'));
  assert.deepEqual(actions, [['one', ['model', 'list']]]);
  send('action', first, { id: 'catalog', catalog: 'codex-app-server', refresh: true, workspaceId: 'other' });
  const list = await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'catalog'));
  assert.equal(list.body.catalog.models[0].id, 'demo-model');
  send('history', first, {id:'search', library:{action:'search',scope:'shared',query:'休假',workspaceId:'two',repository:'other'}});
  const hit = (await waitFor(() => events.find(e => e.body?.id === 'search'))).body.library.hits[0];
  send('history', first, {id:'read', library:{action:'read',scope:'shared',...hit}});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'read'))).body.library.content,'pinned');
  send('history', first, {id:'export', library:{action:'export',scope:'council'}});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'export'))).body.ok,false);
  send('history', first, {id:'unbound', library:{action:'read',path:hit.path}});
  assert.equal((await waitFor(() => events.find(e => e.body?.id === 'unbound'))).body.ok,false);
  assert.equal(actions.length,1);
  send('history', first, {id:'report', reportTaskId:'local-task', workspaceId:'two'});
  const report = await waitFor(() => events.find(e => e.type === 'result' && e.body.id === 'report'));
  assert.equal(report.body.report.evidence, 'report-one');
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
