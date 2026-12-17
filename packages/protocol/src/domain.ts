import { timestamps, nonempty, properties } from './shape.js';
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
  'superseded_by_quorum',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskContractAdoptionSchema = z.object({
  ...nonempty('taskId', 'contractId'),
  offeredRevision: z.number().int().positive().nullable(),
  adoptedContractRevision: z.number().int().positive().nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type TaskContractAdoption = z.infer<typeof TaskContractAdoptionSchema>;

export const WorkProgressSchema = z.object({
  turns: z.number(), elapsedMs: z.number(),
  engines: z.record(z.string(), z.object({
    turns: z.number(), inputTokens: z.number().optional(), outputTokens: z.number().optional(),
    cachedInputTokens: z.number().optional(), contextUsedTokens: z.number().optional(), contextWindowSize: z.number().nullable().optional(),
  })),
});
export type WorkProgress = z.infer<typeof WorkProgressSchema>;

export const TaskSchema = z.object({
  progress: WorkProgressSchema.optional(),
  deliveryState: z.enum(['delivered', 'accepted', 'pending', 'rejected']).optional(),
  fileCount: z.number().optional(),
  lastCheck: z.object({ name: z.string(), ok: z.boolean(), reused: z.boolean() }).optional(),
  readOnly: z.boolean().optional(),
  reviewHold: z.string().optional(),
  startupError: z.string().optional(),
  turnError: z.string().optional(),
  worktree: z.object({
    id: z.string(), phase: z.enum(['preparing', 'writing', 'approved', 'verifying']), issue: z.string().optional(),
  }).optional(),
  ...nonempty('taskId', 'waveId', 'workspaceId', 'projectId', 'title'),
  required: z.boolean().default(true),
  ...nonempty('assignee', 'acceptor'),
  acceptanceCriteria: z.string(),
  status: TaskStatusSchema,
  revision: z.number().int().positive(),
  ...timestamps,
});
export type Task = z.infer<typeof TaskSchema>;

export const WaitGroupQuorumSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all'), threshold: z.number().int().positive() }),
  z.object({ mode: z.literal('any'), threshold: z.literal(1) }),
  z.object({ mode: z.literal('count'), threshold: z.number().int().positive() }),
]);
export type WaitGroupQuorum = z.infer<typeof WaitGroupQuorumSchema>;

export const DependencyRequestSchema = z.object({
  action: z.literal('request'),
  commandId: z.string().min(1).optional(),
  items: z.array(z.object({
    handlerAgentId: z.string().min(1), targetTaskId: z.string().min(1).optional(),
    contractId: z.string().min(1).optional(), versionConstraint: z.string().optional(), summary: z.string().optional(),
  }).strict()).min(1),
  quorum: WaitGroupQuorumSchema.optional(),
  deadlineMs: z.number().int().nonnegative().optional(),
  partialPolicy: z.enum(['fail','use_partial']).optional(),
}).strict();

export const WaitGroupStatusSchema = z.enum(['collecting', 'satisfied', 'timed_out', 'cancelled', 'unreachable']);
export type WaitGroupStatus = z.infer<typeof WaitGroupStatusSchema>;

export const WaitGroupUnreachableReasonSchema = z.enum(['branch_failed', 'timed_out', 'deadlock', 'cancelled']);
export type WaitGroupUnreachableReason = z.infer<typeof WaitGroupUnreachableReasonSchema>;

export const WaitGroupSchema = z.object({
  ...nonempty('waitGroupId', 'workspaceId', 'taskId'),
  taskRevision: z.number().int().positive(),
  originTurnId: z.string().min(1),
  originTurnEnded: z.boolean().default(false),
  quorum: WaitGroupQuorumSchema,
  deadlineAt: z.number().int().nonnegative().nullable(),
  pausedRemainingMs: z.number().int().nonnegative().nullable().optional(),
  partialPolicy: z.enum(['fail', 'use_partial']).default('fail'),
  status: WaitGroupStatusSchema,
  unreachableReason: WaitGroupUnreachableReasonSchema.nullable().optional(),
  ...timestamps,
});
export type WaitGroup = z.infer<typeof WaitGroupSchema>;

export const DependencyStageSchema = z.enum(['requested', 'offered', 'adopted', 'rejected', 'timed_out', 'cancelled']);
export type DependencyStage = z.infer<typeof DependencyStageSchema>;

export const DependencySchema = z.object({
  ...nonempty('requestId', 'waitGroupId', 'workspaceId', 'requesterTaskId', 'requesterAgentId', 'handlerAgentId'),
  externalRequestId: z.string().min(1).nullable().optional(),
  contractId: z.string().min(1).nullable().optional(),
  versionConstraint: z.string().nullable().optional(),
  offeredRevision: z.number().int().positive().nullable().optional(),
  adoptedContractRevision: z.number().int().positive().nullable().optional(),
  stage: DependencyStageSchema,
  deadlineAt: z.number().int().nonnegative().nullable(),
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
  kind: z.enum(['git_commit', 'diff', 'file_snapshot', 'contract', 'report']),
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

export const PlanApprovalRefSchema = z.object({
  ...nonempty('requestId', 'artifactId', 'versionRef', 'contentHash'),
  revision: z.number().int().positive(),
});

export const ApprovalRecordSchema = z.object({
  ...nonempty('approvalId', 'workspaceId'),
  targetKind: z.enum(['native_tool', 'plan']),
  attemptId: z.string().min(1).nullable().optional(),
  nativeRef: NativeApprovalRefSchema.nullable().optional(),
  planRef: PlanApprovalRefSchema.nullable().optional(),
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

export const ExternalDependencyRecordSchema = z.object({
  ...nonempty('externalRequestId', 'workspaceId'),
  internalRequestId: z.string().min(1).nullable().optional(),
  ...nonempty('fromProjectId', 'toProjectId', 'fromPmId', 'toPmId', 'contractId'),
  versionConstraint: z.string().nullable().optional(),
  summary: z.string(),
  offeredRevision: z.number().int().positive().nullable().optional(),
  offeredPayload: z.string().nullable().optional(),
  rejectedRevisions: z.array(z.number().int().positive()).default([]),
  stage: DependencyStageSchema,
  deadlineAt: z.number().int().nonnegative().nullable(),
  ...timestamps,
});
export type ExternalDependencyRecord = z.infer<typeof ExternalDependencyRecordSchema>;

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

export const ContractRecordSchema = z.object({
  ...nonempty('contractId', 'workspaceId'),
  revision: z.number().int().positive(),
  ...nonempty('publisherProjectId', 'publishedByAgentId', 'schemaPayload'),
  changelog: z.string().default(''),
  createdAt: z.number().int().nonnegative(),
});
export type ContractRecord = z.infer<typeof ContractRecordSchema>;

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

export const CollaborationPresetKindSchema = z.enum(['compare', 'peer', 'review', 'plan-exec']);
export type CollaborationPresetKind = z.infer<typeof CollaborationPresetKindSchema>;
