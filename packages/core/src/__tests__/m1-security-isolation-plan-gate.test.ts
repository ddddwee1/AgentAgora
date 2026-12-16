import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { parseAgoraConfig, type AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../clock.js';
import { AgoraCoreError, AlreadyDecidedError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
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
      vaultBaseDir: join(tempDir, 'vault'),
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
      budget: config.runtime.waveBudget,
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

  describe('2. CE2 Unconditional No-Self-Review & Strict Designated Acceptor', () => {
    it('forbids Chief from bypassing a task designated acceptor (PM)', async () => {
      const { orch, chief, pm1, w1, wave } = createFixture();
      try {
        const task = orch.store.createTask({
          taskId: 'task-ce2-bypass',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Worker task accepted by PM',
          assignee: w1.agentId,
          acceptor: pm1.agentId,
          acceptanceCriteria: 'PM must review',
        });
        const run = await orch.dispatchTaskAttempt(task.taskId, { prompt: 'do work' });
        const { artifact } = orch.submitArtifact(w1, 'sub-bypass', {
          taskId: task.taskId,
          attemptId: run.attempt.attemptId,
          kind: 'report',
          versionRef: 'v1',
          checksPassed: true,
        });

        // Chief MUST NOT bypass designated acceptor p1/pm!
        expect(() =>
          orch.reviewArtifact(chief, 'chief-bypass-accept', {
            artifactId: artifact.artifactId,
            verdict: 'accepted',
          }),
        ).toThrow(PolicyForbiddenError);
        expect(orch.store.getArtifact(artifact.artifactId)?.verdict).toBe('pending');

        // Designated acceptor p1/pm succeeds cleanly.
        const reviewed = orch.reviewArtifact(pm1, 'pm-accept', {
          artifactId: artifact.artifactId,
          verdict: 'accepted',
        });
        expect(reviewed.artifact.verdict).toBe('accepted');
        expect(reviewed.taskStatus).toBe('succeeded');
      } finally {
        await orch.shutdown();
      }
    });

    it('unconditionally forbids self-review for Chief, Worker, and PM roles (author/executor/submitter)', async () => {
      const { orch, chief, pm1, w1, w2, wave } = createFixture();
      try {
        // Case A: Chief as both assignee and acceptor -> MUST NOT self-review!
        const chiefTask = orch.store.createTask({
          taskId: 'task-ce2-chief-self',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Chief self task',
          assignee: chief.agentId,
          acceptor: chief.agentId,
          acceptanceCriteria: 'ok',
          readOnly: true,
        });
        const chiefRun = await orch.dispatchTaskAttempt(chiefTask.taskId, { prompt: 'chief work' });
        const chiefArt = orch.submitArtifact(chief, 'sub-chief-self', {
          taskId: chiefTask.taskId,
          attemptId: chiefRun.attempt.attemptId,
          kind: 'report',
          versionRef: 'chief-v1',
          checksPassed: true,
        }).artifact;
        expect(() =>
          orch.reviewArtifact(chief, 'rev-chief-self', {
            artifactId: chiefArt.artifactId,
            verdict: 'accepted',
          }),
        ).toThrow(PolicyForbiddenError);

        // Case B: Worker as both assignee and acceptor -> MUST NOT self-review!
        const workerSelfTask = orch.store.createTask({
          taskId: 'task-ce2-worker-self',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Worker self task',
          assignee: w1.agentId,
          acceptor: w1.agentId,
          acceptanceCriteria: 'ok',
        });
        const wRun = await orch.dispatchTaskAttempt(workerSelfTask.taskId, { prompt: 'worker work' });
        const wArt = orch.submitArtifact(w1, 'sub-w-self', {
          taskId: workerSelfTask.taskId,
          attemptId: wRun.attempt.attemptId,
          kind: 'report',
          versionRef: 'w-v1',
          checksPassed: true,
        }).artifact;
        expect(() =>
          orch.reviewArtifact(w1, 'rev-w-self', {
            artifactId: wArt.artifactId,
            verdict: 'accepted',
          }),
        ).toThrow(PolicyForbiddenError);

        // Case C: Actual executor/submitter reassigned away from task.assignee, yet set as acceptor -> STILL FORBIDDEN!
        const reassignedTask = orch.store.createTask({
          taskId: 'task-ce2-executor-reassigned',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'Reassigned after execution',
          assignee: w1.agentId,
          acceptor: w1.agentId,
          acceptanceCriteria: 'ok',
        });
        const execRun = await orch.dispatchTaskAttempt(reassignedTask.taskId, { prompt: 'exec by w1' });
        const execArt = orch.submitArtifact(w1, 'sub-exec-w1', {
          taskId: reassignedTask.taskId,
          attemptId: execRun.attempt.attemptId,
          kind: 'report',
          versionRef: 'exec-v1',
          checksPassed: true,
        }).artifact;
        // Reassign task.assignee to w2 while w1 remains producingAttempt.executorAgentId & submitter & acceptor!
        orch.store.updateTask(reassignedTask.taskId, { assignee: w2.agentId });
        expect(() =>
          orch.reviewArtifact(w1, 'rev-exec-self', {
            artifactId: execArt.artifactId,
            verdict: 'accepted',
          }),
        ).toThrow(PolicyForbiddenError);

        // Case D: PM self-review remains forbidden even if acceptor === pm1
        const pmSelfTask = orch.store.createTask({
          taskId: 'task-ce2-pm-self',
          waveId: wave.waveId,
          projectId: 'p1',
          title: 'PM self task',
          assignee: pm1.agentId,
          acceptor: pm1.agentId,
          acceptanceCriteria: 'ok',
        });
        const pmAtt = orch.store.createAttempt({
          taskId: pmSelfTask.taskId,
          taskRevision: 1,
          executorAgentId: pm1.agentId,
          turnId: 'turn-pm-self',
        });
        orch.store.updateAttemptStatus(pmAtt.attemptId, 'succeeded');
        orch.store.updateTask(pmSelfTask.taskId, { status: 'awaiting_review' });
        const pmArt = orch.submitArtifact(pm1, 'sub-pm-self', {
          taskId: pmSelfTask.taskId,
          attemptId: pmAtt.attemptId,
          kind: 'report',
          versionRef: 'pm-v1',
          checksPassed: true,
        }).artifact;
        expect(() =>
          orch.reviewArtifact(pm1, 'rev-pm-self', {
            artifactId: pmArt.artifactId,
            verdict: 'accepted',
          }),
        ).toThrow(PolicyForbiddenError);
      } finally {
        await orch.shutdown();
      }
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
        await orch.dispatchTaskAttempt(tA.taskId, { prompt: 'return to A' });
        expect(openCalls[2]?.resumeNativeSessionId).toBeTruthy();
        expect(openCalls[2]?.resumeNativeSessionId).not.toBe(saved?.nativeSessionId);
        orch.store.clearSessionCheckpoint('ws-m1:p1/w1');
        await orch.dispatchTaskAttempt(tB.taskId, { prompt: 'after reset' });
        expect(openCalls[3]?.resumeNativeSessionId).toBeUndefined();
      } finally {
        await orch.shutdown();
      }
    });

    it('eliminates __review__ sharing for both hot reuse and cold resume across distinct artifact reviews', async () => {
      const { orch, chief, pm1, clock, dbPath, mock, openCalls } = createFixture();
      let orchClosed = false;
      try {
        // Hot reuse test: PM reviews art-1 then art-2 -> MUST open distinct sessions!
        await orch.dispatchCoordinationTurn(pm1.agentId, {
          waveId: 'wave-m1',
          prompt: '[COORD:REVIEW_ARTIFACT] artifactId=art-111 taskId=task-1 versionRef=v1 checksPassed=true kind=report',
        });
        const cp1 = orch.store.getSessionCheckpoint('ws-m1:p1/pm');
        expect(cp1?.lastTaskId).not.toBe('__review__');

        await orch.dispatchCoordinationTurn(pm1.agentId, {
          waveId: 'wave-m1',
          prompt: '[COORD:REVIEW_ARTIFACT] artifactId=art-222 taskId=task-2 versionRef=v2 checksPassed=true kind=report',
        });
        expect(openCalls).toHaveLength(2);
        expect(openCalls[1]?.resumeNativeSessionId).toBeUndefined();

        // Cold resume test: Restart orchestrator on same SQLite DB, then review art-3 -> MUST NOT cold-resume art-2!
        await orch.shutdown();
        orchClosed = true;
        const orch2 = new AgoraOrchestrator({
          workspaceId: 'ws-m1',
          dbPath,
          vaultBaseDir: join(tempDir, 'vault'),
          config: parseAgoraConfig({}),
          clock,
          providers: { 'scripted-mock': mock },
        });
        orch2.registerAgent(chief, { engineKind: 'scripted-mock' });
        orch2.registerAgent(pm1, { engineKind: 'scripted-mock' });
        orch2.boot();
        let orch2Closed = false;
        try {
          await orch2.dispatchCoordinationTurn(pm1.agentId, {
            waveId: 'wave-m1',
            prompt: '[COORD:REVIEW_ARTIFACT] artifactId=art-333 taskId=task-3 versionRef=v3 checksPassed=true kind=report',
          });
          expect(openCalls).toHaveLength(3);
          expect(openCalls[2]?.resumeNativeSessionId).toBeUndefined();

          // Legacy '__review__' checkpoint in DB must fail-closed across restart (never cold-resumed)
          await orch2.shutdown();
          orch2Closed = true;
          const orch3 = new AgoraOrchestrator({
            workspaceId: 'ws-m1',
            dbPath,
            vaultBaseDir: join(tempDir, 'vault'),
            config: parseAgoraConfig({}),
            clock,
            providers: { 'scripted-mock': mock },
          });
          orch3.registerAgent(chief, { engineKind: 'scripted-mock' });
          orch3.registerAgent(pm1, { engineKind: 'scripted-mock' });
          orch3.boot();
          try {
            orch3.store.upsertSessionCheckpoint({
              hostSessionId: 'ws-m1:p1/pm',
              agentId: pm1.agentId,
              engineKind: 'scripted-mock',
              nativeSessionId: 'legacy-review-session',
              principalGeneration: pm1.generation,
              lastTaskId: '__review__',
              cwd: openCalls[0]!.cwd,
            });
            await orch3.dispatchCoordinationTurn(pm1.agentId, {
              waveId: 'wave-m1',
              prompt: '[COORD:REVIEW_ARTIFACT] artifactId=art-444 taskId=task-4 versionRef=v4 checksPassed=true kind=report',
            });
            expect(openCalls).toHaveLength(4);
            expect(openCalls[3]?.resumeNativeSessionId).toBeUndefined();
          } finally {
            await orch3.shutdown();
          }
        } finally {
          if (!orch2Closed) await orch2.shutdown();
        }
      } finally {
        if (!orchClosed) await orch.shutdown();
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

  describe('4. Fixed-Version Plan Approval Gate (/plan-exec)', () => {
    it('does NOT activate approval before independent plan acceptance and binds real (artifactId, revision, versionRef, contentHash)', async () => {
      const { orch, pm1, w1, wave } = createFixture();
      try {
        const pe = orch.presetService.launch(pm1, 'cmd-pe-timing', {
          kind: 'plan-exec',
          waveId: wave.waveId,
          projectId: 'p1',
          goal: 'Design schema migration',
          plannerAgentId: w1.agentId,
          executorWorkerId: 'p1/w2',
          requireHumanPlanApproval: true,
        });
        const [planTask, execTask] = pe.createdTasks;

        // Before plan acceptance: NO approval row exists yet, cannot approve prematurely!
        expect(orch.store.listApprovals({ decisionState: 'pending' })).toHaveLength(0);
        if (pe.approvalId) {
          expect(orch.store.getApproval(pe.approvalId)).toBeNull();
          await expect(
            orch.decideApproval('user:op', 'cmd-premature', {
              approvalId: pe.approvalId,
              decision: 'allow_once',
            }),
          ).rejects.toThrow(EntityNotFoundError);
        }

        // Rev 1 submitted, NOT accepted yet -> still no pending plan-gate approval!
        const r1 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v1' });
        const art1 = orch.submitArtifact(w1, 'sub-plan-v1', {
          taskId: planTask!.taskId,
          attemptId: r1.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v1',
          evidence: 'Draft v1 with gap',
          checksPassed: true,
        }).artifact;
        expect(orch.store.listApprovals({ decisionState: 'pending' })).toHaveLength(0);

        // Independent acceptor rejects rev 1 -> still NO pending approval!
        orch.reviewArtifact(pm1, 'rej-plan-v1', {
          artifactId: art1.artifactId,
          verdict: 'rejected',
          note: 'Needs rollback plan',
        });
        expect(orch.store.listApprovals({ decisionState: 'pending' })).toHaveLength(0);

        // Rev 2 submitted and independently accepted -> NOW plan approval gate activates!
        const r2 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v2' });
        const art2 = orch.submitArtifact(w1, 'sub-plan-v2', {
          taskId: planTask!.taskId,
          attemptId: r2.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v2',
          evidence: 'Complete v2 plan with rollback',
          checksPassed: true,
        }).artifact;
        orch.reviewArtifact(pm1, 'acc-plan-v2', {
          artifactId: art2.artifactId,
          verdict: 'accepted',
        });

        const pendingApprovals = orch.store.listApprovals({ decisionState: 'pending' });
        expect(pendingApprovals).toHaveLength(1);
        const activeApr = pendingApprovals[0]!;
        // Must NEVER use taskId as snapshot hash; must bind real SHA-256 contentHash + immutable version fields!
        expect(activeApr.assetRef?.candidateSnapshotHash).not.toBe(planTask!.taskId);
        expect(activeApr.assetRef?.candidateSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
        expect(activeApr.assetRef).toMatchObject({
          artifactId: art2.artifactId,
          revision: 2,
          versionRef: 'plan-v2',
          contentHash: activeApr.assetRef?.candidateSnapshotHash,
        });

        // Wave summary now returns awaiting_human with exit code 2!
        const summary = orch.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.exitCode).toBe(2);
        expect(summary.pendingHumanInputs).toEqual([activeApr.approvalId]);
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('waiting_dependency');
      } finally {
        await orch.shutdown();
      }
    });

    it('invalidates stale approval ticket when plan is revised while pending and forbids old ticket from approving new version', async () => {
      const { orch, pm1, w1, wave } = createFixture();
      try {
        const pe = orch.presetService.launch(pm1, 'cmd-pe-rev-pending', {
          kind: 'plan-exec',
          waveId: wave.waveId,
          projectId: 'p1',
          goal: 'Plan revision while pending',
          plannerAgentId: w1.agentId,
          executorWorkerId: 'p1/w2',
          requireHumanPlanApproval: true,
        });
        const [planTask, execTask] = pe.createdTasks;

        // Rev 1 accepted -> ticket #1 activated
        const r1 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v1' });
        const art1 = orch.submitArtifact(w1, 'sub-rp-v1', {
          taskId: planTask!.taskId,
          attemptId: r1.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v1',
          evidence: 'Version 1 body',
          checksPassed: true,
        }).artifact;
        orch.reviewArtifact(pm1, 'acc-rp-v1', { artifactId: art1.artifactId, verdict: 'accepted' });

        const ticket1 = orch.store.listApprovals({ decisionState: 'pending' })[0]!;
        expect(ticket1).toBeTruthy();

        // Revise plan task to rev 2 while ticket #1 is still pending!
        orch.store.updateTask(planTask!.taskId, { status: 'ready', bumpRevision: true });

        // Ticket #1 MUST be invalidated immediately!
        expect(orch.store.getApproval(ticket1.approvalId)?.decisionState).toBe('expired');
        await expect(
          orch.decideApproval('user:op', 'cmd-use-stale-ticket1', {
            approvalId: ticket1.approvalId,
            decision: 'allow_once',
          }),
        ).rejects.toThrow(AlreadyDecidedError);
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('waiting_dependency');

        // Rev 2 accepted -> BRAND NEW ticket #2 bound to rev 2!
        const r2 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v2' });
        const art2 = orch.submitArtifact(w1, 'sub-rp-v2', {
          taskId: planTask!.taskId,
          attemptId: r2.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v2',
          evidence: 'Version 2 revised body',
          checksPassed: true,
        }).artifact;
        orch.reviewArtifact(pm1, 'acc-rp-v2', { artifactId: art2.artifactId, verdict: 'accepted' });

        const pendingAfterRev2 = orch.store.listApprovals({ decisionState: 'pending' });
        expect(pendingAfterRev2).toHaveLength(1);
        const ticket2 = pendingAfterRev2[0]!;
        expect(ticket2.approvalId).not.toBe(ticket1.approvalId);
        expect(ticket2.assetRef?.contentHash).not.toBe(ticket1.assetRef?.contentHash);
        expect(ticket2.assetRef).toMatchObject({
          artifactId: art2.artifactId,
          revision: 2,
          versionRef: 'plan-v2',
        });

        // Approving ticket #2 unblocks execTask ONCE!
        await orch.decideApproval('user:op', 'cmd-approve-ticket2', {
          approvalId: ticket2.approvalId,
          decision: 'allow_once',
        });
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('ready');
        expect(orch.store.listResumeIntents('queued').filter((r) => r.taskId === execTask!.taskId)).toHaveLength(1);
      } finally {
        await orch.shutdown();
      }
    });

    it('cancels queued resume_intents and re-gates execTask when plan is revised AFTER rev 1 approval', async () => {
      const { orch, pm1, w1, wave } = createFixture();
      try {
        const pe = orch.presetService.launch(pm1, 'cmd-pe-rev-after', {
          kind: 'plan-exec',
          waveId: wave.waveId,
          projectId: 'p1',
          goal: 'Plan revision after approval before exec',
          plannerAgentId: w1.agentId,
          executorWorkerId: 'p1/w2',
          requireHumanPlanApproval: true,
        });
        const [planTask, execTask] = pe.createdTasks;

        // Rev 1 accepted & approved -> execTask ready with 1 queued resume_intent
        const r1 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v1' });
        const art1 = orch.submitArtifact(w1, 'sub-ra-v1', {
          taskId: planTask!.taskId,
          attemptId: r1.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v1',
          evidence: 'Initial approved plan',
          checksPassed: true,
        }).artifact;
        orch.reviewArtifact(pm1, 'acc-ra-v1', { artifactId: art1.artifactId, verdict: 'accepted' });
        const ticket1 = orch.store.listApprovals({ decisionState: 'pending' })[0]!;
        await orch.decideApproval('user:op', 'cmd-ok-ra-1', {
          approvalId: ticket1.approvalId,
          decision: 'allow_once',
        });
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('ready');
        const ri1 = orch.store.listResumeIntents('queued').filter((r) => r.taskId === execTask!.taskId);
        expect(ri1).toHaveLength(1);

        // Plan is revised to rev 2 BEFORE execTask runs -> old resume_intent MUST be cancelled & execTask re-gated!
        orch.store.updateTask(planTask!.taskId, { status: 'ready', bumpRevision: true });
        expect(orch.store.getResumeIntent(ri1[0]!.intentId)?.status).toBe('cancelled');
        expect(orch.store.listResumeIntents('queued').filter((r) => r.taskId === execTask!.taskId)).toHaveLength(0);
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('waiting_dependency');

        // Rev 2 accepted -> new ticket #2 required before execTask can wake again
        const r2 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v2' });
        const art2 = orch.submitArtifact(w1, 'sub-ra-v2', {
          taskId: planTask!.taskId,
          attemptId: r2.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v2',
          evidence: 'Revised plan v2',
          checksPassed: true,
        }).artifact;
        orch.reviewArtifact(pm1, 'acc-ra-v2', { artifactId: art2.artifactId, verdict: 'accepted' });
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('waiting_dependency');
        const summary = orch.budgetTracker.evaluateWaveSummary(wave.waveId);
        expect(summary.status).toBe('awaiting_human');
        expect(summary.exitCode).toBe(2);

        const ticket2 = orch.store.listApprovals({ decisionState: 'pending' })[0]!;
        expect(ticket2.approvalId).not.toBe(ticket1.approvalId);
        await orch.decideApproval('user:op', 'cmd-ok-ra-2', {
          approvalId: ticket2.approvalId,
          decision: 'allow_once',
        });
        expect(orch.store.getTask(execTask!.taskId)?.status).toBe('ready');
        const queuedNow = orch.store.listResumeIntents('queued').filter((r) => r.taskId === execTask!.taskId);
        expect(queuedNow).toHaveLength(1);
        expect(queuedNow[0]!.intentId).not.toBe(ri1[0]!.intentId);
      } finally {
        await orch.shutdown();
      }
    });

    it('rejects deciding a manually-tampered stale plan-gate approval whose bound artifact no longer matches', async () => {
      const { orch, pm1, w1, wave } = createFixture();
      try {
        const pe = orch.presetService.launch(pm1, 'cmd-pe-tamper', {
          kind: 'plan-exec',
          waveId: wave.waveId,
          projectId: 'p1',
          goal: 'Tamper check',
          plannerAgentId: w1.agentId,
          executorWorkerId: 'p1/w2',
          requireHumanPlanApproval: true,
        });
        const [planTask] = pe.createdTasks;
        const r1 = await orch.dispatchTaskAttempt(planTask!.taskId, { prompt: 'plan v1' });
        const art1 = orch.submitArtifact(w1, 'sub-t-v1', {
          taskId: planTask!.taskId,
          attemptId: r1.attempt.attemptId,
          kind: 'report',
          versionRef: 'plan-v1',
          evidence: 'v1',
          checksPassed: true,
        }).artifact;
        orch.reviewArtifact(pm1, 'acc-t-v1', { artifactId: art1.artifactId, verdict: 'accepted' });
        const ticket1 = orch.store.listApprovals({ decisionState: 'pending' })[0]!;

        // Simulate a forged/orphan plan-gate approval referencing the same requestId but wrong hash
        const forged = orch.approvalHub.recordAssetPromotionApproval({
          assetRef: {
            assetType: 'knowledge',
            assetId: ticket1.assetRef!.assetId,
            candidateSnapshotHash: planTask!.taskId, // old vulnerable pattern
            targetScope: 'project:p1',
          },
          summary: 'Forged plan gate',
        });
        await expect(
          orch.decideApproval('user:op', 'cmd-forged', {
            approvalId: forged.approvalId,
            decision: 'allow_once',
          }),
        ).rejects.toThrow(AgoraCoreError);
      } finally {
        await orch.shutdown();
      }
    });
  });
});
