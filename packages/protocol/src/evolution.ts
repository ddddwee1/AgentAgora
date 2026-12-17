import { z } from 'zod';
import { ProjectConfigSchema } from './config.js';
const id = z.string().min(1).max(128);
const source = { sourceProjectId: id, targetProjectId: id.optional() };
export const ReorgAllocationSchema = z.object({
  boardCarryovers: z.array(z.object({ ...source, itemId: id, revision: z.number().int().positive(), newId: id.optional() }).strict()).default([]),
  onboardingBriefs: z.record(id, z.string().trim().min(1)).default({}),
}).strict();
export type ReorgAllocation = z.infer<typeof ReorgAllocationSchema>;
export const ReorgPlanSchema = z.object({
  kind: z.enum(['split', 'merge', 'rescope', 'relocate', 'archive', 'reconfigure']),
  allocation: ReorgAllocationSchema.default({}),
  sources: z.array(id).min(1),
  targets: z.array(ProjectConfigSchema.extend({ projectId: id, derivedFrom: z.array(id).min(1).optional() }).strict()).default([]),
}).strict();
export type ReorgPlan = z.infer<typeof ReorgPlanSchema>;
export const ReorgSummarySchema = z.object({
  reorgId: id, kind: z.string(), phase: z.enum(['previewed','committing','committed','cancelled','failed']),
  sources: z.array(id), targets: z.array(id), blockers: z.array(z.string()),
  details: z.string().optional(), error: z.string().optional(), warnings: z.array(z.string()),
});
export type ReorgSummary = z.infer<typeof ReorgSummarySchema>;
