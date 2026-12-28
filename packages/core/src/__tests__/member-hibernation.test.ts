import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgoraOrchestrator, ManualClock } from '../index.js';
import { addMembers } from '../org/staffing.js';
import { addWorker } from './reliability-fixtures.js';

describe('an idle member', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-p3-core-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('hibernates, wakes from its saved state for the result it waited for, and leaves with its goal when it was temporary', async () => {
    const clock = new ManualClock(1_700_000_000_000);
    const closedSessions: string[] = [];
    const resumedPrompts: string[] = [];

    const mock = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.hostSessionId.endsWith(':main/w1')) {
          if (ctx.prompt.includes('mode=initial')) {
            const parent=orch.store.getTask('t-dyn')!;
            const child=orch.store.createTask({waveId:parent.waveId,projectId:'main',title:'api',
              assignee:'w2',acceptanceCriteria:'ok',helper:{parent:parent.taskId,action:'review'}});
            orch.waitGroupEngine.join(parent,ctx.turnId,[child]);
          } else resumedPrompts.push(ctx.prompt);
        }
        ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,timestamp:clock.now(),finalText:'api-v1'});
      },
    });
    const origClose = mock.closeSession.bind(mock);
    mock.closeSession = async (sid) => {
      closedSessions.push(sid);
      await origClose(sid);
    };

    const config = parseAgoraConfig({
      runtime: {
        idleHibernateSec: 60,
        concurrency: { interaction: 3, execution: 2 },
      },
    });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-org',
      dbPath: join(tempDir, 'org.sqlite'),
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });

    const dynRoot = join(tempDir, 'dyn-proj');
    mkdirSync(dynRoot, { recursive: true });
    orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: dynRoot });
    const chief: AgentPrincipal = { workspaceId: 'ws-org', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
      allowedScopes: ['root', 'council'], fileScope: { projectRoots: [tempDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [] } };
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    addWorker(orch, 'w2', { engineKind: 'scripted-mock' });

    // 1. Chief takes a temporary member into the goal.
    const wave = orch.store.createWave({ waveId: 'wv-dyn', goal: 'Hibernate wakeup' });
    addMembers(orch, wave.waveId, [{ id: 'main/w1' }]);
    const worker1 = orch.store.getPrincipal('main/w1')!;
    expect(worker1).toMatchObject({ tenure: 'ephemeral', ownerWaveId: wave.waveId, active: true });

    // 2. Dispatch initial task -> the member requests a result & goes idle; Chief also runs a warm turn
    orch.store.createTask({
      taskId: 't-dyn',
      waveId: wave.waveId,
      projectId: 'main',
      title: 'Implement with api-v1',
      assignee: 'main/w1',
      acceptanceCriteria: 'ok',
      targetDir: dynRoot,
    });
    await orch.dispatchCoordinationTurn('chief', { waveId: wave.waveId, prompt: 'warm chief' });
    await orch.dispatchTaskAttempt('t-dyn', {
      prompt: (ctx) => `[TASK:t-dyn attemptId=${ctx.attemptId} turnId=${ctx.turnId} mode=initial] start`,
    });
    expect(orch.store.getTask('t-dyn')?.status).toBe('waiting_dependency');
    expect(orch.scheduler.listResidentSessions().map((s) => s.agentId)).toContain('main/w1');

    // 3. Advance clock past idleHibernateSec (60s) -> hibernateIdleWorkers closes the member ONLY, keeping Chief warm!
    clock.advance(65_000);
    const hibernated = await orch.hibernateIdleWorkers();
    expect(hibernated).toEqual(['ws-org:main/w1']);
    expect(closedSessions).toContain('ws-org:main/w1');
    expect(closedSessions).not.toContain('ws-org:chief');
    expect(orch.scheduler.listResidentSessions().map((s) => s.agentId)).toEqual(['chief']);

    // 4. The result arrives while the member is hibernated -> runWave wakes it transparently from persisted state!
    const dep = orch.store.listDependencies()[0]!;
    await orch.dispatchTaskAttempt(dep.targetTaskId!, {prompt:'provide api-v1'});

    const summary = await orch.runWave(wave.waveId);
    expect(summary.exitCode).toBe(0);
    expect(summary.status).toBe('succeeded');
    expect(resumedPrompts).toHaveLength(1);
    expect(resumedPrompts[0]).toContain('acceptedResults=');

    // 5. The goal is over -> the temporary member leaves: its generation moves on and the old identity is revoked.
    orch.retireTemporary(wave.waveId);
    expect(orch.store.getPrincipal('main/w1')).toMatchObject({ active: false, generation: 2 });
    expect(() => orch.policyGate.assertPrincipalActive(worker1)).toThrow();
    // A member of the workspace itself stays.
    expect(orch.store.getPrincipal('w2')).toMatchObject({ active: true });

    await orch.shutdown();
  });
});
