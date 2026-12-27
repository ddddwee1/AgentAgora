import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgyAcpAdapter } from '../agy/agy-adapter.js';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import { ClaudeCodeAdapter } from '../claude/claude-adapter.js';
import { type AgentSessionProvider, IsolationRequirementError, SessionCloseTimeoutError } from '../contract.js';
import { evaluateIsolationCapabilities } from '../isolation.js';
import { type JsonObject, JsonRpcStdioTransport, type SpawnFunction, type SpawnedProcessLike } from '../json-rpc-stdio.js';
import { ScriptedMockAdapter } from '../testing/scripted-mock-adapter.js';
import { createFakeSpawn, type FakeServerConnection, threadReply } from './fake-stdio-process.js';

async function collectEvents(iter: AsyncIterable<AgoraEvent>): Promise<AgoraEvent[]> {
  const out: AgoraEvent[] = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

function makePrincipal(cwd = '/opt/agora-ws/proj-a'): AgentPrincipal {
  return {
    workspaceId: 'ws-shared',
    agentId: 'p1/w1',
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

interface ProviderHarness {
  readonly name: string;
  create(): Promise<{
    adapter: AgentSessionProvider;
    hostSessionId: string;
    releaseActiveTurn(): void;
  }>;
}

function makeProviderHarnesses(): ProviderHarness[] {
  return [
    {
      name: 'CodexAppServerAdapter',
      async create() {
        let release: (() => void) | undefined;
        const { spawnFn } = createFakeSpawn((conn, msg) => {
          if (msg.method === 'initialize') {
            conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
          } else if (msg.method === 'thread/start') {
            conn.send({ id: msg.id, result: threadReply(msg, 'th-shared') });
          } else if (msg.method === 'turn/start') {
            conn.send({ id: msg.id, result: { turn: { id: 'nt-1', status: 'inProgress' } } });
            release = () => {
              conn.send({ method: 'item/agentMessage/delta', params: { threadId: 'th-shared', turnId: 'nt-1', delta: 'ok' } });
              conn.send({ method: 'turn/completed', params: { threadId: 'th-shared', turn: { id: 'nt-1', status: 'completed' } } });
            };
          } else if (msg.method === 'turn/interrupt') {
            conn.send({ id: msg.id, result: {} });
            conn.send({ method: 'turn/completed', params: { threadId: 'th-shared', turn: { id: 'nt-1', status: 'interrupted' } } });
          }
        });
        const adapter = new CodexAppServerAdapter({ spawnFn });
        await adapter.openSession({
          hostSessionId: 'shared-codex',
          principal: makePrincipal(),
          cwd: '/opt/agora-ws/proj-a',
          permissionMode: 'yolo',
          systemPrompt: 'sys',
          mcpServers: [],
        });
        return {
          adapter,
          hostSessionId: 'shared-codex',
          releaseActiveTurn: () => release?.(),
        };
      },
    },
    {
      name: 'AgyAcpAdapter',
      async create() {
        let release: (() => void) | undefined;
        let promptId: unknown;
        const { spawnFn } = createFakeSpawn((conn, msg) => {
          if (msg.method === 'initialize') {
            conn.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
                agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
              },
            });
          } else if (msg.method === 'session/new') {
            conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-shared', modes:{currentModeId:'auto'} } });
          } else if (msg.method === 'session/prompt') {
            promptId = msg.id;
            release = () => {
              conn.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'agy-shared',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
                },
              });
              conn.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
            };
          } else if (msg.method === 'session/cancel') {
            conn.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
          } else if (msg.method === 'session/close') {
            conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
        const adapter = new AgyAcpAdapter({ spawnFn });
        await adapter.openSession({
          hostSessionId: 'shared-agy',
          principal: makePrincipal(),
          cwd: '/opt/agora-ws/proj-a',
          permissionMode: 'yolo',
          systemPrompt: 'sys',
          mcpServers: [],
        });
        return {
          adapter,
          hostSessionId: 'shared-agy',
          releaseActiveTurn: () => release?.(),
        };
      },
    },
    {
      name: 'ClaudeCodeAdapter',
      async create() {
        let release: (() => void) | undefined;
        const { spawnFn } = createFakeSpawn((conn, msg) => {
          const request = msg.request as JsonObject | undefined;
          if (msg.type === 'control_request' && request?.subtype === 'initialize') {
            conn.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {
              claude_code_version: '2.1.358', sandbox_enabled: true,
              models: [{ value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: ['high'] }],
            } } });
          } else if (msg.type === 'user') {
            release = () => {
              conn.send({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] }, parent_tool_use_id: null });
              conn.send({ type: 'result', subtype: 'success', is_error: false, result: 'ok', terminal_reason: 'completed',
                user_message_uuids: [msg.uuid], usage: { input_tokens: 1, output_tokens: 1 } });
            };
          } else if (msg.type === 'control_request' && request?.subtype === 'interrupt') {
            conn.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } } });
            conn.send({ type: 'result', subtype: 'error_during_execution', is_error: true, usage: { input_tokens: 0, output_tokens: 0 } });
          }
        });
        const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
        await adapter.openSession({
          hostSessionId: 'shared-claude',
          principal: makePrincipal(),
          cwd: '/opt/agora-ws/proj-a',
          permissionMode: 'yolo',
          systemPrompt: 'sys',
          model: 'claude-opus-5-6',
          mcpServers: [],
        });
        return {
          adapter,
          hostSessionId: 'shared-claude',
          releaseActiveTurn: () => release?.(),
        };
      },
    },
    {
      name: 'ScriptedMockAdapter',
      async create() {
        let release: (() => void) | undefined;
        const adapter = new ScriptedMockAdapter({
          onTurn: async (ctx) => {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            if (ctx.isCancelled()) {
              ctx.emit({
                type: 'turn.cancelled',
                hostSessionId: ctx.hostSessionId,
                turnId: ctx.turnId,
                reason: 'cancelled',
                nativeStatus: 'cancelled',
                cancelRequested: true,
                timestamp: Date.now(),
              });
              return;
            }
            ctx.emit({
              type: 'message.delta',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              delta: 'ok',
              timestamp: Date.now(),
            });
            ctx.emit({
              type: 'turn.completed',
              hostSessionId: ctx.hostSessionId,
              turnId: ctx.turnId,
              finalText: 'ok',
              stopReason: 'end_turn',
              nativeStatus: 'end_turn',
              timestamp: Date.now(),
            });
          },
        });
        await adapter.openSession({
          hostSessionId: 'shared-mock',
          principal: makePrincipal(),
          cwd: '/opt/agora-ws/proj-a',
          permissionMode: 'yolo',
          systemPrompt: 'sys',
          mcpServers: [],
        });
        return {
          adapter,
          hostSessionId: 'shared-mock',
          releaseActiveTurn: () => release?.(),
        };
      },
    },
  ];
}

describe('Shared AgentSessionProvider lifecycle invariants (Codex + AGY + ScriptedMock)', () => {
  for (const harness of makeProviderHarnesses()) {
    describe(harness.name, () => {
      it('enforces single active turn exclusivity, pre-abort guard, ordered turn.started, and single terminal event', async () => {
        const { adapter, hostSessionId, releaseActiveTurn } = await harness.create();

        // 1. Pre-aborted signal must NOT execute turn and must emit turn.cancelled immediately
        const preAborted = await collectEvents(
          adapter.startTurn(hostSessionId, { turnId: 'pre-aborted', prompt: 'noop' }, AbortSignal.abort()),
        );
        expect(preAborted.map((e) => e.type)).toEqual(['turn.cancelled']);

        // 2. Concurrent second turn on the same session must throw
        const firstPromise = collectEvents(adapter.startTurn(hostSessionId, { turnId: 't-1', prompt: 'go' }));
        expect(() => adapter.startTurn(hostSessionId, { turnId: 't-2', prompt: 'overlap' })).toThrow();

        // Release and verify exactly 1 turn.started first + 1 terminal event last
        await new Promise((r) => setTimeout(r, 5));
        releaseActiveTurn();
        const events = await firstPromise;
        expect(events[0]?.type).toBe('turn.started');
        expect(events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
        const terminals = events.filter(
          (e) => e.type === 'turn.completed' || e.type === 'turn.cancelled' || e.type === 'turn.failed',
        );
        expect(terminals).toHaveLength(1);
        expect(terminals[0]?.type).toBe('turn.completed');

        // 3. cancelTurn after turn end returns already_ended
        expect(await adapter.cancelTurn(hostSessionId, 't-1')).toBe('already_ended');

        await adapter.closeSession(hostSessionId);
      });
    });
  }
});

describe('Phase 1 review contract edge cases', () => {
  it('waits for subprocess exit BEFORE emitting turn.cancelled on closeSession (Codex & AGY)', async () => {
    // Codex close-after-exit check
    let codexExited = false;
    let codexTerminalSawExited = false;
    const codexFake = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'th-close') });
      if (msg.method === 'turn/start') conn.send({ id: msg.id, result: { turn: { id: 'nt-close', status: 'inProgress' } } });
    });
    const codex = new CodexAppServerAdapter({
      spawnFn: (cmd, args, opts) => {
        const proc = codexFake.spawnFn(cmd, args, opts);
        proc.on('exit', () => {
          codexExited = true;
        });
        return proc;
      },
    });
    await codex.openSession({
      hostSessionId: 'c-close',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });
    const codexEvents: AgoraEvent[] = [];
    const codexLoop = (async () => {
      for await (const ev of codex.startTurn('c-close', { turnId: 't1', prompt: 'hold' })) {
        codexEvents.push(ev);
        if (ev.type === 'turn.cancelled') codexTerminalSawExited = codexExited;
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    await codex.closeSession('c-close');
    await codexLoop;
    expect(codexTerminalSawExited).toBe(true);
    expect(codexEvents.at(-1)?.type).toBe('turn.cancelled');

    // AGY close-after-exit check
    let agyExited = false;
    let agyTerminalSawExited = false;
    const agyFake = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          },
        });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-close', modes:{currentModeId:'auto'} } });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });
    const agy = new AgyAcpAdapter({
      spawnFn: (cmd, args, opts) => {
        const proc = agyFake.spawnFn(cmd, args, opts);
        proc.on('exit', () => {
          agyExited = true;
        });
        return proc;
      },
    });
    await agy.openSession({
      hostSessionId: 'a-close',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });
    const agyEvents: AgoraEvent[] = [];
    const agyLoop = (async () => {
      for await (const ev of agy.startTurn('a-close', { turnId: 't1', prompt: 'hold' })) {
        agyEvents.push(ev);
        if (ev.type === 'turn.cancelled') agyTerminalSawExited = agyExited;
      }
    })();
    await new Promise((r) => setTimeout(r, 10));
    await agy.closeSession('a-close');
    await agyLoop;
    expect(agyTerminalSawExited).toBe(true);
    expect(agyEvents.at(-1)?.type).toBe('turn.cancelled');
  });

  it('flags executionOutcomeUnknown and blocks session reuse when Codex turn/start times out after send', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'th-to') });
      // Deliberately never respond to turn/start
    });
    const codex = new CodexAppServerAdapter({ spawnFn, requestTimeoutMs: 40 });
    await codex.openSession({
      hostSessionId: 'c-to',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events = await collectEvents(codex.startTurn('c-to', { turnId: 't-to', prompt: 'hang' }));
    const last = events.at(-1);
    expect(last?.type).toBe('turn.failed');
    if (last?.type === 'turn.failed') {
      expect(last.code).toBe('CODEX_TURN_START_OUTCOME_UNKNOWN');
      expect(last.executionOutcomeUnknown).toBe(true);
    }
    // Must refuse starting another turn until session is closed/reconciled
    expect(() => codex.startTurn('c-to', { turnId: 't-next', prompt: 'reuse' })).toThrow(/reconciliation/);
    await codex.closeSession('c-to');
  });

  it('returns unmatched_option on AGY when allow_once has only allow_always, then accepts explicit { optionId }', async () => {
    let promptId: unknown;
    const sentResponses: unknown[] = [];
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
          },
        });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-opt', modes:{currentModeId:'auto'} } });
      } else if (msg.method === 'session/prompt') {
        promptId = msg.id;
        conn.send({
          jsonrpc: '2.0',
          id: 'perm-always-only',
          method: 'session/request_permission',
          params: {
            sessionId: 'agy-opt',
            toolCall: { title: 'Run tool', kind: 'execute' },
            options: [
              { optionId: 'remember-scope-a', kind: 'allow_always', name: 'Always allow (workspace)' },
              { optionId: 'remember-scope-b', kind: 'allow_always', name: 'Always allow (global)' },
            ],
          },
        });
      } else if (msg.id === 'perm-always-only' && msg.result) {
        sentResponses.push(msg.result);
        conn.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const agy = new AgyAcpAdapter({ spawnFn });
    await agy.openSession({
      hostSessionId: 'a-opt',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of agy.startTurn('a-opt', { turnId: 't1', prompt: 'run' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        // Native option scope must be faithfully labeled engine_managed (NOT allow_session)
        expect(ev.options[0]).toEqual({
          id: 'remember-scope-a',
          kind: 'allow_always',
          nativeKind: 'allow_always',
          scope: 'engine_managed',
          label: 'Always allow (workspace)',
        });
        // allow_once and allow_session MUST NOT silently widen to allow_always!
        expect(await agy.respondApproval('a-opt', ev.ref, 'allow_once')).toBe('unmatched_option');
        expect(await agy.respondApproval('a-opt', ev.ref, 'allow_session')).toBe('unmatched_option');
        expect(sentResponses).toHaveLength(0);

        // Explicit { optionId } selects the exact user-chosen option cleanly!
        expect(await agy.respondApproval('a-opt', ev.ref, { optionId: 'remember-scope-b' })).toBe('sent_unconfirmed');
      }
    }

    expect(sentResponses).toEqual([{ outcome: { outcome: 'selected', optionId: 'remember-scope-b' } }]);
    await agy.closeSession('a-opt');
  });

  it('tracks AGY multi-turn adapter_accumulated usage on fresh sessions and marks unavailable on resumed sessions', async () => {
    let callCount = 0;
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            agentCapabilities: {
              sessionCapabilities: { resume: {} },
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
          },
        });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-usage', modes:{currentModeId:'auto'} } });
      } else if (msg.method === 'session/resume') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {modes:{currentModeId:'auto'}} });
      } else if (msg.method === 'session/prompt') {
        callCount++;
        const used = callCount * 1000;
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'agy-usage',
            update: {
              sessionUpdate: 'usage_update',
              used,
              size: 1048576,
              _meta: { antigravity: { turnUsage: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 } } },
            },
          },
        });
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const agy = new AgyAcpAdapter({ spawnFn });
    const fresh = await agy.openSession({
      hostSessionId: 'u-fresh',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const t1 = await collectEvents(agy.startTurn('u-fresh', { turnId: 't1', prompt: 'one' }));
    const t2 = await collectEvents(agy.startTurn('u-fresh', { turnId: 't2', prompt: 'two' }));
    const t2Done = t2.at(-1);
    expect(t2Done?.type).toBe('turn.completed');
    if (t2Done?.type === 'turn.completed') {
      expect(t2Done.usage?.turnUsage?.totalTokens).toBe(1000);
      expect(t2Done.usage?.sessionCumulativeUsage?.totalTokens).toBe(2000);
      expect(t2Done.usage?.sources?.sessionCumulativeUsage).toBe('adapter_accumulated');
      expect(t2Done.usage?.contextUsedTokens).toBe(2000);
      expect(t2Done.usage?.sources?.contextUsedTokens).toBe('engine_reported');
    }
    expect(t1.at(-1)?.type).toBe('turn.completed');
    await agy.closeSession('u-fresh');

    // Resumed session must NOT fabricate pre-resume cumulative totals
    const resumed = await agy.openSession({
      hostSessionId: 'u-resumed',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
      resumeNativeSessionId: fresh.nativeSessionId,
    });
    expect(resumed.resumed).toBe(true);
    const t3 = await collectEvents(agy.startTurn('u-resumed', { turnId: 't3', prompt: 'three' }));
    const t3Done = t3.at(-1);
    expect(t3Done?.type).toBe('turn.completed');
    if (t3Done?.type === 'turn.completed') {
      expect(t3Done.usage?.turnUsage?.totalTokens).toBe(1000);
      expect(t3Done.usage?.sessionCumulativeUsage).toBeUndefined();
      expect(t3Done.usage?.sources?.sessionCumulativeUsage).toBe('unavailable');
    }
    await agy.closeSession('u-resumed');
  });

  it.each(['agy-acp', 'codex-app-server'] as const)('checks the sandbox independently of the %s version', engineKind => {
    const cwd = '/opt/proj-a';
    const input = {
      engineKind, platform: 'darwin', engineVersion: 'unknown', cwd, fileScope: makePrincipal(cwd).fileScope,
      sandboxRequested: true, settingsProfileIsolated: true,
      steer: true, interactiveApproval: true,
    } as const;
    for (const engineVersion of ['0.1.0', '1.5.9999', '12.0.0-preview.3', 'nightly', 'unknown']) {
      expect(evaluateIsolationCapabilities({ ...input, engineVersion })).toMatchObject({
        engineVersion, verifiedWriteIsolation: 'configured', verifiedReadIsolation: 'advisory',
      });
    }
    expect(() => evaluateIsolationCapabilities({ ...input, platform: 'win32' })).toThrow(IsolationRequirementError);
    expect(() => evaluateIsolationCapabilities({ ...input, platform: 'linux' })).toThrow(IsolationRequirementError);
    expect(() => evaluateIsolationCapabilities({ ...input, sandboxRequested: false })).toThrow(IsolationRequirementError);
    if (engineKind === 'agy-acp') {
      expect(() => evaluateIsolationCapabilities({ ...input, settingsProfileIsolated: false })).toThrow(IsolationRequirementError);
    } else {
      const tmpCaps = evaluateIsolationCapabilities({ ...input, cwd: '/tmp/proj-a', fileScope: makePrincipal('/tmp/proj-a').fileScope });
      expect(tmpCaps.degradationNotices.some(n => n.includes('$TMPDIR'))).toBe(true);
    }
  });

  it('computes exact Codex multi-step, duplicate-snapshot, cancelled, and resumed-missing-baseline turnUsage', async () => {
    let turnNum = 0;
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agora/0.171.0' } });
      if (msg.method === 'thread/resume') conn.send({ id: msg.id, result: threadReply(msg, 'th-usage') });
      if (msg.method === 'turn/start') {
        turnNum++;
        const tid = `nt-${turnNum}`;
        conn.send({ id: msg.id, result: { turn: { id: tid, status: 'inProgress' } } });
        if (turnNum === 1) {
          // Resumed turn 1 with missing `last` and no pre-resume baseline -> turnUsage unavailable
          conn.send({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'th-usage',
              turnId: tid,
              tokenUsage: {
                total: { inputTokens: 66000, outputTokens: 531, totalTokens: 66531 },
                modelContextWindow: 570000,
              },
            },
          });
          conn.send({ method: 'turn/completed', params: { threadId: 'th-usage', turn: { id: tid, status: 'completed' } } });
        } else if (turnNum === 2) {
          // Multi-step turn with duplicate cumulative snapshot re-emission (must not double-count!)
          const step1 = {
            threadId: 'th-usage',
            turnId: tid,
            tokenUsage: {
              last: { inputTokens: 28000, outputTokens: 317, totalTokens: 28317 },
              total: { inputTokens: 94000, outputTokens: 848, totalTokens: 94848 },
              modelContextWindow: 570000,
            },
          };
          const step2 = {
            threadId: 'th-usage',
            turnId: tid,
            tokenUsage: {
              last: { inputTokens: 28391, outputTokens: 59, totalTokens: 28450 },
              total: { inputTokens: 122391, outputTokens: 907, totalTokens: 123298 },
              modelContextWindow: 570000,
            },
          };
          conn.send({ method: 'thread/tokenUsage/updated', params: step1 });
          conn.send({ method: 'thread/tokenUsage/updated', params: step1 });
          conn.send({ method: 'thread/tokenUsage/updated', params: step2 });
          conn.send({ method: 'thread/tokenUsage/updated', params: step2 });
          conn.send({ method: 'turn/completed', params: { threadId: 'th-usage', turn: { id: tid, status: 'completed' } } });
        } else if (turnNum === 3) {
          // Cancelled turn still advances baseline for Turn 4
          conn.send({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'th-usage',
              turnId: tid,
              tokenUsage: {
                last: { inputTokens: 5000, outputTokens: 100, totalTokens: 5100 },
                total: { inputTokens: 127391, outputTokens: 1007, totalTokens: 128398 },
                modelContextWindow: 570000,
              },
            },
          });
          conn.send({ method: 'turn/completed', params: { threadId: 'th-usage', turn: { id: tid, status: 'interrupted' } } });
        } else {
          // Turn 4 after cancelled turn computes exact delta from Turn 3's cumulative total
          conn.send({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 'th-usage',
              turnId: tid,
              tokenUsage: {
                last: { inputTokens: 4000, outputTokens: 200, totalTokens: 4200 },
                total: { inputTokens: 131391, outputTokens: 1207, totalTokens: 132598 },
                modelContextWindow: 570000,
              },
            },
          });
          conn.send({ method: 'turn/completed', params: { threadId: 'th-usage', turn: { id: tid, status: 'completed' } } });
        }
      }
    });

    const codex = new CodexAppServerAdapter({ spawnFn });
    await codex.openSession({
      hostSessionId: 'c-usage',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
      resumeNativeSessionId: 'th-usage',
    });

    const r1 = (await collectEvents(codex.startTurn('c-usage', { turnId: 't1', prompt: '1' }))).at(-1);
    expect(r1?.type).toBe('turn.completed');
    if (r1?.type === 'turn.completed') {
      expect(r1.usage?.turnUsage).toBeUndefined();
      expect(r1.usage?.sources?.turnUsage).toBe('unavailable');
      expect(r1.usage?.sessionCumulativeUsage?.totalTokens).toBe(66531);
    }

    const r2 = (await collectEvents(codex.startTurn('c-usage', { turnId: 't2', prompt: '2' }))).at(-1);
    expect(r2?.type).toBe('turn.completed');
    if (r2?.type === 'turn.completed') {
      expect(r2.usage?.turnUsage?.totalTokens).toBe(56767);
      expect(r2.usage?.lastStepUsage?.totalTokens).toBe(28450);
      expect(r2.usage?.sources?.turnUsage).toBe('adapter_delta');
      expect(r2.usage?.sessionCumulativeUsage?.totalTokens).toBe(123298);
    }

    const r3 = (await collectEvents(codex.startTurn('c-usage', { turnId: 't3', prompt: '3' }))).at(-1);
    expect(r3?.type).toBe('turn.cancelled');
    if (r3?.type === 'turn.cancelled') {
      expect(r3.usage?.turnUsage?.totalTokens).toBe(5100);
    }

    const r4 = (await collectEvents(codex.startTurn('c-usage', { turnId: 't4', prompt: '4' }))).at(-1);
    expect(r4?.type).toBe('turn.completed');
    if (r4?.type === 'turn.completed') {
      expect(r4.usage?.turnUsage?.totalTokens).toBe(4200);
      expect(r4.usage?.sessionCumulativeUsage?.totalTokens).toBe(132598);
    }

    await codex.closeSession('c-usage');
  });

  it('closes ScriptedMockAdapter cleanly while running or awaiting approval, supports duplicate close and reopen', async () => {
    const adapter = new ScriptedMockAdapter({
      onTurn: async (ctx) => {
        if (ctx.prompt === 'await-approval') {
          await ctx.waitForApproval('req-1', 'approve me');
          return;
        }
        ctx.emit({
          type: 'turn.completed',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          finalText: 'reopened-ok',
          stopReason: 'end_turn',
          nativeStatus: 'end_turn',
          timestamp: Date.now(),
        });
      },
    });

    await adapter.openSession({
      hostSessionId: 'mock-life',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const evPromise = collectEvents(adapter.startTurn('mock-life', { turnId: 't-wait', prompt: 'await-approval' }));
    await adapter.closeSession('mock-life');
    // Duplicate close must be idempotent
    await adapter.closeSession('mock-life');
    const evs = await evPromise;
    expect(evs.at(-1)?.type).toBe('turn.cancelled');

    // Reopen with same hostSessionId works cleanly
    await adapter.openSession({
      hostSessionId: 'mock-life',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo',
      systemPrompt: 'sys',
      mcpServers: [],
    });
    const evs2 = await collectEvents(adapter.startTurn('mock-life', { turnId: 't-2', prompt: 'ok' }));
    expect(evs2.at(-1)?.type).toBe('turn.completed');
    await adapter.closeSession('mock-life');
  });

  it('blocks reopen on unconfirmed close timeout until delayed exit arrives, then allows clean reopen', async () => {
    let spawnCount = 0;
    const fake = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'th-z') });
      if (msg.method === 'turn/start') conn.send({ id: msg.id, result: { turn: { id: 'nt-z', status: 'inProgress' } } });
    });

    const codex = new CodexAppServerAdapter({
      spawnFn: (cmd, args, opts) => {
        spawnCount++;
        const proc = fake.spawnFn(cmd, args, opts);
        if (spawnCount === 1) {
          // Simulate a stuck child that ignores SIGTERM/SIGKILL until explicitly exited later
          proc.kill = () => true;
        }
        return proc;
      },
    });

    const openInput = {
      hostSessionId: 'stuck-host',
      principal: makePrincipal(),
      cwd: '/opt/agora-ws/proj-a',
      permissionMode: 'yolo' as const,
      systemPrompt: 'sys',
      mcpServers: [],
    };
    await codex.openSession(openInput);
    const activeStream = collectEvents(codex.startTurn('stuck-host', { turnId: 't-stuck', prompt: 'run' }));
    await new Promise((r) => setTimeout(r, 10));

    // Close times out while child is still alive -> throws SessionCloseTimeoutError
    await expect(codex.closeSession('stuck-host')).rejects.toThrow(SessionCloseTimeoutError);
    // Reopen MUST fail closed without spawning a second process
    await expect(codex.openSession(openInput)).rejects.toThrow(SessionCloseTimeoutError);
    expect(spawnCount).toBe(1);

    // Now the stuck child finally exits -> active turn receives its single turn.cancelled, reopen succeeds
    fake.connections[0]!.exit(0);
    const events = await activeStream;
    expect(events.filter((e) => e.type === 'turn.cancelled')).toHaveLength(1);

    const reopened = await codex.openSession(openInput);
    expect(reopened.nativeSessionId).toBe('th-z');
    expect(spawnCount).toBe(2);
    await codex.closeSession('stuck-host');
  }, 10_000);
});

it('handles an async stdin failure and clears shutdown timers after confirmed process exit', async () => {
  const { JsonRpcStdioTransport } = await import('../json-rpc-stdio.js');
  const { Writable } = await import('node:stream');
  const fake = createFakeSpawn(() => {});
  const transport = new JsonRpcStdioTransport({
    command: 'fake', args: [], cwd: process.cwd(),
    spawnFn: (...args) => {
      const child = fake.spawnFn(...args);
      // A real subprocess exposes a writable pipe. The fake normally uses a duplex
      // stream whose read end has its own readline error forwarding.
      return Object.assign(child, {stdin: new Writable({
        write(_data, _encoding, callback) {
          queueMicrotask(() => callback(Object.assign(new Error('pipe failed'), {code:'EPIPE'})));
        },
      })});
    },
  });
  vi.useFakeTimers({toFake: ['setTimeout','clearTimeout']});
  try {
    const pending = transport.request('initialize', {});
    await expect(pending).rejects.toThrow('input pipe closed');
    await transport.waitForExit();
    await expect(transport.request('session/new', {})).rejects.toThrow('closed');
    expect(transport.exitConfirmed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

// Each engine behind one small script: answers the handshake, keeps turns open and never honours a cancellation.
const engines = [
  {
    name: 'Codex',
    create: (spawnFn: SpawnFunction) => new CodexAppServerAdapter({ spawnFn }),
    reply(conn: FakeServerConnection, msg: JsonObject) {
      const params = msg.params as JsonObject | undefined;
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { userAgent: 'agora/0.171.0' } });
      if (msg.method === 'thread/start') conn.send({ id: msg.id, result: threadReply(msg, 'native') });
      if (msg.method === 'thread/resume') conn.send({ id: msg.id, result: threadReply(msg, params?.threadId) });
      if (msg.method === 'turn/start') conn.send({ id: msg.id, result: { turn: { id: 'nt', status: 'inProgress' } } });
    },
    ask: { id: 'late', method: 'item/commandExecution/requestApproval', params: { threadId: 'native', command: 'ls' } },
  },
  {
    name: 'AGY',
    create: (spawnFn: SpawnFunction) => new AgyAcpAdapter({ spawnFn }),
    reply(conn: FakeServerConnection, msg: JsonObject) {
      const result = msg.method === 'initialize' ? { protocolVersion: 1, agentInfo: { version: '1.5.30' },
        agentCapabilities: { sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : msg.method === 'session/new' || msg.method === 'session/resume' ? { sessionId: 'native', modes: { currentModeId: 'auto' } }
        : msg.method === 'session/close' ? {} : undefined;
      if (result) conn.send({ jsonrpc: '2.0', id: msg.id, result });
    },
    ask: { jsonrpc: '2.0', id: 'late', method: 'session/request_permission', params: { sessionId: 'native', options: [] } },
  },
  {
    name: 'Claude Code',
    create: (spawnFn: SpawnFunction) => new ClaudeCodeAdapter({ spawnFn, env: {} }),
    reply(conn: FakeServerConnection, msg: JsonObject) {
      if (msg.type === 'control_request' && (msg.request as JsonObject).subtype === 'initialize')
        conn.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id,
          response: { claude_code_version: '2.1.358', sandbox_enabled: true, models: [] } } });
    },
    ask: { type: 'control_request', request_id: 'late', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } },
    // Claude Code takes the ID that Agora gives a new session.
    native: expect.stringMatching(/^[0-9a-f-]{36}$/),
  },
];

const sessionInput = (cwd = '/opt/agora-ws/proj-a') => ({
  hostSessionId: 'host', principal: makePrincipal(cwd), cwd, permissionMode: 'yolo' as const, systemPrompt: 'sys', mcpServers: [],
});

for (const engine of engines) {
  describe(engine.name + ' process failures', () => {
    it('ignores a request that arrives between the shutdown signal and the exit', async () => {
      let crash: unknown;
      const { spawnFn, connections } = createFakeSpawn(engine.reply, (conn) => void setTimeout(() => {
        // An exception in the reader reaches the writer here. With a real pipe it would end the daemon.
        try { conn.send(engine.ask); } catch (error) { crash = error; }
        conn.exit(null, 'SIGTERM');
      }, 5));
      const adapter = engine.create(spawnFn);
      await adapter.openSession(sessionInput());
      await adapter.closeSession('host');
      expect(crash).toBeUndefined();
      expect(connections[0]!.received.some((msg) => msg.id === 'late' || (msg.response as JsonObject | undefined)?.request_id === 'late')).toBe(false);
      await adapter.openSession(sessionInput());
      expect(connections).toHaveLength(2);
      await adapter.closeSession('host');
    });

    it('opens again as soon as a missing command is back', async () => {
      const { spawnFn, connections } = createFakeSpawn(engine.reply);
      let missing = true;
      const adapter = engine.create((command, args, options) => missing
        ? spawn(join(tmpdir(), 'agora-no-such-engine'), args, { ...options, cwd: tmpdir() }) as unknown as SpawnedProcessLike
        : spawnFn(command, args, options));
      await expect(adapter.openSession(sessionInput())).rejects.toThrow(/ENOENT/);
      missing = false;
      await expect(adapter.openSession(sessionInput())).resolves.toMatchObject({ nativeSessionId: 'native' in engine ? engine.native : 'native' });
      expect(connections).toHaveLength(1);
      await adapter.closeSession('host');
    });

    it('reports a session whose engine exited as not reusable and resumes it in a new process', async () => {
      const { spawnFn, connections } = createFakeSpawn(engine.reply);
      const adapter = engine.create(spawnFn);
      expect(adapter.isSessionReusable('host')).toBe(false);
      await adapter.openSession(sessionInput());
      expect(adapter.isSessionReusable('host')).toBe(true);
      connections[0]!.exit(1);
      expect(adapter.isSessionReusable('host')).toBe(false);
      await expect(adapter.openSession({ ...sessionInput(), resumeNativeSessionId: 'native' })).resolves.toMatchObject({ resumed: true });
      expect(adapter.isSessionReusable('host')).toBe(true);
      await adapter.closeSession('host');
    });
  });
}

describe('stdio transport failures', () => {
  it('survives a process without pipes that reports its error later', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: undefined, stdin: null, stdout: null, stderr: null, exitCode: null, signalCode: null, kill: () => false,
    }) as unknown as SpawnedProcessLike & EventEmitter;
    expect(() => new JsonRpcStdioTransport({ command: 'engine', args: [], cwd: tmpdir(), spawnFn: () => child })).toThrow(/stdio pipes/);
    expect(() => child.emit('error', new Error('spawn EMFILE'))).not.toThrow();
  });

  it('keeps the session when a single message cannot be handled', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'ping') conn.send({ id: msg.id, result: { ok: true } });
    });
    const transport = new JsonRpcStdioTransport({
      command: 'engine', args: [], cwd: tmpdir(), spawnFn,
      onNotification: () => { throw new Error('unexpected shape'); },
      onServerRequest: () => { throw new Error('unexpected question'); },
    });
    connections[0]!.send({ method: 'odd/notification', params: {} });
    connections[0]!.send({ id: 'q1', method: 'odd/question', params: {} });
    await expect(transport.request('ping', {})).resolves.toEqual({ ok: true });
    expect(connections[0]!.received).toContainEqual({ jsonrpc: '2.0', id: 'q1', error: { code: -32603, message: 'Request could not be handled' } });
    expect(transport.getStderrTail()).toContain('unexpected shape');
    await transport.close();
  });

  it('also ends commands that outlive a running turn', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-stop-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const script = join(dir, 'engine.mjs');
    // The command runs in its own process group, as engines start them, and the engine ignores every polite request.
    writeFileSync(script, `
      import { spawn } from 'node:child_process';
      import { createInterface } from 'node:readline';
      import { writeFileSync } from 'node:fs';
      process.on('SIGTERM', () => {});
      const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') send({ id, result: { userAgent: 'agora/0.171.0' } });
        if (method === 'config/read') send({id,result:{config:{}}});
        if (method === 'thread/start') send({ id, result: { thread: { id: 'native' }, approvalPolicy: params.approvalPolicy,
          activePermissionProfile:{id:params.permissions,extends:':workspace'},runtimeWorkspaceRoots:params.runtimeWorkspaceRoots,
          sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: true } } });
        if (method === 'turn/start') {
          const command = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
          writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(command.pid));
          send({ id, result: { turn: { id: 'nt', status: 'inProgress' } } });
        }
      });
      setInterval(() => {}, 1000);
    `);
    const adapter = new CodexAppServerAdapter({
      spawnFn: (_command, _args, options) => spawn(process.execPath, [script], options) as unknown as SpawnedProcessLike,
    });
    await adapter.openSession(sessionInput(dir));
    const events: AgoraEvent[] = [];
    const reading = (async () => {
      for await (const ev of adapter.startTurn('host', { turnId: 't1', prompt: 'build' })) events.push(ev);
    })();
    await vi.waitFor(() => expect(events.some((ev) => ev.type === 'turn.started')).toBe(true));
    const command = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    expect(() => process.kill(command, 0)).not.toThrow();
    await adapter.closeSession('host');
    await reading;
    expect(events.at(-1)).toMatchObject({ type: 'turn.cancelled', nativeStatus: 'process_terminated' });
    await vi.waitFor(() => expect(() => process.kill(command, 0)).toThrow(/ESRCH/));
  });
});
