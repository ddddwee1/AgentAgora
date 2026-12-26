// The user pauses a task while Git merges its copy. The merge and the check of the merged version finish as one step, as
// they did when Git ran inside the Daemon: their result is kept, and only the work of a model waits for the resume.
import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, openWorkspace } from '@agora/core';
import { expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repository whose registered check passes once `repaired.txt` exists, or always. */
function fixture(check: 'always' | 'after a repair') {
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
  file('tests/check.mjs', check === 'always' ? 'process.exit(0);\n'
    : "import {existsSync} from 'node:fs';\nprocess.exit(existsSync('repaired.txt') ? 0 : 1);\n");
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  // A post-merge hook that takes a moment, as a project's hooks may: time for the user to pause.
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
  // Each turn commits a file in the member's copy: its own work first, the repair after a failed check.
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    const path = existsSync(join(cwd, id.replace('/', '-') + '.txt')) ? 'repaired.txt' : id.replace('/', '-') + '.txt';
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  return { root, org, turns };
}

/** Runs the goal of a new task and pauses the task while Git merges its copy. */
async function pausedDuringMerge(org: ReturnType<typeof fixture>['org']) {
  const { store } = org;
  const wave = store.createWave({ goal: 'core change' });
  const task = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(task);
  const run = org.runWave(wave.waveId, { maxTicks: 100 });
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
    { timeout: 20_000, interval: 10 });
  expect(org.waitGroupEngine.pauseTask('user:test', 'pause', task.taskId)).toMatchObject({ paused: true });
  return { wave, task, summary: await run };
}

it('finishes the task when the check of a merge that the user paused passes, and the next goal merges after it', async () => {
  const { root, org } = fixture('always');
  const { store } = org;
  const { task, summary } = await pausedDuringMerge(org);
  expect(summary.status).toBe('succeeded');
  expect(store.getTask(task.taskId)).toMatchObject({ status: 'succeeded', prePauseStatus: null });
  // Another goal merges into the same repository afterwards, and its own check passes.
  const wave = store.createWave({ goal: 'cli change' });
  const other = store.createTask({ projectId: 'cli', waveId: wave.waveId, assignee: 'cli/a', title: 'cli change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(other);
  expect((await org.runWave(wave.waveId, { maxTicks: 100 })).status).toBe('succeeded');
  expect(git(root, 'log', '--merges', '--format=%h').split('\n').filter(Boolean)).toHaveLength(2);
}, 90_000);

it('keeps a task paused when the check of its merge fails meanwhile, and repairs it once the user resumes it', async () => {
  const { org, turns } = fixture('after a repair');
  const { store } = org;
  const { wave, task, summary } = await pausedDuringMerge(org);
  // The check failed while the task was paused. The repair waits for the user.
  expect(summary.status).toBe('paused');
  expect(store.getTask(task.taskId)).toMatchObject({ status: 'paused', prePauseStatus: 'ready' });
  expect(store.getSetting<{ version: string }>('revisionFeedback:' + task.taskId)?.version).toBeTruthy();
  const before = turns.mock.calls.length;
  org.waitGroupEngine.unpauseTask('user:test', 'resume', task.taskId);
  expect((await org.runWave(wave.waveId, { maxTicks: 100 })).status).toBe('succeeded');
  expect(turns.mock.calls.length).toBeGreaterThan(before);
  expect(store.getTask(task.taskId)!.status).toBe('succeeded');
}, 90_000);
