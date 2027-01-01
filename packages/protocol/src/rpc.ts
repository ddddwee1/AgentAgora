import { nonempty, properties } from './shape.js';
import { z } from 'zod';
import {
  ArtifactSchema,
  ChannelMessageSchema,
  DependencySchema,
  ExecutionIntentSchema,
  TaskSchema, WorkProgressSchema, ToolActivitySchema,
  UserInputRecordSchema,
  WaitGroupSchema,
  WaveSchema,
} from './domain.js';
import { AgentPrincipalSchema } from './identity.js';
import { EngineKindSchema } from './adapter.js';
import { ProfilesSchema, PreferencesSchema } from './config.js';
import { GoalAcceptanceSchema } from './acceptance.js';

export const ModelHoldSchema = z.object({
  agentId: z.string(),
  waveId: z.string().nullable(),
  reason: z.enum(['quota', 'unavailable']),
  message: z.string(),
  current: z.string(),
});
export type ModelHold = z.infer<typeof ModelHoldSchema>;
export const MemberModelSchema = z.object({
  requestedModel: z.string().optional(),
  confirmedModel: z.string().optional(),
  agentId: z.string(),
  engineKind: EngineKindSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  pending: z.boolean(),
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
  quietAfterMs:z.number().positive().optional(),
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
  pendingUserInputs: z.number().int().nonnegative(),
  quotaWaiting: z.number().int().nonnegative(),
  needsReconciliation: z.number().int().nonnegative(),
  activeModels:z.number().optional(), waitingJobs:z.number().optional(), freeExecution:z.number().optional(),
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

export const MessageReceiptSchema = z.object({
  ...nonempty('messageId', 'agentId'),
  workspaceSeq: z.number().int().positive(),
  mode: z.enum(['steer','queue']).optional(),
  status: z.enum(['queued', 'steering', 'sending', 'accepted', 'confirmed', 'unknown']),
  updatedAt: z.number().int().nonnegative(),
});
export type MessageReceipt = z.infer<typeof MessageReceiptSchema>;

export const WorkspaceSnapshotSchema = z.object({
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
  userInputs: z.array(UserInputRecordSchema),
  executionIntents: z.array(ExecutionIntentSchema),
  messages: z.array(ChannelMessageSchema),
  messageReceipts: z.array(MessageReceiptSchema).optional(),
  recentTurnOutputs: z.array(TurnFinalOutputSummarySchema).default([]),
  principals: z
    .array(AgentPrincipalSchema.extend({ active: z.boolean().default(true) }))
    .default([]),
  residentAgentIds: z.array(z.string()).default([]),
  profiles: ProfilesSchema.partial().optional(),
  preferences: PreferencesSchema.optional(),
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
  assessment: TaskSchema.shape.assessment,
  acceptance: GoalAcceptanceSchema.optional(),
  /** Required work handed out in the goal that ended without a delivery. Its owners settled it; the goal shows it. */
  undelivered: z.number().int().positive().optional(),
  totalTurnsUsed: z.number().int().nonnegative(),
  activeDurationMs: z.number().int().nonnegative(),
});
export type WaveRunSummary = z.infer<typeof WaveRunSummarySchema>;

function methods<N extends string, const A extends string[]>(namespace: N, ...actions: A) {
  return actions.map(action => namespace + '.' + action) as { [K in keyof A]: `${N}.${A[K]}` };
}

export const WaveControlSchema = z.object({
  mode: z.enum(['finish','drain','interrupt']).optional(),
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

export const WebStopConfirmationSchema = z.object({
  ...nonempty('workspaceId', 'expectedGeneration', 'commandId'),
  operatorId: z.string().regex(/^remote(?::\S+)?$/),
  taskId: z.string().min(1).refine(id => !id.startsWith('archive-')),
  revision: z.number().int().positive(),
  intentIds: z.array(z.string().min(1)).nonempty(),
}).strict();

export const DaemonRpcRequestSchema = z
  .object({
    id: z.union([z.string().min(1), z.number().int()]),
    method: z.enum([
      ...methods('daemon', 'hello', 'prove', 'ping', 'stop', 'upgrade', 'quota'),
      ...methods('workspace', 'open', 'submit', 'message'),
      'preferences.set',
      ...methods('model', 'list', 'catalog', 'default', 'set'),
      ...methods('delivery', 'changes', 'commit'),
      ...methods('workspace', 'status', 'snapshot', 'events_page', 'attach', 'file_context', 'unresolved'),
      'message.status',
      ...methods('wave', 'run', 'summary', 'cancel', 'control'),
      ...methods('job','status'),
      ...methods('task','confirm_stopped', 'web_confirm_stopped', 'inspect', 'panel', 'reference', 'report', 'pause', 'unpause', 'cancel'),
      'user_input.answer',
      'runtime.hibernate_idle',
      'workspace.library',
      'remote.receipt',
      'workspace.switch',
      'workspace.web_reset',
      ...methods('mcp', 'tools_list', 'tools_call'),
    ]),
    params: z.record(z.string(), z.unknown()).default({}),
  });
export type DaemonRpcRequest = z.infer<typeof DaemonRpcRequestSchema>;
