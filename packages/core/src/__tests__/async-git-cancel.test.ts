// The user cancels a goal, or pauses a task, while Git merges beside the Daemon.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

it('merges nothing more, and keeps every task cancelled, once the user cancels the goal during a merge', async () => {
  const env = makeGitWorkspace();
  const { org } = env, { store } = org;
  const pm = store.getPrincipal('core/pm')!;
  const wave = store.createWave({ goal: 'two copies' });
  const copies = ['one', 'two'].map((name) => {
    const task = store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: name, acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy-' + name, { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    writeFileSync(join(worktree.worktreePath, name + '.txt'), name + '\n');
    git(worktree.worktreePath, 'add', name + '.txt');
    git(worktree.worktreePath, 'commit', '-qm', name);
    pinCheckout(org, worktree);
    store.updateTask(task.taskId, { status: 'pending' });
    return { task, worktree };
  });
  // A project's post-merge hook that takes a moment.
  const hook = join(env.root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 2\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });

  const run = org.runWave(wave.waveId, { maxTicks: 5 });
  await vi.waitFor(() => expect(org.worktreeManager.findUnsettledOperation({ targetDir: env.root })?.phase).toBe('executing'), { timeout: 5000 });
  org.cancelWave('user:test', 'cancel-during-merge', wave.waveId);
  const summary = await run;
  // After the cancel, no task of the goal should be runnable again and no further copy should be merged.
  expect(copies.map((c) => store.getTask(c.task.taskId)!.status)).toEqual(['cancelled', 'cancelled']);
  expect(git(env.root, 'log', '--format=%s').split('\n').filter((s) => s.startsWith('Merge'))).toHaveLength(1);
  expect(summary.status).toBe('cancelled');
}, 30_000);

it('keeps a task paused that the user paused while Git merged its copy', async () => {
  const env = makeGitWorkspace();
  const { org } = env, { store } = org;
  const pm = store.getPrincipal('core/pm')!;
  const wave = store.createWave({ goal: 'one copy' });
  const task = store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'one', acceptanceCriteria: 'ok' });
  const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
  writeFileSync(join(worktree.worktreePath, 'one.txt'), 'one\n');
  git(worktree.worktreePath, 'add', 'one.txt');
  git(worktree.worktreePath, 'commit', '-qm', 'one');
  pinCheckout(org, worktree);
  store.updateTask(task.taskId, { status: 'pending' });
  const hook = join(env.root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 2\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });
  const advancing = org.parallel.advance(store.getWave(wave.waveId)!);
  await vi.waitFor(() => expect(org.worktreeManager.findUnsettledOperation({ targetDir: env.root })?.phase).toBe('executing'), { timeout: 5000 });
  expect(org.waitGroupEngine.pauseTask('user:test', 'pause-during-merge', task.taskId)).toMatchObject({ paused: true });
  await advancing;
  expect(store.getWorktreeRecord(worktree.worktreeId)!.status).toBe('merged');
  // Still paused. Resumed, it goes on to verify the merged version.
  expect(store.getTask(task.taskId)).toMatchObject({ status: 'paused', prePauseStatus: 'ready' });
  expect(org.parallel.state(task.taskId)?.verify).toBeTruthy();
}, 30_000);
