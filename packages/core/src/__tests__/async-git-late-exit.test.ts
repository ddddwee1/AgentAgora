// Git that finished while the Daemon's event loop was busy past the time limit.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitAsync, gitLimits } from '../worktree/git.js';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

describe('a Git that exited while the event loop was busy', () => {
  it('gitAsync counts it as finished, not as late', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'busy-git-'));
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'echo done', ''].join('\n'), { mode: 0o755 });
    execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
    const path = process.env.PATH;
    process.env.PATH = bin + ':' + path;
    try {
      const reading = gitAsync(bin, ['status'], 300);
      // The Daemon is busy past the time limit; Git has long finished.
      const until = performance.now() + 800;
      while (performance.now() < until) { /* busy */ }
      const outcome = await reading.then((text) => ({ text }), (error) => ({ error: String(error.message), code: error.code, status: error.status }));
      expect(outcome).toEqual({ text: 'done' });
    } finally {
      process.env.PATH = path;
    }
  });

  describe('in a merge', () => {
    const limit = gitLimits.hooks;
    beforeEach(() => { gitLimits.hooks = 1500; });
    afterEach(() => { gitLimits.hooks = limit; });

    it('leaves a merge that Git completed settled, not unknown', async () => {
      const env = makeGitWorkspace();
      const { org } = env, { store } = org;
      const pm = store.getPrincipal('core/pm')!;
      const wave = store.createWave({ goal: 'merge a copy' });
      const task = store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'work', acceptanceCriteria: 'ok' });
      const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
      writeFileSync(join(worktree.worktreePath, 'feature.txt'), 'from the member\n');
      git(worktree.worktreePath, 'add', 'feature.txt');
      git(worktree.worktreePath, 'commit', '-qm', 'feature');
      pinCheckout(org, worktree);
      store.updateTask(task.taskId, { status: 'pending' });
      const merging = org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId })
        .then((r) => ({ merged: r.merged }), (e) => ({ error: String(e.code) + ' ' + String(e.message).slice(0, 160) }));
      // Git merges beside the Daemon; meanwhile other work keeps the event loop busy past the merge's limit.
      await vi.waitFor(() => expect(org.worktreeManager.findUnsettledOperation({ targetDir: env.root })?.phase).toBe('executing'),
        { timeout: 5000, interval: 1 });
      const until = performance.now() + 2500;
      while (performance.now() < until) { /* busy */ }
      const outcome = await merging;
      expect(outcome).toEqual({ merged: true });
    }, 20_000);
  });
});
