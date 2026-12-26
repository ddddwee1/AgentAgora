// A goal whose task works in the shared checkout meets another goal's merge that Git still runs.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('a goal with a shared-checkout task keeps waiting while another goal merges into the same repository', async () => {
  const env = makeGitWorkspace();
  const { org } = env, { store } = org;
  const pm = store.getPrincipal('core/pm')!;
  // Goal 1: a copy approved and waiting to be merged.
  const g1 = store.createWave({ goal: 'merge a copy' });
  const a = store.createTask({ waveId: g1.waveId, projectId: 'core', assignee: 'core/pm', title: 'work', acceptanceCriteria: 'ok' });
  const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: a.taskId, agentId: 'core/pm' });
  writeFileSync(join(worktree.worktreePath, 'feature.txt'), 'from the member\n');
  git(worktree.worktreePath, 'add', 'feature.txt');
  git(worktree.worktreePath, 'commit', '-qm', 'feature');
  pinCheckout(org, worktree);
  store.updateTask(a.taskId, { status: 'pending' });
  // A post-merge hook that takes a while, as a project's hooks may.
  const hook = join(env.root, '.git/hooks/post-merge');
  writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 3\n', { mode: 0o755 });
  execFileSync(hook, { env: { ...process.env, WARM: '1' } });

  // Goal 2: an ordinary task of another member in the shared checkout.
  const g2 = store.createWave({ goal: 'shared checkout work' });
  const t = store.createTask({ waveId: g2.waveId, projectId: 'cli', assignee: 'cli/a', title: 'edit', acceptanceCriteria: 'ok' });
  const dispatched: string[] = [];
  env.setTurnHandler(async (turn) => {
    dispatched.push(turn.hostSessionId);
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'done', timestamp: Date.now() });
  });

  const merging = org.parallel.advance(store.getWave(g1.waveId)!);
  await vi.waitFor(() => expect(org.worktreeManager.findUnsettledOperation({ targetDir: env.root })?.phase).toBe('executing'), { timeout: 5000 });
  const started = Date.now();
  const second = await Promise.race([org.runWave(g2.waveId).then((s) => ({ ...s, returnedAfterMs: Date.now() - started })),
    sleep(10_000).then(() => ({ status: 'still driving', returnedAfterMs: Date.now() - started }))]);
  await merging;
  await sleep(1500);
  // The goal waited for the merge and then ran its task.
  expect(second.status).not.toBe('running');
  expect(store.getTask(t.taskId)!.status).not.toBe('ready');
  expect(dispatched.length).toBeGreaterThan(0);
}, 30_000);
