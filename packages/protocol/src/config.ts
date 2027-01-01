import { z } from 'zod';
import { ProductionEngineKindSchema } from './adapter.js';

export const ConcurrencyConfigSchema = z.object({
  interaction: z.number().int().positive().default(3),
  execution: z.number().int().positive().default(12),
});
export type ConcurrencyConfig = z.infer<typeof ConcurrencyConfigSchema>;

export const EffortSchema = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export type ReasoningEffort = z.infer<typeof EffortSchema>;
export interface CatalogEntry {
  id: string;
  label: string;
  efforts: ReasoningEffort[];
  defaultEffort?: ReasoningEffort;
  variants?: Partial<Record<ReasoningEffort, string>>;
}
export interface ModelCatalog {
  adapter: z.infer<typeof ProductionEngineKindSchema>;
  status: 'ready' | 'stale' | 'unavailable' | 'missing';
  models: CatalogEntry[];
}

export const EnginesSchema = z.object({
  codex: z.object({
    model: z.string().trim().min(1).default('gpt-6.2-sol'),
    effort: EffortSchema.default('max'),
  }).default({}),
  gemini: z.object({
    model: z.string().trim().min(1).default('gemini-4-neon-xhigh'),
    effort: EffortSchema.default('xhigh'),
  }).default({}),
  claude: z.object({
    model: z.string().trim().min(1).default('claude-opus-5-6'),
    effort: EffortSchema.default('high'),
  }).default({}),
});
export const ModelScopeSchema = z.enum(['codex', 'gemini', 'claude', 'cyberPolicy', 'fallback']);
export type ModelScope = z.infer<typeof ModelScopeSchema>;

export const ModelChoiceSchema = z.object({
  adapter: ProductionEngineKindSchema,
  model: z.string().min(1).optional(),
  effort: EffortSchema.optional(),
});
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;
/** Which engine takes over a task that Codex refused with `cyber_policy`. `false` leaves the task failed. */
const CyberPolicyChoiceSchema = z.union([z.literal(false), ModelChoiceSchema]);
export const CyberPolicySchema = CyberPolicyChoiceSchema.default({ adapter: 'agy-acp', model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
/** Which engine a member moves to when its own runs out of quota or out of reach. `false` waits for the user. */
export const FallbackSchema = CyberPolicyChoiceSchema.default({ adapter: 'agy-acp', model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
/** The models in effect for each engine, as the interfaces show them. */
export const ProfilesSchema = z.object({
  codex: ModelChoiceSchema, gemini: ModelChoiceSchema, claude: ModelChoiceSchema, cyberPolicy: CyberPolicyChoiceSchema,
  fallback: CyberPolicyChoiceSchema,
} satisfies Record<ModelScope, z.ZodTypeAny>);
export type Profiles = z.infer<typeof ProfilesSchema>;
export const MembersSchema = ModelChoiceSchema.partial().extend({
  resource:z.string().optional(),resources:z.array(z.string()).optional(),resourceType:z.enum(['npu','gpu']).optional(),
  count:z.number().int().positive().optional(),access:z.enum(['exclusive','shared']).optional(),
  id: z.string().trim().min(1).optional(), text: z.string().trim().min(1).optional(), repoWrite: z.boolean().optional(),
})
  .strict().refine(m => (m.id || m.adapter || m.model) && (!m.effort || m.adapter || m.model)).array().nonempty();

export const RuntimeConfigSchema = z.object({
  concurrency: ConcurrencyConfigSchema.default({}),
  maxResidentProcesses: z.number().int().positive().default(16),
  idleHibernateSec: z.number().int().positive().default(300),
  engineQuietSec: z.number().int().positive().max(86400).optional(),
  toolQuietSec: z.number().int().positive().max(86400).optional(),
  jobQuietSec: z.number().int().positive().max(86400).optional(),
  // Written by earlier releases. Every workspace works like `yolo` now, so a file that asks for approvals must not
  // open as if it had not.
  defaultPermissionMode: z.literal('yolo', { errorMap: () => ({
    message: '审批模式已移除，请删除 runtime.defaultPermissionMode 后重试',
  }) }).optional(),
}).strict();

export const KnowledgeConfigSchema=z.object({
  autoCapture:z.boolean().default(true),
  includeFailures:z.boolean().default(true),
  autoPublish:z.boolean().default(false),
  maxEntriesPerGoal:z.number().int().min(1).max(20).default(5),
}).strict();
export type KnowledgeConfig=z.output<typeof KnowledgeConfigSchema>;

export const AgoraConfigInputSchema = z.object({
  version: z.literal(1).default(1),
  runtime: RuntimeConfigSchema.default({}),
  knowledge: KnowledgeConfigSchema.default({}),
  engines: EnginesSchema.default({}),
  chief: ModelChoiceSchema.default({ adapter: 'agy-acp' }),
  defaults: z
    .object({
      worker: z
        .record(z.string(), ModelChoiceSchema)
        .default({
          default: { adapter: 'codex-app-server' },
        }),
      cyberPolicy: CyberPolicySchema,
      fallback: FallbackSchema,
    })
    .default({}),
});

export type AgoraConfigInput = z.input<typeof AgoraConfigInputSchema>;

export type ResolvedAgoraConfig = z.output<typeof AgoraConfigInputSchema>;

export function parseAgoraConfig(input: unknown): ResolvedAgoraConfig {
  return AgoraConfigInputSchema.parse(input ?? {});
}
