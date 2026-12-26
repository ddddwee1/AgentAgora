// The user pauses A during its merge, and the check of A's merged version is refused. The reason is recorded and A
// keeps its pause. Another task of the goal merges next: A stays paused and runs no turn, and once the combined version
// passes, A's merge is part of it.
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

it('keeps the pause of the user on a task whose refused check recorded a reason, when another task merges', async () => {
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
  const ran: string[] = [];
  turns.mockImplementation(async (c) => {
    const id = c.hostSessionId.split(':')[1]!;
    ran.push(id);
    const { cwd, principal } = opened(id);
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    let paths: string[];
    if (id === 'core/pm' && !existsSync(join(cwd, 'core.txt'))) {
      // A's change adjusts the test script: the check of A's merged version is refused.
      pkg.scripts.test = 'node tests/check.mjs --reporter=dot';
      writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
      writeFileSync(join(cwd, 'core.txt'), 'changed');
      paths = ['package.json', 'core.txt'];
    } else if (id === 'cli/a' && !existsSync(join(cwd, 'cli.txt'))) {
      // B puts the approved script back and adds its own file.
      pkg.scripts.test = 'node tests/check.mjs';
      writeFileSync(join(cwd, 'package.json'), JSON.stringify(pkg));
      writeFileSync(join(cwd, 'cli.txt'), 'changed');
      paths = ['package.json', 'cli.txt'];
    } else {
      writeFileSync(join(cwd, 'repaired.txt'), 'repaired by ' + id);
      paths = ['repaired.txt'];
    }
    await org.commitCurrentTask(principal, paths, 'save ' + paths.join(' '));
    c.emit({ type: 'turn.completed', hostSessionId: c.hostSessionId, turnId: c.turnId, timestamp: Date.now(), finalText: 'done' });
  });

  const wave = store.createWave({ goal: 'two changes' });
  const a = store.createTask({ projectId: 'core', waveId: wave.waveId, assignee: 'core/pm', title: 'core change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(a);
  // 1. The user pauses A while Git merges its copy. The check of A's version is refused: A keeps the pause, with a reason.
  const first = org.runWave(wave.waveId, { maxTicks: 100 });
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
    { timeout: 20_000, interval: 10 });
  expect(org.waitGroupEngine.pauseTask('user:test', 'pause-a', a.taskId)).toMatchObject({ paused: true });
  await first;
  const afterRefusal = { status: store.getTask(a.taskId)!.status, issue: !!org.parallel.state(a.taskId)?.issue };
  // 2. Another member of the goal works on top of A's version and delivers. A stays paused: nobody resumed it.
  const b = store.createTask({ projectId: 'cli', waveId: wave.waveId, assignee: 'cli/a', title: 'cli change', acceptanceCriteria: 'checked' });
  org.parallel.isolate(b);
  let aAfterMergeOfB: string | undefined;
  const off = org.subscribe({ onPersistentEvent: (ev) => {
    if (ev.eventType === 'worktree.validation_required' && ev.payload.taskId === a.taskId && aAfterMergeOfB === undefined)
      aAfterMergeOfB = store.getTask(a.taskId)!.status;
  } });
  const ranBefore = ran.length;
  const summary = await org.runWave(wave.waveId, { maxTicks: 200 });
  off();
  const report = {
    afterRefusal, aAfterMergeOfB, summary: summary.status,
    aFinal: store.getTask(a.taskId)!.status,
    turnsInSecondRun: ran.slice(ranBefore),
  };
  expect(report.afterRefusal).toEqual({ status: 'paused', issue: true });
  // The user paused A and never resumed it: it takes no model turn.
  expect(report.aAfterMergeOfB).toBe('paused');
  expect(report.turnsInSecondRun).not.toContain('core/pm');
}, 90_000);
