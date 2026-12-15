import { nonempty, properties } from './shape.js';
import { z } from 'zod';
import {
  ApprovalRecordSchema,
  ArtifactSchema,
  ChannelMessageSchema,
  ContractRecordSchema,
  DependencySchema,
  ExecutionIntentSchema,
  ExternalDependencyRecordSchema,
  ProjectRecordSchema,
  TaskSchema,
  UserInputRecordSchema,
  WaitGroupSchema,
  WaveSchema,
} from './domain.js';
import { AgentPrincipalSchema } from './identity.js';
import { EngineKindSchema } from './adapter.js';
import { ModelChoiceSchema, ModelScopeSchema } from './config.js';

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
  agentId: z.string(),
  engineKind: EngineKindSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  fallbacks: z.array(ModelChoiceSchema),
  pending: z.boolean(),
  hold: ModelHoldSchema.optional(),
});
export type MemberModel = z.infer<typeof MemberModelSchema>;

/** Headless CLI `agora run` exit code contract (Rev 2.3 §8.1). */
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
  toolCallId: z.string().optional(),
  timestamp: z.number().int().nonnegative(),
});
export type TransientStreamDelta = z.infer<typeof TransientStreamDeltaSchema>;

export const PoolStatusSnapshotSchema = z.object({
  ...properties(() => z.object({
    active: z.number().int().nonnegative(), limit: z.number().int().positive(),
  }), 'chief', 'pm', 'worker'),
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
  activeReorg: ReorgSummarySchema.optional(),
  workspaceId: z.string().min(1),
  daemonEpoch: z.number().int().positive(),
  snapshotSeq: z.number().int().nonnegative(),
  capturedAt: z.number().int().nonnegative(),
  scheduler: PoolStatusSnapshotSchema,
  waves: z.array(WaveSchema),
  tasks: z.array(TaskSchema),
  waitGroups: z.array(WaitGroupSchema),
  dependencies: z.array(DependencySchema),
  externalDependencies: z.array(ExternalDependencyRecordSchema),
  artifacts: z.array(ArtifactSchema),
  approvals: z.array(ApprovalRecordSchema),
  userInputs: z.array(UserInputRecordSchema),
  executionIntents: z.array(ExecutionIntentSchema),
  contracts: z.array(ContractRecordSchema),
  messages: z.array(ChannelMessageSchema),
  recentTurnOutputs: z.array(TurnFinalOutputSummarySchema).default([]),
  principals: z
    .array(AgentPrincipalSchema.extend({ active: z.boolean().default(true) }))
    .default([]),
  projects: z.array(ProjectRecordSchema).default([]),
  residentAgentIds: z.array(z.string()).default([]),
  profiles: z.record(ModelScopeSchema, ModelChoiceSchema).optional(),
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
    'cancelled',
  ]),
  pendingHumanInputs: z.array(z.string()).default([]),
  pendingReconciliations: z.array(z.string()).default([]),
  modelRequests: z.array(ModelHoldSchema).optional(),
  missingDeliveries: z.array(z.string()).optional(),
  totalTurnsUsed: z.number().int().nonnegative(),
  activeDurationMs: z.number().int().nonnegative(),
});
export type WaveRunSummary = z.infer<typeof WaveRunSummarySchema>;

function methods<N extends string, const A extends string[]>(namespace: N, ...actions: A) {
  return actions.map(action => namespace + '.' + action) as { [K in keyof A]: `${N}.${A[K]}` };
}

export const DaemonRpcRequestSchema = z.object({
  id: z.union([z.string().min(1), z.number().int()]),
  method: z.enum([
    ...methods('daemon', 'ping', 'stop', 'upgrade'),
    ...methods('workspace', 'open', 'consult', 'submit', 'message'),
    ...methods('model', 'list', 'catalog', 'default', 'set'),
    ...methods('delivery', 'changes', 'commit'),
    ...methods('workspace', 'status', 'snapshot', 'events_page', 'attach'),
    ...methods('wave', 'run', 'summary', 'cancel'),
    ...methods('task', 'retry', 'pause', 'unpause', 'cancel'),
    'approval.decide',
    'user_input.answer',
    'reconcile.execute',
    ...methods('org', 'reorg', 'create_project', 'update_project', 'create_worker', 'update_worker'),
    'runtime.hibernate_idle',
    ...methods('commons',
      'status', 'reindex', 'sync', 'kb_search', 'kb_read', 'tools_list', 'tool_enable', 'tool_rollback',
      'tool_revoke', 'skills_list', 'skill_enable', 'skill_revoke',
    ),
    ...methods('worktree', 'create', 'list', 'merge', 'cleanup'),
    'preset.run',
    ...methods('mcp', 'tools_list', 'tools_call'),
  ]),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type DaemonRpcRequest = z.infer<typeof DaemonRpcRequestSchema>;
