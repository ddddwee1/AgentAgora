import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  AgoraEvent,
  ApprovalKind,
  ApprovalOptionPreview,
  McpServerSpec,
  NativeApprovalRef,
  TokenUsageBreakdown,
  UserInputQuestion,
} from '@agora/protocol';
import type { JsonObject } from '../json-rpc-stdio.js';
import { asNonEmptyString, asNumber, asRecord, asRecords, asString } from '../protocol-utils.js';

/** Tools a member gets. MCP tools come from the session's MCP servers and need no entry here. */
export const CLAUDE_MEMBER_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'NotebookEdit', 'WebSearch', 'WebFetch', 'AskUserQuestion'] as const;
/** Every session may go online, as Codex sessions do: to look up references, fetch packages, or reach a remote host. */
export const CLAUDE_OPEN_TOOLS = ['Read', 'WebSearch', 'WebFetch'] as const;
export const CLAUDE_FILE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

/**
 * The environment of the engine. A Daemon started from inside a Claude Code session inherits that session's variables;
 * passed on, they would tie the member to it. NODE_OPTIONS belongs to the Daemon.
 */
/**
 * Variables that a Claude Code session sets for what it starts, such as its id, the socket and token of its messages
 * and the port of an editor it is joined to. They belong to that session: a member's engine, and the commands it runs,
 * must not see them. The user's own settings for Claude Code stay.
 */
const CLAUDE_SESSION =
  /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|AI_AGENT|CLAUDE_CODE_(ENTRYPOINT|EXECPATH|EFFORT_LEVEL|SSE_PORT|SESSION_\w+|MESSAGING_\w+|CHILD_\w+|STARTER_\w+|IDE_\w+))$/;

/** The names of the variables in `env` that belong to another Claude Code session. */
export function claudeSessionVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((key) => CLAUDE_SESSION.test(key));
}

export function claudeEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (CLAUDE_SESSION.test(key) || key === 'NODE_OPTIONS') continue;
    env[key] = value;
  }
  // Members must not write into the user's own memory of Claude Code.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  return env;
}

export function mapMcpServersToClaude(servers: readonly McpServerSpec[]): JsonObject {
  const result: JsonObject = {};
  for (const server of servers) {
    if (server.transport === 'stdio') {
      result[server.name] = {
        type: 'stdio', command:server.command, args:[...server.args], env: { ...server.env },
        // The Daemon gives a short catalog of its own tools. They are never deferred behind a tool search.
        ...(server.name === 'agora' ? { alwaysLoad: true } : {}),
      };
    } else {
      result[server.name] = { type: server.transport, url: server.url, headers: { ...server.headers } };
    }
  }
  return result;
}

const within = (root: string, path: string) => {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
};

/**
 * The files where Claude Code and Anthropic's command line keep their sign-in. A member may read other credentials, as
 * with Codex, but not these. The login keychain stays open, as it is to Codex, so that the tools that sign in from it,
 * such as gh and HTTPS Git, work. On macOS Claude Code keeps its token there too, so a member can read it: these files
 * keep the sign-in away only where it lives in them, as on Linux. Claude Code's folder stays readable otherwise: each
 * command starts from a snapshot of the shell kept there.
 */
export function claudeSignIn(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || homedir();
  const config = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  return [...new Set([join(config, '.credentials.json'), join(config, '.credentials.json.sealed'),
    // The account file, and the copies that Claude Code keeps of it.
    ...[home, config].flatMap((dir) => [join(dir, '.claude.json'), join(dir, '.claude.json.backup')]), join(config, 'backups'),
    env.ANTHROPIC_CONFIG_DIR || join(home, '.config', 'anthropic'),
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, 'anthropic')] : []),
    ...(env.ANTHROPIC_IDENTITY_TOKEN_FILE ? [env.ANTHROPIC_IDENTITY_TOKEN_FILE] : [])])];
}

/** Variables that sign Claude Code in. The engine needs them; the commands a member runs do not get them. */
export const CLAUDE_SIGN_IN_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANTHROPIC_CUSTOM_HEADERS'];

/** Not a place: no root contains it. */
const NOWHERE = '/\0nowhere';

/**
 * Where a path really leads: resolved by the system as far as the path exists, the rest appended. The system's own
 * resolution matters: a link in the copy can point anywhere, and `..` after a link climbs from where the link leads,
 * not from where it sits. A link to something missing leads where the file will be made, so no write goes through one.
 */
export function realTarget(path: string): string {
  const rest: string[] = [];
  let head = resolve(path);
  for (;;) {
    try { return join(realpathSync.native(head), ...[...rest].reverse()); } catch { /* Missing, or a link to something missing. */ }
    try { if (lstatSync(head).isSymbolicLink()) return NOWHERE; } catch { /* Not there at all. */ }
    const parent = dirname(head);
    if (parent === head) return resolve(path);
    rest.push(basename(head));
    head = parent;
  }
}

/**
 * Git's own files: its configuration and hooks run commands for whoever uses the repository next. On a file system that
 * ignores case, as macOS does by default, `.GIT` is the same folder.
 */
const gitInternal = (root: string, target: string) => relative(root, target).split(sep).some((part) => part.toLowerCase() === '.git');

/** The file a file tool would change, if it names one. */
export function toolFile(toolName: string, input: JsonObject): string | undefined {
  if (!CLAUDE_FILE_TOOLS.has(toolName)) return undefined;
  return asNonEmptyString(input.file_path) ?? asNonEmptyString(input.notebook_path) ?? asNonEmptyString(input.path);
}

/**
 * A request the session settles itself, before the user or Agora sees it: what the sandbox and the copy are there to
 * prevent. Returns the reason the engine is given, or undefined to ask.
 */
export function refusal(
  toolName: string,
  input: JsonObject,
  cwd: string,
  writableRoots: readonly string[],
): string | undefined {
  if (!CLAUDE_FILE_TOOLS.has(toolName)) return undefined;
  const file = toolFile(toolName, input);
  if (!file) return '没有给出要修改的文件。';
  // Only a plain absolute path names one file for certain. The engine reads `~`, relative paths, `..`, doubled slashes,
  // spaces at the ends and other spellings of a name its own way.
  if (!isAbsolute(file) || resolve(file) !== file || file.trim() !== file || file.normalize('NFC') !== file)
    return '请用规范的绝对路径指明要修改的文件。';
  const target = realTarget(file);
  const root = [cwd, ...writableRoots].map(realTarget).find((dir) => within(dir, target));
  if (!root) return '只能修改本任务工作目录内的文件：' + cwd;
  if (gitInternal(root, target)) return '不能直接修改 Git 的内部文件。';
  return undefined;
}

/**
 * File tools never write Git's own files, asked or not. The engine applies these rules before it accepts an edit in
 * its folder, so they hold where no request reaches Agora.
 */
export function gitRules(roots: readonly string[]): string[] {
  const git = '.[gG][iI][tT]';
  return ['Edit(**/' + git + ')', 'Edit(**/' + git + '/**)', ...roots.flatMap((root) => {
    const path = '/' + resolve(root).replace(/^\/+/, '');
    return ['Edit(/' + path + '/**/' + git + ')', 'Edit(/' + path + '/**/' + git + '/**)'];
  })];
}

export function approvalKind(toolName: string): ApprovalKind {
  if (toolName === 'Bash') return 'command';
  if (CLAUDE_FILE_TOOLS.has(toolName)) return 'file_change';
  if (toolName.startsWith('mcp__')) return 'mcp';
  return 'other';
}

export function approvalOptions(sessionRules: boolean): ApprovalOptionPreview[] {
  return [
    { id: 'allow_once', kind: 'allow_once', nativeKind: 'allow', scope: 'once', label: 'Allow once' },
    ...(sessionRules
      ? [{ id: 'allow_session', kind: 'allow_session', nativeKind: 'allow', scope: 'session', label: 'Allow for session' } as const]
      : []),
    { id: 'deny', kind: 'deny', nativeKind: 'deny', scope: 'once', label: 'Deny' },
  ];
}

/** Claude can reuse a Bash allow rule even when the next call opts out of the sandbox.
 * Only persist suggestions for the specific non-shell tool that requested them. */
export function sessionRules(toolName: string, suggestions: readonly JsonObject[]): JsonObject[] {
  if (toolName === 'Bash') return [];
  return suggestions
    .filter((s) => s.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules) &&
      s.rules.length > 0 && s.rules.every(rule => asRecord(rule)?.toolName === toolName))
    .map((s) => ({ ...s, destination: 'session' }));
}

export function mapPermissionRequest(
  request: JsonObject,
  ctx: { readonly hostSessionId: string; readonly turnId: string; readonly cwd: string; readonly ref: NativeApprovalRef },
): Extract<AgoraEvent, { type: 'approval.requested' }> {
  const toolName = asNonEmptyString(request.tool_name) ?? 'unknown';
  const input = asRecord(request.input) ?? {};
  const command = toolName === 'Bash' ? asString(input.command) : undefined;
  const file = toolFile(toolName, input);
  const title = asNonEmptyString(request.title) ?? asNonEmptyString(request.description);
  const summary = toolName.startsWith('mcp__')
    ? 'MCP Tool ' + toolName.slice(5).replace('__', '.')
    : command ?? (file ? toolName + ' ' + file : title ?? toolName);
  const outside = toolName === 'Bash' && input.dangerouslyDisableSandbox === true;
  const reason = asNonEmptyString(request.decision_reason);
  return {
    type: 'approval.requested',
    hostSessionId: ctx.hostSessionId,
    turnId: ctx.turnId,
    ref: ctx.ref,
    kind: approvalKind(toolName),
    summary,
    ...(command !== undefined ? { command } : {}),
    ...(outside && { outsideSandbox: true }),
    cwd: ctx.cwd,
    ...(reason && reason !== 'dangerouslyDisableSandbox' ? { reason } : {}),
    options: approvalOptions(sessionRules(toolName, asRecords(request.permission_suggestions)).length > 0),
    // The core reads the files of a change from these locations.
    rawParams: { toolName, ...(file ? { toolCall: { locations: [{ path: file }] } } : {}) },
    timestamp: Date.now(),
  };
}

export function mapQuestions(input: JsonObject): UserInputQuestion[] {
  return asRecords(input.questions).map((q, index) => {
    const question = asString(q.question) ?? '';
    const options = asRecords(q.options).map((o) => {
      const description = asNonEmptyString(o.description);
      return { label: asString(o.label) ?? '', ...(description ? { description } : {}) };
    });
    const header = asNonEmptyString(q.header);
    return { id: 'q' + index, question, ...(header ? { header } : {}), ...(options.length ? { options } : {}) };
  });
}

/** Claude Code reports input it served from its prompt cache apart from fresh input, as AGY does. */
export function mapTurnUsage(raw: unknown): TokenUsageBreakdown | undefined {
  const usage = asRecord(raw);
  if (!usage) return undefined;
  const fresh = (asNumber(usage.input_tokens) ?? 0) + (asNumber(usage.cache_creation_input_tokens) ?? 0);
  const cached = asNumber(usage.cache_read_input_tokens) ?? 0;
  const output = asNumber(usage.output_tokens) ?? 0;
  const reasoning = asNumber(asRecord(usage.output_tokens_details)?.thinking_tokens);
  if (!fresh && !cached && !output) return undefined;
  return {
    inputTokens: fresh, cachedInputTokens: cached, outputTokens: output,
    ...(reasoning !== undefined ? { reasoningOutputTokens: reasoning } : {}),
    totalTokens: fresh + cached + output,
  };
}

/** `modelUsage` counts the whole session, per model. */
export function mapSessionUsage(raw: unknown): TokenUsageBreakdown | undefined {
  const models = Object.values(asRecord(raw) ?? {}).map(asRecord).filter((m): m is JsonObject => !!m);
  if (!models.length) return undefined;
  let fresh = 0, cached = 0, output = 0, reasoning = 0;
  for (const m of models) {
    fresh += (asNumber(m.inputTokens) ?? 0) + (asNumber(m.cacheCreationInputTokens) ?? 0);
    cached += asNumber(m.cacheReadInputTokens) ?? 0;
    output += asNumber(m.outputTokens) ?? 0;
    reasoning += asNumber(m.thinkingTokens) ?? 0;
  }
  return { inputTokens: fresh, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning,
    totalTokens: fresh + cached + output };
}

/**
 * The project's instructions for Claude Code, which a session without setting sources does not read: CLAUDE.md and
 * .claude/CLAUDE.md in the working folder and each folder above it up to the top of its repository, the outermost first,
 * as Claude Code reads them. Nothing above the repository, such as the user's own instructions, is read.
 */
export function projectInstructions(cwd: string, limit = 24_000): string | undefined {
  const chain: string[] = [];
  let top = false;
  for (let dir = resolve(cwd); chain.length < 16;) {
    chain.push(dir);
    // The empty .git that a stopped Codex command leaves behind on Linux, as in /tmp, makes no repository. Git passes over it.
    const git = join(dir, '.git');
    if (existsSync(join(git, 'HEAD')) || statSync(git, { throwIfNoEntry: false })?.isFile()) { top = true; break; }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const parts: string[] = [];
  let size = 0;
  // A link may lead elsewhere in the repository, never out of it: a member could point one at a key of the user's.
  const home = realTarget(top ? chain.at(-1)! : chain[0]!);
  for (const dir of top ? chain.reverse() : chain.slice(0, 1)) {
    for (const path of [join(dir, 'CLAUDE.md'), join(dir, '.claude', 'CLAUDE.md')]) {
      let text: string;
      try {
        const real = realpathSync(path);
        const file = statSync(real);
        if (!within(home, real) || !file.isFile() || file.size > 1_000_000) continue;
        text = readFileSync(real, 'utf8').trim();
      } catch { continue; }
      if (!text) continue;
      const room = limit - size;
      if (room < 200) { parts.push(`（${path} 篇幅已满未载入，需要时自行读取。）`); continue; }
      const shown = text.length > room ? text.slice(0, room) + `\n…（以下省略，完整内容见 ${path}）` : text;
      size += shown.length;
      parts.push(`## ${path}\n${shown}`);
    }
  }
  return parts.length ? '# 项目说明（CLAUDE.md）\n' + parts.join('\n\n') : undefined;
}

/** The size of a request to the model, from the usage of its reply: the context the conversation has reached. */
export function contextTokens(raw: unknown): number | undefined {
  const usage = asRecord(raw);
  const input = asNumber(usage?.input_tokens);
  if (input === undefined) return undefined;
  return input + (asNumber(usage?.cache_creation_input_tokens) ?? 0) + (asNumber(usage?.cache_read_input_tokens) ?? 0);
}

/** The context window of the model at work, as the engine reports it with its usage. */
export function contextWindow(raw: unknown, model: string | undefined): number | undefined {
  const models = asRecord(raw) ?? {};
  const own = model ? asNumber(asRecord(models[model])?.contextWindow) : undefined;
  const any = Object.values(models).map((m) => asNumber(asRecord(m)?.contextWindow)).filter((n): n is number => !!n && n > 0);
  const size = own ?? (any.length ? Math.max(...any) : undefined);
  return size && size > 0 ? Math.trunc(size) : undefined;
}

export interface ClaudeFailure {
  readonly code: string;
  readonly message: string;
  readonly retriable: boolean;
  readonly nativeStatus: string;
}

/**
 * Why a turn failed, from the error the engine named on its last reply or retry. The words of an error from the API
 * do not reach shared clients.
 */
export function classifyFailure(error: string | undefined, subtype: string, resetsAt?: number): ClaudeFailure {
  const reset = resetsAt ? '预计 ' + new Date(resetsAt * 1000).toLocaleString('zh-CN', { hour12: false }) + ' 恢复。' : '';
  switch (error) {
    case 'authentication_failed': case 'oauth_org_not_allowed': case 'verification_required': case 'account_on_hold':
    case 'cloud_credential_error':
      return { code: 'CLAUDE_LOGIN', nativeStatus: error, retriable: false,
        message: 'Claude Code 未登录或登录已失效。请在终端运行 claude 完成登录后重试。' };
    case 'rate_limit': case 'billing_error':
      return { code: 'CLAUDE_QUOTA', nativeStatus: error, retriable: false,
        message: 'Claude 用量已达上限，请稍后重试或重新选择模型。' + reset };
    case 'model_not_found':
      return { code: 'CLAUDE_MODEL_UNAVAILABLE', nativeStatus: error, retriable: false,
        message: 'Claude Code 无法使用所选模型，请重新选择模型。' };
    case 'overloaded': case 'server_error':
      return { code: 'CLAUDE_BUSY', nativeStatus: error, retriable: true,
        message: 'Claude 服务繁忙，本轮未完成。请核对已有操作后重试。' };
    case 'max_output_tokens':
      return { code: 'CLAUDE_INCOMPLETE', nativeStatus: error, retriable: false,
        message: 'Claude 的回复超出长度上限，本轮未完成。请核对已有操作后再试。' };
  }
  if (subtype === 'error_max_turns' || subtype === 'error_max_budget_usd')
    return { code: 'CLAUDE_INCOMPLETE', nativeStatus: subtype, retriable: false,
      message: 'Claude Code 达到本轮上限，回复未完成。请核对已有操作后再试。' };
  return { code: 'CLAUDE_TURN_FAILED', nativeStatus: error ?? subtype, retriable: false,
    message: 'Claude Code 未完成本轮回复。请核对已有操作后再试。' };
}

// Diagnostic only. Remember a boolean, not the command or its arguments.
export function isSshPipeline(input: unknown): boolean {
  const command = asString(asRecord(input)?.command);
  return !!command && /(?:^|[;&\n])\s*(?:\/[\w./-]+\/)?(?:ssh|scp|sftp|rsync)\s[^\n]*(?<!\|)\|(?!\|)/.test(command);
}

/** A successful head/tail can hide an earlier SSH error. Only recognize a terminal
 * OpenSSH diagnostic. A control-socket warning alone can precede a successful fallback. */
export function sshPipelineFailed(output: string): boolean {
  const last = output.trimEnd().split('\n').at(-1) ?? '';
  return /^(?:ssh: (?:connect to host \S+ port \d+: .+|Could not resolve hostname \S+: .+)|Connection (?:closed|reset) by \S+ port \d+|\S+@\S+: Permission denied \([^)]+\)\.?)$/.test(last);
}

/** Only a failed Bash tool carries a trusted exit-code preamble. */
export function bashExitCode(output: string): number | undefined {
  const value = /^Exit code ([1-9]\d{0,2})(?:\r?\n|$)/.exec(output)?.[1];
  return value && Number(value) <= 255 ? Number(value) : undefined;
}

/** What a tool returned, as text, kept short. */
export function toolOutput(content: unknown): string | undefined {
  if (typeof content === 'string') return content.slice(0, 4000);
  const text = asRecords(content).map((c) => (c.type === 'text' ? asString(c.text) ?? '' : '')).join('');
  return text ? text.slice(0, 4000) : undefined;
}
