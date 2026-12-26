// The Daemon stops normally while Git merges a copy beside it.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('a normal stop during a merge leaves the merge settled, not waiting for a person to reconcile it', async () => {
  const env = makeGitWorkspace();
  let { org } = env;
  const pm = org.store.getPrincipal('core/pm')!;
  const wave = org.store.createWave({ goal: 'merge a copy' });
  const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'work', acceptanceCriteria: 'ok' });
  const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
  writeFileSync(join(worktree.worktreePath, 'feature.txt'), 'from the member\n');
  git(worktree.worktreePath, 'add', 'feature.txt');
  git(worktree.worktreePath, 'commit', '-qm', 'feature');
  pinCheckout(org, worktree);
  org.store.updateTask(task.taskId, { status: 'pending' });
  const hook = join(env.root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 2\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });

  const merging = org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId })
    .then((r) => ({ merged: r.merged }), (e) => ({ error: String(e?.message ?? e).slice(0, 120) }));
  await vi.waitFor(() => expect(org.worktreeManager.findUnsettledOperation({ targetDir: env.root })?.phase).toBe('executing'), { timeout: 5000 });
  // A stop of the Daemon (SIGTERM, `agora daemon stop` with no turn running) shuts the workspace down; it starts again later.
  // (The fixture shuts the same workspace down again on restart: let a second close do nothing.)
  const close = org.store.close.bind(org.store);
  let closed = false;
  org.store.close = () => { if (!closed) { closed = true; close(); } };
  await org.shutdown();
  // The stop waited for Git: the merge settled before the store closed.
  expect(await merging).toEqual({ merged: true });
  await sleep(500);
  org = await env.restart();
  const ops = org.worktreeManager.listWorktreeOperations({ worktreeId: worktree.worktreeId });
  expect(ops.map((op) => op.phase)).toEqual(['completed']);
  expect(org.lockManager.inspect(env.root)).toBeNull();
  expect(org.store.getWorktreeRecord(worktree.worktreeId)!.status).toBe('merged');
}, 30_000);

it('lets the save at the end of a turn through a stop, but nothing once the store is about to close', async () => {
  const env = makeGitWorkspace();
  const manager = env.org.worktreeManager;
  const work = vi.fn(async () => 'saved');
  void manager.stop();
  await expect(manager.track(work)).rejects.toMatchObject({ code: 'DAEMON_STOPPING' });
  await expect(manager.track(work, true)).resolves.toBe('saved');
  await manager.stop(true);
  await expect(manager.track(work, true)).rejects.toMatchObject({ code: 'DAEMON_STOPPING' });
  expect(work).toHaveBeenCalledTimes(1);
});
