import { timestamps, nonempty } from './shape.js';
import { z } from 'zod';
import {
  NativeApprovalRefSchema,
  NativeRequestIdSchema,
  UsageSnapshotSchema,
} from './adapter.js';
import { ActorKeySchema } from './identity.js';
import { AcceptanceSchema, CheckReceiptSchema } from './acceptance.js';
import { ResolutionSchema } from './resolution.js';

export const WaveStatusSchema = z.enum([
  'running',
  'paused',
  'awaiting_human',
  'succeeded',
  'partial_success',
  'failed',
  'cancelled',
]);
export type WaveStatus = z.infer<typeof WaveStatusSchema>;

export const WaveSchema = z.object({
  ...nonempty('waveId', 'workspaceId', 'goal'),
  status: WaveStatusSchema,
  activeDurationMs: z.number().int().nonnegative().default(0),
  totalTurnsUsed: z.number().int().nonnegative().default(0),
  ...timestamps,
});
export type Wave = z.infer<typeof WaveSchema>;

export const TaskStatusSchema = z.enum([
  'pending',
  'ready',
  'running',
  'waiting_dependency',
  'awaiting_human',
  'paused',
  'needs_reconciliation',
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

const UsageCounters = z.object({
  turns: z.number(), inputTokens: z.number().optional(), outputTokens: z.number().optional(),
  freshInputTokens:z.number().optional(), reasoningOutputTokens:z.number().optional(), elapsedMs:z.number().optional(),
  cachedInputTokens: z.number().optional(), contextUsedTokens: z.number().optional(), contextWindowSize: z.number().nullable().optional(),
  quotaHits: z.number().optional(), unavailable: z.number().optional(),
});
export const WorkProgressSchema = z.object({
  turns: z.number(), elapsedMs: z.number(),
  engines: z.record(z.string(), UsageCounters),
  models: z.record(z.string(), UsageCounters).optional(),
});
export type WorkProgress = z.infer<typeof WorkProgressSchema>;

// What the author of a report says about the work.
import { AssessmentSchema } from './adapter.js';
export const ResourceSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u),
  access: z.enum(['shared','exclusive']).default('exclusive'),
  names: z.array(z.string()).nonempty().optional(),
  resourceType: z.enum(['npu','gpu']).optional(),
  count: z.number().int().positive().optional(),
  devices: z.array(z.object({physical:z.number(),visible:z.number().nullable()})).optional(),
});
export type Resource = z.infer<typeof ResourceSchema>;
// Bounded, display-only summaries. No shell arguments, file paths or output.
export const ToolActivitySchema = z.object({
  count: z.number().int().nonnegative(),
  running: z.array(z.object({
    label:z.string(), startedAt:z.number(), outputAt:z.number().optional(),
    stage:z.enum(['downloading','resolving']).optional(),
  })).max(4),
  last: z.object({
    label:z.string(), status:z.enum(['ok','error','cancelled','unknown']),
    providerStatus:z.enum(['ok','error','cancelled','unknown']).optional(),
    durationMs:z.number().nonnegative().optional(), exitCode:z.number().int().optional(), reason:z.string().optional(),
    gitTransfer:z.boolean().optional(),
  }).optional(),
});
export type ToolActivity = z.infer<typeof ToolActivitySchema>;

// Public progress never includes unpublished text, titles or knowledge IDs.
export const CaptureSummarySchema=z.object({
  state:z.enum(['queued','reviewing','saved','skipped','failed']),
  created:z.number().int(),updated:z.number().int(),notes:z.number().int(),corrections:z.number().int(),
  duplicates:z.number().int(),insufficient:z.number().int(),published:z.number().int(),pending:z.number().int(),
  sources:z.array(z.string()).max(20),
  reason:z.string().optional(),
});
export type CaptureSummary=z.infer<typeof CaptureSummarySchema>;

export const TaskSchema = z.object({
  workPlan:z.string().optional(),
  resolution:ResolutionSchema.optional(),
  acceptance:AcceptanceSchema.optional(),
  checkReceipt:CheckReceiptSchema.optional(),
  waitsFor:z.array(z.string()).optional(),
  workKind:z.string().optional(),
  attention:z.object({execution:z.number(),other:z.boolean()}).optional(),
  goalTitle: z.string().optional(),
  capture:CaptureSummarySchema.optional(),
  goalControl: z.object({paused:z.boolean(), revision:z.number().int().nonnegative(),stalled:z.boolean().optional(),
    running:z.array(z.string()).optional(),uncertain:z.array(z.string()).optional()}).optional(),
  steerPending:z.boolean().optional(),
  coordination:z.object({
    progress:z.string().optional(), checkpointId:z.string().optional(),author:z.string().optional(),recipient:z.string().optional(),
    decisionBy:z.string().optional(),wakeBy:z.string().optional(),pause:z.string().optional(),job:z.string().optional(),
    activity:z.string().optional(),notified:z.string().optional(),updated:z.number().optional(),
  }).optional(),
  goalIssue:z.enum(['cancelled','planning_interrupted']).optional(),
  parentTaskId: z.string().optional(),
  followUp: z.string().optional(),
  summary: z.string().optional(),
  resource: ResourceSchema.extend({held:z.boolean()}).optional(),
  assessment:z.array(AssessmentSchema).optional(),
  activity:z.object({phase:z.string(),at:z.number(),since:z.number(),quietAfterMs:z.number().positive().optional(),tools:ToolActivitySchema.optional(),
    lastMessageAt:z.number().optional(), completedTools:z.number().optional()}).optional(),
  progress: WorkProgressSchema.optional(),
  deliveryState: z.enum(['delivered', 'accepted', 'pending', 'rejected']).optional(),
  reviewers: z.array(z.string()).optional(),
  requestedBy: z.string().optional(),
  fileCount: z.number().optional(),
  lastCommand: ToolActivitySchema.shape.last,
  repoWrite: z.boolean().optional(),
  queueReason: z.string().optional(),
  startupError: z.string().optional(),
  turnError: z.string().optional(),
  // The member ended its turn without a report. Its last reply is the delivery, still to be reviewed.
  implicit: z.boolean().optional(),
  ...nonempty('taskId', 'waveId', 'workspaceId', 'projectId', 'title'),
  required: z.boolean().default(true),
  ...nonempty('assignee'),
  acceptanceCriteria: z.string(),
  status: TaskStatusSchema,
  revision: z.number().int().positive(),
  ...timestamps,
});
export type Task = z.infer<typeof TaskSchema>;

// Explicit waits wake once. Existing workspaces and mandatory collection still
// use all, which is not a mode the model needs to select.
export const WaitGroupQuorumSchema = z.discriminatedUnion('mode', [
  z.object({mode:z.literal('any'),threshold:z.literal(1)}),
  z.object({mode:z.literal('all'),threshold:z.number().int().positive()}),
]);

export const WaitGroupStatusSchema = z.enum(['collecting', 'satisfied', 'cancelled', 'unreachable']);
export type WaitGroupStatus = z.infer<typeof WaitGroupStatusSchema>;

export const WaitGroupUnreachableReasonSchema = z.enum(['branch_failed', 'cancelled']);

export const WaitGroupSchema = z.object({
  ...nonempty('waitGroupId', 'workspaceId', 'taskId'),
  taskRevision: z.number().int().positive(),
  originTurnId: z.string().min(1),
  originTurnEnded: z.boolean().default(false),
  quorum: WaitGroupQuorumSchema,
  status: WaitGroupStatusSchema,
  unreachableReason: WaitGroupUnreachableReasonSchema.nullable().optional(),
  ...timestamps,
});
export type WaitGroup = z.infer<typeof WaitGroupSchema>;

export const DependencyStageSchema = z.enum(['requested', 'adopted', 'rejected', 'cancelled']);

export const DependencySchema = z.object({
  ...nonempty('requestId', 'waitGroupId', 'workspaceId', 'requesterTaskId', 'requesterAgentId', 'handlerAgentId'),
  stage: DependencyStageSchema,
  ...timestamps,
});
export type Dependency = z.infer<typeof DependencySchema>;

export const ResumeIntentSchema = z.object({
  ...nonempty('intentId', 'workspaceId', 'taskId', 'waitGroupId'),
  taskRevision: z.number().int().positive(),
  status: z.enum(['queued', 'claimed', 'cancelled']),
  createdAt: z.number().int().nonnegative(),
});
export type ResumeIntent = z.infer<typeof ResumeIntentSchema>;

export const AttemptSchema = z.object({
  ...nonempty('attemptId', 'workspaceId', 'taskId'),
  taskRevision: z.number().int().positive(),
  ...nonempty('executorAgentId', 'turnId'),
  status: z.enum(['running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'needs_reconciliation']),
  retryReason: z.string().nullable().optional(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
});
export type Attempt = z.infer<typeof AttemptSchema>;

export const TurnRecordSchema = z.object({
  ...nonempty('turnId', 'workspaceId', 'hostSessionId'),
  connectionGeneration: z.number().int().nonnegative(),
  nativeSessionId: z.string().min(1),
  nativeTurnOrRpcId: NativeRequestIdSchema.nullable().optional(),
  terminalStatus: z.enum(['running', 'completed', 'cancelled', 'failed', 'unknown']),
  usage: UsageSnapshotSchema.optional(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
});
export type TurnRecord = z.infer<typeof TurnRecordSchema>;

export const ArtifactSchema = z.object({
  ...nonempty('artifactId', 'workspaceId', 'taskId', 'attemptId'),
  kind: z.enum(['git_commit', 'diff', 'file_snapshot', 'report']),
  versionRef: z.string().min(1),
  evidence: z.string().max(8000).optional(),
  verdict: z.enum(['pending', 'accepted', 'rejected', 'delivered']),
  createdAt: z.number().int().nonnegative(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ExecutionStopEvidenceSchema = z.enum([
  'running',
  'unknown',
  'stopped_complete',
  'stopped_clean',
  'stopped_partial',
]);
export type ExecutionStopEvidence = z.infer<typeof ExecutionStopEvidenceSchema>;

export const ExecutionIntentSchema = z.object({
  ...nonempty('intentId', 'workspaceId', 'taskId', 'attemptId'),
  targetDir: z.string().min(1).nullable(),
  writeGeneration: z.number().int().nonnegative(),
  hostSessionId: z.string().min(1).nullable().optional(),
  connectionInstanceId: z.string().min(1).nullable().optional(),
  connectionGeneration: z.number().int().nonnegative().nullable().optional(),
  nativeSessionId: z.string().min(1).nullable().optional(),
  status: z.enum(['pending_dispatch', 'dispatched', 'completed', 'needs_reconciliation', 'reconciled']),
  stopEvidence: ExecutionStopEvidenceSchema.default('unknown'),
  ...timestamps,
});
export type ExecutionIntent = z.infer<typeof ExecutionIntentSchema>;

export const UserInputRecordSchema = z.object({
  deferNotice:z.boolean().optional(),
  ...nonempty('inputId', 'workspaceId'),
  waveId: z.string().min(1).nullable().optional(),
  ...nonempty('taskId', 'attemptId', 'hostSessionId'),
  nativeRef: NativeApprovalRefSchema,
  isBlocking: z.boolean(),
  questions: z.array(z.unknown()),
  status: z.enum(['pending', 'answered', 'expired', 'cancelled']),
  answers: z.record(z.string(), z.array(z.string())).nullable().optional(),
  answeredBy: ActorKeySchema.nullable().optional(),
  consumed: z.boolean().default(false),
  deliveredAttemptId: z.string().min(1).nullable().optional(),
  expiresAt: z.number().int().nonnegative().nullable(),
  ...timestamps,
});
export type UserInputRecord = z.infer<typeof UserInputRecordSchema>;

export const ChannelMessageSchema = z.object({
  ...nonempty('messageId', 'workspaceId', 'scopeId'),
  fromActor: ActorKeySchema,
  toActor: ActorKeySchema.nullable().optional(),
  body: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  workspaceSeq: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

// A workspace is one directory. Its record carries the name that messages and tasks refer to.
export const ProjectRecordSchema = z.object({
  ...nonempty('projectId', 'workspaceId', 'name', 'rootDir'),
  /** Changes when a reset starts over. Private notes belong to one of these. */
  epoch: z.number().int().positive().optional(),
  ...timestamps,
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;
