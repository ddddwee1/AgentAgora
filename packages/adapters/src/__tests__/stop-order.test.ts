import { setTimeout as delay } from 'node:timers/promises';
import type { AgentPrincipal } from '@agora/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpAdapter } from '../agy/agy-adapter.js';
import { CodexAppServerAdapter } from '../codex/codex-adapter.js';
import { createFakeSpawn, threadReply } from './fake-stdio-process.js';

const steps: string[] = [];
let listed: object[] | null;
vi.mock('../process-tree.js', () => ({
  descendants: async () => { steps.push('list'); return listed; },
  killSurvivors: async (entries: object[]) => { await delay(20); steps.push('ended ' + entries.length); return true; },
}));

const cwd = '/opt/agora-ws/proj-a';
const principal: AgentPrincipal = {
  workspaceId: 'ws', agentId: 'p1/w1', role: 'worker', projectId: 'p1', generation: 1, allowedScopes: ['project:p1'],
  fileScope: { projectRoots: [cwd], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [cwd] },
};
// Both engines accept the turn and never finish it.
const engines = {
  codex: () => new CodexAppServerAdapter({ spawnFn: createFakeSpawn((conn, { id, method, ...rest }) => {
    if (method === 'initialize') conn.send({ id, result: { userAgent: 'agent-agora/0.171.0' } });
    else if (method === 'thread/start') conn.send({ id, result: threadReply({ method, ...rest }, 'native') });
    else if (method === 'turn/start') conn.send({ id, result: { turn: { id: 'turn', status: 'inProgress' } } });
  }).spawnFn }),
  agy: () => new AgyAcpAdapter({ spawnFn: createFakeSpawn((conn, { id, method }) => {
    if (method === 'initialize') conn.send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { version: '1.5.30' },
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
    else if (method === 'session/new') conn.send({ jsonrpc: '2.0', id, result: { sessionId: 'native', modes: { currentModeId: 'auto' } } });
    else if (method === 'session/close') { steps.push('session closed'); conn.send({ jsonrpc: '2.0', id, result: {} }); }
  }).spawnFn }),
};

describe.each(['codex', 'agy'] as const)('closing %s during a turn', (name) => {
  beforeEach(() => { steps.length = 0; });

  async function close() {
    const adapter = engines[name]();
    await adapter.openSession({ hostSessionId: 'host', principal, cwd, permissionMode: 'yolo', systemPrompt: 'sys', mcpServers: [] });
    const events = adapter.startTurn('host', { turnId: 't', prompt: 'work' });
    const reading = (async () => {
      for await (const ev of events) if (ev.type === 'turn.cancelled') steps.push(String(ev.nativeStatus));
    })();
    await delay(20);
    await adapter.closeSession('host');
    await reading;
  }

  it('reports the stop only after the commands of the turn have ended', async () => {
    listed = [{}];
    await close();
    // Closing the session can orphan a command, so it has to be found before.
    expect(steps).toEqual(['list', ...(name === 'agy' ? ['session closed'] : []), 'list', 'ended 2', 'process_terminated']);
  });

  it('leaves the outcome open when the commands cannot be listed', async () => {
    listed = null;
    await close();
    expect(steps.at(-1)).toBe('disconnected_unknown');
  });
});
