import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentPrincipal, AgoraEvent } from '@agora/protocol';
import { describe, expect, it } from 'vitest';
import { AgyAcpAdapter } from '../agy/agy-adapter.js';
import { AdapterCapabilityError, IsolationRequirementError } from '../contract.js';
import { createFakeSpawn } from './fake-stdio-process.js';

function makePrincipal(cwd = '/tmp/proj-b'): AgentPrincipal {
  return {
    workspaceId: 'ws-1',
    agentId: 'p2/w1-gemini',
    role: 'worker',
    projectId: 'p2',
    generation: 1,
    allowedScopes: ['project:p2'],
    fileScope: {
      projectRoots: [cwd],
      sharedReadOnlyDeps: [],
      runtimeReadOnlyDirs: [],
      writableRoots: [cwd],
    },
  };
}

const VALID_AGY_INIT = {
  protocolVersion: 1,
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
  agentCapabilities: {
    loadSession: true,
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
};

describe('AgyAcpAdapter contract tests', () => {
  it.each(['8.1.0-preview', undefined])('opens and resumes a compatible AGY session with version %s', async version => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      const send = (result: object) => conn.send({ jsonrpc: '2.0', id: msg.id, result });
      if (msg.method === 'initialize') send({ ...VALID_AGY_INIT, agentInfo: { version } });
      if (msg.method === 'session/new' || msg.method === 'session/resume')
        send({sessionId: 'session', modes: { currentModeId: 'plan' }});
      if (msg.method === 'session/close') send({});
    });
    const adapter = new AgyAcpAdapter({spawnFn});
    for (const resumeNativeSessionId of [undefined, 'session']) {
      const opened = await adapter.openSession({
        hostSessionId: 'future', principal: makePrincipal(), cwd: '/tmp/proj-b', permissionMode: 'plan',
        requestedIsolationMode: 'write-sandboxed', systemPrompt: '', resumeNativeSessionId,
        mcpServers: [
          {transport:'stdio',name:'agora',command:'node',args:['bridge'],env:{AGORA_AGENT_TOKEN:'fixture'}},
          {transport:'stdio',name:'other',command:'node',args:['extra'],env:{}},
        ],
      });
      expect(opened.capabilities).toMatchObject({ engineVersion: version ?? 'unknown', verifiedWriteIsolation: 'configured' });
      expect(opened.resumed).toBe(!!resumeNativeSessionId);
      const method = resumeNativeSessionId ? 'session/resume' : 'session/new';
      expect(connections.at(-1)!.received.find(r=>r.method===method)?.params).toMatchObject({
        _meta:{antigravity:{eagerMcpServers:['agora']}},
      });
      expect(connections.at(-1)!.args).toContain('--sandbox');
      await adapter.closeSession('future');
    }
  });

  it.each([1, 2])('refuses a missing plan mode or an incompatible ACP protocol (%i)', async protocolVersion => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') conn.send({ id: msg.id, result: { ...VALID_AGY_INIT, protocolVersion } });
      if (msg.method === 'session/new') conn.send({ id: msg.id, result: { sessionId: 's', modes: { currentModeId: 'auto' } } });
    });
    await expect(new AgyAcpAdapter({spawnFn}).openSession({
      hostSessionId: 'deny', principal: makePrincipal(), cwd: '/tmp/proj-b', permissionMode: 'plan',
      requestedIsolationMode: 'write-sandboxed', systemPrompt: '', mcpServers: [],
    })).rejects.toThrow(AdapterCapabilityError);
    expect(connections[0]!.received.some(m => m.method === 'session/prompt')).toBe(false);
    expect(connections[0]!.received.some(m => m.method === 'session/new')).toBe(protocolVersion === 1);
  });

  it('fails fast when AGY ACP server does not advertise _meta.antigravity.systemPrompt.append === true', async () => {
    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.2.1' },
            agentCapabilities: { _meta: {} },
          },
        });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    await expect(
      adapter.openSession({
        hostSessionId: 'old-agy',
        principal: makePrincipal(),
        cwd: '/tmp/proj-b',
        requestedIsolationMode: 'write-sandboxed',
        permissionMode: 'ask',
        systemPrompt: 'Role: p2/w1-gemini',
        mcpServers: [],
      }),
    ).rejects.toThrow(AdapterCapabilityError);
  });

  it('enforces strict isolation refusal, injects systemPrompt.append and MCP servers, and configures model/mode', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-sess-1',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon-high',
                options: [{ value: 'gemini-4-neon-high' }, { value: 'gemini-4-neon-medium' }],
              },
              {
                id: 'thought_level',
                currentValue: 'high',
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
            ],
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'plan', name: 'Plan' },
                { id: 'accept-edits', name: 'Accept Edits' },
              ],
            },
          },
        });
      } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode' || msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });

    await expect(
      adapter.openSession({
        hostSessionId: 'strict-fail',
        principal: makePrincipal(),
        cwd: '/tmp/proj-b',
        requestedIsolationMode: 'strict',
        permissionMode: 'ask',
        systemPrompt: 'sys',
        mcpServers: [],
      }),
    ).rejects.toThrow(IsolationRequirementError);

    const opened = await adapter.openSession({
      hostSessionId: 'agy-1',
      principal: makePrincipal(),
      cwd: '/tmp/proj-b',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'plan',
      model: 'gemini-4-neon-medium',
      effort: 'low',
      systemPrompt: 'Role: p2/w1-gemini',
      mcpServers: [
        {
          transport: 'stdio',
          name: 'agora',
          command: 'node',
          args: ['mcp.js'],
          env: { AGORA_AGENT_TOKEN: 'tok-p2' },
        },
      ],
    });

    expect(opened.nativeSessionId).toBe('acp-sess-1');
    expect(opened.capabilities.engineVersion).toBe('1.5.30');
    expect(opened.capabilities.verifiedWriteIsolation).toBe('configured');
    expect(opened.capabilities.verifiedReadIsolation).toBe('advisory');

    const conn = connections[1]!;
    expect(conn.args).toContain('--process-per-session');
    expect(conn.args).toContain('--sandbox');

    const sessionNew = conn.received.find((m) => m.method === 'session/new');
    expect(sessionNew?.params).toEqual({
      cwd: '/tmp/proj-b',
      mcpServers: [{ name: 'agora', command: 'node', args: ['mcp.js'], env: [{ name: 'AGORA_AGENT_TOKEN', value: 'tok-p2' }] }],
      _meta: { antigravity: { systemPrompt: { append: 'Role: p2/w1-gemini' }, eagerMcpServers: ['agora'] } },
    });

    const setModel = conn.received.find(
      (m) => m.method === 'session/set_config_option' && (m.params as Record<string, unknown>).configId === 'model',
    );
    expect((setModel?.params as Record<string, unknown>)?.value).toBe('gemini-4-neon-medium');

    const setMode = conn.received.find((m) => m.method === 'session/set_mode');
    expect((setMode?.params as Record<string, unknown>)?.modeId).toBe('plan');

    await adapter.closeSession('agy-1');
  });

  it('streams chunks, deduplicates single-shot completed tool_call, handles interactive permission approval and steerTurn', async () => {
    const permissionResponses: Array<{ id: unknown; result: unknown }> = [];
    let promptRpcId: unknown;

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-2' } });
      } else if (msg.method === 'session/prompt') {
        const promptBlocks = ((msg.params as Record<string, unknown>).prompt as Array<{ text: string }>)[0]!.text;
        if (promptBlocks === 'steer note') {
          conn.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        promptRpcId = msg.id;
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'inspecting...' } },
          },
        });
        // Agent-initiated permission request with string ID
        conn.send({
          jsonrpc: '2.0',
          id: 'perm-str-1',
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-sess-2',
            toolCall: { title: 'Run git status', kind: 'execute', rawInput: { CommandLine: 'git status' } },
            options: [
              { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'opt-deny', kind: 'reject_once', name: 'Reject' },
            ],
          },
        });
      } else if (msg.id === 'perm-str-1' && msg.result) {
        permissionResponses.push({ id: msg.id, result: msg.result });
        // Single-shot completed tool_call should emit both tool.started and tool.completed
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'run_command',
              status: 'completed',
              rawOutput: 'clean tree',
            },
          },
        });
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working tree clean.' } },
          },
        });
        conn.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp-sess-2',
            update: {
              sessionUpdate: 'usage_update',
              used: 4200,
              size: 1000000,
              totalTokens: 4500,
              _meta: {
                antigravity: {
                  turnUsage: {
                    inputTokens: 4100,
                    outputTokens: 100,
                    cachedReadTokens: 300,
                    thoughtTokens: 40,
                    totalTokens: 4200,
                  },
                },
              },
            },
          },
        });
        conn.send({
          jsonrpc: '2.0',
          id: promptRpcId,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 4100, outputTokens: 100, cachedReadTokens: 300, thoughtTokens: 40, totalTokens: 4200 },
          },
        });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'agy-2',
      principal: makePrincipal(),
      cwd: '/tmp/proj-b',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('agy-2', { turnId: 't-1', prompt: 'check repo' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(ev.ref.nativeRequestId).toBe('perm-str-1');
        expect(await adapter.steerTurn('agy-2', 't-1', 'steer note')).toBe('accepted');
        expect(await adapter.respondApproval('agy-2', ev.ref, 'allow_once')).toBe('sent_unconfirmed');
        expect(await adapter.respondApproval('agy-2', ev.ref, 'deny')).toBe('stale');
      }
    }

    expect(permissionResponses).toEqual([
      { id: 'perm-str-1', result: { outcome: { outcome: 'selected', optionId: 'opt-allow' } } },
    ]);

    const started = events.find((e) => e.type === 'turn.started');
    expect(started?.type === 'turn.started' ? started.nativeTurnOrRpcId : undefined).toBe(promptRpcId);

    expect(events.filter((e) => e.type === 'tool.started')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'tool.completed')).toHaveLength(1);

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type === 'turn.completed' ? completed.finalText : '').toBe('Working tree clean.');
    expect(completed?.type === 'turn.completed' ? completed.usage?.contextUsedTokens : undefined).toBe(4200);
    expect(completed?.type === 'turn.completed' ? completed.usage?.contextWindowSize : undefined).toBe(1000000);
    expect(completed?.type === 'turn.completed' ? completed.usage?.turnUsage : undefined).toEqual({
      inputTokens: 4100,
      outputTokens: 100,
      cachedInputTokens: 300,
      reasoningOutputTokens: 40,
      totalTokens: 4200,
    });

    await adapter.closeSession('agy-2');
  });

  it('follows ACP v1 cancellation spec: replies cancelled to pending permissions BEFORE session/cancel', async () => {
    const order: string[] = [];
    let promptRpcId: unknown;

    const { spawnFn } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-cancel' } });
      } else if (msg.method === 'session/prompt') {
        promptRpcId = msg.id;
        conn.send({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: {
            sessionId: 'acp-cancel',
            toolCall: { title: 'Edit file', kind: 'edit' },
            options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
          },
        });
      } else if (msg.id === 99 && msg.result) {
        order.push(`perm:${JSON.stringify(msg.result)}`);
      } else if (msg.method === 'session/cancel') {
        order.push('session/cancel');
        conn.send({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'cancelled' } });
      } else if (msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn });
    await adapter.openSession({
      hostSessionId: 'agy-c',
      principal: makePrincipal(),
      cwd: '/tmp/proj-b',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const events: AgoraEvent[] = [];
    for await (const ev of adapter.startTurn('agy-c', { turnId: 'tc', prompt: 'edit' })) {
      events.push(ev);
      if (ev.type === 'approval.requested') {
        expect(await adapter.cancelTurn('agy-c', 'tc')).toBe('cancelling');
      }
    }

    expect(order).toEqual(['perm:{"outcome":{"outcome":"cancelled"}}', 'session/cancel']);
    expect(events.at(-1)?.type).toBe('turn.cancelled');
    expect(await adapter.cancelTurn('agy-c', 'tc')).toBe('already_ended');

    await adapter.closeSession('agy-c');
  });

  it('supports full-slug models.availableModels via session/set_model and isolates + cleans up --cli_dir_name settings', async () => {
    const { spawnFn, connections } = createFakeSpawn((conn, msg) => {
      if (msg.method === 'initialize') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: VALID_AGY_INIT });
      } else if (msg.method === 'session/new') {
        conn.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-slug-1',
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' },
                { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen Low' },
              ],
            },
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }],
              },
            ],
          },
        });
      } else if (msg.method === 'session/set_model' || msg.method === 'session/close') {
        conn.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    });

    const adapter = new AgyAcpAdapter({ spawnFn, isolateSettingsProfile: true });
    await adapter.openSession({
      hostSessionId: 'agy-slug',
      principal: makePrincipal('/tmp/proj-slug'),
      cwd: '/tmp/proj-slug',
      requestedIsolationMode: 'write-sandboxed',
      permissionMode: 'ask',
      model: 'gemini-4-hydrogen-low',
      systemPrompt: 'sys',
      mcpServers: [],
    });

    const conn = connections[0]!;
    const cliDirArg = conn.args.find((a) => a.startsWith('--cli_dir_name='));
    expect(cliDirArg).toBeDefined();
    const cliDirName = cliDirArg!.slice('--cli_dir_name='.length);
    const settingsDir = join(homedir(), '.gemini', 'antigravity-cli', cliDirName);
    const settingsPath = join(settingsDir, 'settings.json');
    expect(existsSync(settingsPath)).toBe(true);

    const parsedSettings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(parsedSettings.toolPermission).toBe('request-review');
    expect(parsedSettings.enableTerminalSandbox).toBe(true);
    expect(parsedSettings.allowNonWorkspaceAccess).toBe(false);

    const setModel = conn.received.find((m) => m.method === 'session/set_model');
    expect(setModel?.params).toEqual({ sessionId: 'acp-slug-1', modelId: 'gemini-4-hydrogen-low' });

    await adapter.closeSession('agy-slug');
    expect(existsSync(settingsDir)).toBe(false);
  });
});

const agyWarning = '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.';

it.each([
  [agyWarning, 'end_turn', 'AGY_INVALID_ARGUMENT'],
  ['\n⚠️ RESOURCE_EXHAUSTED (code 429): private engine detail.\n', 'end_turn', 'AGY_RESOURCE_EXHAUSTED'],
  ['partial output', 'max_tokens', 'AGY_INCOMPLETE'],
  ['partial output', 'error', 'AGY_INCOMPLETE'],
  ['说明\n' + agyWarning + '\n以上为示例。', 'end_turn', ''],
  ['⚠ 注意事项', 'end_turn', ''],
  ['INVALID_ARGUMENT (code 400): an example', 'end_turn', ''],
])('classifies AGY terminal envelopes without treating quoted warnings as failures (%s, %s)', async (text, stopReason, code) => {
  const {spawnFn} = createFakeSpawn((conn, msg) => {
    const send = (result: object) => conn.send({jsonrpc:'2.0', id:msg.id, result});
    if (msg.method === 'initialize') send(VALID_AGY_INIT);
    if (msg.method === 'session/new') send({sessionId:'s'});
    if (msg.method === 'session/prompt') {
      for (const chunk of [text.slice(0,9),text.slice(9)]) conn.send({
        jsonrpc:'2.0', method:'session/update', params:{sessionId:'s',
          update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:chunk}}},
      });
      send({stopReason, usage:{inputTokens:125,outputTokens:5}});
    }
    if (msg.method === 'session/close') send({});
  });
  const adapter = new AgyAcpAdapter({spawnFn});
  await adapter.openSession({hostSessionId:'h', principal:makePrincipal(), cwd:'/tmp/proj-b',
    requestedIsolationMode:'write-sandboxed',permissionMode:'ask',systemPrompt:'',mcpServers:[]});
  const events: AgoraEvent[] = [];
  try {
    for await (const event of adapter.startTurn('h', {turnId:'t',prompt:'test'})) events.push(event);
  } finally { await adapter.closeSession('h'); }
  expect(events.filter(e=>e.type==='message.final')).toHaveLength(code ? 0 : 1);
  const last = events.at(-1);
  expect(last).toMatchObject(code ? {type:'turn.failed', code, retriable:false} : {type:'turn.completed', finalText:text});
  expect(last).toMatchObject({usage:{turnUsage:{inputTokens:125,outputTokens:5}}});
  expect(JSON.stringify(last)).not.toContain('private engine detail');
});

it('normalizes a 400 RPC rejection without relaying its upstream detail', async () => {
  const {spawnFn} = createFakeSpawn((conn, msg) => {
    const send = (result: object) => conn.send({jsonrpc:'2.0', id:msg.id, result});
    if (msg.method === 'initialize') send(VALID_AGY_INIT);
    if (msg.method === 'session/new') send({sessionId:'demo'});
    if (msg.method === 'session/prompt') conn.send({jsonrpc:'2.0', id:msg.id,
      error:{code:400,message:'private upstream detail'}});
    if (msg.method === 'session/close') send({});
  });
  const adapter=new AgyAcpAdapter({spawnFn});
  await adapter.openSession({hostSessionId:'h', principal:makePrincipal(), cwd:'/tmp/proj-b',
    requestedIsolationMode:'write-sandboxed',permissionMode:'ask',systemPrompt:'',mcpServers:[]});
  const events: AgoraEvent[] = [];
  try {
    for await (const event of adapter.startTurn('h',{turnId:'t',prompt:'test'})) events.push(event);
  } finally { await adapter.closeSession('h'); }
  expect(events.at(-1)).toMatchObject({type:'turn.failed',code:'AGY_INVALID_ARGUMENT',retriable:false});
  expect(JSON.stringify(events)).not.toContain('private upstream detail');
});
