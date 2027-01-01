import { z } from 'zod';

export const SourceRefSchema = z.string().regex(/^src-[a-f0-9]{32}$/);
const short = z.string().trim().min(1).max(240);
const id = z.string().trim().min(1).max(256);
const revision = z.number().int().nonnegative().safe();
const selection = z.object({ sourceRef: SourceRefSchema, expectedSeq: revision, linkId: revision.optional() }).strict();
export const ResolutionDecisionSchema = z
  .object({
    action: z.enum(['defer', 'dismiss', 'revoke']),
    sources: z.array(selection).min(1).max(16),
    reason: short,
    owner: short.optional(),
    due: short.optional(),
  })
  .strict();
export type ResolutionDecision = z.infer<typeof ResolutionDecisionSchema>;
export const LegacyPartsSchema = z
  .array(
    z.object({ title: short, quote: z.string().trim().min(1).max(500), method: short, environment: short.optional() }).strict(),
  )
  .min(1)
  .max(32);
export type LegacyPart = z.infer<typeof LegacyPartsSchema>[number];
export const ResolutionStateSchema = z.enum([
  'pending',
  'active',
  'retest',
  'partial',
  'resolved',
  'deferred',
  'dismissed',
  'reopened',
  'decision',
  'unavailable',
  'overdue',
]);
export type ResolutionState = z.infer<typeof ResolutionStateSchema>;
export const ResolutionLinkSchema = z.object({
  taskId: id,
  waveId: id,
  revision,
  checkId: id.optional(),
  ref: id.optional(),
  state: ResolutionStateSchema,
  build: z.string().optional(),
  verifier: z.string().optional(),
  linkId: revision,
  sourceRef: SourceRefSchema,
  reason: z.string(),
  at: z.number(),
  owner: z.string().optional(),
  due: z.string().optional(),
});
export type ResolutionLink = z.infer<typeof ResolutionLinkSchema>;
export const ResolutionSchema = z.object({
  state: ResolutionStateSchema,
  label: z.string(),
  total: revision,
  resolved: revision,
  remaining: revision,
  dismissed: revision,
  deferred: revision,
  open: revision,
  updatedAt: z.number(),
  links: z.array(ResolutionLinkSchema),
  origins: z.array(ResolutionLinkSchema),
  attention: z.boolean(),
});
export type Resolution = z.infer<typeof ResolutionSchema>;
