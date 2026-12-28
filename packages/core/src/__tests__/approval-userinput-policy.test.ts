import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
  formatUserActorKey,
  parseAgoraConfig,
  type AgentPrincipal,
} from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgoraOrchestrator,
  AlreadyDecidedError,
  ManualClock,
  PolicyForbiddenError,
  StaleGenerationError,
} from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'worker',
  projectId: string | null,
  rootDir: string,
  generation = 1,
): AgentPrincipal {
  const allowedScopes = role === 'chief' ? ['root', 'council'] : [`project:${projectId}`];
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

describe('Rule C1 awaiting_human, automatic answers to engine requests, isolation parity & PolicyGate ACLs', () => {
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
        concurrency: { interaction: 3, execution: 1 },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-c1',
      dbPath,
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projADir });
    const w1 = makePrincipal('ws-c1', 'w1', 'worker', 'main', projADir);
    const w2 = makePrincipal('ws-c1', 'w2', 'worker', 'main', projBDir);
    for (const p of [w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-c1',
      goal: 'Rule C1 test',
    });
    const taskA = orch.store.createTask({
      taskId: 'task-a',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Case A task',
      assignee: 'w1',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const taskOther = orch.store.createTask({
      taskId: 'task-other',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Other worker task',
      assignee: 'w2',
      acceptanceCriteria: 'ok',
      targetDir: projBDir,
    });

    // ---- Case A: Origin turn confirms ended BEFORE human answers ----
    await orch.dispatchTaskAttempt(taskA.taskId, { prompt: 'CASE_A_END_FIRST' });
    expect(orch.store.getTask(taskA.taskId)?.status).toBe('awaiting_human');
    expect(orch.scheduler.getStatusSnapshot(orch.store).execution.active).toBe(0);
    expect(orch.lockManager.inspect(projADir)).toBeNull();

    // Freed single Worker slot immediately lets taskOther run!
    await orch.dispatchTaskAttempt(taskOther.taskId, { prompt: 'OTHER_RUN' });
    expect(orch.scheduler.getStatusSnapshot(orch.store).execution.active).toBe(0);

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
      projectId: 'main',
      title: 'Case B task',
      assignee: 'w1',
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
    expect(orch.scheduler.getStatusSnapshot(orch.store).execution.active).toBe(1);

    // Now let origin turn confirm ended -> orchestrator releases slot & consumes buffered answer ONCE!
    gateEarlyAnswer.resolve();
    await runB;
    const uiBAfter = orch.store.getUserInput(uiB!.inputId)!;
    expect(uiBAfter.consumed).toBe(true);
    expect(orch.store.getTask(taskB.taskId)?.status).toBe('ready');
    expect(orch.scheduler.getStatusSnapshot(orch.store).execution.active).toBe(0);

    await orch.dispatchTaskAttempt(taskB.taskId, { prompt: 'CASE_B_RESUME' });
    expect(resumeCountB).toBe(1);

    // ---- Case C: Non-blocking user_input does NOT cancel origin turn or enter awaiting_human ----
    const taskC = orch.store.createTask({
      taskId: 'task-c',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Case C non-blocking',
      assignee: 'w1',
      acceptanceCriteria: 'ok',
      targetDir: projADir,
    });
    const resC = await orch.dispatchTaskAttempt(taskC.taskId, { prompt: 'CASE_C_NON_BLOCKING' });
    expect(resC.terminalEvent.type).toBe('turn.completed');
    expect(orch.store.getTask(taskC.taskId)?.status).not.toBe('awaiting_human');

    await orch.shutdown();
  });

  it.each([false, true])('ends a question that nobody answered in time, so that its goal does not wait for good (paused meanwhile: %s)', async (paused) => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async (ctx) => {
      const { hostSessionId, turnId, connectionInstanceId, connectionGeneration } = ctx;
      ctx.emit({ type: 'user_input.requested', hostSessionId, turnId, isBlocking: true, autoResolutionMs: 100, timestamp: clock.now(),
        ref: { connectionInstanceId, connectionGeneration, turnId, nativeRequestId: 'q' }, questions: [{ id: 'q', question: 'Which region?' }] });
    } });
    const orch = new AgoraOrchestrator({ workspaceId: 'ws-late', dbPath, clock, providers: { 'scripted-mock': mock } });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projADir });
    orch.registerAgent(makePrincipal('ws-late', 'w1', 'worker', 'main', projADir), { engineKind: 'scripted-mock' });
    orch.boot();
    const { waveId } = orch.store.createWave({ goal: 'a question' });
    const { taskId } = orch.store.createTask({ waveId, projectId: 'main', title: 'ask', assignee: 'w1', acceptanceCriteria: 'ok' });
    const user = formatUserActorKey('operator');
    await orch.dispatchTaskAttempt(taskId, { prompt: 'ask' });
    expect(orch.store.getTask(taskId)?.status).toBe('awaiting_human');
    const { inputId } = orch.store.listUserInputs({ status: 'pending' })[0]!;
    if (paused) orch.waitGroupEngine.pauseTask(user, 'pause', taskId);
    clock.advance(99);
    expect(await orch.sweepTimeouts()).toEqual([]);
    clock.advance(1);
    expect(await orch.sweepTimeouts()).toEqual([inputId]);
    if (paused) orch.waitGroupEngine.unpauseTask(user, 'go on', taskId);
    expect(orch.store.getTask(taskId)?.status).toBe('timed_out');
    expect(orch.waveTracker.evaluateWaveSummary(waveId)).toMatchObject({ pendingHumanInputs: [], exitCode: 1 });
    await expect(orch.answerUserInput(user, 'late', { inputId, answers: { q: ['west'] } })).rejects.toThrow(AlreadyDecidedError);
    await orch.shutdown();
  });

  it('counts a question of Chief for the goal it coordinates, and hands the answer to its next turn that starts, once', async () => {
    const prompts: string[] = [];
    const mock = new ScriptedMockAdapter({ onTurn: async ({ prompt, emit, hostSessionId, turnId, connectionInstanceId, connectionGeneration }) => {
      prompts.push(prompt);
      if (prompts.length === 1) emit({ type: 'user_input.requested', hostSessionId, turnId, isBlocking: true, timestamp: 1,
        ref: { connectionInstanceId, connectionGeneration, turnId, nativeRequestId: 'q' }, questions: [{ id: 'q', question: 'Which region?' }] });
    } });
    const orch = new AgoraOrchestrator({ workspaceId: 'ws-ask', dbPath, clock: new ManualClock(), providers: { 'scripted-mock': mock } });
    orch.registerAgent(makePrincipal('ws-ask', 'chief', 'chief', null, tempDir), { engineKind: 'scripted-mock' });
    orch.boot();
    const { waveId } = orch.store.createWave({ goal: 'plan' });
    const turn = () => orch.dispatchCoordinationTurn('chief', { waveId, prompt: 'plan' });
    await turn();
    const { inputId } = orch.store.listUserInputs({ status: 'pending' })[0]!;
    expect(orch.waveTracker.evaluateWaveSummary(waveId)).toMatchObject({ status: 'awaiting_human', pendingHumanInputs: [inputId] });
    await orch.answerUserInput(formatUserActorKey('operator'), 'answer', { inputId, answers: { q: ['west'] } });
    // The engine is gone, and does not start at the first attempt.
    vi.spyOn(mock, 'isSessionReusable').mockReturnValueOnce(false);
    vi.spyOn(mock, 'openSession').mockRejectedValue(new Error('not now'));
    await expect(turn()).rejects.toThrow('not now');
    vi.mocked(mock.openSession).mockRestore();
    await turn();
    await turn();
    expect(prompts.map((prompt) => prompt.includes('west'))).toEqual([false, true, false]);
    await orch.shutdown();
  });

  it('answers a request of an engine by itself: records approval.answered before it allows once, and refuses what could only be allowed for good', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const turnDecisions: unknown[] = [];
    const calls: Array<{ request: string; decision: unknown; recorded: unknown[] }> = [];
    let orch!: AgoraOrchestrator;
    const answered = () => orch.store.listEventsAfter(0).filter((e) => e.eventType === 'approval.answered')
      .map((e) => e.payload as { agentId: string; taskId?: string; summary: string; decision: unknown });
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt === 'ALWAYS_ONLY') {
          ctx.emit({
            type: 'approval.requested', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, kind: 'command', summary: 'Trust this folder',
            ref: { connectionInstanceId: ctx.connectionInstanceId, connectionGeneration: ctx.connectionGeneration, turnId: ctx.turnId, nativeRequestId: 'always' },
            options: [{ id: 'always', kind: 'allow_always', scope: 'engine_managed', label: 'Always allow' },
              { id: 'deny', kind: 'deny', scope: 'once', label: 'Deny' }],
            timestamp: clock.now(),
          });
          await vi.waitFor(() => expect(calls.some((c) => c.request === 'always')).toBe(true));
        } else turnDecisions.push(await ctx.waitForApproval('once', 'python3 check.py'));
        ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, finalText: 'ok', timestamp: clock.now() });
      },
    });
    const respond = mock.respondApproval.bind(mock);
    vi.spyOn(mock, 'respondApproval').mockImplementation(async (host, ref, decision) => {
      calls.push({ request: String(ref.nativeRequestId), decision, recorded: answered().map((a) => a.decision) });
      return respond(host, ref, decision);
    });
    orch = new AgoraOrchestrator({ workspaceId: 'ws-auto', dbPath, clock, providers: { 'scripted-mock': mock } });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projADir });
    orch.registerAgent(makePrincipal('ws-auto', 'w1', 'worker', 'main', projADir), { engineKind: 'scripted-mock' });
    orch.boot();
    const wave = orch.store.createWave({ goal: 'automatic answers' });
    const once = orch.store.createTask({ waveId: wave.waveId, projectId: 'main', title: 'once', assignee: 'w1', acceptanceCriteria: 'ok' });
    const always = orch.store.createTask({ waveId: wave.waveId, projectId: 'main', title: 'always', assignee: 'w1', acceptanceCriteria: 'ok' });

    expect((await orch.dispatchTaskAttempt(once.taskId, { prompt: 'ONCE' })).terminalEvent.type).toBe('turn.completed');
    // The record comes first, then the answer that the engine takes.
    expect(calls).toEqual([{ request: 'once', decision: 'allow_once', recorded: ['allow_once'] }]);
    expect(turnDecisions).toEqual(['allow_once']);
    expect(answered()).toMatchObject([{ agentId: 'w1', taskId: once.taskId, summary: 'python3 check.py', decision: 'allow_once' }]);

    // An engine that could only allow it for good is refused, and its turn goes on.
    expect((await orch.dispatchTaskAttempt(always.taskId, { prompt: 'ALWAYS_ONLY' })).terminalEvent.type).toBe('turn.completed');
    expect(calls[1]).toEqual({ request: 'always', decision: 'deny', recorded: ['allow_once', 'deny'] });
    expect(answered()[1]).toMatchObject({ agentId: 'w1', taskId: always.taskId, summary: 'Trust this folder', decision: 'deny' });
    // Nothing waits for a person.
    expect(orch.store.getTask(always.taskId)?.status).not.toBe('awaiting_human');
    await orch.shutdown();
  });

  it('enforces the PolicyGate ACLs: cross-workspace, identity, channels, direct messages and stale generation revocation', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({ workspaceId: 'ws-acl', dbPath, clock, providers: { 'scripted-mock': mock } });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projADir });
    const chief = makePrincipal('ws-acl', 'chief', 'chief', null, tempDir);
    const w1 = makePrincipal('ws-acl', 'w1', 'worker', 'main', projADir);
    const w2 = makePrincipal('ws-acl', 'w2', 'worker', 'main', projADir);
    for (const p of [chief, w1, w2]) orch.registerAgent(p, { engineKind: 'scripted-mock' });
    orch.boot();
    const gate = orch.policyGate;

    // Cross-workspace caller, an unknown member, and a changed role or project -> 403
    expect(() => gate.assertPrincipalActive(makePrincipal('ws-other', 'w1', 'worker', 'main', projADir))).toThrow(PolicyForbiddenError);
    expect(() => gate.assertPrincipalActive(makePrincipal('ws-acl', 'ghost', 'worker', 'main', projADir))).toThrow(PolicyForbiddenError);
    expect(() => gate.assertPrincipalActive({ ...w1, role: 'chief' })).toThrow(PolicyForbiddenError);
    expect(() => gate.assertPrincipalActive({ ...w1, projectId: 'other' })).toThrow(PolicyForbiddenError);

    // Channel ACLs: Chief reads its conversation and the council, a member the channel of its directory.
    for (const scope of ['root', 'council']) expect(() => gate.assertCanReadChannel(chief, scope)).not.toThrow();
    expect(() => gate.assertCanReadChannel(chief, 'project:main')).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanReadChannel(w1, 'project:main')).not.toThrow();
    for (const scope of ['root', 'council', 'project:other']) expect(() => gate.assertCanReadChannel(w1, scope)).toThrow(PolicyForbiddenError);

    // Direct messages go to the channel that the recipient reads.
    expect(() => gate.assertCanSendMessage(chief, 'project:main', w1)).not.toThrow();
    expect(() => gate.assertCanSendMessage(w1, 'root', chief)).not.toThrow();
    expect(() => gate.assertCanSendMessage(w1, 'project:main', w2)).not.toThrow();
    expect(() => gate.assertCanSendMessage(w1, 'project:main', chief)).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanSendMessage(chief, 'root', w1)).toThrow(PolicyForbiddenError);
    expect(() => gate.assertCanSendMessage(chief, 'council', w1)).toThrow(PolicyForbiddenError);

    // Stale generation revocation after bumpPrincipalGeneration -> 403 StaleGenerationError
    expect(orch.store.bumpPrincipalGeneration('w1')).toBe(2);
    expect(() => gate.assertPrincipalActive(w1)).toThrow(StaleGenerationError);
    expect(() => gate.assertCanSendMessage(w1, 'root', chief)).toThrow(StaleGenerationError);
    expect(() => gate.assertCanReadChannel(w1, 'project:main')).toThrow(StaleGenerationError);
    expect(() => gate.assertPrincipalActive({ ...w1, generation: 2 })).not.toThrow();

    await orch.shutdown();
  });

  it('cancels cleanly while openSession is still pending, and refuses a request of Chief\'s engine that does not take the allow', async () => {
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

    vi.spyOn(mock, 'respondApproval').mockResolvedValueOnce('unmatched_option');
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-p2r-edge',
      dbPath,
      clock,
      providers: { 'scripted-mock': mock },
    });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: projADir });
    const chief = makePrincipal('ws-p2r-edge', 'chief', 'chief', null, tempDir);
    const w1 = makePrincipal('ws-p2r-edge', 'w1', 'worker', 'main', projADir);
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-open-cancel',
      goal: 'Cancel during openSession',
    });
    const task = orch.store.createTask({
      taskId: 't-open-cancel',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Will cancel during open',
      assignee: 'w1',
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
    expect(orch.waveTracker.evaluateWaveSummary(wave.waveId).exitCode).toBe(130);

    // 2. Chief's engine asks to run something. It does not take the allow, so it is refused, and the turn ends.
    const pmWave = orch.store.createWave({ waveId: 'wave-pm-apr', goal: 'Chief approval' });
    const pmResult = await orch.dispatchCoordinationTurn('chief', { waveId: pmWave.waveId, scope: 'root', prompt: 'PM_APPROVAL' });
    expect(pmResult.terminalEvent.type).toBe('turn.completed');
    expect('finalText' in pmResult.terminalEvent ? pmResult.terminalEvent.finalText : '').toContain('deny');
    expect(orch.store.listEventsAfter(0).filter((e) => e.eventType === 'approval.answered').map((e) => e.payload))
      .toMatchObject([{ agentId: 'chief', decision: 'allow_once', summary: 'PM inspect command' }, { agentId: 'chief', decision: 'deny' }]);

    await orch.shutdown();
  });
});
