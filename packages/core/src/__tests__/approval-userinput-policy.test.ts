import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IsolationRequirementError } from '@agora/adapters';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
  formatUserActorKey,
  parseAgoraConfig,
  type AgentPrincipal,
  type NativeApprovalRef,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AgoraCoreError,
  AgoraOrchestrator,
  AlreadyDecidedError,
  formatPmDmScope,
  ManualClock,
  PolicyForbiddenError,
  StaleGenerationError,
} from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  rootDir: string,
  generation = 1,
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
    generation,
    allowedScopes,
    fileScope: {
      projectRoots: [rootDir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [rootDir] : [],
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Phase 2 ApprovalHub, Rule C1 awaiting_human, Isolation Parity & PolicyGate ACLs', () => {
  let tempDir = '';
  let dbPath = '';
  let projADir = '';
  let projBDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p2-pol-'));
    dbPath = join(tempDir, 'state.sqlite');
    projADir = join(tempDir, 'proj-a');
    projBDir = join(tempDir, 'proj-b');
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('Rule C1: handles blocking user_input with workerLimit=1 for BOTH arrival orders (turn-ends-first AND answer-arrives-before-turn-ends) + non-blocking', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const gateEarlyAnswer = deferred<void>();
    const signalUserInputEmitted = deferred<void>();
    let resumeCountA = 0;
    let resumeCountB = 0;

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt === 'CASE_A_END_FIRST') {
          ctx.emit({
            type: 'user_input.requested',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            ref: {
              connectionInstanceId: ctx.connectionInstanceId,
              connectionGeneration: ctx.connectionGeneration,
              turnId: ctx.turnId,
              nativeRequestId: 'ui-case-a',
            },
            isBlocking: true,
            questions: [{ id: 'q1', header: 'Target env', question: 'Staging or Prod?' }],
            timestamp: clock.now(),
          });
          // Origin turn cancels promptly once orchestrator calls cancelTurn
          await new Promise((r) => setTimeout(r, 15));
          ctx.emit({
            type: 'turn.cancelled',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            reason: 'awaiting_human',
            cancelRequested: true,
            executionOutcomeUnknown: false,
            timestamp: clock.now(),
          });
          return;
        }

        if (ctx.prompt.startsWith('CASE_A_RESUME')) {
          expect(ctx.prompt).toContain('Staging');
          resumeCountA++;
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: 'Applied Staging answer',
            timestamp: clock.now(),
          });
          return;
        }

        if (ctx.prompt === 'CASE_B_ANSWER_EARLY') {
          ctx.emit({
            type: 'user_input.requested',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            ref: {
              connectionInstanceId: ctx.connectionInstanceId,
              connectionGeneration: ctx.connectionGeneration,
              turnId: ctx.turnId,
              nativeRequestId: 'ui-case-b',
            },
            isBlocking: true,
            questions: [{ id: 'q2', header: 'Region', question: 'US or EU?' }],
            timestamp: clock.now(),
          });
          // Delay turn confirmation until test submits the early human answer!
          signalUserInputEmitted.resolve();
          await gateEarlyAnswer.promise;
          ctx.emit({
            type: 'turn.cancelled',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            reason: 'awaiting_human',
            cancelRequested: true,
            executionOutcomeUnknown: false,
            timestamp: clock.now(),
          });
          return;
        }

        if (ctx.prompt.startsWith('CASE_B_RESUME')) {
          expect(ctx.prompt).toContain('EU');
          resumeCountB++;
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: 'Applied EU answer once',
            timestamp: clock.now(),
          });
          return;
        }

        if (ctx.prompt === 'CASE_C_NON_BLOCKING') {
          ctx.emit({
            type: 'user_input.requested',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            ref: {
              connectionInstanceId: ctx.connectionInstanceId,
              connectionGeneration: ctx.connectionGeneration,
              turnId: ctx.turnId,
              nativeRequestId: 'ui-case-c',
            },
            isBlocking: false,
            questions: [{ id: 'q3', header: 'FYI', question: 'Optional note?' }],
            timestamp: clock.now(),
          });
          await new Promise((r) => setTimeout(r, 15));
          // Must NOT be cancelled!
          expect(ctx.isCancelled()).toBe(false);
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: 'Completed without blocking',
            timestamp: clock.now(),
          });
          return;
        }

        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'Other worker ran in freed slot',
          timestamp: clock.now(),
        });
      },
    });

    const config = parseAgoraConfig({
      runtime: {
        concurrency: { chief: 1, pm: 2, worker: 1 },
        waveBudget: { maxTotalTurns: 20, maxDurationMin: 30, maxParallelBranches: 1 },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-c1',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mock },
      userInputPolicy: 'suspend_for_new_attempt',
    });
    const w1 = makePrincipal('ws-c1', 'p1/w1', 'worker', 'p1', projADir);
    const w2 = makePrincipal('ws-c1', 'p2/w2', 'worker', 'p2', projBDir);
    const pm1 = makePrincipal('ws-c1', 'p1/pm', 'pm', 'p1', projADir);
    const pm2 = makePrincipal('ws-c1', 'p2/pm', 'pm', 'p2', projBDir);
    for (const p of [pm1, pm2, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-c1',
      goal: 'Rule C1 test',
      budget: config.runtime.waveBudget,
    });
    const taskA = orch.store.createTask({
      taskId: 'task-a',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Case A task',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const taskOther = orch.store.createTask({
      taskId: 'task-other',
      waveId: wave.waveId,
      projectId: 'p2',
      title: 'Other worker task',
      assignee: 'p2/w2',
      acceptor: 'p2/pm',
      acceptanceCriteria: 'ok',
      targetDir: projBDir,
    });

    // ---- Case A: Origin turn confirms ended BEFORE human answers ----
    await orch.dispatchTaskAttempt(taskA.taskId, { prompt: 'CASE_A_END_FIRST' });
    expect(orch.store.getTask(taskA.taskId)?.status).toBe('awaiting_human');
    expect(orch.scheduler.getStatusSnapshot(orch.store).worker.active).toBe(0);
    expect(orch.lockManager.inspect(projADir)).toBeNull();

    // Freed single Worker slot immediately lets taskOther run!
    await orch.dispatchTaskAttempt(taskOther.taskId, { prompt: 'OTHER_RUN' });
    expect(orch.scheduler.getStatusSnapshot(orch.store).worker.active).toBe(0);

    // Now user answers Case A -> single consumption + task transitions to ready!
    const uiA = orch.store.listUserInputs({ taskId: taskA.taskId })[0]!;
    const ansA = await orch.answerUserInput(formatUserActorKey('operator'), 'cmd-ans-a', {
      inputId: uiA.inputId,
      answers: { q1: ['Staging'] },
    });
    expect(ansA.action).toBe('trigger_single_resume');
    expect(ansA.record.consumed).toBe(true);
    expect(orch.store.getTask(taskA.taskId)?.status).toBe('ready');

    // Duplicate answer from a second terminal MUST be rejected with 409 AlreadyDecidedError!
    await expect(
      orch.answerUserInput(formatUserActorKey('operator-2'), 'cmd-ans-a-dup', {
        inputId: uiA.inputId,
        answers: { q1: ['Prod'] },
      }),
    ).rejects.toThrow(AlreadyDecidedError);

    await orch.dispatchTaskAttempt(taskA.taskId, { prompt: 'CASE_A_RESUME' });
    expect(resumeCountA).toBe(1);

    // ---- Case B: Human answers BEFORE origin turn confirms ended ----
    const taskB = orch.store.createTask({
      taskId: 'task-b',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Case B task',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const runB = orch.dispatchTaskAttempt(taskB.taskId, { prompt: 'CASE_B_ANSWER_EARLY' });
    await signalUserInputEmitted.promise;

    // Wait briefly for orchestrator to persist the user_input event from the stream
    let uiB = orch.store.listUserInputs({ taskId: taskB.taskId })[0];
    for (let i = 0; i < 20 && !uiB; i++) {
      await new Promise((r) => setTimeout(r, 5));
      uiB = orch.store.listUserInputs({ taskId: taskB.taskId })[0];
    }
    expect(uiB).toBeDefined();

    // User submits answer WHILE origin turn is still alive/cancelling!
    const earlyAns = await orch.answerUserInput(formatUserActorKey('operator'), 'cmd-ans-b', {
      inputId: uiB!.inputId,
      answers: { q2: ['EU'] },
    });
    // MUST buffer only, NOT consume yet, NOT start a duplicate attempt!
    expect(earlyAns.action).toBe('buffered_until_origin_turn_ends');
    expect(earlyAns.record.consumed).toBe(false);
    expect(orch.scheduler.getStatusSnapshot(orch.store).worker.active).toBe(1);

    // Now let origin turn confirm ended -> orchestrator releases slot & consumes buffered answer ONCE!
    gateEarlyAnswer.resolve();
    await runB;
    const uiBAfter = orch.store.getUserInput(uiB!.inputId)!;
    expect(uiBAfter.consumed).toBe(true);
    expect(orch.store.getTask(taskB.taskId)?.status).toBe('ready');
    expect(orch.scheduler.getStatusSnapshot(orch.store).worker.active).toBe(0);

    await orch.dispatchTaskAttempt(taskB.taskId, { prompt: 'CASE_B_RESUME' });
    expect(resumeCountB).toBe(1);

    // ---- Case C: Non-blocking user_input does NOT cancel origin turn or enter awaiting_human ----
    const taskC = orch.store.createTask({
      taskId: 'task-c',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Case C non-blocking',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const resC = await orch.dispatchTaskAttempt(taskC.taskId, { prompt: 'CASE_C_NON_BLOCKING' });
    expect(resC.terminalEvent.type).toBe('turn.completed');
    expect(orch.store.getTask(taskC.taskId)?.status).not.toBe('awaiting_human');

    await orch.shutdown();
  });

  it('verifies multi-terminal approval competition, unmatched ACP option guard, cancel-race closed_unknown, unattended expiry across all 3 categories, and persisted connectionGeneration anti-collision', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    let receivedDecision: unknown = null;
    const approvalRequested = deferred<void>();

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt === 'NEED_APPROVAL') {
          const waitP = ctx.waitForApproval('req-cmd-1', 'Run destructive migration');
          approvalRequested.resolve();
          receivedDecision = await waitP;
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: `Decision=${String(receivedDecision)}`,
            timestamp: clock.now(),
          });
          return;
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'ok',
          timestamp: clock.now(),
        });
      },
    });

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-apr',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
      approvalTimeoutMs: 10_000,
      config: parseAgoraConfig({ runtime: { defaultPermissionMode: 'ask' } }),
    });
    const pm1 = makePrincipal('ws-apr', 'p1/pm', 'pm', 'p1', projADir);
    const w1 = makePrincipal('ws-apr', 'p1/w1', 'worker', 'p1', projADir);
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-apr',
      goal: 'Approvals test',
      budget: orch.config.runtime.waveBudget,
    });
    const task = orch.store.createTask({
      taskId: 'task-apr',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Needs approval',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });

    const turnPromise = orch.dispatchTaskAttempt(task.taskId, { prompt: 'NEED_APPROVAL' });
    await approvalRequested.promise;

    let pendingApr = orch.store.listApprovals({ decisionState: 'pending' })[0];
    for (let i = 0; i < 20 && !pendingApr; i++) {
      await new Promise((r) => setTimeout(r, 5));
      pendingApr = orch.store.listApprovals({ decisionState: 'pending' })[0];
    }
    expect(pendingApr).toBeDefined();

    // 1. Unmatched ACP option MUST throw 400 WITHOUT locking decisionState as 'decided'!
    await expect(
      orch.decideApproval(formatUserActorKey('term-A'), 'cmd-bad-opt', {
        approvalId: pendingApr!.approvalId,
        decision: { optionId: 'non_existent_option' },
      }),
    ).rejects.toThrow(AgoraCoreError);
    expect(orch.store.getApproval(pendingApr!.approvalId)?.decisionState).toBe('pending');

    // AGY can offer only allow_once/reject_once for a command. Never consume a session vote.
    await expect(orch.decideApproval(formatUserActorKey('term-A'), 'unsupported-session', {
      approvalId: pendingApr!.approvalId, decision: 'allow_session',
    })).rejects.toMatchObject({ code: 'UNMATCHED_APPROVAL_OPTION' });
    expect(orch.store.getApproval(pendingApr!.approvalId)).toMatchObject({ decisionState: 'pending', deliveryState: 'not_sent' });
    expect(orch.buildWorkspaceSnapshot().approvals.find(a => a.approvalId === pendingApr!.approvalId)?.allowOptions)
      .toEqual(['allow_once']);

    // A changed provider option set can still reject delivery after preview.
    await expect(orch.approvalHub.decideApproval(formatUserActorKey('term-A'), 'option-changed', {
      approvalId: pendingApr!.approvalId, decision: 'allow_once',
    }, async () => 'unmatched_option')).rejects.toMatchObject({ code: 'UNMATCHED_APPROVAL_OPTION' });
    expect(orch.store.getApproval(pendingApr!.approvalId)).toMatchObject({ decisionState: 'pending', deliveryState: 'not_sent' });

    // 2. Multi-terminal first-win: Terminal A wins; Terminal A replay returns replayed=true; Terminal B gets 409 AlreadyDecidedError!
    const win = await orch.decideApproval(formatUserActorKey('term-A'), 'cmd-allow-1', {
      approvalId: pendingApr!.approvalId,
      decision: 'allow_once',
    });
    expect(win.replayed).toBe(false);
    expect(win.approval.decisionState).toBe('decided');
    expect(win.approval.deliveryState).toBe('engine_confirmed');

    const replay = await orch.decideApproval(formatUserActorKey('term-A'), 'cmd-allow-1', {
      approvalId: pendingApr!.approvalId,
      decision: 'allow_once',
    });
    expect(replay.replayed).toBe(true);

    await expect(
      orch.decideApproval(formatUserActorKey('term-B'), 'cmd-deny-2', {
        approvalId: pendingApr!.approvalId,
        decision: 'deny',
      }),
    ).rejects.toThrow(AlreadyDecidedError);

    await turnPromise;
    expect(receivedDecision).toBe('allow_once');

    // 3. Cancel/close race -> delivery throws / closes -> persisted deliveryState becomes `closed_unknown` (never falsely confirmed!)
    const raceApr = orch.approvalHub.recordNativeToolApproval({
      attemptId: 'att-race',
      hostSessionId: 'ws-apr:p1/w1',
      nativeRef: {
        connectionInstanceId: 'ci-old',
        connectionGeneration: 1,
        turnId: 'turn-race',
        nativeRequestId: 'req-race',
      },
      summary: 'Race command',
      timeoutMs: 10_000,
    });
    const raceRes = await orch.approvalHub.decideApproval(
      formatUserActorKey('term-A'),
      'cmd-race',
      { approvalId: raceApr.approvalId, decision: 'allow_once' },
      async () => {
        throw new Error('Transport closed mid-flight');
      },
    );
    expect(raceRes.approval.decisionState).toBe('decided');
    expect(raceRes.approval.deliveryState).toBe('closed_unknown');

    // 4. Unattended expiry across ALL 3 categories: native_tool (fail-closed deny), user_input (expired), asset_promotion (expired, no publish)
    const expDeliveries: Array<{ ref: NativeApprovalRef; decision: unknown }> = [];
    const expNative = orch.approvalHub.recordNativeToolApproval({
      attemptId: 'att-exp',
      hostSessionId: 'ws-apr:p1/w1',
      nativeRef: {
        connectionInstanceId: 'ci-exp',
        connectionGeneration: 1,
        turnId: 'turn-exp',
        nativeRequestId: 'req-exp',
      },
      summary: 'Unattended tool',
      timeoutMs: 5_000,
    });
    const expAsset = orch.approvalHub.recordAssetPromotionApproval({
      assetRef: {
        assetType: 'skill',
        assetId: 'skill-01',
        candidateSnapshotHash: 'sha256:abc',
        targetScope: 'commons',
      },
      summary: 'Promote skill-01',
      timeoutMs: 5_000,
    });
    const expUi = orch.approvalHub.recordUserInputRequest({
      taskId: task.taskId,
      attemptId: 'att-exp',
      hostSessionId: 'ws-apr:p1/w1',
      nativeRef: {
        connectionInstanceId: 'ci-exp',
        connectionGeneration: 1,
        turnId: 'turn-exp',
        nativeRequestId: 'ui-exp',
      },
      isBlocking: true,
      questions: [{ id: 'q', header: 'Q', question: 'Answer?' }],
      timeoutMs: 5_000,
    });

    clock.advance(6_000);
    const expiredAprs = await orch.approvalHub.sweepExpiredApprovals(clock.now(), async (_sid, ref, dec) => {
      expDeliveries.push({ ref, decision: dec });
      return 'engine_confirmed';
    });
    const expiredUis = orch.approvalHub.sweepExpiredUserInputs(clock.now());

    expect(expiredAprs).toContain(expNative.approvalId);
    expect(expiredAprs).toContain(expAsset.approvalId);
    expect(expiredUis).toContain(expUi.inputId);
    // Native tool sent fail-closed deny!
    expect(expDeliveries).toHaveLength(1);
    expect(expDeliveries[0]?.decision).toBe('deny');
    expect(orch.store.getApproval(expNative.approvalId)?.decisionState).toBe('expired');
    expect(orch.store.getApproval(expAsset.approvalId)?.decisionState).toBe('expired');
    expect(orch.store.getUserInput(expUi.inputId)?.status).toBe('expired');

    // Late human answer to expired user_input is rejected!
    await expect(
      orch.answerUserInput(formatUserActorKey('operator'), 'cmd-late-ui', {
        inputId: expUi.inputId,
        answers: { q: ['too late'] },
      }),
    ).rejects.toThrow(AlreadyDecidedError);

    // 5. Persisted `connectionGeneration` monotonically increments across Daemon restarts!
    const genBefore = orch.store.listEventsAfter(0).find((e) => e.eventType === 'session.opened');
    expect((genBefore?.payload as { connectionGeneration?: number })?.connectionGeneration).toBe(1);
    await orch.shutdown();

    const orch2 = new AgoraOrchestrator({
      workspaceId: 'ws-apr',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });
    orch2.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch2.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch2.boot();
    await orch2.dispatchTaskAttempt(task.taskId, { prompt: 'SECOND_EPOCH_RUN' });
    const sessionOpens = orch2.store.listEventsAfter(0).filter((e) => e.eventType === 'session.opened');
    expect(sessionOpens).toHaveLength(2);
    expect((sessionOpens[1]?.payload as { connectionGeneration?: number })?.connectionGeneration).toBe(2);

    // Old ref from connectionGeneration=1 is rejected as stale!
    const staleResult = await mock.respondApproval(
      'ws-apr:p1/w1',
      {
        connectionInstanceId: String((sessionOpens[0]?.payload as { connectionInstanceId?: string })?.connectionInstanceId),
        connectionGeneration: 1,
        turnId: 'any',
        nativeRequestId: 'req-cmd-1',
      },
      'allow_once',
    );
    expect(staleResult).toBe('stale');

    await orch2.shutdown();
  });

  it('enforces strict vs write-sandboxed isolation parity on session open', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const advisoryMock = new ScriptedMockAdapter({
      verifiedReadIsolation: 'advisory',
      onTurn: async (ctx) => {
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'ran under write-sandboxed',
          timestamp: clock.now(),
        });
      },
    });

    // Strict mode MUST fail closed when read isolation is only advisory!
    const strictOrch = new AgoraOrchestrator({
      workspaceId: 'ws-iso-strict',
      dbPath: join(tempDir, 'strict.sqlite'),
      config: parseAgoraConfig({ runtime: { fileIsolationMode: 'strict' } }),
      clock,
      providers: { 'scripted-mock': advisoryMock },
    });
    const wStrict = makePrincipal('ws-iso-strict', 'p1/w1', 'worker', 'p1', projADir);
    strictOrch.registerAgent(wStrict, { engineKind: 'scripted-mock' });
    strictOrch.boot();
    const wv1 = strictOrch.store.createWave({
      waveId: 'wv-1',
      goal: 'Strict check',
      budget: strictOrch.config.runtime.waveBudget,
    });
    const t1 = strictOrch.store.createTask({
      taskId: 't-strict',
      waveId: wv1.waveId,
      projectId: 'p1',
      title: 'Strict task',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    await expect(strictOrch.dispatchTaskAttempt(t1.taskId, { prompt: 'try strict' })).rejects.toThrow(
      IsolationRequirementError,
    );
    await strictOrch.shutdown();

    // write-sandboxed mode MUST succeed with enforced write + advisory read notice!
    const wsOrch = new AgoraOrchestrator({
      workspaceId: 'ws-iso-ws',
      dbPath: join(tempDir, 'ws.sqlite'),
      config: parseAgoraConfig({ runtime: { fileIsolationMode: 'write-sandboxed' } }),
      clock,
      providers: { 'scripted-mock': advisoryMock },
    });
    const wWs = makePrincipal('ws-iso-ws', 'p1/w1', 'worker', 'p1', projADir);
    wsOrch.registerAgent(wWs, { engineKind: 'scripted-mock' });
    wsOrch.boot();
    const wv2 = wsOrch.store.createWave({
      waveId: 'wv-2',
      goal: 'Write-sandboxed check',
      budget: wsOrch.config.runtime.waveBudget,
    });
    const t2 = wsOrch.store.createTask({
      taskId: 't-ws',
      waveId: wv2.waveId,
      projectId: 'p1',
      title: 'WS task',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const res = await wsOrch.dispatchTaskAttempt(t2.taskId, { prompt: 'run ws' });
    expect(res.terminalEvent.type).toBe('turn.completed');
    const openEv = wsOrch.store.listEventsAfter(0).find((e) => e.eventType === 'session.opened');
    const caps = (
      openEv?.payload as {
        capabilities?: {
          verifiedWriteIsolation: string;
          verifiedReadIsolation: string;
          degradationNotices: string[];
        };
      }
    )?.capabilities;
    expect(caps?.verifiedWriteIsolation).toBe('enforced');
    expect(caps?.verifiedReadIsolation).toBe('advisory');
    expect(caps?.degradationNotices.length).toBeGreaterThan(0);

    // Parity on RESUME: re-opening with `resumeNativeSessionId` under `strict` MUST still reject with IsolationRequirementError,
    // and under `write-sandboxed` MUST report identical capabilities & notices!
    const openedNativeSession = (
      await advisoryMock.openSession({
        hostSessionId: 'parity-open',
        principal: wWs,
        cwd: projADir,
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        systemPrompt: 'test',
        mcpServers: [],
      })
    );
    const resumedWriteSandboxed = await advisoryMock.openSession({
      hostSessionId: 'parity-resume-ws',
      principal: wWs,
      cwd: projADir,
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'test',
      mcpServers: [],
      resumeNativeSessionId: openedNativeSession.nativeSessionId,
    });
    expect(resumedWriteSandboxed.resumed).toBe(true);
    expect(resumedWriteSandboxed.capabilities.verifiedWriteIsolation).toBe(openedNativeSession.capabilities.verifiedWriteIsolation);
    expect(resumedWriteSandboxed.capabilities.verifiedReadIsolation).toBe(openedNativeSession.capabilities.verifiedReadIsolation);
    expect(resumedWriteSandboxed.capabilities.degradationNotices).toEqual(openedNativeSession.capabilities.degradationNotices);

    await expect(
      advisoryMock.openSession({
        hostSessionId: 'parity-resume-strict',
        principal: wStrict,
        cwd: projADir,
        requestedIsolationMode: 'strict',
        permissionMode: 'ask',
        systemPrompt: 'test',
        mcpServers: [],
        resumeNativeSessionId: openedNativeSession.nativeSessionId,
      }),
    ).rejects.toThrow(IsolationRequirementError);

    await wsOrch.shutdown();
  });

  it('enforces full PolicyGate ACL matrix: cross-workspace, roster visibility, channels, boards/L1, Chief audit flag, and stale generation revocation', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-acl',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-acl', 'chief', 'chief', null, tempDir);
    const pm1 = makePrincipal('ws-acl', 'p1/pm', 'pm', 'p1', projADir);
    const pm2 = makePrincipal('ws-acl', 'p2/pm', 'pm', 'p2', projBDir);
    const w1 = makePrincipal('ws-acl', 'p1/w1', 'worker', 'p1', projADir);
    const w2 = makePrincipal('ws-acl', 'p2/w2', 'worker', 'p2', projBDir);

    for (const p of [chief, pm1, pm2, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const gate = orch.policyGate;

    // Cross-workspace caller -> 403
    const intruder = makePrincipal('ws-other', 'p1/w1', 'worker', 'p1', projADir);
    expect(() => gate.assertPrincipalActive(intruder)).toThrow(PolicyForbiddenError);

    // Roster visibility strictly partitioned
    const chiefRoster = gate.filterVisibleRoster(chief).map((a) => a.agentId).sort();
    expect(chiefRoster).toEqual(['chief', 'p1/pm', 'p1/w1', 'p2/pm', 'p2/w2']);

    const pm1Roster = gate.filterVisibleRoster(pm1).map((a) => a.agentId).sort();
    expect(pm1Roster).toEqual(['chief', 'p1/pm', 'p1/w1', 'p2/pm']);

    const w1Roster = gate.filterVisibleRoster(w1).map((a) => a.agentId).sort();
    expect(w1Roster).toEqual(['chief', 'p1/pm', 'p1/w1']);
    expect(() => gate.assertCanSendMessage(chief, 'project:p1', 'p1/w1')).not.toThrow();
    expect(() => gate.assertCanSendMessage(w1, 'root', 'chief')).not.toThrow();
    expect(() => gate.assertCanSendMessage(w1, 'root')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanSendMessage(chief, 'project:p1', 'p2/w2')).toThrow(PolicyForbiddenError);

    // Channel ACLs
    const dm12 = formatPmDmScope('p1', 'p2');
    expect(() => gate.assertCanReadChannel(w1, 'root')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(w1, 'council')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(w1, dm12)).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(w1, 'project:p2')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanSendMessage(w1, 'project:p1', 'p2/w2')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanSendMessage(w1, 'project:p1', 'p1/pm')).not.toThrow();

    // Chief cannot access project:p1 channel or default pm-dm, CAN read pm-dm ONLY with audit:true
    expect(() => gate.assertCanReadChannel(chief, 'project:p1')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(chief, dm12)).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(chief, dm12, { audit: true })).not.toThrow();

    // PM1 can access pm-dm:p1:p2, blocked from project:p2 and pm-dm:p2:p3
    expect(() => gate.assertCanReadChannel(pm1, dm12)).not.toThrow();
    expect(() => gate.assertCanReadChannel(pm1, 'project:p2')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(pm1, formatPmDmScope('p2', 'p3'))).toThrow(PolicyForbiddenError);

    // Board & L1 ACLs
    expect(() => gate.assertCanAccessProjectL1(chief, 'p1', 'read')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanAccessProjectL1(w1, 'p2', 'read')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanAccessProjectL1(w1, 'p1', 'read')).not.toThrow();
    expect(() => gate.assertCanAccessProjectL1(w1, 'p1', 'approve')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanAccessProjectL1(pm1, 'p1', 'approve')).not.toThrow();
    expect(() => gate.assertCanAccessBoard(w1, 'council', 'publish_contract')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanAccessBoard(pm1, 'council', 'publish_contract')).not.toThrow();

    // Stale generation revocation after bumpPrincipalGeneration -> 403 StaleGenerationError
    const newGen = orch.store.bumpPrincipalGeneration('p1/w1');
    expect(newGen).toBe(2);
    expect(() => gate.assertPrincipalActive(w1)).toThrow(StaleGenerationError);
    const refreshedW1 = { ...w1, generation: 2 };
    expect(() => gate.assertPrincipalActive(refreshedW1)).not.toThrow();

    await orch.shutdown();
  });

  it('cancels cleanly while openSession is still pending, unblocks PM tool approval publicly, and preserves monotonic approval delivery states', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const openEntered = deferred<void>();
    const releaseOpen = deferred<void>();
    let startTurnCalls = 0;

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        startTurnCalls++;
        if (ctx.prompt === 'PM_APPROVAL') {
          const dec = await ctx.waitForApproval('pm-req-1', 'PM inspect command');
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: `PM got ${String(dec)}`,
            timestamp: clock.now(),
          });
          return;
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'ok',
          timestamp: clock.now(),
        });
      },
    });

    const origOpen = mock.openSession.bind(mock);
    let blockNextWorkerOpen = true;
    mock.openSession = async (input) => {
      if (blockNextWorkerOpen && input.principal.role === 'worker') {
        blockNextWorkerOpen = false;
        openEntered.resolve();
        await releaseOpen.promise;
      }
      return origOpen(input);
    };

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-p2r-edge',
      config: parseAgoraConfig({ runtime: { defaultPermissionMode: 'ask' } }),
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const pm1 = makePrincipal('ws-p2r-edge', 'p1/pm', 'pm', 'p1', projADir);
    const w1 = makePrincipal('ws-p2r-edge', 'p1/w1', 'worker', 'p1', projADir);
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-open-cancel',
      goal: 'Cancel during openSession',
      budget: orch.config.runtime.waveBudget,
    });
    const task = orch.store.createTask({
      taskId: 't-open-cancel',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Will cancel during open',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });

    // 1. Cancel Wave WHILE worker `openSession` is still pending -> startTurn MUST NOT execute!
    const runPromise = orch.dispatchTaskAttempt(task.taskId, { prompt: 'SHOULD_NOT_START' });
    await openEntered.promise;
    orch.cancelWave(formatUserActorKey('operator'), 'cmd-cancel-open', wave.waveId);
    releaseOpen.resolve();
    const runRes = await runPromise;
    expect(runRes.terminalEvent.type).toBe('turn.cancelled');
    expect(startTurnCalls).toBe(0);
    expect(orch.lockManager.inspect(projADir)).toBeNull();
    expect(orch.budgetTracker.evaluateWaveSummary(wave.waveId).exitCode).toBe(130);

    // 2. Public PM approval unblock: PM requests approval -> enters ApprovalHub -> public decideApproval unblocks PM!
    const pmWave = orch.store.createWave({
      waveId: 'wave-pm-apr',
      goal: 'PM approval unblock',
      budget: orch.config.runtime.waveBudget,
    });
    const pmTurnP = orch.dispatchCoordinationTurn('p1/pm', { waveId: pmWave.waveId, prompt: 'PM_APPROVAL' });
    let pmApr = orch.store.listApprovals({ decisionState: 'pending' })[0];
    for (let i = 0; i < 30 && !pmApr; i++) {
      await new Promise((r) => setTimeout(r, 5));
      pmApr = orch.store.listApprovals({ decisionState: 'pending' })[0];
    }
    expect(pmApr).toBeDefined();
    await orch.decideApproval(formatUserActorKey('operator'), 'cmd-pm-allow', {
      approvalId: pmApr!.approvalId,
      decision: 'allow_once',
    });
    const pmResult = await pmTurnP;
    expect(pmResult.terminalEvent.type).toBe('turn.completed');
    expect('finalText' in pmResult.terminalEvent ? pmResult.terminalEvent.finalText : '').toContain('allow_once');

    // 3. Monotonic approval delivery states across all 3 orderings:
    //    (a) confirm before send resolves -> stays engine_confirmed
    //    (b) send first then confirm -> upgrades sent_unconfirmed -> engine_confirmed
    //    (c) confirm then close -> stays engine_confirmed (never downgraded to closed_unknown)
    const refA: NativeApprovalRef = { connectionInstanceId: 'c1', connectionGeneration: 1, turnId: 'ta', nativeRequestId: 'rA' };
    const apA = orch.approvalHub.recordNativeToolApproval({ attemptId: 'a1', hostSessionId: 'ws:w', nativeRef: refA, summary: 'A' });
    await orch.approvalHub.decideApproval(formatUserActorKey('u1'), 'cmd-m-a', { approvalId: apA.approvalId, decision: 'allow_once' }, async () => {
      orch.approvalHub.recordNativeApprovalResolution(refA, 'engine_confirmed');
      return 'sent_unconfirmed';
    });
    expect(orch.store.getApproval(apA.approvalId)?.deliveryState).toBe('engine_confirmed');

    const refB: NativeApprovalRef = { connectionInstanceId: 'c1', connectionGeneration: 1, turnId: 'tb', nativeRequestId: 'rB' };
    const apB = orch.approvalHub.recordNativeToolApproval({ attemptId: 'a2', hostSessionId: 'ws:w', nativeRef: refB, summary: 'B' });
    await orch.approvalHub.decideApproval(formatUserActorKey('u1'), 'cmd-m-b', { approvalId: apB.approvalId, decision: 'allow_once' }, async () => 'sent_unconfirmed');
    expect(orch.store.getApproval(apB.approvalId)?.deliveryState).toBe('sent_unconfirmed');
    orch.approvalHub.recordNativeApprovalResolution(refB, 'engine_confirmed');
    expect(orch.store.getApproval(apB.approvalId)?.deliveryState).toBe('engine_confirmed');

    const refC: NativeApprovalRef = { connectionInstanceId: 'c1', connectionGeneration: 1, turnId: 'tc', nativeRequestId: 'rC' };
    const apC = orch.approvalHub.recordNativeToolApproval({ attemptId: 'a3', hostSessionId: 'ws:w', nativeRef: refC, summary: 'C' });
    await orch.approvalHub.decideApproval(formatUserActorKey('u1'), 'cmd-m-c', { approvalId: apC.approvalId, decision: 'allow_once' }, async () => {
      orch.approvalHub.recordNativeApprovalResolution(refC, 'engine_confirmed');
      throw new Error('socket closed after confirm');
    });
    expect(orch.store.getApproval(apC.approvalId)?.deliveryState).toBe('engine_confirmed');

    await orch.shutdown();
  });
});
