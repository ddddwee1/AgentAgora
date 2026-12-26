// Two tasks of one goal merge one after the other, and the user pauses the first while Git merges it. Both wait for the
// host check of the combined version. The task nobody paused leads the check and takes the repair when it fails.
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

it('a task the user paused during its merge does not take the repair of a failed check from a task nobody paused', async () => {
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
  const repairs: string[] = [];
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = opened(id);
    const own = id.replace('/', '-') + '.txt';
    const path = existsSync(join(cwd, own)) ? 'repaired.txt' : own;
    if (path === 'repaired.txt') repairs.push(id);
    writeFileSync(join(cwd, path), 'changed');
    await org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });
  const wave = store.createWave({ goal: 'two changes' });
  const a = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  const b = store.createTask({ projectId: 'cli', waveId: wave.waveId, assignee: 'cli/a', title: 'cli change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(a);
  org.parallel.isolate(b);
  const run = org.runWave(wave.waveId, { maxTicks: 200 });
  // The user pauses A while Git merges A's copy. B's copy merges right after it.
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing' && op.taskId === a.taskId)).toBe(true),
    { timeout: 20_000, interval: 10 });
  org.waitGroupEngine.pauseTask('user:test', 'pause-a', a.taskId);
  const summary = await run;
  const report = { summary: summary.status, reason: summary.reason, a: store.getTask(a.taskId)!.status, b: store.getTask(b.taskId)!.status,
    feedbackA: !!store.getSetting('revisionFeedback:' + a.taskId), feedbackB: !!store.getSetting('revisionFeedback:' + b.taskId),
    bVerify: org.parallel.state(b.taskId)?.verify?.slice(0, 8) ?? null, repairs };
  // B repairs the combined version. A's merge is part of the version that passes in the end: A is done as well,
  // without a turn of its own.
  expect(report.repairs).toEqual(['cli/a']);
  expect(report).toMatchObject({ summary: 'succeeded', a: 'succeeded', b: 'succeeded' });
}, 90_000);
