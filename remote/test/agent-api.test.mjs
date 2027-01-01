import { test } from 'vitest';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { WorkspaceStateStore, openWorkspace } from '../../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../../packages/adapters/dist/testing/index.js';
import { AgoraDaemonClient, AgoraDaemonServer } from '../../packages/daemon/dist/index.js';
import { runCli } from '../../packages/cli/dist/commands.js';
import { toArgv } from '../../packages/cli/dist/arguments.js';
import { TuiStreamStore } from '../../packages/cli/dist/tui/stream-store.js';
import { saveBinding } from '../../packages/cli/dist/remote-pair.js';
import { RemoteSession } from '../../packages/cli/dist/tui/remote.js';
import { setup, waitFor } from './accounts-fixture.mjs';

const headers = token => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream' });

async function connected(t) {
  const ctx = await setup(t, true);
  const { api, origin, user, pair, connect } = ctx;
  const cookie = await user('alice'), device = await pair(cookie, 'First');
  const browser = await connect(cookie);
  const { scope } = (await waitFor(() => browser.last('sessions'))).identity;
  const create = (share, options = {}, status = 200) =>
    api('grants/create', { name: 'tool', share, scope, ...options }, cookie, status);
  const request = (token, path, data, more = {}) => fetch(origin + path, {
    method: data ? 'POST' : 'GET', headers: { ...headers(token), ...more }, body: JSON.stringify(data),
  });
  const rpc = async (token, method, params) => {
    const res = await request(token, '/mcp', { jsonrpc: '2.0', id: 0, method, params });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, 0);
    return body;
  };
  return { ...ctx, cookie, device, browser, scope, create, request, rpc };
}

test('external access is specific to one account, browser approval and live share, even during a request', async t => {
  const { api, user, connect, browser, device, scope, create, request, cookie, admin } = await connected(t);
  const other = await user('bob');
  const otherView = await connect(other);
  const otherScope = (await waitFor(() => otherView.last('sessions'))).identity.scope;
  const legacy = await connect(null, device, randomUUID());
  await waitFor(() => legacy.last('ready'));
  const old = await waitFor(() => browser.last('sessions').list[0]);
  await create(old.id, {}, 409);
  const share = randomUUID();
  const a = await connect(null, device, share, true);
  const id = await waitFor(() => browser.last('sessions').list.find(s => s.external)?.id);
  await create(id, { scope: otherScope }, 401);
  await create(id, { write: 'false' }, 400);
  await api('grants/create', { share: id, scope: otherScope, name: 'another' }, other, 404);
  const read = await create(id);
  assert.equal(read.write, false);
  const list = await api('grants', undefined, cookie, 200, scope);
  assert.equal(list.grants.length, 1);
  assert.equal('token' in list.grants[0], false);
  assert.equal('hash' in list.grants[0], false);
  assert.deepEqual(await api('grants', undefined, other, 200, otherScope), { grants: [] });
  await api('grants/revoke', { scope: otherScope, id: read.id }, other, 404);
  assert.equal((await request(device.key, '/api/tasks', undefined, { cookie })).status, 401);
  assert.equal((await request(read.token, '/api/tasks', undefined, { origin: 'https://other.test' })).status, 403);
  assert.equal((await request(read.token, '/api/tasks?share=' + old.id)).status, 400);
  const pending = request(read.token, '/api/tasks');
  const call = await waitFor(() => a.last('external'));
  assert.equal(legacy.last('external'), undefined);
  assert.equal(JSON.stringify(call).includes(read.token), false);
  legacy.send('externalResult', { id: call.id, status: 200, result: { tasks: ['other'] } });
  await api('grants/revoke', { scope, id: read.id }, cookie, 204);
  assert.equal((await pending).status, 401);
  assert.equal((await request(read.token, '/api/tasks')).status, 401);
  const replaced = await create(id);
  const b = await connect(null, device, share, true);
  await waitFor(() => b.last('ready'));
  assert.equal((await request(replaced.token, '/api/tasks')).status, 401);
  const expired = await create(id);
  admin.run('UPDATE sessions SET expires=0 WHERE scope=?', scope);
  assert.equal((await request(expired.token, '/api/tasks')).status, 401);
});

function bind(t, { device, dir, origin }) {
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = dir;
  t.onTestFinished(() => {
    if (previous === undefined) delete process.env.AGORA_HOME;
    else process.env.AGORA_HOME = previous;
  });
  saveBinding({ ...device, origin });
}

test('REST and MCP share a filtered, bounded view and a durable message receipt', async t => {
  const ctx = await connected(t);
  const { origin, cookie, api, browser, create, request, rpc } = ctx;
  bind(t, ctx);
  const store = new WorkspaceStateStore({ workspaceId: 'demo', dbPath: ':memory:' });
  const state = { workspaceId: 'demo', lastSeq: 108,
    orgNodes: [{ agentId: 'chief', role: 'chief', active: true }, { agentId: 'main/qa', role: 'worker', active: true }],
    tasks: [{ taskId: 'a', title: 'first' }, { taskId: 'b', title: 'second', status: 'running', lastCommand: 'local' }] };
  const calls = [];
  const events = [
    { workspaceSeq: 104, eventType: 'channel.message', payload: { toActor: 'agent:chief', fromActor: 'user:cli', body: 'hello' } },
    { workspaceSeq: 105, eventType: 'turn.message_final', payload: { agentId: 'chief', text: 'world' } },
    { workspaceSeq: 106, eventType: 'turn.tool_completed', payload: { agentId: 'chief', text: 'local' } },
    { workspaceSeq: 107, eventType: 'turn.message_final', payload: { agentId: 'main/qa', text: 'x'.repeat(30000) } },
  ];
  const client = {
    connected: true,
    getEventsPage: async ({ afterSeq, upToSeq }) => ({ events: events.filter(e => e.workspaceSeq > afterSeq && e.workspaceSeq <= upToSeq) }),
    async request(method, p) {
      assert.equal(method, 'remote.receipt');
      return store.remoteReceipt('user:' + p.operatorId, p);
    },
  };
  let finish;
  const terminal = new RemoteSession({ getViewState: () => state }, client, async (args, agent, actor) => {
    calls.push({ args, agent, actor });
    await new Promise(resolve => { finish = resolve; });
    return { ok: true };
  }, origin.replace(/^http/, 'ws') + '/agent');
  t.onTestFinished(() => {
    finish?.();
    terminal.disable();
    store.close();
  });
  terminal.enable();
  const share = await waitFor(() => browser.last('sessions').list.find(s => s.external)?.id);
  const { token } = await create(share);
  const get = async path => {
    const res = await request(token, path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return res.json();
  };
  const { sessions } = await get('/api/sessions');
  assert.equal(sessions[0].id, share);
  assert.equal(sessions[0].agents[1].agentId, 'main/qa');
  assert.deepEqual(await get('/api/tasks?limit=1'), {
    tasks: [{ taskId: 'b', title: 'second', status: 'running' }], total: 2, nextOffset: 1,
  });
  assert.equal((await get('/api/tasks?offset=1')).tasks[0].taskId, 'a');
  for (const query of ['?limit=51', '?limit=1&limit=2', '?__proto__=1', '?before=-2'])
    assert.equal((await request(token, '/api/messages' + query)).status, 400);
  assert.equal((await request(token, '/api/messages?agent=missing')).status, 404);
  const recent = await get('/api/messages?limit=1');
  assert.deepEqual(recent.messages, [{ seq: 105, role: 'assistant', text: 'world', truncated: false }]);
  const older = await get('/api/messages?before=' + recent.nextBefore);
  assert.equal(older.messages[0].role, 'user');
  assert.equal(older.messages[0].text, 'hello');
  assert.equal((await get('/api/messages?agent=main%2Fqa')).messages[0].truncated, true);
  assert.equal((await request(token, '/mcp')).status, 405);
  const init = await rpc(token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} });
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal((await request(token, '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const tools = (await rpc(token, 'tools/list')).result.tools;
  assert.equal(tools.length, 3);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint));
  const read = await rpc(token, 'tools/call', { name: 'agora_list_tasks', arguments: { limit: 1 } });
  assert.equal(read.result.structuredContent.tasks[0].taskId, 'b');
  const acceptance={state:'retest',passed:1,total:3,open:1};
  state.tasks[1].acceptance={...acceptance,items:[{evidence:'internal',decision:{actor:'local'}}]};
  const forApi=await get('/api/tasks?limit=1');
  const forTool=(await rpc(token,'tools/call',{name:'agora_list_tasks',arguments:{limit:1}})).result.structuredContent;
  assert.deepEqual(forApi.tasks[0].acceptance,acceptance);
  assert.deepEqual(forTool,forApi);
  delete state.tasks[1].acceptance;
  const resolution={state:'partial',total:2,resolved:1,remaining:1,deferred:0,dismissed:0};
  state.tasks[1].resolution={...resolution,links:[{taskId:'private-target',reason:'internal'}],sources:['private-source']};
  const redacted=await get('/api/tasks?limit=1');
  assert.deepEqual(redacted.tasks[0].resolution,resolution);
  assert.equal(JSON.stringify(redacted).includes('private-'),false);
  assert.deepEqual((await rpc(token,'tools/call',{name:'agora_list_tasks',arguments:{limit:1}})).result.structuredContent,redacted);
  delete state.tasks[1].resolution;
  assert.equal((await rpc(token, 'tools/call', { name: 'agora_list_tasks', arguments: { limit: '2' } })).result.isError, true);
  const message = { agent: 'main/qa', requestId: randomUUID(), text: '/cancel --workspace other' };
  const send = { name: 'agora_send_message', arguments: message };
  assert.equal((await request(token, '/api/messages', message)).status, 403);
  assert.equal((await rpc(token, 'tools/call', send)).error.code, -32602);
  assert.equal(calls.length, 0);
  const write = await create(share, { write: true });
  assert.equal((await rpc(write.token, 'tools/list')).result.tools.length, 4);
  assert.equal((await request(write.token, '/api/messages', { ...message, line: 'cancel' })).status, 400);
  const first = await request(write.token, '/api/messages', message);
  assert.equal(first.status, 202);
  assert.equal((await first.json()).status, 'accepted');
  assert.equal((await rpc(write.token, 'tools/call', send)).result.structuredContent.status, 'unconfirmed');
  assert.deepEqual(calls[0].args, ['auto', '--', '@main/qa ' + message.text]);
  assert.match(calls[0].actor, /^remote:[a-f0-9]{32}:API-[0-9a-f]{8}$/);
  finish();
  assert.equal((await rpc(write.token, 'tools/call', send)).result.structuredContent.status, 'completed');
  assert.equal((await request(write.token, '/api/messages', { ...message, text: 'changed' })).status, 409);
  assert.equal(calls.length, 1);
  assert.equal(terminal.viewers.size, 0);
  await api('logout', {}, cookie, 204);
  assert.equal((await request(write.token, '/api/sessions')).status, 401);
});

test('a message passes through the CLI and daemon to the named member, whose answer comes back through MCP', async t => {
  const ctx = await connected(t);
  const { dir, origin, browser, create, request, rpc } = ctx;
  bind(t, ctx);
  const workspaceId = 'team', socketPath = join(dir, 's');
  const turns = [];
  const mock = new ScriptedMockAdapter({ onTurn: async turn => {
    turns.push(turn.prompt);
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, timestamp: Date.now(), finalText: 'noted' });
  } });
  const org = openWorkspace({ workspaceId, dbPath: join(dir, 'team.sqlite'), rootDir: dir, providers: { 'codex-app-server': mock } });
  const agent = 'main/qa';
  const worker = { workspaceId, agentId: agent, role: 'worker', projectId: 'main', generation: 1, allowedScopes: ['project:main'],
    fileScope: { projectRoots: [dir], writableRoots: [dir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
  org.registerAgent(worker, org.resolveMemberModel(worker, { engineKind: 'codex-app-server' }));
  const daemon = new AgoraDaemonServer({ socketPath, enableRoleMcp: false });
  const client = new AgoraDaemonClient(socketPath);
  let terminal, store;
  t.onTestFinished(async () => {
    terminal?.disable();
    store?.stop();
    client.close();
    await daemon.stop();
    await org.shutdown();
  });
  daemon.registerWorkspace(org);
  await daemon.start();
  const attached = await client.attach({ workspaceId, view: 'tui', subscribe: true },
    { onPersistentEvent: event => store.ingestPersistentEvent(event) });
  client.expectedGeneration = attached.snapshot.generationId;
  store = new TuiStreamStore(attached.snapshot);
  store.start();
  const execute = async (args, _agent, operator) => {
    const argv = toArgv(args, ['--json', '--socket', socketPath, '--workspace', workspaceId]);
    const code = await runCli(argv, { operator, generation: client.expectedGeneration, stdout() {}, stderr() {} });
    return { ok: code === 0 };
  };
  terminal = new RemoteSession(store, client, execute, origin.replace(/^http/, 'ws') + '/agent');
  terminal.enable();
  const id = await waitFor(() => browser.last('sessions').list.find(s => s.external)?.id);
  const { token } = await create(id, { write: true });
  const message = { agent, requestId: randomUUID(), text: '@chief /help --workspace other' };
  const sent = await rpc(token, 'tools/call', { name: 'agora_send_message', arguments: message });
  assert.equal(sent.result.structuredContent.status, 'accepted');
  await waitFor(() => terminal.working === 0);
  assert.equal((await (await request(token, '/api/messages', message)).json()).status, 'completed');
  assert.equal(turns.length, 1);
  const read = await rpc(token, 'tools/call', { name: 'agora_read_messages', arguments: { agent } });
  assert.deepEqual(read.result.structuredContent.messages.map(m => [m.role, m.text]), [['user', message.text], ['assistant', 'noted']]);
  assert.deepEqual((await (await request(token, '/api/messages?agent=chief')).json()).messages, []);
  terminal.disable();
  await waitFor(() => browser.last('sessions').list.length === 0);
  assert.equal((await request(token, '/api/messages')).status, 401);
});
