import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../clock.js';
import { AgoraOrchestrator } from '../orchestrator.js';

function makeChief(workspaceId: string, rootDir: string): AgentPrincipal {
  return {
    workspaceId,
    agentId: 'chief',
    role: 'chief',
    projectId: null,
    generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: {
      projectRoots: [rootDir],
      writableRoots: [],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
    },
  };
}

describe('M1 Fault Regressions: Baseline + CE2 + Session Isolation + Fixed-Version Plan Approval', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-m1-core-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  function createFixture(onTurn?: ScriptedTurnHandler) {
    const clock = new ManualClock(1_760_000_000_000);
    const openCalls: Array<{
      hostSessionId: string;
      cwd: string;
      permissionMode: string;
      resumeNativeSessionId?: string;
      model?: string;
      effort?: string;
    }> = [];
    const closeCalls: string[] = [];
    const mock = new ScriptedMockAdapter({
      onTurn:
        onTurn ??
        (async ({ hostSessionId, turnId, emit }) => {
          clock.advance(1);
          emit({ type: 'message.final', hostSessionId, turnId, text: 'ok', timestamp: clock.now() });
        }),
    });
    const origOpen = mock.openSession.bind(mock);
    mock.openSession = async (input, signal) => {
      openCalls.push({
        hostSessionId: input.hostSessionId,
        cwd: input.cwd,
        permissionMode: input.permissionMode,
        ...(input.resumeNativeSessionId ? { resumeNativeSessionId: input.resumeNativeSessionId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
      });
      return origOpen(input, signal);
    };
    const origClose = mock.closeSession.bind(mock);
    mock.closeSession = async (hostSessionId) => {
      closeCalls.push(hostSessionId);
      return origClose(hostSessionId);
    };

    const config = parseAgoraConfig({});
    const dbPath = join(tempDir, 'state.sqlite');
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-m1',
      dbPath,
      worktreeBaseDir: join(tempDir, 'vault'),
      config,
      clock,
      providers: { 'scripted-mock': mock },
    });
    const chief = makeChief('ws-m1', tempDir);
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();

    const p1Dir = join(tempDir, 'p1');
    const pm1 = orch.topologyManager.createProject(chief, 'create-p1', {
      projectId: 'p1',
      name: 'Project 1',
      rootDir: p1Dir,
      engineKind: 'scripted-mock',
    }).pmPrincipal;
    const w1 = orch.topologyManager.createWorker(pm1, 'create-w1', {
      agentId: 'p1/w1',
      engineKind: 'scripted-mock',
    }).worker;
    const w2 = orch.topologyManager.createWorker(pm1, 'create-w2', {
      agentId: 'p1/w2',
      engineKind: 'scripted-mock',
    }).worker;
    const wave = orch.store.createWave({
      waveId: 'wave-m1',
      goal: 'M1 regression wave',
    });

    return { orch, clock, mock, chief, pm1, w1, w2, wave, p1Dir, dbPath, openCalls, closeCalls };
  }

  describe('1. Baseline Snapshot Artifact Integrity', () => {
    it('records v0.5.2 baseline snapshot with all 5 required quantitative metric dimensions', () => {
      const baselinePath = resolve(process.cwd(), 'docs/benchmarks/v052-baseline.json');
      const data = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
        git: { shortCommit: string };
        metrics: {
          sql: {
            buildWorkspaceSnapshot: { sqlCount: number; estimatedRowsVisited: number };
            evaluateWaveSummary: { sqlCount: number; estimatedRowsVisited: number };
            waveSchedulingReadCycle: { sqlCount: number; estimatedRowsVisited: number };
          };
          snapshot: { workspaceSnapshotBytes: number; remoteStateFrameBytes: number };
          paging: { eventsPage100: { p95Ms: number }; remoteHistoryPage100: { p95Ms: number } };
          mcpSchema: { weightedPerTurnAvgTokensBytesDiv4: number; profiles: Record<string, { schemaBytes: number }> };
          misinvocationAndRetry: {
            consultCatalogExposureMisalignment: { forbiddenAdvertisedToolRate: number };
            scriptedProbeSuite: { misinvocationRate: number; retryRate: number };
          };
        };
      };

      expect(data.git.shortCommit).toBe('2b90791');
      expect(data.metrics.sql.buildWorkspaceSnapshot.sqlCount).toBeGreaterThan(0);
      expect(data.metrics.sql.buildWorkspaceSnapshot.estimatedRowsVisited).toBeGreaterThan(0);
      expect(data.metrics.sql.evaluateWaveSummary.sqlCount).toBeGreaterThan(0);
      expect(data.metrics.sql.waveSchedulingReadCycle.estimatedRowsVisited).toBeGreaterThan(0);
      expect(data.metrics.snapshot.workspaceSnapshotBytes).toBeGreaterThan(0);
      expect(data.metrics.snapshot.remoteStateFrameBytes).toBeGreaterThan(0);
      expect(data.metrics.paging.eventsPage100.p95Ms).toBeGreaterThanOrEqual(0);
      expect(data.metrics.paging.remoteHistoryPage100.p95Ms).toBeGreaterThanOrEqual(0);
      expect(data.metrics.mcpSchema.weightedPerTurnAvgTokensBytesDiv4).toBeGreaterThan(0);
      expect(data.metrics.mcpSchema.profiles.chief_normal?.schemaBytes).toBeGreaterThan(0);
      expect(data.metrics.misinvocationAndRetry.consultCatalogExposureMisalignment.forbiddenAdvertisedToolRate).toBeGreaterThan(0);
      expect(data.metrics.misinvocationAndRetry.scriptedProbeSuite.misinvocationRate).toBeGreaterThan(0);
      expect(data.metrics.misinvocationAndRetry.scriptedProbeSuite.retryRate).toBeGreaterThan(0);
    });
  });

  describe('3. Session Isolation: No Cross-Task Hot Reuse & No __review__ Cold Resume Sharing', () => {
    it('closes and reopens a fresh session instead of hot-reusing across different tasks in the same cwd', async () => {
      const { orch, pm1, w1, wave, openCalls, closeCalls } = createFixture();
      try {
        const tA = orch.store.createTask({
          taskId: 'task-iso-a',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Task A',
          assignee: w1.agentId,
          acceptor: pm1.agentId,
          acceptanceCriteria: 'A',
        });
        const tB = orch.store.createTask({
          taskId: 'task-iso-b',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Task B',
          assignee: w1.agentId,
          acceptor: pm1.agentId,
          acceptanceCriteria: 'B',
        });

        await orch.dispatchTaskAttempt(tA.taskId, { prompt: 'work on A' });
        await orch.dispatchTaskAttempt(tB.taskId, { prompt: 'work on B' });

        // Must NOT hot-reuse task-A's live session for task-B!
        expect(openCalls).toHaveLength(2);
        expect(closeCalls).toContain('ws-m1:p1/w1');
        expect(openCalls[1]?.resumeNativeSessionId).toBeUndefined();

        const saved = orch.store.getSessionCheckpoint('ws-m1:p1/w1');
        orch.store.updateTask(tA.taskId,{status:'ready'});
        await orch.dispatchTaskAttempt(tA.taskId, { prompt: 'return to A' });
        expect(openCalls[2]?.resumeNativeSessionId).toBeTruthy();
        expect(openCalls[2]?.resumeNativeSessionId).not.toBe(saved?.nativeSessionId);
        orch.store.clearSessionCheckpoint('ws-m1:p1/w1');
        orch.store.updateTask(tB.taskId,{status:'ready'});
        await orch.dispatchTaskAttempt(tB.taskId, { prompt: 'after reset' });
        expect(openCalls[3]?.resumeNativeSessionId).toBeUndefined();
      } finally {
        await orch.shutdown();
      }
    });

    it('isolates sessions when scope/policy changes and still resumes identical task continuation', async () => {
      const { orch, pm1, w1, wave, clock, openCalls } = createFixture();
      try {
        const task = orch.store.createTask({
          taskId: 'task-iso-same',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Resumable task',
          assignee: w1.agentId,
          acceptor: pm1.agentId,
          acceptanceCriteria: 'ok',
        });

        // Turn 1
        await orch.dispatchTaskAttempt(task.taskId, { prompt: 'step 1' });
        expect(openCalls).toHaveLength(1);

        // Hibernate worker, then continue SAME task with SAME scope/policy -> MUST cold-resume!
        clock.advance(400_000);
        await orch.hibernateIdleWorkers(clock.now(), 60_000);
        orch.store.updateTask(task.taskId, { status: 'ready' });
        await orch.dispatchTaskAttempt(task.taskId, { prompt: 'step 2' });
        expect(openCalls).toHaveLength(2);
        expect(openCalls[1]?.resumeNativeSessionId).toBeTruthy();

        // Hibernate again, then change policy dimension (org.frozen includes p1) -> MUST NOT cold-resume!
        clock.advance(400_000);
        await orch.hibernateIdleWorkers(clock.now(), 60_000);
        orch.store.setSetting('org.frozen', ['p1']);
        orch.store.updateTask(task.taskId, { status: 'ready' });
        await orch.dispatchTaskAttempt(task.taskId, { prompt: 'step 3 frozen' });
        expect(openCalls).toHaveLength(3);
        expect(openCalls[2]?.resumeNativeSessionId).toBeUndefined();
      } finally {
        await orch.shutdown();
      }
    });
  });
});
