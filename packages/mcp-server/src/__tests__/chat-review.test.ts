import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgoraOrchestrator, ManualClock } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';

describe('a review asked for in a conversation', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agora-chat-review-'));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('is an ordinary review, whose answer comes back to a task of Chief', async () => {
    const clock = new ManualClock(1_760_000_000_000);
    const workspaceId = 'ws-chat-review';
    let reviewTaskIds: string[] = [];
    let tools: string[] = [];
    let seen: { activeExecution: { taskId: string } | null } | null = null;
    const auth = new AgentTokenAuthority('chat-review-secret-01');
    let router!: RoleScopedMcpRouter;

    const mock = new ScriptedMockAdapter({
      onTurn: async ({ hostSessionId, turnId, emit, prompt }) => {
        if (hostSessionId.endsWith(':chief') && prompt.startsWith('[CHAT]')) {
          const chiefTok = auth.issue(orch.store.getPrincipal('chief')!);
          reviewTaskIds = (router.callTool(chiefTok, 'agora_collaborate', {
            action: 'review', commandId: 'cmd-chat-review', text: 'Independent plan audit', agent: 'critic',
          }) as { taskIds: string[] }).taskIds;
        }
        if (hostSessionId.endsWith(':main/critic')) {
          const criticTok = auth.issue(orch.store.getPrincipal('main/critic')!);
          tools = router.listToolsForToken(criticTok).map(t => t.name);
          seen = router.callTool(criticTok, 'agora_context', {}) as typeof seen;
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

      router = new RoleScopedMcpRouter(orch, auth);
      const { waveId } = await orch.converse('chief', 'Have the plan audited');
      expect(reviewTaskIds).toHaveLength(1);
      const review = orch.store.getTask(reviewTaskIds[0]!)!;
      // The answer goes to a task of Chief that waits for it, as any other review would.
      expect(review).toMatchObject({ assignee: 'main/critic', waveId, required: false, helper: { action: 'review' } });
      const owner = orch.store.getTask(review.helper!.parent)!;
      expect(owner).toMatchObject({ assignee: 'chief', waveId, status: 'waiting_dependency' });
      expect(orch.store.listWaitGroups({ taskId: owner.taskId })).toHaveLength(1);
      expect(orch.store.getSetting('chatReview:' + review.taskId)).toBeUndefined();

      // The reviewer works with the tools of any reviewer: it reads and gives its opinion, and commits nothing.
      await orch.dispatchTaskAttempt(review.taskId, { prompt: 'review plan' });
      expect(tools).toEqual(expect.arrayContaining(['agora_context', 'agora_board', 'agora_collaborate']));
      expect(tools).not.toContain('agora_commit');
      expect(seen!.activeExecution?.taskId).toBe(review.taskId);

      // A member outside a task or a conversation hands out no work.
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
