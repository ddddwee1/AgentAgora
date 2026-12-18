import { ScriptedMockAdapter } from '@agora/adapters/testing';
import {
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
          const child=orch.store.createTask({waveId:parent.waveId,projectId:'p2',assignee:'p2/w5',title:'api',acceptor:'p2/pm',
            acceptanceCriteria:'ok',readOnly:true,helper:{parent:taskId,action:'ask'}});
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
        maxResidentProcesses: 5,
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
    });

    // PM1 is the oldest idle session after its coordination turn ends.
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
    expect(orch.waveTracker.getActiveBranchCount(wave.waveId)).toBe(0);
    expect(orch.scheduler.getStatusSnapshot(orch.store).execution.active).toBe(0);

    // PM2 and W5 can proceed once requesters yield their execution slots.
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
    expect(closedSessions).toContain('ws-load:p1/pm');
    expect(closedSessions).not.toContain('ws-load:p2/pm');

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

  it('waits only for the caller’s children and resumes once after pause and duplicate replies', async()=>{
    const orch=new AgoraOrchestrator({workspaceId:'join',dbPath:':memory:',clock:new ManualClock(),
      config:parseAgoraConfig({}),providers:{'scripted-mock':new ScriptedMockAdapter({onTurn:async()=>{}})}});
    try {
      orch.boot();
      const {store,waitGroupEngine:engine}=orch;
      const wave=store.createWave({goal:'join'});
      const input={waveId:wave.waveId,projectId:'p',acceptor:'chief',assignee:'p/w',title:'work',acceptanceCriteria:'ok'};
      const parent=store.createTask({...input,status:'running'});
      const unrelated=store.createTask(input);
      expect(()=>engine.join(parent,'turn',[unrelated])).toThrow();
      const children=['a','b'].map(assignee=>store.createTask({...input,assignee,helper:{parent:parent.taskId,action:'ask'}}));
      const group=engine.join(parent,'turn',children);
      engine.join(parent,'turn',children);
      expect(store.listDependencies({waitGroupId:group.waitGroupId})).toHaveLength(2);
      engine.pauseTask('user:test','pause',parent.taskId);
      engine.markOriginTurnEnded('turn');
      for(const t of children) {
        const att=store.createAttempt({taskId:t.taskId,taskRevision:t.revision,turnId:t.taskId,executorAgentId:t.assignee});
        store.updateAttemptStatus(att.attemptId,'succeeded');
        const art=store.createArtifact({taskId:t.taskId,attemptId:att.attemptId,kind:'report',versionRef:'v1',checksPassed:null});
        store.markArtifactDelivered(art.artifactId);
        store.updateTask(t.taskId,{status:'succeeded'});
        engine.onTargetTaskSucceeded(t.taskId);
      }
      expect(store.listResumeIntents('queued')).toEqual([]);
      engine.unpauseTask('user:test','unpause',parent.taskId);
      engine.onTargetTaskSucceeded(children[0]!.taskId);
      expect(store.listResumeIntents('queued')).toHaveLength(1);
      orch.cancelTask('user:test','cancel',parent.taskId);
      expect(store.listResumeIntents('queued')).toEqual([]);
    } finally {await orch.shutdown();}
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
    const chief = makePrincipal('ws-low', 'chief', 'chief', null, '/opt/ws');
    const pm1 = makePrincipal('ws-low', 'p1/pm', 'pm', 'p1', '/opt/ws/p1');
    const w1 = makePrincipal('ws-low', 'p1/w1', 'worker', 'p1', '/opt/ws/p1');
    const w2 = makePrincipal('ws-low', 'p1/w2', 'worker', 'p1', '/opt/ws/p1');
    for (const p of [chief, pm1, w1, w2]) {
      orch.registerAgent(p, { engineKind: 'scripted-mock' });
    }
    orch.boot();

    const wave = orch.store.createWave({ waveId: 'w-low', goal: 'low-quota' });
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

    // The oldest idle session yields the slot, independent of the agent role.
    expect(closedSessions).toContain('ws-low:p1/pm');
    expect(closedSessions).not.toContain('ws-low:p1/w1');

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
