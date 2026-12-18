import {pinCheckout} from './reliability-fixtures.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEADLESS_EXIT_CODES } from '@agora/protocol';
import { findPendingMergeReacceptanceForTask, getMergeReacceptanceObligations, }  from '../worktree/reacceptance.js';
import { makeGitWorkspace, git } from './reliability-fixtures.js';

describe('merge acceptance', () => {
    it('keeps pending merge verification visible after task failure', async () => {
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 failure after rejected merge',
        });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Rejected merge then exhausted', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;


        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-bud-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/bud2.txt'), 'bud2\n');
        git(wt.worktreePath, 'add', 'packages/core/bud2.txt');
        git(wt.worktreePath, 'commit', '-m', 'bud2');
        pinCheckout(env.org,wt);
        env.org.worktreeManager.mergeWorktree(pm, 'r6-bud-m2', { worktreeId: wt.worktreeId });
        env.org.store.updateTask(task.taskId, {status: 'failed'});
        expect(env.org.store.getTask(task.taskId)?.status).toBe('failed');

        const summary = env.org.waveTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.reason).toBe('needs_reconciliation');
        expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
        expect(summary.pendingReconciliations[0]).toContain(task.taskId);
      }

      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 duration exhausted autoTree verify',
        });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'AutoTree verify exhausted', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        const headSha = git(env.root, 'rev-parse', 'HEAD');
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: 'refs/heads/dev', verify: headSha });
        env.org.store.updateWave(wave.waveId, { activeDurationMs: 150 });

        env.org.store.updateTask(task.taskId, {status: 'failed'});
        const summary = env.org.waveTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.reason).toBe('needs_reconciliation');
        expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
        expect(summary.pendingReconciliations[0]).toContain(headSha);
      }
    });

    it('[R2-NEW-P0 #1] persists task-level merge reacceptance obligation for automatic worktrees AND preserves it across cleanupWorktree(deleteBranch=false, force=false)', () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r8 autoTree cleanup keeps obligation' });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'AutoTree merge verify', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const worker = env.org.store.getPrincipal('core/named')!;
      const branchRef = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');

      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r8-auto-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/named',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/r8-auto.txt'), 'auto change\n');
      git(wt.worktreePath, 'add', 'packages/core/r8-auto.txt');
      git(wt.worktreePath, 'commit', '-m', 'auto branch commit');
      const shaBranch = git(wt.worktreePath, 'rev-parse', 'HEAD');
      env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: branchRef, approved: shaBranch });

      // Merge automatic worktree -> invokes requireReacceptance(M) inside autoTree branch!
      const merged = env.org.worktreeManager.mergeWorktree(pm, 'r8-auto-merge', {
        worktreeId: wt.worktreeId, approvedSha: shaBranch,
      });
      expect(merged.merged).toBe(true);
      const shaM = merged.mergedCommitSha!;
      const shaFirstParent = git(env.root, 'rev-parse', `${shaM}^1`);

      // Verify durable task-level merge obligation was persisted alongside autoTree.verify!
      const obsAfterMerge = getMergeReacceptanceObligations(env.org.store, task.taskId);
      expect(obsAfterMerge).toHaveLength(1);
      expect(obsAfterMerge[0]!.mergedCommitSha).toBe(shaM);
      expect(obsAfterMerge[0]!.targetBranch).toBe(branchRef);
      expect(findPendingMergeReacceptanceForTask(env.org.store, env.org.store.getTask(task.taskId)!)).not.toBeNull();

      // Remove disk checkout & private branch, then call cleanupWorktree(deleteBranch=false, force=false)
      git(env.root, 'worktree', 'remove', '--force', wt.worktreePath);
      git(env.root, 'branch', '-D', wt.branchName);
      const cleaned = env.org.worktreeManager.cleanupWorktree(pm, 'r8-auto-cleanup', {
        worktreeId: wt.worktreeId,
      });
      expect(cleaned.worktree.status).toBe('removed');
      expect(env.org.store.getSetting('autoTree:' + task.taskId)).toBeUndefined();

      // CRITICAL: task-level merge reacceptance obligation MUST survive cleanup!
      const taskAfterCleanup = env.org.store.getTask(task.taskId)!;
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(1);
      expect(findPendingMergeReacceptanceForTask(env.org.store, taskAfterCleanup)).not.toBeNull();

      expect(env.org.waveTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');
      expect(()=>env.org.submitArtifact(worker,'old',{taskId:task.taskId,attemptId:'stale',
        kind:'git_commit',versionRef:shaFirstParent,checksPassed:true})).toThrow();
    });
});
