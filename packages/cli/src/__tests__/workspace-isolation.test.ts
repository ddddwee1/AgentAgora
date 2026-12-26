import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace } from '@agora/core';
import { AgoraDaemonClient } from '@agora/daemon';
import { expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from '../commands.js';

type Ping = { workspaces: string[]; unavailable?: Record<string, string> };

it('keeps healthy workspaces open next to damaged ones, names the damaged ones and reopens a repaired one', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agws-')));
  const bin = join(home, 'bin'), root = join(home, 'project');
  mkdirSync(bin);
  mkdirSync(root);
  // Stand-ins: no real engine on PATH starts.
  for (const engine of ['codex', 'claude']) {
    writeFileSync(join(bin, engine), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, engine), 0o755);
  }
  const file = (id: string) => join(home, 'workspaces', id, 'state.sqlite');
  for (const id of ['good', 'broken']) {
    await openWorkspace({ workspaceId: id, rootDir: root, dbPath: file(id), providers: { 'codex-app-server': new ScriptedMockAdapter({ onTurn: async () => {} }) } }).shutdown();
  }
  copyFileSync(file('broken'), join(home, 'backup'));
  writeFileSync(file('broken'), 'not a database, just text that is long enough to fail the header check');
  mkdirSync(join(home, 'workspaces', 'empty'));
  writeFileSync(file('empty'), '');
  writeFileSync(file('empty') + '-wal', 'pages that can still be recovered');
  cpSync(join(home, 'workspaces', 'good'), join(home, 'workspaces', 'good copy'), { recursive: true });

  const daemon = spawn(process.execPath, [fileURLToPath(new URL('../../dist/local-daemon.js', import.meta.url)), home], {
    env: { ...process.env, AGORA_HOME: home, PATH: bin + delimiter + process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let log = '';
  daemon.stderr.on('data', (chunk) => { log += chunk; });
  const socketPath = join(home, 'daemon.sock');
  let client!: AgoraDaemonClient;
  onTestFinished(async () => {
    client?.close();
    if (daemon.exitCode === null) {
      const gone = new Promise((resolve) => daemon.once('exit', resolve));
      daemon.kill();
      await gone;
    }
    rmSync(home, { recursive: true, force: true });
  });
  await vi.waitFor(async () => {
    client = new AgoraDaemonClient(socketPath);
    await client.connect();
  }, 8000);

  const ping = await client.request<Ping>('daemon.ping');
  expect(ping.workspaces).toEqual(['good']);
  expect(Object.keys(ping.unavailable!).sort()).toEqual(['broken', 'empty', 'good copy']);
  expect((await client.getSnapshot('good')).workspaceId).toBe('good');
  for (const id of ['broken', 'empty', 'good copy']) expect(log).toContain(id);
  // Never set up again with the data folder as its project.
  expect(readFileSync(file('empty'))).toHaveLength(0);

  vi.stubEnv('AGORA_HOME', home);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  let report = '';
  expect(await runCli(['doctor', '--no-probe', '--workspace', 'good'], { stdout: (text) => { report += text; }, stderr() {} })).toBe(1);
  expect(report).toMatch(/\[ERROR\] workspace\.broken: .*broken 无法打开/);
  expect(report).toMatch(/\[OK\] daemon\.connection/);

  const open = (id: string) => client.request<{ rootDir: string }>('workspace.open', { workspaceId: id, rootDir: root });
  await expect(open('broken')).rejects.toThrow(/broken 无法打开.*state\.sqlite.*其他工作区不受影响/);
  copyFileSync(join(home, 'backup'), file('broken'));
  expect((await open('broken')).rootDir).toBe(root);
  // Opening never replaces a file that is already there. Its owner decides by moving it away.
  await expect(open('empty')).rejects.toThrow(/数据文件为空/);
  expect(readFileSync(file('empty'))).toHaveLength(0);
  expect(readFileSync(file('empty') + '-wal', 'utf8')).toBe('pages that can still be recovered');
  renameSync(join(home, 'workspaces', 'empty'), join(home, 'moved'));
  expect((await open('empty')).rootDir).toBe(root);
  const repaired = await client.request<Ping>('daemon.ping');
  expect(repaired.workspaces.sort()).toEqual(['broken', 'empty', 'good']);
  expect(Object.keys(repaired.unavailable!)).toEqual(['good copy']);
});

it('does not stay up without an engine, so a start from another shell can find one', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agws-')));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  await openWorkspace({ workspaceId: 'good', rootDir: home, dbPath: join(home, 'workspaces', 'good', 'state.sqlite'),
    providers: { 'codex-app-server': new ScriptedMockAdapter({ onTurn: async () => {} }) } }).shutdown();
  const daemon = spawn(process.execPath, [fileURLToPath(new URL('../../dist/local-daemon.js', import.meta.url)), home], {
    env: { ...process.env, AGORA_HOME: home, PATH: '/usr/bin:/bin' }, stdio: 'ignore',
  });
  expect(await new Promise((resolve) => daemon.once('exit', resolve))).toBe(1);
  expect(existsSync(join(home, 'daemon.pid'))).toBe(false);
});
