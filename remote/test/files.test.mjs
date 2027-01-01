import { test } from 'vitest';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, symlinkSync, linkSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { RemoteSession } from '../../packages/cli/dist/tui/remote.js';
import { saveBinding } from '../../packages/cli/dist/remote-pair.js';
import { ScriptedMockAdapter } from '../../packages/adapters/dist/testing/index.js';
import { AgoraDaemonClient, AgoraDaemonServer } from '../../packages/daemon/dist/index.js';
import { openWorkspace } from '../../packages/core/dist/index.js';
import { collaborate } from '../../packages/core/dist/runtime/collaborate.js';
import { projectDocument } from '../../packages/core/dist/runtime/project-artifacts.js';
import { setup, waitFor } from './accounts-fixture.mjs';
const { unzipSync } = createRequire(new URL('../../packages/cli/package.json', import.meta.url))('fflate');

async function fixture(t) {
  const ctx = await setup(t, true);
  const { origin, dir, connect, pair, user } = ctx;
  const cookie = await user('owner');
  const device = await pair(cookie, 'laptop');
  const previous = process.env.AGORA_HOME;
  process.env.AGORA_HOME = join(dir, 'state');
  saveBinding({ ...device, origin });
  mkdirSync(join(dir, 'project', '文档', 'empty'), { recursive: true });
  const rootDir = realpathSync(join(dir, 'project'));
  const client = {
    connected: true,
    expectedGeneration: 'initial',
    async request(method, args) {
      assert.equal(method, 'workspace.file_context');
      assert.equal(args.workspaceId, 'team');
      return {
        rootDir,
        ...(args.taskId === 'task-1' && {
          paths: ['文档/report.txt', '.env', 'link', 'missing'],
          documents: ['.agora/artifacts/ok.md'],
        }),
      };
    },
  };
  const terminal = new RemoteSession(
    {
      getViewState: () => ({
        workspaceId: 'team',
        orgNodes: [{ agentId: 'chief' }],
        lastSeq: 5,
        tasks: [{ taskId: 'task-1' }],
      }),
      remoteTranscript: () => ({ lines: [], dividers: [] }),
    },
    client,
    async () => {
      throw Error('unexpected action');
    },
    origin.replace(/^http/, 'ws') + '/agent',
  );
  t.onTestFinished(() => {
    terminal.disable();
    if (previous === undefined) delete process.env.AGORA_HOME;
    else process.env.AGORA_HOME = previous;
  });
  const view = await connect(cookie);
  terminal.enable();
  const host = await waitFor(() => view.last('sessions')?.list[0]?.id);
  view.send('watch', { host });
  await waitFor(() => view.last('state')?.body.files);
  const ask = async (op, path, other = {}) => {
    const id = randomUUID();
    view.send('history', { host, body: { id, files: { op, path, ...other } } });
    return waitFor(() => view.events.find(e => e.type === 'result' && e.body.id === id)?.body);
  };
  const fetchFile = (ticket, as = cookie) => fetch(origin + '/api/download/' + ticket, { headers: { cookie: as } });
  const write = (path, data) => writeFileSync(join(rootDir, path), data);
  return { ...ctx, cookie, client, device, rootDir, write, view, terminal, ask, fetchFile };
}

test('a real delivery connects the last report, detected changes and board documents to its revision', async t => {
  const { client, dir, rootDir, write, ask, fetchFile } = await fixture(t);
  const workspaceId = 'team',
    taskId = 'task-1',
    waveId = 'wave-files',
    agentId = 'main/qa';
  execFileSync('git', ['init', '-q'], { cwd: rootDir });
  write('declared.txt', 'existing');
  write('earlier.txt', 'earlier');
  const mock = new ScriptedMockAdapter({
    onTurn: async turn => {
      const actor = org.store.getPrincipal(agentId);
      const report = files =>
        collaborate(org, actor, randomUUID(), { action: 'report', text: '交付', assessment: ['passed'], files });
      write('文档/observed.md', '新增');
      await projectDocument(org.store, actor, org.store.getTask(taskId), {
        action: 'write',
        artifact: 'plan.md',
        text: '方案',
      });
      assert.throws(() => report(['../bad']));
      report(['earlier.txt']);
      report(['declared.txt', 'missing.txt']);
      turn.emit({
        type: 'turn.completed',
        hostSessionId: turn.hostSessionId,
        turnId: turn.turnId,
        timestamp: Date.now(),
        finalText: '',
      });
    },
  });
  const org = openWorkspace({
    workspaceId,
    dbPath: join(dir, 'workspace.sqlite'),
    rootDir,
    providers: { 'codex-app-server': mock },
  });
  const worker = {
    workspaceId,
    agentId,
    role: 'worker',
    projectId: 'main',
    generation: 1,
    allowedScopes: ['project:main'],
    fileScope: { projectRoots: [rootDir], writableRoots: [rootDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  org.registerAgent(worker, org.resolveMemberModel(worker, { engineKind: 'codex-app-server' }));
  const socketPath = join(dir, 's');
  const daemon = new AgoraDaemonServer({ socketPath, enableRoleMcp: false });
  const local = new AgoraDaemonClient(socketPath);
  t.onTestFinished(async () => {
    local.close();
    await daemon.stop();
    await org.shutdown();
  });
  daemon.registerWorkspace(org);
  await daemon.start();
  const { snapshot } = await local.attach({ workspaceId, view: 'tui', subscribe: false });
  local.expectedGeneration = snapshot.generationId;
  client.request = local.request.bind(local);
  org.store.createWave({ waveId, goal: 'files' });
  org.store.createTask({
    waveId,
    taskId,
    projectId: 'main',
    assignee: agentId,
    title: 'files',
    acceptanceCriteria: 'deliver',
    targetDir: rootDir,
  });
  assert.equal((await org.runWave(waveId)).status, 'succeeded');
  const outputs = () => ask('outputs', '', { taskId });
  const { files } = await outputs();
  assert.deepEqual(
    files.entries.map(f => f.path),
    ['.agora/artifacts/plan.md', 'declared.txt', '文档/observed.md'],
  );
  assert.equal(JSON.stringify(files).includes(rootDir), false);
  const { ticket } = (await ask('download', files.entries[0].path, { taskId })).files;
  assert.equal(await (await fetchFile(ticket)).text(), '方案');
  org.store.updateTask(taskId, { bumpRevision: true });
  assert.deepEqual((await outputs()).files.entries, []);
  assert.equal((await ask('preview', files.entries[0].path, { taskId })).ok, false);
});

test('the workspace tree, previews, task outputs and ZIP use the same file policy', async t => {
  const { rootDir, write, ask, fetchFile, dir } = await fixture(t);
  mkdirSync(join(rootDir, '.agora/artifacts'), { recursive: true });
  write('.agora/artifacts/ok.md', 'note');
  write('文档/report.txt', '结果\nline 2');
  write('文档/empty-file', '');
  for (const path of [
    '.env',
    '.env.local',
    'private.key',
    'api-key.txt',
    'auth.json',
    'credentials.json',
    'id_rsa',
    '文档/.env',
    '文档/db.sqlite',
  ])
    write(path, 'private');
  write('文档/key.txt', '-----BEGIN ' + 'PRIVATE KEY-----');
  const outside = join(dir, 'outside');
  writeFileSync(outside, 'other data');
  symlinkSync(outside, join(rootDir, 'link'));
  symlinkSync(dir, join(rootDir, '文档', 'elsewhere'));
  linkSync(outside, join(rootDir, 'hard'));
  const root = await ask('list', '');
  assert.deepEqual(
    root.files.entries.map(f => f.name),
    ['文档'],
  );
  for (const path of [
    '../outside',
    '文档/../outside',
    outside,
    'a\\b',
    'link',
    'hard',
    '文档/elsewhere/outside',
    '文档/key.txt',
    '文档/.env',
    '.env',
    'credentials.json',
    'private.key',
    '.agora/artifacts/ok.md',
  ]) {
    for (const op of ['preview', 'download']) {
      const reply = await ask(op, path);
      assert.equal(reply.ok, false, path);
      assert.ok(!JSON.stringify(reply).includes(dir));
    }
  }
  assert.equal((await ask('preview', '文档/report.txt')).files.text, '结果\nline 2');
  const outputs = await ask('outputs', '', { taskId: 'task-1' });
  assert.deepEqual(
    outputs.files.entries.map(f => f.path),
    ['.agora/artifacts/ok.md', '文档/report.txt'],
  );
  assert.equal((await ask('preview', '.agora/artifacts/ok.md', { taskId: 'task-1' })).files.text, 'note');
  const data = randomBytes(1200000);
  write('文档/random.bin', data);
  const archive = await ask('zip', '文档');
  const res = await fetchFile(archive.files.ticket);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const unpacked = unzipSync(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(unpacked).sort(), [
    '文档/',
    '文档/empty-file',
    '文档/empty/',
    '文档/random.bin',
    '文档/report.txt',
  ]);
  assert.deepEqual(Buffer.from(unpacked['文档/random.bin']), data);
  assert.equal(Buffer.from(unpacked['文档/report.txt']).toString(), '结果\nline 2');
});

test('a streamed download belongs only to its requesting login and exact live share', async t => {
  const { ask, write, fetchFile, user, login, terminal, view, rootDir } = await fixture(t);
  const data = randomBytes(1500000);
  const path = '图 表.bin';
  write(path, data);
  const { ticket } = (await ask('download', path)).files;
  assert.equal((await fetchFile(ticket, '')).status, 404);
  assert.equal((await fetchFile(ticket, await user('bob'))).status, 404);
  assert.equal((await fetchFile(ticket, await login('owner'))).status, 404);
  const res = await fetchFile(ticket);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('content-length'), String(data.length));
  assert.ok(res.headers.get('content-disposition').includes(encodeURIComponent(path)));
  assert.equal((await fetchFile(ticket)).status, 404);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), data);
  const stale = (await ask('download', path)).files.ticket;
  renameSync(join(rootDir, path), join(rootDir, 'other'));
  write(path, 'different bytes');
  await assert.rejects(async () => {
    const r = await fetchFile(stale);
    await r.arrayBuffer();
  });
  write('text.js', 'const x = 1;\n'.repeat(20000));
  const preview = (await ask('preview', 'text.js')).files;
  assert.ok(preview.truncated && preview.text.length <= 131072);
  write('picture.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  const img = await fetchFile((await ask('preview', 'picture.png')).files.ticket);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal((await img.arrayBuffer()).byteLength, 8);
  write('vector.svg', '<svg></svg>');
  const svg = (await ask('preview', 'vector.svg')).files;
  assert.equal(svg.text, '<svg></svg>');
  assert.equal(svg.ticket, undefined);
  write('empty.txt', '');
  const empty = await fetchFile((await ask('download', 'empty.txt')).files.ticket);
  assert.equal(empty.headers.get('content-length'), '0');
  assert.equal(await empty.text(), '');
  const closed = (await ask('download', 'text.js')).files.ticket;
  write('large.bin', Buffer.alloc(8 * 1024 * 1024));
  const active = await fetchFile((await ask('download', 'large.bin')).files.ticket);
  assert.ok(active.ok);
  terminal.disable();
  await assert.rejects(active.arrayBuffer());
  await waitFor(() => view.last('sessions').list.length === 0);
  assert.equal((await fetchFile(closed)).status, 404);
});

test('folder filtering and pagination keep paths relative, and device revocation stops an active stream', async t => {
  const { ask, write, fetchFile, api, device, cookie, view } = await fixture(t);
  for (let i = 0; i < 130; i++) write('文档/item-' + i + '.txt', '内容 ' + i);
  const page = (await ask('list', '文档')).files;
  assert.equal(page.entries.length, 120);
  const tail = (await ask('list', '文档', { offset: page.next })).files;
  assert.equal(tail.next, null);
  assert.equal(new Set([...page.entries, ...tail.entries].map(f => f.path)).size, 131);
  const matches = (await ask('list', '文档', { query: 'ITEM-129' })).files;
  assert.deepEqual(
    matches.entries.map(f => f.path),
    ['文档/item-129.txt'],
  );
  write('large.bin', Buffer.alloc(8 * 1024 * 1024));
  const offered = (await ask('zip', '文档')).files.ticket;
  const response = await fetchFile((await ask('download', 'large.bin')).files.ticket);
  assert.equal(response.status, 200);
  const interrupted = assert.rejects(response.arrayBuffer());
  const { scope } = view.last('sessions').identity;
  await api('devices/revoke', { id: device.deviceId, scope }, cookie, 204);
  await interrupted;
  assert.equal((await fetchFile(offered)).status, 404);
});
