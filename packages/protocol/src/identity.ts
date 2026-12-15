import { z } from 'zod';

export const AgentRoleSchema = z.enum(['chief', 'pm', 'worker']);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const IsolationModeSchema = z.enum(['write-sandboxed', 'strict']);
export type IsolationMode = z.infer<typeof IsolationModeSchema>;

export const PermissionModeSchema = z.enum(['plan', 'ask', 'auto-edit', 'yolo']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const ChannelScopeKindSchema = z.enum(['root', 'council', 'pm-dm', 'project']);
export type ChannelScopeKind = z.infer<typeof ChannelScopeKindSchema>;

export const ProjectFileScopeSchema = z.object({
  projectRoots: z.array(z.string().min(1)).min(1),
  sharedReadOnlyDeps: z.array(z.string().min(1)).default([]),
  runtimeReadOnlyDirs: z.array(z.string().min(1)).default([]),
  writableRoots: z.array(z.string().min(1)).default([]),
});
export type ProjectFileScope = z.infer<typeof ProjectFileScopeSchema>;

export const AgentPrincipalSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  role: AgentRoleSchema,
  projectId: z.string().min(1).nullable(),
  generation: z.number().int().nonnegative(),
  tenure: z.enum(['persistent', 'ephemeral']).optional(),
  ownerWaveId: z.string().nullable().optional(),
  projectEpoch: z.number().int().positive().optional(),
  allowedScopes: z.array(z.string().min(1)).min(1),
  fileScope: ProjectFileScopeSchema,
});
export type AgentPrincipal = z.infer<typeof AgentPrincipalSchema>;

export const ActorKeySchema = z
  .string()
  .regex(/^(agent|user):[^\s]+$/, 'actorKey must be formatted as agent:<agentId> or user:<operatorId>');
export type ActorKey = z.infer<typeof ActorKeySchema>;

export function formatAgentActorKey(agentId: string): ActorKey {
  const trimmed = agentId.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(`Invalid agentId for actorKey: "${agentId}"`);
  }
  return `agent:${trimmed}`;
}

export function formatUserActorKey(operatorId: string): ActorKey {
  const trimmed = operatorId.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(`Invalid operatorId for actorKey: "${operatorId}"`);
  }
  return `user:${trimmed}`;
}

export const ScopedChannelRefSchema = z.object({
  workspaceId: z.string().min(1),
  kind: ChannelScopeKindSchema,
  scopeId: z.string().min(1),
  projectId: z.string().min(1).nullable().optional(),
});
export type ScopedChannelRef = z.infer<typeof ScopedChannelRefSchema>;
