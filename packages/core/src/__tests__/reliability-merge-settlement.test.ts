import {pinCheckout} from './reliability-fixtures.js';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IdempotencyConflictError, WorktreeSimulatedCrashError } from '../index.js';
import { makeGitWorkspace, git, expectErrorCode } from './reliability-fixtures.js';

describe('merge settlement', () => {
    it('[P1-3 & P1-8] records only actual merged source SHA when branch advances, rejects drifted root HEAD, and restores original merge command idempotency on confirm_completed', async () => {
      // Case 1: Source branch advances A -> B after merge crash; confirm_completed records headCommitSha === A (NEVER B) AND restores idempotency receipt!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 & p1-8 source advance' });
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
      pinCheckout(env.org,wt);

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
        expect(restarted.parallel.state(wt.taskId)?.verify).toBe(mergedM);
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
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedM);

        // P1-8: Replay original merge commandId with DIFFERENT params -> MUST throw IdempotencyConflictError!
        expect(() =>
          restarted.worktreeManager.mergeWorktree(pm2, 'cmd-idem-merge-1', {
            worktreeId: wt.worktreeId,
            approvedSha: 'stale',
          }),
        ).toThrow(IdempotencyConflictError);
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(mergedM);
      }

      // Case 2: Root HEAD drifts from M -> R2 after crash -> observe suggests manual_cleanup_required and confirm_completed MUST reject preserving lock!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 root drift' });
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

      pinCheckout(env.org,wt);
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

    it('rejects attempts to override the pinned worktree commit', async () => {
      // Defect A (kernel direct call): autoTree.approved=A, worktree advances to B -> passing approvedSha=B MUST be rejected!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'p1-3 approve override' });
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

    });

    it('[R1-P1-3] re-reads live HEAD before normal merge settlement and rejects detached target repo switched to a branch', async () => {
      // (1) Live HEAD drift from M -> R during `verifying` write while working tree is clean on same branch -> MUST reject & protect dual locks!
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r3 p1-3 verifying drift' });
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

      pinCheckout(env.org,wt);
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
        const wave = env.org.store.createWave({ goal: 'r3 p1-3 detached branch drift' });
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
      pinCheckout(env.org,wt);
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
      const wave = env.org.store.createWave({ goal: 'r3 p1-8 idempotency reservation' });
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

      pinCheckout(env.org,wt);
      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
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
            approvedSha: 'stale',
        }),
      ).toThrow(IdempotencyConflictError);

      // 3) Same actor + original merge commandId with IDENTICAL params while unsettled -> returns WORKTREE_OPERATION_UNKNOWN!
      expectErrorCode(
        () => restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
          worktreeId: wt.worktreeId,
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
      expect(restarted.parallel.state(wt.taskId)?.verify).toBe(git(env.root,'rev-parse','HEAD'));
      expect(restarted.lockManager.inspect(env.root)).toBeNull();
      expect(restarted.lockManager.inspect(wt.worktreePath)).toBeNull();

      // 5) Replaying original merge commandId with identical params returns replayed receipt + reacceptanceArtifacts!
      const replay = restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-reserved', {
        worktreeId: wt.worktreeId,
      });
      expect(replay.replayed).toBe(true);
      expect(replay.merged).toBe(true);
      expect(replay.mergedCommitSha).toBe(git(env.root,'rev-parse','HEAD'));
    });

    it('[R1-P2-3] isolates post-COMMIT subscriber throw on worktree.merged so settled merge intent, receipt, and zero locks never regress to unknown', () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r3 p2-3 subscriber throw' });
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

      pinCheckout(env.org,wt);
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
        const wave = env.org.store.createWave({ goal: 'r5 symref timeout verifying' });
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
      pinCheckout(env.org,wt);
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
        const wave = env.org.store.createWave({ goal: 'r5 symref timeout reconcile' });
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
      pinCheckout(env.org,wt);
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

});
