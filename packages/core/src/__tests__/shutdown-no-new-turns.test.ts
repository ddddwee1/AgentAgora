// The Daemon stops (SIGTERM) while Git merges a copy. shutdown() waits for Git with the store open.
// Does anything new start meanwhile?
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:',
  '  concurrency:',
  '    execution: 1',
  'projects:',
  '  core:',
  '    rootDir: .',
  '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
  '    workers:',
  '      named: { adapter: codex-app-server, model: specialist, effort: max }',
  '  cli:',
  '    rootDir: .',
  '    focusPaths: [packages/cli]',
  '    workers:',
  '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('starts no new turn while shutdown waits for a merge', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  const pm = store.getPrincipal('core/pm')!;
  let shutdownStartedAt = 0, shutdownEndedAt = 0;
  const log: string[] = [];
  env.setTurnHandler(async (turn) => {
    const agent = turn.hostSessionId.split(':')[1];
    log.push(`turn of ${agent} started ${shutdownStartedAt ? 'AFTER shutdown began' : 'before shutdown'}`
      + (shutdownEndedAt ? ' (after it ended)' : ''));
    if (agent === 'core/named') {
      // A long turn that only a cancel ends.
      while (!turn.isCancelled()) await sleep(20);
      return;
    }
    await sleep(200);
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'done', timestamp: Date.now() });
  });

  // Goal A: a copy approved and waiting to be merged; the project's post-merge hook takes 3 seconds.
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

  // Goal D holds the only execution slot with a long turn. Goal B's task (no repository writes) waits for the slot.
  const gd = store.createWave({ goal: 'long analysis' });
  store.createTask({ waveId: gd.waveId, projectId: 'core', assignee: 'core/named', title: 'analyse', acceptanceCriteria: 'ok', repoWrite: false });
  const gb = store.createWave({ goal: 'short analysis' });
  const b = store.createTask({ waveId: gb.waveId, projectId: 'cli', assignee: 'cli/a', title: 'read', acceptanceCriteria: 'ok', repoWrite: false });
  const runD = org.runWave(gd.waveId).catch((e) => ({ error: String(e?.message ?? e) }));
  await vi.waitFor(() => expect(log.length).toBe(1), { timeout: 5000 });
  const runB = org.runWave(gb.waveId).catch((e) => ({ error: String(e?.message ?? e) }));
  await sleep(300);
  expect(store.getTask(b.taskId)!.status).toBe('ready');

  const merging = org.parallel.advance(store.getWave(ga.waveId)!).catch((e) => ({ error: String(e?.message ?? e) }));
  await vi.waitFor(() => expect(store.listUnsettledWorktreeOperations().some((op) => op.operationType === 'merge' && op.phase === 'executing')).toBe(true),
    { timeout: 5000, interval: 10 });

  // SIGTERM: the Daemon shuts the workspace down. (Let the fixture's second shutdown close nothing.)
  const close = org.store.close.bind(org.store);
  let closed = false;
  org.store.close = () => { if (!closed) { closed = true; close(); } };
  shutdownStartedAt = Date.now();
  await org.shutdown();
  shutdownEndedAt = Date.now();
  await Promise.race([Promise.all([runD, runB, merging]), sleep(3000)]);
  expect(log.filter((line) => line.includes('AFTER shutdown began'))).toEqual([]);
}, 30_000);
