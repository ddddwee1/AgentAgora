// A turn that starts while shutdown waits for Git outlives the store.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:', '  concurrency:', '    execution: 1',
  'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
  '    workers:', '      named: { adapter: codex-app-server, model: specialist, effort: max }',
  '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('leaves nothing for a person to reconcile after a normal stop', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  const pm = store.getPrincipal('core/pm')!;
  let shutdownStarted = false, storeClosed = false;
  const events: string[] = [];
  env.setTurnHandler(async (turn) => {
    const agent = turn.hostSessionId.split(':')[1];
    if (agent === 'core/named') { while (!turn.isCancelled()) await sleep(20); return; }
    events.push('cli/a turn started ' + (shutdownStarted ? 'during shutdown' : 'before shutdown'));
    // An ordinary turn: longer than the wait for Git.
    await sleep(5000);
    events.push('cli/a turn ends ' + (storeClosed ? 'after the store closed' : 'with the store open'));
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'done', timestamp: Date.now() });
  });
  const ga = store.createWave({ goal: 'merge a copy' });
  const a = store.createTask({ waveId: ga.waveId, projectId: 'core', assignee: 'core/pm', title: 'work', acceptanceCriteria: 'ok' });
  const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: a.taskId, agentId: 'core/pm' });
  writeFileSync(join(worktree.worktreePath, 'feature.txt'), 'from the member\n');
  git(worktree.worktreePath, 'add', 'feature.txt');
  git(worktree.worktreePath, 'commit', '-qm', 'feature');
  pinCheckout(org, worktree);
  store.updateTask(a.taskId, { status: 'pending' });
  const hook = join(env.root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 3\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const gd = store.createWave({ goal: 'long analysis' });
  store.createTask({ waveId: gd.waveId, projectId: 'core', assignee: 'core/named', title: 'analyse', acceptanceCriteria: 'ok', repoWrite: false });
  const gb = store.createWave({ goal: 'short analysis' });
  const b = store.createTask({ waveId: gb.waveId, projectId: 'cli', assignee: 'cli/a', title: 'read', acceptanceCriteria: 'ok', repoWrite: false });
  void org.runWave(gd.waveId).catch(() => undefined);
  await vi.waitFor(() => expect(store.listTasks({ waveId: gd.waveId })[0]!.status).toBe('running'), { timeout: 5000 });
  void org.runWave(gb.waveId).catch(() => undefined);
  await sleep(300);
  void org.parallel.advance(store.getWave(ga.waveId)!).catch(() => undefined);
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
    { timeout: 5000, interval: 10 });
  const close = org.store.close.bind(org.store);
  org.store.close = () => { if (!storeClosed) { storeClosed = true; close(); } };
  shutdownStarted = true;
  await org.shutdown();
  await sleep(3000);
  const again = await env.restart();
  const task = again.store.getTask(b.taskId)!;
  const summary = again.waveTracker.evaluateWaveSummary(gb.waveId);
  expect(summary.pendingReconciliations).toEqual([]);
}, 40_000);
