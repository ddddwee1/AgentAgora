import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
  formatUserActorKey,
  HEADLESS_EXIT_CODES,
  parseAgoraConfig,
  type AgentPrincipal,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgoraCoreError,
  AgoraOrchestrator,
  DirectoryLockError,
  IdempotencyConflictError,
  ManualClock,
  PolicyForbiddenError,
  ReconcileConflictError,
  SimulatedCrashError,
} from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  const allowedScopes =
    role === 'chief'
      ? ['root', 'council']
      : role === 'pm'
        ? ['council', `project:${projectId}`]
        : [`project:${projectId}`];
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes,
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

describe('Phase 2 REQ-01 Walking Skeleton + Rules B / C2 / D', () => {
  let tempDir = '';
  let dbPath = '';
  let projADir = '';
  let projBDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-req01-'));
    dbPath = join(tempDir, 'state.sqlite');
    projADir = join(tempDir, 'proj-a');
    projBDir = join(tempDir, 'proj-b');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  function createOrchestrator(
    clock: ManualClock,
    mockAdapter: ScriptedMockAdapter,
    overrides?: { workerLimit?: number; maxDurationMin?: number; maxTotalTurns?: number },
  ) {
    const config = parseAgoraConfig({
      runtime: {
        concurrency: { chief: 1, pm: 2, worker: overrides?.workerLimit ?? 1 },
        waveBudget: {
          maxTotalTurns: overrides?.maxTotalTurns ?? 40,
          maxDurationMin: overrides?.maxDurationMin ?? 30,
          maxParallelBranches: 4,
        },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-req01',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mockAdapter },
    });
    const chief = makePrincipal('ws-req01', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-req01', 'p1/pm', 'pm', 'p1', projADir);
    const w1 = makePrincipal('ws-req01', 'p1/w1', 'worker', 'p1', projADir);
    const pm2 = makePrincipal('ws-req01', 'p2/pm', 'pm', 'p2', projBDir);
    const w2 = makePrincipal('ws-req01', 'p2/w2', 'worker', 'p2', projBDir);

    for (const p of [chief, pm1, w1, pm2, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    return { orch, chief, pm1, w1, pm2, w2 };
  }

  it('executes full REQ-01 6-step cross-project flow with workerPool=1, offered/adopted restart separation, idempotency, and fixed-version review', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    let w1ResumeRuns = 0;

    const makeMock = (getOrch: () => AgoraOrchestrator, w1Ref: () => AgentPrincipal) =>
      new ScriptedMockAdapter({
        onTurn: async (ctx) => {
          if (ctx.prompt.includes('W1_INITIAL')) {
            const orch = getOrch();
            const w1 = w1Ref();
            const reqPayload = {
              taskId: 'task-t1',
              originTurnId: ctx.turnId,
              quorum: { mode: 'all' as const, threshold: 1 },
              items: [
                {
                  handlerAgentId: 'p1/pm',
                  contractId: 'auth-v2',
                  versionConstraint: '>=2',
                  summary: 'Need /v2/auth schema',
                },
              ],
            };
            // Step 2: submit dependency + verify idempotent replay + verify 409 conflict on different payload
            const first = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-w1-dep', reqPayload);
            expect(first.replayed).toBe(false);
            const replay = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-w1-dep', reqPayload);
            expect(replay.replayed).toBe(true);
            expect(replay.waitGroup.waitGroupId).toBe(first.waitGroup.waitGroupId);
            expect(() =>
              orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-w1-dep', {
                ...reqPayload,
                items: [{ handlerAgentId: 'p1/pm', contractId: 'different-contract', summary: 'conflict' }],
              }),
            ).toThrow(IdempotencyConflictError);

            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'Waiting on /v2/auth contract',
              timestamp: clock.now(),
            });
            return;
          }

          if (ctx.prompt.includes('W2_EXTRACT')) {
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'Extracted /v2/auth OpenAPI schema',
              timestamp: clock.now(),
            });
            return;
          }

          if (ctx.prompt.includes('W1_RESUME')) {
            w1ResumeRuns++;
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'Implemented auth-v2@rev2 integration',
              timestamp: clock.now(),
            });
          }
        },
      });

    let activeOrch!: AgoraOrchestrator;
    let activeW1!: AgentPrincipal;
    const mock1 = makeMock(() => activeOrch, () => activeW1);
    const env1 = createOrchestrator(clock, mock1, { workerLimit: 1 });
    activeOrch = env1.orch;
    activeW1 = env1.w1;
    env1.orch.boot();

    // Step 1: Create Wave & delegate T1
    const wave = env1.orch.store.createWave({
      waveId: 'wave-req01',
      goal: 'Integrate /v2/auth between p1 and p2',
      budget: env1.orch.config.runtime.waveBudget,
    });
    const t1 = env1.orch.store.createTask({
      taskId: 'task-t1',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Implement auth-v2 consumer in p1',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'Passes integration tests against auth-v2>=2',
      targetDir: projADir,
    });

    // Step 2: Run W1 initial turn -> registers WaitGroup + ends turn -> releases workerPool(1), branch, and directory lock!
    await env1.orch.dispatchTaskAttempt(t1.taskId, { prompt: 'W1_INITIAL' });
    expect(env1.orch.store.getTask('task-t1')?.status).toBe('waiting_dependency');
    expect(env1.orch.scheduler.getStatusSnapshot(env1.orch.store).worker.active).toBe(0);
    expect(env1.orch.lockManager.inspect(projADir)).toBeNull();
    expect(env1.orch.budgetTracker.getActiveBranchCount(wave.waveId)).toBe(0);

    const internalDep = env1.orch.store.listDependencies({ requesterTaskId: 'task-t1' })[0]!;

    // Step 3: PM1 checks contracts (miss) -> derives sanitized EXT-01 (rejects leaked internal taskId!)
    expect(env1.orch.store.listContracts('auth-v2')).toHaveLength(0);
    expect(() =>
      env1.orch.waitGroupEngine.createExternalDependencyRequest(env1.pm1, 'cmd-leak', {
        internalRequestId: internalDep.requestId,
        toProjectId: 'p2',
        toPmId: 'p2/pm',
        contractId: 'auth-v2',
        summary: 'Need schema for task-1234abcd',
      }),
    ).toThrow(PolicyForbiddenError);

    const { externalDependency: ext1 } = env1.orch.waitGroupEngine.createExternalDependencyRequest(
      env1.pm1,
      'cmd-ext-1',
      {
        internalRequestId: internalDep.requestId,
        toProjectId: 'p2',
        toPmId: 'p2/pm',
        contractId: 'auth-v2',
        versionConstraint: '>=2',
        summary: 'Need stable /v2/auth schema contract',
      },
    );

    // PM2 delegates T2 to W2 -> STILL executes cleanly even though worker pool limit is 1!
    const t2 = env1.orch.store.createTask({
      taskId: 'task-t2',
      waveId: wave.waveId,
      projectId: 'p2',
      title: 'Extract /v2/auth schema in p2',
      assignee: 'p2/w2',
      acceptor: 'p2/pm',
      acceptanceCriteria: 'Schema validated',
      targetDir: projBDir,
    });
    const t2Run = await env1.orch.dispatchTaskAttempt(t2.taskId, { prompt: 'W2_EXTRACT' });
    const t2Art = env1.orch.submitArtifact(env1.w2, 'cmd-w2-art', {
      taskId: t2.taskId,
      attemptId: t2Run.attempt.attemptId,
      kind: 'contract',
      versionRef: 'auth-v2@rev1',
      checksPassed: true,
    });
    env1.orch.reviewArtifact(env1.pm2, 'cmd-pm2-rev', { artifactId: t2Art.artifact.artifactId, verdict: 'accepted' });
    expect(env1.orch.store.getTask(t2.taskId)?.status).toBe('succeeded');

    // Step 4 (Rule B): PM2 publishes rev1 and offers stage="offered" -> Daemon RESTARTS immediately!
    const c1 = env1.orch.store.publishContract({
      contractId: 'auth-v2',
      publisherProjectId: 'p2',
      publishedByAgentId: 'p2/pm',
      schemaPayload: '{"version":1}',
    });
    env1.orch.waitGroupEngine.offerExternalDependency(env1.pm2, 'cmd-offer-1', {
      externalRequestId: ext1.externalRequestId,
      contractId: 'auth-v2',
      offeredRevision: c1.revision,
    });

    // Simulate full Daemon restart right after PM2's `stage="offered"`!
    await env1.orch.shutdown();
    const mock2 = makeMock(() => activeOrch, () => activeW1);
    const env2 = createOrchestrator(clock, mock2, { workerLimit: 1 });
    activeOrch = env2.orch;
    activeW1 = env2.w1;
    const boot2 = env2.orch.boot();

    // CRITICAL Rule B assertion: W1 MUST NOT have a resume_intent or leave waiting_dependency after `offered` + restart!
    expect(boot2.queuedResumeIntents).toBe(0);
    expect(env2.orch.store.listResumeIntents()).toHaveLength(0);
    expect(env2.orch.store.getTask('task-t1')?.status).toBe('waiting_dependency');

    // PM1 rejects rev1 (constraint >=2); PM2 publishes rev2 & offers; PM1 formally adopts rev2 (`stage="adopted"`)
    env2.orch.waitGroupEngine.rejectExternalOffer(env2.pm1, 'cmd-rej-1', {
      externalRequestId: ext1.externalRequestId,
      reason: 'Need revision >= 2',
    });
    expect(env2.orch.store.listResumeIntents()).toHaveLength(0);

    const c2 = env2.orch.store.publishContract({
      contractId: 'auth-v2',
      publisherProjectId: 'p2',
      publishedByAgentId: 'p2/pm',
      schemaPayload: '{"version":2,"endpoints":["/v2/auth"]}',
    });
    env2.orch.waitGroupEngine.offerExternalDependency(env2.pm2, 'cmd-offer-2', {
      externalRequestId: ext1.externalRequestId,
      contractId: 'auth-v2',
      offeredRevision: c2.revision,
    });

    const adopted = env2.orch.waitGroupEngine.adoptExternalDependency(env2.pm1, 'cmd-adopt-2', {
      externalRequestId: ext1.externalRequestId,
      internalRequestId: internalDep.requestId,
      contractId: 'auth-v2',
      adoptedRevision: c2.revision,
    });
    expect(adopted.adoptedRevision).toBe(2);
    expect(adopted.evaluation.waitGroup.status).toBe('satisfied');
    expect(adopted.evaluation.resumeIntent).toBeDefined();

    // Re-offering rejected stale rev1 MUST be rejected 409, and duplicate adoption of rev2 MUST NOT overwrite adoptedContractRevision=2 or create a 2nd resume_intent!
    expect(() =>
      env2.orch.waitGroupEngine.offerExternalDependency(env2.pm2, 'cmd-reoffer-1', {
        externalRequestId: ext1.externalRequestId,
        contractId: 'auth-v2',
        offeredRevision: 1,
      }),
    ).toThrow(AgoraCoreError);
    const dupAdopt = env2.orch.waitGroupEngine.adoptExternalDependency(env2.pm1, 'cmd-dup-adopt-2', {
      externalRequestId: ext1.externalRequestId,
      internalRequestId: internalDep.requestId,
      contractId: 'auth-v2',
      adoptedRevision: 2,
    });
    expect(dupAdopt.adoptedRevision).toBe(2);
    expect(env2.orch.store.getTaskContractAdoption('task-t1', 'auth-v2')?.adoptedContractRevision).toBe(2);
    expect(env2.orch.store.listResumeIntents()).toHaveLength(1);

    // W1 claims the single resume_intent and runs EXACTLY ONCE
    const resumeIntent = env2.orch.store.listResumeIntents('queued')[0]!;
    const t1Resume = await env2.orch.dispatchTaskAttempt('task-t1', {
      prompt: 'W1_RESUME with auth-v2@rev2',
      resumeIntentId: resumeIntent.intentId,
      expectedTaskRevision: 1,
    });
    expect(w1ResumeRuns).toBe(1);

    // Step 6 (Rule D): Fixed-version artifact review -> v1 rejected, v2 accepted, v1 verdict stays immutable!
    const artV1 = env2.orch.submitArtifact(env2.w1, 'cmd-art-v1', {
      taskId: 'task-t1',
      attemptId: t1Resume.attempt.attemptId,
      kind: 'git_commit',
      versionRef: 'sha-v1',
      checksPassed: false,
    });
    env2.orch.reviewArtifact(env2.pm1, 'cmd-rev-v1', {
      artifactId: artV1.artifact.artifactId,
      verdict: 'rejected',
      note: 'Missing edge case test',
    });
    expect(env2.orch.store.getArtifact(artV1.artifact.artifactId)?.verdict).toBe('rejected');
    expect(env2.orch.store.getTask('task-t1')?.revision).toBe(2);

    const t1Retry = await env2.orch.dispatchTaskAttempt('task-t1', { prompt: 'W1_RESUME fix' });
    const artV2 = env2.orch.submitArtifact(env2.w1, 'cmd-art-v2', {
      taskId: 'task-t1',
      attemptId: t1Retry.attempt.attemptId,
      kind: 'git_commit',
      versionRef: 'sha-v2',
      checksPassed: true,
    });
    env2.orch.reviewArtifact(env2.pm1, 'cmd-rev-v2', {
      artifactId: artV2.artifact.artifactId,
      verdict: 'accepted',
    });
    // Historical v1 verdict remains immutable; v2 accepted; Wave succeeds with exit code 0!
    expect(env2.orch.store.getArtifact(artV1.artifact.artifactId)?.verdict).toBe('rejected');
    expect(env2.orch.store.getArtifact(artV2.artifact.artifactId)?.verdict).toBe('accepted');

    const summary = env2.orch.budgetTracker.evaluateWaveSummary(wave.waveId);
    expect(summary.status).toBe('succeeded');
    expect(summary.exitCode).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);

    await env2.orch.shutdown();
  });

  it('verifies all 4 crash-recovery points, Rule C2 reconciliation competition, and writeGeneration lock fencing', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const makeMock = () =>
      new ScriptedMockAdapter({
        onTurn: async (ctx) => {
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: 'done',
            timestamp: clock.now(),
          });
        },
      });

    // 0. Crash Point 1: after resume_intent(queued) committed BEFORE execution_intent -> restart recovers queued resume_intent with 0 locks!
    const env0 = createOrchestrator(clock, makeMock());
    env0.orch.boot();
    const wave0 = env0.orch.store.createWave({
      waveId: 'wave-crash',
      goal: 'Crash recovery test',
      budget: env0.orch.config.runtime.waveBudget,
    });
    const task0 = env0.orch.store.createTask({
      taskId: 'task-c1',
      waveId: wave0.waveId,
      projectId: 'p1',
      title: 'Protected write task',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const wg0 = env0.orch.store.createWaitGroup({
      taskId: task0.taskId,
      taskRevision: 1,
      originTurnId: 'turn-prev',
      originTurnEnded: true,
      quorum: { mode: 'all', threshold: 1 },
      deadlineAt: null,
    });
    env0.orch.store.updateWaitGroup(wg0.waitGroupId, { status: 'satisfied' });
    const { intent: ri0 } = env0.orch.store.insertUniqueResumeIntent({
      taskId: task0.taskId,
      waitGroupId: wg0.waitGroupId,
      taskRevision: 1,
    });
    await expect(
      env0.orch.dispatchTaskAttempt(task0.taskId, {
        prompt: 'crash-point-1',
        resumeIntentId: ri0.intentId,
        crashPoint: 'after_resume_intent_before_execution_intent',
      }),
    ).rejects.toThrow(SimulatedCrashError);
    // Verify resume_intent WAS claimed before the crash with 0 execution_intents!
    expect(env0.orch.store.getResumeIntent(ri0.intentId)?.status).toBe('claimed');
    expect(env0.orch.store.listExecutionIntents()).toHaveLength(0);
    await env0.orch.shutdown();

    // Restart after Crash Point 1 -> orphaned claimed resume_intent is automatically requeued to `queued`, 0 locks leaked!
    const env1 = createOrchestrator(clock, makeMock());
    const boot1 = env1.orch.boot();
    expect(boot1.rebuiltLocks).toBe(0);
    expect(boot1.queuedResumeIntents).toBe(1);
    expect(env1.orch.store.getResumeIntent(ri0.intentId)?.status).toBe('queued');
    expect(env1.orch.store.listExecutionIntents()).toHaveLength(0);
    const wave = env1.orch.store.getWave(wave0.waveId)!;
    const task = env1.orch.store.getTask(task0.taskId)!;

    // 1. Crash Point 2: after execution_intent committed BEFORE external dispatch -> boot rebuilds lock + marks stopped_clean
    await expect(
      env1.orch.dispatchTaskAttempt(task.taskId, {
        prompt: 'crash-point-2',
        resumeIntentId: ri0.intentId,
        crashPoint: 'after_execution_intent_before_dispatch',
      }),
    ).rejects.toThrow(SimulatedCrashError);
    await env1.orch.shutdown();

    // Restart Daemon -> lock rebuilt BEFORE scheduling, intent marked needs_reconciliation(stopped_clean)
    const env2 = createOrchestrator(clock, makeMock());
    const boot2 = env2.orch.boot();
    expect(boot2.rebuiltLocks).toBe(1);
    const intent1 = env2.orch.store.listExecutionIntents()[0]!;
    expect(intent1.status).toBe('needs_reconciliation');
    expect(intent1.stopEvidence).toBe('stopped_clean');

    // Retry-clean unlocks & allows fresh attempt
    const rec1 = env2.orch.reconciliationManager.reconcile(formatUserActorKey('op1'), 'cmd-rec-clean', {
      intentId: intent1.intentId,
      action: 'retry-clean',
    });
    expect(rec1.lockReleased).toBe(true);
    expect(rec1.resultingTaskStatus).toBe('ready');

    // 2. Crash Point 3: after external dispatch BEFORE result -> restart marks stopEvidence='unknown' & blocks unlock!
    await expect(
      env2.orch.dispatchTaskAttempt(task.taskId, {
        prompt: 'crash-point-3',
        crashPoint: 'after_dispatch_before_result',
      }),
    ).rejects.toThrow(SimulatedCrashError);
    await env2.orch.shutdown();

    const env3 = createOrchestrator(clock, makeMock());
    env3.orch.boot();
    const intent2 = env3.orch.store.listExecutionIntents({ status: 'needs_reconciliation' })[0]!;
    expect(intent2.stopEvidence).toBe('unknown');

    // While stopEvidence === 'unknown': accept/abort/retry-clean MUST be rejected, AND new writer MUST be blocked!
    expect(() =>
      env3.orch.reconciliationManager.reconcile(formatUserActorKey('op1'), 'cmd-forbid-accept', {
        intentId: intent2.intentId,
        action: 'accept',
      }),
    ).toThrow(ReconcileConflictError);

    await expect(
      env3.orch.dispatchTaskAttempt(
        env3.orch.store.createTask({
          taskId: 'task-intruder',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Second writer on protected dir',
          assignee: 'p1/w1',
          acceptor: 'p1/pm',
          acceptanceCriteria: 'ok',
          targetDir: projADir,
        }).taskId,
        { prompt: 'try write' },
      ),
    ).rejects.toThrow(DirectoryLockError);

    // Headless summary MUST return exit code 2 (needs_reconciliation) even if another required task failed!
    env3.orch.store.createTask({
      taskId: 'task-failed-req',
      waveId: wave.waveId,
      projectId: 'p2',
      title: 'Failed required task',
      required: true,
      assignee: 'p2/w2',
      acceptor: 'p2/pm',
      acceptanceCriteria: 'ok',
      status: 'failed',
    });
    const summaryWithReconcile = env3.orch.budgetTracker.evaluateWaveSummary(wave.waveId);
    expect(summaryWithReconcile.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
    expect(summaryWithReconcile.reason).toBe('needs_reconciliation');

    // Confirm stop -> two terminals race with different commandId (`accept` vs `retry-clean`) -> ONLY first wins!
    env3.orch.reconciliationManager.updateStopEvidence(intent2.intentId, 'stopped_partial');
    const win = env3.orch.reconciliationManager.reconcile(formatUserActorKey('term-A'), 'cmd-win', {
      intentId: intent2.intentId,
      action: 'retry-clean',
      expectedWriteGeneration: intent2.writeGeneration,
    });
    expect(win.replayed).toBe(false);
    expect(win.lockReleased).toBe(true);

    // Same commandId replays original receipt
    const replayWin = env3.orch.reconciliationManager.reconcile(formatUserActorKey('term-A'), 'cmd-win', {
      intentId: intent2.intentId,
      action: 'retry-clean',
      expectedWriteGeneration: intent2.writeGeneration,
    });
    expect(replayWin.replayed).toBe(true);

    // Competing terminal with different commandId loses with 409 RECONCILE_CONFLICT
    expect(() =>
      env3.orch.reconciliationManager.reconcile(formatUserActorKey('term-B'), 'cmd-lose', {
        intentId: intent2.intentId,
        action: 'accept',
        expectedWriteGeneration: intent2.writeGeneration,
      }),
    ).toThrow(ReconcileConflictError);

    // Generation fencing: acquire newer lock (writeGen = intent2.writeGeneration + 1); releasing old writeGeneration MUST NOT unlock it!
    const newLock = env3.orch.lockManager.acquire({
      targetDir: projADir,
      intentId: 'ei-new',
      attemptId: 'att-new',
      taskId: 'task-intruder',
      holderAgentId: 'p1/w1',
    });
    expect(newLock.writeGeneration).toBeGreaterThan(intent2.writeGeneration);
    expect(env3.orch.lockManager.release(projADir, intent2.writeGeneration)).toBe(false);
    expect(env3.orch.lockManager.inspect(projADir)?.writeGeneration).toBe(newLock.writeGeneration);
    expect(env3.orch.lockManager.release(projADir, newLock.writeGeneration)).toBe(true);

    // 3. Crash Point 4: after commit BEFORE RPC receipt -> state & attempt committed cleanly, lock released, restart sees 0 reconciliations!
    await expect(
      env3.orch.dispatchTaskAttempt(task.taskId, {
        prompt: 'crash-point-4',
        crashPoint: 'after_commit_before_receipt',
      }),
    ).rejects.toThrow(SimulatedCrashError);
    expect(env3.orch.lockManager.inspect(projADir)).toBeNull();
    await env3.orch.shutdown();

    const env4 = createOrchestrator(clock, makeMock());
    const boot4 = env4.orch.boot();
    expect(boot4.rebuiltLocks).toBe(0);
    expect(boot4.recoveredReconciliations).toHaveLength(0);
    expect(env4.orch.store.listAttempts(task.taskId).at(-1)?.status).toBe('succeeded');

    await env4.orch.shutdown();
  });

  it('enforces Rule D union active-interval duration, optional-task non-premature completion, partial_success(3), and cancelled(130)', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const { orch } = createOrchestrator(clock, mock, { maxDurationMin: 2 });
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-rule-d',
      goal: 'Rule D budget & summary',
      budget: { maxTotalTurns: 20, maxDurationMs: 120_000, maxParallelBranches: 4 },
    });

    // Union active-interval timing: 4 parallel branches running simultaneously for 60s = 60,000ms (NOT 240,000ms!)
    orch.budgetTracker.onWorkerBranchStarted(wave.waveId);
    orch.budgetTracker.onWorkerBranchStarted(wave.waveId);
    orch.budgetTracker.onWorkerBranchStarted(wave.waveId);
    orch.budgetTracker.onWorkerBranchStarted(wave.waveId);
    clock.advance(60_000);
    orch.budgetTracker.onWorkerBranchEnded(wave.waveId);
    orch.budgetTracker.onWorkerBranchEnded(wave.waveId);
    orch.budgetTracker.onWorkerBranchEnded(wave.waveId);
    orch.budgetTracker.onWorkerBranchEnded(wave.waveId);
    expect(orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(60_000);

    // All branches idle for 10 minutes -> clock paused, duration stays 60,000ms!
    clock.advance(600_000);
    expect(orch.budgetTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(60_000);

    // Required succeeded + optional STILL running -> Wave MUST stay `running` (not premature partial_success!)
    const reqTask = orch.store.createTask({
      taskId: 't-req',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Required',
      required: true,
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'succeeded',
    });
    const optTask = orch.store.createTask({
      taskId: 't-opt',
      waveId: wave.waveId,
      projectId: 'p2',
      title: 'Optional',
      required: false,
      assignee: 'p2/w2',
      acceptor: 'p2/pm',
      acceptanceCriteria: 'ok',
      status: 'running',
    });
    const supTask = orch.store.createTask({
      taskId: 't-sup',
      waveId: wave.waveId,
      projectId: 'p2',
      title: 'Superseded sibling',
      required: true,
      assignee: 'p2/w2',
      acceptor: 'p2/pm',
      acceptanceCriteria: 'ok',
      status: 'superseded_by_quorum',
    });
    expect(reqTask.required).toBe(true);
    expect(supTask.status).toBe('superseded_by_quorum');
    expect(orch.budgetTracker.evaluateWaveSummary(wave.waveId).status).toBe('running');

    // Optional task succeeds -> superseded_by_quorum does NOT degrade succeeded (exit code 0)
    orch.store.updateTask(optTask.taskId, { status: 'succeeded' });
    expect(orch.budgetTracker.evaluateWaveSummary(wave.waveId).exitCode).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);

    // Optional task budget_exhausted -> Wave partial_success (exit code 3)
    orch.store.updateTask(optTask.taskId, { status: 'budget_exhausted' });
    const partial = orch.budgetTracker.evaluateWaveSummary(wave.waveId);
    expect(partial.status).toBe('partial_success');
    expect(partial.exitCode).toBe(HEADLESS_EXIT_CODES.PARTIAL_SUCCESS);

    // User-cancelled Wave -> exit code 130
    const wave2 = orch.store.createWave({
      waveId: 'wave-cancel',
      goal: 'Cancel test',
      budget: { maxTotalTurns: 10, maxDurationMs: 60_000, maxParallelBranches: 4 },
    });
    orch.store.createTask({
      taskId: 't-c',
      waveId: wave2.waveId,
      projectId: 'p1',
      title: 'Will cancel',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'ready',
    });
    const cancelled = orch.cancelWave(formatUserActorKey('operator'), 'cmd-cancel-wave', wave2.waveId);
    expect(cancelled.summary.status).toBe('cancelled');
    expect(cancelled.summary.exitCode).toBe(HEADLESS_EXIT_CODES.CANCELLED);

    await orch.shutdown();
  });
});
