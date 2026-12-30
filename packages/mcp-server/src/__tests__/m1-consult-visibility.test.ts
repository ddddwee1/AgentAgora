import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock, PolicyForbiddenError } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';

describe('a reviewer', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-m1-mcp-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('sees only its own review task, whatever else the goal holds', async () => {
    const clock = new ManualClock(1_760_000_000_000);
    const workspaceId = 'ws-m1-mcp';
    let capturedContext: {
      activeExecution: { taskId: string; attemptId: string } | null;
      tasks: Array<{ taskId: string; title?: string; assignee?: string }>;
    } | null = null;
    let boardReadError: unknown = null;
    let delegateError: unknown = null;
    let reviewTaskIds: string[] = [];
    const auth = new AgentTokenAuthority('m1-mcp-secret-key-01');
    let router!: RoleScopedMcpRouter;

    const mock = new ScriptedMockAdapter({
      onTurn: async ({ hostSessionId, turnId, emit, prompt }) => {
        if (hostSessionId.endsWith(':chief') && prompt.startsWith('[CHAT]')) {
          const chiefTok = auth.issue(orch.store.getPrincipal('chief')!);
          reviewTaskIds = (router.callTool(chiefTok, 'agora_collaborate', {
            action: 'review', commandId: 'cmd-consult-vis', text: 'Independent plan audit', agent: 'critic',
          }) as { taskIds: string[] }).taskIds;
        }
        if (hostSessionId.endsWith(':main/critic')) {
          const criticTok = auth.issue(orch.store.getPrincipal('main/critic')!);
          const catalog = router.listToolsForToken(criticTok);
          expect(catalog.map(t => t.name)).toEqual(['agora_context','agora_collaborate']);
          expect(catalog[0]?.inputSchema.properties).toEqual({});
          expect(() => router.callTool(criticTok, 'agora_context', { evidenceRef: 'other' })).toThrow(PolicyForbiddenError);
          capturedContext = router.callTool(criticTok, 'agora_context', {}) as typeof capturedContext;
          try { router.callTool(criticTok, 'agora_board', { action: 'read', scopeId: 'project:main' }); }
          catch (err) { boardReadError = err; }
          try { router.callTool(criticTok, 'agora_collaborate', { action: 'delegate', commandId: 'bad', agent: 'main/w1', text: 'take over' }); }
          catch (err) { delegateError = err; }
        }
        emit({ type: 'message.final', hostSessionId, turnId, text: 'reviewed', timestamp: clock.now() });
      },
    });

    const orch = new AgoraOrchestrator({ workspaceId, dbPath: join(tempDir, 'state.sqlite'), clock, providers: { 'scripted-mock': mock } });
    try {
      const chief: AgentPrincipal = { workspaceId, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
        allowedScopes: ['root', 'council'], fileScope: { projectRoots: [tempDir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
      orch.registerAgent(chief, { engineKind: 'scripted-mock' });
      orch.boot();
      orch.store.upsertProject({ projectId: 'main', name: 'Main', rootDir: tempDir });
      const w1: AgentPrincipal = { workspaceId, agentId: 'w1', role: 'worker', projectId: 'main', generation: 1, allowedScopes: ['project:main'],
        fileScope: { projectRoots: [tempDir], writableRoots: [tempDir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
      orch.registerAgent(w1, { engineKind: 'scripted-mock' });

      const wave = orch.store.createWave({ waveId: 'wave-consult-vis', goal: 'Test consult visibility' });
      // Work of others in the same goal, which the reviewer has no business reading.
      orch.store.createTask({ taskId: 'task-secret-payroll', waveId: wave.waveId, projectId: 'main',
        title: 'CONFIDENTIAL: Rotate prod KMS keys', assignee: 'w1', acceptanceCriteria: 'Private criteria' });
      orch.store.createTask({ taskId: 'task-secret-incident', waveId: wave.waveId, projectId: 'main',
        title: 'CONFIDENTIAL: Security incident mitigation', assignee: 'chief', acceptanceCriteria: 'Private criteria 2' });

      router = new RoleScopedMcpRouter(orch, auth);
      await orch.converse('chief', 'Have the plan audited', wave.waveId);
      expect(reviewTaskIds).toHaveLength(1);
      const reviewTask = reviewTaskIds[0]!;
      expect(orch.store.getTask(reviewTask)).toMatchObject({ assignee: 'main/critic', waveId: wave.waveId, required: false });

      await orch.dispatchTaskAttempt(reviewTask, { prompt: 'review plan' });

      expect(capturedContext).toBeTruthy();
      expect(capturedContext!.activeExecution?.taskId).toBe(reviewTask);
      expect(capturedContext!.tasks.map((t) => t.taskId)).toEqual([reviewTask]);
      expect(JSON.stringify(capturedContext)).not.toContain('task-secret-payroll');
      expect(JSON.stringify(capturedContext)).not.toContain('task-secret-incident');
      expect(JSON.stringify(capturedContext)).not.toContain('CONFIDENTIAL');
      expect(boardReadError).toBeInstanceOf(PolicyForbiddenError);
      expect(delegateError).toBeInstanceOf(PolicyForbiddenError);

      // Between turns the reviewer sees no more than during one.
      const idleTok = auth.issue(orch.store.getPrincipal('main/critic')!);
      const idleCatalog = router.listToolsForToken(idleTok);
      expect(idleCatalog.map(t => t.name)).toEqual(['agora_context','agora_collaborate']);
      expect(idleCatalog[0]?.inputSchema.properties).toEqual({});
      const idleCtx = router.callTool(idleTok, 'agora_context', {}) as {
        tasks: Array<{ taskId: string }>;
      };
      expect(idleCtx.tasks.map((t) => t.taskId)).toEqual([reviewTask]);
      expect(JSON.stringify(idleCtx)).not.toContain('task-secret-payroll');

      // Nor does a member outside a task hand out work: only Chief starts work from a conversation.
      const tasks = orch.store.listTasks().length;
      for (const action of ['delegate', 'review'])
        expect(() => router.callTool(auth.issue(orch.store.getPrincipal('w1')!), 'agora_collaborate', {
          action, commandId: 'w1-' + action, agent: 'main/critic', text: 'take over' })).toThrow(/当前成员需要在执行任务中协作/);
      expect(orch.store.listTasks()).toHaveLength(tasks);
    } finally {
      await orch.shutdown();
    }
  });
});
