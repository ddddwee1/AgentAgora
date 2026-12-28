import { nonempty, properties } from './shape.js';
import { z } from 'zod';
import {
  ApprovalRecordSchema,
  ArtifactSchema,
  ChannelMessageSchema,
  DependencySchema,
  ExecutionIntentSchema,
  ProjectRecordSchema,
  ReconcileActionSchema,
  TaskSchema, WorkProgressSchema, ToolActivitySchema,
  UserInputRecordSchema,
  WaitGroupSchema,
  WaveSchema,
} from './domain.js';
import { AgentPrincipalSchema } from './identity.js';
import { EngineKindSchema } from './adapter.js';
import { ModelChoiceSchema, ProfilesSchema } from './config.js';

export const ModelHoldSchema = z.object({
  agentId: z.string(),
  waveId: z.string().nullable(),
  reason: z.enum(['quota', 'unavailable']),
  message: z.string(),
  current: z.string(),
  fallbacks: z.array(ModelChoiceSchema),
});
export type ModelHold = z.infer<typeof ModelHoldSchema>;
export const MemberModelSchema = z.object({
  requestedModel: z.string().optional(),
  confirmedModel: z.string().optional(),
  agentId: z.string(),
  engineKind: EngineKindSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  fallbacks: z.array(ModelChoiceSchema),
  pending: z.boolean(),
  /** The member's own engine and model, while another engine stands in for it after a `cyber_policy` refusal. */
  standInFor: z.string().optional(),
  hold: ModelHoldSchema.optional(),
});
export type MemberModel = z.infer<typeof MemberModelSchema>;

/** Headless CLI `agora auto` exit code contract (Rev 2.3 §8.1). */
export const HEADLESS_EXIT_CODES = {
  SUCCEEDED: 0,
  FAILED: 1,
  AWAITING_HUMAN: 2,
  PARTIAL_SUCCESS: 3,
  CANCELLED: 130,
} as const;
export type HeadlessExitCode = (typeof HEADLESS_EXIT_CODES)[keyof typeof HEADLESS_EXIT_CODES];

export const PersistentWorkspaceEventSchema = z.object({
  workspaceSeq: z.number().int().positive(),
  daemonEpoch: z.number().int().positive(),
  ...nonempty('workspaceId', 'eventType'),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.number().int().nonnegative(),
});
export type PersistentWorkspaceEvent = z.infer<typeof PersistentWorkspaceEventSchema>;

export const TransientStreamDeltaSchema = z.object({
  daemonEpoch: z.number().int().positive(),
  ...nonempty('workspaceId', 'hostSessionId', 'turnId'),
  deltaType: z.enum(['message.delta', 'thinking.delta', 'tool.progress']),
  delta: z.string(),
  toolCallId: z.string().optional(), phase:z.string().optional(),
  tools:ToolActivitySchema.optional(),
  timestamp: z.number().int().nonnegative(),
});
export type TransientStreamDelta = z.infer<typeof TransientStreamDeltaSchema>;

export const PoolStatusSnapshotSchema = z.object({
  ...properties(() => z.object({
    active: z.number().int().nonnegative(), limit: z.number().int().positive(),
  }), 'interaction', 'execution'),
  daemon: z.object({
    ...properties(() => z.object({active:z.number(),limit:z.number()}), 'interaction','execution'),
    residents: z.number(), limit: z.number(),
  }).optional(),
  residentProcesses: z.number().int().nonnegative(),
  maxResidentProcesses: z.number().int().positive(),
  waitingDependency: z.number().int().nonnegative(),
  pendingApprovals: z.number().int().nonnegative(),
  pendingUserInputs: z.number().int().nonnegative(),
  quotaWaiting: z.number().int().nonnegative(),
  needsReconciliation: z.number().int().nonnegative(),
});
export type PoolStatusSnapshot = z.infer<typeof PoolStatusSnapshotSchema>;

export const TurnFinalOutputSummarySchema = z.object({
  workspaceSeq: z.number().int().positive(),
  turnId: z.string().min(1),
  taskId: z.string().min(1).nullable().optional(),
  agentId: z.string().min(1).nullable().optional(),
  text: z.string(),
  createdAt: z.number().int().nonnegative(),
});
export type TurnFinalOutputSummary = z.infer<typeof TurnFinalOutputSummarySchema>;

import { ReorgSummarySchema } from './evolution.js';
export const WorkspaceSnapshotSchema = z.object({
  projectIds:z.array(z.string()).optional(),
  activeReorg: ReorgSummarySchema.optional(),
  workspaceId: z.string().min(1),
  daemonEpoch: z.number().int().positive(),
  generationId: z.string().optional(),
  snapshotSeq: z.number().int().nonnegative(),
  capturedAt: z.number().int().nonnegative(),
  scheduler: PoolStatusSnapshotSchema,
  waves: z.array(WaveSchema),
  tasks: z.array(TaskSchema),
  usage: WorkProgressSchema.optional(),
  waitGroups: z.array(WaitGroupSchema),
  dependencies: z.array(DependencySchema),
  artifacts: z.array(ArtifactSchema),
  approvals: z.array(ApprovalRecordSchema),
  userInputs: z.array(UserInputRecordSchema),
  executionIntents: z.array(ExecutionIntentSchema),
  messages: z.array(ChannelMessageSchema),
  recentTurnOutputs: z.array(TurnFinalOutputSummarySchema).default([]),
  principals: z
    .array(AgentPrincipalSchema.extend({ active: z.boolean().default(true) }))
    .default([]),
  projects: z.array(ProjectRecordSchema).default([]),
  residentAgentIds: z.array(z.string()).default([]),
  profiles: ProfilesSchema.partial().optional(),
  models: z.array(MemberModelSchema).optional(),
});
export type WorkspaceSnapshot = z.infer<typeof WorkspaceSnapshotSchema>;

export const WaveRunSummarySchema = z.object({
  ...nonempty('waveId', 'workspaceId'),
  status: WaveSchema.shape.status,
  exitCode: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(130)]),
  reason: z.enum([
    'completed',
    'in_progress',
    'no_tasks',
    'model_selection',
    'missing_delivery',
    'paused',
    'required_failed',
    'user_input',
    'needs_reconciliation',
    'optional_failed',
    'planning_interrupted',
    'cancelled',
  ]),
  pendingHumanInputs: z.array(z.string()).default([]),
  pendingReconciliations: z.array(z.string()).default([]),
  modelRequests: z.array(ModelHoldSchema).optional(),
  missingDeliveries: z.array(z.string()).optional(),
  assessment: TaskSchema.shape.assessment,
  exceptions: z.array(z.string()).optional(),
  interruptions: z.object({
    total: z.number().int().nonnegative(),
    covered: z.number().int().nonnegative(),
    unresolved: z.array(z.string()),
  }).optional(),
  totalTurnsUsed: z.number().int().nonnegative(),
  activeDurationMs: z.number().int().nonnegative(),
});
export type WaveRunSummary = z.infer<typeof WaveRunSummarySchema>;

function methods<N extends string, const A extends string[]>(namespace: N, ...actions: A) {
  return actions.map(action => namespace + '.' + action) as { [K in keyof A]: `${N}.${A[K]}` };
}

export const WorktreeReconcileActionSchema = z.enum(['observe', 'confirm_completed', 'confirm_aborted']);
export type WorktreeReconcileAction = z.infer<typeof WorktreeReconcileActionSchema>;

export const WorktreeReconcileParamsSchema = z
  .object({
    intentId: z.string().min(1),
    action: WorktreeReconcileActionSchema,
    expectedWriteGeneration: z.number().int().positive().optional(),
    confirmedStopped: z.boolean().optional(),
    note: z.string().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'observe' && val.confirmedStopped !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['confirmedStopped'],
        message: 'Action "observe" is read-only and does not accept confirmedStopped; pass confirmedStopped with "confirm_aborted" and expectedWriteGeneration',
      });
    }
    if (val.action !== 'observe' && val.expectedWriteGeneration === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expectedWriteGeneration'],
        message: `Action "${val.action}" requires a positive integer expectedWriteGeneration`,
      });
    }
  });
export type WorktreeReconcileParams = z.infer<typeof WorktreeReconcileParamsSchema>;

export const InboxReconcileActionSchema = z.enum(['confirm', 'requeue']);
export type InboxReconcileAction = z.infer<typeof InboxReconcileActionSchema>;

export const InboxReconcileParamsSchema = z.object({
  messageId: z.string().min(1),
  recipientAgentId: z.string().min(1),
  action: InboxReconcileActionSchema,
  targetGeneration: z.number().int().positive().optional(),
  note: z.string().optional(),
});
export type InboxReconcileParams = z.infer<typeof InboxReconcileParamsSchema>;

export const ConfirmedStopEvidenceSchema = z.enum(['stopped_clean', 'stopped_partial', 'stopped_complete']);
export type ConfirmedStopEvidence = z.infer<typeof ConfirmedStopEvidenceSchema>;

export const PreferenceRequestSchema=z.object({
  action:z.enum(['list','add','edit','disable','enable','confirm','delete','suggest']),
  projectId:z.string().min(1).optional(), global:z.boolean().optional(),
  id:z.string().min(1).max(80).optional(), expected:z.number().int().positive().optional(),
  text:z.string().trim().min(1).max(600).optional(), scope:z.string().optional(),
}).strict();
export type PreferenceRequest=z.infer<typeof PreferenceRequestSchema>;
export interface PreferenceList {
  projectId:string; scope:string;
  rows:{id:string;body:string;revision:number;source:string;status:'active'|'candidate'|'disabled'}[];
}

export const ReviewChoicesSchema=z.array(z.object({id:z.string().min(1),limit:z.string().trim().min(1).max(2048).nullable()}).strict()).max(256);
export const ReconcileExecuteParamsSchema = z.object({
  seen: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  decisions: ReviewChoicesSchema.optional(),
  intentId: z.string().min(1).refine((s) => s.trim().length > 0, 'intentId must be non-empty'),
  action: ReconcileActionSchema,
  expectedWriteGeneration: z
    .number()
    .int()
    .positive()
    .refine(Number.isSafeInteger, 'expectedWriteGeneration must be a positive safe integer')
    .optional(),
  confirmedStopEvidence: ConfirmedStopEvidenceSchema.optional(),
  note: z.string().optional(),
});
export type ReconcileExecuteParams = z.infer<typeof ReconcileExecuteParamsSchema>;

export const WaveControlSchema = z.object({
  action: z.enum(['pause', 'resume', 'status']),
  waveId: z.string().trim().min(1).max(160).optional(),
  expected: z.number().int().nonnegative().optional(),
});
export type WaveControl = z.infer<typeof WaveControlSchema>;

export const RemoteReceiptSchema = z.object({
  requestId: z.string().min(1).max(80),
  owner: z.string().uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  outcome: z.object({ ok: z.boolean(), message: z.string().max(2000), refused: z.boolean().optional() }).optional(),
});

export const DaemonRpcRequestSchema = z
  .object({
    id: z.union([z.string().min(1), z.number().int()]),
    method: z.enum([
      ...methods('daemon', 'hello', 'prove', 'ping', 'stop', 'upgrade'),
      ...methods('workspace', 'open', 'consult', 'setup', 'submit', 'message'),
      ...methods('model', 'list', 'catalog', 'default', 'set'),
      ...methods('delivery', 'changes', 'commit'),
      ...methods('workspace', 'status', 'snapshot', 'events_page', 'attach'),
      ...methods('wave', 'run', 'summary', 'cancel', 'control'),
      ...methods('task', 'inspect', 'panel', 'constraints', 'reference', 'link', 'report', 'retry', 'scratch', 'pause', 'unpause', 'cancel'),
      'approval.decide',
      'user_input.answer',
      'reconcile.execute', 'reconcile.inspect', 'workspace.preferences',
      ...methods('inbox', 'list', 'reconcile'),
      ...methods('org', 'reorg', 'create_project', 'update_project', 'create_worker', 'update_worker'),
      'runtime.hibernate_idle',
      'workspace.library',
      ...methods('worktree', 'list', 'operations', 'reconcile', 'discard'),
      'remote.receipt',
      'workspace.checks',
      'workspace.switch',
      'workspace.web_reset',
      ...methods('mcp', 'tools_list', 'tools_call'),
    ]),
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .superRefine((req, ctx) => {
    if (req.method === 'worktree.reconcile') {
      const parsed = WorktreeReconcileParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            ...issue,
            path: ['params', ...issue.path],
          });
        }
      }
    } else if (req.method === 'inbox.reconcile') {
      const parsed = InboxReconcileParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            ...issue,
            path: ['params', ...issue.path],
          });
        }
      }
    } else if (req.method === 'reconcile.execute') {
      const parsed = ReconcileExecuteParamsSchema.safeParse(req.params);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          ctx.addIssue({
            ...issue,
            path: ['params', ...issue.path],
          });
        }
      }
    }
  });
export type DaemonRpcRequest = z.infer<typeof DaemonRpcRequestSchema>;
