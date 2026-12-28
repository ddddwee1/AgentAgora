import { z } from 'zod';

export const AgentRoleSchema = z.enum(['chief', 'worker']);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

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
