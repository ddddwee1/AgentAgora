import { nonempty, properties } from './shape.js';
import { z } from 'zod';

import { AssessmentSchema, ChecksSchema } from './acceptance.js';
export { AssessmentSchema, type Assessment } from './acceptance.js';
export const ReportSchema = z.object({
  checks: ChecksSchema.optional(),
  assessment: z.array(AssessmentSchema).nonempty().optional(),
  evidenceRefs:z.array(z.string().min(1)).optional(),
  files:z.array(z.string().min(1).max(1024).refine(path=>
    !/[\\:\x00-\x1f]/.test(path) && path.split('/').every(p=>!!p && !p.startsWith('.')),
    '请使用工作区内的相对文件路径')).max(100).optional(),
});
export type Report = z.infer<typeof ReportSchema>;

export const ProductionEngineKindSchema = z.enum(['codex-app-server', 'agy-acp', 'claude-code']);
export type ProductionEngineKind = z.infer<typeof ProductionEngineKindSchema>;

// The quota channel carries only normalized counters. The native responses also
// contain identity, billing and session details which must stay out of snapshots.
export const QuotaWindowSchema = z.object({
  label: z.string().min(1).max(64),
  remainingPercent: z.number().finite().min(0).max(100).optional(),
  remainingCount: z.number().int().nonnegative().optional(),
  resetsAt: z.number().int().positive().optional(),
}).strict().refine(w => w.remainingPercent !== undefined || w.remainingCount !== undefined);
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const AccountQuotaSchema = z.object({
  adapter: ProductionEngineKindSchema,
  status: z.enum(['ready','missing','unsupported','signed_out','not_applicable','timeout','unavailable']),
  checkedAt: z.number().int().nonnegative(),
  windows: z.array(QuotaWindowSchema).max(24),
  credits: z.number().finite().nonnegative().optional(),
  unlimitedCredits: z.literal(true).optional(),
  blocked: z.literal(true).optional(),
}).strict();
export type AccountQuota = z.infer<typeof AccountQuotaSchema>;

export const EngineKindSchema = z.enum(['codex-app-server', 'agy-acp', 'claude-code', 'scripted-mock']);
export type EngineKind = z.infer<typeof EngineKindSchema>;

/** Losslessly preserves both numeric and string JSON-RPC request IDs. */
export const NativeRequestIdSchema = z.union([z.string().min(1), z.number().int()]);
export type NativeRequestId = z.infer<typeof NativeRequestIdSchema>;

function networkServer<T extends 'http' | 'sse'>(transport: T) {
  return z.object({
    transport: z.literal(transport),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).default({}),
  });
}

export const McpServerSpecSchema = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('stdio'),
    catalogDigest: z.string().optional(),
    ...nonempty('name', 'command'),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  networkServer('http'),
  networkServer('sse'),
]);
export type McpServerSpec = z.infer<typeof McpServerSpecSchema>;

export const EffectiveSessionCapabilitiesSchema = z.object({
  engineKind: EngineKindSchema,
  ...nonempty('engineVersion', 'platform'),
  /** `full`: whatever the user may do. `none`: only thinks. */
  access: z.enum(['full', 'none']),
  steer: z.boolean(),
  interactiveApproval: z.boolean(),
});
export type EffectiveSessionCapabilities = z.infer<typeof EffectiveSessionCapabilitiesSchema>;

export const ApprovalDecisionSchema = z.union([
  z.enum(['allow_once', 'allow_session', 'deny']),
  z.object({ optionId: z.string().min(1) }),
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalDeliveryStateSchema = z.enum([
  'not_sent',
  'sent_unconfirmed',
  'engine_confirmed',
  'closed_unknown',
  'stale_rejected',
]);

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

function turnEvent<T extends string, P extends z.ZodRawShape>(type: T, payload: P) {
  return z.object({ ...BaseEventFields, type: z.literal(type), turnId: z.string().min(1), ...payload });
}

const terminalFields = () => ({ nativeStatus: z.string().optional(), cancelRequested: z.boolean().optional() });
const deltaFields = () => ({ itemId: z.string().optional(), delta: z.string() });

export const AgoraEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...BaseEventFields,
    type: z.literal('session.bound'),
    ...nonempty('nativeSessionId', 'connectionInstanceId'),
    connectionGeneration: z.number().int().nonnegative(),
    resumed: z.boolean(),
    capabilities: EffectiveSessionCapabilitiesSchema,
  }),
  turnEvent('turn.started', {
    nativeTurnOrRpcId: NativeRequestIdSchema.optional(),
  }),
  turnEvent('message.delta', deltaFields()),
  turnEvent('message.final', {
    itemId: z.string().optional(),
    text: z.string(),
  }),
  turnEvent('thinking.delta', deltaFields()),
  turnEvent('plan.updated', {
    explanation: z.string().optional(),
    entries: z.array(
      z.object({
        step: z.string(),
        status: z.string(),
      }),
    ),
  }),
  turnEvent('diff.updated', {
    diff: z.string(),
  }),
  turnEvent('tool.started', {
    ...nonempty('toolCallId', 'toolName'),
    source: z.enum(['native', 'mcp', 'unknown']),
    input: z.unknown().optional(),
  }),
  turnEvent('tool.progress', {
    toolCallId: z.string().min(1),
    outputDelta: z.string(),
  }),
  turnEvent('tool.completed', {
    ...nonempty('toolCallId', 'toolName'),
    source: z.enum(['native', 'mcp', 'unknown']),
    status: z.enum(['ok', 'error', 'cancelled', 'unknown']),
    providerStatus: z.enum(['ok', 'error', 'cancelled', 'unknown']).optional(),
    output: z.unknown().optional(),
    exitCode: z.number().int().optional(),
    errorMessage: z.string().optional(),
  }),
  turnEvent('approval.requested', {
    ref: NativeApprovalRefSchema,
    kind: ApprovalKindSchema,
    summary: z.string(),
    ...properties(() => z.string().optional(), 'command', 'cwd', 'reason'),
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
  turnEvent('user_input.requested', {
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
  turnEvent('turn.completed', {
    report: ReportSchema.optional(),
    finalText: z.string(),
    stopReason: z.string().optional(),
    ...terminalFields(),
    usage: UsageSnapshotSchema.optional(),
  }),
  turnEvent('turn.cancelled', {
    reason: z.string().optional(),
    ...terminalFields(),
    executionOutcomeUnknown: z.boolean().optional(),
    finalText: z.string().optional(),
    usage: UsageSnapshotSchema.optional(),
  }),
  turnEvent('turn.failed', {
    code: z.string().min(1),
    message: z.string(),
    retriable: z.boolean().default(false),
    usage: UsageSnapshotSchema.optional(),
    ...terminalFields(),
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
