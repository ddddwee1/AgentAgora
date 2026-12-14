import type {
  AgoraEvent,
  ApprovalDecision,
  ApprovalKind,
  ApprovalOptionPreview,
  McpServerSpec,
  NativeRequestId,
  UsageSnapshot,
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

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
  readonly name: string;
}

export interface AgyUpdateTracker {
  readonly startedToolCalls: Map<string, { name: string; source: 'native' | 'mcp' | 'unknown' }>;
  readonly completedToolCalls: Set<string>;
}

export function createAgyUpdateTracker(): AgyUpdateTracker {
  return {
    startedToolCalls: new Map(),
    completedToolCalls: new Set(),
  };
}

/** Maps provider-neutral McpServerSpec[] into standard ACP v1 mcpServers array. */
export function mapMcpServersToAcp(servers: readonly McpServerSpec[]): JsonObject[] {
  return servers.map((server) => {
    if (server.transport === 'stdio') {
      return {
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
      };
    }
    return {
      type: server.transport,
      name: server.name,
      url: server.url,
      headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })),
    };
  });
}

function extractTextFromAcpContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(extractTextFromAcpContent).filter(Boolean).join('\n');
  }
  const rec = asRecord(value);
  if (!rec) return '';
  if (typeof rec.text === 'string') return rec.text;
  if (rec.content !== undefined) return extractTextFromAcpContent(rec.content);
  return '';
}

export function mapAcpTurnUsageBucket(raw: unknown): NonNullable<UsageSnapshot['turnUsage']> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const inputTokens = asNumber(rec.inputTokens) ?? asNumber(rec.input_tokens);
  const outputTokens = asNumber(rec.outputTokens) ?? asNumber(rec.output_tokens);
  const cachedInputTokens =
    asNumber(rec.cachedInputTokens) ?? asNumber(rec.cachedReadTokens) ?? asNumber(rec.cache_read_tokens);
  const reasoningOutputTokens =
    asNumber(rec.reasoningOutputTokens) ?? asNumber(rec.thoughtTokens) ?? asNumber(rec.reasoning_output_tokens);
  const totalTokens = asNumber(rec.totalTokens) ?? asNumber(rec.total_tokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedInputTokens === undefined &&
    reasoningOutputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens: Math.trunc(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.trunc(outputTokens) } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens: Math.trunc(cachedInputTokens) } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens: Math.trunc(reasoningOutputTokens) } : {}),
    ...(totalTokens !== undefined ? { totalTokens: Math.trunc(totalTokens) } : {}),
  };
}

function mapAcpUsageUpdate(inner: JsonObject): UsageSnapshot | null {
  const used = asNumber(inner.used);
  const size = asNumber(inner.size);
  const inputTokens = asNumber(inner.inputTokens) ?? asNumber(inner.input_tokens);
  const outputTokens = asNumber(inner.outputTokens) ?? asNumber(inner.output_tokens);
  const totalTokens = asNumber(inner.totalTokens) ?? asNumber(inner.total_tokens);
  const cachedInputTokens = asNumber(inner.cachedInputTokens) ?? asNumber(inner.cache_read_tokens);

  const meta = asRecord(inner._meta);
  const antigravityMeta = asRecord(meta?.antigravity);
  const turnUsage = mapAcpTurnUsageBucket(antigravityMeta?.turnUsage);

  const hasCumulative =
    inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined || cachedInputTokens !== undefined;
  if (!hasCumulative && !turnUsage && used === undefined && size === undefined) return null;

  return {
    ...(turnUsage ? { turnUsage } : {}),
    ...(hasCumulative
      ? {
          sessionCumulativeUsage: {
            ...(inputTokens !== undefined ? { inputTokens: Math.trunc(inputTokens) } : {}),
            ...(outputTokens !== undefined ? { outputTokens: Math.trunc(outputTokens) } : {}),
            ...(cachedInputTokens !== undefined ? { cachedInputTokens: Math.trunc(cachedInputTokens) } : {}),
            ...(totalTokens !== undefined ? { totalTokens: Math.trunc(totalTokens) } : {}),
          },
        }
      : {}),
    ...(used !== undefined ? { contextUsedTokens: Math.trunc(used) } : {}),
    ...(size !== undefined ? { contextWindowSize: Math.trunc(size) } : {}),
    sources: {
      turnUsage: turnUsage ? 'engine_reported' : 'unavailable',
      sessionCumulativeUsage: hasCumulative ? 'engine_reported' : 'unavailable',
      contextUsedTokens: used !== undefined ? 'engine_reported' : 'unavailable',
    },
  };
}

export function mapAcpSessionUpdateToEvents(
  params: JsonObject,
  ctx: {
    readonly hostSessionId: string;
    readonly turnId: string;
    readonly tracker: AgyUpdateTracker;
    readonly now?: () => number;
  },
): AgoraEvent[] {
  const inner = asRecord(params.update) ?? params;
  const updateType = asString(inner.sessionUpdate);
  if (!updateType) return [];
  const timestamp = (ctx.now ?? Date.now)();

  switch (updateType) {
    case 'agent_message_chunk': {
      const content = asRecord(inner.content);
      const delta = asString(content?.text) ?? asString(inner.text);
      if (delta === undefined) return [];
      return [
        {
          type: 'message.delta',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          delta,
          timestamp,
        },
      ];
    }

    case 'agent_thought_chunk': {
      const content = asRecord(inner.content);
      const delta = asString(content?.text) ?? asString(inner.text);
      if (delta === undefined) return [];
      return [
        {
          type: 'thinking.delta',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          delta,
          timestamp,
        },
      ];
    }

    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = asString(inner.toolCallId);
      if (!toolCallId) return [];

      const meta = asRecord(inner._meta);
      const prev = ctx.tracker.startedToolCalls.get(toolCallId);
      const toolName =
        asString(inner.title) ?? asString(inner.name) ?? asString(inner.kind) ?? prev?.name ?? 'unknown_tool';
      const source: 'native' | 'mcp' | 'unknown' =
        prev?.source ?? (meta?.is_mcp_tool_call === true ? 'mcp' : 'native');
      const statusRaw = asString(inner.status);

      const events: AgoraEvent[] = [];
      if (!prev) {
        ctx.tracker.startedToolCalls.set(toolCallId, { name: toolName, source });
        events.push({
          type: 'tool.started',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          toolCallId,
          toolName,
          source,
          ...(inner.rawInput !== undefined ? { input: inner.rawInput } : {}),
          timestamp,
        });
      }

      if (statusRaw === 'completed' || statusRaw === 'failed' || statusRaw === 'cancelled') {
        if (!ctx.tracker.completedToolCalls.has(toolCallId)) {
          ctx.tracker.completedToolCalls.add(toolCallId);
          const outputText = extractTextFromAcpContent(inner.content);
          const output = outputText || inner.rawOutput;
          events.push({
            type: 'tool.completed',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            toolCallId,
            toolName: prev?.name ?? toolName,
            source,
            status: statusRaw === 'completed' ? 'ok' : statusRaw === 'cancelled' ? 'cancelled' : 'error',
            ...(output !== undefined ? { output } : {}),
            timestamp,
          });
        }
      } else {
        const progressText = extractTextFromAcpContent(inner.content);
        if (progressText) {
          events.push({
            type: 'tool.progress',
            hostSessionId: ctx.hostSessionId,
            turnId: ctx.turnId,
            toolCallId,
            outputDelta: progressText,
            timestamp,
          });
        }
      }

      return events;
    }

    case 'plan': {
      const rawEntries = Array.isArray(inner.entries) ? inner.entries : [];
      const entries = rawEntries
        .map((e) => asRecord(e))
        .filter((e): e is JsonObject => e !== null)
        .map((e) => ({
          step: asString(e.content) ?? asString(e.step) ?? '',
          status: asString(e.status) ?? 'pending',
        }))
        .filter((e) => e.step.length > 0);
      if (entries.length === 0) return [];
      return [
        {
          type: 'plan.updated',
          hostSessionId: ctx.hostSessionId,
          turnId: ctx.turnId,
          entries,
          timestamp,
        },
      ];
    }

    case 'usage_update': {
      const usage = mapAcpUsageUpdate(inner);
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

    default:
      return [];
  }
}

export function parseAcpPermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const options: AcpPermissionOption[] = [];
  for (const entry of rawOptions) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const optionId = asString(rec.optionId);
    if (!optionId) continue;
    options.push({
      optionId,
      kind: asString(rec.kind) ?? 'other',
      name: asString(rec.name) ?? optionId,
    });
  }
  return options;
}

export type AcpPermissionOutcomePayload =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

/**
 * Resolves a user approval decision onto ACP permission options WITHOUT ever widening consent scope:
 *   - `{ optionId }` requires an exact optionId match.
 *   - `allow_once` matches ONLY `kind === 'allow_once'` (NEVER falls back to `allow_always`).
 *   - `allow_session` matches ONLY an explicit `kind === 'allow_session'` (NEVER widens to engine-managed `allow_always`).
 *   - `deny` matches `reject_once`, or safely cancels the single request (`outcome: 'cancelled'`) without selecting `reject_always`.
 */
export function resolveAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  decision: ApprovalDecision,
): { matched: boolean; payload: AcpPermissionOutcomePayload } {
  if (typeof decision === 'object') {
    const exact = options.find((o) => o.optionId === decision.optionId);
    return exact
      ? { matched: true, payload: { outcome: { outcome: 'selected', optionId: exact.optionId } } }
      : { matched: false, payload: { outcome: { outcome: 'cancelled' } } };
  }
  if (decision === 'allow_once') {
    const chosen = options.find((o) => o.kind === 'allow_once');
    return chosen
      ? { matched: true, payload: { outcome: { outcome: 'selected', optionId: chosen.optionId } } }
      : { matched: false, payload: { outcome: { outcome: 'cancelled' } } };
  }
  if (decision === 'allow_session') {
    // ACP allow_always has engine-managed lifetime that may outlive a single session; never silently upgrade to it.
    const chosen = options.find((o) => o.kind === 'allow_session');
    return chosen
      ? { matched: true, payload: { outcome: { outcome: 'selected', optionId: chosen.optionId } } }
      : { matched: false, payload: { outcome: { outcome: 'cancelled' } } };
  }
  const denyOnce = options.find((o) => o.kind === 'reject_once');
  return denyOnce
    ? { matched: true, payload: { outcome: { outcome: 'selected', optionId: denyOnce.optionId } } }
    : { matched: true, payload: { outcome: { outcome: 'cancelled' } } };
}

export function selectAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  decision: ApprovalDecision,
): AcpPermissionOutcomePayload {
  return resolveAcpPermissionOption(options, decision).payload;
}

export function mapAcpPermissionRequestToEvent(
  id: NativeRequestId,
  params: JsonObject,
  ctx: {
    readonly hostSessionId: string;
    readonly turnId: string;
    readonly connectionInstanceId: string;
    readonly connectionGeneration: number;
    readonly now?: () => number;
  },
): { event: AgoraEvent; options: AcpPermissionOption[] } {
  const timestamp = (ctx.now ?? Date.now)();
  const acpOptions = parseAcpPermissionOptions(params.options);
  const toolCall = asRecord(params.toolCall);
  const title = asString(toolCall?.title) ?? asString(params.title) ?? 'Approve tool call';
  const kindRaw = asString(toolCall?.kind) ?? '';
  const kind: ApprovalKind =
    kindRaw === 'execute' || kindRaw === 'command'
      ? 'command'
      : kindRaw === 'edit' || kindRaw === 'delete' || kindRaw === 'move'
        ? 'file_change'
        : 'other';

  const mappedOptions: ApprovalOptionPreview[] = acpOptions.map((o) => ({
    id: o.optionId,
    kind:
      o.kind === 'allow_once'
        ? 'allow_once'
        : o.kind === 'allow_session'
          ? 'allow_session'
          : o.kind === 'allow_always'
            ? 'allow_always'
            : o.kind === 'reject_once' || o.kind === 'reject_always'
              ? 'deny'
              : 'other',
    nativeKind: o.kind,
    scope:
      o.kind === 'allow_once' || o.kind === 'reject_once'
        ? 'once'
        : o.kind === 'allow_session'
          ? 'session'
          : o.kind === 'allow_always' || o.kind === 'reject_always'
            ? 'engine_managed'
            : 'unknown',
    label: o.name,
  }));

  const rawInput = asRecord(toolCall?.rawInput);
  const command = asString(rawInput?.CommandLine) ?? asString(rawInput?.command);

  return {
    options: acpOptions,
    event: {
      type: 'approval.requested',
      hostSessionId: ctx.hostSessionId,
      turnId: ctx.turnId,
      ref: {
        connectionInstanceId: ctx.connectionInstanceId,
        connectionGeneration: ctx.connectionGeneration,
        turnId: ctx.turnId,
        nativeRequestId: id,
      },
      kind,
      summary: title,
      ...(command ? { command } : {}),
      options: mappedOptions,
      rawParams: params,
      timestamp,
    },
  };
}
