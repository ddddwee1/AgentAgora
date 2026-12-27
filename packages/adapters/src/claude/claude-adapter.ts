import { randomUUID } from 'node:crypto';
import type {
  AgoraEvent,
  ApprovalDecision,
  NativeApprovalRef,
  NativeRequestId,
  TokenUsageBreakdown,
  UsageSnapshot,
} from '@agora/protocol';
import {
  AdapterCapabilityError,
  type ApprovalDeliveryResult,
  type CancelTurnResult,
  type OpenSessionInput,
  type StartTurnInput,
  type SteerTurnOptions,
  type SteerTurnResult,
} from '../contract.js';
import { evaluateIsolationCapabilities } from '../isolation.js';
import { protectedProviderPaths, type JsonObject, type JsonRpcStdioTransport } from '../json-rpc-stdio.js';
import { claudeModelCatalog } from '../model-catalog.js';
import {
  addTokenBreakdowns,
  asNonEmptyString,
  asNumber,
  asRecord,
  asRecords,
  asString,
  makeApprovalRef,
  requestKey,
} from '../protocol-utils.js';
import {
  type PendingApprovalBase,
  type StdioActiveTurn,
  type StdioAdapterBaseOptions,
  StdioSessionProviderBase,
  type StdioSessionState,
  type StdioSpawnConfig,
} from '../session-provider-base.js';
import {
  CLAUDE_FILE_TOOLS,
  CLAUDE_SIGN_IN_VARIABLES,
  bashExitCode,
  claudeSignIn,
  CLAUDE_OPEN_TOOLS,
  CLAUDE_MEMBER_TOOLS,
  claudeEnvironment,
  classifyFailure,
  mapMcpServersToClaude,
  mapPermissionRequest,
  mapQuestions,
  contextTokens,
  contextWindow,
  gitRules,
  isSshPipeline,
  projectInstructions,
  mapSessionUsage,
  mapTurnUsage,
  refusal,
  sessionRules,
  sshPipelineFailed,
  toolOutput,
} from './claude-event-mapper.js';
import { logFailure } from '@agora/protocol';

export interface ClaudeCodeAdapterOptions extends StdioAdapterBaseOptions {
  /** The built-in tools of a member. Defaults to CLAUDE_MEMBER_TOOLS. */
  readonly tools?: readonly string[];
  /** Environment of the engine before Agora's changes. Defaults to the Daemon's. Tests pass their own. */
  readonly env?: NodeJS.ProcessEnv;
}

interface PendingClaudeRequest extends PendingApprovalBase {
  readonly toolName: string;
  readonly input: JsonObject;
  readonly suggestions: readonly JsonObject[];
  /** A question to the user, with the text of each question by its id. */
  readonly questions?: readonly string[];
  /** The tool call it decides. Its result shows that the engine has the answer. */
  readonly toolUseId?: string;
}

interface ActiveClaudeTurn extends StdioActiveTurn {
  /** Messages of this turn, by id, that the engine has not settled yet. */
  readonly open: Map<string, string | undefined>;
  readonly tools: Map<string, { readonly name: string; readonly source: 'native' | 'mcp'; readonly sshPipeline: boolean }>;
  usage?: TokenUsageBreakdown;
  /** The last error the engine named, on a reply or a retry. */
  error?: string;
  resetsAt?: number;
  /** What the last request of the turn sent to the model, in tokens: the context the next one starts from. */
  context?: number;
}

interface ClaudeSessionState extends StdioSessionState<ActiveClaudeTurn, PendingClaudeRequest> {
  readonly resumed: boolean;
  readonly readOnly: boolean;
  readonly writableRoots: readonly string[];
  model?: string;
}

/**
 * Claude Code, driven through the stream-json protocol of the local `claude` CLI with the user's own login. Agora logs in
 * to nothing: the CLI uses its stored sign-in, as when the user runs it.
 *
 * Each session is one `claude -p` process. Its settings, the Agora MCP server and the system prompt reach it on stdin in
 * the first message, so that the member's token never shows in the process list. Bash defaults to Claude Code's sandbox.
 * Native file tools have separate rules and stdio MCP processes keep their own Seatbelt guard.
 */
export class ClaudeCodeAdapter extends StdioSessionProviderBase<
  ClaudeCodeAdapterOptions,
  ClaudeSessionState,
  ActiveClaudeTurn,
  PendingClaudeRequest
> {
  readonly kind = 'claude-code' as const;
  readonly modelCatalog = claudeModelCatalog(this.options.command, this.options.spawnFn);
  protected readonly processExitCode = 'CLAUDE_PROCESS_EXITED';
  protected readonly processDisplayName = 'Claude Code';
  protected override readonly includeUsageOnProcessExit = true;
  private readonly sessionIds = new WeakMap<OpenSessionInput, string>();

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    super(options);
  }

  protected override buildSpawnConfig(input: OpenSessionInput, cwd: string): StdioSpawnConfig {
    const readOnly = input.permissionMode === 'plan';
    const sessionId = input.resumeNativeSessionId ?? randomUUID();
    this.sessionIds.set(input, sessionId);
    const args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json', '--include-partial-messages',
      '--permission-prompt-tool=stdio', '--await-initialize', '--initialize-fields', 'settings',
      // No settings file applies. Rules, hooks and sandbox exceptions of the project or the user would widen what a
      // member may do: Agora passes the settings itself, and the project's CLAUDE.md joins the instructions.
      '--setting-sources', '', '--strict-mcp-config',
      // Every edit asks, also in the copy: Agora decides where a file may be written, with the system's view of links.
      '--permission-mode', 'default',
      '--tools', (this.options.tools ?? CLAUDE_MEMBER_TOOLS).join(','),
      ...(input.model ? ['--model', input.model] : []),
      ...(input.effort ? ['--effort', input.effort] : []),
      ...(input.resumeNativeSessionId ? ['--resume', sessionId] : ['--session-id', sessionId]),
      ...(this.options.extraArgs ?? []),
    ];
    return {
      command: this.options.command ?? 'claude',
      args,
      includeJsonRpcVersionField: false,
      // Claude appends its own per-user suffix to the base path for sandboxed Bash.
      env: {...claudeEnvironment(this.options.env),...(input.temporaryDirectory && {CLAUDE_CODE_TMPDIR:input.temporaryDirectory})},
      wire: 'claude-stream',
      nativeSandbox: {engine:this.kind},
    };
  }

  protected override async initializeSession(
    input: OpenSessionInput,
    cwd: string,
    transport: JsonRpcStdioTransport,
    signal?: AbortSignal,
  ) {
    const readOnly = input.permissionMode === 'plan';
    const { writableRoots } = input.principal.fileScope;
    const extraRoots = readOnly ? [] : writableRoots.filter((root) => root !== cwd);
    const protectedPaths = [...claudeSignIn(this.options.env ?? process.env), ...protectedProviderPaths()];
    const agora = input.autoApproveDelivery && input.mcpServers.some((s) =>
      s.name === 'agora' && s.transport === 'stdio' && !!s.env?.AGORA_AGENT_TOKEN);
    const response = await transport.request<JsonObject>('initialize', {
      appendSystemPrompt: [input.systemPrompt, projectInstructions(cwd)].filter(Boolean).join('\n\n'),
      mcpServers: mapMcpServersToClaude(input.mcpServers),
      settings: {
        sandbox: {
          // Keep the default permission mode and no blanket Bash grant. Explicit requests to run
          // outside the sandbox go to the stdio permission callback for an Agora decision.
          enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: true, failIfUnavailable: true,
          filesystem: {
            ...(readOnly ? input.temporaryDirectory && {allowWrite:[input.temporaryDirectory]} : { allowWrite: extraRoots }),
            denyRead: protectedPaths,
            denyWrite: readOnly ? [cwd, ...protectedPaths] : protectedPaths,
          },
          // This opens destinations on the proxy. It does not permit direct SSH sockets.
          network: { allowedDomains: ['*'] },
          // Keep SSH and cloud credentials available in the sandbox, with Claude's own sign-in
          // files and environment variables protected separately.
          credentials: { preset: 'none', envVars: CLAUDE_SIGN_IN_VARIABLES.map((name) => ({ name, mode: 'deny' })) },
        },
        permissions: {
          // Reading and the web stay open, as with the other engines; read isolation is advisory.
          allow: [...CLAUDE_OPEN_TOOLS, ...(agora ? ['mcp__agora'] : [])],
          // Claude runs its own file tools outside the Bash sandbox. Apply the same boundary there.
          deny: [...(readOnly ? ['Edit', 'Write', 'NotebookEdit'] : gitRules([cwd, ...extraRoots])),
            ...protectedPaths.flatMap(path => ['Read','Edit'].flatMap(tool =>
              [tool + '(/' + path + ')', tool + '(/' + path + '/**)']))],
          ...(readOnly ? {} : { additionalDirectories: extraRoots }),
        },
      },
    }, { signal });

    const engineVersion = asNonEmptyString(response.claude_code_version) ?? 'unknown';
    if (response.sandbox_enabled !== true)
      throw new AdapterCapabilityError(this.kind, 'Claude Code did not enable its sandbox for this session.');
    const models = asRecords(response.models);
    const offered = input.model
      ? models.find((m) => m.value === input.model || m.resolvedModel === input.model)
      : models.find((m) => m.value === 'default');
    if (input.model && !offered)
      throw new AdapterCapabilityError(this.kind, `Model unavailable. Claude Code does not offer "${input.model}".`);
    const confirmedModel = asNonEmptyString(offered?.resolvedModel) ?? asNonEmptyString(offered?.value) ?? input.model;

    const capabilities = evaluateIsolationCapabilities({
      engineKind: this.kind, engineVersion, cwd, fileScope: input.principal.fileScope,
      sandboxRequested: true, steer: true, interactiveApproval: true,
    });
    const nativeSessionId = this.sessionIds.get(input) ?? input.resumeNativeSessionId ?? randomUUID();
    const resumed = !!input.resumeNativeSessionId;
    return {
      resumed,
      session: {
        nativeSessionId, resumed, readOnly, capabilities,
        writableRoots: readOnly ? [] : [...new Set([cwd, ...writableRoots])],
        ...(confirmedModel ? { confirmedModel, model: confirmedModel } : {}),
      },
    };
  }

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent> {
    return this.runTurn(
      hostSessionId, input, signal,
      (_session, base) => ({ ...base, accumulatedText: '', open: new Map(), tools: new Map() }),
      (session, active) => {
        const id = randomUUID();
        this.emitTurnStarted(session.hostSessionId, active, id);
        if (!this.sendMessage(session, active, input.prompt, id)) {
          this.finishWith(session.hostSessionId, active, 'turn.failed', {
            code: 'CLAUDE_TURN_START_REJECTED', message: 'Claude Code 没有接收本轮消息。', retriable: true,
            nativeStatus: 'stdin_closed',
          });
        }
      },
    );
  }

  /** Writes a message of the user. The engine answers it in the running turn, or right after it. */
  private sendMessage(session: ClaudeSessionState, active: ActiveClaudeTurn, text: string, id: string): boolean {
    active.open.set(id, undefined);
    try {
      session.transport.notify('user', { message: { role: 'user', content: text }, parent_tool_use_id: null, uuid: id });
      return true;
    } catch {
      active.open.delete(id);
      return false;
    }
  }

  async steerTurn(hostSessionId: string, turnId: string, text: string, options?: SteerTurnOptions): Promise<SteerTurnResult> {
    const session = this.requireSession(hostSessionId);
    const active = session.activeTurn;
    // Without a priority the engine reads it once its running tool calls end, and answers it in the same turn.
    const outcome = active?.turnId === turnId && active.state === 'running'
      ? (this.sendMessage(session, active, text, randomUUID()) ? 'accepted' : 'unknown')
      : 'stale';
    options?.onOutcome?.(outcome);
    return outcome;
  }

  async cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult> {
    const cancel = this.beginCancelTurn(hostSessionId, turnId);
    if (!cancel) return 'already_ended';
    if (cancel.alreadyCancelling) return 'cancelling';
    const { session, active } = cancel;
    this.declinePendingApprovals(
      session,
      (pending) => session.transport.respondResult(pending.id, { behavior: 'deny', message: '本轮已取消。', interrupt: true }),
      { turn: active, reason: 'turn_cancelled', deleteEntry: true },
    );
    // The engine ends the turn with an error_during_execution result, and keeps the session. Messages sent during the
    // turn that it has not read yet go with it.
    // Should the request not get through, the turn runs on until the grace period ends and the session is closed.
    void session.transport.request('interrupt', { cancel_queued: true }, { timeoutMs: 10_000 })
      .catch(logFailure('claude', '中断轮次的请求没有送达'));
    return 'cancelling';
  }

  async respondApproval(hostSessionId: string, ref: NativeApprovalRef, decision: ApprovalDecision): Promise<ApprovalDeliveryResult> {
    const found = this.lookupPendingApproval(hostSessionId, ref);
    if (!found || found.pending.questions) return 'stale';
    const choice = typeof decision === 'string' ? decision : decision.optionId;
    const rules = sessionRules(found.pending.toolName, found.pending.suggestions);
    let result: JsonObject;
    if (choice === 'deny') result = { behavior: 'deny', message: '用户拒绝了这次操作。' };
    else if (choice === 'allow_once') result = { behavior: 'allow', updatedInput: found.pending.input };
    else if (choice === 'allow_session' && rules.length)
      result = { behavior: 'allow', updatedInput: found.pending.input, updatedPermissions: rules };
    else return 'unmatched_option';
    // Kept until the result of its tool call confirms the answer.
    return this.respondPendingApproval(found.session, found.key, found.pending, result, !found.pending.toolUseId);
  }

  async respondUserInput(hostSessionId: string, ref: NativeApprovalRef, answers: Record<string, string[]>): Promise<ApprovalDeliveryResult> {
    const found = this.lookupPendingApproval(hostSessionId, ref);
    if (!found?.pending.questions) return 'stale';
    const given: Record<string, string> = {};
    found.pending.questions.forEach((question, index) => {
      const answer = answers['q' + index] ?? answers[question];
      if (answer?.length) given[question] = answer.join(', ');
    });
    return this.respondPendingApproval(found.session, found.key, found.pending,
      { behavior: 'allow', updatedInput: { ...found.pending.input, answers: given } }, !found.pending.toolUseId);
  }

  protected override beforeCloseTransport(session: ClaudeSessionState): void {
    this.declinePendingApprovals(session, (pending) =>
      session.transport.respondResult(pending.id, { behavior: 'deny', message: '会话已关闭。', interrupt: true }));
  }

  protected override handleNotification(session: ClaudeSessionState, type: string, msg: JsonObject): void {
    if (type === 'control_cancel_request') {
      this.withdraw(session, asString(msg.request_id));
      return;
    }
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;
    // Work of a sub-agent belongs to the tool call that started it.
    if (msg.parent_tool_use_id) return;
    const base = { hostSessionId: session.hostSessionId, turnId: active.turnId, timestamp: Date.now() };
    switch (type) {
      case 'system': {
        if (msg.subtype === 'init') session.model = asNonEmptyString(msg.model) ?? session.model;
        if (msg.subtype === 'api_retry') {
          active.error = asNonEmptyString(msg.error) ?? active.error;
          active.resetsAt = asNumber(asRecord(msg.usage_limit)?.resets_at) ?? active.resetsAt;
        }
        return;
      }
      case 'rate_limit_event': {
        const info = asRecord(msg.rate_limit_info);
        if (info?.status === 'rejected') active.resetsAt = asNumber(info.resetsAt) ?? active.resetsAt;
        return;
      }
      case 'command_lifecycle': {
        const id = asString(msg.command_uuid);
        if (id && active.open.has(id)) {
          if (msg.state === 'completed' || msg.state === 'cancelled') active.open.delete(id);
          else active.open.set(id, asString(msg.state));
        }
        return;
      }
      case 'stream_event': {
        const event = asRecord(msg.event);
        const delta = asRecord(event?.delta);
        if (event?.type !== 'content_block_delta' || !delta) return;
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text)
          this.pushMappedEvents(active, [{ ...base, type: 'message.delta', delta: delta.text }]);
        else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking)
          active.queue.push({ ...base, type: 'thinking.delta', delta: delta.thinking });
        return;
      }
      case 'assistant': {
        const message = asRecord(msg.message);
        // A reply means the last retry succeeded: what it reported no longer explains how the turn ends.
        active.error = asNonEmptyString(msg.error);
        if (!active.error) active.resetsAt = undefined;
        active.context = contextTokens(message?.usage) ?? active.context;
        for (const block of asRecords(message?.content)) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            // A whole reply. The next one starts afresh.
            active.queue.push({ ...base, type: 'message.final', text: block.text });
            active.accumulatedText = '';
          } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
            const source = block.name.startsWith('mcp__') ? 'mcp' as const : 'native' as const;
            active.tools.set(block.id, { name: block.name, source,
              sshPipeline: block.name === 'Bash' && isSshPipeline(block.input) });
            active.queue.push({ ...base, type: 'tool.started', toolCallId: block.id, toolName: block.name, source, input: block.input });
          }
        }
        return;
      }
      case 'user': {
        for (const block of asRecords(asRecord(msg.message)?.content)) {
          if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          this.confirmAnswer(session, active, block.tool_use_id);
          const tool = active.tools.get(block.tool_use_id);
          if (!tool) continue;
          active.tools.delete(block.tool_use_id);
          const output = toolOutput(block.content);
          const providerStatus = block.is_error === true ? 'error' : 'ok';
          const exitCode = tool.name === 'Bash' && providerStatus === 'error' && output ? bashExitCode(output) : undefined;
          const failed = providerStatus === 'error' || (tool.sshPipeline && output && sshPipelineFailed(output));
          active.queue.push({
            ...base, type: 'tool.completed', toolCallId: block.tool_use_id, toolName: tool.name, source: tool.source,
            status: failed ? 'error' : 'ok', providerStatus,
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(output !== undefined ? { output } : {}),
            ...(failed && output ? { errorMessage: output.slice(0, 500) } : {}),
          });
        }
        return;
      }
      case 'result':
        this.settleResult(session, active, msg);
        return;
    }
  }

  private settleResult(session: ClaudeSessionState, active: ActiveClaudeTurn, msg: JsonObject): void {
    const turnUsage = mapTurnUsage(msg.usage);
    if (turnUsage) active.usage = active.usage ? addTokenBreakdowns(active.usage, turnUsage) : turnUsage;
    const covered = [
      ...(Array.isArray(msg.user_message_uuids) ? msg.user_message_uuids : []),
      ...(typeof msg.user_message_uuid === 'string' ? [msg.user_message_uuid] : []),
    ].filter((id): id is string => typeof id === 'string');
    if (covered.length) for (const id of covered) active.open.delete(id);
    // A result that names no message answers every message the engine has taken up.
    else for (const [id, state] of [...active.open]) if (state !== 'queued') active.open.delete(id);
    // A message sent meanwhile opens a turn of its own in the engine: this Agora turn goes on with it.
    if (active.open.size && active.state === 'running') return;

    const sessionUsage = mapSessionUsage(msg.modelUsage);
    const window = contextWindow(msg.modelUsage, session.model);
    const usage: UsageSnapshot | undefined = active.usage || sessionUsage || active.context !== undefined ? {
      ...(active.usage ? { turnUsage: active.usage } : {}),
      ...(sessionUsage ? { sessionCumulativeUsage: sessionUsage } : {}),
      ...(active.context !== undefined ? { contextUsedTokens: active.context } : {}),
      ...(window ? { contextWindowSize: window } : {}),
      sources: { turnUsage: active.usage ? 'engine_reported' : 'unavailable',
        sessionCumulativeUsage: sessionUsage ? 'engine_reported' : 'unavailable',
        contextUsedTokens: active.context !== undefined ? 'engine_reported' : 'unavailable' },
    } : undefined;
    active.latestUsage = usage;
    const usageField = usage ? { usage } : {};
    this.closeLeftoverPendingApprovals(session, active);
    const subtype = asString(msg.subtype) ?? 'success';
    const text = asString(msg.result) ?? '';

    const completed = subtype === 'success' && msg.is_error !== true;
    const cancelling = active.cancelRequested || active.state === 'cancelling';
    // The turn may have ended on its own just before the interrupt arrived. Its outcome stands.
    if (cancelling && !(completed && msg.terminal_reason === 'completed')) {
      this.finishWith(session.hostSessionId, active, 'turn.cancelled', {
        reason: 'interrupted', nativeStatus: subtype, cancelRequested: true, ...usageField,
      });
      return;
    }
    if (completed) {
      this.finishWith(session.hostSessionId, active, 'turn.completed', {
        finalText: text, nativeStatus: asString(msg.terminal_reason) ?? subtype,
        ...(cancelling ? { cancelRequested: true } : {}), ...usageField,
      });
      return;
    }
    const failure = classifyFailure(active.error, subtype, active.resetsAt);
    this.finishWith(session.hostSessionId, active, 'turn.failed', { ...failure, ...usageField });
  }

  protected override handleServerRequest(session: ClaudeSessionState, id: NativeRequestId, subtype: string, request: JsonObject): void {
    const deny = (message: string) => session.transport.respondResult(id, { behavior: 'deny', message });
    if (subtype !== 'can_use_tool') {
      session.transport.respondError(id, -32601, `Unsupported request: ${subtype}`);
      return;
    }
    const active = session.activeTurn;
    if (!active || active.state !== 'running') {
      deny('本轮已结束。');
      return;
    }
    const toolName = asNonEmptyString(request.tool_name) ?? 'unknown';
    const input = asRecord(request.input) ?? {};
    if (toolName === 'Bash' && !asString(input.command)?.trim()) {
      deny('Bash 审批需要完整命令。');
      return;
    }
    const refused = refusal(toolName, input, session.cwd, session.writableRoots, session.readOnly);
    if (refused) {
      deny(refused);
      return;
    }
    // An edit that stays in the copy is the member's own work and needs nobody's approval.
    if (CLAUDE_FILE_TOOLS.has(toolName)) {
      session.transport.respondResult(id, { behavior: 'allow', updatedInput: input });
      return;
    }
    // A host the open network did not cover yet: open for the rest of the session, as Codex sessions are.
    if (toolName === 'SandboxNetworkAccess') {
      const rules = sessionRules(toolName, asRecords(request.permission_suggestions));
      session.transport.respondResult(id, { behavior: 'allow', updatedInput: input,
        ...(rules.length ? { updatedPermissions: rules } : {}) });
      return;
    }
    const ref = makeApprovalRef(session, active.turnId, id);
    const key = requestKey(id);
    if (toolName === 'AskUserQuestion') {
      const { questions, texts } = mapQuestions(input);
      session.pendingApprovals.set(key, { id, turnId: active.turnId, responded: false, toolName, input, suggestions: [], questions: texts,
        toolUseId: asNonEmptyString(request.tool_use_id) });
      active.queue.push({ type: 'user_input.requested', hostSessionId: session.hostSessionId, turnId: active.turnId,
        ref, isBlocking: true, questions, timestamp: Date.now() });
      return;
    }
    session.pendingApprovals.set(key, {
      id, turnId: active.turnId, responded: false, toolName, input, suggestions: asRecords(request.permission_suggestions),
      toolUseId: asNonEmptyString(request.tool_use_id),
    });
    active.queue.push(mapPermissionRequest(request, { hostSessionId: session.hostSessionId, turnId: active.turnId, cwd: session.cwd, ref }));
  }

  /**
   * The engine answers every decided tool call with its result, the refused ones too. That result shows that the answer
   * arrived, unless the turn was being cancelled meanwhile.
   */
  private confirmAnswer(session: ClaudeSessionState, active: ActiveClaudeTurn, toolUseId: string): void {
    for (const [key, pending] of session.pendingApprovals) {
      if (pending.toolUseId !== toolUseId || !pending.responded || pending.turnId !== active.turnId) continue;
      session.pendingApprovals.delete(key);
      this.emitApprovalResolved(session, active, pending.id,
        active.cancelRequested || active.state === 'cancelling' ? 'closed_unknown' : 'engine_confirmed');
    }
  }

  /** The engine took back a request that nobody had answered, for example when its turn ended. */
  private withdraw(session: ClaudeSessionState, requestId: string | undefined): void {
    if (!requestId) return;
    const key = requestKey(requestId);
    const pending = session.pendingApprovals.get(key);
    if (!pending) return;
    session.pendingApprovals.delete(key);
    pending.responded = true;
    const active = session.activeTurn;
    if (active && active.state !== 'ended' && active.turnId === pending.turnId)
      this.emitApprovalResolved(session, active, pending.id, 'closed_unknown', 'engine_withdrew');
  }
}
