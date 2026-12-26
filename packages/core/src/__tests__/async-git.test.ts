// Git runs beside the Daemon, so other work of the Daemon may come between two steps of one operation.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

type Env = ReturnType<typeof makeGitWorkspace>;

/** A task of a goal whose commit in its own copy was approved and waits to be merged. */
function delivered(env: Env, name: string, waveId?: string) {
  const { org } = env;
  const pm = org.store.getPrincipal('core/pm')!;
  const wave = waveId ? org.store.getWave(waveId)! : org.store.createWave({ goal: 'merge ' + name });
  const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: name, acceptanceCriteria: 'ok' });
  const { worktree } = org.worktreeManager.createWorktree(pm, 'copy-' + name, { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
  writeFileSync(join(worktree.worktreePath, name + '.txt'), 'from the member\n');
  git(worktree.worktreePath, 'add', name + '.txt');
  git(worktree.worktreePath, 'commit', '-qm', name);
  pinCheckout(org, worktree);
  org.store.updateTask(task.taskId, { status: 'pending' });
  return { wave, task, worktree };
}

function approvedCopy() {
  const env = makeGitWorkspace();
  const { org } = env;
  const pm = org.store.getPrincipal('core/pm')!;
  const { wave, task, worktree } = delivered(env, 'feature');
  return { env, org, pm, wave, task, worktree };
}

/** Which goal keeps each repository until the check of what it merged there has run. */
const owners = (env: Env) => (env.org.parallel as unknown as { owners: Map<string, string> }).owners;
const merges = (root: string) => git(root, 'log', '--merges', '--format=%h').split('\n').filter(Boolean).length;

const userCommit = (root: string) => {
  writeFileSync(join(root, 'user.txt'), 'from the user\n');
  git(root, 'add', 'user.txt');
  git(root, 'commit', '-qm', 'user commit');
};

describe('Git beside the Daemon', () => {
  it('waits, rather than pausing the task, when another writer takes the repository just before the merge', async () => {
    const { env, org, wave, task, worktree } = approvedCopy();
    const merge = org.worktreeManager.mergeWorktree.bind(org.worktreeManager);
    let lock: { writeGeneration: number } | undefined;
    org.worktreeManager.mergeWorktree = async (...args) => {
      // Another writer, after the merge looked at the repository and before it took it.
      lock ??= org.lockManager.acquire({ targetDir: env.root, intentId: 'other', taskId: 'other', attemptId: 'other', holderAgentId: 'user:test' });
      return merge(...args);
    };
    expect(await org.parallel.advance(org.store.getWave(wave.waveId)!)).toBe(true);
    expect(org.store.getTask(task.taskId)!.status).toBe('pending');
    expect(org.parallel.state(task.taskId)?.issue).toBeUndefined();
    org.lockManager.release(env.root, lock!.writeGeneration, { intentId: 'other' });
    await org.parallel.advance(org.store.getWave(wave.waveId)!);
    expect(org.store.getWorktreeRecord(worktree.worktreeId)!.status).toBe('merged');
    expect(git(env.root, 'show', 'HEAD:feature.txt')).toBe('from the member');
  });

  it('merges nothing when the target moves between its first look and its locks, and the same command merges later', async () => {
    const { env, org, pm, worktree } = approvedCopy();
    const acquire = org.lockManager.acquire.bind(org.lockManager);
    let moved = false;
    org.lockManager.acquire = (input, shared) => {
      const lock = acquire(input, shared);
      if (!moved && input.targetDir === env.root) { moved = true; userCommit(env.root); }
      return lock;
    };
    await expect(org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId }))
      .rejects.toMatchObject({ code: 'MERGE_TARGET_MOVED' });
    expect(git(env.root, 'log', '-1', '--format=%s')).toBe('user commit');
    expect(org.lockManager.inspect(env.root)).toBeNull();
    expect(org.lockManager.inspect(worktree.worktreePath)).toBeNull();
    expect(org.worktreeManager.listWorktreeOperations({ worktreeId: worktree.worktreeId }).map((op) => op.phase)).toEqual(['failed_clean']);
    expect(await org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId })).toMatchObject({ merged: true });
    expect(git(env.root, 'log', '-1', '--format=%s')).toContain('Merge commit');
  });

  it('shows a merge that Git still runs as running here, not as interrupted', async () => {
    const { env, org, pm, worktree } = approvedCopy();
    const hook = join(env.root, '.git/hooks/post-merge');
    writeFileSync(hook, '#!/bin/sh\n[ -n "$WARM" ] && exit 0\nsleep 1\n', { mode: 0o755 });
    execFileSync(hook, { env: { ...process.env, WARM: '1' } });
    const merging = org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId });
    await vi.waitFor(() => expect(org.worktreeManager.findUnsettledOperation({ targetDir: env.root })?.phase).toBe('executing'));
    const op = org.worktreeManager.findUnsettledOperation({ targetDir: env.root })!;
    expect(org.worktreeManager.isOperationActive(op.intentId)).toBe(true);
    expect(await merging).toMatchObject({ merged: true });
    expect(org.worktreeManager.isOperationActive(op.intentId)).toBe(false);
  });

  it('refuses a second removal of a copy while Git removes it', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'remove a copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'work', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    const first = org.worktreeManager.cleanupWorktree(pm, 'remove-1', { worktreeId: worktree.worktreeId });
    await expect(org.worktreeManager.cleanupWorktree(pm, 'remove-2', { worktreeId: worktree.worktreeId }))
      .rejects.toMatchObject({ code: 'WORKTREE_IN_USE' });
    expect((await first).worktree.status).toBe('removed');
  });
});

describe('one repository, several goals', () => {
  it('gives the repository up after a merge that no check follows, so that the next goal merges at once', async () => {
    const env = makeGitWorkspace();
    const one = delivered(env, 'one'), two = delivered(env, 'two');
    await env.org.parallel.advance(env.org.store.getWave(one.wave.waveId)!);
    expect(env.org.store.getWorktreeRecord(one.worktree.worktreeId)!.status).toBe('merged');
    expect(owners(env).size).toBe(0);
    await env.org.parallel.advance(env.org.store.getWave(two.wave.waveId)!);
    expect(env.org.store.getWorktreeRecord(two.worktree.worktreeId)!.status).toBe('merged');
    expect(merges(env.root)).toBe(2);
  });

  it('holds a merge back under its locks when another goal took the repository for its check meanwhile', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const two = delivered(env, 'two');
    const merge = org.worktreeManager.mergeWorktree.bind(org.worktreeManager);
    let raced = false;
    org.worktreeManager.mergeWorktree = async (...args) => {
      // Another goal merged here after this one looked, and is to check what it merged.
      if (!raced) { raced = true; owners(env).set(env.root, 'wave-of-another-goal'); }
      return merge(...args);
    };
    expect(await org.parallel.advance(org.store.getWave(two.wave.waveId)!)).toBe(true);
    expect(merges(env.root)).toBe(0);
    expect(org.store.getTask(two.task.taskId)!.status).toBe('pending');
    expect(org.parallel.state(two.task.taskId)?.issue).toBeUndefined();
    expect(org.lockManager.inspect(env.root)).toBeNull();
    // That check has run.
    owners(env).delete(env.root);
    await org.parallel.advance(org.store.getWave(two.wave.waveId)!);
    expect(org.store.getWorktreeRecord(two.worktree.worktreeId)!.status).toBe('merged');
  });

  it('waits, without starting a merge, while another goal keeps the repository for its check', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const two = delivered(env, 'two');
    owners(env).set(env.root, 'wave-of-another-goal');
    expect(await org.parallel.advance(org.store.getWave(two.wave.waveId)!)).toBe(true);
    expect(org.worktreeManager.listWorktreeOperations({ worktreeId: two.worktree.worktreeId })).toEqual([]);
    expect(org.store.getTask(two.task.taskId)!.status).toBe('pending');
  });

  it('merges no further copy once the run is stopped while Git merges, and leaves the next copy waiting', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const one = delivered(env, 'one');
    const two = delivered(env, 'two', one.wave.waveId);
    const stop = new AbortController();
    const merge = org.worktreeManager.mergeWorktree.bind(org.worktreeManager);
    org.worktreeManager.mergeWorktree = async (...args) => {
      const done = await merge(...args);
      stop.abort();
      return done;
    };
    await org.parallel.advance(org.store.getWave(one.wave.waveId)!, stop.signal);
    expect(merges(env.root)).toBe(1);
    expect(org.store.getTask(two.task.taskId)!.status).toBe('pending');
    expect(org.parallel.state(two.task.taskId)?.issue).toBeUndefined();
  });

  it('sends a task that a problem paused on to verify the next merged version of its goal', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const one = delivered(env, 'one');
    const two = delivered(env, 'two', one.wave.waveId);
    org.store.updateTask(two.task.taskId, { status: 'waiting_dependency' });
    await org.parallel.advance(org.store.getWave(one.wave.waveId)!);
    expect(org.store.getTask(one.task.taskId)!.status).toBe('ready');
    // A problem pauses the first task, with its reason.
    (org.parallel as unknown as { block(task: unknown, data: unknown, error: Error): void })
      .block(org.store.getTask(one.task.taskId), org.parallel.state(one.task.taskId), new Error('合并版本已改变'));
    expect(org.store.getTask(one.task.taskId)!.status).toBe('paused');
    org.store.updateTask(two.task.taskId, { status: 'pending' });
    await org.parallel.advance(org.store.getWave(one.wave.waveId)!);
    expect(merges(env.root)).toBe(2);
    // The second merge supersedes the problem: the first task verifies the combined version.
    expect(org.store.getTask(one.task.taskId)).toMatchObject({ status: 'ready', prePauseStatus: null, pausedAt: null });
    expect(org.parallel.state(one.task.taskId)?.verify).toBe(git(env.root, 'rev-parse', 'HEAD'));
    expect(org.parallel.state(one.task.taskId)?.issue).toBeUndefined();
  });

  it('merges no copy of a task that the user paused while Git merged another copy of the goal', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const one = delivered(env, 'one');
    const two = delivered(env, 'two', one.wave.waveId);
    const merge = org.worktreeManager.mergeWorktree.bind(org.worktreeManager);
    org.worktreeManager.mergeWorktree = async (...args) => {
      const done = await merge(...args);
      if (org.store.getTask(two.task.taskId)!.status === 'pending')
        expect(org.waitGroupEngine.pauseTask('user:test', 'pause-two', two.task.taskId)).toMatchObject({ paused: true });
      return done;
    };
    await org.parallel.advance(org.store.getWave(one.wave.waveId)!);
    expect(merges(env.root)).toBe(1);
    expect(org.store.getWorktreeRecord(two.worktree.worktreeId)!.status).toBe('active');
    expect(org.store.getTask(two.task.taskId)!.status).toBe('paused');
  });
});
