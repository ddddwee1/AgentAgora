// The Claude Code adapter against a stand-in for the `claude` CLI. The messages follow transcripts recorded from
// Claude Code 2.1.358. No test starts the real CLI.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPrincipal, AgoraEvent, McpServerSpec } from '@agora/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ClaudeCodeAdapter } from '../claude/claude-adapter.js';
import { claudeEnvironment, claudeSessionVariables, projectInstructions } from '../claude/claude-event-mapper.js';
import { AdapterCapabilityError } from '../contract.js';
import { type JsonObject } from '../json-rpc-stdio.js';
import { parseClaudeCatalog, readClaudeModels } from '../model-catalog.js';
import { createFakeSpawn, type FakeServerConnection } from './fake-stdio-process.js';

const CWD = '/srv/projects/demo/.agora/worktrees/task-1';

function principal(cwd = CWD): AgentPrincipal {
  return {
    workspaceId: 'ws-1', agentId: 'core/a', role: 'worker', projectId: 'core', generation: 1, allowedScopes: ['project:core'],
    fileScope: { projectRoots: [cwd], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [cwd] },
  };
}

const MODELS = [
  { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', overflow: true },
];

// A member's key, made afresh: no fixed secret sits in the repository.
const KEY = randomUUID();
const AGORA: McpServerSpec = { transport: 'stdio', name: 'agora', command: '/usr/bin/node', args: ['bridge.js'], env: { AGORA_AGENT_TOKEN: KEY } };

type Responder = (conn: FakeServerConnection, msg: JsonObject) => void;

/** Answers initialize as Claude Code does. Further messages go to `then`. */
function claudeCli(then: Responder = () => {}, init: JsonObject = {}) {
  return createFakeSpawn((conn, msg) => {
    if (msg.type === 'control_request' && (msg.request as JsonObject)?.subtype === 'initialize') {
      conn.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {
        claude_code_version: '2.1.358', models: MODELS,
        account: { email: 'someone@example.invalid', subscriptionType: 'Claude Max' }, ...init,
      } } });
      return;
    }
    then(conn, msg);
  });
}

const session = (conn: FakeServerConnection) => conn.args[conn.args.indexOf('--session-id') + 1] ?? conn.args[conn.args.indexOf('--resume') + 1];
const result = (conn: FakeServerConnection, ids: string[], extra: JsonObject = {}) => conn.send({
  type: 'result', subtype: 'success', is_error: false, result: 'Done.', terminal_reason: 'completed', user_message_uuids: ids,
  usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 30, output_tokens_details: { thinking_tokens: 5 } },
  modelUsage: { 'claude-opus-5-6': { inputTokens: 4, outputTokens: 60, cacheReadInputTokens: 4000, cacheCreationInputTokens: 200, thinkingTokens: 5, contextWindow: 1000000 } },
  session_id: session(conn), ...extra,
});
const reply = (conn: FakeServerConnection, text: string) => {
  conn.send({ type: 'system', subtype: 'init', model: 'claude-opus-5-6', session_id: session(conn), tools: ['Bash'], mcp_servers: [] });
  for (const part of [text.slice(0, 3), text.slice(3)])
    conn.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } }, parent_tool_use_id: null });
  conn.send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }],
    usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 30 } }, parent_tool_use_id: null });
};
/** Every tool runs without asking. Only a question to the user has to reach Agora. */
const FULL_ACCESS = { sandbox: { enabled: false }, permissions: {
  allow: ['Bash', 'Glob', 'Grep', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebSearch', 'WebFetch', 'mcp__agora'] } };
const isUser = (msg: JsonObject) => msg.type === 'user';
const text = (msg: JsonObject) => String((msg.message as JsonObject)?.content ?? '');

async function open(adapter: ClaudeCodeAdapter, extra: Partial<Parameters<ClaudeCodeAdapter['openSession']>[0]> = {}) {
  return adapter.openSession({
    hostSessionId: 'ws-1:core/a', principal: principal(), cwd: CWD, systemPrompt: 'You are core/a.',
    model: 'claude-opus-5-6', effort: 'high', mcpServers: [AGORA], autoApproveDelivery: true, ...extra,
  });
}

async function collect(stream: AsyncIterable<AgoraEvent>, onEvent?: (ev: AgoraEvent) => void) {
  const events: AgoraEvent[] = [];
  for await (const ev of stream) {
    events.push(ev);
    onEvent?.(ev);
  }
  return events;
}

describe('ClaudeCodeAdapter', () => {
  it('removes built-in tools and disallows inherited MCP during knowledge review',async()=>{
    const {spawnFn,connections}=claudeCli();
    const adapter=new ClaudeCodeAdapter({spawnFn});
    const member=principal();
    member.fileScope.writableRoots.length=0;
    const review={knowledgeReview:true,principal:member,autoApproveDelivery:false};
    await expect(open(adapter,review)).rejects.toThrow(/isolated/);
    await open(adapter,{...review,mcpServers:[]});
    const args=connections[0]!.args;
    expect(args).toContain('--tools');
    expect(args[args.indexOf('--tools')+1]).toBe('');
    await adapter.closeSession('ws-1:core/a');
  });

  it('starts claude with its settings and the member token on stdin, never on the command line', async () => {
    const { spawnFn, connections } = claudeCli();
    const env = { PATH: '/usr/bin', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'outer', CLAUDE_CODE_MESSAGING_TOKEN: randomUUID(),
      CLAUDE_CODE_USE_BEDROCK: '1', NODE_OPTIONS: '--inspect', HOME: '/srv/home' };
    const adapter = new ClaudeCodeAdapter({ spawnFn, env });
    const opened = await open(adapter);
    const conn = connections[0]!;
    expect(conn.command).toBe('claude');
    expect(conn.args).toEqual(expect.arrayContaining(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--permission-prompt-tool=stdio', '--await-initialize', '--initialize-fields', 'settings', '--strict-mcp-config',
      '--permission-mode', 'default', '--model', 'claude-opus-5-6', '--effort', 'high']));
    // No settings file of the project or the user applies.
    expect(conn.args[conn.args.indexOf('--setting-sources') + 1]).toBe('');
    expect(conn.args.join(' ')).not.toContain(KEY);
    expect(opened.nativeSessionId).toBe(session(conn));
    // The outer session's variables and the Daemon's NODE_OPTIONS stay behind. The user's own choices pass.
    expect(conn.options.env).toEqual({ PATH: '/usr/bin', HOME: '/srv/home', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      AGORA_MEMBER_OF: expect.any(String) });
    expect(conn.received[0]!.request).toMatchObject({
      subtype: 'initialize', appendSystemPrompt: 'You are core/a.',
      mcpServers: { agora: { type: 'stdio', command: '/usr/bin/node', args: ['bridge.js'],
        env: { AGORA_AGENT_TOKEN: KEY }, alwaysLoad: true } },
      settings: FULL_ACCESS,
    });
    expect(opened).toMatchObject({ confirmedModel: 'claude-opus-5-6', resumed: false,
      capabilities: { engineKind: 'claude-code', engineVersion: '2.1.358', access: 'full' } });
    await adapter.closeSession('ws-1:core/a');
  });

  it('resumes a session with the same rights', async () => {
    const { spawnFn, connections } = claudeCli();
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: { HOME: '/srv/home', CLAUDE_CONFIG_DIR: '/srv/claude' } });
    const opened = await open(adapter, { resumeNativeSessionId: 'f2f6c7f4-0000-4000-8000-000000000001' });
    const conn = connections[0]!;
    expect(conn.args).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--resume', 'f2f6c7f4-0000-4000-8000-000000000001']));
    expect(conn.args).not.toContain('--session-id');
    expect((conn.received[0]!.request as JsonObject).settings).toEqual(FULL_ACCESS);
    expect(opened).toMatchObject({ nativeSessionId: 'f2f6c7f4-0000-4000-8000-000000000001', resumed: true });
    await adapter.closeSession('ws-1:core/a');
  });

  it('names the variables of another Claude Code session, and keeps the user\'s settings for Claude Code', () => {
    expect(claudeSessionVariables({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'a', CLAUDE_CODE_MESSAGING_SOCKET: '/s',
      CLAUDE_CODE_MESSAGING_TOKEN: 't', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_PID: '1', CLAUDE_EFFORT: 'max',
      CLAUDE_CODE_SSE_PORT: '1234', CLAUDE_CODE_CHILD_SESSION: '1', AI_AGENT: 'claude-code', CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_CODE_CLIENT_CERT: '/cert.pem', CLAUDE_CODE_SHELL_PREFIX: 'x', CLAUDE_CONFIG_DIR: '/c',
      CODEX_HOME: '/x', PATH: '/usr/bin' }).sort()).toEqual(['AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_EFFORT_LEVEL',
      'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SSE_PORT',
      'CLAUDE_EFFORT', 'CLAUDE_PID']);
  });

  it('refuses a session with a model Claude Code does not offer', async () => {
    const { spawnFn } = claudeCli();
    await expect(open(new ClaudeCodeAdapter({ spawnFn, env: {} }), { model: 'claude-unknown-1' })).rejects.toBeInstanceOf(AdapterCapabilityError);
  });

  it('streams a reply and ends the turn with its usage', async () => {
    const { spawnFn, connections } = claudeCli((conn, msg) => {
      if (!isUser(msg)) return;
      reply(conn, 'Hello there.');
      result(conn, [msg.uuid as string], { result: 'Hello there.' });
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Say hello.' }));
    // The queue joins text that the consumer has not taken yet.
    expect([...new Set(events.map((e) => e.type))]).toEqual(['turn.started', 'message.delta', 'message.final', 'turn.completed']);
    expect(events.map((e) => (e.type === 'message.delta' ? e.delta : '')).join('')).toBe('Hello there.');
    const sent = connections[0]!.received.find(isUser)!;
    expect(sent).toMatchObject({ message: { role: 'user', content: 'Say hello.' }, parent_tool_use_id: null });
    expect(events.at(-1)).toMatchObject({
      finalText: 'Hello there.', nativeStatus: 'completed',
      usage: { turnUsage: { inputTokens: 102, cachedInputTokens: 2000, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 2132 },
        sessionCumulativeUsage: { inputTokens: 204, cachedInputTokens: 4000, outputTokens: 60 },
        // The last request to the model: what the conversation fills of its window.
        contextUsedTokens: 2102, contextWindowSize: 1000000 },
    });
    await adapter.closeSession('ws-1:core/a');
  });

  it('hands over a command that Claude Code asks about, and passes on the answer', async () => {
    let decision: JsonObject | undefined;
    const input = { command: 'cp check.sh .git/hooks/pre-commit', description: 'Install the hook' };
    const { spawnFn } = claudeCli((conn, msg) => {
      if (isUser(msg)) {
        conn.send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input }] }, parent_tool_use_id: null });
        conn.send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash',
          input, description: input.description, tool_use_id: 'toolu_1',
          permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'cp *' }], behavior: 'allow', destination: 'localSettings' }] } });
        (conn as { uuid?: unknown }).uuid = msg.uuid;
      }
      if (msg.type === 'control_response') {
        decision = (msg.response as JsonObject).response as JsonObject;
        conn.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '', is_error: false }] }, parent_tool_use_id: null });
        result(conn, [(conn as { uuid?: string }).uuid!]);
      }
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    let unknown: Promise<string> | undefined;
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Install the hook.' }), (ev) => {
      if (ev.type !== 'approval.requested') return;
      unknown = adapter.respondApproval('ws-1:core/a', ev.ref, { optionId: 'allow_always' });
      void adapter.respondApproval('ws-1:core/a', ev.ref, 'allow_once');
    });
    const approval = events.find((e) => e.type === 'approval.requested');
    expect(approval).toMatchObject({ kind: 'command', command: input.command, summary: input.command, cwd: CWD,
      options: [{ id: 'allow_once' }, { id: 'allow_session' }, { id: 'deny' }] });
    expect(await unknown).toBe('unmatched_option');
    expect(decision).toEqual({ behavior: 'allow', updatedInput: input });
    expect(events.filter((e) => e.type.startsWith('tool.'))).toMatchObject([
      { type: 'tool.started', toolCallId: 'toolu_1', toolName: 'Bash', source: 'native' },
      { type: 'tool.completed', toolCallId: 'toolu_1', toolName: 'Bash', status: 'ok' },
    ]);
    // The result of the tool call shows that the engine has the answer.
    expect(events.filter((e) => e.type === 'approval.resolved')).toMatchObject([{ deliveryState: 'engine_confirmed', ref: approval!.ref }]);
    await expect(adapter.respondApproval('ws-1:core/a', approval!.ref, 'deny')).resolves.toBe('stale');
    expect(events.at(-1)!.type).toBe('turn.completed');
    await adapter.closeSession('ws-1:core/a');
  });

  it('recognizes masked SSH failures per call without inventing a pipeline exit code', async () => {
    const diagnostic = 'ssh: connect to host build-host port 22: Operation not permitted';
    const warning = 'Control socket connect(socket): Operation not permitted';
    const cases = [
      { command: 'ssh build-host uname 2>&1 | head -n 2', content: warning+'\n'+diagnostic },
      { command: '/usr/bin/ssh build-host pwd | tail', content: warning+'\nconnected' },
      { command: 'cat test.log | head', content: diagnostic },
      { command: 'set -o pipefail; ssh build-host pwd | head', content: 'Exit code 255\n'+diagnostic, error: true },
      { command: 'echo "Exit code 1"', content: 'Exit code 1' },
      { command: 'ssh build-host true || echo skipped', content: diagnostic+'\nskipped' },
    ];
    const { spawnFn } = claudeCli((conn, msg) => {
      if (!isUser(msg)) return;
      conn.send({ type:'assistant', message:{content:cases.map(({command}, i)=>
        ({type:'tool_use', id:String(i), name:'Bash', input:{command}}))} });
      conn.send({ type:'user', message:{content:cases.map(({content,error}, i)=>
        ({type:'tool_result', tool_use_id:String(i), content, is_error:!!error})).reverse()} });
      result(conn,[String(msg.uuid)]);
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events=await collect(adapter.startTurn('ws-1:core/a',{turnId:'t1',prompt:'Test reports.'}));
    const ends=events.filter(e=>e.type==='tool.completed').reverse();
    expect(ends.map(e=>e.status)).toEqual(['error','ok','ok','error','ok','ok']);
    expect(ends[0]).toMatchObject({providerStatus:'ok',status:'error'});
    expect(ends[3]).toMatchObject({providerStatus:'error',exitCode:255});
    expect(ends.filter(e=>e.exitCode!==undefined)).toHaveLength(1);
    await adapter.closeSession('ws-1:core/a');
  });

  it('keeps a lasting answer to the tool that asked and to the session, and refuses a command it cannot show', async () => {
    const answers = new Map<unknown, JsonObject>();
    const ask = (conn: FakeServerConnection, id: string, tool: string, input: JsonObject, suggestions: JsonObject[] = []) =>
      conn.send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input,
        tool_use_id: 'toolu_' + id, permission_suggestions: suggestions } });
    let turn: string | undefined;
    const { spawnFn } = claudeCli((conn, msg) => {
      if (isUser(msg)) {
        ask(conn, 'a', 'Edit', { file_path: CWD + '/.claude/settings.json', old_string: 'a', new_string: 'b' }, [
          { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Edit', ruleContent: '/.claude/**' }] },
          { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'cp *' }] }]);
        ask(conn, 'b', 'Bash', { command: '  ', description: 'Check host' });
        turn = msg.uuid as string;
      }
      if (msg.type === 'control_response') {
        const { request_id, response } = msg.response as { request_id: string; response: JsonObject };
        answers.set(request_id, response);
        if (answers.size === 2) result(conn, [turn!]);
      }
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't', prompt: 'Work.' }), (ev) => {
      if (ev.type === 'approval.requested') void adapter.respondApproval('ws-1:core/a', ev.ref, 'allow_session');
    });
    expect(events.filter((e) => e.type === 'approval.requested')).toMatchObject([{ kind: 'file_change', summary: 'Edit ' + CWD + '/.claude/settings.json',
      rawParams: { toolCall: { locations: [{ path: CWD + '/.claude/settings.json' }] } } }]);
    await adapter.closeSession('ws-1:core/a');
    // Nothing enters the user's settings.
    expect(answers.get('a')).toMatchObject({ behavior: 'allow',
      updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Edit', ruleContent: '/.claude/**' }] }] });
    expect(answers.get('b')).toMatchObject({ behavior: 'deny' });
  });

  it('keeps one turn open across a message sent while the engine works', async () => {
    const seen: string[] = [];
    const { spawnFn, connections } = claudeCli((conn, msg) => {
      if (!isUser(msg)) return;
      seen.push(msg.uuid as string);
      if (seen.length === 1) {
        conn.send({ type: 'command_lifecycle', command_uuid: msg.uuid, state: 'started' });
        reply(conn, 'Working.');
        return;
      }
      // The engine ends its first turn and answers the second message in a turn of its own.
      conn.send({ type: 'command_lifecycle', command_uuid: msg.uuid, state: 'queued' });
      result(conn, [seen[0]!], { result: 'Working.', terminal_reason: 'aborted_streaming' });
      conn.send({ type: 'command_lifecycle', command_uuid: seen[0], state: 'cancelled' });
      conn.send({ type: 'command_lifecycle', command_uuid: msg.uuid, state: 'started' });
      reply(conn, 'Also STEERED.');
      result(conn, [msg.uuid as string], { result: 'Also STEERED.' });
      conn.send({ type: 'command_lifecycle', command_uuid: msg.uuid, state: 'completed' });
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    let steered: string | undefined;
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Count.' }), (ev) => {
      if (ev.type === 'message.final' && !steered) {
        steered = 'pending';
        void adapter.steerTurn('ws-1:core/a', 't1', 'Also say STEERED.').then((r) => { steered = r; });
      }
    });
    expect(steered).toBe('accepted');
    expect(events.filter((e) => e.type === 'turn.completed')).toEqual([expect.objectContaining({ finalText: 'Also STEERED.' })]);
    expect(text(connections[0]!.received.filter(isUser)[1]!)).toBe('Also say STEERED.');
    // Both results count toward the usage of the turn.
    expect(events.at(-1)).toMatchObject({ usage: { turnUsage: { outputTokens: 60 } } });
    await adapter.closeSession('ws-1:core/a');
  });

  it.each([
    ['an approval', 'Bash', { command: 'rm -rf build' }, { type: 'approval.requested', kind: 'command' }],
    // The turn ends for a question to the user. The answer goes to the next one.
    ['a question', 'AskUserQuestion', { questions: [{ question: 'Red or blue?', header: 'Color', options: [{ label: 'Red', description: 'Warm.' }, { label: 'Blue' }] }] },
      { type: 'user_input.requested', isBlocking: true, questions: [{ id: 'q0', question: 'Red or blue?', header: 'Color', options: [{ label: 'Red', description: 'Warm.' }, { label: 'Blue' }] }] }],
  ])('interrupts a turn that waits for %s, declines it and drops messages the engine has not read', async (_what, tool, input, asked) => {
    const sent: JsonObject[] = [];
    const { spawnFn } = claudeCli((conn, msg) => {
      sent.push(msg);
      if (isUser(msg)) conn.send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: tool,
        input, tool_use_id: 'toolu_1' } });
      if (msg.type === 'control_request' && (msg.request as JsonObject).subtype === 'interrupt') {
        conn.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } } });
        conn.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, parent_tool_use_id: null });
        conn.send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], usage: { input_tokens: 0, output_tokens: 0 } });
      }
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Clean.' }), (ev) => {
      if (ev.type === asked.type) void adapter.cancelTurn('ws-1:core/a', 't1');
    });
    expect(events.find((ev) => ev.type === asked.type)).toMatchObject(asked);
    expect(sent.find((m) => m.type === 'control_response')).toMatchObject({ response: { request_id: 'perm-1', response: { behavior: 'deny', interrupt: true } } });
    expect(sent.find((m) => m.type === 'control_request' && (m.request as JsonObject).subtype === 'interrupt'))
      .toMatchObject({ request: { subtype: 'interrupt', cancel_queued: true } });
    expect(events.at(-1)).toMatchObject({ type: 'turn.cancelled', cancelRequested: true });
    await adapter.closeSession('ws-1:core/a');
  });

  it('forgets a retry once the engine replies, so that a later failure is named by what ended the turn', async () => {
    const { spawnFn } = claudeCli((conn, msg) => {
      if (!isUser(msg)) return;
      conn.send({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 0, error_status: 429,
        error: 'rate_limit', usage_limit: { resets_at: 1798252200 } });
      reply(conn, 'Working on it.');
      result(conn, [msg.uuid as string], { subtype: 'error_during_execution', is_error: true, result: '' });
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Go.' }));
    expect(events.at(-1)).toMatchObject({ type: 'turn.failed', code: 'CLAUDE_TURN_FAILED' });
    await adapter.closeSession('ws-1:core/a');
  });

  it.each([
    ['rate_limit', 'CLAUDE_QUOTA'], ['authentication_failed', 'CLAUDE_LOGIN'], ['model_not_found', 'CLAUDE_MODEL_UNAVAILABLE'],
    ['overloaded', 'CLAUDE_BUSY'], [undefined, 'CLAUDE_TURN_FAILED'],
  ])('names the failure of a turn whose last reply failed with %s', async (error, code) => {
    const { spawnFn } = claudeCli((conn, msg) => {
      if (!isUser(msg)) return;
      if (error === 'rate_limit') conn.send({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 1, retry_delay_ms: 0,
        error_status: 429, error, usage_limit: { resets_at: 1798252200 } });
      conn.send({ type: 'assistant', message: { content: [{ type: 'text', text: 'API Error: something went wrong' }] }, ...(error ? { error } : {}), parent_tool_use_id: null });
      result(conn, [msg.uuid as string], { is_error: true, result: 'API Error: something went wrong' });
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Go.' }));
    const failed = events.at(-1) as Extract<AgoraEvent, { type: 'turn.failed' }>;
    expect(failed).toMatchObject({ type: 'turn.failed', code });
    // The words of the API error do not reach the terminal event.
    expect(failed.message).not.toContain('API Error');
    if (code === 'CLAUDE_QUOTA') expect(failed.message).toContain('预计');
    await adapter.closeSession('ws-1:core/a');
  });

  it('reports a withdrawn approval, and a turn whose engine exits', async () => {
    const { spawnFn } = claudeCli((conn, msg) => {
      if (!isUser(msg)) return;
      conn.send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash',
        input: { command: 'make' }, tool_use_id: 'toolu_1' } });
      conn.send({ type: 'control_cancel_request', request_id: 'perm-1' });
      setTimeout(() => conn.exit(1), 10);
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Build.' }));
    expect(events.find((e) => e.type === 'approval.resolved')).toMatchObject({ deliveryState: 'closed_unknown', reason: 'engine_withdrew' });
    expect(events.at(-1)).toMatchObject({ type: 'turn.failed', code: 'CLAUDE_PROCESS_EXITED', executionOutcomeUnknown: true });
  });
});

describe('the instructions of a Claude Code member', () => {
  it('carry the CLAUDE.md files from the top of the repository down to the working folder, and nothing above it', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agora-claude-md-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo'), app = join(repo, 'packages', 'app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(app, '.claude'), { recursive: true });
    writeFileSync(join(root, 'CLAUDE.md'), 'ABOVE THE REPOSITORY');
    writeFileSync(join(repo, 'CLAUDE.md'), 'Use pnpm.');
    writeFileSync(join(app, '.claude', 'CLAUDE.md'), 'Run the app tests.');
    const text = projectInstructions(app)!;
    expect(text.indexOf('Use pnpm.')).toBeLessThan(text.indexOf('Run the app tests.'));
    expect(text).not.toContain('ABOVE THE REPOSITORY');
    // A folder outside any repository gives its own file only. An empty .git makes none.
    mkdirSync(join(root, '.git'));
    expect(projectInstructions(root)).toContain('ABOVE THE REPOSITORY');
    expect(projectInstructions(join(root, 'nothing-here'))).toBeUndefined();
    // A long file is cut, and says where the rest is.
    writeFileSync(join(repo, 'CLAUDE.md'), 'x'.repeat(30_000));
    expect(projectInstructions(app)).toMatch(/以下省略，完整内容见 .*CLAUDE\.md/);
  });

  it('follow a link within the repository and never one that leads out of it', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agora-claude-md-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    mkdirSync(join(repo, 'docs'));
    writeFileSync(join(root, 'id_ed25519'), 'PRIVATE KEY');
    writeFileSync(join(repo, 'docs', 'AGENTS.md'), 'Shared rules.');
    symlinkSync(join(root, 'id_ed25519'), join(repo, 'CLAUDE.md'));
    expect(projectInstructions(repo)).toBeUndefined();
    rmSync(join(repo, 'CLAUDE.md'));
    symlinkSync(join(repo, 'docs', 'AGENTS.md'), join(repo, 'CLAUDE.md'));
    expect(projectInstructions(repo)).toContain('Shared rules.');
    expect(existsSync(join(repo, 'CLAUDE.md'))).toBe(true);
  });

  it('go to the engine with the instructions of Agora', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agora-claude-md-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'CLAUDE.md'), 'Keep functions short.');
    const { spawnFn, connections } = claudeCli();
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await adapter.openSession({ hostSessionId: 'h', principal: principal(root), cwd: root,
      systemPrompt: 'You are core/a.', mcpServers: [] });
    expect((connections[0]!.received[0]!.request as JsonObject).appendSystemPrompt).toMatch(/^You are core\/a\.\n\n# 项目说明（CLAUDE\.md）\n## .*Keep functions short\.$/s);
    await adapter.closeSession('h');
  });
});

describe('Claude Code models', () => {
  it('names each model by its full name, once, with the efforts it supports', () => {
    expect(parseClaudeCatalog(JSON.stringify(MODELS))).toEqual([
      { id: 'claude-opus-5-6', label: 'Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [] },
    ]);
  });

  it('reads the models from the first answer of the CLI, which starts no model session', async () => {
    const { spawnFn, connections } = claudeCli();
    const raw = await readClaudeModels('claude', spawnFn);
    expect(JSON.parse(raw)).toHaveLength(4);
    expect(connections[0]!.args).toEqual(expect.arrayContaining(['--no-session-persistence', '--await-initialize']));
    expect(connections[0]!.received.filter(isUser)).toEqual([]);
  });

  it('keeps the user\'s settings for a backend and drops those of an outer session', () => {
    expect(claudeEnvironment({ CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_PID: '9' }))
      .toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://example.invalid', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  });
});
