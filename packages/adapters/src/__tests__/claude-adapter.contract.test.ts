// The Claude Code adapter against a stand-in for the `claude` CLI. The messages follow transcripts recorded from
// Claude Code 2.1.358. No test starts the real CLI.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPrincipal, AgoraEvent, McpServerSpec } from '@agora/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ClaudeCodeAdapter } from '../claude/claude-adapter.js';
import { claudeEnvironment, claudeSessionVariables, gitRules, projectInstructions, realTarget, refusal } from '../claude/claude-event-mapper.js';
import { AdapterCapabilityError } from '../contract.js';
import { protectedProviderPaths, type JsonObject } from '../json-rpc-stdio.js';
import { parseClaudeCatalog, readClaudeModels } from '../model-catalog.js';
import { createFakeSpawn, type FakeServerConnection } from './fake-stdio-process.js';

const fileGuard = (paths: string[]) => paths.flatMap(p => [
  'Read(/'+p+')','Read(/'+p+'/**)','Edit(/'+p+')','Edit(/'+p+'/**)',
]);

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
        claude_code_version: '2.1.358', sandbox_enabled: true, models: MODELS,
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
const isUser = (msg: JsonObject) => msg.type === 'user';
const text = (msg: JsonObject) => String((msg.message as JsonObject)?.content ?? '');

async function open(adapter: ClaudeCodeAdapter, extra: Partial<Parameters<ClaudeCodeAdapter['openSession']>[0]> = {}) {
  return adapter.openSession({
    hostSessionId: 'ws-1:core/a', principal: principal(), cwd: CWD, permissionMode: 'yolo', systemPrompt: 'You are core/a.',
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
    expect(conn.options.env).toEqual({ PATH: '/usr/bin', HOME: '/srv/home', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    const init = conn.received[0]!.request as JsonObject;
    const protectedPaths = ['/srv/home/.claude/.credentials.json', '/srv/home/.claude/.credentials.json.sealed',
      '/srv/home/.claude.json', '/srv/home/.claude.json.backup', '/srv/home/.claude/.claude.json', '/srv/home/.claude/.claude.json.backup',
      '/srv/home/.claude/backups', '/srv/home/.config/anthropic', ...protectedProviderPaths()];
    expect(init).toMatchObject({
      subtype: 'initialize', appendSystemPrompt: 'You are core/a.',
      mcpServers: { agora: { type: 'stdio', command: '/usr/bin/sandbox-exec',
        args: ['-p', expect.stringContaining('/operator'), '/usr/bin/node', 'bridge.js'],
        env: { AGORA_AGENT_TOKEN: KEY }, alwaysLoad: true } },
      settings: {
        sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: true, failIfUnavailable: true,
          network: { allowedDomains: ['*'] },
          // Credentials are readable, as to Codex, the keychain too: all but the files and variables of Claude Code's own sign-in.
          credentials: { preset: 'none', envVars: expect.arrayContaining([{ name: 'CLAUDE_CODE_OAUTH_TOKEN', mode: 'deny' },
            { name: 'ANTHROPIC_API_KEY', mode: 'deny' }]) },
          filesystem: { allowWrite: [], denyRead: protectedPaths, denyWrite: protectedPaths } },
        permissions: { allow: ['Read', 'WebSearch', 'WebFetch', 'mcp__agora'], additionalDirectories: [] },
      },
    });
    // The keychain stays open, as to Codex: gh and HTTPS Git sign in from it.
    expect(JSON.stringify(init.settings)).not.toContain('Keychains');
    // File tools never write Git's own files, in the copy or below it, and never read the sign-in.
    expect(((init.settings as JsonObject).permissions as JsonObject).deny).toEqual(['Edit(**/.[gG][iI][tT])', 'Edit(**/.[gG][iI][tT]/**)',
      'Edit(/' + CWD + '/**/.[gG][iI][tT])', 'Edit(/' + CWD + '/**/.[gG][iI][tT]/**)',
      ...fileGuard(protectedPaths)]);
    expect(opened).toMatchObject({ confirmedModel: 'claude-opus-5-6', resumed: false,
      capabilities: { engineKind: 'claude-code', engineVersion: '2.1.358', verifiedWriteIsolation: 'configured', verifiedReadIsolation: 'advisory' } });
    await adapter.closeSession('ws-1:core/a');
  });

  it('opens a read-only session that may neither edit nor write in its sandbox, and resumes a session', async () => {
    const { spawnFn, connections } = claudeCli();
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: { HOME: '/srv/home', CLAUDE_CONFIG_DIR: '/srv/claude' } });
    const opened = await open(adapter, { permissionMode: 'plan', resumeNativeSessionId: 'f2f6c7f4-0000-4000-8000-000000000001', autoApproveDelivery: false });
    const conn = connections[0]!;
    expect(conn.args).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--resume', 'f2f6c7f4-0000-4000-8000-000000000001']));
    expect(conn.args).not.toContain('--session-id');
    const protectedPaths = ['/srv/claude/.credentials.json', '/srv/claude/.credentials.json.sealed',
      '/srv/home/.claude.json', '/srv/home/.claude.json.backup', '/srv/claude/.claude.json', '/srv/claude/.claude.json.backup',
      '/srv/claude/backups', '/srv/home/.config/anthropic', ...protectedProviderPaths()];
    expect((conn.received[0]!.request as JsonObject).settings).toMatchObject({
      sandbox: { filesystem: { denyWrite: [CWD, ...protectedPaths], denyRead: protectedPaths },
        network: { allowedDomains: ['*'] }, credentials: { preset: 'none' } },
      permissions: { allow: ['Read', 'WebSearch', 'WebFetch'], deny: ['Edit', 'Write', 'NotebookEdit', ...fileGuard(protectedPaths)] },
    });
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

  it('refuses a session without the sandbox, or with a model Claude Code does not offer', async () => {
    for (const [init, model] of [[{ sandbox_enabled: false }, 'claude-opus-5-6'], [{}, 'claude-unknown-1']] as const) {
      const { spawnFn } = claudeCli(undefined, init);
      const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
      await expect(open(adapter, { model })).rejects.toBeInstanceOf(AdapterCapabilityError);
    }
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

  it.each([false, true])('limits Bash approvals to one call, including outside the sandbox (%s)', async outside => {
    let decision: JsonObject | undefined;
    const input = { command: 'ssh build-host uname', description: 'Check the build host',
      ...(outside && { dangerouslyDisableSandbox: true }) };
    const { spawnFn } = claudeCli((conn, msg) => {
      if (isUser(msg)) {
        conn.send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input }] }, parent_tool_use_id: null });
        conn.send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash',
          input, description: input.description, tool_use_id: 'toolu_1',
          permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ssh *' }], behavior: 'allow', destination: 'localSettings' }] } });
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
    let broad: Promise<string> | undefined;
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Check the host.' }), (ev) => {
      if (ev.type !== 'approval.requested') return;
      broad = adapter.respondApproval('ws-1:core/a', ev.ref, 'allow_session');
      void adapter.respondApproval('ws-1:core/a', ev.ref, 'allow_once');
    });
    const approval = events.find((e) => e.type === 'approval.requested');
    expect(approval).toMatchObject({ kind: 'command', command: input.command, summary: input.command, cwd: CWD,
      options: [{ id: 'allow_once' }, { id: 'deny' }] });
    expect(!!approval?.outsideSandbox).toBe(outside);
    expect(await broad).toBe('unmatched_option');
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

  it('refuses missing Bash commands and unsafe edits, and lets every session use the proxy', async () => {
    const answers: JsonObject[] = [];
    const ask = (conn: FakeServerConnection, id: string, tool: string, input: JsonObject, suggestions: JsonObject[] = []) =>
      conn.send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: tool, input,
        tool_use_id: 'toolu_' + id, permission_suggestions: suggestions } });
    for (const mode of ['yolo', 'plan'] as const) {
      const { spawnFn } = claudeCli((conn, msg) => {
        if (isUser(msg)) {
          ask(conn, 'a', 'Write', { file_path: '/srv/elsewhere.txt', content: 'x' });
          ask(conn, 'b', 'SandboxNetworkAccess', { host: 'example.com' }, [{ type: 'addRules', behavior: 'allow', destination: 'localSettings',
            rules: [{ toolName: 'SandboxNetworkAccess', ruleContent: 'example.com' }] },
            { type: 'addRules', behavior: 'allow', rules: [{toolName:'Bash',ruleContent:'ssh *'}] }]);
          ask(conn, 'c', 'Edit', { file_path: CWD + '/src/a.ts', old_string: 'a', new_string: 'b' });
          ask(conn, 'd', 'Bash', { command: '  ', description: 'Check host', dangerouslyDisableSandbox: true });
          (conn as { uuid?: unknown }).uuid = msg.uuid;
        }
        if (msg.type === 'control_response') {
          answers.push({ mode, ...(msg.response as JsonObject) });
          if (answers.filter((a) => a.mode === mode).length === 4) result(conn, [(conn as { uuid?: string }).uuid!]);
        }
      });
      const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
      await open(adapter, { permissionMode: mode });
      const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't-' + mode, prompt: 'Work.' }), (ev) => {
        if (ev.type === 'approval.requested') void adapter.respondApproval('ws-1:core/a', ev.ref, 'allow_once');
      });
      // No edit reaches the user: the one in the copy is allowed, the others refused, all by the session itself.
      expect(events.filter((e) => e.type === 'approval.requested')).toEqual([]);
      await adapter.closeSession('ws-1:core/a');
    }
    const denied = (mode: string, id: string) => answers.find((a) => a.mode === mode && a.request_id === id)?.response as JsonObject;
    expect(denied('yolo', 'a')).toMatchObject({ behavior: 'deny', message: expect.stringContaining('工作副本') });
    for (const mode of ['yolo','plan']) expect(denied(mode,'d')).toMatchObject({behavior:'deny'});
    // The network opens for the session, without asking anybody and without writing the user's settings.
    for (const mode of ['yolo', 'plan']) expect(denied(mode, 'b')).toEqual({ behavior: 'allow', updatedInput: { host: 'example.com' },
      updatedPermissions: [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'SandboxNetworkAccess', ruleContent: 'example.com' }] }] });
    expect(denied('yolo', 'c')).toEqual({ behavior: 'allow', updatedInput: { file_path: CWD + '/src/a.ts', old_string: 'a', new_string: 'b' } });
    expect(denied('plan', 'c')).toMatchObject({ behavior: 'deny', message: expect.stringContaining('只读') });

  });

  it('follows links, refuses paths it cannot place, and keeps Git\'s own files out of reach', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'agora-claude-paths-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const copy = join(root, 'copy'), outside = join(root, 'outside');
    mkdirSync(join(copy, '.git', 'hooks'), { recursive: true });
    mkdirSync(join(copy, 'src'));
    mkdirSync(outside);
    symlinkSync(outside, join(copy, 'out'));
    // A link to a file that does not exist yet: writing it creates the file where it leads.
    symlinkSync(join(outside, 'later.txt'), join(copy, 'later'));
    symlinkSync(join(copy, 'loop-b'), join(copy, 'loop-a'));
    symlinkSync(join(copy, 'loop-a'), join(copy, 'loop-b'));
    // `..` after a link climbs from where the link leads: x is the folder outside, though its text names the copy.
    mkdirSync(join(outside, 'inner'));
    symlinkSync(join(outside, 'inner'), join(copy, 'd'));
    symlinkSync('d/..', join(copy, 'x'));
    const refuse = (file: string, roots = [copy]) => refusal('Write', { file_path: file, content: 'x' }, copy, roots, false);
    expect(refuse('~/.zshrc')).toContain('绝对路径');
    expect(refuse('src/a.ts')).toContain('绝对路径');
    for (const odd of [copy + '/src/../src/a.ts', copy + '//src/a.ts', copy + '/src/a.ts ', copy + '/src/', copy + '/src/cafe\u0301.ts'])
      expect(refuse(odd), odd).toContain('规范');
    expect(refuse(join(copy, 'x', 'new.txt'))).toContain('工作副本');
    expect(refuse(join(copy, 'out', 'new.txt'))).toContain('工作副本');
    expect(refuse(join(copy, 'later'))).toContain('工作副本');
    expect(refuse(join(copy, 'loop-a'))).toContain('工作副本');
    expect(refuse(join(copy, '.git', 'config'))).toContain('Git');
    expect(refuse(join(copy, '.git', 'hooks', 'pre-commit'))).toContain('Git');
    // macOS ignores case by default: `.GIT` is the same folder.
    expect(refuse(join(copy, '.GIT', 'hooks', 'pre-commit'))).toContain('Git');
    expect(refuse(join(copy, 'src', 'a.ts'))).toBeUndefined();
    expect(refuse(join(copy, 'src', 'new', 'b.ts'))).toBeUndefined();
    expect(realTarget(join(copy, 'out', 'x', 'y.txt'))).toBe(join(outside, 'x', 'y.txt'));
    // A root reached through a link is the same root.
    symlinkSync(copy, join(root, 'copy-link'));
    expect(refusal('Edit', { file_path: join(root, 'copy-link', 'src', 'a.ts') }, copy, [copy], false)).toBeUndefined();
    expect(gitRules(['/srv/a'])).toEqual(['Edit(**/.[gG][iI][tT])', 'Edit(**/.[gG][iI][tT]/**)',
      'Edit(//srv/a/**/.[gG][iI][tT])', 'Edit(//srv/a/**/.[gG][iI][tT]/**)']);
  });

  it('asks the user the questions of AskUserQuestion and gives the answers back', async () => {
    let given: JsonObject | undefined;
    const input = { questions: [{ question: 'Do you prefer red or blue?', header: 'Color', multiSelect: false,
      options: [{ label: 'Red', description: 'Choose red.' }, { label: 'Blue', description: 'Choose blue.' }] }] };
    const { spawnFn } = claudeCli((conn, msg) => {
      if (isUser(msg)) {
        conn.send({ type: 'control_request', request_id: 'q-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion',
          input, tool_use_id: 'toolu_q', requires_user_interaction: true } });
        (conn as { uuid?: unknown }).uuid = msg.uuid;
      }
      if (msg.type === 'control_response') {
        given = (msg.response as JsonObject).response as JsonObject;
        conn.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'Your questions have been answered.' }] }, parent_tool_use_id: null });
        result(conn, [(conn as { uuid?: string }).uuid!]);
      }
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Ask me.' }), (ev) => {
      if (ev.type === 'user_input.requested') void adapter.respondUserInput('ws-1:core/a', ev.ref, { q0: ['Blue'] });
    });
    expect(events.find((e) => e.type === 'user_input.requested')).toMatchObject({ isBlocking: true,
      questions: [{ id: 'q0', question: 'Do you prefer red or blue?', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }] }] });
    expect(given).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { 'Do you prefer red or blue?': 'Blue' } } });
    expect(events.filter((e) => e.type === 'approval.resolved')).toMatchObject([{ deliveryState: 'engine_confirmed' }]);
    await adapter.closeSession('ws-1:core/a');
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

  it('interrupts a turn, declines its open approvals and drops messages the engine has not read', async () => {
    const sent: JsonObject[] = [];
    const { spawnFn } = claudeCli((conn, msg) => {
      sent.push(msg);
      if (isUser(msg)) conn.send({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash',
        input: { command: 'rm -rf build' }, tool_use_id: 'toolu_1' } });
      if (msg.type === 'control_request' && (msg.request as JsonObject).subtype === 'interrupt') {
        conn.send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { still_queued: [] } } });
        conn.send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, parent_tool_use_id: null });
        conn.send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: [], usage: { input_tokens: 0, output_tokens: 0 } });
      }
    });
    const adapter = new ClaudeCodeAdapter({ spawnFn, env: {} });
    await open(adapter);
    const events = await collect(adapter.startTurn('ws-1:core/a', { turnId: 't1', prompt: 'Clean.' }), (ev) => {
      if (ev.type === 'approval.requested') void adapter.cancelTurn('ws-1:core/a', 't1');
    });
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
    mkdirSync(join(app, '.claude'), { recursive: true });
    writeFileSync(join(root, 'CLAUDE.md'), 'ABOVE THE REPOSITORY');
    writeFileSync(join(repo, 'CLAUDE.md'), 'Use pnpm.');
    writeFileSync(join(app, '.claude', 'CLAUDE.md'), 'Run the app tests.');
    const text = projectInstructions(app)!;
    expect(text.indexOf('Use pnpm.')).toBeLessThan(text.indexOf('Run the app tests.'));
    expect(text).not.toContain('ABOVE THE REPOSITORY');
    // A folder outside any repository gives its own file only.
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
    await adapter.openSession({ hostSessionId: 'h', principal: principal(root), cwd: root, permissionMode: 'yolo',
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
