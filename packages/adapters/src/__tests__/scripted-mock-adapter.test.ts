import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it } from 'vitest';
import { IsolationRequirementError } from '../contract.js';
import { ScriptedMockAdapter } from '../testing/index.js';

const principal: AgentPrincipal = {
  workspaceId: 'ws-1',
  agentId: 'p1/w1',
  role: 'worker',
  projectId: 'p1',
  generation: 1,
  allowedScopes: ['project:p1'],
  fileScope: {
    projectRoots: ['/tmp/p1'],
    sharedReadOnlyDeps: [],
    runtimeReadOnlyDirs: [],
    writableRoots: ['/tmp/p1'],
  },
};

describe('ScriptedMockAdapter', () => {
  it('supports approval, steer, cancel, and isolation checks', async () => {
    const adapter = new ScriptedMockAdapter({
      emulates: 'codex-app-server',
      onTurn: async (ctx) => {
        const decision = await ctx.waitForApproval(1, 'Run check');
        if (decision === 'cancelled') {
          ctx.emit({
            type: 'turn.cancelled',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            reason: 'cancelled',
            timestamp: Date.now(),
          });
          return;
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: `decision=${decision};steers=${ctx.steeredInputs.join(',')}`,
          timestamp: Date.now(),
        });
      },
    });

    await expect(
      adapter.openSession({
        hostSessionId: 'strict-mock',
        principal,
        cwd: '/tmp/p1',
        requestedIsolationMode: 'strict',
        permissionMode: 'ask',
        systemPrompt: 'sys',
        mcpServers: [],
      }),
    ).rejects.toThrow(IsolationRequirementError);

    const opened = await adapter.openSession({
      hostSessionId: 'm1',
      principal,
      cwd: '/tmp/p1',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });
    expect(opened.capabilities.engineKind).toBe('scripted-mock');

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('m1', { turnId: 't1', prompt: 'hi' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(await adapter.steerTurn('m1', 't1', 'extra')).toBe('accepted');
        expect(await adapter.respondApproval('m1', ev.ref, 'allow_once')).toBe('engine_confirmed');
      }
    }

    const done = events.find((e) => e.type === 'turn.completed');
    expect(done?.type === 'turn.completed' ? done.finalText : '').toBe('decision=allow_once;steers=extra');
    await adapter.closeSession('m1');
  });
});
