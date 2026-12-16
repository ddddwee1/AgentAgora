import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorktreeSimulatedCrashError } from '../index.js';
import { makeGitWorkspace, git, expectErrorCode } from './reliability-fixtures.js';

describe('worktree journal', () => {
    it('persists prepare intent before Git, protects lock across crash/boot, blocks blind retry, and recovers via verified reconciliation', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'parallel prepare crash' });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Core work',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'cli',
        title: 'CLI work',
        assignee: 'cli/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });

      // Allocate automatic worktrees cleanly, then force t1 into an unprepared state to test prepare crash!
      for (const t of env.org.store.listTasks({waveId:wave.waveId})) env.org.parallel.isolate(t);
      await env.org.parallel.advance(wave);
      const auto1 = env.org.parallel.state(t1.taskId)!;
      const wt1 = env.org.store.getWorktreeRecord(auto1.id)!;
      const baseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined });

      // 1) Crash right AFTER persisting intent + lock and BEFORE Git/deps execute
      let crashedIntentId = '';
      try {
        await env.org.parallel.prepareTask(t1.taskId, { crashPoint: 'after_intent_before_git' });
        expect.unreachable('Expected WorktreeSimulatedCrashError');
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crashedIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      const opBeforeBoot = env.org.store.getWorktreeOperationIntent(crashedIntentId)!;
      expect(opBeforeBoot).toMatchObject({
        operationType: 'prepare',
        worktreeId: wt1.worktreeId,
        taskId: t1.taskId,
        originalBranch: 'refs/heads/' + wt1.branchName,
        originalHeadSha: baseSha,
        targetVersion: baseSha,
        phase: 'prepared_intent',
      });
      expect(env.org.lockManager.inspect(wt1.worktreePath)?.writeGeneration).toBe(opBeforeBoot.writeGeneration);

      // 2) Restart: boot() transitions intent -> unknown, upgrades lock -> reconciliation_protected, pauses task
      const restarted = await env.restart();
      const opAfterBoot = restarted.store.getWorktreeOperationIntent(crashedIntentId)!;
      expect(opAfterBoot.phase).toBe('unknown');
      expect(restarted.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');
      expect(restarted.store.getTask(t1.taskId)?.status).toBe('paused');

      // 3) Blind retry / dispatch / cleanup MUST be rejected while unknown!
      await expect(restarted.parallel.prepareTask(t1.taskId)).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      const pm = restarted.store.getPrincipal('core/pm')!;
      expect(() =>
        restarted.worktreeManager.cleanupWorktree(pm, 'cmd-cleanup-blocked', { worktreeId: wt1.worktreeId }),
      ).toThrow(/unknown|WORKTREE_OPERATION_UNKNOWN/i);

      // 4) Stale writeGeneration is rejected
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-stale', {
          intentId: crashedIntentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: opAfterBoot.writeGeneration + 99,
        }),
      ).toThrow(/writeGeneration/i);

      // 5) Observe reports clean pre-operation Git state; confirm_aborted releases protected lock
      const obs = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-obs', {
        intentId: crashedIntentId,
        action: 'observe',
      });
      expect(obs.lockReleased).toBe(false);
      expect(obs.inspection.git.matchesOriginalHead).toBe(true);
      expect(restarted.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');

      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-abort', {
        intentId: crashedIntentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: opAfterBoot.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.intent.phase).toBe('reconciled');
      expect(restarted.lockManager.inspect(wt1.worktreePath)).toBeNull();

      // 6) Now unpause and verify prepare mutating dirty tree enters unknown + reconciliation_protected instead of releasing lock!
      restarted.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });
      await expect(
        restarted.parallel.prepareTask(t1.taskId, {
          installDeps: async (dir) => {
            writeFileSync(join(dir, 'mutated-by-install.txt'), 'dirty');
          },
        }),
      ).rejects.toMatchObject({ code: 'WORKTREE_OPERATION_UNKNOWN' });

      const dirtyOp = restarted.worktreeManager
        .listWorktreeOperations({ worktreeId: wt1.worktreeId })
        .find((o) => o.phase === 'unknown')!;
      expect(dirtyOp).toBeTruthy();
      expect(restarted.lockManager.inspect(wt1.worktreePath)?.status).toBe('reconciliation_protected');
      // confirm_aborted MUST refuse until dirty file is cleaned!
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-dirty-refuse', {
          intentId: dirtyOp.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: dirtyOp.writeGeneration,
        }),
      ).toThrow(/clean pre-operation/i);
      // Clean up manually, then confirm_aborted succeeds and fresh prepare succeeds!
      rmSync(join(wt1.worktreePath, 'mutated-by-install.txt'));
      const rec2 = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-dirty-ok', {
        intentId: dirtyOp.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: dirtyOp.writeGeneration,
      });
      expect(rec2.lockReleased).toBe(true);
      await restarted.parallel.prepareTask(t1.taskId);
      expect(restarted.parallel.state(t1.taskId)?.prepared).toBe(baseSha);
      expect(t2.taskId).toBeTruthy();
    });

    it('persists merge intent before Git, survives crash after Git commit without losing lock/state, blocks blind retry, and settles on verified confirm_completed', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'merge crash recovery' });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Core feature',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'cli',
        title: 'CLI sibling',
        assignee: 'cli/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      for (const t of env.org.store.listTasks({waveId:wave.waveId})) env.org.parallel.isolate(t);
      await env.org.parallel.advance(wave);
      env.org.cancelTask('user:op', 'cancel-t2', t2.taskId);

      const wt1 = env.org.store.getWorktreeRecord(env.org.parallel.state(t1.taskId)!.id)!;
      const originalRootHead = git(env.root, 'rev-parse', 'HEAD');
      writeFileSync(join(wt1.worktreePath, 'packages/core/feature.txt'), 'hello m2\n');
      git(wt1.worktreePath, 'add', 'packages/core/feature.txt');
      git(wt1.worktreePath, 'commit', '-m', 'core feature');
      const approvedSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');

      const auto1 = env.org.parallel.state(t1.taskId)!;
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, approved: approvedSha });
      env.org.store.updateTask(t1.taskId, { status: 'pending' });

      // Simulate crash RIGHT AFTER `git merge` landed on disk and BEFORE SQLite settlement commits!
      const pm = env.org.store.getPrincipal('core/pm')!;
      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'cmd-merge-1', {
          worktreeId: wt1.worktreeId,
          crashPoint: 'after_git_before_commit',
        });
        expect.unreachable('Expected WorktreeSimulatedCrashError');
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        mergeIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      // Git already merged on disk, while SQLite worktree is still `active` and lock + intent persist!
      const mergedDiskHead = git(env.root, 'rev-parse', 'HEAD');
      expect(mergedDiskHead).not.toBe(originalRootHead);
      expect(env.org.store.getWorktreeRecord(wt1.worktreeId)?.status).toBe('active');
      expect(env.org.lockManager.inspect(env.root)?.intentId).toBe(mergeIntentId);

      // Restart -> boot recovers intent to `unknown` and lock to `reconciliation_protected`, does NOT auto-rollback Git!
      const restarted = await env.restart();
      expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedDiskHead);
      const recoveredOp = restarted.store.getWorktreeOperationIntent(mergeIntentId)!;
      expect(recoveredOp).toMatchObject({
        operationType: 'merge',
        worktreeId: wt1.worktreeId,
        originalBranch: 'refs/heads/dev',
        originalHeadSha: originalRootHead,
        approvedSha,
        phase: 'unknown',
      });
      expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // Blind retry (same OR different commandId) MUST fail cleanly without touching Git!
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-1', { worktreeId: wt1.worktreeId }),
      ).toThrow(/unknown|reconcile/i);
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-2', { worktreeId: wt1.worktreeId }),
      ).toThrow(/unknown|reconcile/i);

      // Wrong reconciliation action `confirm_aborted` MUST be rejected because merge already landed!
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-wrong-abort', {
          intentId: mergeIntentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: recoveredOp.writeGeneration,
        }),
      ).toThrow(/pre-operation/i);

      // Inspection detects completed merge; `confirm_completed` settles worktree, releases lock, and schedules [VERIFY_MERGE]!
      const inspection = restarted.worktreeManager.inspectWorktreeOperation(mergeIntentId);
      expect(inspection.git.branchMergedIntoHead).toBe(true);
      expect(inspection.suggestedAction).toBe('confirm_completed');

      const settled = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-confirm-merge', {
        intentId: mergeIntentId,
        action: 'confirm_completed',
        expectedWriteGeneration: recoveredOp.writeGeneration,
      });
      expect(settled.lockReleased).toBe(true);
      expect(settled.intent.phase).toBe('reconciled');
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.store.getWorktreeRecord(wt1.worktreeId)).toMatchObject({
        status: 'merged',
        mergedIntoCommitSha: mergedDiskHead,
      });
      expect(restarted.parallel.state(t1.taskId)?.verify).toBe(mergedDiskHead);
      expect(restarted.store.getTask(t1.taskId)?.status).toBe('ready');
    });

    it('keeps lock reconciliation_protected when merge fails without a verifiable clean conflict abort', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'merge unknown error' });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Conflict task',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-create-1', {
        projectId: 'core',
        taskId: t1.taskId,
        agentId: 'core/pm',
      });
      // Delete the branch ref after creation -> git merge fails without MERGE_HEAD / conflicted files!
      // Instead simulate by creating a conflicting file AND making repoRoot un-mergeable via untracked collision!
      writeFileSync(join(wt.worktreePath, 'clash.txt'), 'from worktree\n');
      git(wt.worktreePath, 'add', 'clash.txt');
      git(wt.worktreePath, 'commit', '-m', 'add clash');
      // Place an untracked file with the same name in repoRoot -> git merge refuses with non-conflict error (0 unmerged files)!
      writeFileSync(join(env.root, 'clash.txt'), 'untracked local user file\n');

      expect(() =>
        env.org.worktreeManager.mergeWorktree(pm, 'merge-untracked-clash', { worktreeId: wt.worktreeId }),
      ).toThrow(/WORKTREE_OPERATION_UNKNOWN|verifiable/i);

      const unknownOp = env.org.worktreeManager
        .listWorktreeOperations({ worktreeId: wt.worktreeId })
        .find((o) => o.phase === 'unknown')!;
      expect(unknownOp).toBeTruthy();
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // Remove blocking untracked file, inspect, confirm_aborted -> lock releases cleanly!
      rmSync(join(env.root, 'clash.txt'));
      const rec = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rec-untracked', {
        intentId: unknownOp.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: unknownOp.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
    });

    it('[P0-1] blocks immediate and post-restart dispatch on manual worktrees with unknown merge without starting provider or mutating source HEAD/index, and protects autoCommit source dir', async () => {
      let providerStarts = 0;
      const env = makeGitWorkspace({
        onTurn: async (ctx) => {
          providerStarts++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ran', timestamp: 1 });
        },
      });
      const wave = env.org.store.createWave({ goal: 'manual wt unknown' });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Manual worktree task',
        assignee: 'core/pm',
        acceptor: 'chief',
        acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'manual-wt-create', {
        projectId: 'core',
        taskId: t1.taskId,
        agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'clash.txt'), 'manual worktree change\n');
      git(wt.worktreePath, 'add', 'clash.txt');
      git(wt.worktreePath, 'commit', '-m', 'manual change');
      const srcHeadBefore = git(wt.worktreePath, 'rev-parse', 'HEAD');
      const srcTreeBefore = git(wt.worktreePath, 'write-tree');

      // Untracked collision in repoRoot forces merge into `unknown`!
      writeFileSync(join(env.root, 'clash.txt'), 'local untracked\n');
      let mergeErr: unknown;
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'manual-merge-clash', { worktreeId: wt.worktreeId });
      } catch (err) {
        mergeErr = err;
      }
      expect(mergeErr).toMatchObject({ code: 'WORKTREE_OPERATION_UNKNOWN' });

      // Both repoRoot AND source worktree directory locks are reconciliation_protected!
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
      expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

      // 1) Immediate dispatch MUST be rejected without launching provider or changing source HEAD/index!
      await expect(env.org.dispatchTaskAttempt(t1.taskId, { prompt: 'immediate write' })).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      expect(providerStarts).toBe(0);
      expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(srcHeadBefore);
      expect(git(wt.worktreePath, 'write-tree')).toBe(srcTreeBefore);
      expect(git(wt.worktreePath, 'status', '--porcelain')).toBe('');

      // 2) Restart -> boot pauses the manual worktree task AND keeps BOTH locks protected!
      const restarted = await env.restart();
      expect(restarted.store.getTask(t1.taskId)).toMatchObject({ status: 'paused', prePauseStatus: 'ready' });
      expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
      expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

      // Even if manually unpaused while intent is unknown, dispatch MUST still reject before starting provider!
      restarted.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });
      await expect(restarted.dispatchTaskAttempt(t1.taskId, { prompt: 'post-restart write' })).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      expect(providerStarts).toBe(0);
      expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(srcHeadBefore);
      expect(git(wt.worktreePath, 'write-tree')).toBe(srcTreeBefore);

      // Reconcile clean abort -> releases BOTH locks, then verify autoCommit also locks source dir in Phase 1!
      rmSync(join(env.root, 'clash.txt'));
      const unknownOp = restarted.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'manual-rec-abort', {
        intentId: unknownOp.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: unknownOp.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();

      // Phase 1 autoCommit source-dir protection: crash after intent before git -> source dir is locked!
      writeFileSync(join(wt.worktreePath, 'dirty-for-autocommit.txt'), 'pending\n');
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'manual-autocommit-lock', {
          worktreeId: wt.worktreeId,
          autoCommitMessage: 'auto commit dirty',
          crashPoint: 'after_intent_before_git',
        }),
      ).toThrow(WorktreeSimulatedCrashError);
      expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('held');
      await expect(restarted.dispatchTaskAttempt(t1.taskId, { prompt: 'during autocommit' })).rejects.toMatchObject({
        code: 'WORKTREE_OPERATION_UNKNOWN',
      });
      expect(providerStarts).toBe(0);
    });

    it('[P1-1] rejects invalid/missing reconcile actions, non-numeric/missing generations, missing lock, wrong owner, and rolls back when lock release returns false', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'p1-1 lock guard' });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Guard', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'p11-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'clash.txt'), 'a\n');
      git(wt.worktreePath, 'add', 'clash.txt');
      git(wt.worktreePath, 'commit', '-m', 'c');
      writeFileSync(join(env.root, 'clash.txt'), 'u\n');
      expect(() => env.org.worktreeManager.mergeWorktree(pm, 'p11-merge', { worktreeId: wt.worktreeId })).toThrow();
      rmSync(join(env.root, 'clash.txt'));

      const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      expect(op.phase).toBe('unknown');

      // 1) Invalid or missing action MUST NOT fall through to confirm_aborted!
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-act-1', {
          intentId: op.intentId,
          action: 'typo' as unknown as 'observe',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/INVALID_RECONCILE_ACTION|Invalid worktree reconcile action/i);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-act-2', {
          intentId: op.intentId,
          action: undefined as unknown as 'observe',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/INVALID_RECONCILE_ACTION|Invalid worktree reconcile action/i);
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // 2) Missing or non-numeric generation on mutating action MUST reject!
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-gen-missing', {
          intentId: op.intentId,
          action: 'confirm_aborted',
        }),
      ).toThrow(/WRITE_GENERATION_REQUIRED|numeric expectedWriteGeneration/i);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'bad-gen-str', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: '1' as unknown as number,
        }),
      ).toThrow(/INVALID_WRITE_GENERATION|positive safe integer/i);

      // 3) lockManager.release returning false MUST roll back ENTIRE transaction (intent stays unknown)!
      const releaseSpy = vi.spyOn(env.org.lockManager, 'release').mockReturnValueOnce(false);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'rel-false', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/WORKTREE_LOCK_RELEASE_FAILED|Failed to release/i);
      releaseSpy.mockRestore();
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');
      expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');

      // 4) Wrong lock owner (different intentId / holderAgentId) MUST reject and preserve foreign lock!
      const origLock = env.org.store.getDirectoryLock(env.root)!;
      env.org.store.deleteDirectoryLock(env.root, origLock.writeGeneration);
      env.org.store.insertDirectoryLock({
        ...origLock,
        intentId: 'foreign-intent',
        holderAgentId: 'cli/pm',
      });
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'wrong-owner', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/WORKTREE_LOCK_OWNERSHIP_MISMATCH|held by intent/i);
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');
      expect(env.org.store.getDirectoryLock(env.root)?.intentId).toBe('foreign-intent');

      // 5) Missing lock MUST reject and keep intent unknown!
      env.org.store.deleteDirectoryLock(env.root, origLock.writeGeneration);
      expect(() =>
        env.org.worktreeManager.reconcileWorktreeOperation(pm, 'missing-lock', {
          intentId: op.intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        }),
      ).toThrow(/WORKTREE_LOCK_MISSING|is missing/i);
      expect(env.org.store.getWorktreeOperationIntent(op.intentId)?.phase).toBe('unknown');

      // Restore original lock -> valid confirm_aborted succeeds cleanly!
      env.org.store.insertDirectoryLock(origLock);
      const ok = env.org.worktreeManager.reconcileWorktreeOperation(pm, 'valid-abort', {
        intentId: op.intentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: op.writeGeneration,
      });
      expect(ok.lockReleased).toBe(true);
      expect(ok.intent.phase).toBe('reconciled');
    });

    it('[P1-2] refuses confirm_completed on initial prepare crash or interrupted install without receipt and requires stop confirmation before safe redo', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'p1-2 prepare receipt' });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Prep 1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'cli', title: 'Prep 2', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      for (const t of env.org.store.listTasks({waveId:wave.waveId})) env.org.parallel.isolate(t);
      await env.org.parallel.advance(wave);
      env.org.cancelTask('user:op', 'stop-t2', t2.taskId);

      const auto1 = env.org.parallel.state(t1.taskId)!;
      const wt1 = env.org.store.getWorktreeRecord(auto1.id)!;
      const baseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
      writeFileSync(join(wt1.worktreePath, '.gitignore'), 'node_modules/\n');
      git(wt1.worktreePath, 'add', '.gitignore');
      git(wt1.worktreePath, 'commit', '-m', 'ignore node_modules');
      const nextBaseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
      env.org.store.updateWorktreeRecord(wt1.worktreeId, { headCommitSha: nextBaseSha });
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined, verify: nextBaseSha });

      // Branch 1: Initial prepare crashes immediately after intent persisted (originalHeadSha === targetVersion, Git clean, NO deps installed!)
      let crash1Intent = '';
      try {
        await env.org.parallel.prepareTask(t1.taskId, { crashPoint: 'after_intent_before_git' });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crash1Intent = (err as WorktreeSimulatedCrashError).intentId;
      }

      const r1 = await env.restart();
      const pm1 = r1.store.getPrincipal('core/pm')!;
      const op1 = r1.store.getWorktreeOperationIntent(crash1Intent)!;
      const obs1 = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-obs-1', {
        intentId: crash1Intent,
        action: 'observe',
      });
      expect(obs1.inspection.git.matchesTargetVersion).toBe(true);
      expect(obs1.inspection.depsReceiptValid).toBe(false);
      // MUST NOT suggest confirm_completed!
      expect(obs1.inspection.suggestedAction).toBe('confirm_aborted');
      // Kernel MUST reject confirm_completed!
      expect(() =>
        r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-bad-complete-1', {
          intentId: crash1Intent,
          action: 'confirm_completed',
          expectedWriteGeneration: op1.writeGeneration,
        }),
      ).toThrow(/receipt|WORKTREE_RECONCILE_MISMATCH/i);
      expect(r1.parallel.state(t1.taskId)?.prepared).toBeUndefined();

      // Reconcile confirm_aborted -> safe redo actually invokes installDeps!
      r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p12-abort-1', {
        intentId: crash1Intent,
        action: 'confirm_aborted',
        expectedWriteGeneration: op1.writeGeneration,
      });
      r1.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });

      // Branch 2: Install interrupted mid-way (`during_install` leaving gitignored partial node_modules & unconfirmed old process!)
      let crash2Intent = '';
      try {
        await r1.parallel.prepareTask(t1.taskId, {
          crashPoint: 'during_install',
          simulatedProcessPid: process.pid,
          installDeps: async (dir) => {
            mkdirSync(join(dir, 'node_modules/partial-pkg'), { recursive: true });
            writeFileSync(join(dir, 'node_modules/partial-pkg/index.js'), '// incomplete\n');
          },
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crash2Intent = (err as WorktreeSimulatedCrashError).intentId;
      }

      const r2 = await env.restart();
      const pm2 = r2.store.getPrincipal('core/pm')!;
      const op2 = r2.store.getWorktreeOperationIntent(crash2Intent)!;
      const obsLive = r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-obs-live', {
        intentId: crash2Intent,
        action: 'observe',
      });
      expect(obsLive.inspection.depsReceiptValid).toBe(false);
      expect(obsLive.inspection.processRunning).toBe(true);
      expect(obsLive.inspection.suggestedAction).toBe('manual_cleanup_required');
      // Both confirm_completed AND confirm_aborted MUST reject while old process PID is alive!
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-live-complete', {
          intentId: crash2Intent,
          action: 'confirm_completed',
          expectedWriteGeneration: op2.writeGeneration,
        }),
      ).toThrow(/STILL_RUNNING|still running/i);
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-live-abort', {
          intentId: crash2Intent,
          action: 'confirm_aborted',
          expectedWriteGeneration: op2.writeGeneration,
          confirmedStopped: true,
        }),
      ).toThrow(/STILL_RUNNING|still running/i);

      // Simulate old process no longer tracked by live PID (unknown stop state) -> MUST still require stop confirmation!
      r2.store.updateWorktreeOperationIntent(crash2Intent, { processPid: null, processStopped: false });
      const obsUnconfirmed = r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-obs-unconf', {
        intentId: crash2Intent,
        action: 'observe',
      });
      expect(obsUnconfirmed.inspection.processStopped).toBe(false);
      expect(obsUnconfirmed.inspection.suggestedAction).toBe('manual_cleanup_required');
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-unconf-abort', {
          intentId: crash2Intent,
          action: 'confirm_aborted',
          expectedWriteGeneration: op2.writeGeneration,
        }),
      ).toThrow(/WORKTREE_PROCESS_STOP_UNCONFIRMED|termination is confirmed/i);

      // R1-P1-1: observe is strictly read-only and MUST reject confirmedStopped=true without mutating processStopped!
      expect(() =>
        r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-obs-stopped-reject', {
          intentId: crash2Intent,
          action: 'observe',
          confirmedStopped: true,
        }),
      ).toThrow(/read-only|OBSERVE_READ_ONLY|confirmedStopped/i);
      expect(r2.store.getWorktreeOperationIntent(crash2Intent)?.processStopped).toBe(false);

      // Operator confirms old process stopped atomically via confirm_aborted WITH expectedWriteGeneration + confirmedStopped=true!
      r2.worktreeManager.reconcileWorktreeOperation(pm2, 'p12-abort-2', {
        intentId: crash2Intent,
        action: 'confirm_aborted',
        expectedWriteGeneration: op2.writeGeneration,
        confirmedStopped: true,
      });
      r2.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });

      // Branch 3: Crash AFTER installDeps succeeded & durable receipt persisted -> observe suggests confirm_completed and succeeds!
      let installRanCount = 0;
      let crash3Intent = '';
      try {
        await r2.parallel.prepareTask(t1.taskId, {
          crashPoint: 'after_git_before_commit',
          installDeps: async () => {
            installRanCount++;
          },
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        crash3Intent = (err as WorktreeSimulatedCrashError).intentId;
      }
      expect(installRanCount).toBe(1);

      const r3 = await env.restart();
      const pm3 = r3.store.getPrincipal('core/pm')!;
      const op3 = r3.store.getWorktreeOperationIntent(crash3Intent)!;
      const obs3 = r3.worktreeManager.reconcileWorktreeOperation(pm3, 'p12-obs-3', {
        intentId: crash3Intent,
        action: 'observe',
      });
      expect(obs3.inspection.depsReceiptValid).toBe(true);
      expect(obs3.inspection.suggestedAction).toBe('confirm_completed');
      const ok3 = r3.worktreeManager.reconcileWorktreeOperation(pm3, 'p12-complete-3', {
        intentId: crash3Intent,
        action: 'confirm_completed',
        expectedWriteGeneration: op3.writeGeneration,
      });
      expect(ok3.lockReleased).toBe(true);
      expect(r3.parallel.state(t1.taskId)?.prepared).toBe(nextBaseSha);
      expect(baseSha).toBeTruthy();
    });

    it('[R1-P1-1] rejects observe + confirmedStopped and rolls back processStopped on invalid lock/gen/owner/phase', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p1-1 observe readonly' });
      const t1 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Core', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const t2 = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'cli', title: 'CLI', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      for (const t of env.org.store.listTasks({waveId:wave.waveId})) env.org.parallel.isolate(t);
      await env.org.parallel.advance(wave);
      expect(t2.taskId).toBeTruthy();
      const auto1 = env.org.parallel.state(t1.taskId)!;
      const wt1 = env.org.store.getWorktreeRecord(auto1.id)!;
      env.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined });

      let intentId = '';
      try {
        await env.org.parallel.prepareTask(t1.taskId, { crashPoint: 'during_install' });
        expect.unreachable();
      } catch (err) {
        intentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      const pm = env.org.store.getPrincipal('core/pm')!;
      // Phase is still `executing` (NOT `unknown`) and processStopped=false!
      expect(env.org.store.getWorktreeOperationIntent(intentId)?.phase).toBe('executing');
      expect(env.org.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);

      // 1) Non-unknown phase (`executing`): observe+confirmedStopped AND confirm_aborted+confirmedStopped MUST reject & keep processStopped=false
      const opExec = env.org.store.getWorktreeOperationIntent(intentId)!;
      expectErrorCode(
        () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'p11-obs-exec', {
          intentId, action: 'observe', confirmedStopped: true,
        }),
        'OBSERVE_READ_ONLY',
      );
      expectErrorCode(
        () => env.org.worktreeManager.reconcileWorktreeOperation(pm, 'p11-abort-exec', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opExec.writeGeneration, confirmedStopped: true,
        }),
        'WORKTREE_OPERATION_NOT_UNKNOWN',
      );
      expect(env.org.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);

      // Restart -> transitions to `unknown`, processStopped stays false
      const r1 = await env.restart();
      const pm1 = r1.store.getPrincipal('core/pm')!;
      const opUnk = r1.store.getWorktreeOperationIntent(intentId)!;
      expect(opUnk.phase).toBe('unknown');
      expect(opUnk.processStopped).toBe(false);

      // 2) Missing writeGeneration or stale writeGeneration -> rejected, processStopped stays false
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-obs-unk', {
          intentId, action: 'observe', confirmedStopped: true,
        }),
        'OBSERVE_READ_ONLY',
      );
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-no-gen', {
          intentId, action: 'confirm_aborted', confirmedStopped: true,
        }),
        'WRITE_GENERATION_REQUIRED',
      );
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-bad-gen', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opUnk.writeGeneration + 5, confirmedStopped: true,
        }),
        'STALE_WRITE_GENERATION',
      );
      expect(r1.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);

      // 3) Missing lock -> confirm_aborted+confirmedStopped rejected & rolled back, processStopped stays false!
      r1.store.deleteDirectoryLock(wt1.worktreePath, opUnk.writeGeneration);
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-no-lock', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opUnk.writeGeneration, confirmedStopped: true,
        }),
        'WORKTREE_LOCK_MISSING',
      );
      expect(r1.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);
      expect(r1.store.getWorktreeOperationIntent(intentId)?.phase).toBe('unknown');

      // 4) Wrong lock owner -> confirm_aborted+confirmedStopped rejected & rolled back, processStopped stays false!
      r1.store.insertDirectoryLock({
        targetDir: wt1.worktreePath,
        writeGeneration: opUnk.writeGeneration,
        intentId: 'foreign-intent',
        attemptId: 'foreign-att',
        taskId: 'foreign-task',
        holderAgentId: 'cli/pm',
        status: 'reconciliation_protected',
        acquiredAt: Date.now(),
        updatedAt: Date.now(),
      });
      expectErrorCode(
        () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'p11-wrong-owner', {
          intentId, action: 'confirm_aborted', expectedWriteGeneration: opUnk.writeGeneration, confirmedStopped: true,
        }),
        'WORKTREE_LOCK_OWNERSHIP_MISMATCH',
      );
      expect(r1.store.getWorktreeOperationIntent(intentId)?.processStopped).toBe(false);
    });
});
