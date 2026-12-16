import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it } from 'vitest';
import { AgyAcpAdapter } from '../agy/agy-adapter.js';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import type { JsonObject } from '../json-rpc-stdio.js';
import { createFakeSpawn, threadReply } from './fake-stdio-process.js';

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../fixtures');

interface RecordedEnvelope {
  direction: 'inbound' | 'outbound';
  envelope: JsonObject;
}

function makePrincipal(cwd = '/tmp/replay-proj'): AgentPrincipal {
  return {
    workspaceId: 'ws-replay',
    agentId: 'p1/w-replay',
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

describe('Recorded fixture replay & process crash contract tests', () => {
  it('replays recorded Codex 0.171.0 handshake + turn fixture end-to-end through CodexAppServerAdapter', async () => {
    const trace = JSON.parse(
      readFileSync(resolve(FIXTURES_DIR, 'codex-0.171.0-replay-sample.json'), 'utf8'),
    ) as RecordedEnvelope[];

    const initResp = trace.find((e) => e.direction === 'inbound' && e.envelope.id === 1)?.envelope.result;
    const threadStartResp = trace.find((e) => e.direction === 'inbound' && e.envelope.id === 2)?.envelope.result;
    const turnStartResp = trace.find((e) => e.direction === 'inbound' && e.envelope.id === 3)?.envelope.result;
    const turnNotifications = trace
      .filter((e) => e.direction === 'inbound' && typeof e.envelope.method === 'string')
      .map((e) => e.envelope);

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: initResp });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: threadStartResp });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: turnStartResp });
        for (const notif of turnNotifications) {
          conn.send(notif);
        }
      }
    });

    const adapter = new CodexAppServerAdapter({ spawnFn });
    const opened = await adapter.openSession({
      hostSessionId: 'replay-codex',
      principal: makePrincipal(),
      cwd: '/tmp/replay-proj',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      model: 'gpt-6.2-sol',
      effort: 'low',
      systemPrompt: 'codename AGORA_CODEX_739',
      mcpServers: [],
    });

    expect(opened.capabilities.engineVersion).toBe('0.171.0');

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('replay-codex', { turnId: 't1', prompt: 'codename?' })) {
      events.push(ev);
    }

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.finalText).toBe('AGORA_CODEX_739');
      expect(completed.usage?.turnUsage?.inputTokens).toBe(19187);
      expect(completed.usage?.contextWindowSize).toBe(570000);
    }
    await adapter.closeSession('replay-codex');
  });

  it('replays recorded AGY 1.5.21/1.5.30 handshake + turn fixture end-to-end through AgyAcpAdapter (including turnUsage)', async () => {
    const trace = JSON.parse(
      readFileSync(resolve(FIXTURES_DIR, 'agy-1.5.21-replay-sample.json'), 'utf8'),
    ) as RecordedEnvelope[];

    const initResp = trace.find((e) => e.direction === 'inbound' && e.envelope.id === 1)?.envelope.result;
    const sessionNewResp = trace.find((e) => e.direction === 'inbound' && e.envelope.id === 2)?.envelope.result;
    const promptResp = trace.find((e) => e.direction === 'inbound' && e.envelope.id === 4)?.envelope.result;
    const sessionUpdates = trace
      .filter((e) => e.direction === 'inbound' && e.envelope.method === 'session/update')
      .map((e) => e.envelope);

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: initResp });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: sessionNewResp });
      } else if (msg.method === 'session/set_model' || msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        for (const upd of sessionUpdates) {
          conn.send(upd);
        }
        conn.send({ jsonrpc: '2.0', id: msg.id, result: promptResp });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    const opened = await adapter.openSession({
      hostSessionId: 'replay-agy',
      principal: makePrincipal(),
      cwd: '/tmp/replay-proj',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      model: 'gemini-4-hydrogen-low',
      systemPrompt: 'codename AGORA_AGY_842',
      mcpServers: [],
    });

    expect(opened.capabilities.engineVersion).toBe('1.5.30');

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('replay-agy', { turnId: 't1', prompt: 'codename?' })) {
      events.push(ev);
    }

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.finalText).toBe('AGORA_AGY_842');
      expect(completed.usage?.contextUsedTokens).toBe(12042);
      expect(completed.usage?.contextWindowSize).toBe(1048576);
      expect(completed.usage?.turnUsage).toEqual({
        inputTokens: 11964,
        outputTokens: 78,
        cachedInputTokens: 0,
        reasoningOutputTokens: 68,
        totalTokens: 12042,
      });
    }
    await adapter.closeSession('replay-agy');
  });

  it('emits retriable turn.failed when either Codex or AGY child process crashes mid-turn', async () => {
    // Codex crash test
    const codexFake = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ id: msg.id, result: { userAgent: 'agent-agora/0.171.0' } });
      } else if (msg.method === 'thread/start') {
        conn.send({ id: msg.id, result: threadReply(msg, 'thr-crash') });
      } else if (msg.method === 'turn/start') {
        conn.send({ id: msg.id, result: { turn: { id: 'turn-crash' } } });
        conn.sendStderr('panic: simulated OOM\n');
        conn.exit(137, 'SIGKILL');
      }
    });
    const codex = new CodexAppServerAdapter({ spawnFn: codexFake.spawnFn });
    await codex.openSession({
      hostSessionId: 'crash-codex',
      principal: makePrincipal(),
      cwd: '/tmp/replay-proj',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });
    const codexEvents: AgoraEvent[] = [];
    for await (const ev of codex.startTurn('crash-codex', { turnId: 't-crash', prompt: 'boom' })) {
      codexEvents.push(ev);
    }
    const codexFail = codexEvents.at(-1);
    expect(codexFail?.type).toBe('turn.failed');
    if (codexFail?.type === 'turn.failed') {
      expect(codexFail.code).toBe('CODEX_PROCESS_EXITED');
      expect(codexFail.retriable).toBe(true);
      expect(codexFail.message).toContain('simulated OOM');
    }

    // AGY crash test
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
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-crash' } });
      } else if (msg.method === 'session/prompt') {
        conn.sendStderr('fatal: simulated worker crash\n');
        conn.exit(1, null);
      }
    });
    const agy = new AgyAcpAdapter({ spawnFn: agyFake.spawnFn });
    await agy.openSession({
      hostSessionId: 'crash-agy',
      principal: makePrincipal(),
      cwd: '/tmp/replay-proj',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });
    const agyEvents: AgoraEvent[] = [];
    for await (const ev of agy.startTurn('crash-agy', { turnId: 't-crash', prompt: 'boom' })) {
      agyEvents.push(ev);
    }
    const agyFail = agyEvents.at(-1);
    expect(agyFail?.type).toBe('turn.failed');
    if (agyFail?.type === 'turn.failed') {
      expect(agyFail.code).toBe('AGY_PROCESS_EXITED');
      expect(agyFail.retriable).toBe(true);
      expect(agyFail.message).toContain('simulated worker crash');
    }
  });
});
