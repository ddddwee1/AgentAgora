import { z } from 'zod';
import { ProjectConfigSchema } from './config.js';
const id = z.string().min(1).max(128);
export const ReorgPlanSchema = z.object({
  kind: z.enum(['split', 'merge', 'rescope', 'relocate', 'archive', 'reconfigure']),
  sources: z.array(id).min(1),
  targets: z.array(ProjectConfigSchema.extend({ projectId: id, derivedFrom: z.array(id).min(1).optional() }).strict()).default([]),
  offboarding: z.enum(['auto', 'force', 'skip']).default('auto'),
}).strict();
export type ReorgPlan = z.infer<typeof ReorgPlanSchema>;
const source = { sourceProjectId: id, targetProjectId: id.optional() };
const toolOp = z.object({ ...source, action: z.enum(['copy_to_project', 'promote_l1_5', 'drop']),
  name: id, version: id, snapshotHash: id }).strict();
export const ReorgAllocationSchema = z.object({
  knowledgeOps: z.array(z.object({
    ...source, action: z.enum(['copy', 'synthesize', 'promote_l1_5', 'nominate_l2', 'drop']),
    entryId: id, snapshotHash: id, newId: id.optional(), title: z.string().optional(), body: z.string().optional(),
    supersedes: z.array(id).optional(),
  }).strict()).default([]),
  toolOps: z.array(toolOp).default([]),
  skillOps: z.array(toolOp).default([]),
  contractTransfers: z.array(z.object({ contractId: id, targetProjectId: id.optional(), deprecate: z.boolean().optional() }).strict()).default([]),
  boardCarryovers: z.array(z.object({ ...source, itemId: id, revision: z.number().int().positive(), newId: id.optional() }).strict()).default([]),
  onboardingBriefs: z.record(id, z.string().trim().min(1)).default({}),
}).strict();
export type ReorgAllocation = z.infer<typeof ReorgAllocationSchema>;
export const ReorgSummarySchema = z.object({
  reorgId: id, kind: z.string(), phase: z.enum(['previewed','draining','offboarding','coordinating','committing','committed','cancelled','failed']),
  sources: z.array(id), targets: z.array(id), blockers: z.array(z.string()), offboarded: z.number().int(),
  details: z.string().optional(), allocated: z.boolean(), error: z.string().optional(), warnings: z.array(z.string()),
});
export type ReorgSummary = z.infer<typeof ReorgSummarySchema>;
