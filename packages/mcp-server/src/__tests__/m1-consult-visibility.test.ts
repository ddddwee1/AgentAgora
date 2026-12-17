import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, PolicyForbiddenError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';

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

describe('M1 MCP Fault Regressions: Consult Minimal Visibility & CE2 Boundary Enforcement', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-m1-mcp-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('restricts consult reviewer agora_context to ONLY the current review task (no sibling project task metadata leak)', async () => {
    const clock = new ManualClock(1_760_000_000_000);
    let capturedContext: {
      activeExecution: { taskId: string; attemptId: string } | null;
      tasks: Array<{ taskId: string; title?: string; assignee?: string; acceptor?: string }>;
    } | null = null;
    let crossTaskSubmitError: unknown = null;
    let boardReadError: unknown = null;

    let router!: RoleScopedMcpRouter;
    let auth!: AgentTokenAuthority;
    let secretTaskId = '';

    const mock = new ScriptedMockAdapter({
      onTurn: async ({ hostSessionId, turnId, emit }) => {
        if (hostSessionId.endsWith(':p1/critic')) {
          const critic = orch.store.getPrincipal('p1/critic')!;
          const criticTok = auth.issue(critic);
          const catalog = router.listToolsForToken(criticTok);
          expect(catalog.map(t => t.name)).toEqual(['agora_context']);
          expect(catalog[0]?.inputSchema.properties).toEqual({});
          expect(()=>router.callTool(criticTok,'agora_context',{evidenceRef:'other'})).toThrow(PolicyForbiddenError);
          expect(JSON.stringify(catalog)).not.toContain('delegate');
          capturedContext = router.callTool(criticTok, 'agora_context', {}) as typeof capturedContext;
          try {
            router.callTool(criticTok, 'agora_board', { action: 'read', scopeId: 'project:p1' });
          } catch (err) {
            boardReadError = err;
          }
          try {
            router.callTool(criticTok, 'agora_handoff', {
              action: 'submit_artifact',
              commandId: 'bad-cross-submit',
              taskId: secretTaskId,
              versionRef: 'hijack',
            });
          } catch (err) {
            crossTaskSubmitError = err;
          }
        }
        emit({ type: 'message.final', hostSessionId, turnId, text: 'reviewed', timestamp: clock.now() });
      },
    });

    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-m1-mcp',
      dbPath: join(tempDir, 'state.sqlite'),
      clock,
      providers: { 'scripted-mock': mock },
    });

    try {
      const chief = makeChief('ws-m1-mcp', tempDir);
      orch.registerAgent(chief, { engineKind: 'scripted-mock' });
      orch.boot();

      const pm1 = orch.topologyManager.createProject(chief, 'create-p1', {
        projectId: 'p1',
        name: 'Project 1',
        rootDir: join(tempDir, 'p1'),
        engineKind: 'scripted-mock',
      }).pmPrincipal;
      const w1 = orch.topologyManager.createWorker(pm1, 'create-w1', {
        agentId: 'p1/w1',
        engineKind: 'scripted-mock',
      }).worker;

      const wave = orch.store.createWave({
        waveId: 'wave-consult-vis',
        goal: 'Test consult visibility',
      });

      // Create unrelated sensitive project tasks in the same project p1!
      const secret1 = orch.store.createTask({
        taskId: 'task-secret-payroll',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'CONFIDENTIAL: Rotate prod KMS keys',
        assignee: w1.agentId,
        acceptor: pm1.agentId,
        acceptanceCriteria: 'Private criteria',
      });
      secretTaskId = secret1.taskId;
      orch.store.createTask({
        taskId: 'task-secret-incident',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'CONFIDENTIAL: Security incident mitigation',
        assignee: pm1.agentId,
        acceptor: chief.agentId,
        acceptanceCriteria: 'Private criteria 2',
      });

      orch.store.upsertBoardItem({
        scopeId: 'council',
        itemId: 'public-plan',
        content: { plan: 'safe to review' },
        updatedBy: 'agent:chief',
      });

      auth = new AgentTokenAuthority('m1-mcp-secret-key-01');
      router = new RoleScopedMcpRouter(orch, auth);
      const chiefTok = auth.issue(chief);

      // Chief invites consult reviewer p1/critic
      const consulted = router.callTool(chiefTok, 'agora_handoff', {
        action: 'consult',
        commandId: 'cmd-consult-vis',
        waveId: wave.waveId,
        projectId: 'p1',
        title: 'Independent plan audit',
        reviewerWorkerId: 'critic',
        itemId: 'public-plan',
      }) as { task: { taskId: string } };

      await orch.dispatchTaskAttempt(consulted.task.taskId, { prompt: 'review plan' });

      expect(capturedContext).toBeTruthy();
      expect(capturedContext!.activeExecution?.taskId).toBe(consulted.task.taskId);
      // MUST return ONLY the current consult review task; ZERO sibling project tasks!
      expect(capturedContext!.tasks.map((t) => t.taskId)).toEqual([consulted.task.taskId]);
      expect(JSON.stringify(capturedContext)).not.toContain('task-secret-payroll');
      expect(JSON.stringify(capturedContext)).not.toContain('task-secret-incident');
      expect(JSON.stringify(capturedContext)).not.toContain('CONFIDENTIAL');
      expect(boardReadError).toBeInstanceOf(PolicyForbiddenError);
      expect(crossTaskSubmitError).toBeInstanceOf(PolicyForbiddenError);

      // Also verify idle consult-only worker cannot enumerate sibling tasks via agora_context!
      const critic = orch.store.getPrincipal('p1/critic')!;
      const idleCtx = router.callTool(auth.issue(critic), 'agora_context', {}) as {
        tasks: Array<{ taskId: string }>;
      };
      expect(idleCtx.tasks.map((t) => t.taskId)).toEqual([consulted.task.taskId]);
      expect(JSON.stringify(idleCtx)).not.toContain('task-secret-payroll');
    } finally {
      await orch.shutdown();
    }
  });

  it('forbids delegating a self-accepted task and forbids Chief from bypassing designated acceptor via MCP', async () => {
    const clock = new ManualClock(1_760_000_000_000);
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-m1-mcp-ce2',
      dbPath: join(tempDir, 'state.sqlite'),
      clock,
      providers: { 'scripted-mock': mock },
    });

    try {
      const chief = makeChief('ws-m1-mcp-ce2', tempDir);
      orch.registerAgent(chief, { engineKind: 'scripted-mock' });
      orch.boot();

      const pm1 = orch.topologyManager.createProject(chief, 'create-p1', {
        projectId: 'p1',
        name: 'Project 1',
        rootDir: join(tempDir, 'p1'),
        engineKind: 'scripted-mock',
      }).pmPrincipal;
      const w1 = orch.topologyManager.createWorker(pm1, 'create-w1', {
        agentId: 'p1/w1',
        engineKind: 'scripted-mock',
      }).worker;
      const wave = orch.store.createWave({
        waveId: 'wave-mcp-ce2',
        goal: 'CE2 MCP boundary',
      });

      const auth = new AgentTokenAuthority('m1-mcp-ce2-secret');
      const router = new RoleScopedMcpRouter(orch, auth);
      const chiefTok = auth.issue(chief);
      const pmTok = auth.issue(pm1);
      const w1Tok = auth.issue(w1);

      // PM cannot delegate a task where worker is its own acceptor!
      expect(() =>
        router.callTool(pmTok, 'agora_handoff', {
          action: 'delegate',
          commandId: 'cmd-self-acc',
          waveId: wave.waveId,
          projectId: 'p1',
          assignee: w1.agentId,
          acceptor: w1.agentId,
          title: 'Illegal self-accepted task',
        }),
      ).toThrow(PolicyForbiddenError);

      // Delegate normally (assignee=p1/w1, acceptor=p1/pm)
      const delegated = router.callTool(pmTok, 'agora_handoff', {
        action: 'delegate',
        commandId: 'cmd-normal-del',
        waveId: wave.waveId,
        projectId: 'p1',
        assignee: w1.agentId,
        title: 'Normal task',
      }) as { task: { taskId: string } };
      const run = await orch.dispatchTaskAttempt(delegated.task.taskId, { prompt: 'do' });
      const sub = router.callTool(w1Tok, 'agora_handoff', {
        action: 'submit_artifact',
        commandId: 'cmd-sub',
        taskId: delegated.task.taskId,
        attemptId: run.attempt.attemptId,
        kind: 'report',
        versionRef: 'v1',
        checksPassed: true,
      }) as { artifact: { artifactId: string } };

      // Chief cannot bypass designated acceptor p1/pm via MCP review_artifact!
      expect(() =>
        router.callTool(chiefTok, 'agora_handoff', {
          action: 'review_artifact',
          commandId: 'cmd-chief-bypass',
          artifactId: sub.artifact.artifactId,
          verdict: 'accepted',
        }),
      ).toThrow(PolicyForbiddenError);
    } finally {
      await orch.shutdown();
    }
  });
});
