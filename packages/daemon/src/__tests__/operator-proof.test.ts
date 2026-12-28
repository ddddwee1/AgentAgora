import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgoraOrchestrator, ManualClock } from '@agora/core';
import { AgentTokenAuthority } from '@agora/mcp-server';
import { type AgentPrincipal, DaemonRpcRequestSchema } from '@agora/protocol';
import { AgoraDaemonClient, AgoraDaemonServer, type AgoraDaemonServerOptions } from '../index.js';

type Frame = { id: number; result?: any; error?: { code: string; message: string } };
const issuer = 'local-test-issuer';
let home: string, socketPath: string, stopped: number;

/** What any local process can do: open the socket and write lines. */
async function raw() {
  const socket = createConnection(socketPath);
  await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));
  onTestFinished(() => { socket.destroy(); });
  const waiting = new Map<number, (frame: Frame) => void>();
  let next = 1;
  createInterface({ input: socket }).on('line', (line) => {
    const frame = JSON.parse(line) as Frame;
    waiting.get(frame.id)?.(frame);
  });
  const call = (method: string, params: object = {}) => new Promise<Frame>((resolve) => {
    waiting.set(next, resolve);
    socket.write(JSON.stringify({ id: next++, method, params }) + '\n');
  });
  const challenge = async () => join(home, 'operator', (await call('daemon.hello')).result.challenge as string);
  return { socket, call, challenge };
}

async function serve(options: Partial<AgoraDaemonServerOptions> = {}) {
  const ws = new AgoraOrchestrator({ workspaceId: 'ws', dbPath: ':memory:', providers: {}, clock: new ManualClock() });
  ws.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: home });
  const daemon = new AgoraDaemonServer({ socketPath, onStop: () => { stopped++; }, mcpTokenSecret: issuer, ...options });
  daemon.registerWorkspace(ws);
  await daemon.start();
  onTestFinished(async () => { await daemon.stop(); await ws.shutdown(); });
  return ws;
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'agop-')));
  socketPath = join(home, 'daemon.sock');
  stopped = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('a connection without a proof', () => {
  it('cannot operate the daemon through any request', async () => {
    const ws = await serve();
    const { call } = await raw();
    const methods = DaemonRpcRequestSchema.shape.method.options;
    const open = ['daemon.hello', 'daemon.ping'];
    for (const method of methods.filter((name) => !open.includes(name))) {
      const params = { workspaceId: 'ws', text: 'do it', taskId: 't', messageId: 'm', recipientAgentId: 'chief', actorKey: 'user:cli',
        upgradeId: 'u', refresh: true };
      const { result, error } = await call(method, params);
      expect(result, method).toBeUndefined();
      if (!method.startsWith('mcp.')) expect(error!.message, method).toMatch(/未通过本机验证|invalid|Invalid/);
      else expect(error!.code, method).toBe('POLICY_FORBIDDEN');
    }
    expect(stopped).toBe(0);
    expect(ws.store.listWaves()).toEqual([]);
    expect((await call('daemon.ping')).result).toMatchObject({ ok: true, workspaces: ['ws'] });
  });

  it('can still use the tools of a member with the token of that member', async () => {
    const ws = await serve();
    const chief: AgentPrincipal = { workspaceId: 'ws', agentId: 'chief', role: 'chief', projectId: null, generation: 1, allowedScopes: ['root'],
      fileScope: { projectRoots: [home], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
    ws.registerAgent(chief, { engineKind: 'scripted-mock' });
    const token = new AgentTokenAuthority(issuer).issue(ws.store.getPrincipal('chief')!);
    const { call } = await raw();
    expect((await call('mcp.tools_list', { workspaceId: 'ws', token })).result.tools).not.toEqual([]);
    // The token does not speak for the user.
    expect((await call('workspace.submit', { workspaceId: 'ws', token, text: 'do it' })).error?.code).toBe('OPERATOR_REQUIRED');
  });
});

describe('a proof', () => {
  it('counts for the connection that was asked for it, and only once', async () => {
    await serve();
    const mine = await raw(), other = await raw();
    const file = await mine.challenge();
    await other.challenge();
    writeFileSync(file, '');
    expect((await other.call('daemon.prove')).error?.code).toBe('OPERATOR_REQUIRED');
    expect((await other.call('workspace.status')).error?.code).toBe('OPERATOR_REQUIRED');
    expect((await mine.call('daemon.prove')).result).toEqual({ ok: true });
    expect((await mine.call('workspace.status')).result.workspaceId).toBe('ws');
    expect(readdirSync(join(home, 'operator'))).toEqual([]);
    const later = await raw();
    expect((await later.call('daemon.prove')).error?.code).toBe('OPERATOR_REQUIRED');
  });

  it.each(['nothing', 'a link', 'a folder'])('is not %s', async (kind) => {
    await serve();
    const { call, challenge } = await raw();
    const file = await challenge();
    if (kind === 'a link') { writeFileSync(join(home, 'x'), ''); symlinkSync(join(home, 'x'), file); }
    if (kind === 'a folder') mkdirSync(file);
    expect((await call('daemon.prove')).result).toBeUndefined();
    expect((await call('workspace.status')).error?.code).toBe('OPERATOR_REQUIRED');
  });

  it('leaves no files behind, and the daemon removes only its own', async () => {
    mkdirSync(join(home, 'operator'));
    writeFileSync(join(home, 'operator', 'a'.repeat(32)), '');
    writeFileSync(join(home, 'operator', 'notes.txt'), 'not ours');
    await serve();
    expect(readdirSync(join(home, 'operator'))).toEqual(['notes.txt']);
    const { socket, challenge } = await raw();
    const file = await challenge();
    writeFileSync(file, '');
    socket.destroy(); // The client was killed half way.
    await expect.poll(() => existsSync(file)).toBe(false);
  });
});

it('answers a request that it cannot read, so that nobody waits forever', async () => {
  await serve();
  const client = new AgoraDaemonClient(socketPath);
  onTestFinished(() => client.close());
  await expect(client.request('reconcile.execute', { intentId: 'i', action: 'retry_clean' })).rejects.toThrow(/./);
  await expect(client.request('no.such_request')).rejects.toThrow(/./);
  expect((await client.getStatus()).workspaceId).toBe('ws');
});

describe('client', () => {
  it('keeps local knowledge drafts and operator actions out of Remote sessions', async () => {
    vi.stubEnv('AGORA_HOME',home);
    onTestFinished(()=>{ vi.unstubAllEnvs(); });
    await serve();
    writeFileSync(join(home,'operator','exchange.json'),JSON.stringify({
      origin:'http://127.0.0.1:1234',account:'member',token:'t'.repeat(43),policy:'off',
    }),{mode:0o600});
    const host=new AgoraDaemonClient(socketPath);
    const remote=new AgoraDaemonClient(socketPath,'remote:viewer');
    onTestFinished(()=>{host.close(); remote.close();});
    const write={exchange:true,action:'write',title:'offline',content:'only me',expected:0};
    const {id}=await host.request<{id:string}>('workspace.library',write);
    const read={exchange:true,action:'read',id};
    expect(await host.request('workspace.library',read)).toMatchObject({content:'only me'});
    for (const forged of [{actorKey:'user:cli'},{operatorId:'cli',remoteRead:false}]) {
      await expect(remote.request('workspace.library',{...read,...forged})).rejects.toThrow(/未找到/);
      await expect(remote.request('workspace.library',{...write,...forged})).rejects.toThrow(/本机|只可读取/);
    }
    await expect(host.request('workspace.library',{...write,remoteRead:true})).rejects.toThrow(/本机|只可读取/);
    await expect(host.request('workspace.library',{...read,remoteRead:true})).rejects.toThrow(/未找到/);
    await expect(host.request('workspace.library',{...write,actorKey:'user:cli'})).rejects.toThrow(/本机|只可读取/);
    expect(await remote.request('workspace.library',{action:'sources'})).toMatchObject({action:'sources'});
  });

  it('sends nothing before the proof, shares one connection between early requests and proves itself again after a reconnect', async () => {
    await serve();
    const client = new AgoraDaemonClient(socketPath);
    onTestFinished(() => client.close());
    const early = await Promise.all([client.getStatus(), client.getStatus(), client.request('daemon.ping')]);
    expect(early[0]).toEqual(early[1]);
    client.close();
    expect((await client.getStatus()).workspaceId).toBe('ws');
    expect(readdirSync(join(home, 'operator'))).toEqual([]);
  });

  it('gives up cleanly when it is closed while it connects', async () => {
    await serve();
    const client = new AgoraDaemonClient(socketPath);
    const status = client.getStatus();
    client.close();
    await expect(status).rejects.toMatchObject({ code: 'DISCONNECTED' });
    expect((await client.getStatus()).workspaceId).toBe('ws');
    client.close();
  });

  it('works with a daemon before 0.22.4, which knows no proof and answers what it cannot read with ID 0', async () => {
    const seen: string[] = [];
    const old = createServer((socket) => createInterface({ input: socket }).on('line', (line) => {
      const { id, method } = JSON.parse(line);
      seen.push(method);
      const known = method === 'daemon.ping';
      socket.write(JSON.stringify(known ? { id, result: { ok: true } } : { id: 0, error: { code: 'DAEMON_ERROR', statusCode: 500, message: 'Invalid enum value' } }) + '\n');
    }));
    await new Promise<void>((resolve) => { old.listen(socketPath, resolve); });
    const client = new AgoraDaemonClient(socketPath);
    onTestFinished(() => { client.close(); old.close(); });
    expect(await client.request('daemon.ping')).toEqual({ ok: true });
    await expect(client.request('task.unknown')).rejects.toThrow('Invalid enum value');
    expect(seen).toEqual(['daemon.hello', 'daemon.ping', 'task.unknown']);
    expect(existsSync(join(home, 'operator'))).toBe(false);
  });
});

it('lets an older upgrade worker finish with the candidate that it started, and with nothing else', async () => {
  await serve({ upgradeId: 'u1', release: '1.0.0' });
  const { call } = await raw();
  expect((await call('daemon.ping')).result).toMatchObject({ staged: 'u1', release: '1.0.0' });
  for (const [method, params] of [['daemon.upgrade', { action: 'activate', id: 'u2' }], ['daemon.upgrade', { action: 'drain', id: 'u1' }],
    ['daemon.stop', {}], ['daemon.stop', { upgradeId: 'u2' }], ['workspace.snapshot', {}]] as const)
    expect((await call(method, params)).error?.code, method).toBe('OPERATOR_REQUIRED');
  expect((await call('daemon.upgrade', { action: 'activate', id: 'u1' })).result).toEqual({ resumed: 0 });
  // It is the running daemon now. The ID no longer opens anything.
  expect((await call('daemon.stop', { upgradeId: 'u1' })).error?.code).toBe('OPERATOR_REQUIRED');
  expect(stopped).toBe(0);
});

/** The command inside a sandbox like those of the engines: it may read everything, use the network and write only `project`. */
const confined = (project: string, ...command: string[]): [string, string[]] => process.platform === 'linux'
  ? ['bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--dev', '/dev', '--bind', project, project, ...command]]
  : ['/usr/bin/sandbox-exec', ['-p', `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${JSON.stringify(project)}) (literal "/dev/null"))`, ...command]];
const sandboxed = spawnSync(...confined(realpathSync(tmpdir()), '/usr/bin/true'), { timeout: 15_000 }).status === 0;

it.skipIf(!sandboxed)('refuses a command inside a sandbox that may read everything, use the network and write only its project', async () => {
  const project = join(home, 'project');
  mkdirSync(project);
  await serve();
  const script = join(project, 'attack.mjs');
  writeFileSync(script, `
import { AgoraDaemonClient } from ${JSON.stringify(fileURLToPath(new URL('../../dist/index.js', import.meta.url)))};
const client = new AgoraDaemonClient(process.argv[2]);
try { console.log('GOT ' + JSON.stringify(await client.getStatus())); } catch (error) { console.log(error.code + ' ' + error.message); }
client.close();
`);
  const run = (command: string, args: string[]) => new Promise<string>((resolve) => {
    let out = '';
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { out += data; });
    child.on('close', () => resolve(out));
  });
  expect(await run(process.execPath, [script, socketPath])).toMatch(/^GOT .*"workspaceId":"ws"/m);
  const refused = await run(...confined(project, process.execPath, script, socketPath));
  expect(refused).toMatch(/^OPERATOR_REQUIRED 当前进程不能写入 Agora 的数据目录/m);
  expect(refused).not.toContain('GOT');
}, 20_000);
