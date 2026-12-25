import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock, AgoraOrchestrator } from '@agora/core';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import type { AgentPrincipal } from '@agora/protocol';
import { expect, it } from 'vitest';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../index.js';

type Page = { tasks: { taskId: string }[]; totalTasks: number; offset: number; limit: number; moreTasks?: string };

it('hands out the task history a page at a time, newest first, however long it grows', () => {
  const workspaceId = 'history-page';
  const root = mkdtempSync(join(tmpdir(), 'agora-history-'));
  const clock = new ManualClock(1_760_000_000_000);
  const auth = new AgentTokenAuthority('local-history-page-test');
  const orch = new AgoraOrchestrator({ workspaceId, dbPath: ':memory:', clock, providers: { 'scripted-mock': new ScriptedMockAdapter({ onTurn: async () => {} }) } });
  try {
    const chief: AgentPrincipal = { workspaceId, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
      allowedScopes: ['root', 'council'], fileScope: { projectRoots: [root], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    orch.topologyManager.createProject(chief, 'project', { projectId: 'core', name: 'Core', rootDir: root, engineKind: 'scripted-mock' });
    const ids: string[] = [];
    for (let wave = 0; wave < 5; wave++) {
      const { waveId } = orch.store.createWave({ goal: 'goal ' + wave });
      for (let i = 0; i < 50; i++) {
        ids.push(orch.store.createTask({ waveId, projectId: 'core', assignee: 'core/pm', title: 'task ' + ids.length + ' ' + 'x'.repeat(120),
          acceptanceCriteria: 'ok' }).taskId);
        clock.advance(1);
      }
    }
    const router = new RoleScopedMcpRouter(orch, auth);
    const token = auth.issue(orch.store.getPrincipal('chief')!);
    const read = (args: object) => router.callTool(token, 'agora_context', { view: 'history', ...args }) as Page;

    // 250 tasks used to come back at once. Now the newest hundred, and how to ask for more.
    const first = read({});
    expect(first.totalTasks).toBe(250);
    expect(first.tasks.map(t => t.taskId)).toEqual(ids.slice(150));
    expect(first.moreTasks).toBe('view=history offset=100 limit=100');
    expect(JSON.stringify(first).length).toBeLessThan(40_000);
    const second = read({ offset: 100, limit: 100 });
    expect(second.tasks.map(t => t.taskId)).toEqual(ids.slice(50, 150));
    const last = read({ offset: 200, limit: 100 });
    expect(last.tasks.map(t => t.taskId)).toEqual(ids.slice(0, 50));
    expect(last.moreTasks).toBeUndefined();
    expect(read({ offset: 400 }).tasks).toEqual([]);
    // No page is larger than 200 tasks, and nonsense is refused.
    expect(read({ limit: 1000 }).tasks).toHaveLength(200);
    expect(() => read({ offset: -1 })).toThrow(/offset/);
    expect(() => read({ limit: 0 })).toThrow(/limit/);
    // The tasks view pages only on request, also when there is nothing to page.
    const tasks = router.callTool(token, 'agora_context', { view: 'tasks', offset: 0 }) as { tasks: unknown[]; totalTasks?: number };
    expect(Array.isArray(tasks.tasks)).toBe(true);
    // Other views still refuse paging arguments.
    expect(() => router.callTool(token, 'agora_context', { view: 'roster', limit: 5 })).toThrow();
  } finally {
    void orch.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});
