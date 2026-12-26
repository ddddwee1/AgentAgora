// The user cancels a goal while Git merges a copy, and the goal already has a task that succeeded in the
// same repository.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

it('a goal cancelled during a merge ends cancelled, with no task made runnable again', async () => {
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
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const org = openWorkspace({ workspaceId: 'demo', dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  org.store.setSetting('local.checks', allowedChecks(root));
  const { store } = org;
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    const path = id.replace('/', '-') + '.txt';
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });

  const { waveId } = store.createWave({ goal: 'two changes' });
  const first = store.createTask({ projectId: 'core', waveId, assignee: 'core/pm', title: 'first change', acceptanceCriteria: 'checked' });
  const second = store.createTask({ projectId: 'cli', waveId, assignee: 'cli/a', title: 'second change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(first);
  org.parallel.isolate(second);
  // The second change waits until the first one is done (here: paused by the user, resumed later).
  org.waitGroupEngine.pauseTask('user:test', 'hold-second', second.taskId);
  const one = await org.runWave(waveId, { maxTicks: 60 });
  expect(store.getTask(first.taskId)!.status).toBe('succeeded');

  // A post-merge hook that takes a moment, as a project's hooks may.
  const hook = join(root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 3\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  org.waitGroupEngine.unpauseTask('user:test', 'resume-second', second.taskId);
  const run = org.runWave(waveId, { maxTicks: 60 });
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations()
    .some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true), { timeout: 20_000, interval: 20 });
  const mergesBefore = git(root, 'log', '--merges', '--format=%h').split('\n').filter(Boolean).length;
  // The user cancels the goal while Git merges the second copy.
  org.cancelWave('user:test', 'cancel-during-merge', waveId);
  const summary = await run;
  const statuses = { first: store.getTask(first.taskId)!.status, second: store.getTask(second.taskId)!.status };
  expect(statuses.second).toBe('cancelled');
  expect(statuses.first).not.toBe('ready');
  expect(summary.status).toBe('cancelled');
}, 90_000);
