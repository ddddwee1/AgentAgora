import { timestamps, nonempty } from './shape.js';
import { z } from 'zod';
import {
  ApprovalDecisionSchema,
  ApprovalDecisionStateSchema,
  ApprovalDeliveryStateSchema,
  NativeAllowSchema,
  NativeApprovalRefSchema,
  NativeRequestIdSchema,
  UsageSnapshotSchema,
} from './adapter.js';
import { ActorKeySchema } from './identity.js';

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
  'awaiting_review',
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

// Model-reported acceptance is separate from the result of a registered check.
export const AssessmentSchema = z.enum(['passed','failed','unverified','deferred']);
export type Assessment = z.infer<typeof AssessmentSchema>;
export const ResourceSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u),
  access: z.enum(['shared','exclusive']).default('exclusive'),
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

export const TaskSchema = z.object({
  waitsFor:z.array(z.string()).optional(),
  workKind:z.string().optional(),
  attention:z.object({execution:z.number(),worktree:z.number(),verify:z.boolean(),other:z.boolean(),inputs:z.boolean()}).optional(),
  goalTitle: z.string().optional(),
  goalControl: z.object({paused:z.boolean(), revision:z.number().int().nonnegative(),
    running:z.array(z.string()).optional(),uncertain:z.array(z.string()).optional()}).optional(),
  steerPending:z.boolean().optional(),
  goalIssue:z.enum(['cancelled','planning_interrupted']).optional(),
  parentTaskId: z.string().optional(),
  followUp: z.string().optional(),
  summary: z.string().optional(),
  resource: ResourceSchema.extend({held:z.boolean()}).optional(),
  assessment:z.array(AssessmentSchema).optional(),
  activity:z.object({phase:z.string(),at:z.number(),since:z.number(),tools:ToolActivitySchema.optional(),
    lastMessageAt:z.number().optional(), completedTools:z.number().optional()}).optional(),
  progress: WorkProgressSchema.optional(),
  deliveryState: z.enum(['delivered', 'accepted', 'pending', 'rejected']).optional(),
  checksPassed: z.boolean().optional(),
  reviewers: z.array(z.string()).optional(),
  requestedBy: z.string().optional(),
  fileCount: z.number().optional(),
  lastCommand: ToolActivitySchema.shape.last,
  lastCheck: z.object({ name: z.string(), ok: z.boolean(), reused: z.boolean() }).optional(),
  readOnly: z.boolean().optional(),
  repoWrite: z.boolean().optional(),
  queueReason: z.string().optional(),
  startupError: z.string().optional(),
  turnError: z.string().optional(),
  // Codex refused the work and another engine did it.
  engineSwitch: z.object({ from: z.string(), to: z.string() }).optional(),
  resumeOwner: z.boolean().optional(),
  replacedBy: z.string().optional(),
  interrupted: z.boolean().optional(),
  coverageReason: z.string().optional(),
  localPassed: z.boolean().optional(),
  coverageLocal: z.boolean().optional(),
  worktree: z.object({
    id: z.string(), phase: z.enum(['preparing', 'writing', 'approved', 'verifying']), issue: z.string().optional(),
  }).optional(),
  ...nonempty('taskId', 'waveId', 'workspaceId', 'projectId', 'title'),
  required: z.boolean().default(true),
  ...nonempty('assignee'),
  acceptanceCriteria: z.string(),
  status: TaskStatusSchema,
  revision: z.number().int().positive(),
  ...timestamps,
});
export type Task = z.infer<typeof TaskSchema>;

export const WaitGroupQuorumSchema = z.object({mode:z.literal('all'),threshold:z.number().int().positive()});

export const WaitGroupStatusSchema = z.enum(['collecting', 'satisfied', 'cancelled', 'unreachable']);
export type WaitGroupStatus = z.infer<typeof WaitGroupStatusSchema>;

export const WaitGroupUnreachableReasonSchema = z.enum(['branch_failed', 'cancelled']);
export type WaitGroupUnreachableReason = z.infer<typeof WaitGroupUnreachableReasonSchema>;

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
export type DependencyStage = z.infer<typeof DependencyStageSchema>;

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
  checksPassed: z.boolean().nullable(),
  verdict: z.enum(['pending', 'accepted', 'rejected', 'delivered']),
  verdictBy: ActorKeySchema.nullable().optional(),
  verdictNote: z.string().nullable().optional(),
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
  pid: z.number().int().positive().nullable().optional(),
  hostSessionId: z.string().min(1).nullable().optional(),
  connectionInstanceId: z.string().min(1).nullable().optional(),
  connectionGeneration: z.number().int().nonnegative().nullable().optional(),
  nativeSessionId: z.string().min(1).nullable().optional(),
  status: z.enum(['pending_dispatch', 'dispatched', 'completed', 'needs_reconciliation', 'reconciled']),
  stopEvidence: ExecutionStopEvidenceSchema.default('unknown'),
  workspaceDigestBefore: z.string().nullable().optional(),
  ...timestamps,
});
export type ExecutionIntent = z.infer<typeof ExecutionIntentSchema>;

export const ReconcileActionSchema = z.enum(['observe', 'request-stop', 'accept', 'abort', 'retry-clean']);
export type ReconcileAction = z.infer<typeof ReconcileActionSchema>;

export const ApprovalRecordSchema = z.object({
  ...nonempty('approvalId', 'workspaceId'),
  targetKind: z.literal('native_tool'),
  attemptId: z.string().min(1).nullable().optional(),
  nativeRef: NativeApprovalRefSchema.nullable().optional(),
  summary: z.string(),
  decisionState: ApprovalDecisionStateSchema,
  allowOptions: z.array(NativeAllowSchema).optional(),
  decision: ApprovalDecisionSchema.nullable().optional(),
  decidedBy: ActorKeySchema.nullable().optional(),
  deliveryState: ApprovalDeliveryStateSchema,
  expiresAt: z.number().int().nonnegative().nullable(),
  ...timestamps,
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const UserInputRecordSchema = z.object({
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

export const ProjectStatusSchema = z.enum(['active', 'paused', 'draining', 'archived']);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ProjectRecordSchema = z.object({
  ...nonempty('projectId', 'workspaceId', 'name', 'rootDir'),
  pmAgentId: z.string().min(1).nullable(),
  status: ProjectStatusSchema,
  epoch: z.number().int().positive().optional(),
  epochStartedSeq: z.number().int().nonnegative().optional(),
  focusPaths: z.array(z.string()).optional(),
  lineage: z.object({
    kind: z.string(), reorgId: z.string(), at: z.number(),
    from: z.array(z.object({ projectId: z.string(), epoch: z.number() })),
  }).nullable().optional(),
  ...timestamps,
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const WorktreeStatusSchema = z.enum(['active', 'merged', 'conflict', 'abandoned', 'removed']);
export type WorktreeStatus = z.infer<typeof WorktreeStatusSchema>;

export const WorktreeRecordSchema = z.object({
  worktreeId: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  repoRoot: z.string().min(1),
  worktreePath: z.string().min(1),
  branchName: z.string().min(1),
  baseCommitSha: z.string().min(1),
  headCommitSha: z.string().min(1).nullable().optional(),
  mergedIntoCommitSha: z.string().min(1).nullable().optional(),
  conflictedFiles: z.array(z.string()).default([]),
  status: WorktreeStatusSchema,
  ...timestamps,
});
export type WorktreeRecord = z.infer<typeof WorktreeRecordSchema>;
