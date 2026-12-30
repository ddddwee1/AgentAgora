import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
  parseAgoraConfig,
  type AgentPrincipal,
} from '@agora/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgoraOrchestrator, GlobalDirectoryLockCoordinator, ManualClock } from '../index.js';
import { TurnScheduler } from '../scheduler/turn-scheduler.js';

function makePrincipal(
  workspaceId: string,
  agentId: string,
  role: 'chief' | 'worker',
  projectId: string | null,
  dir: string,
): AgentPrincipal {
  return {
    workspaceId,
    agentId,
    role,
    projectId,
    generation: 1,
    allowedScopes: role === 'chief' ? ['root', 'council'] : [`project:${projectId}`],
    fileScope: {
      projectRoots: [dir],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: role === 'worker' ? [dir] : [],
    },
  };
}

describe('Phase 2 WaitGroup (Rules A1/A2) & Turn Scheduler Load Matrix', () => {
  it('completes 4-requester + 1-downstream Worker load under maxParallelBranches=4, plus LRU resident cap under a shared resident limit', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const closedSessions: string[] = [];

    let orch!: AgoraOrchestrator;
    const baseMock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt.startsWith('REQUESTER:')) {
          const taskId = ctx.prompt.split(':')[1]!;
          const parent=orch.store.getTask(taskId)!;
          const child=orch.store.createTask({waveId:parent.waveId,projectId:'main',assignee:'w5',title:'api',
            acceptanceCriteria:'ok',helper:{parent:taskId,action:'review'}});
          orch.waitGroupEngine.join(parent,ctx.turnId,[child]);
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
        concurrency: { interaction: 3, execution: 4 },
        maxResidentProcesses: 4,
      },
    });

    orch = new AgoraOrchestrator({
      workspaceId: 'ws-load',
      dbPath: ':memory:',
      config,
      clock,
      providers: { 'scripted-mock': baseMock },
    });

    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: '/opt/ws' });
    const chief = makePrincipal('ws-load', 'chief', 'chief', null, '/opt/ws');
    const workers = ['w1', 'w2', 'w3', 'w4'].map((w) =>
      makePrincipal('ws-load', w, 'worker', 'main', `/opt/ws/p1-${w}`),
    );
    const wDownstream = makePrincipal('ws-load', 'w5', 'worker', 'main', '/opt/ws/p2-w5');

    for (const p of [chief, ...workers, wDownstream]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({
      waveId: 'wave-4x1',
      goal: '4 requesters + 1 downstream',
    });

    // Chief is the oldest idle session after its coordination turn ends.
    await orch.dispatchCoordinationTurn('chief', { waveId: wave.waveId, prompt: 'coord-init' });

    const reqTasks = workers.map((w, idx) =>
      orch.store.createTask({
        taskId: `req-t${idx + 1}`,
        waveId: wave.waveId,
        projectId: 'main',
        title: `Requester ${idx + 1}`,
        assignee: w.agentId,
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
    expect(orch.waveTracker.getActiveBranchCount(wave.waveId)).toBe(0);
    expect(orch.scheduler.getStatusSnapshot(orch.store).execution.active).toBe(0);

    // W5 can proceed once requesters yield their execution slots.
    const downTask = orch.store.createTask({
      taskId: 't-down',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Downstream provider',
      assignee: wDownstream.agentId,
      acceptanceCriteria: 'ok',
      targetDir: '/opt/ws/p2-w5',
    });
    await orch.dispatchTaskAttempt(downTask.taskId, { prompt: 'DOWNSTREAM_WORK' });
    orch.store.updateTask(downTask.taskId, { status: 'succeeded' });

    expect(closedSessions.some((s) => /:w[1-4]$/.test(s))).toBe(true);
    expect(closedSessions).toContain('ws-load:chief');

    // Resolve all 4 dependencies -> all 4 requesters get unique resume_intents and complete!
    const allDeps = orch.store.listDependencies();
    expect(allDeps).toHaveLength(4);
    for (const dep of allDeps) await orch.dispatchTaskAttempt(dep.targetTaskId!, {prompt:'reply'});
    const intents = orch.store.listResumeIntents('queued');
    expect(intents).toHaveLength(4);

    await Promise.all(
      intents.map((ri) =>
        orch.dispatchTaskAttempt(ri.taskId, { prompt: `RESUME:${ri.taskId}`, resumeIntentId: ri.intentId }),
      ),
    );
    for (const t of reqTasks) orch.store.updateTask(t.taskId, { status: 'succeeded' });
    expect(orch.waveTracker.evaluateWaveSummary(wave.waveId).status).toBe('succeeded');
    await orch.shutdown();
  });

  it.each(['any','required'] as const)('resumes once at the first eligible point across all orders of replies, pause and turn end (%s)', async kind => {
    const orch = new AgoraOrchestrator({ workspaceId: 'join', dbPath: ':memory:', clock: new ManualClock(), providers: {} });
    onTestFinished(() => orch.shutdown());
    orch.boot();
    const { store, waitGroupEngine: engine } = orch;
    const input = { waveId: store.createWave({ goal: 'join' }).waveId, projectId: 'p', assignee: 'w', title: 'work', acceptanceCriteria: 'ok' };
    const self = store.createTask({ ...input, status: 'running' });
    expect(() => engine.join(self, 'turn', [self])).toThrow();
    expect(() => engine.join(self, 'turn', [store.createTask({ ...input, waveId: store.createWave({ goal: 'other' }).waveId })])).toThrow();
    const reply = (taskId: string) => {
      const { attemptId } = store.createAttempt({ taskId, taskRevision: 1, turnId: taskId, executorAgentId: store.getTask(taskId)!.assignee });
      store.updateAttemptStatus(attemptId, 'succeeded');
      store.markArtifactDelivered(store.createArtifact({ taskId, attemptId, kind: 'report', versionRef: 'v1' }).artifactId);
      store.updateTask(taskId, { status: 'succeeded' });
      engine.onTargetTaskSucceeded(taskId);
      engine.onTargetTaskSucceeded(taskId);
    };
    // Three members reply (a, b, c), the user pauses (P) and goes on (U), and the turn that asked ends (E).
    function* orders(rest: string, before = ''): Generator<string> {
      if (!rest) yield before;
      for (const step of rest) if (step !== 'U' || !rest.includes('P')) yield* orders(rest.replace(step, ''), before + step);
    }
    const undo = new Error('undo'), wrong: string[] = [];
    let count = 0;
    for (const order of orders('abcPUE')) {
      count++;
      expect(() => store.transaction(() => {
        const parent = store.createTask({ ...input, status: 'running' });
        const children = [...'abc'].map((assignee) => store.createTask({ ...input, assignee, helper: { parent: parent.taskId, action: 'review' } }));
        const group=engine.join(parent,'turn',children,kind);
        if(kind==='any') engine.join(parent,'turn',children);
        expect(store.listDependencies({waitGroupId:group.waitGroupId})).toHaveLength(3);
        let triggered=false;
        for (let i = 0; i < order.length; i++) {
          const step = order[i]!;
          if (step === 'P') engine.pauseTask('user:test', 'pause', parent.taskId);
          else if (step === 'U') engine.unpauseTask('user:test', 'unpause', parent.taskId);
          else if (step === 'E') engine.markOriginTurnEnded('turn');
          else reply(children['abc'.indexOf(step)]!.taskId);
          const seen=order.slice(0,i+1);
          const enough = kind==='any' ? /[abc]/.test(seen) : [...'abc'].every(letter=>seen.includes(letter));
          if (enough && seen.includes('E') && (!seen.includes('P') || seen.includes('U'))) triggered=true;
          if (store.listResumeIntents('queued').length!==Number(triggered)) wrong.push(order+' after '+step);
        }
        if (store.listResumeIntents('queued').length !== 1 || store.getTask(parent.taskId)!.status !== 'ready') wrong.push(order);
        orch.cancelTask('user:test', 'cancel', parent.taskId);
        if (store.listResumeIntents('queued').length) wrong.push(order + ' outlives its task');
        throw undo;
      })).toThrow(undo);
    }
    expect([count, wrong]).toEqual([360, []]);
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
        concurrency: { interaction: 2, execution: 2 },
        maxResidentProcesses: 2,
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-low',
      dbPath: ':memory:',
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: '/opt/ws/p1' });
    const chief = makePrincipal('ws-low', 'chief', 'chief', null, '/opt/ws');
    const w1 = makePrincipal('ws-low', 'w1', 'worker', 'main', '/opt/ws/p1');
    const w2 = makePrincipal('ws-low', 'w2', 'worker', 'main', '/opt/ws/p1');
    for (const p of [chief, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({ waveId: 'w-low', goal: 'low-quota' });
    await orch.dispatchCoordinationTurn('chief', { waveId: wave.waveId, prompt: 'chief-init' });
    clock.advance(10);

    const t1 = orch.store.createTask({
      taskId: 't-low-1',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'T1',
      assignee: 'w1',
      acceptanceCriteria: 'ok',
      targetDir: '/opt/ws/p1',
    });
    const t2 = orch.store.createTask({
      taskId: 't-low-2',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'T2',
      assignee: 'w2',
      acceptanceCriteria: 'ok',
      targetDir: '/opt/ws/p1',
    });

    await orch.dispatchTaskAttempt(t1.taskId, { prompt: 'w1-run' });
    clock.advance(10);
    await orch.dispatchTaskAttempt(t2.taskId, { prompt: 'w2-run' });

    // The oldest idle session yields the slot, independent of the agent role.
    expect(closedSessions).toContain('ws-low:chief');
    expect(closedSessions).not.toContain('ws-low:w1');

    // Single-writer directory lock conflict queue: second waiter wakes ONLY after holder releases!
    const lock1 = orch.lockManager.acquire({
      targetDir: '/opt/ws/p1',
      intentId: 'ei-q1',
      attemptId: 'att-q1',
      taskId: 't-low-1',
      holderAgentId: 'w1',
    });
    let waiterWoke = false;
    const waitPromise = orch.lockManager.waitForUnlock('/opt/ws/p1', 't-low-2', 'w2').then(() => {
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
      holderAgentId: 'w1',
    });
    let wokeA = 0;
    let wokeB = 0;
    const waitA = orch.lockManager.waitForUnlock('/opt/ws/shared-q', 't-a', 'w2').then(() => {
      wokeA++;
    });
    const waitB = orchB.lockManager.waitForUnlock('/opt/ws/shared-q', 't-b', 'w1').then(() => {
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

it('makes room with the session idle for longest: at the limit of a workspace one of its own, at the limit of the Daemon any', async () => {
  const clock = new ManualClock(), concurrency = { interaction: 2, execution: 2 };
  const daemon = new TurnScheduler({ concurrency, maxResidentProcesses: 3, clock });
  const closed: string[] = [];
  const workspace = (workspaceId: string) => {
    const scheduler = new TurnScheduler({ workspaceId, concurrency, maxResidentProcesses: 2, clock });
    scheduler.attachGlobalScheduler(daemon);
    const open = async (agentId: string, hasActiveTurn: boolean) => {
      const hostSessionId = workspaceId + ':' + agentId;
      const release = await scheduler.reserveResidentSlot(hostSessionId);
      scheduler.registerResidentSession({ hostSessionId, agentId, role: 'worker', hasActiveTurn, close: async () => { closed.push(hostSessionId); } });
      release();
      clock.advance(1);
    };
    return { scheduler, open };
  };
  const a = workspace('a'), b = workspace('b'), c = workspace('c');
  await a.open('w1', false);
  await b.open('w1', false);
  await b.open('w2', true);
  await b.open('w3', true);
  expect(closed).toEqual(['b:w1']);
  // Both sessions of its own are busy now. The idle one of the other workspace does not count.
  expect(b.scheduler.canReserveResidentSlot('b:w4')).toBe(false);
  await expect(b.open('w4', true)).rejects.toMatchObject({ code: 'POOL_CAPACITY_EXHAUSTED' });
  expect(closed).toEqual(['b:w1']);
  await c.open('w1', true);
  expect(closed).toEqual(['b:w1', 'a:w1']);
  expect(daemon.listResidentSessions().map((s) => s.hostSessionId)).toEqual(['b:w2', 'b:w3', 'c:w1']);
});

it('puts no member to sleep that took up work while the one before it was being closed, and none that did not close', async () => {
  const clock = new ManualClock();
  const scheduler = new TurnScheduler({ workspaceId: 'w', concurrency: { interaction: 1, execution: 3 }, maxResidentProcesses: 4, clock });
  let closed!: () => void;
  const closers = { first: () => new Promise<void>((resolve) => { closed = resolve; }), busy: async () => {}, stuck: async () => { throw new Error('still there'); } };
  for (const [agentId, close] of Object.entries(closers))
    scheduler.registerResidentSession({ hostSessionId: 'w:' + agentId, agentId, role: 'worker', hasActiveTurn: false, close });
  clock.advance(1000);
  const sweep = scheduler.hibernateIdleWorkers(1000);
  await vi.waitFor(() => expect(closed).toBeDefined());
  scheduler.touchResidentSession('w:busy', { hasActiveTurn: true });
  closed();
  expect(await sweep).toEqual(['w:first']);
  // Both still count, and only an idle one could make room.
  expect(scheduler.listResidentSessions().map((s) => s.hostSessionId)).toEqual(['w:busy', 'w:stuck']);
});
