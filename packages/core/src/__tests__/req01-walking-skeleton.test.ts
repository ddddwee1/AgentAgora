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
  AgoraOrchestrator,
  DirectoryLockError,
  ManualClock,
  SimulatedCrashError,
} from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'worker',
  projectId: string | null,
  rootDir: string,
): AgentPrincipal {
  const allowedScopes = role === 'chief' ? ['root', 'council'] : [`project:${projectId}`];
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

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-req01-'));
    dbPath = join(tempDir, 'state.sqlite');
    projADir = join(tempDir, 'proj-a');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  function createOrchestrator(
    clock: ManualClock,
    mockAdapter: ScriptedMockAdapter,
    overrides?: { workerLimit?: number },
  ) {
    const config = parseAgoraConfig({
      runtime: {
        concurrency: { interaction: 3, execution: overrides?.workerLimit ?? 1 },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-req01',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mockAdapter },
    });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projADir });
    const chief = makePrincipal('ws-req01', 'chief', 'chief', null, tempDir);
    const w1 = makePrincipal('ws-req01', 'w1', 'worker', 'main', projADir);
    const w2 = makePrincipal('ws-req01', 'w2', 'worker', 'main', projADir);

    for (const p of [chief, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    return { orch, chief, w1, w2 };
  }

  it('verifies all 4 crash-recovery points, a confirmed stop that only its first terminal settles, and writeGeneration lock fencing', async () => {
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
    });
    const task0 = env0.orch.store.createTask({
      taskId: 'task-c1',
      waveId: wave0.waveId,
      projectId: 'main',
      title: 'Protected write task',
      assignee: 'w1',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const wg0 = env0.orch.store.createWaitGroup({
      taskId: task0.taskId,
      taskRevision: 1,
      originTurnId: 'turn-prev',
      originTurnEnded: true,
      quorum: { mode: 'all', threshold: 1 },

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

    // 1. Crash Point 2: after execution_intent committed BEFORE external dispatch -> the turn never reached its engine
    await expect(
      env1.orch.dispatchTaskAttempt(task.taskId, {
        prompt: 'crash-point-2',
        resumeIntentId: ri0.intentId,
        crashPoint: 'after_execution_intent_before_dispatch',
      }),
    ).rejects.toThrow(SimulatedCrashError);
    await env1.orch.shutdown();

    // Restart Daemon -> lock rebuilt BEFORE scheduling, then the intent settles by itself (stopped_clean): nobody has to confirm
    // anything, the lock is released and the task waits for its next turn, its resume handed over again.
    const env2 = createOrchestrator(clock, makeMock());
    const boot2 = env2.orch.boot();
    expect(boot2.rebuiltLocks).toBe(1);
    expect(boot2.recoveredReconciliations).toEqual([]);
    const intent1 = env2.orch.store.listExecutionIntents()[0]!;
    expect(intent1.status).toBe('reconciled');
    expect(intent1.stopEvidence).toBe('stopped_clean');
    expect(env2.orch.lockManager.inspect(projADir)).toBeNull();
    expect(env2.orch.store.getTask(task.taskId)?.status).toBe('ready');
    expect(env2.orch.store.getResumeIntent(ri0.intentId)?.status).toBe('queued');

    // 2. Crash Point 3: after external dispatch BEFORE result -> restart marks stopEvidence='unknown' & blocks unlock!
    await expect(
      env2.orch.dispatchTaskAttempt(task.taskId, {
        prompt: 'crash-point-3',
        crashPoint: 'after_dispatch_before_result',
      }),
    ).rejects.toThrow(SimulatedCrashError);
    await env2.orch.shutdown();

    const env3 = createOrchestrator(clock, makeMock());
    const boot3 = env3.orch.boot();
    const intent2 = env3.orch.store.listExecutionIntents({ status: 'needs_reconciliation' })[0]!;
    expect(intent2.stopEvidence).toBe('unknown');
    expect(boot3.recoveredReconciliations).toEqual([intent2.intentId]);

    // While nobody has confirmed that the turn stopped, a new writer MUST be blocked!
    await expect(
      env3.orch.dispatchTaskAttempt(
        env3.orch.store.createTask({
          taskId: 'task-intruder',
          waveId: wave.waveId,
          projectId: 'main',
          title: 'Second writer on protected dir',
          assignee: 'w1',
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
      projectId: 'main',
      title: 'Failed required task',
      required: true,
      assignee: 'w2',
      acceptanceCriteria: 'ok',
      status: 'failed',
    });
    const summaryWithReconcile = env3.orch.waveTracker.evaluateWaveSummary(wave.waveId);
    expect(summaryWithReconcile.exitCode).toBe(HEADLESS_EXIT_CODES.AWAITING_HUMAN);
    expect(summaryWithReconcile.reason).toBe('needs_reconciliation');

    // Confirm stop -> two terminals race with different commandIds -> ONLY the first settles it!
    const win = await env3.orch.reconciliationManager.confirmStopped(formatUserActorKey('term-A'), 'cmd-win', task.taskId);
    expect(win).toEqual({ taskId: task.taskId, status: 'ready' });
    expect(env3.orch.lockManager.inspect(projADir)).toBeNull();
    expect(env3.orch.store.getExecutionIntent(intent2.intentId)).toMatchObject({ status: 'reconciled', stopEvidence: 'stopped_partial' });

    // Same commandId replays original receipt
    await expect(env3.orch.reconciliationManager.confirmStopped(formatUserActorKey('term-A'), 'cmd-win', task.taskId)).resolves.toEqual(win);

    // Competing terminal with different commandId finds nothing left to confirm
    await expect(env3.orch.reconciliationManager.confirmStopped(formatUserActorKey('term-B'), 'cmd-lose', task.taskId))
      .rejects.toMatchObject({ code: 'NOTHING_TO_CONFIRM' });

    // Generation fencing: acquire newer lock (writeGen = intent2.writeGeneration + 1); releasing old writeGeneration MUST NOT unlock it!
    const newLock = env3.orch.lockManager.acquire({
      targetDir: projADir,
      intentId: 'ei-new',
      attemptId: 'att-new',
      taskId: 'task-intruder',
      holderAgentId: 'w1',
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
    const { orch } = createOrchestrator(clock, mock);
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-rule-d',
      goal: 'Rule D budget & summary',
    });

    // Union active-interval timing: 4 parallel branches running simultaneously for 60s = 60,000ms (NOT 240,000ms!)
    orch.waveTracker.onWorkerBranchStarted(wave.waveId);
    orch.waveTracker.onWorkerBranchStarted(wave.waveId);
    orch.waveTracker.onWorkerBranchStarted(wave.waveId);
    orch.waveTracker.onWorkerBranchStarted(wave.waveId);
    clock.advance(60_000);
    orch.waveTracker.onWorkerBranchEnded(wave.waveId);
    orch.waveTracker.onWorkerBranchEnded(wave.waveId);
    orch.waveTracker.onWorkerBranchEnded(wave.waveId);
    orch.waveTracker.onWorkerBranchEnded(wave.waveId);
    expect(orch.waveTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(60_000);

    // All branches idle for 10 minutes -> clock paused, duration stays 60,000ms!
    clock.advance(600_000);
    expect(orch.waveTracker.getEffectiveActiveDurationMs(wave.waveId)).toBe(60_000);

    // Required succeeded + optional STILL running -> Wave MUST stay `running` (not premature partial_success!)
    const reqTask = orch.store.createTask({
      taskId: 't-req',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Required',
      required: true,
      assignee: 'w1',
      acceptanceCriteria: 'ok',
      status: 'succeeded',
    });
    const optTask = orch.store.createTask({
      taskId: 't-opt',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Optional',
      required: false,
      assignee: 'w2',
      acceptanceCriteria: 'ok',
      status: 'running',
    });
    expect(reqTask.required).toBe(true);
    expect(orch.waveTracker.evaluateWaveSummary(wave.waveId).status).toBe('running');

    orch.store.updateTask(optTask.taskId, { status: 'succeeded' });
    expect(orch.waveTracker.evaluateWaveSummary(wave.waveId).exitCode).toBe(HEADLESS_EXIT_CODES.SUCCEEDED);

    // Optional task failed -> Wave partial_success (exit code 3)
    orch.store.updateTask(optTask.taskId, { status: 'failed' });
    const partial = orch.waveTracker.evaluateWaveSummary(wave.waveId);
    expect(partial.status).toBe('partial_success');
    expect(partial.exitCode).toBe(HEADLESS_EXIT_CODES.PARTIAL_SUCCESS);

    // User-cancelled Wave -> exit code 130
    const wave2 = orch.store.createWave({
      waveId: 'wave-cancel',
      goal: 'Cancel test',
    });
    orch.store.createTask({
      taskId: 't-c',
      waveId: wave2.waveId,
      projectId: 'main',
      title: 'Will cancel',
      assignee: 'w1',
      acceptanceCriteria: 'ok',
      status: 'ready',
    });
    const cancelled = orch.cancelWave(formatUserActorKey('operator'), 'cmd-cancel-wave', wave2.waveId);
    expect(cancelled.summary.status).toBe('cancelled');
    expect(cancelled.summary.exitCode).toBe(HEADLESS_EXIT_CODES.CANCELLED);

    await orch.shutdown();
  });
});
