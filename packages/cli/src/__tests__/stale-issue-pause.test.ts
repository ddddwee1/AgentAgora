// A merge is blocked, the user settles it and resumes the task, and then pauses it during the next merge. The reason of
// the old block is gone with the resume, so the pause is taken as the user's own and no repair turn runs during it.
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

it('keeps the pause of the user during a merge, also for a task that a problem paused before and the user resumed', async () => {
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
  // The registered check fails until a repair adds repaired.txt.
  file('tests/check.mjs', "import {existsSync} from 'node:fs';\nprocess.exit(existsSync('repaired.txt') ? 0 : 1);\n");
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
  const { store } = org;
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  let first = true;
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    const path = existsSync(join(cwd, 'core.txt')) ? 'repaired.txt' : 'core.txt';
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    // Meanwhile the user has a file of their own in the repository, not yet committed.
    if (first) { first = false; file('notes.txt', 'user notes\n'); }
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });

  const wave = store.createWave({ goal: 'core change' });
  const task = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(task);
  // 1. The merge waits for the user's file: the task is paused with that reason.
  expect((await org.runWave(wave.waveId, { maxTicks: 100 })).status).toBe('paused');
  const blockedWith = org.parallel.state(task.taskId)?.issue;
  expect(blockedWith).toBeTruthy();
  // 2. The user commits the file and resumes the task, as the README says.
  git(root, 'add', 'notes.txt');
  git(root, 'commit', '-qm', 'user: notes');
  org.waitGroupEngine.unpauseTask('user:test', 'resume', task.taskId);
  const issueAfterResume = org.parallel.state(task.taskId)?.issue ?? null;
  // 3. The goal goes on, and the user pauses the task while Git merges its copy.
  const run = org.runWave(wave.waveId, { maxTicks: 100 });
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
    { timeout: 20_000, interval: 10 });
  expect(org.waitGroupEngine.pauseTask('user:test', 'pause', task.taskId)).toMatchObject({ paused: true });
  const turnsBefore = turns.mock.calls.length;
  const summary = await run;
  const live = store.getTask(task.taskId)!;
  const report = { blockedWith, issueAfterResume, summary: summary.status, status: live.status, prePauseStatus: live.prePauseStatus,
    turnsAfterPause: turns.mock.calls.length - turnsBefore };
  // As for any task paused during its merge: the check fails, the repair waits for the resume.
  expect(report.issueAfterResume).toBeNull();
  expect(report.status).toBe('paused');
  expect(report.turnsAfterPause).toBe(0);
}, 90_000);
