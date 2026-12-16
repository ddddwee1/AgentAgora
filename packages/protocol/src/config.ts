import { z } from 'zod';
import { ProductionEngineKindSchema } from './adapter.js';
import { KbPromotionPolicySchema, ToolPromotionPolicySchema } from './commons.js';
import { IsolationModeSchema, PermissionModeSchema } from './identity.js';

export const ConcurrencyConfigSchema = z.object({
  chief: z.number().int().positive().default(1),
  pm: z.number().int().positive().default(2),
  worker: z.number().int().positive().default(4),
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
});
export const ModelScopeSchema = z.enum(['codex', 'gemini', 'chief', 'pm', 'worker']);
export type ModelScope = z.infer<typeof ModelScopeSchema>;

export const ModelChoiceSchema = z.object({
  adapter: ProductionEngineKindSchema,
  model: z.string().min(1).optional(),
  effort: EffortSchema.optional(),
});
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;
export const AgentTemplateConfigSchema = ModelChoiceSchema.extend({
  fallbacks: z.array(ModelChoiceSchema.extend({ model: z.string().min(1) })).optional(),
});
export type AgentTemplateConfig = z.infer<typeof AgentTemplateConfigSchema>;
export const InheritedWorkerTemplateSchema = z.object({}).strict();
export const ProjectWorkerConfigSchema = z.union([AgentTemplateConfigSchema, InheritedWorkerTemplateSchema]);
export type ProjectWorkerConfig = z.infer<typeof ProjectWorkerConfigSchema>;

export const WorkspaceTrustSchema = z.enum(['strict', 'trusted', 'autonomous']);
export type WorkspaceTrust = z.infer<typeof WorkspaceTrustSchema>;
export const ReviewModeSchema = z.enum(['auto', 'required']);
export type ReviewMode = z.infer<typeof ReviewModeSchema>;

export const CollaborationSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('direct') }).strict(),
  z.object({
    mode: z.enum(['peer', 'cross-review']),
    author: z.string().min(1),
    reviewer: z.string().min(1),
    rotateRoles: z.boolean().default(true),
  }).strict(),
]);

export const ProjectConfigSchema = z.object({
  review: ReviewModeSchema.optional(),
  collaboration: CollaborationSchema.optional(),
  rootDir: z.string().min(1).optional(),
  focusPaths: z.array(z.string().trim().min(1).max(512).refine(path =>
    !/[\x00-\x1f\\]|^[A-Za-z]:/.test(path) &&
    path.split('/').every(part => !!part && !['.', '..', '.git'].includes(part)),
    'Use paths relative to the repository root')).max(100).optional(),
  name: z.string().min(1).optional(),
  pm: AgentTemplateConfigSchema.nullable().optional(),
  worker: AgentTemplateConfigSchema.optional(),
  workers: z.record(z.string(), ProjectWorkerConfigSchema).optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

// A team change cannot change approval policy, filesystem isolation, or global storage.
const TeamAgentSchema = AgentTemplateConfigSchema.strict();
export const TeamPatchSchema = z.object({
  chief: TeamAgentSchema.optional(),
  projects: z.record(z.string(), ProjectConfigSchema.extend({
    pm: TeamAgentSchema.nullable().optional(),
    worker: TeamAgentSchema.optional(),
    workers: z.record(z.string(), TeamAgentSchema).optional(),
    removeWorkers: z.array(z.string().min(1)).optional(),
    replaceWorkers: z.boolean().optional(),
  }).strict()).default({}),
}).strict();

export const AgoraConfigInputSchema = z.object({
  version: z.literal(1).default(1),
  runtime: z
    .object({
      concurrency: ConcurrencyConfigSchema.default({ chief: 1, pm: 2, worker: 4 }),
      maxResidentProcesses: z.number().int().positive().default(10),
      maxPendingWaitGroups: z.number().int().positive().default(64),
      idleHibernateSec: z.number().int().positive().default(300),
      maxProjectHops: z.number().int().positive().default(6),
      maxCouncilHops: z.number().int().positive().default(4),
      defaultPermissionMode: PermissionModeSchema.default('yolo'),
      fileIsolationMode: IsolationModeSchema.default('write-sandboxed'),
    }).strict()
    .default({}),
  commons: z
    .object({
      dir: z.string().min(1).default('~/.agora/commons'),
      gitRemote: z.string().default(''),
      autoPullOnStart: z.boolean().default(true),
      kbPromotionPolicy: KbPromotionPolicySchema.default('chief-review'),
      toolPromotionPolicy: ToolPromotionPolicySchema.default('require-approval'),
    })
    .default({}),
  engines: EnginesSchema.default({}),
  chief: AgentTemplateConfigSchema.default({ adapter: 'agy-acp' }),
  defaults: z
    .object({
      pm: AgentTemplateConfigSchema.default({ adapter: 'agy-acp' }),
      worker: z
        .record(z.string(), AgentTemplateConfigSchema)
        .default({
          default: { adapter: 'codex-app-server' },
        }),
    })
    .default({}),
  projects: z.record(z.string(), ProjectConfigSchema).default({}),
});

export type AgoraConfigInput = z.input<typeof AgoraConfigInputSchema>;

export type ResolvedAgoraConfig = z.output<typeof AgoraConfigInputSchema>;

export function parseAgoraConfig(input: unknown, env: NodeJS.ProcessEnv = process.env): ResolvedAgoraConfig {
  const config = AgoraConfigInputSchema.parse(input ?? {});
  const dir = env.AGORA_COMMONS_DIR?.trim();
  if (dir) config.commons.dir = dir;
  return config;
}
