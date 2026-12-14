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

export const WaveBudgetSchema = z.object({
  maxTotalTurns: z.number().int().positive(),
  maxDurationMs: z.number().int().positive(),
  maxParallelBranches: z.number().int().positive(),
});
export type WaveBudget = z.infer<typeof WaveBudgetSchema>;

export const WaveSchema = z.object({
  waveId: z.string().min(1),
  workspaceId: z.string().min(1),
  goal: z.string().min(1),
  status: WaveStatusSchema,
  budget: WaveBudgetSchema,
  activeDurationMs: z.number().int().nonnegative().default(0),
  totalTurnsUsed: z.number().int().nonnegative().default(0),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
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
  'budget_exhausted',
  'cancelled',
  'superseded_by_quorum',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskContractAdoptionSchema = z.object({
  taskId: z.string().min(1),
  contractId: z.string().min(1),
  offeredRevision: z.number().int().positive().nullable(),
  adoptedContractRevision: z.number().int().positive().nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type TaskContractAdoption = z.infer<typeof TaskContractAdoptionSchema>;

export const TaskSchema = z.object({
  readOnly: z.boolean().optional(),
  worktree: z.object({
    id: z.string(), phase: z.enum(['preparing', 'writing', 'approved', 'verifying']), issue: z.string().optional(),
  }).optional(),
  taskId: z.string().min(1),
  waveId: z.string().min(1),
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  required: z.boolean().default(true),
  assignee: z.string().min(1),
  acceptor: z.string().min(1),
  acceptanceCriteria: z.string(),
  status: TaskStatusSchema,
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Task = z.infer<typeof TaskSchema>;

export const WaitGroupQuorumSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all'), threshold: z.number().int().positive() }),
  z.object({ mode: z.literal('any'), threshold: z.literal(1) }),
  z.object({ mode: z.literal('count'), threshold: z.number().int().positive() }),
]);
export type WaitGroupQuorum = z.infer<typeof WaitGroupQuorumSchema>;

export const WaitGroupStatusSchema = z.enum(['collecting', 'satisfied', 'timed_out', 'cancelled', 'unreachable']);
export type WaitGroupStatus = z.infer<typeof WaitGroupStatusSchema>;

export const WaitGroupUnreachableReasonSchema = z.enum(['branch_failed', 'timed_out', 'deadlock', 'cancelled']);
export type WaitGroupUnreachableReason = z.infer<typeof WaitGroupUnreachableReasonSchema>;

export const WaitGroupSchema = z.object({
  waitGroupId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  taskRevision: z.number().int().positive(),
  originTurnId: z.string().min(1),
  originTurnEnded: z.boolean().default(false),
  quorum: WaitGroupQuorumSchema,
  deadlineAt: z.number().int().nonnegative().nullable(),
  pausedRemainingMs: z.number().int().nonnegative().nullable().optional(),
  partialPolicy: z.enum(['fail', 'use_partial']).default('fail'),
  status: WaitGroupStatusSchema,
  unreachableReason: WaitGroupUnreachableReasonSchema.nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type WaitGroup = z.infer<typeof WaitGroupSchema>;

export const DependencyStageSchema = z.enum(['requested', 'offered', 'adopted', 'rejected', 'timed_out', 'cancelled']);
export type DependencyStage = z.infer<typeof DependencyStageSchema>;

export const DependencySchema = z.object({
  requestId: z.string().min(1),
  waitGroupId: z.string().min(1),
  workspaceId: z.string().min(1),
  requesterTaskId: z.string().min(1),
  requesterAgentId: z.string().min(1),
  handlerAgentId: z.string().min(1),
  externalRequestId: z.string().min(1).nullable().optional(),
  contractId: z.string().min(1).nullable().optional(),
  versionConstraint: z.string().nullable().optional(),
  offeredRevision: z.number().int().positive().nullable().optional(),
  adoptedContractRevision: z.number().int().positive().nullable().optional(),
  stage: DependencyStageSchema,
  deadlineAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type Dependency = z.infer<typeof DependencySchema>;

export const ResumeIntentSchema = z.object({
  intentId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  waitGroupId: z.string().min(1),
  taskRevision: z.number().int().positive(),
  status: z.enum(['queued', 'claimed', 'cancelled']),
  createdAt: z.number().int().nonnegative(),
});
export type ResumeIntent = z.infer<typeof ResumeIntentSchema>;

export const AttemptSchema = z.object({
  attemptId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  taskRevision: z.number().int().positive(),
  executorAgentId: z.string().min(1),
  turnId: z.string().min(1),
  status: z.enum(['running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'needs_reconciliation']),
  retryReason: z.string().nullable().optional(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
});
export type Attempt = z.infer<typeof AttemptSchema>;

export const TurnRecordSchema = z.object({
  turnId: z.string().min(1),
  workspaceId: z.string().min(1),
  hostSessionId: z.string().min(1),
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
  artifactId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
  kind: z.enum(['git_commit', 'diff', 'file_snapshot', 'contract', 'report']),
  versionRef: z.string().min(1),
  evidence: z.string().max(8000).optional(),
  checksPassed: z.boolean().nullable(),
  verdict: z.enum(['pending', 'accepted', 'rejected']),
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
  intentId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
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
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ExecutionIntent = z.infer<typeof ExecutionIntentSchema>;

export const ReconcileActionSchema = z.enum(['observe', 'request-stop', 'accept', 'abort', 'retry-clean']);
export type ReconcileAction = z.infer<typeof ReconcileActionSchema>;

export const AssetApprovalRefSchema = z.object({
  assetType: z.enum(['knowledge', 'tool', 'skill']),
  assetId: z.string().min(1),
  candidateSnapshotHash: z.string().min(1),
  targetScope: z.string().min(1),
});
export type AssetApprovalRef = z.infer<typeof AssetApprovalRefSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: z.string().min(1),
  workspaceId: z.string().min(1),
  targetKind: z.enum(['native_tool', 'asset_promotion']),
  attemptId: z.string().min(1).nullable().optional(),
  nativeRef: NativeApprovalRefSchema.nullable().optional(),
  assetRef: AssetApprovalRefSchema.nullable().optional(),
  summary: z.string(),
  decisionState: ApprovalDecisionStateSchema,
  allowOptions: z.array(NativeAllowSchema).optional(),
  decision: ApprovalDecisionSchema.nullable().optional(),
  decidedBy: ActorKeySchema.nullable().optional(),
  deliveryState: ApprovalDeliveryStateSchema,
  expiresAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ExternalDependencyRecordSchema = z.object({
  externalRequestId: z.string().min(1),
  workspaceId: z.string().min(1),
  internalRequestId: z.string().min(1).nullable().optional(),
  fromProjectId: z.string().min(1),
  toProjectId: z.string().min(1),
  fromPmId: z.string().min(1),
  toPmId: z.string().min(1),
  contractId: z.string().min(1),
  versionConstraint: z.string().nullable().optional(),
  summary: z.string(),
  offeredRevision: z.number().int().positive().nullable().optional(),
  offeredPayload: z.string().nullable().optional(),
  rejectedRevisions: z.array(z.number().int().positive()).default([]),
  stage: DependencyStageSchema,
  deadlineAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ExternalDependencyRecord = z.infer<typeof ExternalDependencyRecordSchema>;

export const UserInputRecordSchema = z.object({
  inputId: z.string().min(1),
  workspaceId: z.string().min(1),
  waveId: z.string().min(1).nullable().optional(),
  taskId: z.string().min(1),
  attemptId: z.string().min(1),
  hostSessionId: z.string().min(1),
  nativeRef: NativeApprovalRefSchema,
  isBlocking: z.boolean(),
  questions: z.array(z.unknown()),
  status: z.enum(['pending', 'answered', 'expired', 'cancelled']),
  answers: z.record(z.string(), z.array(z.string())).nullable().optional(),
  answeredBy: ActorKeySchema.nullable().optional(),
  consumed: z.boolean().default(false),
  deliveredAttemptId: z.string().min(1).nullable().optional(),
  expiresAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type UserInputRecord = z.infer<typeof UserInputRecordSchema>;

export const ChannelMessageSchema = z.object({
  messageId: z.string().min(1),
  workspaceId: z.string().min(1),
  scopeId: z.string().min(1),
  fromActor: ActorKeySchema,
  toActor: ActorKeySchema.nullable().optional(),
  body: z.string(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  workspaceSeq: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;

export const ContractRecordSchema = z.object({
  contractId: z.string().min(1),
  workspaceId: z.string().min(1),
  revision: z.number().int().positive(),
  publisherProjectId: z.string().min(1),
  publishedByAgentId: z.string().min(1),
  schemaPayload: z.string().min(1),
  changelog: z.string().default(''),
  createdAt: z.number().int().nonnegative(),
});
export type ContractRecord = z.infer<typeof ContractRecordSchema>;

export const ProjectStatusSchema = z.enum(['active', 'paused', 'archived']);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ProjectRecordSchema = z.object({
  projectId: z.string().min(1),
  workspaceId: z.string().min(1),
  name: z.string().min(1),
  rootDir: z.string().min(1),
  pmAgentId: z.string().min(1),
  status: ProjectStatusSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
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
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type WorktreeRecord = z.infer<typeof WorktreeRecordSchema>;

export const CollaborationPresetKindSchema = z.enum(['compare', 'review', 'plan-exec']);
export type CollaborationPresetKind = z.infer<typeof CollaborationPresetKindSchema>;
