import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it } from 'vitest';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import { IsolationRequirementError } from '../contract.js';
import { createFakeSpawn } from './fake-stdio-process.js';

function makePrincipal(cwd = '/tmp/proj-a'): AgentPrincipal {
  return {
    workspaceId: 'ws-1',
    agentId: 'p1/w1-codex',
    role: 'worker',
    projectId: 'p1',
    generation: 1,
    allowedScopes: ['project:p1'],
    fileScope: {
      projectRoots: [cwd],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: [cwd],
    },
  };
}

describe('CodexAppServerAdapter contract tests', () => {
  it('completes handshake, maps MCP config, enforces write-sandboxed and fails closed on strict', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          id: msg.id,
          result: {
            userAgent: 'agent-agora/0.171.0 (Mac OS 26.4.1; arm64)',
            platformFamily: 'unix',
            platformOs: 'macos',
          },
        });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: { thread: { id: 'thr-1' } } });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    const principal = makePrincipal();

    // strict mode must fail closed when read isolation is advisory
    await expect(
      adapter.openSession({
        hostSessionId: 'h-strict',
        principal,
        cwd: '/tmp/proj-a',
        requestedIsolationMode: 'strict',
        permissionMode: 'ask',
        systemPrompt: 'You are p1/w1-codex',
        mcpServers: [],
      }),
    ).rejects.toThrow(IsolationRequirementError);

    // write-sandboxed succeeds and reports explicit advisory degradation notice
    const opened = await adapter.openSession({
      hostSessionId: 'h-1',
      principal,
      cwd: '/tmp/proj-a',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      model: 'gpt-5.4',
      systemPrompt: 'Role: p1/w1-codex',
      mcpServers: [
        {
          transport: 'stdio',
          name: 'agora',
          command: 'node',
          args: ['mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-123' },
        },
      ],
    });

    expect(opened.nativeSessionId).toBe('thr-1');
    expect(opened.resumed).toBe(false);
    expect(opened.capabilities.engineVersion).toBe('0.171.0');
    expect(opened.capabilities.verifiedWriteIsolation).toBe('enforced');
    expect(opened.capabilities.verifiedReadIsolation).toBe('advisory');
    expect(opened.capabilities.degradationNotices.length).toBeGreaterThan(0);

    const threadStart = connections[1]!.received.find((m) => m.method === 'thread/start');
    expect((threadStart?.params as Record<string, unknown>)?.developerInstructions).toBe('Role: p1/w1-codex');
    expect((threadStart?.params as Record<string, unknown>)?.config).toEqual({
      mcp_servers: {
        agora: {
          command: 'node',
          args: ['mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-123' },
        },
      },
    });

    await adapter.closeSession('h-1');
  });

  it('handles streaming events, lossless string/number approval IDs, stale generations, user input, steer, and 3-bucket usage', async () => {
    const serverApprovalResponses: Array<{ id: unknown; result: unknown }> = [];
    const steeredPayloads: unknown[] = [];

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: { thread: { id: 'thr-stream' } } });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'codex-turn-1' } } });
        conn.send({ method: 'turn/started', params: { threadId: 'thr-stream', turn: { id: 'codex-turn-1' } } });
        conn.send({
          method: 'item/reasoning/textDelta',
          params: { itemId: 'r1', delta: 'checking tests' },
        });
        conn.send({
          method: 'item/started',
          params: { item: { id: 'cmd-1', type: 'commandExecution', command: 'pnpm test', cwd: '/tmp/proj-a' } },
        });
        // Numeric server request ID
        conn.send({
          id: 77,
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'cmd-1', threadId: 'thr-stream', turnId: 'codex-turn-1', command: 'pnpm test', startedAtMs: 1 },
        });
      } else if (msg.method === 'turn/steer') {
        steeredPayloads.push(msg.params);
        conn.send({ id: msg.id, result: {} });
      } else if (msg.id === 77 && msg.result) {
        serverApprovalResponses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-stream', requestId: 77 } });
        conn.send({
          method: 'item/commandExecution/outputDelta',
          params: { itemId: 'cmd-1', delta: '7 passed\n' },
        });
        conn.send({
          method: 'item/completed',
          params: {
            item: {
              id: 'cmd-1',
              type: 'commandExecution',
              command: 'pnpm test',
              status: 'completed',
              exitCode: 0,
              aggregatedOutput: '7 passed\n',
            },
          },
        });
        // String server request ID for user input
        conn.send({
          id: 'req-ui-1',
          method: 'item/tool/requestUserInput',
          params: {
            threadId: 'thr-stream',
            turnId: 'codex-turn-1',
            itemId: 'ui-1',
            isBlocking: true,
            questions: [{ id: 'q1', question: 'Confirm deploy target?' }],
          },
        });
      } else if (msg.id === 'req-ui-1' && msg.result) {
        serverApprovalResponses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-stream', requestId: 'req-ui-1' } });
        conn.send({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'All ' } });
        conn.send({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'green!' } });
        conn.send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'thr-stream',
            turnId: 'codex-turn-1',
            tokenUsage: {
              last: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050 },
              total: { inputTokens: 5000, cachedInputTokens: 1000, outputTokens: 250, reasoningOutputTokens: 50, totalTokens: 5250 },
              modelContextWindow: 200000,
            },
          },
        });
        conn.send({
          method: 'turn/completed',
          params: { threadId: 'thr-stream', turn: { id: 'codex-turn-1', status: 'completed' } },
        });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    const opened = await adapter.openSession({
      hostSessionId: 'h-stream',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-stream', { turnId: 't-1', prompt: 'run tests' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        // Wrong connectionGeneration / connectionInstanceId / turnId must return stale
        expect(
          await adapter.respondApproval(
            'h-stream',
            {
              connectionInstanceId: ev.ref.connectionInstanceId,
              connectionGeneration: 999,
              turnId: ev.ref.turnId,
              nativeRequestId: ev.ref.nativeRequestId,
            },
            'allow_once',
          ),
        ).toBe('stale');
        expect(
          await adapter.respondApproval(
            'h-stream',
            {
              connectionInstanceId: 'other-daemon-instance',
              connectionGeneration: ev.ref.connectionGeneration,
              turnId: ev.ref.turnId,
              nativeRequestId: ev.ref.nativeRequestId,
            },
            'allow_once',
          ),
        ).toBe('stale');
        expect(
          await adapter.respondApproval(
            'h-stream',
            {
              connectionInstanceId: ev.ref.connectionInstanceId,
              connectionGeneration: ev.ref.connectionGeneration,
              turnId: 'wrong-turn',
              nativeRequestId: ev.ref.nativeRequestId,
            },
            'allow_once',
          ),
        ).toBe('stale');

        // Steer while running
        expect(await adapter.steerTurn('h-stream', 't-1', 'also check warnings')).toBe('accepted');

        // Correct generation + numeric ID preserved
        expect(typeof ev.ref.nativeRequestId).toBe('number');
        expect(await adapter.respondApproval('h-stream', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
        // Second response must be stale
        expect(await adapter.respondApproval('h-stream', ev.ref, 'deny')).toBe('stale');
      } else if (ev.type === 'user_input.requested') {
        expect(ev.isBlocking).toBe(true);
        expect(ev.ref.nativeRequestId).toBe('req-ui-1');
        expect(await adapter.respondUserInput('h-stream', ev.ref, { q1: ['staging'] })).toBe('sent_unconfirmed');
      }
    }

    expect(steeredPayloads).toEqual([
      {
        threadId: 'thr-stream',
        expectedTurnId: 'codex-turn-1',
        input: [{ type: 'text', text: 'also check warnings' }],
      },
    ]);
    expect(serverApprovalResponses).toEqual([
      { id: 77, result: { decision: 'accept' } },
      { id: 'req-ui-1', result: { answers: { q1: { answers: ['staging'] } } } },
    ]);

    // After turn completes, steer returns stale
    expect(await adapter.steerTurn('h-stream', 't-1', 'late')).toBe('stale');

    const resolvedEvs = events.filter((e) => e.type === 'approval.resolved');
    expect(resolvedEvs.every((e) => e.deliveryState === 'engine_confirmed')).toBe(true);

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.finalText).toBe('All green!');
      expect(completed.usage?.turnUsage?.inputTokens).toBe(1000);
      expect(completed.usage?.sessionCumulativeUsage?.inputTokens).toBe(5000);
      expect(completed.usage?.contextUsedTokens).toBe(1000);
      expect(completed.usage?.contextWindowSize).toBe(200000);
    }

    await adapter.closeSession('h-stream');
  });

  it('marks serverRequest/resolved as closed_unknown when raced with cancelTurn and transitions cancelling -> turn.cancelled', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: { thread: { id: 'thr-cancel' } } });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'codex-turn-c' } } });
        conn.send({
          id: 5,
          method: 'item/commandExecution/requestApproval',
          params: { itemId: 'c1', threadId: 'thr-cancel', turnId: 'codex-turn-c', command: 'rm -rf tmp', startedAtMs: 1 },
        });
      } else if (msg.method === 'turn/interrupt') {
        conn.send({ id: msg.id, result: {} });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-cancel', requestId: 5 } });
        conn.send({
          method: 'turn/completed',
          params: { threadId: 'thr-cancel', turn: { id: 'codex-turn-c', status: 'interrupted' } },
        });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'h-cancel',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-cancel', { turnId: 't-c', prompt: 'cancel me' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(await adapter.cancelTurn('h-cancel', 't-c')).toBe('cancelling');
      }
    }

    expect(events.some((e) => e.type === 'approval.resolved' && e.deliveryState === 'closed_unknown')).toBe(true);
    expect(events.at(-1)?.type).toBe('turn.cancelled');
    expect(await adapter.cancelTurn('h-cancel', 't-c')).toBe('already_ended');

    await adapter.closeSession('h-cancel');
  });

  it('supports thread/resume and distinguishes exact match vs fresh replacement', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/resume') {
        const params = msg.params as Record<string, unknown>;
        conn.send({ id: msg.id, result: { thread: { id: params.threadId } } });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    const resumed = await adapter.openSession({
      hostSessionId: 'h-res',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
      resumeNativeSessionId: 'thr-existing',
    });

    expect(resumed.nativeSessionId).toBe('thr-existing');
    expect(resumed.resumed).toBe(true);
    await adapter.closeSession('h-res');
  });

  it('maps mcpServer/elicitation/request to approval.requested (kind=mcp) and responds with accept/decline action', async () => {
    const responses: Array<{ id: unknown; result: unknown }> = [];
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: { thread: { id: 'thr-mcp' } } });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'codex-turn-mcp' } } });
        conn.send({
          id: 91,
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: 'thr-mcp',
            turnId: 'codex-turn-mcp',
            serverName: 'agora',
            mode: 'form',
            message: 'Allow the agora MCP server to run tool "agora_dependency"?',
          },
        });
      } else if (msg.id === 91 && 'result' in msg) {
        responses.push({ id: msg.id, result: msg.result });
        conn.send({ method: 'serverRequest/resolved', params: { threadId: 'thr-mcp', requestId: 91 } });
        conn.send({
          method: 'turn/completed',
          params: { threadId: 'thr-mcp', turn: { id: 'codex-turn-mcp', status: 'completed' } },
        });
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'h-mcp',
      principal: makePrincipal(),
      cwd: '/tmp/proj-a',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('h-mcp', { turnId: 't-mcp', prompt: 'call agora mcp' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(ev.kind).toBe('mcp');
        expect(ev.summary).toContain('[MCP:agora]');
        expect(await adapter.respondApproval('h-mcp', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
      }
    }

    expect(responses).toEqual([{ id: 91, result: { action: 'accept', content: {}, _meta: null } }]);
    expect(events.some((e) => e.type === 'approval.resolved' && e.deliveryState === 'engine_confirmed')).toBe(true);
    expect(events.at(-1)?.type).toBe('turn.completed');
    await adapter.closeSession('h-mcp');
  });
});

describe('Codex delivery permissions', () => {
  it.each([
    ['yolo', true, ['agora_commit', 'agora_handoff']],
    ['plan', true, ['agora_handoff']],
    ['ask', true, []],
    ['yolo', false, []],
  ] as const)('maps %s on the trusted bridge (%s) without broadening other servers', async (permissionMode, autoApproveDelivery, expected) => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: { thread: { id: 'trusted-test' } } });
    });
    const adapter = new CodexAppServerAdapter({ spawnFn });
    const cwd = '/tmp/proj-a';
    await adapter.openSession({
      hostSessionId: 'delivery', principal: makePrincipal(cwd), cwd, requestedIsolationMode: 'write-sandboxed',
      autoApproveDelivery, permissionMode, systemPrompt: 'test', mcpServers: ['agora', 'custom'].map(name => ({
        name, transport: 'stdio' as const, command: 'node', args: ['fixture.js'], env: {},
      })),
    });
    try {
      const params = connections[0]!.received.find(m => m.method === 'thread/start')!.params as {
        config: { mcp_servers: Record<string, { tools?: Record<string, { approval_mode: string }> }> };
        sandbox: string;
      };
      const { agora, custom } = params.config.mcp_servers;
      expect(Object.keys(agora?.tools ?? {}).sort()).toEqual(expected);
      expect(Object.values(agora?.tools ?? {}).every(v => v.approval_mode === 'approve')).toBe(true);
      expect(custom?.tools).toBeUndefined();
      expect(params.sandbox).toBe(permissionMode === 'plan' ? 'read-only' : 'workspace-write');
    } finally {
      await adapter.closeSession('delivery');
    }
  });
});
