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
import {
  asNumber,
  asRecord,
  asRecords,
  asString,
  makeApprovalRef,
  mapPlanEntries,
  parseTokenBreakdown,
  type TokenFieldAliases,
} from '../protocol-utils.js';

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
  readonly name: string;
}

export interface AgyUpdateTracker {
  readonly startedToolCalls: Map<string, { name: string; source: 'native' | 'mcp' | 'unknown'; command: boolean }>;
  readonly completedToolCalls: Set<string>;
}

export function createAgyUpdateTracker(): AgyUpdateTracker {
  return { startedToolCalls: new Map(), completedToolCalls: new Set() };
}

/** Maps provider-neutral McpServerSpec[] into standard ACP v1 mcpServers array. */
export function mapMcpServersToAcp(servers: readonly McpServerSpec[]): JsonObject[] {
  const toPairs = (record: Readonly<Record<string, string>>) =>
    Object.entries(record).map(([name, value]) => ({ name, value }));
  return servers.map((server) =>
    server.transport === 'stdio'
      ? { name: server.name, command: server.command, args: [...server.args], env: toPairs(server.env) }
      : { type: server.transport, name: server.name, url: server.url, headers: toPairs(server.headers) },
  );
}

function extractTextFromAcpContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(extractTextFromAcpContent).filter(Boolean).join('\n');
  const rec = asRecord(value);
  if (!rec) return '';
  if (typeof rec.text === 'string') return rec.text;
  return rec.content !== undefined ? extractTextFromAcpContent(rec.content) : '';
}

// ACP completion means the tool returned, including a command that exited nonzero.
// Only parse the engine's preamble. Output below "Command output:" is untrusted text.
function commandExit(raw: unknown, output: unknown): number | undefined {
  const record = asRecord(raw);
  const code = record?.exit_code ?? record?.exitCode;
  if (typeof code === 'number' && Number.isSafeInteger(code)) return code;
  const text = asString(record?.output) ?? asString(output);
  const match = text?.slice(0, 2048).split(/\bCommand output:/,1)[0]?.trim().match(
    /^(?:The tool's output was truncated[^\n]*\n\s*Here is a preview[^\n]*\n\s*)?(?:Duration: [^\n]+\n\s*)?Command exited with code (-?\d{1,9})\.(?:\s|$)/i);
  return match ? Number(match[1]) : undefined;
}

const ACP_TURN_USAGE_ALIASES: TokenFieldAliases = {
  inputTokens: ['inputTokens', 'input_tokens'],
  outputTokens: ['outputTokens', 'output_tokens'],
  cachedInputTokens: ['cachedInputTokens', 'cachedReadTokens', 'cache_read_tokens'],
  reasoningOutputTokens: ['reasoningOutputTokens', 'thoughtTokens', 'reasoning_output_tokens'],
  totalTokens: ['totalTokens', 'total_tokens'],
};

const ACP_CUMULATIVE_USAGE_ALIASES: TokenFieldAliases = {
  inputTokens: ['inputTokens', 'input_tokens'],
  outputTokens: ['outputTokens', 'output_tokens'],
  cachedInputTokens: ['cachedInputTokens', 'cache_read_tokens'],
  totalTokens: ['totalTokens', 'total_tokens'],
};

export function mapAcpTurnUsageBucket(raw: unknown): NonNullable<UsageSnapshot['turnUsage']> | undefined {
  return parseTokenBreakdown(raw, ACP_TURN_USAGE_ALIASES);
}

function mapAcpUsageUpdate(inner: JsonObject): UsageSnapshot | null {
  const used = asNumber(inner.used);
  const size = asNumber(inner.size);
  const sessionCumulativeUsage = parseTokenBreakdown(inner, ACP_CUMULATIVE_USAGE_ALIASES);
  const turnUsage = mapAcpTurnUsageBucket(asRecord(asRecord(inner._meta)?.antigravity)?.turnUsage);
  if (!sessionCumulativeUsage && !turnUsage && used === undefined && size === undefined) return null;

  return {
    ...(turnUsage ? { turnUsage } : {}),
    ...(sessionCumulativeUsage ? { sessionCumulativeUsage } : {}),
    ...(used !== undefined ? { contextUsedTokens: Math.trunc(used) } : {}),
    ...(size !== undefined ? { contextWindowSize: Math.trunc(size) } : {}),
    sources: {
      turnUsage: turnUsage ? 'engine_reported' : 'unavailable',
      sessionCumulativeUsage: sessionCumulativeUsage ? 'engine_reported' : 'unavailable',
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
  const base = { hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: (ctx.now ?? Date.now)() };

  switch (updateType) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const delta = asString(asRecord(inner.content)?.text) ?? asString(inner.text);
      return delta !== undefined
        ? [{ ...base, type: updateType === 'agent_message_chunk' ? 'message.delta' : 'thinking.delta', delta }]
        : [];
    }
    case 'tool_call':
    case 'tool_call_update': {
      const toolCallId = asString(inner.toolCallId);
      if (!toolCallId) return [];

      const prev = ctx.tracker.startedToolCalls.get(toolCallId);
      const toolName =
        asString(inner.title) ?? asString(inner.name) ?? asString(inner.kind) ?? prev?.name ?? 'unknown_tool';
      const source: 'native' | 'mcp' | 'unknown' =
        prev?.source ?? (asRecord(inner._meta)?.is_mcp_tool_call === true ? 'mcp' : 'native');
      const statusRaw = asString(inner.status);
      const command = source === 'native' && (prev?.command || inner.kind === 'execute' ||
        inner.name === 'run_command' || typeof asRecord(inner.rawInput)?.CommandLine === 'string');

      const events: AgoraEvent[] = [];
      if (!prev) {
        ctx.tracker.startedToolCalls.set(toolCallId, { name: toolName, source, command });
        events.push({
          ...base,
          type: 'tool.started',
          toolCallId,
          toolName,
          source,
          ...(inner.rawInput !== undefined ? { input: inner.rawInput } : {}),
        });
      }

      if (statusRaw === 'completed' || statusRaw === 'failed' || statusRaw === 'cancelled') {
        if (!ctx.tracker.completedToolCalls.has(toolCallId)) {
          ctx.tracker.completedToolCalls.add(toolCallId);
          const output = extractTextFromAcpContent(inner.content) || inner.rawOutput;
          const exitCode = command ? commandExit(inner.rawOutput, output) : undefined;
          const providerStatus = statusRaw === 'completed' ? 'ok' : statusRaw === 'cancelled' ? 'cancelled' : 'error';
          const failed = (exitCode !== undefined && exitCode !== 0) || asRecord(inner.rawOutput)?.isError === true;
          events.push({
            ...base,
            type: 'tool.completed',
            toolCallId,
            toolName: prev?.name ?? toolName,
            source,
            status: providerStatus === 'ok' && failed ? 'error' : providerStatus,
            providerStatus,
            ...(exitCode !== undefined && {exitCode}),
            ...(output !== undefined ? { output } : {}),
          });
        }
      } else {
        const progressText = extractTextFromAcpContent(inner.content);
        if (progressText) events.push({ ...base, type: 'tool.progress', toolCallId, outputDelta: progressText });
      }
      return events;
    }
    case 'plan': {
      const entries = mapPlanEntries(inner.entries, true);
      return entries.length > 0 ? [{ ...base, type: 'plan.updated', entries }] : [];
    }
    case 'usage_update': {
      const usage = mapAcpUsageUpdate(inner);
      return usage ? [{ ...base, type: 'usage.updated', usage }] : [];
    }
    default:
      return [];
  }
}

export function parseAcpPermissionOptions(rawOptions: unknown): AcpPermissionOption[] {
  const options: AcpPermissionOption[] = [];
  for (const rec of asRecords(rawOptions)) {
    const optionId = asString(rec.optionId);
    if (optionId) options.push({ optionId, kind: asString(rec.kind) ?? 'other', name: asString(rec.name) ?? optionId });
  }
  return options;
}

export type AcpPermissionOutcomePayload =
  | { outcome: { outcome: 'selected'; optionId: string } }
  | { outcome: { outcome: 'cancelled' } };

const CANCELLED_OUTCOME: AcpPermissionOutcomePayload = { outcome: { outcome: 'cancelled' } };

/**
 * Resolves a user approval decision onto ACP permission options WITHOUT ever widening consent scope:
 * `{ optionId }` requires exact match; `allow_once`/`allow_session` never widen to `allow_always`;
 * `deny` matches `reject_once` or safely cancels without selecting `reject_always`.
 */
export function resolveAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  decision: ApprovalDecision,
): { matched: boolean; payload: AcpPermissionOutcomePayload } {
  const chosen =
    typeof decision === 'object'
      ? options.find((o) => o.optionId === decision.optionId)
      : options.find((o) => o.kind === (decision === 'deny' ? 'reject_once' : decision));

  return chosen
    ? { matched: true, payload: { outcome: { outcome: 'selected', optionId: chosen.optionId } } }
    : { matched: decision === 'deny', payload: CANCELLED_OUTCOME };
}

export function selectAcpPermissionOption(
  options: readonly AcpPermissionOption[],
  decision: ApprovalDecision,
): AcpPermissionOutcomePayload {
  return resolveAcpPermissionOption(options, decision).payload;
}

const ACP_APPROVAL_KIND_MAP: Record<string, ApprovalKind> = {
  execute: 'command',
  command: 'command',
  edit: 'file_change',
  delete: 'file_change',
  move: 'file_change',
};

const ACP_OPTION_META: Record<string, readonly [ApprovalOptionPreview['kind'], ApprovalOptionPreview['scope']]> = {
  allow_once: ['allow_once', 'once'],
  allow_session: ['allow_session', 'session'],
  allow_always: ['allow_always', 'engine_managed'],
  reject_once: ['deny', 'once'],
  reject_always: ['deny', 'engine_managed'],
};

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
  const acpOptions = parseAcpPermissionOptions(params.options);
  const toolCall = asRecord(params.toolCall);
  const rawInput = asRecord(toolCall?.rawInput);
  const command = asString(rawInput?.CommandLine) ?? asString(rawInput?.command);

  return {
    options: acpOptions,
    event: {
      type: 'approval.requested',
      hostSessionId: ctx.hostSessionId,
      turnId: ctx.turnId,
      ref: makeApprovalRef(ctx, ctx.turnId, id),
      kind: ACP_APPROVAL_KIND_MAP[asString(toolCall?.kind) ?? ''] ?? 'other',
      summary: asString(toolCall?.title) ?? asString(params.title) ?? 'Approve tool call',
      ...(command ? { command } : {}),
      options: acpOptions.map((o) => {
        const [kind, scope] = ACP_OPTION_META[o.kind] ?? (['other', 'unknown'] as const);
        return { id: o.optionId, kind, nativeKind: o.kind, scope, label: o.name };
      }),
      rawParams: params,
      timestamp: (ctx.now ?? Date.now)(),
    },
  };
}
