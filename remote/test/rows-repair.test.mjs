import { test } from 'vitest';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createRelay } from '../server.mjs';
import { credentials, randomKey } from '../auth.mjs';
import { RemoteSession } from '../../packages/cli/dist/tui/remote.js';

async function waitFor(read, label = 'event') {
  for (let i = 0; i < 200; i++) {
    const result = read();
    if (result) return result;
    await delay(25);
  }
  assert.fail('timed out waiting for ' + label);
}

test('a page that asked for single rows keeps getting them after its terminal re-pairs', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agora-rows-'));
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = home;
  const device = randomKey(), username = randomKey(), password = randomKey();
  const config = await credentials(username, password, device);
  writeFileSync(join(home, 'remote.key'), device, { mode: 0o600 });
  const origin = 'https://example.test';
  const relay = createRelay({ origin, config, sessionFile: join(home, 'sessions.json') });
  relay.server.listen(0, '127.0.0.1');
  await once(relay.server, 'listening');
  const base = '127.0.0.1:' + relay.server.address().port;
  const hosts = [];
  t.onTestFinished(() => {
    hosts.forEach((h) => h.disable());
    relay.stop();
    if (previous) process.env.AGORA_HOME = previous; else delete process.env.AGORA_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  const make = (i, title = 'task ' + i) => ({ taskId: 't' + i, status: 'succeeded', title: title + ' ' + 'x'.repeat(600) });
  let view = { workspaceId: 'one', orgNodes: [{ agentId: 'chief' }], lastSeq: 1, tasks: Array.from({ length: 220 }, (_, i) => make(i)),
    pendingApprovals: [], pendingUserInputs: [] };
  const store = { getViewState: () => view, remoteTranscript: () => ({ lines: [], dividers: [] }) };
  const client = { request: async () => ({}) };
  const connect = (share) => {
    const host = new RemoteSession(store, client, async () => ({ ok: true }), 'ws://' + base + '/agent');
    hosts.push(host);
    host.enable(share);
    return host;
  };
  const first = connect();
  await waitFor(() => first.snapshot() === 'online', 'first terminal online');

  const signedIn = await fetch('http://' + base + '/api/login', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  const page = new WebSocket('ws://' + base + '/ui', { origin, headers: { cookie } });
  const frames = [];
  page.on('message', (data) => {
    const text = data.toString();
    const msg = JSON.parse(text);
    if (msg.type === 'state') frames.push({ body: msg.body, bytes: text.length });
    else if (msg.type === 'sessions') page.sessions = msg.list;
  });
  t.onTestFinished(() => page.close());
  const share = (await waitFor(() => page.sessions?.[0], 'session list')).id;
  page.send(JSON.stringify({ type: 'watch', host: share, body: { agent: 'chief', updates: true, rows: true } }));
  await waitFor(() => frames.length, 'first snapshot');

  const change = (i, title) => {
    view = { ...view, lastSeq: view.lastSeq + 1, tasks: view.tasks.map((task) => task.taskId === 't' + i ? make(i, title) : task) };
  };
  const nextPatch = async () => {
    const seen = frames.length;
    return waitFor(() => frames.slice(seen).find((f) => f.body.changes && (f.body.changes.taskRows || f.body.changes.tasks)), 'task patch');
  };

  change(219, 'renamed once');
  const before = await nextPatch();
  assert.ok(before.body.changes.taskRows, 'single rows before the terminal re-pairs');

  // The computer changes networks: its new connection pairs with the same share while the old one still looks alive.
  const seen = frames.length;
  const second = connect(share);
  await waitFor(() => second.snapshot() === 'online' && first.snapshot() === 'off', 'second terminal replaces the first');
  await waitFor(() => frames.slice(seen).some((f) => !f.body.changes), 'snapshot from the new connection');

  change(219, 'renamed twice');
  const after = await nextPatch();
  assert.ok(after.body.changes.taskRows, 'single rows after the terminal re-pairs, got ' + Object.keys(after.body.changes));
  assert.ok(after.bytes < 10000, 'one row, not the whole list: ' + after.bytes + ' bytes');
});
