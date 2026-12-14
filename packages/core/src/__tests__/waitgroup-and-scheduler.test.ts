import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
  formatAgentActorKey,
  formatUserActorKey,
  parseAgoraConfig,
  type AgentPrincipal,
} from '@agora/protocol';
import { describe, expect, it } from 'vitest';
import { AgoraOrchestrator, GlobalDirectoryLockCoordinator, ManualClock } from '../index.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'pm' | 'worker',
  projectId: string | null,
  dir: string,
): AgentPrincipal {
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes: role === 'chief' ? ['root', 'council'] : role === 'pm' ? ['council', `project:${projectId}`] : [`project:${projectId}`],
    fileScope: {
      projectRoots: [dir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [dir] : [],
    },
  };
}

describe('Phase 2 WaitGroup (Rules A1/A2) & 3-Pool Scheduler Load Matrix', () => {
  it('completes 4-requester + 1-downstream Worker load under maxParallelBranches=4, plus LRU resident cap preserving management headroom', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const closedSessions: string[] = [];

    let orch!: AgoraOrchestrator;
    const baseMock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt.startsWith('REQUESTER:')) {
          const taskId = ctx.prompt.split(':')[1]!;
          const wPrincipal = orch.store.getPrincipal(ctx.hostSessionId.split(':')[1]!)!;
          orch.waitGroupEngine.requestInternalDependencies(wPrincipal, `cmd-dep-${taskId}`, {
            taskId,
            originTurnId: ctx.turnId,
            quorum: { mode: 'all', threshold: 1 },
            items: [{ handlerAgentId: 'p1/pm', contractId: 'shared-api', summary: 'need shared-api' }],
          });
          ctx.emit({
            type: 'turn.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            finalText: `requested by ${taskId}`,
            timestamp: clock.now(),
          });
          return;
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: `completed ${ctx.prompt}`,
          timestamp: clock.now(),
        });
      },
    });
    const origClose = baseMock.closeSession.bind(baseMock);
    baseMock.closeSession = async (sid: string) => {
      closedSessions.push(sid);
      return origClose(sid);
    };

    const config = parseAgoraConfig({
      runtime: {
        concurrency: { chief: 1, pm: 2, worker: 4 },
        maxResidentProcesses: 5, // 1 PM + 4 parallel workers fit peak; PM2 & W5 trigger LRU idle worker hibernation preserving PMs!
        waveBudget: { maxTotalTurns: 40, maxDurationMin: 30, maxParallelBranches: 4 },
      },
    });

    orch = new AgoraOrchestrator({
      workspaceId: 'ws-load',
      dbPath: ':memory:',
      config,
      clock,
      providers: { 'scripted-mock': baseMock },
    });

    const chief = makePrincipal('ws-load', 'chief', 'chief', null, '/opt/ws');
    const pm1 = makePrincipal('ws-load', 'p1/pm', 'pm', 'p1', '/opt/ws/p1');
    const pm2 = makePrincipal('ws-load', 'p2/pm', 'pm', 'p2', '/opt/ws/p2');
    const workers = ['w1', 'w2', 'w3', 'w4'].map((w) =>
      makePrincipal('ws-load', `p1/${w}`, 'worker', 'p1', `/opt/ws/p1-${w}`),
    );
    const wDownstream = makePrincipal('ws-load', 'p2/w5', 'worker', 'p2', '/opt/ws/p2-w5');

    for (const p of [chief, pm1, pm2, ...workers, wDownstream]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-4x1',
      goal: '4 requesters + 1 downstream',
      budget: config.runtime.waveBudget,
    });

    // Open PM1 coordination session first -> must NOT be evicted when workers hit maxResidentProcesses!
    await orch.dispatchCoordinationTurn('p1/pm', { waveId: wave.waveId, prompt: 'coord-init' });

    const reqTasks = workers.map((w, idx) =>
      orch.store.createTask({
        taskId: `req-t${idx + 1}`,
        waveId: wave.waveId,
        projectId: 'p1',
        title: `Requester ${idx + 1}`,
        assignee: w.agentId,
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        targetDir: `/opt/ws/p1-w${idx + 1}`,
      }),
    );

    // Run all 4 requester Workers in parallel (filling maxParallelBranches=4), then all 4 enter waiting_dependency & release branches!
    await Promise.all(
      reqTasks.map((t) => orch.dispatchTaskAttempt(t.taskId, { prompt: `REQUESTER:${t.taskId}` })),
    );

    for (const t of reqTasks) {
      expect(orch.store.getTask(t.taskId)?.status).toBe('waiting_dependency');
    }
    expect(orch.budgetTracker.getActiveBranchCount(wave.waveId)).toBe(0);
    expect(orch.scheduler.getStatusSnapshot(orch.store).worker.active).toBe(0);

    // PM2 & downstream Worker W5 both acquire slots cleanly (zero deadlock!) and trigger LRU hibernation of idle p1 workers (NOT p1/pm!)
    await orch.dispatchCoordinationTurn('p2/pm', { waveId: wave.waveId, prompt: 'delegate downstream' });
    const downTask = orch.store.createTask({
      taskId: 't-down',
      waveId: wave.waveId,
      projectId: 'p2',
      title: 'Downstream provider',
      assignee: wDownstream.agentId,
      acceptor: 'p2/pm',
      acceptanceCriteria: 'ok',
      targetDir: '/opt/ws/p2-w5',
    });
    await orch.dispatchTaskAttempt(downTask.taskId, { prompt: 'DOWNSTREAM_WORK' });
    orch.store.updateTask(downTask.taskId, { status: 'succeeded' });

    expect(closedSessions.some((s) => s.includes('p1/w'))).toBe(true);
    expect(closedSessions).not.toContain('ws-load:p1/pm');
    expect(closedSessions).not.toContain('ws-load:p2/pm');

    // Resolve all 4 dependencies -> all 4 requesters get unique resume_intents and complete!
    const allDeps = orch.store.listDependencies();
    expect(allDeps).toHaveLength(4);
    for (const dep of allDeps) {
      orch.waitGroupEngine.resolveInternalDependency(formatAgentActorKey('p1/pm'), `cmd-res-${dep.requestId}`, {
        requestId: dep.requestId,
        stage: 'adopted',
      });
    }
    const intents = orch.store.listResumeIntents('queued');
    expect(intents).toHaveLength(4);

    await Promise.all(
      intents.map((ri) =>
        orch.dispatchTaskAttempt(ri.taskId, { prompt: `RESUME:${ri.taskId}`, resumeIntentId: ri.intentId }),
      ),
    );
    for (const t of reqTasks) orch.store.updateTask(t.taskId, { status: 'succeeded' });
    expect(orch.budgetTracker.evaluateWaveSummary(wave.waveId).status).toBe('succeeded');
    await orch.shutdown();
  });

  it('verifies 3-branch parallel quorum (any / 2-of-3 / all), pause-frozen deadlines, unpause wakeup, cancel-before-claim, and fixed-point deadlock vs OR-bypass', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-wg',
      dbPath: ':memory:',
      clock,
      providers: { 'scripted-mock': mock },
    });

    const pm1 = makePrincipal('ws-wg', 'p1/pm', 'pm', 'p1', '/opt/p1');
    const w1 = makePrincipal('ws-wg', 'p1/w1', 'worker', 'p1', '/opt/p1');
    orch.registerAgent(pm1, { engineKind: 'scripted-mock' });
    orch.registerAgent(w1, { engineKind: 'scripted-mock' });
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-wg',
      goal: 'WaitGroup matrix',
      budget: { maxTotalTurns: 40, maxDurationMs: 600_000, maxParallelBranches: 4 },
    });

    // --- Scenario 1: `any` (1-of-3) quorum cancels remaining 2 sibling tasks as `superseded_by_quorum` ---
    const parentAny = orch.store.createTask({
      taskId: 't-any',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Parent any',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'running',
    });
    const siblings = ['s1', 's2', 's3'].map((id) =>
      orch.store.createTask({
        taskId: id,
        waveId: wave.waveId,
        projectId: 'p1',
        title: id,
        assignee: 'p1/w1',
        acceptor: 'p1/pm',
        acceptanceCriteria: 'ok',
        status: 'ready',
      }),
    );
    const wgAny = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-any', {
      taskId: parentAny.taskId,
      originTurnId: 'turn-any',
      quorum: { mode: 'any', threshold: 1 },
      items: siblings.map((s) => ({ handlerAgentId: 'p1/pm', targetTaskId: s.taskId })),
    });
    orch.waitGroupEngine.markOriginTurnEnded('turn-any');
    const anyEval = orch.waitGroupEngine.resolveInternalDependency(formatAgentActorKey('p1/pm'), 'cmd-any-r1', {
      requestId: wgAny.dependencies[0]!.requestId,
      stage: 'adopted',
    });
    expect(anyEval.evaluation.waitGroup.status).toBe('satisfied');
    expect([...anyEval.evaluation.supersededTaskIds].sort()).toEqual(['s2', 's3']);
    expect(orch.store.getTask('s2')?.status).toBe('superseded_by_quorum');
    expect(orch.store.getTask('s3')?.status).toBe('superseded_by_quorum');

    // --- Scenario 2: `2-of-3` + Pause during collection + Replies arrive while paused -> Unpause wakes with 0 missed wakeups! ---
    const tPause = orch.store.createTask({
      taskId: 't-pause',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Pause wakeup test',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'running',
    });
    const wg2of3 = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-2of3', {
      taskId: tPause.taskId,
      originTurnId: 'turn-2of3',
      quorum: { mode: 'count', threshold: 2 },
      deadlineMs: 10_000,
      items: [
        { handlerAgentId: 'p1/pm', summary: 'b1' },
        { handlerAgentId: 'p1/pm', summary: 'b2' },
        { handlerAgentId: 'p1/pm', summary: 'b3' },
      ],
    });
    orch.waitGroupEngine.markOriginTurnEnded('turn-2of3');

    // 1 fails (rejected) + 1 succeeds (adopted) -> S=1, R=1, S+R=2 >= K=2 -> STILL collecting (NOT deadlock/failed!)
    orch.waitGroupEngine.resolveInternalDependency(formatAgentActorKey('p1/pm'), 'cmd-b1-fail', {
      requestId: wg2of3.dependencies[0]!.requestId,
      stage: 'rejected',
    });
    const mid = orch.waitGroupEngine.resolveInternalDependency(formatAgentActorKey('p1/pm'), 'cmd-b2-ok', {
      requestId: wg2of3.dependencies[1]!.requestId,
      stage: 'adopted',
    });
    expect(mid.evaluation.waitGroup.status).toBe('collecting');

    // Pause task after 3s (7s left on deadline clock) -> advance 60s -> MUST NOT time out while paused!
    clock.advance(3_000);
    orch.waitGroupEngine.pauseTask(formatUserActorKey('operator'), 'cmd-pause', tPause.taskId);
    clock.advance(60_000);
    expect(orch.waitGroupEngine.sweepDeadlines(clock.now())).toHaveLength(0);
    expect(orch.store.getWaitGroup(wg2of3.waitGroup.waitGroupId)?.status).toBe('collecting');

    // 3rd branch adopts while paused -> does NOT dispatch while paused, waitGroup stays collecting until unpause!
    orch.waitGroupEngine.resolveInternalDependency(formatAgentActorKey('p1/pm'), 'cmd-b3-ok', {
      requestId: wg2of3.dependencies[2]!.requestId,
      stage: 'adopted',
    });
    expect(orch.store.listResumeIntents('queued').filter((r) => r.taskId === tPause.taskId)).toHaveLength(0);

    // Unpause immediately triggers evaluation -> creates unique resume_intent (0 missed wakeups!)
    const unpaused = orch.waitGroupEngine.unpauseTask(formatUserActorKey('operator'), 'cmd-unpause', tPause.taskId);
    expect(unpaused.evaluations[0]?.waitGroup.status).toBe('satisfied');
    expect(unpaused.evaluations[0]?.resumeIntent?.taskId).toBe(tPause.taskId);

    // --- Scenario 3: Cancel before claim -> 0 starts! ---
    orch.cancelTask(formatUserActorKey('operator'), 'cmd-cancel-before-claim', tPause.taskId);
    const ri = unpaused.evaluations[0]!.resumeIntent!;
    expect(orch.store.getResumeIntent(ri.intentId)?.status).toBe('cancelled');
    await expect(
      orch.dispatchTaskAttempt(tPause.taskId, { prompt: 'should not start', resumeIntentId: ri.intentId }),
    ).rejects.toThrow();

    // --- Scenario 4: Deadline sweep with no new events (`fail` vs `use_partial`) ---
    const tTimeout = orch.store.createTask({
      taskId: 't-timeout',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Deadline sweep',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'running',
    });
    const wgTo = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-to', {
      taskId: tTimeout.taskId,
      originTurnId: 'turn-to',
      quorum: { mode: 'all', threshold: 2 },
      deadlineMs: 5_000,
      partialPolicy: 'fail',
      items: [
        { handlerAgentId: 'p1/pm', summary: 'x1' },
        { handlerAgentId: 'p1/pm', summary: 'x2' },
      ],
    });
    orch.waitGroupEngine.markOriginTurnEnded('turn-to');
    clock.advance(5_001);
    const swept = orch.waitGroupEngine.sweepDeadlines(clock.now());
    expect(swept.some((r) => r.waitGroup.waitGroupId === wgTo.waitGroup.waitGroupId && r.waitGroup.status === 'timed_out')).toBe(true);
    expect(orch.store.getTask(tTimeout.taskId)?.status).toBe('timed_out');

    // --- Scenario 5 (Rule A2): Ordinary branch failure -> `branch_failed`, NEVER false deadlock! ---
    const tBranchFail = orch.store.createTask({
      taskId: 't-bf',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Branch fail',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'running',
    });
    const wgBf = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-bf', {
      taskId: tBranchFail.taskId,
      originTurnId: 'turn-bf',
      quorum: { mode: 'all', threshold: 2 },
      items: [
        { handlerAgentId: 'p1/pm', summary: 'f1' },
        { handlerAgentId: 'p1/pm', summary: 'f2' },
      ],
    });
    orch.waitGroupEngine.markOriginTurnEnded('turn-bf');
    const bfEval = orch.waitGroupEngine.resolveInternalDependency(formatAgentActorKey('p1/pm'), 'cmd-bf-rej', {
      requestId: wgBf.dependencies[0]!.requestId,
      stage: 'rejected',
    });
    expect(bfEval.evaluation.waitGroup.status).toBe('unreachable');
    expect(bfEval.evaluation.waitGroup.unreachableReason).toBe('branch_failed');

    // --- Scenario 6 (Rule A2): `A waits on (B || C), B waits on A, C completable` -> ZERO false deadlock! ---
    const tA = orch.store.createTask({
      taskId: 't-A',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'A',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'waiting_dependency',
    });
    const tB = orch.store.createTask({
      taskId: 't-B',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'B',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'waiting_dependency',
    });
    const tC = orch.store.createTask({
      taskId: 't-C',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'C (completable)',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'ready',
    });
    const wgA = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-or-A', {
      taskId: tA.taskId,
      originTurnId: 'turn-A',
      quorum: { mode: 'any', threshold: 1 },
      items: [
        { handlerAgentId: 'p1/pm', targetTaskId: tB.taskId },
        { handlerAgentId: 'p1/pm', targetTaskId: tC.taskId },
      ],
    });
    const wgB = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-or-B', {
      taskId: tB.taskId,
      originTurnId: 'turn-B',
      quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p1/pm', targetTaskId: tA.taskId }],
    });
    expect(orch.waitGroupEngine.evaluateWaitGroup(wgA.waitGroup.waitGroupId).waitGroup.status).toBe('collecting');
    expect(orch.waitGroupEngine.evaluateWaitGroup(wgB.waitGroup.waitGroupId).waitGroup.status).toBe('collecting');

    // --- Scenario 7 (Rule A2): True closed cycle `X waits on Y, Y waits on X` -> accurately reports `deadlock`! ---
    const tX = orch.store.createTask({
      taskId: 't-X',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'X',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'waiting_dependency',
    });
    const tY = orch.store.createTask({
      taskId: 't-Y',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'Y',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      status: 'waiting_dependency',
    });
    const wgX = orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-cyc-X', {
      taskId: tX.taskId,
      originTurnId: 'turn-X',
      quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p1/pm', targetTaskId: tY.taskId }],
    });
    orch.waitGroupEngine.requestInternalDependencies(w1, 'cmd-cyc-Y', {
      taskId: tY.taskId,
      originTurnId: 'turn-Y',
      quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p1/pm', targetTaskId: tX.taskId }],
    });
    const deadEval = orch.waitGroupEngine.evaluateWaitGroup(wgX.waitGroup.waitGroupId);
    expect(deadEval.waitGroup.status).toBe('unreachable');
    expect(deadEval.waitGroup.unreachableReason).toBe('deadlock');

    await orch.shutdown();
  });

  it('verifies low-quota 1/1/2 + maxResidentProcesses cap hit first + single-writer directory conflict queue', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const closedSessions: string[] = [];
    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: `ok:${ctx.prompt}`,
          timestamp: clock.now(),
        });
      },
    });
    const origClose = mock.closeSession.bind(mock);
    mock.closeSession = async (sid: string) => {
      closedSessions.push(sid);
      return origClose(sid);
    };

    // Low-quota 1/1/2 with tight maxResidentProcesses=2 (resident cap hit BEFORE worker concurrency=2!)
    const config = parseAgoraConfig({
      runtime: {
        concurrency: { chief: 1, pm: 1, worker: 2 },
        maxResidentProcesses: 2,
        waveBudget: { maxTotalTurns: 20, maxDurationMin: 30, maxParallelBranches: 2 },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-low',
      dbPath: ':memory:',
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const chief = makePrincipal('ws-low', 'chief', 'chief', null, '/opt/ws');
    const pm1 = makePrincipal('ws-low', 'p1/pm', 'pm', 'p1', '/opt/ws/p1');
    const w1 = makePrincipal('ws-low', 'p1/w1', 'worker', 'p1', '/opt/ws/p1');
    const w2 = makePrincipal('ws-low', 'p1/w2', 'worker', 'p1', '/opt/ws/p1');
    for (const p of [chief, pm1, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({ waveId: 'w-low', goal: 'low-quota', budget: config.runtime.waveBudget });
    await orch.dispatchCoordinationTurn('p1/pm', { waveId: wave.waveId, prompt: 'pm-init' });
    clock.advance(10);

    const t1 = orch.store.createTask({
      taskId: 't-low-1',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'T1',
      assignee: 'p1/w1',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: '/opt/ws/p1',
    });
    const t2 = orch.store.createTask({
      taskId: 't-low-2',
      waveId: wave.waveId,
      projectId: 'p1',
      title: 'T2',
      assignee: 'p1/w2',
      acceptor: 'p1/pm',
      acceptanceCriteria: 'ok',
      targetDir: '/opt/ws/p1',
    });

    await orch.dispatchTaskAttempt(t1.taskId, { prompt: 'w1-run' });
    clock.advance(10);
    await orch.dispatchTaskAttempt(t2.taskId, { prompt: 'w2-run' });

    // Resident cap=2 hit -> w1 idle worker evicted while p1/pm stays resident!
    expect(closedSessions).toContain('ws-low:p1/w1');
    expect(closedSessions).not.toContain('ws-low:p1/pm');

    // Single-writer directory lock conflict queue: second waiter wakes ONLY after holder releases!
    const lock1 = orch.lockManager.acquire({
      targetDir: '/opt/ws/p1',
      intentId: 'ei-q1',
      attemptId: 'att-q1',
      taskId: 't-low-1',
      holderAgentId: 'p1/w1',
    });
    let waiterWoke = false;
    const waitPromise = orch.lockManager.waitForUnlock('/opt/ws/p1', 't-low-2', 'p1/w2').then(() => {
      waiterWoke = true;
    });
    expect(orch.lockManager.getWaiterCount('/opt/ws/p1')).toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(waiterWoke).toBe(false);
    expect(orch.lockManager.release('/opt/ws/p1', lock1.writeGeneration)).toBe(true);
    await waitPromise;
    expect(waiterWoke).toBe(true);

    // Cross-workspace waitForUnlock(): B's waiter wakes ONCE when A releases the last global lock on the same directory!
    const globalLocks = new GlobalDirectoryLockCoordinator();
    const orchB = new AgoraOrchestrator({
      workspaceId: 'ws-low-b',
      dbPath: ':memory:',
      clock,
      providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) },
    });
    orchB.boot();
    orch.lockManager.attachGlobalCoordinator(globalLocks);
    orchB.lockManager.attachGlobalCoordinator(globalLocks);
    const lockA = orch.lockManager.acquire({
      targetDir: '/opt/ws/shared-q',
      intentId: 'ei-qa',
      attemptId: 'att-qa',
      taskId: 't-low-1',
      holderAgentId: 'p1/w1',
    });
    let wokeA = 0;
    let wokeB = 0;
    const waitA = orch.lockManager.waitForUnlock('/opt/ws/shared-q', 't-a', 'p1/w2').then(() => {
      wokeA++;
    });
    const waitB = orchB.lockManager.waitForUnlock('/opt/ws/shared-q', 't-b', 'p1/w1').then(() => {
      wokeB++;
    });
    expect(orch.lockManager.getWaiterCount('/opt/ws/shared-q')).toBe(1);
    expect(orchB.lockManager.getWaiterCount('/opt/ws/shared-q')).toBe(1);
    expect(orch.lockManager.release('/opt/ws/shared-q', lockA.writeGeneration)).toBe(true);
    await Promise.all([waitA, waitB]);
    expect(wokeA).toBe(1);
    expect(wokeB).toBe(1);
    expect(orchB.lockManager.getWaiterCount('/opt/ws/shared-q')).toBe(0);
    await orchB.shutdown();

    await orch.shutdown();
  });
});
