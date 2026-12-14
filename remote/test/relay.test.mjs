import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { credentials, randomKey } from '../auth.mjs';
import { RemoteSession, remoteArgs } from '../../packages/cli/dist/tui/remote.js';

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
  assert.throws(() => remoteArgs(['run', '--workspace', 'other']));
  assert.throws(() => remoteArgs(['project', 'add', 'docs', '/tmp']));
  assert.throws(() => remoteArgs(['status', '--socket', 'new']));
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
  const hosts = [];
  let relay = createRelay({ origin, config });
  t.after(() => {
    hosts.forEach((h) => h.disable());
    relay.stop();
    if (previous) process.env.AGORA_HOME = previous;
    else delete process.env.AGORA_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const port = relay.server.address().port;
  const base = '127.0.0.1:' + port;
  const post = (path, data, cookie = '') =>
    fetch('http://' + base + '/api/' + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie },
      body: JSON.stringify(data),
    });
  const login = await post('login', { username, password });
  assert.equal(login.status, 204);
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict;.*Secure/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const viewer = new WebSocket('ws://' + base + '/ui', { origin, headers: { cookie } });
  const events = [];
  viewer.on('message', (data) => events.push(JSON.parse(data.toString())));
  const sessions = () => events.filter((e) => e.type === 'sessions').at(-1)?.list;
  await waitFor(sessions);
  assert.equal(sessions().length, 0);
  const actions = [];
  for (const workspaceId of ['one', 'two']) {
    const store = {
      getViewState: () => ({ workspaceId, orgNodes: [{ agentId: 'chief' }], lastSeq: 1, pendingApprovals: [] }),
      remoteLines: () => [workspaceId],
    };
    const host = new RemoteSession(
      store,
      {},
      async (args) => {
        actions.push([workspaceId, args]);
        return true;
      },
      'ws://' + base + '/agent',
    );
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
  send('watch', first, { agent: 'chief' });
  const s = await waitFor(() => events.find((e) => e.type === 'state'));
  assert.deepEqual(s.body.lines, ['one']);
  send('action', second, { id: 'wrong', args: ['model', 'list'] });
  for (let n = 0; n < 2; n++) send('action', first, { id: 'a', args: ['model', 'list'] });
  await waitFor(() => events.find((e) => e.type === 'result'));
  assert.deepEqual(actions, [['one', ['model', 'list']]]);
  hosts[0].disable();
  await waitFor(() => sessions().length === 1);
  assert.equal(sessions()[0].id, second);
  const closed = once(viewer, 'close');
  assert.equal((await post('logout', {}, cookie)).status, 204);
  assert.equal((await closed)[0], 4001);
  relay.stop();
  await waitFor(() => hosts[1].snapshot() === 'retrying');
  await delay(1450);
  relay = createRelay({ origin, config });
  relay.server.listen(port, '127.0.0.1');
  await waitFor(() => hosts[1].snapshot() === 'online');
  assert.equal(hosts[0].snapshot(), 'off');
});
