import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { auth, browserLabel, credentials, randomKey } from '../auth.mjs';
import { RemoteSession } from '../../packages/cli/dist/tui/remote.js';
import { WorkspaceStateStore } from '../../packages/core/dist/index.js';

async function waitFor(read) {
  for (let i = 0; i < 160; i++) {
    const result = read();
    if (result) return result;
    await delay(25);
  }
  assert.fail('Expected a relay event');
}
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

test('names browsers briefly', () => {
  assert.equal(browserLabel(IPHONE), 'Safari·iPhone');
  assert.equal(browserLabel(MAC), 'Chrome·macOS');
  assert.equal(browserLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'Edge·Windows');
  assert.equal(browserLabel(''), '未知浏览器');
});

test('the relay keeps a record of sign-ins, tells the sharing computer, and names the browser behind each operation', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agora-logins-'));
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = home;
  const device = randomKey(), username = randomKey(), password = randomKey();
  const config = await credentials(username, password, device);
  const origin = 'https://example.test', sessionFile = join(home, 'sessions.json');
  let relay = createRelay({ origin, config, sessionFile });
  const hosts = [];
  t.after(() => {
    hosts.forEach((h) => h.disable());
    relay.stop();
    if (previous) process.env.AGORA_HOME = previous;
    else delete process.env.AGORA_HOME;
    rmSync(home, { recursive: true, force: true });
  });
  const listen = async () => {
    relay.server.listen(0, '127.0.0.1');
    await once(relay.server, 'listening');
    return '127.0.0.1:' + relay.server.address().port;
  };
  let base = await listen();
  const login = (body, agent, address) => fetch('http://' + base + '/api/login', {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'user-agent': agent, 'cf-connecting-ip': address }, body: JSON.stringify(body),
  });
  const logins = (cookie) => fetch('http://' + base + '/api/logins', { headers: cookie ? { cookie } : {} });

  // A computer shares its workspace.
  const decided = [], executed = [];
  const journal = new WorkspaceStateStore({ workspaceId: 'one', dbPath: ':memory:' });
  t.after(() => journal.close());
  const store = {
    getViewState: () => ({ workspaceId: 'one', orgNodes: [{ agentId: 'chief' }], lastSeq: 1, tasks: [], pendingApprovals: [{ approvalId: 'ap-1' }], pendingUserInputs: [] }),
    remoteTranscript: () => ({ lines: [], dividers: [] }),
  };
  const client = { request: async (method, params) => method === 'remote.receipt' ? journal.remoteReceipt('user:remote', params) : {},
    decideApproval: async (params) => { decided.push(params); } };
  const connectHost = () => {
    const host = new RemoteSession(store, client, async (args, agent, operator) => { executed.push([args, operator]); return { ok: true }; }, 'ws://' + base + '/agent');
    hosts.push(host);
    writeFileSync(join(home, 'remote.key'), device, { mode: 0o600 });
    host.enable();
    return host;
  };
  let host = connectHost();
  await waitFor(() => host.snapshot() === 'online');

  for (let i = 0; i < 2; i++) assert.equal((await login({ username, password: randomKey() }, IPHONE, '203.0.113.7')).status, 401);
  const signedIn = await login({ username, password }, MAC, '2001:db8:abcd:12::1');
  assert.equal(signedIn.status, 204);
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  // The sharing computer hears of it at once.
  const heard = await waitFor(() => host.loginSnapshot());
  assert.deepEqual({ ...heard, at: 0 }, { at: 0, ok: true, address: '2001:db8:abcd::/48', browser: 'Chrome·macOS' });

  assert.equal((await logins()).status, 401);
  const record = await (await logins(cookie)).json();
  assert.deepEqual(record.logins.map(({ ok, address, browser, count }) => [ok, address, browser, count]),
    [[true, '2001:db8:abcd::/48', 'Chrome·macOS', 1], [false, '203.0.113.7', 'Safari·iPhone', 2]]);
  assert.equal(record.current.browser, 'Chrome·macOS');
  for (const secret of [cookie.split('=')[1], password]) assert.equal(readFileSync(sessionFile, 'utf8').includes(secret), false);

  // The record and the browser of the session survive a relay restart.
  const stopped = once(relay.server, 'close');
  relay.stop();
  await stopped;
  relay = createRelay({ origin, config, sessionFile });
  base = await listen();
  assert.equal((await (await logins(cookie)).json()).logins.length, 2);
  host = connectHost();
  await waitFor(() => host.snapshot() === 'online');

  // What a browser does is recorded as done from that browser, not from the local terminal.
  const viewer = new WebSocket('ws://' + base + '/ui', { origin, headers: { cookie } });
  const events = [];
  viewer.on('message', (data) => events.push(JSON.parse(data.toString())));
  const share = (await waitFor(() => events.filter((e) => e.type === 'sessions').at(-1)?.list?.[0])).id;
  const send = (type, body) => viewer.send(JSON.stringify({ type, host: share, body }));
  send('watch', { agent: 'chief', updates: true });
  await waitFor(() => events.find((e) => e.type === 'state'));
  send('action', { id: 'decide', approvalId: 'ap-1', decision: 'deny' });
  send('action', { id: 'look', args: ['model', 'list'] });
  await waitFor(() => events.filter((e) => e.type === 'result' && e.body.accepted === undefined).length >= 2);
  assert.deepEqual(decided, [{ workspaceId: 'one', approvalId: 'ap-1', decision: 'deny', operatorId: 'remote:Chrome·macOS' }]);
  assert.deepEqual(executed, [[['model', 'list'], 'remote:Chrome·macOS']]);
  viewer.close();
});

test('refusals never push a sign-in out of the record, and only a real address is recorded', { timeout: 60000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agora-logins-'));
  const username = 'owner', password = randomKey();
  const config = await credentials(username, password, randomKey());
  const origin = 'https://example.test';
  const relay = createRelay({ origin, config, sessionFile: join(home, 'sessions.json') });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const base = '127.0.0.1:' + relay.server.address().port;
  t.after(() => { relay.stop(); rmSync(home, { recursive: true, force: true }); });
  const login = (pw, address) => fetch('http://' + base + '/api/login', { method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': address }, body: JSON.stringify({ username, password: pw }) });
  const signedIn = await login(password, '198.51.100.20');
  assert.equal(signedIn.status, 204);
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  const records = async () => (await (await fetch('http://' + base + '/api/logins', { headers: { cookie } })).json()).logins;
  // Two networks taking turns still count as two entries.
  for (const address of ['203.0.113.1', '203.0.113.2', '203.0.113.1', '203.0.113.2']) assert.equal((await login('wrong', address)).status, 401);
  assert.deepEqual((await records()).filter((l) => !l.ok).map(({ address, count }) => [address, count]),
    [['203.0.113.2', 2], ['203.0.113.1', 2]]);
  // Text that is no address is not taken from the header, and neither is a zone, which the sender can make up.
  assert.equal((await login('wrong', 'home ' + 'A'.repeat(8000))).status, 401);
  assert.equal((await records())[0].address, '127.0.0.1');
  assert.equal((await login('wrong', 'fe80::1%home-wifi')).status, 401);
  assert.equal((await records())[0].address, '127.0.0.1');
  // An IPv4 address written as IPv6 is that IPv4 address.
  assert.equal((await login('wrong', '::FFFF:203.0.113.9')).status, 401);
  assert.equal((await records())[0].address, '203.0.113.9');
  // A hundred refusals from as many networks, without signing in.
  for (let i = 0; i < 100; i += 10)
    await Promise.all(Array.from({ length: 10 }, (_, j) => login('wrong', '2001:db8:' + (i + j + 1).toString(16) + '::1')));
  const after = await records();
  assert.deepEqual(after.filter((l) => l.ok).map((l) => l.address), ['198.51.100.20']);
  assert.equal(after.filter((l) => !l.ok).length, 50);
});

test('the record keeps the order of arrival, and the newest sign-in is the one just made, whatever the clock says', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agora-order-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const username = 'owner', password = randomKey();
  const config = await credentials(username, password, randomKey());
  const users = auth(config, false, join(home, 'sessions.json'));
  const request = (agent, address) => ({ headers: { 'user-agent': agent, 'cf-connecting-ip': address }, socket: { remoteAddress: '127.0.0.1' } });
  const response = { setHeader() {} };
  assert.equal(await users.login(request(MAC, '198.51.100.1'), response, { username, password }), 204);
  const now = Date.now;
  Date.now = () => now() - 5000;
  try {
    assert.equal(await users.login(request(IPHONE, '198.51.100.2'), response, { username, password }), 204);
  } finally {
    Date.now = now;
  }
  assert.equal(users.lastSignin().browser, 'Safari·iPhone');
  assert.deepEqual(users.logins().map((entry) => entry.browser), ['Safari·iPhone', 'Chrome·macOS']);
  // So it stays after a restart.
  assert.deepEqual(auth(config, false, join(home, 'sessions.json')).logins().map((entry) => entry.browser), ['Safari·iPhone', 'Chrome·macOS']);
});
