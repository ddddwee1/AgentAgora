import { z } from 'zod';
import { ProductionEngineKindSchema } from './adapter.js';

// The daemon reads this separate, machine-owned file. Team configuration and
// repository files cannot add a source or change the visibility of one.
export const LibraryIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const libraryAccess = z.array(z.object({
  workspace: z.string().min(1),
  projects: z.array(z.string().min(1)).optional(),
}).strict()).refine(rows => new Set(rows.map(row => row.workspace)).size === rows.length);
const knowledgeLimit = z.object({metric:z.string().min(1).max(48),op:z.enum(['<=','>=']),value:z.number().finite()}).strict();
const knowledgeCase = z.object({
  id: LibraryIdSchema,
  check: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}\.(py|sh)$/),
  resource: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,63}$/u),
  expects: z.record(z.string().min(1).max(100)).refine(env => Object.keys(env).length > 0),
  input: z.string().min(1).max(128).optional(),
  limit: knowledgeLimit.optional(),
  limits: z.array(knowledgeLimit).min(1).max(8).optional(),
}).strict();
export type KnowledgeCase = z.infer<typeof knowledgeCase>;
const knowledgeReviewer = z.union([
  ProductionEngineKindSchema,
  z.object({
    adapter: ProductionEngineKindSchema,
    model: z.string().min(1).max(128).optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  }).strict(),
]);
export type KnowledgeReviewer = z.infer<typeof knowledgeReviewer>;
const knowledgePolicy = z.object({
  workspace:z.string().min(1), project:z.string().min(1), capture:z.boolean().optional(),
  projectLibrary:LibraryIdSchema.optional(),
  imports:z.array(LibraryIdSchema).max(16).optional(),
  reviewers:z.array(knowledgeReviewer).min(1).max(4).optional(),
  cases:z.array(knowledgeCase).max(64).refine(cs=>new Set(cs.map(c=>c.id)).size===cs.length).optional(),
}).strict();
export type KnowledgePolicy = z.infer<typeof knowledgePolicy>;
export const LibraryRegistrySchema = z.object({
  defaults:z.object({capture:z.boolean().optional()}).strict().optional(),
  policies:z.array(knowledgePolicy).max(128).optional(),
  version: z.literal(1),
  sources: z.array(z.object({
    id: LibraryIdSchema,
    private:z.boolean().optional(),
    libraryUid:z.string().uuid().optional(),
    reader:LibraryIdSchema.optional(),
    offlineHours:z.union([z.number().positive().max(720),z.literal('permanent')]).optional(),
    name: z.string().min(1).max(80).regex(/^[^\p{C}]+$/u).optional(),
    origin: z.string().refine(value => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return value === url.origin && (url.protocol === 'https:' ||
        url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname));
    }),
    access: libraryAccess.optional(),
  }).strict()).max(16),
}).strict().refine(({sources,policies=[]}) =>
  new Set(sources.map(s => s.id)).size === sources.length &&
  sources.every(s=>!s.private || s.access?.every(a=>a.projects?.length)) &&
  policies.every(p=>!p.projectLibrary || sources.some(s=>s.private && s.id===p.projectLibrary &&
    s.access?.some(g=>g.workspace===p.workspace && g.projects?.includes(p.project))) &&
    (p.imports??[]).every(id=>sources.some(s=>s.id===id && !s.private))) &&
  new Set(policies.map(p=>JSON.stringify([p.workspace,p.project]))).size===policies.length);
export type LibraryMount = z.infer<typeof LibraryRegistrySchema>['sources'][number];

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
export const ModelScopeSchema = z.enum(['codex', 'gemini', 'claude', 'chief', 'pm', 'worker', 'cyberPolicy']);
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
/** The models in effect for each engine and role, as the interfaces show them. */
export const ProfilesSchema = z.object({
  codex: ModelChoiceSchema, gemini: ModelChoiceSchema, claude: ModelChoiceSchema,
  chief: ModelChoiceSchema, pm: ModelChoiceSchema, worker: ModelChoiceSchema, cyberPolicy: CyberPolicyChoiceSchema,
} satisfies Record<ModelScope, z.ZodTypeAny>);
export type Profiles = z.infer<typeof ProfilesSchema>;
export const MembersSchema = ModelChoiceSchema.partial().extend({
  id: z.string().trim().min(1).optional(), text: z.string().trim().min(1).optional(), repoWrite: z.boolean().optional(),
})
  .strict().refine(m => (m.id || m.adapter || m.model) && (!m.effort || m.adapter || m.model)).array().nonempty();
export const AgentTemplateConfigSchema = ModelChoiceSchema.extend({
  fallbacks: z.array(ModelChoiceSchema.extend({ model: z.string().min(1) })).optional(),
});
export type AgentTemplateConfig = z.infer<typeof AgentTemplateConfigSchema>;
export const InheritedWorkerTemplateSchema = z.object({}).strict();
export const ProjectWorkerConfigSchema = z.union([AgentTemplateConfigSchema, InheritedWorkerTemplateSchema]);
export type ProjectWorkerConfig = z.infer<typeof ProjectWorkerConfigSchema>;

export const ProjectConfigSchema = z.object({
  rootDir: z.string().min(1).optional(),
  focusPaths: z.array(z.string().trim().min(1).max(512).refine(path =>
    !/[\x00-\x1f\\]|^[A-Za-z]:/.test(path) &&
    path.split('/').every(part => !!part && !['.', '..', '.git'].includes(part)),
    'Use paths relative to the repository root')).max(100).optional(),
  name: z.string().min(1).optional(),
  pm: AgentTemplateConfigSchema.nullable().optional(),
  worker: AgentTemplateConfigSchema.optional(),
  workers: z.record(z.string(), ProjectWorkerConfigSchema).optional(),
}).strict();
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

// A team change cannot change approval policy, filesystem isolation, or global storage.
const TeamAgentSchema = AgentTemplateConfigSchema.strict();
export const TeamPatchSchema = z.object({
  chief: TeamAgentSchema.optional(),
  projects: z.record(z.string(), ProjectConfigSchema.extend({
    pm: TeamAgentSchema.nullable().optional(),
    worker: TeamAgentSchema.optional(),
    workers: z.record(z.string(), z.union([TeamAgentSchema,InheritedWorkerTemplateSchema])).optional(),
    removeWorkers: z.array(z.string().min(1)).optional(),
    replaceWorkers: z.boolean().optional(),
  }).strict()).default({}),
}).strict();

export const RuntimeConfigSchema = z.object({
  concurrency: ConcurrencyConfigSchema.default({}),
  maxResidentProcesses: z.number().int().positive().default(16),
  idleHibernateSec: z.number().int().positive().default(300),
  // Written by earlier releases. Every workspace works like `yolo` now, so a file that asks for approvals must not
  // open as if it had not.
  defaultPermissionMode: z.literal('yolo', { errorMap: () => ({
    message: '审批模式已移除，请删除 runtime.defaultPermissionMode 后重试',
  }) }).optional(),
}).strict();

export const AgoraConfigInputSchema = z.object({
  version: z.literal(1).default(1),
  runtime: RuntimeConfigSchema.default({}),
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
      cyberPolicy: CyberPolicySchema,
    })
    .default({}),
  projects: z.record(z.string(), ProjectConfigSchema).default({}),
});

export type AgoraConfigInput = z.input<typeof AgoraConfigInputSchema>;

export type ResolvedAgoraConfig = z.output<typeof AgoraConfigInputSchema>;

export function parseAgoraConfig(input: unknown): ResolvedAgoraConfig {
  return AgoraConfigInputSchema.parse(input ?? {});
}
