import { z } from 'zod';
import { SourceRefSchema } from './resolution.js';

const text = (max: number) => z.string().trim().min(1).max(max);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/);
const refs = z.array(id).min(1).max(32);
const proof = text(600);
const finding = z.object({ steps: text(240), expected: text(240), actual: text(240) }).strict();
export const AssessmentSchema = z.enum(['passed', 'failed', 'unverified', 'deferred']);
export type Assessment = z.infer<typeof AssessmentSchema>;
export const CriterionSchema = z
  .object({
    sourceRefs:z.array(SourceRefSchema).min(1).max(16).optional(),
    sourceSeqs:z.array(z.number().int().nonnegative().safe()).max(16).optional(),
    coverage:text(500).optional(),
    id,
    title: text(160),
    owner: text(96),
    method: text(240),
    environment: text(96).optional(),
    independent: z.boolean().default(false),
    required: z.boolean().default(true),
  })
  .strict();
export const PlanSchema = z.array(CriterionSchema).min(1).max(32);
export const CheckIdsSchema = refs;
export const DeferSchema = z.object({ id, reason: text(240), owner: text(96), due: text(120) }).strict();
export const ChecksSchema = z
  .array(
    z
      .object({
        id,
        outcome: AssessmentSchema,
        evidence: proof,
        build: text(160).optional(),
        environment: text(96).optional(),
        findings: z.array(finding).min(1).max(8).optional(),
        coversAll:z.boolean().optional(),
        addresses: refs.optional(),
        resolves: refs.optional(),
      })
      .strict(),
  )
  .min(1)
  .max(32);
export type Check = z.infer<typeof ChecksSchema>[number];
export type Deferral = z.infer<typeof DeferSchema>;

const state = z.enum(['unverified', 'failed', 'retest', 'deferred', 'passed']);
const candidate = z.object({
  taskId: text(256),
  revision: z.number(),
  ref: z.string(),
  author: z.string(),
  build: z.string(),
  version: z.string(),
});
const issue = finding.extend({
  id,
  owner: z.string(),
  state: z.enum(['open', 'retest', 'resolved']),
  changed: z.number(),
  origin: z.string(),
});
export const AcceptanceItemSchema = CriterionSchema.extend({
  coversAll:z.boolean().optional(),
  state,
  seq: z.number(),
  candidate: candidate.optional(),
  evidence: z.string().optional(),
  observed: z.string().optional(),
  findings: z.array(issue),
  proofRef: z.string().optional(),
  verifier: z.string().optional(),
  decision: DeferSchema.extend({ inputId: z.string(), actor: z.string() }).optional(),
  awaiting: z.string().optional(),
});
export type AcceptanceItem = z.infer<typeof AcceptanceItemSchema>;
const totals = { passed: z.number(), total: z.number(), open: z.number() };
export const AcceptanceStateSchema = z.enum(['unverified', 'failed', 'retest', 'deferred', 'passed', 'decision', 'ready']);
export const AcceptanceSchema = z.object({
  ...totals,
  rootId: z.string(),
  revision: z.number(),
  seq: z.number(),
  items: z.array(AcceptanceItemSchema),
  state: AcceptanceStateSchema,
  final: z.boolean(),
  missing: z.array(z.string()),
  covered: z.array(z.string()),
  conflict: z.boolean().optional(),
});
export type Acceptance = z.infer<typeof AcceptanceSchema>;
export const AcceptanceEventSchema = z.object({
  seq: z.number(),
  at: z.number(),
  taskId: z.string(),
  actor: z.string(),
  ref: z.string().optional(),
  notes: z.array(z.string()),
});
export type AcceptanceEvent = z.infer<typeof AcceptanceEventSchema>;
export const CheckReceiptSchema = z.object({
  rootId: z.string(),
  revision: z.number(),
  ids: z.array(id),
  notes: z.array(z.string()),
  findings: z.array(id),
  open: z.array(id),
  ignored: z.boolean(),
});
export type CheckReceipt = z.infer<typeof CheckReceiptSchema>;
export const GoalAcceptanceSchema = z.object({
  ...totals,
  state: AcceptanceStateSchema,
  roots: z.array(z.object({ rootId: z.string(), state: AcceptanceStateSchema, ...totals })),
});
export type GoalAcceptance = z.infer<typeof GoalAcceptanceSchema>;
