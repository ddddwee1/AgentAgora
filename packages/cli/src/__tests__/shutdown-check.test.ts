// The Daemon stops while the registered check of a merged version runs in the background. Nobody is left to take its
// result: the check ends with the stop, and runs again after the next start.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

it('ends a running check when the Daemon stops', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const pidFile = join(dir, 'check.pid');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/core', 'tests']) mkdirSync(join(root, d), { recursive: true });
  file('agora.config.yaml', ['projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]'].join('\n'));
  file('package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node tests/check.mjs' } }));
  file('.gitignore', 'node_modules/\ndist/\n');
  // The check notes its process and takes a minute.
  file('tests/check.mjs', "import {writeFileSync} from 'node:fs';\nwriteFileSync(" + JSON.stringify(pidFile) +
    ", String(process.pid));\nsetTimeout(() => {}, 60_000);\n");
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const org = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  const close = org.store.close.bind(org.store);
  let closed = false;
  org.store.close = () => { if (!closed) { closed = true; close(); } };
  onTestFinished(async () => {
    await org.shutdown();
    // A check that outlived the stop is a process of this test.
    if (existsSync(pidFile) && alive(Number(readFileSync(pidFile, 'utf8')))) process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  org.store.setSetting('local.checks', allowedChecks(root));
  const { store } = org;
  turns.mockImplementation(async (c) => {
    const { cwd, principal } = opens.mock.calls.map(call => call[0]).reverse().find(o => o.hostSessionId === c.hostSessionId)!;
    writeFileSync(join(cwd, 'core.txt'), 'changed');
    await org.commitCurrentTask(principal, ['core.txt'], 'save core.txt');
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  const wave = store.createWave({ goal: 'core change' });
  const task = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(task);
  void org.runWave(wave.waveId, { maxTicks: 100 }).catch(() => undefined);
  await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0).toBe(true), { timeout: 30_000, interval: 50 });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  expect(alive(pid)).toBe(true);
  const started = Date.now();
  await org.shutdown();
  expect(Date.now() - started).toBeLessThan(4000);
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 3000, interval: 50 });
  // The task still waits for the check of its merged version, which runs again after the next start.
  const again = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  try {
    expect(again.store.getTask(task.taskId)!.status).toBe('ready');
    expect(again.parallel.state(task.taskId)?.verify).toBe(git(root, 'rev-parse', 'HEAD'));
  } finally {
    await again.shutdown();
  }
}, 60_000);
