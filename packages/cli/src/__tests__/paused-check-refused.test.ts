// The registered check of a merged version is refused, because the merge changed the script. A task that the user
// paused during the merge records the reason once, as a task nobody paused does, and its check is not started again.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/cli', 'packages/core', 'tests']) mkdirSync(join(root, d), { recursive: true });
  file('agora.config.yaml', [
    'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
    '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
  ].join('\n'));
  file('package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node tests/check.mjs' } }));
  file('.gitignore', 'node_modules/\ndist/\n');
  file('tests/check.mjs', 'process.exit(0);\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const hook = join(root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 2\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const org = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  org.store.setSetting('local.checks', allowedChecks(root));
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  // The member's change adjusts the project's test script, as changes often do. Another member analyses meanwhile.
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    if (id === 'cli/a') {
      await new Promise((resolve) => setTimeout(resolve, 6000));
      c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'report' });
      return;
    }
    const { cwd, principal } = opened(id);
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    pkg.scripts.test = 'node tests/check.mjs --reporter=dot';
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(cwd, 'core.txt'), 'changed');
    await org.commitCurrentTask(principal, ['package.json', 'core.txt'], 'change the test script');
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  return { org };
}

async function run(pause: boolean) {
  const { org } = fixture();
  const { store } = org;
  const starts = vi.spyOn(org.parallel as unknown as { startCheck: (...a: unknown[]) => void }, 'startCheck');
  const wave = store.createWave({ goal: 'core change' });
  const task = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  store.createTask({ projectId: 'cli', waveId: wave.waveId, assignee: 'cli/a', title: 'analysis', acceptanceCriteria: 'report', repoWrite: false });
  org.parallel.isolate(task);
  const running = org.runWave(wave.waveId, { maxTicks: 400 });
  if (pause) {
    await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
      { timeout: 20_000, interval: 10 });
    expect(org.waitGroupEngine.pauseTask('user:test', 'pause', task.taskId)).toMatchObject({ paused: true });
  }
  const summary = await running;
  const live = store.getTask(task.taskId)!;
  const report = { pause, summary: summary.status, checksStarted: starts.mock.calls.length, status: live.status,
    issue: org.parallel.state(task.taskId)?.issue ?? null };
  return report;
}

it('control: without a pause the refused check is tried once and the task is blocked with its reason', async () => {
  const report = await run(false);
  expect(report.checksStarted).toBe(1);
  expect(report.status).toBe('paused');
  expect(report.issue).toBeTruthy();
}, 90_000);

it('a task the user paused during the merge: the refused check is not started again and again', async () => {
  const report = await run(true);
  expect(report.checksStarted).toBe(1);
  expect(report.status).toBe('paused');
  expect(report.issue).toBeTruthy();
}, 90_000);
