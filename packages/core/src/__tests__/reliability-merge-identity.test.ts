import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertMergeTargetMatchesObligations, getMergeReacceptanceObligations, reconcileMergeReacceptanceOnAcceptance, requireReacceptance, saveMergeReacceptanceObligations, upsertMergeReacceptanceObligation } from '../worktree/reacceptance.js';
import { makeGitWorkspace, makeSimpleEnv, git, expectErrorCode } from './reliability-fixtures.js';

describe('merge identity', () => {
    it('[R2-NEW-P0] accumulates non-ancestral merge reacceptance obligations without overwriting AND enforces one shared resume target validity assertion across WaitGroupEngine, WaveDriver, and TurnDispatcher', async () => {
      // --- (1) Cumulative non-ancestral merge obligations (diverged branches on same repoRoot): accepting M2 MUST NOT clear unaccepted M1! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 cumulative non-ancestral merges', budget: env.org.config.runtime.waveBudget });
        const up = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Dual-branch upstream', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'cli', title: 'Downstream waiter', assignee: 'cli/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'running',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const pm2 = env.org.store.getPrincipal('cli/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const wg = env.org.waitGroupEngine.requestInternalDependencies(pm2, 'r6-cum-wg', {
          taskId: down.taskId, originTurnId: 'turn-r6-cum', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'cli/pm', targetTaskId: up.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-r6-cum');
        const depId = wg.dependencies[0]!.requestId;

        const baseSha = git(env.root, 'rev-parse', 'HEAD');

        // Merge M1 on branch `dev`
        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm1, 'r6-cum-wt1', {
          projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/cum-1.txt'), 'm1\n');
        git(wt1.worktreePath, 'add', 'packages/core/cum-1.txt');
        git(wt1.worktreePath, 'commit', '-m', 'cum commit 1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm1, 'r6-cum-merge1', { worktreeId: wt1.worktreeId, approvedSha: sha1 });
        const shaM1 = m1.mergedCommitSha!;
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(1);

        // Switch root to a separate diverged branch `alt` rooted at baseSha (so M1 is NOT an ancestor of alt HEAD!)
        git(env.root, 'checkout', '-b', 'alt', baseSha);
        const altHeadBefore = git(env.root, 'rev-parse', 'HEAD');
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm1, 'r6-cum-wt2', {
          projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/cum-2.txt'), 'm2\n');
        git(wt2.worktreePath, 'add', 'packages/core/cum-2.txt');
        git(wt2.worktreePath, 'commit', '-m', 'cum commit 2');
        const sha2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');

        // CRITICAL (R7): Phase-1 pre-merge guard MUST reject merging on diverged branch `alt` BEFORE executing any Git merge!
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm1, 'r6-cum-merge2', { worktreeId: wt2.worktreeId, approvedSha: sha2 }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(altHeadBefore);
        expect(env.org.store.getWorktreeRecord(wt2.worktreeId)?.status).toBe('active');
        const obsStillM1 = getMergeReacceptanceObligations(env.org.store, up.taskId);
        expect(obsStillM1).toHaveLength(1);
        expect(obsStillM1[0]!.mergedCommitSha).toBe(shaM1);
        expect(obsStillM1[0]!.targetBranch).toBe('refs/heads/dev');

        // Also create a real non-ancestral commit N on `alt` (M1 is NOT an ancestor of N):
        writeFileSync(join(env.root, 'packages/core/alt-only.txt'), 'alt commit N\n');
        git(env.root, 'add', 'packages/core/alt-only.txt');
        git(env.root, 'commit', '-m', 'alt commit N');
        const shaN = git(env.root, 'rev-parse', 'HEAD');

        // Directly calling requireReacceptance(N) where M1 is NOT an ancestor of N MUST throw MERGE_REACCEPTANCE_MISMATCH and preserve M1!
        const revBeforeRebind = env.org.store.getTask(up.taskId)!.revision;
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt2, shaN, 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(up.taskId)!.revision).toBe(revBeforeRebind);
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId).map((o) => o.mergedCommitSha)).toEqual([shaM1]);

        // Even if the DB already holds two non-ancestral obligations [M1, N] (e.g. legacy state),
        // accepting N alone, accepting F (covers M1 only, NOT N), or accepting N then M1 MUST ALL be rejected without stripping ANY obligation!
        const bumpedRev = env.org.store.updateTask(up.taskId, { status: 'awaiting_review', bumpRevision: true }).revision;
        const attN = env.org.store.createAttempt({
          taskId: up.taskId, taskRevision: bumpedRev, executorAgentId: 'core/pm', turnId: 'turn-diverged-n',
          retryReason: 'worktree_merge_reacceptance:' + wt2.worktreeId,
        });
        env.org.store.updateAttemptStatus(attN.attemptId, 'succeeded');
        const artN = env.org.store.createArtifact({
          taskId: up.taskId, attemptId: attN.attemptId, kind: 'git_commit', versionRef: shaN, checksPassed: true,
        });
        saveMergeReacceptanceObligations(env.org.store, up.taskId, [
          obsStillM1[0]!,
          {
            obligationId: 'mro-diverged-n',
            worktreeId: wt2.worktreeId,
            repoRoot: env.root,
            targetBranch: 'refs/heads/dev',
            mergedCommitSha: shaN,
            requiredCommitShas: [shaN],
            attemptId: attN.attemptId,
            artifactId: artN.artifactId,
            taskRevision: bumpedRev,
            status: 'pending_reacceptance',
            forbiddenVersionRefs: [baseSha],
          },
        ]);

        // Accepting exactPending artN MUST FAIL because N does NOT cover M1 (no exactPending bypass, no stripping!)
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r7-div-acc-n', { artifactId: artN.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(2);
        expect(env.org.store.getTask(up.taskId)?.status).toBe('awaiting_review');
        expectErrorCode(
          () => env.org.waitGroupEngine.resolveInternalDependency('agent:cli/pm', 'r7-div-adopt-mid', {
            requestId: depId, stage: 'adopted',
          }),
          'MERGE_REACCEPTANCE_REQUIRED',
        );
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

        // Rejecting pending artN IS allowed (marks rejected_awaiting_superseding while preserving BOTH obligations!)
        const rejN = env.org.reviewArtifact(chief, 'r7-div-rej-n', { artifactId: artN.artifactId, verdict: 'rejected', note: 'must unify M1 and N' });
        expect(rejN.taskStatus).toBe('ready');
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(2);

        // Switch back to `dev` (at M1) and create F on top of M1 ONLY (covers M1 but NOT N) -> MUST BE REJECTED!
        git(env.root, 'checkout', 'dev');
        writeFileSync(join(env.root, 'packages/core/only-m1-fix.txt'), 'fix F on M1 without N\n');
        git(env.root, 'add', 'packages/core/only-m1-fix.txt');
        git(env.root, 'commit', '-m', 'fix F on M1 only');
        const shaFOnlyM1 = git(env.root, 'rev-parse', 'HEAD');

        const revForFix = env.org.store.getTask(up.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: up.taskId, taskRevision: revForFix, executorAgentId: 'core/pm', turnId: 'turn-r7-unify' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r7-div-sub-f-only', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaFOnlyM1, checksPassed: true, evidence: 'missing N',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        // Re-submitting M1 alone or N alone is ALSO rejected!
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r7-div-sub-m1-only', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaM1, checksPassed: true, evidence: 'only M1',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r7-div-sub-n-only', {
            taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaN, checksPassed: true, evidence: 'only N',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(2);
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');

        // Now create ONE unified merge commit U on `dev` that merges `alt` (so BOTH M1 and N are real Git ancestors of U!)
        git(env.root, 'merge', '--no-ff', '-m', 'unified merge U covering M1 and N', 'alt');
        const shaU = git(env.root, 'rev-parse', 'HEAD');
        const artU = env.org.submitArtifact(pm1, 'r7-div-sub-u', {
          taskId: up.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaU, checksPassed: true, evidence: 'unified U',
        }).artifact;
        const revU = env.org.reviewArtifact(chief, 'r7-div-acc-u', { artifactId: artU.artifactId, verdict: 'accepted' });
        expect(revU.taskStatus).toBe('succeeded');
        expect(getMergeReacceptanceObligations(env.org.store, up.taskId)).toHaveLength(0);
        expect(env.org.store.getWaitGroup(wg.waitGroup.waitGroupId)?.status).toBe('satisfied');
        expect(env.org.store.listResumeIntents('queued').some((ri) => ri.taskId === down.taskId)).toBe(true);
      }

      // --- (2) Rejected M1 blocks switching target to another branch (alt2) BEFORE Git merge, preserves M1 obligation, rejects old A1, and closes ONLY on superseding fix F1 built on M1 on `dev` ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r7 rejected M1 blocks diverged merge', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Rejected M1 + diverged guard', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm1 = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;
        const baseSha = git(env.root, 'rev-parse', 'HEAD');

        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm1, 'r6-rejcum-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/rc1.txt'), 'a1\n');
        git(wt1.worktreePath, 'add', 'packages/core/rc1.txt');
        git(wt1.worktreePath, 'commit', '-m', 'a1');
        const shaA1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm1, 'r6-rejcum-m1', { worktreeId: wt1.worktreeId, approvedSha: shaA1 });
        const shaM1 = m1.mergedCommitSha!;
        env.org.reviewArtifact(chief, 'r6-rejcum-rej1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });

        // Switch root to diverged branch alt2 (missing M1) -> mergeWorktree MUST be rejected BEFORE any Git merge!
        git(env.root, 'checkout', '-b', 'alt2', baseSha);
        const { worktree: wt2 } = env.org.worktreeManager.createWorktree(pm1, 'r6-rejcum-wt2', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt2.worktreePath, 'packages/core/rc2.txt'), 'a2\n');
        git(wt2.worktreePath, 'add', 'packages/core/rc2.txt');
        git(wt2.worktreePath, 'commit', '-m', 'a2');
        const shaA2 = git(wt2.worktreePath, 'rev-parse', 'HEAD');
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm1, 'r6-rejcum-m2', { worktreeId: wt2.worktreeId, approvedSha: shaA2 }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(baseSha);
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(1);
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)[0]!.mergedCommitSha).toBe(shaM1);

        // Old A1 STILL rejected; superseding fix F1 on top of M1 on `dev` closes M1 and completes Wave!
        const revNow = env.org.store.getTask(task.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: revNow, executorAgentId: 'core/pm', turnId: 'turn-r6-f1' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm1, 'r6-rejcum-old-a1', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaA1, checksPassed: true, evidence: 'stale a1',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        git(env.root, 'checkout', 'dev');
        writeFileSync(join(env.root, 'packages/core/rc1-fix.txt'), 'fix on M1\n');
        git(env.root, 'add', 'packages/core/rc1-fix.txt');
        git(env.root, 'commit', '-m', 'fix F1 on M1');
        const shaF1 = git(env.root, 'rev-parse', 'HEAD');

        const artF1 = env.org.submitArtifact(pm1, 'r6-rejcum-sub-f1', {
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF1, checksPassed: true, evidence: 'fix F1',
        }).artifact;
        const revF1 = env.org.reviewArtifact(chief, 'r6-rejcum-acc-f1', { artifactId: artF1.artifactId, verdict: 'accepted' });
        expect(revF1.taskStatus).toBe('succeeded');
        expect(env.org.budgetTracker.evaluateWaveSummary(wave.waveId)).toMatchObject({ status: 'succeeded', exitCode: 0 });
      }

      // --- (3) Shared resume target validity assertion: earlier WaitGroup's adopted target U1 enters pending merge reacceptance while WG2 is active/queued -> WaitGroupEngine, WaveDriver, AND direct dispatchTaskAttempt (with or without resumeIntentId) ALL block! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 shared resume target assertion', budget: env.org.config.runtime.waveBudget });
        const u1 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream U1', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const u2 = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Upstream U2', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Downstream D', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok', status: 'running', readOnly: true,
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const named = env.org.store.getPrincipal('core/named')!;
        const chief = env.org.store.getPrincipal('chief')!;

        // Satisfy WG1 on U1 first
        const wg1 = env.org.waitGroupEngine.requestInternalDependencies(named, 'r6-sh-wg1', {
          taskId: down.taskId, originTurnId: 'turn-sh-1', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'core/pm', targetTaskId: u1.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-sh-1');
        const attU1 = env.org.store.createAttempt({ taskId: u1.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-u1' });
        env.org.store.updateAttemptStatus(attU1.attemptId, 'succeeded');
        const artU1 = env.org.submitArtifact(pm, 'r6-sh-sub-u1', {
          taskId: u1.taskId, attemptId: attU1.attemptId, kind: 'report', versionRef: 'u1-v1', checksPassed: true, evidence: 'U1_OLD',
        }).artifact;
        env.org.reviewArtifact(chief, 'r6-sh-rev-u1', { artifactId: artU1.artifactId, verdict: 'accepted' });
        expect(env.org.store.getWaitGroup(wg1.waitGroup.waitGroupId)?.status).toBe('satisfied');
        const ri1 = env.org.store.listResumeIntents('queued').find((r) => r.waitGroupId === wg1.waitGroup.waitGroupId)!;
        env.org.store.cancelResumeIntent(ri1.intentId);

        // Register WG2 on U2 and satisfy WG2 -> down has queued ri2 for WG2!
        env.org.store.updateTask(down.taskId, { status: 'running' });
        const wg2 = env.org.waitGroupEngine.requestInternalDependencies(named, 'r6-sh-wg2', {
          taskId: down.taskId, originTurnId: 'turn-sh-2', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'core/pm', targetTaskId: u2.taskId }],
        });
        env.org.waitGroupEngine.markOriginTurnEnded('turn-sh-2');
        const attU2 = env.org.store.createAttempt({ taskId: u2.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'turn-u2' });
        env.org.store.updateAttemptStatus(attU2.attemptId, 'succeeded');
        const artU2 = env.org.submitArtifact(pm, 'r6-sh-sub-u2', {
          taskId: u2.taskId, attemptId: attU2.attemptId, kind: 'report', versionRef: 'u2-v1', checksPassed: true, evidence: 'U2_OK',
        }).artifact;
        env.org.reviewArtifact(chief, 'r6-sh-rev-u2', { artifactId: artU2.artifactId, verdict: 'accepted' });
        const ri2 = env.org.store.listResumeIntents('queued').find((r) => r.waitGroupId === wg2.waitGroup.waitGroupId)!;
        expect(ri2).toBeTruthy();

        // Now U1 (from earlier WG1!) merges M1 -> pending reacceptance!
        const { worktree: wtU1 } = env.org.worktreeManager.createWorktree(pm, 'r6-sh-wt1', {
          projectId: 'core', taskId: u1.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wtU1.worktreePath, 'packages/core/sh-u1.txt'), 'u1 merge\n');
        git(wtU1.worktreePath, 'add', 'packages/core/sh-u1.txt');
        git(wtU1.worktreePath, 'commit', '-m', 'u1 merge');
        const mU1 = env.org.worktreeManager.mergeWorktree(pm, 'r6-sh-m1', { worktreeId: wtU1.worktreeId });
        const artMU1 = mU1.reacceptanceArtifacts[0]!;

        // (a) Direct dispatchTaskAttempt WITH ri2 MUST reject with MERGE_REACCEPTANCE_REQUIRED!
        await expect(
          env.org.dispatchTaskAttempt(down.taskId, { prompt: 'try resume ri2', resumeIntentId: ri2.intentId }),
        ).rejects.toMatchObject({ code: 'MERGE_REACCEPTANCE_REQUIRED' });

        // (b) Direct dispatchTaskAttempt WITHOUT resumeIntentId MUST ALSO reject with MERGE_REACCEPTANCE_REQUIRED!
        await expect(
          env.org.dispatchTaskAttempt(down.taskId, { prompt: 'try bypass without resumeIntentId' }),
        ).rejects.toMatchObject({ code: 'MERGE_REACCEPTANCE_REQUIRED' });

        // (c) WaveDriver checkTaskDispatchReadiness MUST NOT dispatch `down` while U1 awaits reacceptance (even though WG2 only lists U2)!
        const downRuns: string[] = [];
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${down.taskId}`)) {
            downRuns.push(ctx.prompt);
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'noop', timestamp: env.clock.now() });
        });
        await env.org.runWave(wave.waveId, { maxTicks: 2 });
        expect(downRuns).toHaveLength(0);

        // Accept U1's merged commit M1 -> NOW down resumes cleanly via ri2 and receives fresh M1!
        env.org.reviewArtifact(chief, 'r6-sh-acc-mu1', { artifactId: artMU1.artifactId, verdict: 'accepted' });
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${down.taskId}`)) {
            downRuns.push(ctx.prompt);
            const attId = /attemptId=([^\s\]]+)/.exec(ctx.prompt)![1]!;
            env.org.submitArtifact(named, 'r6-sh-sub-down', {
              taskId: down.taskId, attemptId: attId, kind: 'report', versionRef: 'down-done', checksPassed: true, evidence: 'ok',
            });
          } else if (ctx.prompt.startsWith('[COORD:REVIEW_ARTIFACT]')) {
            const artId = /artifactId=([^\s]+)/.exec(ctx.prompt)![1]!;
            env.org.reviewArtifact(pm, `r6-sh-rev-${artId}`, { artifactId: artId, verdict: 'accepted' });
          }
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });
        const doneSum = await env.org.runWave(wave.waveId, { maxTicks: 6 });
        expect(doneSum).toMatchObject({ status: 'succeeded', exitCode: 0 });
        expect(downRuns).toHaveLength(1);
        expect(downRuns[0]).toContain(artMU1.versionRef);
      }

      // --- (4) Historical HEAD^ via requireReacceptance: real repo HEAD=M, HEAD^=A -> calling requireReacceptance with A MUST refuse binding A (no rev bump, no pending candidate, A cannot be accepted, Wave never returns succeeded/0)! ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r6 historical HEAD^ requireReacceptance', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Historical HEAD^ task', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        // Create initial worktree commit A and merge it -> repo HEAD=M, HEAD^=A (or baseSha=HEAD^, merged M=HEAD)
        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r6-hist-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/hist-a.txt'), 'commit A\n');
        git(wt.worktreePath, 'add', 'packages/core/hist-a.txt');
        git(wt.worktreePath, 'commit', '-m', 'commit A');
        const shaPreMerge = git(wt.worktreePath, 'rev-parse', 'HEAD');
        const mergeRes = env.org.worktreeManager.mergeWorktree(pm, 'r6-hist-merge', { worktreeId: wt.worktreeId, approvedSha: shaPreMerge });
        const shaM = mergeRes.mergedCommitSha!;
        const shaA = git(env.root, 'rev-parse', 'HEAD^');
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(shaM);
        expect(shaA).not.toBe(shaM);

        const revBefore = env.org.store.getTask(task.taskId)!.revision;
        const artCountBefore = env.org.store.listArtifacts(task.taskId).length;
        const updatedWt = env.org.store.getWorktreeRecord(wt.worktreeId)!;

        // Calling requireReacceptance with historical A=HEAD^ MUST throw MERGE_REACCEPTANCE_MISMATCH and refuse binding A!
        expectErrorCode(
          () => requireReacceptance(env.org.store, updatedWt, shaA, 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(task.taskId)!.revision).toBe(revBefore);
        expect(env.org.store.listArtifacts(task.taskId)).toHaveLength(artCountBefore);
        const obsAfter = getMergeReacceptanceObligations(env.org.store, task.taskId);
        expect(obsAfter).toHaveLength(1);
        expect(obsAfter[0]!.mergedCommitSha).toBe(shaM);

        // Directly calling upsertMergeReacceptanceObligation with historical A MUST throw MERGE_REACCEPTANCE_MISMATCH!
        expectErrorCode(
          () => upsertMergeReacceptanceObligation(env.org.store, task.taskId, {
            worktreeId: wt.worktreeId,
            repoRoot: env.root,
            mergedCommitSha: shaA,
            attemptId: 'att-hist-a',
            artifactId: 'art-hist-a',
            taskRevision: revBefore + 1,
            status: 'pending_reacceptance',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // Even if a rogue pending artifact for A were inserted, reviewArtifact MUST reject A with MERGE_REACCEPTANCE_MISMATCH!
        const rogueAtt = env.org.store.createAttempt({
          taskId: task.taskId, taskRevision: revBefore, executorAgentId: 'core/pm', turnId: 'turn-rogue-hist-a',
        });
        env.org.store.updateAttemptStatus(rogueAtt.attemptId, 'succeeded');
        const rogueArtA = env.org.store.createArtifact({
          taskId: task.taskId, attemptId: rogueAtt.attemptId, kind: 'git_commit', versionRef: shaA, checksPassed: true, evidence: 'hist A',
        });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r6-hist-rev-rogue-a', { artifactId: rogueArtA.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getArtifact(rogueArtA.artifactId)?.verdict).toBe('pending');
        expect(env.org.store.getTask(task.taskId)?.status).toBe('awaiting_review');
        const waveSum = env.org.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(waveSum.status).not.toBe('succeeded');
        expect(waveSum.exitCode).not.toBe(0);
      }

      // --- (5) openSession-suspended cancelTask on upstream: first dispatch rolls back before startTurn, second runWave dispatches 0 startTurn and NEVER passes rev1 A! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-open-cancel-up', goal: 'openSession cancel upstream', budget: env.orch.config.runtime.waveBudget });
        const up = env.orch.store.createTask({
          taskId: 't-r6-up-cancel', waveId: wave.waveId, projectId: 'p1', title: 'Upstream U', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const down = env.orch.store.createTask({
          taskId: 't-r6-down-cancel', waveId: wave.waveId, projectId: 'p1', title: 'Downstream D', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-oc-wg', {
          taskId: down.taskId, originTurnId: 'turn-r6-oc', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: up.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-r6-oc');
        const upAtt = env.orch.store.createAttempt({ taskId: up.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 'turn-up-1' });
        env.orch.store.updateAttemptStatus(upAtt.attemptId, 'succeeded');
        const upArt = env.orch.submitArtifact(env.p1Pm, 'r6-oc-sub-up', {
          taskId: up.taskId, attemptId: upAtt.attemptId, kind: 'report', versionRef: 'up-rev1-A', checksPassed: true, evidence: 'REV1_UPSTREAM_A_SECRET',
        }).artifact;
        env.orch.reviewArtifact(env.chief, 'r6-oc-rev-up', { artifactId: upArt.artifactId, verdict: 'accepted' });
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === down.taskId)!;
        expect(ri).toBeTruthy();

        const startedPrompts: string[] = [];
        env.setTurnHandler(async (ctx) => {
          startedPrompts.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'should never run', timestamp: env.clock.now() });
        });

        const origOpen = env.mock.openSession.bind(env.mock);
        let cancelledDuringOpen = false;
        env.mock.openSession = async (input, signal) => {
          const res = await origOpen(input, signal);
          if (!cancelledDuringOpen && input.principal.agentId === 'p1/w1') {
            cancelledDuringOpen = true;
            env.orch.cancelTask('user:op', 'r6-cancel-up-mid-open', up.taskId);
          }
          return res;
        };

        try {
          // First run: Gate 4 (post-openSession pre-startTurn tx) rejects with TARGET_TASK_INVALID & rolls back before startTurn!
          await expect(
            env.orch.dispatchTaskAttempt(down.taskId, {
              resumeIntentId: ri.intentId,
              prompt: 'resume with REV1_UPSTREAM_A_SECRET',
            }),
          ).rejects.toMatchObject({ code: 'TARGET_TASK_INVALID' });
        } finally {
          env.mock.openSession = origOpen;
        }
        expect(cancelledDuringOpen).toBe(true);
        expect(startedPrompts).toHaveLength(0);
        expect(env.orch.store.getTask(up.taskId)?.status).toBe('cancelled');
        expect(env.orch.store.getTask(down.taskId)?.status).toBe('ready');

        // Second run via runWave -> 0 startTurn, never passes REV1_UPSTREAM_A_SECRET!
        await env.orch.runWave(wave.waveId, { maxTicks: 3 });
        expect(startedPrompts).toHaveLength(0);
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'retry with ri' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_INVALID' });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { prompt: 'retry without ri' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_INVALID' });
        expect(startedPrompts).toHaveLength(0);
      }

      // --- (6) Explicit resolveInternalDependency(adopted) on pending/0-artifact target AND stale/non-succeeded artifact target -> readiness + all dispatch gates block with TARGET_TASK_NOT_ACCEPTED (0 startTurn)! ---
      {
        const env = makeSimpleEnv();
        const wave = env.orch.store.createWave({ waveId: 'wv-r6-pending-adopt', goal: 'pending target adopt block', budget: env.orch.config.runtime.waveBudget });
        const pendUp = env.orch.store.createTask({
          taskId: 't-r6-pend-up', waveId: wave.waveId, projectId: 'p1', title: 'Pending 0-artifact target', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'pending',
        });
        const down = env.orch.store.createTask({
          taskId: 't-r6-pend-down', waveId: wave.waveId, projectId: 'p1', title: 'Downstream on pending', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
        });
        const wg = env.orch.waitGroupEngine.requestInternalDependencies(env.w1, 'r6-pa-wg', {
          taskId: down.taskId, originTurnId: 'turn-r6-pa', quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p1/pm', targetTaskId: pendUp.taskId }],
        });
        env.orch.waitGroupEngine.markOriginTurnEnded('turn-r6-pa');
        // Explicitly adopt pending target directly (WaitGroupEngine stays compatible with unit-level sibling adoption)
        env.orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r6-pa-adopt', {
          requestId: wg.dependencies[0]!.requestId, stage: 'adopted',
        });
        const ri = env.orch.store.listResumeIntents('queued').find((r) => r.taskId === down.taskId)!;
        expect(ri).toBeTruthy();

        const downTurns: string[] = [];
        env.setTurnHandler(async (ctx) => {
          if (ctx.prompt.includes(`[TASK:${down.taskId}`)) downTurns.push(ctx.prompt);
          ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: env.clock.now() });
        });

        // Downstream dispatch MUST be blocked with TARGET_TASK_NOT_ACCEPTED both with and without resumeIntentId, and in runWave (0 startTurn)!
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'try resume pending' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { prompt: 'try direct pending' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        // Prevent pendUp from being dispatched itself by pausing it, then verify runWave refuses to dispatch `down`!
        env.orch.store.updateTask(pendUp.taskId, { status: 'awaiting_review' });
        await env.orch.runWave(wave.waveId, { maxTicks: 2 });
        expect(downTurns).toHaveLength(0);

        // Even if pendUp becomes `succeeded` with a stale/non-latest artifact or failed producing attempt, strict check STILL blocks!
        const failedAtt = env.orch.store.createAttempt({ taskId: pendUp.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 't-fail-att' });
        env.orch.store.updateAttemptStatus(failedAtt.attemptId, 'failed');
        const badAttArt = env.orch.store.createArtifact({
          taskId: pendUp.taskId, attemptId: failedAtt.attemptId, kind: 'report', versionRef: 'bad-att-v1', checksPassed: true, evidence: 'BAD_ATT',
        });
        env.orch.store.recordArtifactVerdict(badAttArt.artifactId, 'accepted', 'agent:chief', 'ok');
        env.orch.store.updateTask(pendUp.taskId, { status: 'succeeded' });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'bad attempt status' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });

        // Good succeeded attempt at rev 1, followed by a newer non-accepted latest artifact -> strict check STILL blocks!
        const okAtt = env.orch.store.createAttempt({ taskId: pendUp.taskId, taskRevision: 1, executorAgentId: 'p1/pm', turnId: 't-ok-att' });
        env.orch.store.updateAttemptStatus(okAtt.attemptId, 'succeeded');
        const okArt = env.orch.store.createArtifact({
          taskId: pendUp.taskId, attemptId: okAtt.attemptId, kind: 'report', versionRef: 'ok-v1', checksPassed: true, evidence: 'OK_V1',
        });
        env.orch.store.recordArtifactVerdict(okArt.artifactId, 'accepted', 'agent:chief', 'ok');
        env.orch.store.createArtifact({
          taskId: pendUp.taskId, attemptId: okAtt.attemptId, kind: 'report', versionRef: 'newer-pending-v2', checksPassed: true, evidence: 'UNACCEPTED_LATEST',
        });
        await expect(
          env.orch.dispatchTaskAttempt(down.taskId, { resumeIntentId: ri.intentId, prompt: 'stale non-latest' }),
        ).rejects.toMatchObject({ code: 'TARGET_TASK_NOT_ACCEPTED' });
        expect(downTurns).toHaveLength(0);
      }
    });

    it('[R2-NEW-P0 #2] enforces live readGitBranchState over explicit targetBranch, strict single-root/.every multi-branch rejection, and full 40-char lowercase OID forbidden set', () => {
      // --- (2a) Explicit targetBranch: null NEVER bypasses live readGitBranchState when repo is re-attached to a named branch ---
      {
        const env = makeGitWorkspace();
        git(env.root, 'checkout', '--detach', 'HEAD');
        const wave = env.org.store.createWave({ goal: 'r8 explicit targetBranch bypass', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Detached rebind guard', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        const { worktree: wt1 } = env.org.worktreeManager.createWorktree(pm, 'r8-2a-wt1', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt1.worktreePath, 'packages/core/r8-2a.txt'), 'v1\n');
        git(wt1.worktreePath, 'add', 'packages/core/r8-2a.txt');
        git(wt1.worktreePath, 'commit', '-m', 'r8-2a v1');
        const sha1 = git(wt1.worktreePath, 'rev-parse', 'HEAD');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r8-2a-m1', { worktreeId: wt1.worktreeId, approvedSha: sha1 });
        const shaM1 = m1.mergedCommitSha!;
        env.org.reviewArtifact(chief, 'r8-2a-rej', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });

        // Attach a named branch on top of M1 and create a new commit
        git(env.root, 'checkout', '-b', 'named-reattach', shaM1);
        writeFileSync(join(env.root, 'packages/core/r8-2a-fix.txt'), 'attached fix\n');
        git(env.root, 'add', 'packages/core/r8-2a-fix.txt');
        git(env.root, 'commit', '-m', 'r8-2a attached fix');
        const shaAttached = git(env.root, 'rev-parse', 'HEAD');

        const revBefore = env.org.store.getTask(task.taskId)!.revision;
        const artCountBefore = env.org.store.listArtifacts(task.taskId).length;
        // Explicitly passing `{ targetBranch: null }` MUST be rejected by live readGitBranchState -> NO rev bump, NO new artifact!
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt1, shaAttached, 'core/pm', true, { targetBranch: null }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(task.taskId)!.revision).toBe(revBefore);
        expect(env.org.store.listArtifacts(task.taskId)).toHaveLength(artCountBefore);

        expectErrorCode(
          () => upsertMergeReacceptanceObligation(env.org.store, task.taskId, {
            worktreeId: wt1.worktreeId, repoRoot: env.root, targetBranch: null,
            mergedCommitSha: shaAttached, requiredCommitShas: [shaAttached],
            attemptId: 'att-bad', artifactId: 'art-bad', taskRevision: revBefore,
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => assertMergeTargetMatchesObligations(env.org.store, task.taskId, {
            repoRoot: env.root, targetBranch: null, headCommitSha: shaAttached,
          }),
          'TARGET_BRANCH_CHANGED',
        );
      }

      // --- (2b) Conflicting multi-branch obligations (`null` + current branch) AND conflicting multi-repoRoot obligations reject consistently at ALL entry points ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r8 conflicting branch obligations', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Conflicting obligations', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;
        const currentBranch = git(env.root, 'symbolic-ref', '--quiet', 'HEAD');
        const headSha = git(env.root, 'rev-parse', 'HEAD');

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r8-2b-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r8-2b.txt'), 'change\n');
        git(wt.worktreePath, 'add', 'packages/core/r8-2b.txt');
        git(wt.worktreePath, 'commit', '-m', 'r8-2b change');
        const shaWt = git(wt.worktreePath, 'rev-parse', 'HEAD');

        // Seed TWO conflicting obligations on the SAME repo: one detached (null) and one attached (currentBranch)
        saveMergeReacceptanceObligations(env.org.store, task.taskId, [
          {
            obligationId: 'r8-ob-detached', worktreeId: wt.worktreeId, repoRoot: env.root, targetBranch: null,
            mergedCommitSha: headSha, requiredCommitShas: [headSha], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
          {
            obligationId: 'r8-ob-attached', worktreeId: wt.worktreeId, repoRoot: env.root, targetBranch: currentBranch,
            mergedCommitSha: headSha, requiredCommitShas: [headSha], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
        ]);

        // 1. Pre-merge check rejects BEFORE Git merge!
        expectErrorCode(
          () => env.org.worktreeManager.mergeWorktree(pm, 'r8-2b-merge', { worktreeId: wt.worktreeId, approvedSha: shaWt }),
          'TARGET_BRANCH_CHANGED',
        );
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(headSha);

        // 2. submitArtifact rejects!
        const att = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'r8-2b-t1' });
        env.org.store.updateAttemptStatus(att.attemptId, 'succeeded');
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2b-sub', {
            taskId: task.taskId, attemptId: att.attemptId, kind: 'git_commit', versionRef: headSha, checksPassed: true, evidence: 'ok',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // 3. reviewArtifact(accepted) rejects!
        const seededArt = env.org.store.createArtifact({
          taskId: task.taskId, attemptId: att.attemptId, kind: 'git_commit', versionRef: headSha, checksPassed: true, evidence: 'seeded',
        });
        env.org.store.updateTask(task.taskId, { status: 'awaiting_review' });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r8-2b-rev', { artifactId: seededArt.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );

        // 4. reconcileMergeReacceptanceOnAcceptance rejects & leaves both obligations intact!
        expectErrorCode(
          () => reconcileMergeReacceptanceOnAcceptance(env.org.store, env.org.store.getTask(task.taskId)!, seededArt),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(2);

        // 5. Conflicting multi-repoRoot obligations ALSO rejected consistently!
        const envOther = makeGitWorkspace();
        const otherHead = git(envOther.root, 'rev-parse', 'HEAD');
        saveMergeReacceptanceObligations(env.org.store, task.taskId, [
          {
            obligationId: 'r8-ob-root1', worktreeId: wt.worktreeId, repoRoot: env.root, targetBranch: currentBranch,
            mergedCommitSha: headSha, requiredCommitShas: [headSha], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
          {
            obligationId: 'r8-ob-root2', worktreeId: 'wt-other', repoRoot: envOther.root, targetBranch: currentBranch,
            mergedCommitSha: otherHead, requiredCommitShas: [otherHead], attemptId: '', artifactId: '', taskRevision: 1,
            status: 'rejected_awaiting_superseding', forbiddenVersionRefs: [],
          },
        ]);
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2b-sub-multiroot', {
            taskId: task.taskId, attemptId: att.attemptId, kind: 'git_commit', versionRef: headSha, checksPassed: true, evidence: 'multiroot',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r8-2b-rev-multiroot', { artifactId: seededArt.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
      }

      // --- (2c) Abbreviated SHA in forbiddenVersionRefs CANNOT be bypassed by full 40-char lowercase/uppercase or other prefix ---
      {
        const env = makeGitWorkspace();
        const wave = env.org.store.createWave({ goal: 'r8 40-char OID forbidden set', budget: env.org.config.runtime.waveBudget });
        const task = env.org.store.createTask({
          waveId: wave.waveId, projectId: 'core', title: 'Forbidden OID normalization', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
        });
        const pm = env.org.store.getPrincipal('core/pm')!;
        const chief = env.org.store.getPrincipal('chief')!;

        // Prior artifact submitted with 10-char abbreviated SHA before merge
        const baseFull = git(env.root, 'rev-parse', 'HEAD');
        const att0 = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: 1, executorAgentId: 'core/pm', turnId: 'r8-2c-t0' });
        env.org.store.updateAttemptStatus(att0.attemptId, 'succeeded');
        env.org.submitArtifact(pm, 'r8-2c-sub0', {
          taskId: task.taskId, attemptId: att0.attemptId, kind: 'git_commit', versionRef: baseFull.slice(0, 10), checksPassed: true, evidence: 'short base',
        });

        const { worktree: wt } = env.org.worktreeManager.createWorktree(pm, 'r8-2c-wt', {
          projectId: 'core', taskId: task.taskId, agentId: 'core/pm',
        });
        writeFileSync(join(wt.worktreePath, 'packages/core/r8-2c.txt'), 'm1\n');
        git(wt.worktreePath, 'add', 'packages/core/r8-2c.txt');
        git(wt.worktreePath, 'commit', '-m', 'r8-2c m1');
        const m1 = env.org.worktreeManager.mergeWorktree(pm, 'r8-2c-m1', { worktreeId: wt.worktreeId });
        const shaM1 = m1.mergedCommitSha!;
        // Stored forbiddenVersionRefs MUST already normalize the 10-char base SHA to full 40-char lowercase OID!
        const storedObs = getMergeReacceptanceObligations(env.org.store, task.taskId);
        expect(storedObs[0]!.forbiddenVersionRefs).toContain(baseFull.toLowerCase());

        // Reject M1, create descendant commit F on top of M1 (NOT a strict ancestor of M1 -> ONLY forbiddenVersionRefs guards F!),
        // and inject a legacy 10-char abbreviated SHA of F into forbiddenVersionRefs!
        env.org.reviewArtifact(chief, 'r8-2c-rej1', { artifactId: m1.reacceptanceArtifacts[0]!.artifactId, verdict: 'rejected' });
        writeFileSync(join(env.root, 'packages/core/r8-2c-f.txt'), 'forbidden fix F\n');
        git(env.root, 'add', 'packages/core/r8-2c-f.txt');
        git(env.root, 'commit', '-m', 'r8-2c forbidden fix F');
        const shaF = git(env.root, 'rev-parse', 'HEAD');
        const curObs = getMergeReacceptanceObligations(env.org.store, task.taskId);
        saveMergeReacceptanceObligations(env.org.store, task.taskId, [
          {
            ...curObs[0]!,
            forbiddenVersionRefs: [...(curObs[0]!.forbiddenVersionRefs ?? []), shaF.slice(0, 10)],
          },
        ]);

        const revNow = env.org.store.getTask(task.taskId)!.revision;
        const fixAtt = env.org.store.createAttempt({ taskId: task.taskId, taskRevision: revNow, executorAgentId: 'core/pm', turnId: 'r8-2c-fix' });
        env.org.store.updateAttemptStatus(fixAtt.attemptId, 'succeeded');

        // Full 40-char lowercase, full 40-char UPPERCASE, and 8-char prefix of F MUST ALL be rejected!
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2c-sub-full-lower', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.toLowerCase(), checksPassed: true, evidence: 'bypass full',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2c-sub-full-upper', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.toUpperCase(), checksPassed: true, evidence: 'bypass upper',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => env.org.submitArtifact(pm, 'r8-2c-sub-short8', {
            taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.slice(0, 8), checksPassed: true, evidence: 'bypass short8',
          }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expectErrorCode(
          () => requireReacceptance(env.org.store, wt, shaF.toLowerCase(), 'core/pm', true),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        const injectedF = env.org.store.createArtifact({
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF.toLowerCase(), checksPassed: true, evidence: 'injected F',
        });
        env.org.store.updateTask(task.taskId, { status: 'awaiting_review' });
        expectErrorCode(
          () => env.org.reviewArtifact(chief, 'r8-2c-rev-f', { artifactId: injectedF.artifactId, verdict: 'accepted' }),
          'MERGE_REACCEPTANCE_MISMATCH',
        );
        expect(env.org.store.getTask(task.taskId)?.status).not.toBe('succeeded');

        // A genuinely new commit F2 on top of F (NOT forbidden) passes cleanly!
        writeFileSync(join(env.root, 'packages/core/r8-2c-f2.txt'), 'clean fix F2\n');
        git(env.root, 'add', 'packages/core/r8-2c-f2.txt');
        git(env.root, 'commit', '-m', 'r8-2c clean fix F2');
        const shaF2 = git(env.root, 'rev-parse', 'HEAD');
        const artF2 = env.org.submitArtifact(pm, 'r8-2c-sub-f2', {
          taskId: task.taskId, attemptId: fixAtt.attemptId, kind: 'git_commit', versionRef: shaF2, checksPassed: true, evidence: 'clean F2',
        }).artifact;
        const accF2 = env.org.reviewArtifact(chief, 'r8-2c-rev-f2', { artifactId: artF2.artifactId, verdict: 'accepted' });
        expect(accF2.taskStatus).toBe('succeeded');
        expect(getMergeReacceptanceObligations(env.org.store, task.taskId)).toHaveLength(0);
        expect(shaM1).toBeTruthy();
      }
    });

    it.each(['merged', 'removed', 'no-op'])('[R2-NEW-P0 #3] checks sibling obligations before git merge (%s), without unknown intents or leftover locks', (scenario) => {
      const env = makeGitWorkspace();
      const wave = env.org.store.createWave({ goal: 'r8 sibling pre-merge check', budget: env.org.config.runtime.waveBudget });
      const tSib = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Merged sibling', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
      });
      const tMain = env.org.store.createTask({
        waveId: wave.waveId, projectId: 'core', title: 'Primary merge task', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
      });
      const pm = env.org.store.getPrincipal('core/pm')!;
      const baseSha = git(env.root, 'rev-parse', 'HEAD');

      // Merge sibling task tSib into `dev` -> tSib now holds unclosed merge obligation `shaMSib`
      const { worktree: wtSib } = env.org.worktreeManager.createWorktree(pm, 'r8-sib-wt1', {
        projectId: 'core', taskId: tSib.taskId, agentId: 'core/pm',
      });
      writeFileSync(join(wtSib.worktreePath, 'packages/core/r8-sib.txt'), 'sibling change\n');
      git(wtSib.worktreePath, 'add', 'packages/core/r8-sib.txt');
      git(wtSib.worktreePath, 'commit', '-m', 'sibling change');
      const mSib = env.org.worktreeManager.mergeWorktree(pm, 'r8-sib-m1', { worktreeId: wtSib.worktreeId });
      expect(mSib.merged).toBe(true);
      expect(getMergeReacceptanceObligations(env.org.store, tSib.taskId)).toHaveLength(1);

      if (scenario === 'removed') {
        env.org.worktreeManager.cleanupWorktree(pm, 'r8-sib-clean', { worktreeId: wtSib.worktreeId, deleteBranch: false });
        expect(env.org.store.getWorktreeRecord(wtSib.worktreeId)?.status).toBe('removed');
      }
      if (scenario === 'no-op') {
        const [ob] = getMergeReacceptanceObligations(env.org.store, tSib.taskId);
        saveMergeReacceptanceObligations(env.org.store, tSib.taskId, [
          { ...ob!, forbiddenVersionRefs: [mSib.mergedCommitSha!.slice(0, 10)] },
        ]);
      } else {
        git(env.root, 'reset', '--hard', baseSha);
        expect(git(env.root, 'rev-parse', 'HEAD')).toBe(baseSha);
      }

      // Create primary task worktree wtMain and commit a change
      const { worktree: wtMain } = env.org.worktreeManager.createWorktree(pm, 'r8-sib-wt2', {
        projectId: 'core', taskId: tMain.taskId, agentId: 'core/named',
      });
      if (scenario !== 'no-op') {
        writeFileSync(join(wtMain.worktreePath, 'packages/core/r8-main.txt'), 'main change\n');
        git(wtMain.worktreePath, 'add', 'packages/core/r8-main.txt');
        git(wtMain.worktreePath, 'commit', '-m', 'main change');
      }

      const intentsBefore = env.org.store.listWorktreeOperationIntents().length;
      const reflogBefore = git(env.root, 'reflog', '--format=%H');

      // Merging wtMain MUST fail BEFORE executing any Git merge with MERGE_REACCEPTANCE_MISMATCH!
      expectErrorCode(
        () => env.org.worktreeManager.mergeWorktree(pm, 'r8-sib-m2', { worktreeId: wtMain.worktreeId }),
        'MERGE_REACCEPTANCE_MISMATCH',
      );
      expect(git(env.root, 'rev-parse', 'HEAD')).toBe(scenario === 'no-op' ? mSib.mergedCommitSha : baseSha);
      expect(git(env.root, 'reflog', '--format=%H')).toBe(reflogBefore);
      expect(env.org.store.listWorktreeOperationIntents()).toHaveLength(intentsBefore);
      expect(env.org.store.listWorktreeOperationIntents({ phase: 'unknown' })).toHaveLength(0);
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
      expect(env.org.lockManager.inspect(wtMain.worktreePath)).toBeNull();
      expect(env.org.store.getWorktreeRecord(wtMain.worktreeId)?.status).toBe('active');
    });
});
