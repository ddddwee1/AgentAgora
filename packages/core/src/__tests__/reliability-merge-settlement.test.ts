import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IdempotencyConflictError, WorktreeSimulatedCrashError } from '../index.js';
import { getMergeReacceptanceObligations, requireReacceptance } from '../worktree/reacceptance.js';
import { makeGitWorkspace, makeSimpleEnv, git, expectErrorCode } from './reliability-fixtures.js';

describe('merge settlement', () => {
    it('[P1-3 & P1-8] records only actual merged source SHA when branch advances, rejects drifted root HEAD, and restores original merge command idempotency on confirm_completed', async () => {
      // Case 1: Source branch advances A -> B after merge crash; confirm_completed records headCommitSha === A (NEVER B) AND restores idempotency receipt!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 & p1-8 source advance', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Manual merge idem', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-idem', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/a.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/a.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-idem-merge-1', {
            worktreeId: wt.worktreeId,
            crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const mergedM = git(env.root, 'rev-parse', 'HEAD');

        // Advance source branch in worktree from A -> B AFTER merge landed on disk and crashed!
        writeFileSync(join(wt.worktreePath, 'packages/core/b.txt'), 'commit B unmerged\n');
        git(wt.worktreePath, 'add', 'packages/core/b.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit B');
        const shaB = git(wt.worktreePath, 'rev-parse', 'HEAD');
        expect(shaB).not.toBe(shaA);

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        const settled = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-idem-ok', {
          intentId,
          action: 'confirm_completed',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(settled.lockReleased).toBe(true);
        expect(settled.reacceptanceArtifacts?.length).toBeGreaterThanOrEqual(1);
        // P1-3: MUST record actual merged source SHA `A`, NEVER unmerged `B`!
        expect(restarted.store.getWorktreeRecord(wt.worktreeId)).toMatchObject({
          status: 'merged',
          headCommitSha: shaA,
          mergedIntoCommitSha: mergedM,
        });

        // P1-8: Replay original merge commandId with SAME params -> returns original reacceptanceArtifacts, NEVER reruns Git (even though branch advanced to B)!
        const replay1 = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-idem-merge-1', {
          worktreeId: wt.worktreeId,
        });
        expect(replay1.replayed).toBe(true);
        expect(replay1.merged).toBe(true);
        expect(replay1.mergedCommitSha).toBe(mergedM);
        expect(replay1.worktree.headCommitSha).toBe(shaA);
        expect(replay1.reacceptanceArtifacts.map((a) => a.artifactId)).toEqual(
          settled.reacceptanceArtifacts!.map((a) => a.artifactId),
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedM);

        // P1-8: Replay original merge commandId with DIFFERENT params -> MUST throw IdempotencyConflictError!
        expect(() =>
          restarted.worktreeManager.mergeWorktree(pm2, 'cmd-idem-merge-1', {
            worktreeId: wt.worktreeId,
            postMergeChecksPassed: true,
          }),
        ).toThrow(IdempotencyConflictError);
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedM);
      }

      // Case 2: Root HEAD drifts from M -> R2 after crash -> observe suggests manual_cleanup_required and confirm_completed MUST reject preserving lock!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 root drift', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Root drift', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-drift', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/d.txt'), 'd\n');
        git(wt.worktreePath, 'add', 'packages/core/d.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit d');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-drift', {
            worktreeId: wt.worktreeId,
            crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        // Mutate root HEAD on top of M -> root HEAD drifted!
        writeFileSync(join(env.root, 'drift.txt'), 'external drift commit\n');
        git(env.root, 'add', 'drift.txt');
        git(env.root, 'commit', '-m', 'external root drift');

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        const obs = restarted.worktreeManager.inspectWorktreeOperation(intentId);
        expect(obs.git.branchMergedIntoHead).toBe(false);
        expect(obs.suggestedAction).toBe('manual_cleanup_required');
        expect(() =>
          restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-drift-reject', {
            intentId,
            action: 'confirm_completed',
            expectedWriteGeneration: op.writeGeneration,
          }),
        ).toThrow(/WORKTREE_RECONCILE_MISMATCH|un-drifted/i);
        expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(restarted.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('active');
      }
    });

    it('[P1-3] rejects autoTree approvedSha override and refuses confirm_completed when autoCommit merge crashes before Git', async () => {
      // Defect A (kernel direct call): autoTree.approved=A, worktree advances to B -> passing approvedSha=B MUST be rejected!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 approve override', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'AutoTree approve override', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-auto-ovr', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        const rootBranch = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');
        writeFileSync(join(wt.worktreePath, 'packages/core/a.txt'), 'approved A\n');
        git(wt.worktreePath, 'add', 'packages/core/a.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');
        env.org.store.setSetting('autoTree:' + task.taskId, { id: wt.worktreeId, branch: rootBranch, approved: shaA });

        writeFileSync(join(wt.worktreePath, 'packages/core/b.txt'), 'unapproved B\n');
        git(wt.worktreePath, 'add', 'packages/core/b.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit B');
        const shaB = git(wt.worktreePath, 'rev-parse', 'HEAD');
        const rootHeadBefore = git(env.root, 'rev-parse', 'HEAD');

        let err: unknown;
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-override-b', { worktreeId: wt.worktreeId, approvedSha: shaB });
        } catch (e) {
          err = e;
        }
        expect(err).toMatchObject({ code: 'APPROVED_SHA_MISMATCH' });
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(rootHeadBefore);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('active');
      }

      // Defect B: manual worktree at baseCommitSha === originalHeadSha with ONLY uncommitted file + autoCommitMessage crashes at after_intent_before_git!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 autocommit crash', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'AutoCommit pre-git crash', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const rootHeadBefore = git(env.root, 'rev-parse', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'wt-autocommit-crash', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        expect(wt.baseCommitSha).toBe(rootHeadBefore);
        expect(git(wt.worktreePath, 'rev-parse', 'HEAD')).toBe(rootHeadBefore);

        // Only uncommitted file in worktree (no prior commit on branch -> wtHead === originalHeadSha!)
        const pendingRel = 'packages/core/pending-autocommit.txt';
        writeFileSync(join(wt.worktreePath, pendingRel), 'must not be lost\n');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'cmd-ac-crash', {
            worktreeId: wt.worktreeId,
            autoCommitMessage: 'auto commit pending work',
            crashPoint: 'after_intent_before_git',
          });
          expect.unreachable();
        } catch (err) {
          expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        expect(op.phase).toBe('unknown');
        expect(op.approvedSha).toBeNull();

        // observe MUST suggest confirm_aborted (NEVER confirm_completed) because autoCommit never produced a commit!
        const observed = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'obs-ac-crash', {
          intentId,
          action: 'observe',
        });
        expect(observed.inspection.git.branchMergedIntoHead).toBe(false);
        expect(observed.inspection.suggestedAction).toBe('confirm_aborted');

        // Kernel MUST reject confirm_completed and keep locks + uncommitted file intact!
        let badCompleteErr: unknown;
        try {
          restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'bad-complete-ac', {
            intentId,
            action: 'confirm_completed',
            expectedWriteGeneration: op.writeGeneration,
          });
        } catch (e) {
          badCompleteErr = e;
        }
        expect(badCompleteErr).toMatchObject({ code: 'WORKTREE_RECONCILE_MISMATCH' });
        expect(restarted.store.getWorktreeRecord(wt.worktreeId)?.status).toBe('active');
        expect(existsSync(join(wt.worktreePath, pendingRel))).toBe(true);
        expect(existsSync(join(env.root, pendingRel))).toBe(false);

        // confirm_aborted cleanly releases both locks without losing the uncommitted file!
        const aborted = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'abort-ac-crash', {
          intentId,
          action: 'confirm_aborted',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(aborted.lockReleased).toBe(true);
        expect(restarted.lockManager.inspect(env.root)).toBeNull();
        expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();
        expect(readFileSync(join(wt.worktreePath, pendingRel), 'utf8')).toBe('must not be lost\n');

        // Safe retry with autoCommitMessage commits and merges pendingRel into root!
        const merged = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-ac-retry', {
          worktreeId: wt.worktreeId,
          autoCommitMessage: 'auto commit pending work',
        });
        expect(merged.merged).toBe(true);
        expect(merged.worktree.status).toBe('merged');
        expect(merged.worktree.headCommitSha).not.toBe(rootHeadBefore);
        expect(readFileSync(join(env.root, pendingRel), 'utf8')).toBe('must not be lost\n');
      }
    });

    it('[R1-P1-3] re-reads live HEAD before normal merge settlement and rejects detached target repo switched to a branch', async () => {
      // (1) Live HEAD drift from M -> R during `verifying` write while working tree is clean on same branch -> MUST reject & protect dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r3 p1-3 verifying drift', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Drift test', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p13-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/p13.txt'), 'feat\n');
        git(wt.worktreePath, 'add', 'packages/core/p13.txt');
        git(wt.worktreePath, 'commit', '-m', 'p13 feat');

        const origUpdateOp = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let drifted = false;
        let recordedM: string | null = null;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          const res = origUpdateOp(id, patch);
          if (!drifted && patch.phase === 'verifying') {
            drifted = true;
            recordedM = patch.targetVersion ?? null;
            // Advance target branch HEAD from M -> R cleanly while still on the same branch!
            writeFileSync(join(env.root, 'extra-drift.txt'), 'commit R\n');
            git(env.root, 'add', 'extra-drift.txt');
            git(env.root, 'commit', '-m', 'drift commit R');
          }
          return res;
        };

        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm, 'r3-p13-merge', { worktreeId: wt.worktreeId }),
          'WORKTREE_OPERATION_UNKNOWN',
        );
        env.org.store.updateWorktreeOperationIntent = origUpdateOp;

        const liveR = git(env.root, 'rev-parse', 'HEAD');
        expect(recordedM).toBeTruthy();
        expect(liveR).not.toBe(recordedM);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).not.toBe('merged');
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
      }

      // (2) Detached HEAD target repo (`originalBranch === null`) switched to a named branch before confirm_completed -> MUST reject!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r3 p1-3 detached branch drift', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        git(env.root, 'checkout', '--detach', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p13-detach-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/det.txt'), 'det\n');
        git(wt.worktreePath, 'add', 'packages/core/det.txt');
        git(wt.worktreePath, 'commit', '-m', 'det feat');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'r3-p13-detach-merge', {
            worktreeId: wt.worktreeId,
            crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const shaM = git(env.root, 'rev-parse', 'HEAD');

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        expect(op.originalBranch).toBeNull();
        expect(op.phase).toBe('unknown');

        // Reattach to a named branch at the exact same commit M!
        git(env.root, 'checkout', '-b', 'sneaky-branch');
        const obs = restarted.worktreeManager.inspectWorktreeOperation(intentId);
        expect(obs.git.branch).toBe('refs/heads/sneaky-branch');
        expect(obs.git.branchMergedIntoHead).toBe(false);
        expect(obs.suggestedAction).toBe('manual_cleanup_required');

        expectErrorCode(
          () => restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r3-p13-det-reject', {
            intentId,
            action: 'confirm_completed',
            expectedWriteGeneration: op.writeGeneration,
          }),
          'WORKTREE_RECONCILE_MISMATCH',
        );
        expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');

        // Detach back to M -> confirm_completed succeeds!
        git(env.root, 'checkout', '--detach', shaM);
        const ok = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r3-p13-det-ok', {
          intentId,
          action: 'confirm_completed',
          expectedWriteGeneration: op.writeGeneration,
        });
        expect(ok.lockReleased).toBe(true);
        expect(restarted.lockManager.inspect(env.root)).toBeNull();
      }
    });

    it('[R1-P1-8] reserves original merge (actorKey, commandId) while intent is unsettled so observe/mismatched-replay cannot hijack it before confirm_completed', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p1-8 idempotency reservation', budget: env.org.config.runtime.waveBudget });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Idem reserve', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p18-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/p18.txt'), 'p18\n');
      git(wt.worktreePath, 'add', 'packages/core/p18.txt');
      git(wt.worktreePath, 'commit', '-m', 'p18 feat');

      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
          postMergeChecksPassed: true,
          crashPoint: 'after_git_before_commit',
        });
        expect.unreachable();
      } catch (err) {
        mergeIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }

      const restarted = await env.restart();
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      const op = restarted.store.getWorktreeOperationIntent(mergeIntentId)!;
      expect(op.phase).toBe('unknown');

      // 1) Same actor + original merge commandId calling `observe` MUST throw IdempotencyConflictError and NOT pollute idempotency_keys!
      expect(() =>
        restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'cmd-merge-reserved', {
          intentId: mergeIntentId,
          action: 'observe',
        }),
      ).toThrow(IdempotencyConflictError);
      expect(restarted.store.getIdempotentCommandEntry('agent:core/pm', 'cmd-merge-reserved')).toBeNull();

      // 2) Same actor + original merge commandId with DIFFERENT params MUST throw IdempotencyConflictError!
      expect(() =>
        restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
          postMergeChecksPassed: false,
        }),
      ).toThrow(IdempotencyConflictError);

      // 3) Same actor + original merge commandId with IDENTICAL params while unsettled -> returns WORKTREE_OPERATION_UNKNOWN!
      expectErrorCode(
        () => restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
          postMergeChecksPassed: true,
        }),
        'WORKTREE_OPERATION_UNKNOWN',
      );

      // 4) confirm_completed with a NEW commandId succeeds cleanly, unlocks, and atomically upgrades reservation to final receipt!
      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'cmd-rec-p18-complete', {
        intentId: mergeIntentId,
        action: 'confirm_completed',
        expectedWriteGeneration: op.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.reacceptanceArtifacts).toHaveLength(1);
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();

      // 5) Replaying original merge commandId with identical params returns replayed receipt + reacceptanceArtifacts!
      const replay = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
        worktreeId: wt.worktreeId,
        postMergeChecksPassed: true,
      });
      expect(replay.replayed).toBe(true);
      expect(replay.merged).toBe(true);
      expect(replay.reacceptanceArtifacts).toHaveLength(1);
      expect(replay.reacceptanceArtifacts[0]!.artifactId).toBe(rec.reacceptanceArtifacts![0]!.artifactId);
    });

    it('[R1-P2-3] isolates post-COMMIT subscriber throw on worktree.merged so settled merge intent, receipt, and zero locks never regress to unknown', () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p2-3 subscriber throw', budget: env.org.config.runtime.waveBudget });
      const task = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Subscriber boom', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p23-wt', {
        projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/sub-boom.txt'), 'ok\n');
      git(wt.worktreePath, 'add', 'packages/core/sub-boom.txt');
      git(wt.worktreePath, 'commit', '-m', 'sub boom commit');

      let throwingSubCalls = 0;
      let healthySubSawMerged = false;
      env.org.subscribe({
        onPersistentEvent: (ev) => {
          if (ev.eventType === 'worktree.merged') {
            throwingSubCalls++;
            throw new Error('subscriber exploded on worktree.merged');
          }
        },
      });
      env.org.subscribe({
        onPersistentEvent: (ev) => {
          if (ev.eventType === 'worktree.merged') healthySubSawMerged = true;
        },
      });

      const merged = env.org.worktreeManager.mergeWorktree(pm, 'cmd-p23-sub', { worktreeId: wt.worktreeId });
      expect(throwingSubCalls).toBe(1);
      expect(healthySubSawMerged).toBe(true);
      expect(merged.merged).toBe(true);
      expect(merged.worktree.status).toBe('merged');

      // Settled intent MUST remain `completed` (NEVER downgraded to `unknown`) and BOTH locks MUST be released!
      const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      expect(op.phase).toBe('completed');
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
      expect(env.org.lockManager.inspect(wt.worktreePath)).toBeNull();

      // Original idempotency receipt remains completely intact!
      const replay = env.org.worktreeManager.mergeWorktree(pm, 'cmd-p23-sub', { worktreeId: wt.worktreeId });
      expect(replay.replayed).toBe(true);
      expect(replay.mergedCommitSha).toBe(merged.mergedCommitSha);
    });

    it('[R1-P1-3-EXT] distinguishes symbolic-ref ETIMEDOUT/failure from detached HEAD in BOTH normal verifying settlement and online confirm_completed, retaining dual locks', async () => {
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const makeFaultyGitDir = (dir: string, targetRepo: string, mode: 'etimedout' | 'silent_exit_1') => {
        const fakeGitDir = join(dir, `fake-git-${mode}-${Math.random().toString(36).slice(2, 6)}`);
        mkdirSync(fakeGitDir, { recursive: true });
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(
          fakeGitPath,
          [
            '#!/usr/bin/env node',
            "const { execFileSync } = require('node:child_process');",
            'const args = process.argv.slice(2);',
            `const isTargetSymRef = args[0] === 'symbolic-ref' && process.cwd() === ${JSON.stringify(targetRepo)};`,
            'if (isTargetSymRef) {',
            ...(mode === 'etimedout'
              ? ["  process.stderr.write('git symbolic-ref timed out: ETIMEDOUT\\n');", '  process.exit(124);']
              : ['  process.exit(1);']),
            '}',
            `try { execFileSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }); } catch (e) { process.exit(e.status || 1); }`,
          ].join('\n') + '\n',
          'utf8',
        );
        chmodSync(fakeGitPath, 0o755);
        return fakeGitDir;
      };

      // (1) Normal verifying settlement: detached target repo reattached to a branch + symbolic-ref ETIMEDOUT -> MUST refuse settlement & retain dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 symref timeout verifying', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached verifying timeout', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        git(env.root, 'checkout', '--detach', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r5-ext-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/ext1.txt'), 'ext1\n');
        git(wt.worktreePath, 'add', 'packages/core/ext1.txt');
        git(wt.worktreePath, 'commit', '-m', 'ext1');

        const fakeGitDir = makeFaultyGitDir(env.dir, env.root, 'etimedout');
        const origPath = process.env.PATH ?? '';
        const origUpdateOp = env.org.store.updateWorktreeOperationIntent.bind(env.org.store);
        let switched = false;
        env.org.store.updateWorktreeOperationIntent = (id, patch) => {
          const res = origUpdateOp(id, patch);
          if (!switched && patch.phase === 'verifying') {
            switched = true;
            // Reattach to a branch AND inject ETIMEDOUT on symbolic-ref right before verifying live check!
            git(env.root, 'checkout', '-b', 'sneaky-verifying-branch');
            process.env.PATH = `${fakeGitDir}:${origPath}`;
          }
          return res;
        };

        try {
          expectErrorCode(
            () => env.org.worktreeManager.mergeWorktree(pm, 'r5-ext-merge1', { worktreeId: wt.worktreeId }),
            'WORKTREE_OPERATION_UNKNOWN',
          );
        } finally {
          process.env.PATH = origPath;
          env.org.store.updateWorktreeOperationIntent = origUpdateOp;
        }

        expect(switched).toBe(true);
        expect(env.org.store.getWorktreeRecord(wt.worktreeId)?.status).not.toBe('merged');
        const op = env.org.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
        expect(op.phase).toBe('unknown');
        expect(env.org.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
        expect(env.org.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
      }

      // (2) Crash recovery + online confirm_completed: detached target repo reattached to branch + symbolic-ref ETIMEDOUT (and silent exit 1!) -> MUST reject & retain dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 symref timeout reconcile', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached reconcile timeout', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        git(env.root, 'checkout', '--detach', 'HEAD');
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r5-ext-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/ext2.txt'), 'ext2\n');
        git(wt.worktreePath, 'add', 'packages/core/ext2.txt');
        git(wt.worktreePath, 'commit', '-m', 'ext2');

        let intentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm, 'r5-ext-merge2', {
            worktreeId: wt.worktreeId, crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          intentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const shaM = git(env.root, 'rev-parse', 'HEAD');

        const restarted = await env.restart();
        const pm2 = restarted.store.getPrincipal('core/pm')!;
        const op = restarted.store.getWorktreeOperationIntent(intentId)!;
        expect(op.originalBranch).toBeNull();
        expect(op.phase).toBe('unknown');

        // Reattach to named branch at M
        git(env.root, 'checkout', '-b', 'sneaky-reconcile-branch');

        const origPath = process.env.PATH ?? '';
        for (const mode of ['etimedout', 'silent_exit_1'] as const) {
          const fakeGitDir = makeFaultyGitDir(env.dir, env.root, mode);
          process.env.PATH = `${fakeGitDir}:${origPath}`;
          try {
            const obs = restarted.worktreeManager.inspectWorktreeOperation(intentId);
            expect(obs.git.branchReadable).toBe(false);
            expect(obs.git.branchMergedIntoHead).toBe(false);
            expect(obs.suggestedAction).toBe('manual_cleanup_required');

            expectErrorCode(
              () => restarted.worktreeManager.reconcileWorktreeOperation(pm2, `r5-ext-rec-${mode}`, {
                intentId, action: 'confirm_completed', expectedWriteGeneration: op.writeGeneration,
              }),
              'WORKTREE_RECONCILE_MISMATCH',
            );
            expect(restarted.lockManager.inspect(env.root)?.status).toBe('reconciliation_protected');
            expect(restarted.lockManager.inspect(wt.worktreePath)?.status).toBe('reconciliation_protected');
          } finally {
            process.env.PATH = origPath;
          }
        }

        // Detach back to M with real git -> confirm_completed succeeds and releases both locks!
        git(env.root, 'checkout', '--detach', shaM);
        const ok = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r5-ext-rec-ok', {
          intentId, action: 'confirm_completed', expectedWriteGeneration: op.writeGeneration,
        });
        expect(ok.lockReleased).toBe(true);
        expect(restarted.lockManager.inspect(env.root)).toBeNull();
        expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();
      }
    });

    it('[R2-NEW-P0] enforces nullable targetBranch on detached HEAD merges AND catches 0->1 dependency adoption during openSession without calling startTurn', async () => {
      // --- (1) Detached HEAD target repository (targetBranch === null): re-attaching a branch after merge M1 MUST block second merge AND direct requireReacceptance ---
      {
        const env = makeGitWorkspace();
        git(env.root, 'checkout', '--detach', 'HEAD');
        const wave = env.org.store.createWave({ goal: 'r7 detached merge targetBranch', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached target task', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm, 'r7-det-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/det-1.txt'), 'detached 1\n');
        git(wt1.worktreePath, 'add', 'packages/core/det-1.txt');
        git(wt1.worktreePath, 'commit', '-m', 'detached 1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r7-det-m1', { worktreeId: wt1.worktreeId, approvedSha: sha1 });
        const shaM1 = m1.mergedCommitSha!;

        const obs1 = getMergeReacceptanceObligations(env.org.store, task.taskId);
        expect(obs1).toHaveLength(1);
        expect(obs1[0]!.targetBranch).toBeNull();
        expect(obs1[0]!.requiredCommitShas).toContain(shaM1);

        // Reject M1
        env.org.reviewArtifact(chief, 'r7-det-rej1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });

        // Attach a named branch on top of M1 (even though M1 IS an ancestor of HEAD!) -> targetBranch changed from null -> 'refs/heads/attached-drift'!
        git(env.root, 'checkout', '-b', 'attached-drift', shaM1);
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm, 'r7-det-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/det-2.txt'), 'detached 2\n');
        git(wt2.worktreePath, 'add', 'packages/core/det-2.txt');
        git(wt2.worktreePath, 'commit', '-m', 'detached 2');
        const sha2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');

        // Phase-1 pre-merge MUST reject before any Git merge!
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm, 'r7-det-m2', { worktreeId: wt2.worktreeId, approvedSha: sha2 }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(shaM1);

        // Direct requireReacceptance on the attached branch commit MUST throw MERGE_REACCEPTANCE_MISMATCH!
        writeFileSync(join(env.root, 'packages/core/det-fix-attached.txt'), 'fix on attached\n');
        git(env.root, 'add', 'packages/core/det-fix-attached.txt');
        git(env.root, 'commit', '-m', 'fix on attached');
        const shaAttachedFix = git(env.root, 'rev-parse', 'HEAD');
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt2, shaAttachedFix, 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        // Submitting fix while repo is attached to named branch instead of detached HEAD is ALSO rejected!
        const revAfterRej = env.org.store.getTask(task.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: revAfterRej, executorAgentId: 'core/pm', turnId: 'turn-r7-det-fix' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r7-det-sub-attached', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaAttachedFix, checksPassed: true, evidence: 'attached',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // Return to detached HEAD on top of M1 and create fix commit -> succeeds cleanly!
        git(env.root, 'checkout', '--detach', shaM1);
        writeFileSync(join(env.root, 'packages/core/det-fix-ok.txt'), 'fix on detached\n');
        git(env.root, 'add', 'packages/core/det-fix-ok.txt');
        git(env.root, 'commit', '-m', 'fix on detached');
        const shaDetFix = git(env.root, 'rev-parse', 'HEAD');

        const artDetFix = env.org.submitArtifact(pm, 'r7-det-sub-ok', {
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaDetFix, checksPassed: true, evidence: 'detached fix',
        }).artifact;
        const revDetFix = env.org.reviewArtifact(chief, 'r7-det-acc-ok', { artifactId: artDetFix.artifactId, verdict: 'accepted' });
        expect(revDetFix.taskStatus).toBe('succeeded');
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(0);
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId)).toMatchObject({ status: 'succeeded', exitCode: 0 });
      }

      // --- (2) 0->1 dependency adoption during openSession on a ready task with NO initial adopted targets & NO resumeIntent -> MUST roll back before startTurn (0 startTurn calls, NEVER launches mode=initial!) ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r7-0to1', goal: '0->1 openSession adoption race', budget: env.orch.config.runtime.waveBudget });
        const upPending = env.orch.store.createTask({
          taskId: 't-r7-up-pending', waveId: wave.waveId, projectId: 'p1', title: 'Pending upstream', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'pending',
        });
        const downReady = env.orch.store.createTask({
          taskId: 't-r7-down-ready', waveId: wave.waveId, projectId: 'p1', title: 'Ready downstream', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'ready',
        });

        // Create a `requested` dependency (0 adopted initially!) while keeping downReady runnable (`ready`, no resumeIntent!)
        const wg = env.orch.store.createWaitGroup({
          taskId: downReady.taskId, taskRevision: 1, originTurnId: 'turn-prev-0to1', originTurnEnded: true,
          quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
        });
        const dep = env.orch.store.createDependency({
          waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'p1/w1',
          handlerAgentId: 'p1/pm', targetTaskId: upPending.taskId, deadlineAt: null,
        });
        expect(env.orch.store.listDependencies({ requesterTaskId: downReady.taskId }).filter((d) => d.stage === 'adopted')).toHaveLength(0);

        const startedPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          startedPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'should never run', timestamp: env.clock.now() });
        });

        let adoptedDuringOpen = false;
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!adoptedDuringOpen && input.principal.agentId === 'p1/w1') {
            adoptedDuringOpen = true;
            // Explicitly adopt the pending, 0-artifact upstream target while openSession is suspended (0 -> 1)!
            env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r7-0to1-adopt-mid', {
              requestId: dep.requestId, stage: 'adopted',
            });
          }
          return res;
        };

        try {
          await env.orch.runWave(wave.waveId, { maxTicks: 3 });
        } finally {
          env.mock.openSession = origOpen;
        }

        expect(adoptedDuringOpen).toBe(true);
        // CRITICAL: Pre-dispatch transaction caught 0->1 adoption & invalid pending target -> rolled back with ZERO startTurn calls!
        expect(startedPrompts).toHaveLength(0);
        expect(env.orch.lockManager.inspect(join(env.dir, 'p1'))).toBeNull();
        expect(env.orch.store.getTask(downReady.taskId)?.status).toBe('ready');

        // Direct dispatchTaskAttempt ALSO rejects with TARGET_TASK_NOT_ACCEPTED and 0 startTurn calls!
        await expect(
          env.orch.dispatchTaskAttempt(downReady.taskId, { prompt: 'must-reject-0to1' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        expect(startedPrompts).toHaveLength(0);
      }

      // --- (3) 0->1 adoption of an ALREADY SUCCEEDED upstream during openSession STILL catches RESUME_TARGET_CHANGED so stale mode=initial prompt never runs! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r7-0to1-succ', goal: '0->1 succeeded adoption race', budget: env.orch.config.runtime.waveBudget });
        const upDone = env.orch.store.createTask({
          taskId: 't-r7-up-done', waveId: wave.waveId, projectId: 'p1', title: 'Succeeded upstream', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'succeeded',
        });
        const upAtt = env.orch.store.createAttempt({ taskId: upDone.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 'turn-up-done' });
        env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
        const upArt = env.orch.store.createArtifact({ taskId: upDone.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'v1', evidence: 'UP_RESULT', checksPassed: true });
        env.orch.store.recordArtifactVerdict(upArt.artifactId, 'accepted', 'agent:chief', 'ok');

        const downReady = env.orch.store.createTask({
          taskId: 't-r7-down-succ', waveId: wave.waveId, projectId: 'p1', title: 'Ready downstream 2', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'ready',
        });
        const wg = env.orch.store.createWaitGroup({
          taskId: downReady.taskId, taskRevision: 1, originTurnId: 'turn-prev-0to1-s', originTurnEnded: true,
          quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
        });
        const dep = env.orch.store.createDependency({
          waitGroupId: wg.waitGroupId, requesterTaskId: downReady.taskId, requesterAgentId: 'p1/w1',
          handlerAgentId: 'p1/pm', targetTaskId: upDone.taskId, deadlineAt: null,
        });

        let startTurnCalls = 0;
        env.setTurnHandler(async (ctx) => {
          startTurnCalls++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        let adoptedDuringOpen = false;
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!adoptedDuringOpen && input.principal.agentId === 'p1/w1') {
            adoptedDuringOpen = true;
            env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r7-0to1-adopt-succ', {
              requestId: dep.requestId, stage: 'adopted',
            });
          }
          return res;
        };

        try {
          await expect(
            env.orch.dispatchTaskAttempt(downReady.taskId, { prompt: 'stale initial prompt' }),
          ).rejects.toMatchObject({ code: 'RESUME_TARGET_CHANGED' });
        } finally {
          env.mock.openSession = origOpen;
        }
        expect(adoptedDuringOpen).toBe(true);
        expect(startTurnCalls).toBe(0);
      }
    });
});
