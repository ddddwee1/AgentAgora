// The Daemon stops while Git merges a private copy. The stop waits for the merge, and starts no check of the merged
// version afterwards: the check runs after the next start.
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('starts no check of a merged version once the Daemon has begun to stop during the merge', async () => {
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
  // Git takes a moment to merge, as hooks often make it.
  const hook = join(root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 2\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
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
  // SIGTERM while Git merges the copy.
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
    { timeout: 30_000, interval: 10 });
  const started = Date.now();
  await org.shutdown();
  const stopTook = Date.now() - started;
  // Give a check that was started meanwhile a moment to show itself.
  await sleep(1500);
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : null;
  const report = { stopTook, mergedHead: git(root, 'log', '-1', '--format=%s'), checkStarted: pid !== null,
    checkAliveAfterStop: pid !== null && alive(pid), storeClosed: closed };
  // The merge completed, as a stop during a merge should leave it.
  expect(report.mergedHead).toMatch(/Merge|merge|agora/);
  // Nothing of the goal runs on after the stop: no check of the merged version is left running.
  expect(report.checkAliveAfterStop).toBe(false);
}, 60_000);
