import type {
  AgoraEvent,
  ApprovalKind,
  McpServerSpec,
  NativeRequestId,
  TokenUsageBreakdown,
  UsageSnapshot,
  UserInputQuestion,
} from '@agora/protocol';
import type { JsonObject } from '../json-rpc-stdio.js';

function asRecord(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function extractCodexVersionFromUserAgent(userAgent: unknown): string {
  if (typeof userAgent !== 'string') return 'unknown';
  const match = userAgent.match(/\/([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)/);
  return match?.[1] ?? 'unknown';
}

/** Maps provider-neutral McpServerSpec[] into Codex config.mcp_servers format. */
export function mapMcpServersToCodexConfig(servers: readonly McpServerSpec[]): JsonObject | undefined {
  if (servers.length === 0) return undefined;
  const mcpServers: JsonObject = {};
  for (const server of servers) {
    if (server.transport === 'stdio') {
      mcpServers[server.name] = {
        command: server.command,
        args: [...server.args],
        ...(Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
      };
    } else {
      mcpServers[server.name] = {
        url: server.url,
        ...(Object.keys(server.headers).length > 0 ? { http_headers: { ...server.headers } } : {}),
      };
    }
  }
  return { mcp_servers: mcpServers };
}

function parseTokenBreakdown(raw: unknown): TokenUsageBreakdown | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const breakdown: TokenUsageBreakdown = {
    ...(asNumber(rec.inputTokens) !== undefined ? { inputTokens: Math.trunc(rec.inputTokens as number) } : {}),
    ...(asNumber(rec.outputTokens) !== undefined ? { outputTokens: Math.trunc(rec.outputTokens as number) } : {}),
    ...(asNumber(rec.cachedInputTokens) !== undefined
      ? { cachedInputTokens: Math.trunc(rec.cachedInputTokens as number) }
      : {}),
    ...(asNumber(rec.reasoningOutputTokens) !== undefined
      ? { reasoningOutputTokens: Math.trunc(rec.reasoningOutputTokens as number) }
      : {}),
    ...(asNumber(rec.totalTokens) !== undefined ? { totalTokens: Math.trunc(rec.totalTokens as number) } : {}),
  };
  return Object.keys(breakdown).length > 0 ? breakdown : undefined;
}

export function subtractTokenBreakdowns(
  end: TokenUsageBreakdown,
  start: TokenUsageBreakdown,
): TokenUsageBreakdown {
  const sub = (a?: number, b?: number): number | undefined => {
    if (a === undefined) return undefined;
    if (b === undefined) return a;
    return Math.max(0, a - b);
  };
  return {
    ...(sub(end.inputTokens, start.inputTokens) !== undefined
      ? { inputTokens: sub(end.inputTokens, start.inputTokens) }
      : {}),
    ...(sub(end.outputTokens, start.outputTokens) !== undefined
      ? { outputTokens: sub(end.outputTokens, start.outputTokens) }
      : {}),
    ...(sub(end.cachedInputTokens, start.cachedInputTokens) !== undefined
      ? { cachedInputTokens: sub(end.cachedInputTokens, start.cachedInputTokens) }
      : {}),
    ...(sub(end.reasoningOutputTokens, start.reasoningOutputTokens) !== undefined
      ? { reasoningOutputTokens: sub(end.reasoningOutputTokens, start.reasoningOutputTokens) }
      : {}),
    ...(sub(end.totalTokens, start.totalTokens) !== undefined
      ? { totalTokens: sub(end.totalTokens, start.totalTokens) }
      : {}),
  };
}

export function addTokenBreakdowns(a: TokenUsageBreakdown, b: TokenUsageBreakdown): TokenUsageBreakdown {
  const add = (x?: number, y?: number): number | undefined => {
    if (x === undefined && y === undefined) return undefined;
    return (x ?? 0) + (y ?? 0);
  };
  return {
    ...(add(a.inputTokens, b.inputTokens) !== undefined ? { inputTokens: add(a.inputTokens, b.inputTokens) } : {}),
    ...(add(a.outputTokens, b.outputTokens) !== undefined ? { outputTokens: add(a.outputTokens, b.outputTokens) } : {}),
    ...(add(a.cachedInputTokens, b.cachedInputTokens) !== undefined
      ? { cachedInputTokens: add(a.cachedInputTokens, b.cachedInputTokens) }
      : {}),
    ...(add(a.reasoningOutputTokens, b.reasoningOutputTokens) !== undefined
      ? { reasoningOutputTokens: add(a.reasoningOutputTokens, b.reasoningOutputTokens) }
      : {}),
    ...(add(a.totalTokens, b.totalTokens) !== undefined ? { totalTokens: add(a.totalTokens, b.totalTokens) } : {}),
  };
}

export function tokenBreakdownEquals(a?: TokenUsageBreakdown, b?: TokenUsageBreakdown): boolean {
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens &&
    a.totalTokens === b.totalTokens
  );
}

export interface CodexTurnUsageState {
  readonly baselineTotal?: TokenUsageBreakdown;
  readonly baselineBrokenByGap?: boolean;
  firstSnapshotTotal?: TokenUsageBreakdown;
  firstSnapshotLast?: TokenUsageBreakdown;
}

export function mapCodexTokenUsage(params: JsonObject, turnState?: CodexTurnUsageState): UsageSnapshot | null {
  const tokenUsage = asRecord(params.tokenUsage);
  if (!tokenUsage) return null;
  const lastStepUsage = parseTokenBreakdown(tokenUsage.last);
  const sessionCumulativeUsage = parseTokenBreakdown(tokenUsage.total);
  const contextWindowSize =
    asNumber(tokenUsage.modelContextWindow) !== undefined ? Math.trunc(tokenUsage.modelContextWindow as number) : null;
  const contextUsedTokens = lastStepUsage?.inputTokens;

  if (!lastStepUsage && !sessionCumulativeUsage && contextWindowSize === null) return null;

  let turnUsage: TokenUsageBreakdown | undefined;
  let turnUsageSource: 'engine_reported' | 'adapter_delta' | 'unavailable' = 'unavailable';

  if (turnState?.baselineBrokenByGap) {
    // A prior turn ended without a cumulative snapshot; do not misattribute the multi-turn jump
    // or a stale `last` step to this turn. This snapshot restores sessionCumulativeUsage for the next turn.
    turnUsage = undefined;
    turnUsageSource = 'unavailable';
  } else if (turnState?.baselineTotal && sessionCumulativeUsage) {
    // Trusted cumulative baseline from immediately preceding turn: exact multi-step & duplicate-safe delta.
    turnUsage = subtractTokenBreakdowns(sessionCumulativeUsage, turnState.baselineTotal);
    turnUsageSource = 'adapter_delta';
  } else if (turnState && sessionCumulativeUsage) {
    // First turn without a pre-turn cumulative baseline (e.g. first turn after thread/start or thread/resume):
    // capture the first snapshot's `total` and `last`; subsequent distinct steps add `(total_k - total_1)`.
    if (!turnState.firstSnapshotTotal) {
      turnState.firstSnapshotTotal = sessionCumulativeUsage;
      turnState.firstSnapshotLast = lastStepUsage;
    }
    if (turnState.firstSnapshotLast) {
      if (tokenBreakdownEquals(sessionCumulativeUsage, turnState.firstSnapshotTotal)) {
        turnUsage = turnState.firstSnapshotLast;
        turnUsageSource = 'engine_reported';
      } else {
        const subsequentDelta = subtractTokenBreakdowns(sessionCumulativeUsage, turnState.firstSnapshotTotal);
        turnUsage = addTokenBreakdowns(turnState.firstSnapshotLast, subsequentDelta);
        turnUsageSource = 'adapter_delta';
      }
    } else {
      turnUsage = undefined;
      turnUsageSource = 'unavailable';
    }
  } else if (lastStepUsage) {
    turnUsage = lastStepUsage;
    turnUsageSource = 'engine_reported';
  }

  return {
    ...(turnUsage ? { turnUsage } : {}),
    ...(lastStepUsage ? { lastStepUsage } : {}),
    ...(sessionCumulativeUsage ? { sessionCumulativeUsage } : {}),
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    contextWindowSize,
    sources: {
      turnUsage: turnUsageSource,
      sessionCumulativeUsage: sessionCumulativeUsage ? 'engine_reported' : 'unavailable',
      contextUsedTokens: contextUsedTokens !== undefined ? 'estimated_from_last_input' : 'unavailable',
    },
  };
}

export interface CodexItemTracker {
  readonly toolNamesByItemId: Map<string, { name: string; source: 'native' | 'mcp' | 'unknown' }>;
}

export function createCodexItemTracker(): CodexItemTracker {
  return { toolNamesByItemId: new Map() };
}

function resolveCodexItemTool(item: JsonObject): {
  toolCallId: string;
  toolName: string;
  source: 'native' | 'mcp' | 'unknown';
  input?: unknown;
  output?: unknown;
  exitCode?: number;
  status: 'ok' | 'error' | 'cancelled' | 'unknown';
  errorMessage?: string;
} | null {
  const type = asString(item.type);
  const id = asString(item.id);
  if (!type || !id) return null;

  if (type === 'commandExecution') {
    const command = asString(item.command) ?? '';
    const exitCode = asNumber(item.exitCode);
    const statusRaw = asString(item.status);
    const status =
      statusRaw === 'completed'
        ? exitCode === undefined || exitCode === 0
          ? 'ok'
          : 'error'
        : statusRaw === 'declined' || statusRaw === 'cancelled'
          ? 'cancelled'
          : statusRaw === 'failed'
            ? 'error'
            : 'unknown';
    return {
      toolCallId: id,
      toolName: 'command_execution',
      source: 'native',
      input: { command, ...(asString(item.cwd) ? { cwd: item.cwd } : {}) },
      output: asString(item.aggregatedOutput),
      ...(exitCode !== undefined ? { exitCode: Math.trunc(exitCode) } : {}),
      status,
    };
  }

  if (type === 'fileChange') {
    const statusRaw = asString(item.status);
    const status =
      statusRaw === 'completed'
        ? 'ok'
        : statusRaw === 'declined' || statusRaw === 'cancelled'
          ? 'cancelled'
          : statusRaw === 'failed'
            ? 'error'
            : 'unknown';
    return {
      toolCallId: id,
      toolName: 'file_change',
      source: 'native',
      input: item.changes,
      output: item.changes,
      status,
    };
  }

  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    const server = asString(item.server);
    const tool = asString(item.tool) ?? asString(item.name) ?? type;
    const toolName = server ? `${server}::${tool}` : tool;
    const statusRaw = asString(item.status);
    const errRec = asRecord(item.error);
    const errorMessage = asString(errRec?.message) ?? asString(item.error);
    const status =
      statusRaw === 'completed' && !errorMessage
        ? 'ok'
        : statusRaw === 'failed' || Boolean(errorMessage)
          ? 'error'
          : statusRaw === 'cancelled' || statusRaw === 'declined'
            ? 'cancelled'
            : 'unknown';
    return {
      toolCallId: id,
      toolName,
      source: type === 'mcpToolCall' ? 'mcp' : 'native',
      input: item.arguments,
      output: item.result,
      status,
      ...(errorMessage ? { errorMessage } : {}),
    };
  }

  return null;
}

export function mapCodexNotificationToEvents(
  method: string,
  params: JsonObject,
  ctx: {
    readonly hostSessionId: string;
    readonly turnId: string;
    readonly tracker: CodexItemTracker;
    readonly now?: () => number;
  },
): AgoraEvent[] {
  const timestamp = (ctx.now ?? Date.now)();

  switch (method) {
    case 'item/agentMessage/delta': {
      const delta = asString(params.delta);
      if (delta === undefined) return [];
      return [
        {
          type: 'message.delta',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          ...(asString(params.itemId) ? { itemId: asString(params.itemId) } : {}),
          delta,
          timestamp,
        },
      ];
    }

    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta': {
      const delta = asString(params.delta);
      if (delta === undefined) return [];
      return [
        {
          type: 'thinking.delta',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          ...(asString(params.itemId) ? { itemId: asString(params.itemId) } : {}),
          delta,
          timestamp,
        },
      ];
    }

    case 'item/commandExecution/outputDelta':
    case 'item/fileChange/outputDelta': {
      const delta = asString(params.delta);
      const itemId = asString(params.itemId);
      if (delta === undefined || !itemId) return [];
      return [
        {
          type: 'tool.progress',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          toolCallId: itemId,
          outputDelta: delta,
          timestamp,
        },
      ];
    }

    case 'item/started': {
      const item = asRecord(params.item);
      if (!item) return [];
      const tool = resolveCodexItemTool(item);
      if (!tool) return [];
      ctx.tracker.toolNamesByItemId.set(tool.toolCallId, { name: tool.toolName, source: tool.source });
      return [
        {
          type: 'tool.started',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          toolCallId: tool.toolCallId,
          toolName: tool.toolName,
          source: tool.source,
          ...(tool.input !== undefined ? { input: tool.input } : {}),
          timestamp,
        },
      ];
    }

    case 'item/completed': {
      const item = asRecord(params.item);
      if (!item) return [];
      const itemType = asString(item.type);
      if (itemType === 'agentMessage') {
        const text = asString(item.text);
        if (text === undefined) return [];
        return [
          {
            type: 'message.final',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            ...(asString(item.id) ? { itemId: asString(item.id) } : {}),
            text,
            timestamp,
          },
        ];
      }

      const tool = resolveCodexItemTool(item);
      if (!tool) return [];
      const prev = ctx.tracker.toolNamesByItemId.get(tool.toolCallId);
      const events: AgoraEvent[] = [];
      if (!prev) {
        events.push({
          type: 'tool.started',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          toolCallId: tool.toolCallId,
          toolName: tool.toolName,
          source: tool.source,
          ...(tool.input !== undefined ? { input: tool.input } : {}),
          timestamp,
        });
      }
      events.push({
        type: 'tool.completed',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        toolCallId: tool.toolCallId,
        toolName: prev?.name ?? tool.toolName,
        source: prev?.source ?? tool.source,
        status: tool.status,
        ...(tool.output !== undefined ? { output: tool.output } : {}),
        ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
        ...(tool.errorMessage ? { errorMessage: tool.errorMessage } : {}),
        timestamp,
      });
      return events;
    }

    case 'turn/plan/updated': {
      const rawPlan = Array.isArray(params.plan) ? params.plan : [];
      const entries = rawPlan
        .map((entry) => asRecord(entry))
        .filter((entry): entry is JsonObject => entry !== null)
        .map((entry) => ({
          step: asString(entry.step) ?? '',
          status: asString(entry.status) ?? 'pending',
        }))
        .filter((entry) => entry.step.length > 0);
      return [
        {
          type: 'plan.updated',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          ...(asString(params.explanation) ? { explanation: asString(params.explanation) } : {}),
          entries,
          timestamp,
        },
      ];
    }

    case 'turn/diff/updated': {
      const diff = asString(params.diff);
      if (diff === undefined) return [];
      return [
        {
          type: 'diff.updated',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          diff,
          timestamp,
        },
      ];
    }

    case 'thread/tokenUsage/updated': {
      const usage = mapCodexTokenUsage(params);
      if (!usage) return [];
      return [
        {
          type: 'usage.updated',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          usage,
          timestamp,
        },
      ];
    }

    case 'error': {
      const errRec = asRecord(params.error) ?? params;
      const message = asString(errRec.message) ?? 'Codex app-server error';
      const code = asString(errRec.code) ?? 'CODEX_ERROR';
      const willRetry = params.willRetry === true;
      return [
        {
          type: 'error',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          code,
          message,
          transient: willRetry,
          timestamp,
        },
      ];
    }

    default:
      return [];
  }
}

export function mapCodexServerRequestToEvent(
  id: NativeRequestId,
  method: string,
  params: JsonObject,
  ctx: {
    readonly hostSessionId: string;
    readonly turnId: string;
    readonly connectionInstanceId: string;
    readonly connectionGeneration: number;
    readonly now?: () => number;
  },
): AgoraEvent | null {
  const timestamp = (ctx.now ?? Date.now)();
  const ref = {
    connectionInstanceId: ctx.connectionInstanceId,
    connectionGeneration: ctx.connectionGeneration,
    turnId: ctx.turnId,
    nativeRequestId: id,
  };

  if (
    method === 'item/commandExecution/requestApproval' ||
    method === 'execCommandApproval' ||
    method === 'item/fileChange/requestApproval' ||
    method === 'applyPatchApproval' ||
    method === 'item/permissions/requestApproval'
  ) {
    const kind: ApprovalKind =
      method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval'
        ? 'command'
        : method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
          ? 'file_change'
          : 'permissions';
    const command = asString(params.command);
    const cwd = asString(params.cwd) ?? asString(params.grantRoot);
    const reason = asString(params.reason);
    const summary =
      kind === 'command'
        ? `Run command: ${command ?? '(unknown command)'}`
        : kind === 'file_change'
          ? `Apply file changes${cwd ? ` under ${cwd}` : ''}`
          : reason ?? 'Request additional permissions';

    return {
      type: 'approval.requested',
      hostSessionId: ctx.hostSessionId,
      turnId: ctx.turnId,
      ref,
      kind,
      summary,
      ...(command ? { command } : {}),
      ...(cwd ? { cwd } : {}),
      ...(reason ? { reason } : {}),
      options: [
        { id: 'accept', kind: 'allow_once', nativeKind: 'accept', scope: 'once', label: 'Allow once' },
        {
          id: 'acceptForSession',
          kind: 'allow_session',
          nativeKind: 'acceptForSession',
          scope: 'session',
          label: 'Allow for session',
        },
        { id: 'decline', kind: 'deny', nativeKind: 'decline', scope: 'once', label: 'Deny' },
      ],
      rawParams: params,
      timestamp,
    };
  }

  if (method === 'mcpServer/elicitation/request') {
    const serverName = asString(params.serverName) ?? 'mcp';
    const message = asString(params.message) ?? `Approve MCP request from ${serverName}`;
    return {
      type: 'approval.requested',
      hostSessionId: ctx.hostSessionId,
      turnId: ctx.turnId,
      ref,
      kind: 'mcp',
      summary: `[MCP:${serverName}] ${message}`,
      options: [
        { id: 'accept', kind: 'allow_once', nativeKind: 'accept', scope: 'once', label: 'Allow once' },
        { id: 'decline', kind: 'deny', nativeKind: 'decline', scope: 'once', label: 'Deny' },
      ],
      rawParams: params,
      timestamp,
    };
  }

  if (method === 'item/tool/requestUserInput') {
    const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
    const questions: UserInputQuestion[] = rawQuestions
      .map((q) => asRecord(q))
      .filter((q): q is JsonObject => q !== null)
      .map((q, idx) => ({
        id: asString(q.id) ?? `q-${idx}`,
        ...(asString(q.header) ? { header: asString(q.header) } : {}),
        question: asString(q.question) ?? '',
        ...(Array.isArray(q.options)
          ? {
              options: q.options
                .map((o) => asRecord(o))
                .filter((o): o is JsonObject => o !== null)
                .map((o) => ({
                  label: asString(o.label) ?? '',
                  ...(asString(o.description) ? { description: asString(o.description) } : {}),
                })),
            }
          : {}),
        ...(typeof q.isSecret === 'boolean' ? { isSecret: q.isSecret } : {}),
      }));

    return {
      type: 'user_input.requested',
      hostSessionId: ctx.hostSessionId,
      turnId: ctx.turnId,
      ref,
      isBlocking: params.isBlocking !== false,
      questions,
      autoResolutionMs: asNumber(params.autoResolutionMs) ?? null,
      timestamp,
    };
  }

  return null;
}
