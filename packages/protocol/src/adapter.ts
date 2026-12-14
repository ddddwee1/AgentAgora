import { z } from 'zod';
import { IsolationModeSchema } from './identity.js';

export const ProductionEngineKindSchema = z.enum(['codex-app-server', 'agy-acp']);
export type ProductionEngineKind = z.infer<typeof ProductionEngineKindSchema>;

export const EngineKindSchema = z.enum(['codex-app-server', 'agy-acp', 'scripted-mock']);
export type EngineKind = z.infer<typeof EngineKindSchema>;

/** Losslessly preserves both numeric and string JSON-RPC request IDs. */
export const NativeRequestIdSchema = z.union([z.string().min(1), z.number().int()]);
export type NativeRequestId = z.infer<typeof NativeRequestIdSchema>;

export const McpServerSpecSchema = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('stdio'),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    transport: z.literal('http'),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    transport: z.literal('sse'),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).default({}),
  }),
]);
export type McpServerSpec = z.infer<typeof McpServerSpecSchema>;

export const EffectiveSessionCapabilitiesSchema = z.object({
  engineKind: EngineKindSchema,
  engineVersion: z.string().min(1),
  platform: z.string().min(1),
  requestedIsolationMode: IsolationModeSchema,
  verifiedWriteIsolation: z.enum(['enforced', 'unknown', 'unavailable']),
  verifiedReadIsolation: z.enum(['enforced', 'advisory', 'unknown']),
  steer: z.boolean(),
  interactiveApproval: z.boolean(),
  degradationNotices: z.array(z.string()).default([]),
});
export type EffectiveSessionCapabilities = z.infer<typeof EffectiveSessionCapabilitiesSchema>;

export const ApprovalDecisionSchema = z.union([
  z.enum(['allow_once', 'allow_session', 'deny']),
  z.object({ optionId: z.string().min(1) }),
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalDecisionStateSchema = z.enum(['pending', 'decided', 'expired', 'cancelled']);
export type ApprovalDecisionState = z.infer<typeof ApprovalDecisionStateSchema>;

export const ApprovalDeliveryStateSchema = z.enum([
  'not_sent',
  'sent_unconfirmed',
  'engine_confirmed',
  'closed_unknown',
  'stale_rejected',
]);
export type ApprovalDeliveryState = z.infer<typeof ApprovalDeliveryStateSchema>;

export const NativeApprovalRefSchema = z.object({
  connectionInstanceId: z.string().min(1),
  connectionGeneration: z.number().int().nonnegative(),
  turnId: z.string().min(1),
  nativeRequestId: NativeRequestIdSchema,
});
export type NativeApprovalRef = z.infer<typeof NativeApprovalRefSchema>;

export const ApprovalKindSchema = z.enum(['command', 'file_change', 'permissions', 'mcp', 'other']);
export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

export const ApprovalOptionScopeSchema = z.enum(['once', 'session', 'engine_managed', 'unknown']);
export type ApprovalOptionScope = z.infer<typeof ApprovalOptionScopeSchema>;

export const ApprovalOptionPreviewSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['allow_once', 'allow_session', 'allow_always', 'deny', 'other']),
  nativeKind: z.string().min(1).optional(),
  scope: ApprovalOptionScopeSchema.optional(),
  label: z.string(),
});
export type ApprovalOptionPreview = z.infer<typeof ApprovalOptionPreviewSchema>;

export const NativeAllowSchema = z.enum(['allow_once', 'allow_session']);
export type NativeAllow = z.infer<typeof NativeAllowSchema>;

/** Missing options mean the provider does not advertise a fixed choice set. */
export function nativeAllowOptions(options: readonly unknown[]): NativeAllow[] | undefined {
  if (!options.length) return undefined;
  return NativeAllowSchema.options.filter(kind => options.some(option =>
    typeof option === 'object' && option !== null && 'kind' in option && option.kind === kind));
}

export const UserInputQuestionSchema = z.object({
  id: z.string().min(1),
  header: z.string().optional(),
  question: z.string(),
  options: z
    .array(
      z.object({
        label: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
  isSecret: z.boolean().optional(),
});
export type UserInputQuestion = z.infer<typeof UserInputQuestionSchema>;

export const TokenUsageBreakdownSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
});
export type TokenUsageBreakdown = z.infer<typeof TokenUsageBreakdownSchema>;

export const UsageValueSourceSchema = z.enum([
  'engine_reported',
  'adapter_delta',
  'adapter_accumulated',
  'estimated_from_last_input',
  'unavailable',
]);
export type UsageValueSource = z.infer<typeof UsageValueSourceSchema>;

/** Explicitly separates per-turn, last-step, session-cumulative, and current context window fill. */
export const UsageSnapshotSchema = z.object({
  turnUsage: TokenUsageBreakdownSchema.optional(),
  lastStepUsage: TokenUsageBreakdownSchema.optional(),
  sessionCumulativeUsage: TokenUsageBreakdownSchema.optional(),
  contextUsedTokens: z.number().int().nonnegative().optional(),
  contextWindowSize: z.number().int().positive().nullable().optional(),
  sources: z
    .object({
      turnUsage: UsageValueSourceSchema.optional(),
      sessionCumulativeUsage: UsageValueSourceSchema.optional(),
      contextUsedTokens: UsageValueSourceSchema.optional(),
    })
    .optional(),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

const BaseEventFields = {
  hostSessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  timestamp: z.number().int().nonnegative(),
};

export const AgoraEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...BaseEventFields,
    type: z.literal('session.bound'),
    nativeSessionId: z.string().min(1),
    connectionInstanceId: z.string().min(1),
    connectionGeneration: z.number().int().nonnegative(),
    resumed: z.boolean(),
    capabilities: EffectiveSessionCapabilitiesSchema,
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('turn.started'),
    turnId: z.string().min(1),
    nativeTurnOrRpcId: NativeRequestIdSchema.optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('message.delta'),
    turnId: z.string().min(1),
    itemId: z.string().optional(),
    delta: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('message.final'),
    turnId: z.string().min(1),
    itemId: z.string().optional(),
    text: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('thinking.delta'),
    turnId: z.string().min(1),
    itemId: z.string().optional(),
    delta: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('plan.updated'),
    turnId: z.string().min(1),
    explanation: z.string().optional(),
    entries: z.array(
      z.object({
        step: z.string(),
        status: z.string(),
      }),
    ),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('diff.updated'),
    turnId: z.string().min(1),
    diff: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('tool.started'),
    turnId: z.string().min(1),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    source: z.enum(['native', 'mcp', 'unknown']),
    input: z.unknown().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('tool.progress'),
    turnId: z.string().min(1),
    toolCallId: z.string().min(1),
    outputDelta: z.string(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('tool.completed'),
    turnId: z.string().min(1),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    source: z.enum(['native', 'mcp', 'unknown']),
    status: z.enum(['ok', 'error', 'cancelled', 'unknown']),
    output: z.unknown().optional(),
    exitCode: z.number().int().optional(),
    errorMessage: z.string().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('approval.requested'),
    turnId: z.string().min(1),
    ref: NativeApprovalRefSchema,
    kind: ApprovalKindSchema,
    summary: z.string(),
    command: z.string().optional(),
    cwd: z.string().optional(),
    reason: z.string().optional(),
    options: z.array(ApprovalOptionPreviewSchema).default([]),
    rawParams: z.unknown().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('approval.resolved'),
    turnId: z.string().min(1).optional(),
    ref: NativeApprovalRefSchema,
    deliveryState: ApprovalDeliveryStateSchema,
    reason: z.string().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('user_input.requested'),
    turnId: z.string().min(1),
    ref: NativeApprovalRefSchema,
    isBlocking: z.boolean(),
    questions: z.array(UserInputQuestionSchema),
    autoResolutionMs: z.number().int().positive().nullable().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('usage.updated'),
    turnId: z.string().min(1).optional(),
    usage: UsageSnapshotSchema,
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('turn.completed'),
    turnId: z.string().min(1),
    finalText: z.string(),
    stopReason: z.string().optional(),
    nativeStatus: z.string().optional(),
    cancelRequested: z.boolean().optional(),
    usage: UsageSnapshotSchema.optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('turn.cancelled'),
    turnId: z.string().min(1),
    reason: z.string().optional(),
    nativeStatus: z.string().optional(),
    cancelRequested: z.boolean().optional(),
    executionOutcomeUnknown: z.boolean().optional(),
    finalText: z.string().optional(),
    usage: UsageSnapshotSchema.optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('turn.failed'),
    turnId: z.string().min(1),
    code: z.string().min(1),
    message: z.string(),
    retriable: z.boolean().default(false),
    nativeStatus: z.string().optional(),
    cancelRequested: z.boolean().optional(),
    executionOutcomeUnknown: z.boolean().optional(),
  }),
  z.object({
    ...BaseEventFields,
    type: z.literal('error'),
    code: z.string().min(1),
    message: z.string(),
    transient: z.boolean().default(false),
  }),
]);
export type AgoraEvent = z.infer<typeof AgoraEventSchema>;
