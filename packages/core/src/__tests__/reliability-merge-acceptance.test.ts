import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEADLESS_EXIT_CODES } from '@agora/protocol';
import { WorktreeSimulatedCrashError } from '../index.js';
import { findPendingMergeReacceptanceForTask, getMergeReacceptanceObligations, requireReacceptance } from '../worktree/reacceptance.js';
import { makeGitWorkspace, git, expectErrorCode } from './reliability-fixtures.js';

describe('merge acceptance', () => {
    it('[R2-NEW-P0] blocks accepting old candidate A and prevents premature Wave succeeded across manual merge crash before & after boot, requiring M reacceptance', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r2-new-p0 manual merge crash', budget: env.org.config.runtime.waveBudget });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const chief = env.org.store.getPrincipal('chief')!;
      const worker = env.org.store.getPrincipal('core/named')!;

      // Manual worktree task in awaiting_review with old candidate A, plus a downstream task waiting on it
      const task = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Manual worktree deliverable',
        assignee: worker.agentId,
        acceptor: pm.agentId,
        acceptanceCriteria: 'merged commit verified',
      });
      const downstream = env.org.store.createTask({
        waveId: wave.waveId,
        projectId: 'core',
        title: 'Downstream consumer',
        assignee: pm.agentId,
        acceptor: chief.agentId,
        acceptanceCriteria: 'ok',
      });
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r3-p0-wt', {
        projectId: 'core',
        taskId: task.taskId,
        agentId: worker.agentId,
      });

      writeFileSync(join(wt.worktreePath, 'packages/core/manual.txt'), 'candidate A\n');
      git(wt.worktreePath, 'add', 'packages/core/manual.txt');
      git(wt.worktreePath, 'commit', '-m', 'candidate A');
      const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

      // Produce candidate A -> task is awaiting_review
      const attA = env.org.store.createAttempt({
        taskId: task.taskId,
        taskRevision: task.revision,
        executorAgentId: worker.agentId,
        turnId: 'turn-cand-a',
      });
      env.org.store.updateAttemptStatus(attA.attemptId, 'succeeded');
      const artA = env.org.submitArtifact(worker, 'r3-sub-a', {
        taskId: task.taskId,
        attemptId: attA.attemptId,
        kind: 'git_commit',
        versionRef: shaA,
        checksPassed: true,
        evidence: 'candidate A checks ok',
      }).artifact;
      expect(env.org.store.getTask(task.taskId)?.status).toBe('awaiting_review');

      // Downstream depends on task
      env.org.store.updateTask(downstream.taskId, { status: 'waiting_dependency' });
      const wg = env.org.waitGroupEngine.requestInternalDependencies(pm, 'r3-wg-down', {
        taskId: downstream.taskId,
        originTurnId: 'turn-down-origin',
        quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: pm.agentId, targetTaskId: task.taskId, summary: 'wait for manual task' }],
      });
      env.org.waitGroupEngine.markOriginTurnEnded('turn-down-origin');
      expect(wg.waitGroup.status).toBe('collecting');

      // Manual merge produces commit M and crashes at after_git_before_commit!
      let mergeIntentId = '';
      try {
        env.org.worktreeManager.mergeWorktree(pm, 'r3-merge-p0', {
          worktreeId: wt.worktreeId,
          approvedSha: shaA,
          crashPoint: 'after_git_before_commit',
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(WorktreeSimulatedCrashError);
        mergeIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }
      const shaM = git(env.root, 'rev-parse', 'HEAD');
      expect(shaM).not.toBe(shaA);

      // (1) BEFORE restart (op.phase === 'verifying'): accepting old candidate A MUST be rejected & Wave MUST NOT succeed!
      expectErrorCode(
        () => env.org.reviewArtifact(pm, 'r3-rev-a-preboot', { artifactId: artA.artifactId, verdict: 'accepted' }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      const summaryPreBoot = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(summaryPreBoot.pendingReconciliations).toContain(mergeIntentId);
      expect(summaryPreBoot.status).toBe('awaiting_human');
      expect(summaryPreBoot.exitCode).not.toBe(0);
      expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('collecting');

      // (2) AFTER restart / boot recovery (op.phase === 'unknown'): STILL rejects old candidate A & Wave reports pendingReconciliations!
      const restarted = await env.restart();
      const pm2 = restarted.store.getPrincipal('core/pm')!;
      const chief2 = restarted.store.getPrincipal('chief')!;
      const opBoot = restarted.store.getWorktreeOperationIntent(mergeIntentId)!;
      expect(opBoot.phase).toBe('unknown');

      expectErrorCode(
        () => restarted.reviewArtifact(pm2, 'r3-rev-a-postboot', { artifactId: artA.artifactId, verdict: 'accepted' }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      const summaryPostBoot = restarted.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(summaryPostBoot.pendingReconciliations).toContain(mergeIntentId);
      expect(summaryPostBoot.status).toBe('awaiting_human');
      expect(summaryPostBoot.exitCode).not.toBe(0);

      // (3) confirm_completed records M and creates a fresh reacceptance artifact for M; ONLY M candidate can pass & end Wave!
      const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'r3-rec-p0-ok', {
        intentId: mergeIntentId,
        action: 'confirm_completed',
        expectedWriteGeneration: opBoot.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.reacceptanceArtifacts).toHaveLength(1);
      const artM = rec.reacceptanceArtifacts![0]!;
      expect(artM.versionRef).toBe(shaM);

      // Old candidate A is now permanently stale and MUST still be rejected!
      expectErrorCode(
        () => restarted.reviewArtifact(pm2, 'r3-rev-a-stale', { artifactId: artA.artifactId, verdict: 'accepted' }),
        'STALE_ARTIFACT_REVISION',
      );

      // Downstream WaitGroup is STILL collecting until artM is accepted!
      expect(restarted.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('collecting');
      expect(restarted.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

      // Accept new reacceptance candidate M -> task succeeds AND downstream WaitGroup is finally satisfied!
      const acceptedM = restarted.reviewArtifact(pm2, 'r3-rev-m-ok', { artifactId: artM.artifactId, verdict: 'accepted' });
      expect(acceptedM.taskStatus).toBe('succeeded');
      expect(restarted.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('satisfied');
      expect(restarted.store.getTask(downstream.taskId)?.status).toBe('ready');
      // Complete downstream via its newly created resumeIntent so this wave also finishes with status='succeeded' & exitCode=0!
      const downRi = restarted.store.listResumeIntents('queued').find((r) => r.taskId === downstream.taskId)!;
      expect(downRi).toBeTruthy();
      restarted.store.claimResumeIntent(downRi.intentId, 'test-lease-down', {
        taskId: downstream.taskId,
        taskRevision: downstream.revision,
      });
      const attDown = restarted.store.createAttempt({
        taskId: downstream.taskId, taskRevision: downstream.revision, executorAgentId: pm2.agentId, turnId: 'turn-down-done',
      });
      restarted.store.updateAttemptStatus(attDown.attemptId, 'succeeded');
      const artDown = restarted.submitArtifact(pm2, 'r3-sub-down', {
        taskId: downstream.taskId, attemptId: attDown.attemptId, kind: 'report', versionRef: 'down-v1', checksPassed: true,
      }).artifact;
      restarted.reviewArtifact(chief2, 'r3-rev-down', { artifactId: artDown.artifactId, verdict: 'accepted' });
      const finalSummary = restarted.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(finalSummary.pendingReconciliations).toEqual([]);
      expect(finalSummary.status).toBe('succeeded');
      expect(finalSummary.exitCode).toBe(0);
      // Now test single-task wave reaches exact status='succeeded' & exitCode=0!
      const waveSingle = restarted.store.createWave({ goal: 'r2-new-p0 single task', budget: restarted.config.runtime.waveBudget });
      const tSingle = restarted.store.createTask({
        waveId: waveSingle.waveId, projectId: 'core', title: 'Single manual merge', assignee: worker.agentId, acceptor: pm2.agentId, acceptanceCriteria: 'ok',
      });
      const { worktree: wtS } = restarted.worktreeManager.createWorktree(pm2, 'r3-p0-wt-s', {
        projectId: 'core', taskId: tSingle.taskId, agentId: worker.agentId,
      });
      writeFileSync(join(wtS.worktreePath, 'packages/core/single.txt'), 'single A\n');
      git(wtS.worktreePath, 'add', 'packages/core/single.txt');
      git(wtS.worktreePath, 'commit', '-m', 'single A');
      const shaSingleA = git(wtS.worktreePath, 'rev-parse', 'HEAD');
      const attS = restarted.store.createAttempt({
        taskId: tSingle.taskId, taskRevision: tSingle.revision, executorAgentId: worker.agentId, turnId: 'turn-single-a',
      });
      restarted.store.updateAttemptStatus(attS.attemptId, 'succeeded');
      const artSingleA = restarted.submitArtifact(worker, 'r3-sub-sa', {
        taskId: tSingle.taskId, attemptId: attS.attemptId, kind: 'git_commit', versionRef: shaSingleA, checksPassed: true,
      }).artifact;
      let singleIntentId = '';
      try {
        restarted.worktreeManager.mergeWorktree(pm2, 'r3-merge-single', {
          worktreeId: wtS.worktreeId, approvedSha: shaSingleA, crashPoint: 'after_git_before_commit',
        });
        expect.unreachable();
      } catch (err) {
        singleIntentId = (err as WorktreeSimulatedCrashError).intentId;
      }
      const shaSingleM = git(env.root, 'rev-parse', 'HEAD');
      expectErrorCode(
        () => restarted.reviewArtifact(pm2, 'r3-rev-sa-blocked', { artifactId: artSingleA.artifactId, verdict: 'accepted' }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      expect(restarted.budgetTracker.evaluateWaveSummary(waveSingle.waveId)).toMatchObject({
        status: 'awaiting_human',
        reason: 'needs_reconciliation',
        exitCode: 2,
        pendingReconciliations: [singleIntentId],
      });
      const restarted2 = await env.restart();
      const pm3 = restarted2.store.getPrincipal('core/pm')!;
      const opS = restarted2.store.getWorktreeOperationIntent(singleIntentId)!;
      expect(restarted2.budgetTracker.evaluateWaveSummary(waveSingle.waveId)).toMatchObject({
        status: 'awaiting_human',
        exitCode: 2,
        pendingReconciliations: [singleIntentId],
      });
      const recS = restarted2.worktreeManager.reconcileWorktreeOperation(pm3, 'r3-rec-single', {
        intentId: singleIntentId, action: 'confirm_completed', expectedWriteGeneration: opS.writeGeneration,
      });
      expect(recS.reacceptanceArtifacts).toHaveLength(1);
      expect(recS.reacceptanceArtifacts![0]!.versionRef).toBe(shaSingleM);
      expectErrorCode(
        () => restarted2.reviewArtifact(pm3, 'r3-rev-sa-stale', { artifactId: artSingleA.artifactId, verdict: 'accepted' }),
        'STALE_ARTIFACT_REVISION',
      );
      restarted2.reviewArtifact(pm3, 'r3-rev-sm-ok', { artifactId: recS.reacceptanceArtifacts![0]!.artifactId, verdict: 'accepted' });
      expect(restarted2.budgetTracker.evaluateWaveSummary(waveSingle.waveId)).toMatchObject({
        status: 'succeeded',
        exitCode: 0,
        pendingReconciliations: [],
      });
    });

    it('[R2-NEW-P0] locks merge reacceptance attempt against replacing M with old artifact A AND blocks resolve_internal/evaluateWaitGroup/resume on unsettled or un-reaccepted target tasks', async () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r4 p0 reacceptance + dep guard', budget: env.org.config.runtime.waveBudget });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const cliPm = env.org.store.getPrincipal('cli/pm')!;

      const upstream = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Upstream manual wt', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'merged M verified',
      });
      const downstream = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'cli', title: 'Downstream waiting', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'after upstream',
        status: 'running',
      });

      // Downstream registers dependency with targetTaskId = upstream and ends origin turn
      const wgReq = env.org.waitGroupEngine.requestInternalDependencies(cliPm, 'r4-p0-wg', {
        taskId: downstream.taskId,
        originTurnId: 'turn-down-origin',
        quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'cli/pm', targetTaskId: upstream.taskId, summary: 'wait for merged upstream' }],
      });
      env.org.waitGroupEngine.markOriginTurnEnded('turn-down-origin');
      expect(env.org.store.getTask(downstream.taskId)?.status).toBe('waiting_dependency');
      const depReqId = wgReq.dependencies[0]!.requestId;

      // Upstream creates manual worktree, produces candidate A, awaiting_review
      const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r4-p0-wt', {
        projectId: 'core', taskId: upstream.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wt.worktreePath, 'packages/core/r4p0.txt'), 'commit-A\n');
      git(wt.worktreePath, 'add', 'packages/core/r4p0.txt');
      git(wt.worktreePath, 'commit', '-m', 'commit A');
      const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');
      const attA = env.org.store.createAttempt({
        taskId: upstream.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-a',
      });
      env.org.store.updateAttemptStatus(attA.attemptId, 'succeeded');
      env.org.submitArtifact(pm, 'r4-p0-sub-a', {
        taskId: upstream.taskId, attemptId: attA.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'A ok',
      });
      expect(env.org.store.getTask(upstream.taskId)?.status).toBe('awaiting_review');

      // Manual merge crashes at after_git_before_commit -> M exists on repoRoot, intent unsettled, dual locks held
      expect(() =>
        env.org.worktreeManager.mergeWorktree(pm, 'r4-p0-merge', {
          worktreeId: wt.worktreeId, approvedSha: shaA, crashPoint: 'after_git_before_commit',
        }),
      ).toThrow(WorktreeSimulatedCrashError);
      const r1 = await env.restart();
      const pm1 = r1.store.getPrincipal('core/pm')!;
      const chief1 = r1.store.getPrincipal('chief')!;
      const opUnk = r1.worktreeManager.listWorktreeOperations({ worktreeId: wt.worktreeId })[0]!;
      expect(opUnk.phase).toBe('unknown');

      // Counterexample (2a): While targetTask has unknown merge intent + dual locks, resolve_internal(adopted) MUST be rejected!
      expectErrorCode(
        () =>
          r1.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r4-p0-res-while-unk', {
            requestId: depReqId,
            stage: 'adopted',
          }),
        'WORKTREE_OPERATION_UNKNOWN',
      );
      expect(r1.store.getWaitGroup(wgReq.waitGroup.waitGroupId)?.status).toBe('collecting');
      expect(r1.store.getTask(downstream.taskId)?.status).toBe('waiting_dependency');
      expect(r1.store.listResumeIntents('queued')).toHaveLength(0);

      // Reconcile confirm_completed -> generates merge reacceptance attempt & artifact M
      const rec = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r4-p0-confirm-m', {
        intentId: opUnk.intentId, action: 'confirm_completed', expectedWriteGeneration: opUnk.writeGeneration,
      });
      expect(rec.lockReleased).toBe(true);
      expect(rec.reacceptanceArtifacts).toHaveLength(1);
      const artM = rec.reacceptanceArtifacts![0]!;
      const mergedSha = artM.versionRef;
      expect(mergedSha).not.toBe(shaA);

      // Counterexample (2b): While upstream awaits merge reacceptance of M, resolve_internal(adopted) MUST STILL be rejected!
      expectErrorCode(
        () =>
          r1.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r4-p0-res-while-reacc', {
            requestId: depReqId,
            stage: 'adopted',
          }),
        'MERGE_REACCEPTANCE_REQUIRED',
      );
      expect(r1.store.getWaitGroup(wgReq.waitGroup.waitGroupId)?.status).toBe('collecting');
      expect(r1.store.listResumeIntents('queued')).toHaveLength(0);

      // Counterexample (1): Attempting to resubmit old version A onto M's merge reacceptance attempt MUST be rejected!
      expectErrorCode(
        () =>
          r1.submitArtifact(pm1, 'r4-p0-hijack-sub', {
            taskId: upstream.taskId,
            attemptId: artM.attemptId,
            kind: 'git_commit',
            versionRef: shaA,
            checksPassed: true,
            evidence: 'attempting to replace M with A',
          }),
        'MERGE_REACCEPTANCE_LOCKED',
      );

      // Even if a rogue artifact for A were somehow inserted on that attempt, reviewArtifact MUST reject A and still allow ONLY M!
      const rogueArtA = r1.store.createArtifact({
        taskId: upstream.taskId,
        attemptId: artM.attemptId,
        kind: 'git_commit',
        versionRef: shaA,
        checksPassed: true,
        evidence: 'rogue A',
      });
      expectErrorCode(
        () => r1.reviewArtifact(chief1, 'r4-p0-rev-rogue-a', { artifactId: rogueArtA.artifactId, verdict: 'accepted' }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );
      expect(r1.store.getArtifact(artM.artifactId)?.verdict).toBe('pending');
      expect(r1.store.getTask(upstream.taskId)?.status).toBe('awaiting_review');

      // Accepting the true M candidate succeeds, completes upstream, AND satisfies downstream WaitGroup + queues resumeIntent!
      const revM = r1.reviewArtifact(chief1, 'r4-p0-rev-m', { artifactId: artM.artifactId, verdict: 'accepted' });
      expect(revM.taskStatus).toBe('succeeded');
      expect(r1.store.getWaitGroup(wgReq.waitGroup.waitGroupId)?.status).toBe('satisfied');
      expect(r1.store.getTask(downstream.taskId)?.status).toBe('ready');
      const queuedResumes = r1.store.listResumeIntents('queued').filter((ri) => ri.taskId === downstream.taskId);
      expect(queuedResumes).toHaveLength(1);
    });

    it('[R2-NEW-P0] closes all 3 merge reacceptance bypasses: any-quorum sibling protection, rejection obligation persistence, and openSession target freshness', async () => {
      // --- Path (1): Dual-target `any` WaitGroup where target 1 merged + crash-reconciled to pending M, target 2 succeeds ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 any-quorum merge protect', budget: env.org.config.runtime.waveBudget });
        const target1 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Merged sibling 1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const target2 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Fast sibling 2', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const downstream = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Downstream any', assignee: 'cli/a', acceptor: 'cli/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const pm2 = env.org.store.getPrincipal('cli/pm')!;
        const cliA = env.org.store.getPrincipal('cli/a')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const wgAny = env.org.waitGroupEngine.requestInternalDependencies(cliA, 'r5-any-wg', {
          taskId: downstream.taskId,
          originTurnId: 'turn-r5-any',
          quorum: { mode: 'any', threshold: 1 },
          items: [
            { handlerAgentId: 'cli/pm', targetTaskId: target1.taskId, summary: 'branch 1' },
            { handlerAgentId: 'cli/pm', targetTaskId: target2.taskId, summary: 'branch 2' },
          ],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r5-any');

        // Merge target1 manually, crash at after_git_before_commit, restart, confirm_completed -> pending M
        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm1, 'r5-any-wt1', {
          projectId: 'core', taskId: target1.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/r5-any.txt'), 'merged sibling 1\n');
        git(wt1.worktreePath, 'add', 'packages/core/r5-any.txt');
        git(wt1.worktreePath, 'commit', '-m', 'r5 any sibling 1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        let crashIntentId = '';
        try {
          env.org.worktreeManager.mergeWorktree(pm1, 'r5-any-merge1', {
            worktreeId: wt1.worktreeId, approvedSha: sha1, crashPoint: 'after_git_before_commit',
          });
          expect.unreachable();
        } catch (err) {
          crashIntentId = (err as WorktreeSimulatedCrashError).intentId;
        }
        const r1 = await env.restart();
        const pm1R = r1.store.getPrincipal('core/pm')!;
        const pm2R = r1.store.getPrincipal('cli/pm')!;
        const cliAR = r1.store.getPrincipal('cli/a')!;
        const chiefR = r1.store.getPrincipal('chief')!;
        const op1 = r1.store.getWorktreeOperationIntent(crashIntentId)!;
        const conf1 = r1.worktreeManager.reconcileWorktreeOperation(pm1R, 'r5-any-conf1', {
          intentId: crashIntentId, action: 'confirm_completed', expectedWriteGeneration: op1.writeGeneration,
        });
        const artM1 = conf1.reacceptanceArtifacts![0]!;
        expect(r1.store.getTask(target1.taskId)?.status).toBe('awaiting_review');

        // Now target2 succeeds -> satisfies `any` WaitGroup via target2!
        const att2 = r1.store.createAttempt({ taskId: target2.taskId, taskRevision: 1, executorAgentId: 'cli/pm', turnId: 'turn-t2' });
        r1.store.updateAttemptStatus(att2.attemptId, 'succeeded');
        const art2 = r1.submitArtifact(pm2R, 'r5-any-sub2', {
          taskId: target2.taskId, attemptId: att2.attemptId, kind: 'report', versionRef: 'v2', checksPassed: true, evidence: 't2 ok',
        }).artifact;
        r1.reviewArtifact(chiefR, 'r5-any-rev2', { artifactId: art2.artifactId, verdict: 'accepted' });

        // CRITICAL: target1 MUST NOT be marked `superseded_by_quorum` because its merge M awaits independent reacceptance!
        expect(r1.store.getWaitGroup(wgAny.waitGroup.waitGroupId)?.status).toBe('satisfied');
        expect(r1.store.getTask(target1.taskId)?.status).toBe('awaiting_review');
        expect(r1.store.getArtifact(artM1.artifactId)?.verdict).toBe('pending');

        // Downstream resumes via its queued ResumeIntent, completes & gets accepted -> Wave MUST STILL NOT return succeeded/0 until M1 is independently accepted!
        const downRi = r1.store.listResumeIntents('queued').find((ri) => ri.taskId === downstream.taskId)!;
        expect(downRi).toBeTruthy();
        const downRun = await r1.dispatchTaskAttempt(downstream.taskId, {
          prompt: 'resume downstream',
          resumeIntentId: downRi.intentId,
          expectedTaskRevision: r1.store.getTask(downstream.taskId)!.revision,
        });
        const downArt = r1.submitArtifact(cliAR, 'r5-any-sub-down', {
          taskId: downstream.taskId, attemptId: downRun.attempt.attemptId, kind: 'report', versionRef: 'down-v1', checksPassed: true, evidence: 'down ok',
        }).artifact;
        r1.reviewArtifact(pm2R, 'r5-any-rev-down', { artifactId: downArt.artifactId, verdict: 'accepted' });

        const summaryBeforeM1 = r1.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summaryBeforeM1.status).not.toBe('succeeded');
        expect(summaryBeforeM1.exitCode).not.toBe(0);

        // Now independently accept M1 -> Wave finally succeeds with exitCode 0!
        const revM1 = r1.reviewArtifact(chiefR, 'r5-any-rev-m1', { artifactId: artM1.artifactId, verdict: 'accepted' });
        expect(revM1.taskStatus).toBe('succeeded');
        const summaryAfterM1 = r1.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summaryAfterM1.status).toBe('succeeded');
        expect(summaryAfterM1.exitCode).toBe(0);
        expect(pm2.agentId).toBe('cli/pm');
        expect(chief.agentId).toBe('chief');
      }

      // --- Path (2): Rejecting M keeps obligation alive (blocks adopted & old A resubmission) until superseding fix F or new merge M2 is accepted ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 reject M keeps obligation', budget: env.org.config.runtime.waveBudget });
        const up = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream merged', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Downstream waiter', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'running',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const pm2 = env.org.store.getPrincipal('cli/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const wg = env.org.waitGroupEngine.requestInternalDependencies(pm2, 'r5-rej-wg', {
          taskId: down.taskId, originTurnId: 'turn-r5-rej', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'cli/pm', targetTaskId: up.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r5-rej');
        const depId = wg.dependencies[0]!.requestId;

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm1, 'r5-rej-wt', {
          projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r5-rej.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/r5-rej.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

        const attA = env.org.store.createAttempt({ taskId: up.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-a' });
        env.org.store.updateAttemptStatus(attA.attemptId, 'succeeded');
        env.org.submitArtifact(pm1, 'r5-rej-sub-a', {
          taskId: up.taskId, attemptId: attA.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'old A',
        });

        const merged = env.org.worktreeManager.mergeWorktree(pm1, 'r5-rej-merge', {
          worktreeId: wt.worktreeId, approvedSha: shaA,
        });
        const artM = merged.reacceptanceArtifacts[0]!;
        const shaM = artM.versionRef;
        expect(shaM).not.toBe(shaA);

        // Reject M!
        const rejected = env.org.reviewArtifact(chief, 'r5-rej-m', {
          artifactId: artM.artifactId, verdict: 'rejected', note: 'integration test failed',
        });
        expect(rejected.taskStatus).toBe('ready');

        // (a) Downstream resolve_internal(adopted) MUST STILL BE REJECTED!
        expectErrorCode(
          () => env.org.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r5-rej-adopt', {
            requestId: depId, stage: 'adopted',
          }),
          'MERGE_REACCEPTANCE_REQUIRED',
        );
        expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('collecting');
        expect(env.org.store.listResumeIntents('queued')).toHaveLength(0);

        // (b) New attempt trying to resubmit old pre-merge version A MUST BE REJECTED!
        const revAfterReject = env.org.store.getTask(up.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: up.taskId, taskRevision: revAfterReject, executorAgentId: 'core/pm', turnId: 'turn-fix-1' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r5-rej-resubmit-a', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'trying old A',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        // Even direct DB insertion of old A MUST be rejected by reviewArtifact!
        const rogueA = env.org.store.createArtifact({
          taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'rogue A',
        });
        env.org.store.updateTask(up.taskId, { status: 'awaiting_review' });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r5-rej-rev-rogue-a', { artifactId: rogueA.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

        // (c1) Legitimate superseding fix commit F built on top of M in repoRoot passes submit & review -> clears obligation & unblocks downstream!
        writeFileSync(join(env.root, 'packages/core/r5-fix.txt'), 'fix on top of M\n');
        git(env.root, 'add', 'packages/core/r5-fix.txt');
        git(env.root, 'commit', '-m', 'fix F on top of M');
        const shaF = git(env.root, 'rev-parse', 'HEAD');

        const artF = env.org.submitArtifact(pm1, 'r5-rej-sub-f', {
          taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF, checksPassed: true, evidence: 'fix F verified',
        }).artifact;
        const revF = env.org.reviewArtifact(chief, 'r5-rej-rev-f', { artifactId: artF.artifactId, verdict: 'accepted' });
        expect(revF.taskStatus).toBe('succeeded');
        expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('satisfied');
        expect(env.org.store.listResumeIntents('queued').some((ri) => ri.taskId === down.taskId)).toBe(true);

        // (c2) Single-task scenario with second mergeWorktree M2 after rejecting M1 -> M2 acceptance completes Wave cleanly!
        const wave2 = env.org.store.createWave({ goal: 'r5 single reject then merge M2', budget: env.org.config.runtime.waveBudget });
        const single = env.org.store.createTask({
          waveId: wave2.waveId, projectId: 'core', title: 'Single reject M1 -> M2', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm1, 'r5-single-wt', {
          projectId: 'core', taskId: single.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/s1.txt'), 'v1\n');
        git(wt2.worktreePath, 'add', 'packages/core/s1.txt');
        git(wt2.worktreePath, 'commit', '-m', 's1');
        const s1Sha = git(wt2.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm1, 'r5-single-m1', { worktreeId: wt2.worktreeId, approvedSha: s1Sha });
        env.org.reviewArtifact(chief, 'r5-single-rej-m1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });
        expect(env.org.budgetTracker.evaluateWaveSummary(wave2.waveId).status).not.toBe('succeeded');

        writeFileSync(join(wt2.worktreePath, 'packages/core/s1.txt'), 'v2 fixed\n');
        git(wt2.worktreePath, 'add', 'packages/core/s1.txt');
        git(wt2.worktreePath, 'commit', '-m', 's1 fix');
        const s2Sha = git(wt2.worktreePath, 'rev-parse', 'HEAD');
        const m2 = env.org.worktreeManager.mergeWorktree(pm1, 'r5-single-m2', { worktreeId: wt2.worktreeId, approvedSha: s2Sha });
        const revM2 = env.org.reviewArtifact(chief, 'r5-single-acc-m2', { artifactId: m2.reacceptanceArtifacts[0]!.artifactId, verdict: 'accepted' });
        expect(revM2.taskStatus).toBe('succeeded');
        const sum2 = env.org.budgetTracker.evaluateWaveSummary(wave2.waveId);
        expect(sum2.status).toBe('succeeded');
        expect(sum2.exitCode).toBe(0);
      }

      // --- Path (3): Upstream merges M during downstream resume's async openSession -> startTurn NEVER gets stale A, rolls back until M accepted ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r5 openSession upstream merge race', budget: env.org.config.runtime.waveBudget });
        const upstream = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream U', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const downstream = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Downstream D', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok', status: 'running', readOnly: true,
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const named = env.org.store.getPrincipal('core/named')!;
        const chief = env.org.store.getPrincipal('chief')!;

        env.org.waitGroupEngine.requestInternalDependencies(named, 'r5-race-wg', {
          taskId: downstream.taskId, originTurnId: 'turn-r5-race', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'core/pm', targetTaskId: upstream.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r5-race');

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r5-race-wt', {
          projectId: 'core', taskId: upstream.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r5-race.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/r5-race.txt');
        git(wt.worktreePath, 'commit', '-m', 'race A');
        const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');

        // Upstream initially accepted with A -> downstream becomes ready with queued ResumeIntent!
        const attU = env.org.store.createAttempt({ taskId: upstream.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-u-a' });
        env.org.store.updateAttemptStatus(attU.attemptId, 'succeeded');
        const artA = env.org.submitArtifact(pm, 'r5-race-sub-a', {
          taskId: upstream.taskId, attemptId: attU.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'OLD_A_EVIDENCE',
        }).artifact;
        env.org.reviewArtifact(chief, 'r5-race-rev-a', { artifactId: artA.artifactId, verdict: 'accepted' });
        expect(env.org.store.getTask(downstream.taskId)?.status).toBe('ready');

        const downstreamPrompts: string[] = [];
        let mergedShaM = '';
        let injectedRace = false;
        const origOpen = env.mock.openSession.bind(env.mock);
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!injectedRace && input.principal.agentId === 'core/named') {
            injectedRace = true;
            // While downstream's resume is suspended in openSession, upstream merges M and transitions to awaiting_review!
            const m = env.org.worktreeManager.mergeWorktree(pm, 'r5-race-merge', {
              worktreeId: wt.worktreeId, approvedSha: shaA,
            });
            mergedShaM = m.mergedCommitSha!;
            expect(env.org.store.getTask(upstream.taskId)?.status).toBe('awaiting_review');
          }
          return res;
        };
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${downstream.taskId}`)) {
            downstreamPrompts.push(ctx.prompt);
            const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
            env.org.submitArtifact(named, `r5-race-down-sub-${downstreamPrompts.length}`, {
              taskId: downstream.taskId, attemptId: attId, kind: 'report', versionRef: 'down-final', checksPassed: true, evidence: 'down done',
            });
          } else if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
            const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
            const reviewer = ctx.hostSessionId.endsWith(':chief') ? chief : pm;
            env.org.reviewArtifact(reviewer, `r5-race-rev-${artId}`, { artifactId: artId, verdict: 'accepted' });
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });

        try {
          const summary = await env.org.runWave(wave.waveId, { maxTicks: 15 });
          expect(summary.status).toBe('succeeded');
          expect(summary.exitCode).toBe(0);
        } finally {
          env.mock.openSession = origOpen;
        }

        expect(injectedRace).toBe(true);
        expect(mergedShaM).toBeTruthy();
        // CRITICAL: Downstream MUST NEVER execute startTurn with old A; its only startTurn received fresh M!
        expect(downstreamPrompts).toHaveLength(1);
        expect(downstreamPrompts[0]).not.toContain(shaA);
        expect(downstreamPrompts[0]).not.toContain('OLD_A_EVIDENCE');
        expect(downstreamPrompts[0]).toContain(mergedShaM);
      }
    });

    it('[R5-NEW-P1-2] returns awaiting_human + needs_reconciliation + exitCode=2 with non-empty pendingReconciliations when budget exhausts with unclosed merge reacceptance', async () => {
      // --- (1) Turn budget exhausted (`maxTotalTurns=1`) while manual merge reacceptance is pending (`awaiting_review`) + another required task is ready/budget_exhausted ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 budget exhausted pending merge reacceptance',
          budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
        });
        const mergedTask = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Merged task awaiting reacc', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const otherReqTask = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Other required task', required: true, assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const unrelatedReviewTask = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Unrelated awaiting_review task', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'awaiting_review',
        });
        const unrelatedAtt = env.org.store.createAttempt({
          taskId: unrelatedReviewTask.taskId, taskRevision: 1, executorAgentId: 'cli/pm', turnId: 't-unrel-1',
        });
        env.org.store.updateAttemptStatus(unrelatedAtt.attemptId, 'succeeded');
        env.org.store.createArtifact({
          taskId: unrelatedReviewTask.taskId, attemptId: unrelatedAtt.attemptId, kind: 'report', versionRef: 'unrel-v1', checksPassed: true, evidence: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-bud-wt1', {
          projectId: 'core', taskId: mergedTask.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/bud1.txt'), 'bud1\n');
        git(wt.worktreePath, 'add', 'packages/core/bud1.txt');
        git(wt.worktreePath, 'commit', '-m', 'bud1');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r6-bud-m1', { worktreeId: wt.worktreeId });
        const artM1 = m1.reacceptanceArtifacts[0]!;

        // Exhaust Wave turn budget (1/1) and call runWave TWICE consecutively -> 0 dispatches and awaiting_human/needs_reconciliation/exitCode=2 BOTH times!
        env.org.store.updateWave(wave.waveId, { totalTurnsUsed: 1 });
        let dispatchedTurns = 0;
        env.setTurnHandler(async (ctx) => {
          dispatchedTurns++;
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'unexpected', timestamp: env.clock.now() });
        });

        const summary1 = await env.org.runWave(wave.waveId, { maxTicks: 3 });
        const summary2 = await env.org.runWave(wave.waveId, { maxTicks: 3 });
        expect(dispatchedTurns).toBe(0);
        for (const summary of [summary1, summary2]) {
          expect(summary.status).toBe('awaiting_human');
          expect(summary.reason).toBe('needs_reconciliation');
          expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
          expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
          expect(summary.pendingReconciliations.some((r) => r.includes(mergedTask.taskId) && r.includes(artM1.artifactId))).toBe(true);
        }
        // Merged task stays `awaiting_review`, while unrelated awaiting_review task & otherReqTask transition to `budget_exhausted`!
        expect(env.org.store.getTask(mergedTask.taskId)?.status).toBe('awaiting_review');
        expect(env.org.store.getTask(unrelatedReviewTask.taskId)?.status).toBe('budget_exhausted');
        expect(env.org.store.getTask(otherReqTask.taskId)?.status).toBe('budget_exhausted');

        // Once acceptor accepts M1 -> pendingReconciliations clears and Wave settles to required_failed (because otherReqTask exhausted budget)!
        env.org.reviewArtifact(chief, 'r6-bud-acc-m1', { artifactId: artM1.artifactId, verdict: 'accepted' });
        const afterAccept = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(afterAccept.pendingReconciliations).toEqual([]);
        expect(afterAccept.status).toBe('failed');
        expect(afterAccept.reason).toBe('required_failed');
        expect(afterAccept.exitCode).toBe(HEADLESS_EXIT_CODES.FAILED);
      }

      // --- (2) Turn budget exhausted AFTER merge M1 was rejected (`rejected_awaiting_superseding`, `ready` -> `budget_exhausted`) -> MUST STILL return awaiting_human/needs_reconciliation/exitCode=2 + non-empty pendingReconciliations! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 budget exhausted after rejected merge',
          budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
        });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Rejected merge then exhausted', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-bud-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/bud2.txt'), 'bud2\n');
        git(wt.worktreePath, 'add', 'packages/core/bud2.txt');
        git(wt.worktreePath, 'commit', '-m', 'bud2');
        const m2 = env.org.worktreeManager.mergeWorktree(pm, 'r6-bud-m2', { worktreeId: wt.worktreeId });
        env.org.reviewArtifact(chief, 'r6-bud-rej-m2', { artifactId: m2.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });
        expect(env.org.store.getTask(task.taskId)?.status).toBe('ready');

        env.org.store.updateWave(wave.waveId, { totalTurnsUsed: 1 });
        env.org.budgetTracker.enforceBudgetExhaustion(wave.waveId);
        expect(env.org.store.getTask(task.taskId)?.status).toBe('budget_exhausted');

        const summary = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.reason).toBe('needs_reconciliation');
        expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
        expect(summary.pendingReconciliations[0]).toContain(task.taskId);
      }

      // --- (3) Duration budget exhausted (`maxDurationMs`) with automatic worktree `auto.verify = M` -> returns awaiting_human/needs_reconciliation/exitCode=2 + non-empty pendingReconciliations! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({
          goal: 'r6 duration exhausted autoTree verify',
          budget: { maxTotalTurns: 10, maxDurationMs: 100, maxParallelBranches: 2 },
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

        env.org.budgetTracker.enforceBudgetExhaustion(wave.waveId);
        const summary = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.reason).toBe('needs_reconciliation');
        expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
        expect(summary.pendingReconciliations.length).toBeGreaterThan(0);
        expect(summary.pendingReconciliations[0]).toContain(headSha);
      }
    });

    it('[R2-NEW-P0 #1] persists task-level merge reacceptance obligation for automatic worktrees AND preserves it across cleanupWorktree(deleteBranch=false, force=false)', () => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r8 autoTree cleanup keeps obligation', budget: env.org.config.runtime.waveBudget });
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
      expect(obsAfterMerge[0]!.status).toBe('awaiting_verification_submission');
      expect(obsAfterMerge[0]!.mergedCommitSha).toBe(shaM);
      expect(obsAfterMerge[0]!.targetBranch).toBe(branchRef);
      expect(findPendingMergeReacceptanceForTask(env.org.store, env.org.store.getTask(task.taskId)!)).not.toBeNull();

      // Remove disk checkout & private branch, then call cleanupWorktree(deleteBranch=false, force=false)
      git(env.root, 'worktree', 'remove', '--force', wt.worktreePath);
      git(env.root, 'branch', '-D', wt.branchName);
      const cleaned = env.org.worktreeManager.cleanupWorktree(pm, 'r8-auto-cleanup', {
        worktreeId: wt.worktreeId, deleteBranch: false, force: false,
      });
      expect(cleaned.worktree.status).toBe('removed');
      expect(env.org.store.getSetting('autoTree:' + task.taskId)).toBeUndefined();

      // CRITICAL: task-level merge reacceptance obligation MUST survive cleanup!
      const taskAfterCleanup = env.org.store.getTask(task.taskId)!;
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(1);
      expect(findPendingMergeReacceptanceForTask(env.org.store, taskAfterCleanup)).not.toBeNull();

      // Submitting old first parent M^1 MUST be rejected at submitArtifact!
      const verifyAtt = env.org.store.createAttempt({
        taskId: task.taskId, taskRevision: taskAfterCleanup.revision, executorAgentId: worker.agentId, turnId: 'r8-auto-att-1',
      });
      env.org.store.updateAttemptStatus(verifyAtt.attemptId, 'succeeded');
      expectErrorCode(
        () => env.org.submitArtifact(worker, 'r8-auto-sub-parent', {
          taskId: task.taskId, attemptId: verifyAtt.attemptId, kind: 'git_commit', versionRef: shaFirstParent, checksPassed: true, evidence: 'stale parent',
        }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );

      // Even if a stale M^1 artifact is injected into the store directly, reviewArtifact(accepted) MUST reject & Wave MUST NOT return succeeded/0!
      const injectedBadArt = env.org.store.createArtifact({
        taskId: task.taskId, attemptId: verifyAtt.attemptId, kind: 'git_commit', versionRef: shaFirstParent, checksPassed: true, evidence: 'injected parent',
      });
      env.org.store.updateTask(task.taskId, { status: 'awaiting_review' });
      expectErrorCode(
        () => env.org.reviewArtifact(pm, 'r8-auto-rev-bad', { artifactId: injectedBadArt.artifactId, verdict: 'accepted' }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );
      expect(env.org.store.getTask(task.taskId)?.status).not.toBe('succeeded');
      const sumBefore = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
      expect(sumBefore.status).not.toBe('succeeded');
      expect(sumBefore.exitCode).not.toBe(0);

      // Rejecting the bad candidate transitions obligation to rejected_awaiting_superseding while preserving it!
      env.org.reviewArtifact(pm, 'r8-auto-rej-bad', { artifactId: injectedBadArt.artifactId, verdict: 'rejected', note: 'need merged M' });
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)[0]!.status).toBe('rejected_awaiting_superseding');

      // Submitting & accepting a legitimate unified candidate covering M clears the obligation & completes the Wave cleanly!
      const taskRev2 = env.org.store.getTask(task.taskId)!;
      const goodAtt = env.org.store.createAttempt({
        taskId: task.taskId, taskRevision: taskRev2.revision, executorAgentId: worker.agentId, turnId: 'r8-auto-att-2',
      });
      env.org.store.updateAttemptStatus(goodAtt.attemptId, 'succeeded');
      const goodArt = env.org.submitArtifact(worker, 'r8-auto-sub-m', {
        taskId: task.taskId, attemptId: goodAtt.attemptId, kind: 'git_commit', versionRef: shaM, checksPassed: true, evidence: 'verified M',
      }).artifact;
      const accepted = env.org.reviewArtifact(pm, 'r8-auto-acc-m', { artifactId: goodArt.artifactId, verdict: 'accepted' });
      expect(accepted.taskStatus).toBe('succeeded');
      expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(0);
      expect(findPendingMergeReacceptanceForTask(env.org.store, env.org.store.getTask(task.taskId)!)).toBeNull();
      expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId)).toMatchObject({
        status: 'succeeded', exitCode: 0, pendingReconciliations: [],
      });
    });
});
