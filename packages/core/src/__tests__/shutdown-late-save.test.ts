// The Daemon stops just as a turn in a private copy ends. Its save runs a pre-commit hook that takes longer than a stop
// waits for a turn whose engine has not let go. The turn is settling, not stuck: the stop waits for its commit and for
// what the turn records, and the store closes after that.
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:', '  concurrency:', '    execution: 1',
  'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
  '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('keeps the store open until the save that ends a turn has committed, also past the wait for turns', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  org.turnWaitOnStop = 1000;
  const gb = store.createWave({ goal: 'change in a copy' });
  const b = store.createTask({ waveId: gb.waveId, projectId: 'cli', assignee: 'cli/a', title: 'change', acceptanceCriteria: 'ok' });
  org.parallel.isolate(b);
  // A pre-commit hook that runs the project's tests, and takes 4 seconds.
  const done = join(env.dir, 'hook-done');
  const hook = join(env.root, '.git/hooks/pre-commit');
  writeFileSync(hook, ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'sleep 4', 'touch ' + JSON.stringify(done), ''].join('\n'), { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const close = org.store.close.bind(org.store);
  let closedWhileHookRan: boolean | undefined;
  org.store.close = () => { if (closedWhileHookRan === undefined) { closedWhileHookRan = !existsSync(done); close(); } };
  let stopping: Promise<void> | undefined;
  env.setTurnHandler(async (turn) => {
    const cwd = store.listWorktreeRecords({ taskId: b.taskId })[0]!.worktreePath;
    writeFileSync(join(cwd, 'cli-work.txt'), 'work of cli/a\n');
    const marker = turn.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1) ?? '';
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'done\n' + marker, timestamp: Date.now() });
    stopping = org.shutdown();
  });
  const errors: unknown[] = [];
  const onRejection = (e: unknown) => { errors.push(e); };
  process.on('unhandledRejection', onRejection);
  void org.runWave(gb.waveId).catch((e) => errors.push(e));
  await vi.waitFor(() => expect(stopping).toBeDefined(), { timeout: 10_000 });
  await stopping;
  await sleep(500);
  process.off('unhandledRejection', onRejection);
  expect(closedWhileHookRan).toBe(false);
  expect(errors).toEqual([]);
  const again = await env.restart();
  const copy = again.store.listWorktreeRecords({ taskId: b.taskId })[0]!.worktreePath;
  expect(git(copy, 'log', '-1', '--format=%s')).toContain('agora: save isolated task');
  expect(again.store.getTask(b.taskId)!.status).not.toBe('needs_reconciliation');
  expect(again.waveTracker.evaluateWaveSummary(gb.waveId).pendingReconciliations).toEqual([]);
}, 40_000);

it('waits for a settling turn that no goal run waits for, until it has saved and recorded its delivery', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  org.turnWaitOnStop = 1000;
  const gb = store.createWave({ goal: 'change in a copy' });
  const b = store.createTask({ waveId: gb.waveId, projectId: 'cli', assignee: 'cli/a', title: 'change', acceptanceCriteria: 'ok' });
  org.parallel.isolate(b);
  await org.parallel.advance(store.getWave(gb.waveId)!);
  expect(org.parallel.state(b.taskId)?.prepared).toBeTruthy();
  const done = join(env.dir, 'hook-done');
  const hook = join(env.root, '.git/hooks/pre-commit');
  writeFileSync(hook, ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'sleep 3', 'touch ' + JSON.stringify(done), ''].join('\n'), { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const close = org.store.close.bind(org.store);
  let closedWhileHookRan: boolean | undefined;
  org.store.close = () => { if (closedWhileHookRan === undefined) { closedWhileHookRan = !existsSync(done); close(); } };
  let stopping: Promise<void> | undefined;
  env.setTurnHandler(async (turn) => {
    const cwd = store.listWorktreeRecords({ taskId: b.taskId })[0]!.worktreePath;
    writeFileSync(join(cwd, 'cli-work.txt'), 'work of cli/a\n');
    const marker = turn.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1) ?? '';
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'done\n' + marker, timestamp: Date.now() });
    stopping = org.shutdown();
  });
  // A single turn, as a direct request starts it: no goal run is there to wait for it.
  const turn = org.dispatchTaskAttempt(b.taskId, { prompt: 'make the change' }).then(() => null, (e) => e);
  await vi.waitFor(() => expect(stopping).toBeDefined(), { timeout: 10_000 });
  await stopping;
  expect(closedWhileHookRan).toBe(false);
  expect(await turn).toBeNull();
  const again = await env.restart();
  const copy = again.store.listWorktreeRecords({ taskId: b.taskId })[0]!.worktreePath;
  expect(git(copy, 'log', '-1', '--format=%s')).toContain('agora: save isolated task');
  expect(again.store.getTask(b.taskId)!.status).not.toBe('needs_reconciliation');
  expect(again.waveTracker.evaluateWaveSummary(gb.waveId).pendingReconciliations).toEqual([]);
}, 40_000);
