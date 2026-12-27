import type {
  AgoraEvent,
  ApprovalKind,
  ApprovalOptionPreview,
  McpServerSpec,
  NativeRequestId,
  TokenUsageBreakdown,
  UsageSnapshot,
  UserInputQuestion,
} from '@agora/protocol';
import type { JsonObject } from '../json-rpc-stdio.js';
import {
  addTokenBreakdowns,
  asNumber,
  asRecord,
  asRecords,
  asString,
  makeApprovalRef,
  mapPlanEntries,
  parseTokenBreakdown,
  subtractTokenBreakdowns,
  tokenBreakdownEquals,
} from '../protocol-utils.js';

export { addTokenBreakdowns, subtractTokenBreakdowns, tokenBreakdownEquals };

export function extractCodexVersionFromUserAgent(userAgent: unknown): string {
  return typeof userAgent === 'string'
    ? userAgent.match(/\/([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s)]+)?)/)?.[1] ?? 'unknown'
    : 'unknown';
}

/** Maps provider-neutral McpServerSpec[] into Codex config.mcp_servers format. */
export function mapMcpServersToCodexConfig(servers: readonly McpServerSpec[], delivery?: 'report' | 'write'): JsonObject | undefined {
  if (servers.length === 0) return undefined;
  const mcpServers: JsonObject = {};
  for (const server of servers) {
    mcpServers[server.name] =
      server.transport === 'stdio'
        ? {
            command: server.command,
            args: [...server.args],
            ...(delivery && server.name === 'agora' ? { tools: {
              agora_collaborate: { approval_mode: 'approve' },
              agora_context: { approval_mode: 'approve' },
              agora_board: { approval_mode: 'approve' },
              agora_library: { approval_mode: 'approve' },
              agora_check: { approval_mode: 'approve' },
              agora_handoff: { approval_mode: 'approve' },
              ...(delivery === 'write' ? { agora_commit: { approval_mode: 'approve' } } : {}),
            } } : {}),
            ...(Object.keys(server.env).length > 0 ? { env: { ...server.env } } : {}),
          }
        : {
            url: server.url,
            ...(Object.keys(server.headers).length > 0 ? { http_headers: { ...server.headers } } : {}),
          };
  }
  return { mcp_servers: mcpServers };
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
  const rawContextWindow = asNumber(tokenUsage.modelContextWindow);
  const contextWindowSize = rawContextWindow !== undefined ? Math.trunc(rawContextWindow) : null;
  const contextUsedTokens = lastStepUsage?.inputTokens;
  if (!lastStepUsage && !sessionCumulativeUsage && contextWindowSize === null) return null;

  let turnUsage: TokenUsageBreakdown | undefined;
  let turnUsageSource: 'engine_reported' | 'adapter_delta' | 'unavailable' = 'unavailable';

  if (turnState?.baselineBrokenByGap) {
    turnUsage = undefined;
  } else if (turnState?.baselineTotal && sessionCumulativeUsage) {
    turnUsage = subtractTokenBreakdowns(sessionCumulativeUsage, turnState.baselineTotal);
    turnUsageSource = 'adapter_delta';
  } else if (turnState && sessionCumulativeUsage) {
    if (!turnState.firstSnapshotTotal) {
      turnState.firstSnapshotTotal = sessionCumulativeUsage;
      turnState.firstSnapshotLast = lastStepUsage;
    }
    if (turnState.firstSnapshotLast) {
      const sameStep = tokenBreakdownEquals(sessionCumulativeUsage, turnState.firstSnapshotTotal);
      turnUsage = sameStep
        ? turnState.firstSnapshotLast
        : addTokenBreakdowns(
            turnState.firstSnapshotLast,
            subtractTokenBreakdowns(sessionCumulativeUsage, turnState.firstSnapshotTotal),
          );
      turnUsageSource = sameStep ? 'engine_reported' : 'adapter_delta';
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

function mapCodexStatus(
  statusRaw: string | undefined,
  opts?: { readonly nonZeroExit?: boolean; readonly hasErrorMessage?: boolean },
): 'ok' | 'error' | 'cancelled' | 'unknown' {
  if (statusRaw === 'completed') return opts?.nonZeroExit || opts?.hasErrorMessage ? 'error' : 'ok';
  if (statusRaw === 'failed' || opts?.hasErrorMessage) return 'error';
  if (statusRaw === 'declined' || statusRaw === 'cancelled') return 'cancelled';
  return 'unknown';
}

function resolveCodexItemTool(item: JsonObject) {
  const type = asString(item.type);
  const id = asString(item.id);
  if (!type || !id) return null;
  const statusRaw = asString(item.status);

  if (type === 'commandExecution') {
    const exitCode = asNumber(item.exitCode);
    return {
      toolCallId: id,
      toolName: 'command_execution',
      source: 'native' as const,
      input: { command: asString(item.command) ?? '', ...(asString(item.cwd) ? { cwd: item.cwd } : {}) } as unknown,
      output: asString(item.aggregatedOutput) as unknown,
      ...(exitCode !== undefined ? { exitCode: Math.trunc(exitCode) } : {}),
      status: mapCodexStatus(statusRaw, { nonZeroExit: exitCode !== undefined && exitCode !== 0 }),
      errorMessage: undefined as string | undefined,
    };
  }
  if (type === 'fileChange') {
    return {
      toolCallId: id,
      toolName: 'file_change',
      source: 'native' as const,
      input: item.changes,
      output: item.changes,
      exitCode: undefined as number | undefined,
      status: mapCodexStatus(statusRaw),
      errorMessage: undefined as string | undefined,
    };
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    const server = asString(item.server);
    const tool = asString(item.tool) ?? asString(item.name) ?? type;
    const errorMessage = asString(asRecord(item.error)?.message) ?? asString(item.error);
    return {
      toolCallId: id,
      toolName: server ? `${server}::${tool}` : tool,
      source: (type === 'mcpToolCall' ? 'mcp' : 'native') as 'native' | 'mcp' | 'unknown',
      input: item.arguments,
      output: item.result,
      exitCode: undefined as number | undefined,
      status: mapCodexStatus(statusRaw, { hasErrorMessage: Boolean(errorMessage) || asRecord(item.result)?.isError === true }),
      errorMessage,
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
  const base = { hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: (ctx.now ?? Date.now)() };
  const makeToolStarted = (tool: NonNullable<ReturnType<typeof resolveCodexItemTool>>): AgoraEvent => ({
    ...base,
    type: 'tool.started',
    toolCallId: tool.toolCallId,
    toolName: tool.toolName,
    source: tool.source,
    ...(tool.input !== undefined ? { input: tool.input } : {}),
  });

  switch (method) {
    case 'item/agentMessage/delta':
    case 'item/reasoning/textDelta':
    case 'item/reasoning/summaryTextDelta': {
      const delta = asString(params.delta);
      if (delta === undefined) return [];
      const itemId = asString(params.itemId);
      const type = method === 'item/agentMessage/delta' ? 'message.delta' : 'thinking.delta';
      return [{ ...base, type, ...(itemId ? { itemId } : {}), delta }];
    }
    case 'item/commandExecution/outputDelta':
    case 'item/fileChange/outputDelta': {
      const delta = asString(params.delta);
      const itemId = asString(params.itemId);
      return delta !== undefined && itemId
        ? [{ ...base, type: 'tool.progress', toolCallId: itemId, outputDelta: delta }]
        : [];
    }
    case 'item/started': {
      const item = asRecord(params.item);
      const tool = item ? resolveCodexItemTool(item) : null;
      if (!tool) return [];
      ctx.tracker.toolNamesByItemId.set(tool.toolCallId, { name: tool.toolName, source: tool.source });
      return [makeToolStarted(tool)];
    }
    case 'item/completed': {
      const item = asRecord(params.item);
      if (!item) return [];
      if (asString(item.type) === 'agentMessage') {
        const text = asString(item.text);
        const itemId = asString(item.id);
        return text !== undefined ? [{ ...base, type: 'message.final', ...(itemId ? { itemId } : {}), text }] : [];
      }
      const tool = resolveCodexItemTool(item);
      if (!tool) return [];
      const prev = ctx.tracker.toolNamesByItemId.get(tool.toolCallId);
      const events: AgoraEvent[] = prev ? [] : [makeToolStarted(tool)];
      events.push({
        ...base,
        type: 'tool.completed',
        toolCallId: tool.toolCallId,
        toolName: prev?.name ?? tool.toolName,
        source: prev?.source ?? tool.source,
        status: tool.status,
        providerStatus: mapCodexStatus(asString(item.status)),
        ...(tool.output !== undefined ? { output: tool.output } : {}),
        ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
        ...(tool.errorMessage ? { errorMessage: tool.errorMessage } : {}),
      });
      return events;
    }
    case 'turn/plan/updated': {
      const explanation = asString(params.explanation);
      return [{ ...base, type: 'plan.updated', ...(explanation ? { explanation } : {}), entries: mapPlanEntries(params.plan) }];
    }
    case 'turn/diff/updated': {
      const diff = asString(params.diff);
      return diff !== undefined ? [{ ...base, type: 'diff.updated', diff }] : [];
    }
    case 'thread/tokenUsage/updated': {
      const usage = mapCodexTokenUsage(params);
      return usage ? [{ ...base, type: 'usage.updated', usage }] : [];
    }
    case 'error': {
      const errRec = asRecord(params.error) ?? params;
      return [
        {
          ...base,
          type: 'error',
          code: asString(errRec.code) ?? 'CODEX_ERROR',
          message: asString(errRec.message) ?? 'Codex app-server error',
          transient: params.willRetry === true,
        },
      ];
    }
    default:
      return [];
  }
}

const CODEX_APPROVAL_KIND_BY_METHOD: Record<string, ApprovalKind> = {
  'item/commandExecution/requestApproval': 'command',
  execCommandApproval: 'command',
  'item/fileChange/requestApproval': 'file_change',
  applyPatchApproval: 'file_change',
  'item/permissions/requestApproval': 'permissions',
  'mcpServer/elicitation/request': 'mcp',
};

const CODEX_STANDARD_OPTIONS: readonly ApprovalOptionPreview[] = [
  { id: 'accept', kind: 'allow_once', nativeKind: 'accept', scope: 'once', label: 'Allow once' },
  { id: 'acceptForSession', kind: 'allow_session', nativeKind: 'acceptForSession', scope: 'session', label: 'Allow for session' },
  { id: 'decline', kind: 'deny', nativeKind: 'decline', scope: 'once', label: 'Deny' },
];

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
  const ref = makeApprovalRef(ctx, ctx.turnId, id);

  const kind = CODEX_APPROVAL_KIND_BY_METHOD[method];
  if (kind) {
    if (kind === 'mcp') {
      const serverName = asString(params.serverName) ?? 'mcp';
      const message = asString(params.message) ?? `Approve MCP request from ${serverName}`;
      return {
        type: 'approval.requested',
        hostSessionId: ctx.hostSessionId,
        turnId: ctx.turnId,
        ref,
        kind,
        summary: `[MCP:${serverName}] ${message}`,
        options: [CODEX_STANDARD_OPTIONS[0]!, CODEX_STANDARD_OPTIONS[2]!],
        rawParams: params,
        timestamp,
      };
    }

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
      options: [...CODEX_STANDARD_OPTIONS],
      rawParams: params,
      timestamp,
    };
  }

  if (method === 'item/tool/requestUserInput') {
    const questions: UserInputQuestion[] = asRecords(params.questions).map((q, idx) => {
      const header = asString(q.header);
      return {
        id: asString(q.id) ?? `q-${idx}`,
        ...(header ? { header } : {}),
        question: asString(q.question) ?? '',
        ...(Array.isArray(q.options)
          ? {
              options: asRecords(q.options).map((o) => {
                const description = asString(o.description);
                return { label: asString(o.label) ?? '', ...(description ? { description } : {}) };
              }),
            }
          : {}),
        ...(typeof q.isSecret === 'boolean' ? { isSecret: q.isSecret } : {}),
      };
    });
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
