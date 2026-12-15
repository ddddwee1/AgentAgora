import { timestamps, nonempty, properties } from './shape.js';
import { z } from 'zod';

export const KnowledgeKindSchema = z.enum(['finding', 'pattern', 'playbook', 'decision', 'concept']);
export type KnowledgeKind = z.infer<typeof KnowledgeKindSchema>;

export const KnowledgeStatusSchema = z.enum(['draft', 'verified', 'deprecated', 'superseded', 'diverged']);
export type KnowledgeStatus = z.infer<typeof KnowledgeStatusSchema>;

export const KnowledgeEntrySchema = z.object({
  ...nonempty('id', 'title'),
  kind: KnowledgeKindSchema,
  scope: z.string().min(1),
  status: KnowledgeStatusSchema,
  ...properties(() => z.array(z.string().min(1)).default([]), 'supersedes', 'tags', 'links', 'evidence'),
  author: z.string().min(1),
  reviewedBy: z.string().min(1).nullable().optional(),
  updatedAt: z.string().min(1),
});
export type KnowledgeEntry = z.infer<typeof KnowledgeEntrySchema>;

export const ToolFilesystemPermissionSchema = z.enum(['none', 'read-only', 'workspace-write']);
export type ToolFilesystemPermission = z.infer<typeof ToolFilesystemPermissionSchema>;

export const ToolPermissionsSchema = z.object({
  filesystem: ToolFilesystemPermissionSchema,
  network: z.boolean(),
});
export type ToolPermissions = z.infer<typeof ToolPermissionsSchema>;

export const ToolManifestSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/),
  ...nonempty('version', 'scope', 'summary'),
  runtime: z.enum(['node', 'python3', 'bash', 'binary']),
  ...nonempty('entry', 'testEntry'),
  inputSchema: z.record(z.string(), z.unknown()),
  permissions: ToolPermissionsSchema,
  timeoutSec: z.number().int().positive().max(600).default(30),
  author: z.string().min(1),
  snapshotHash: z.string().min(1).optional(),
});
export type ToolManifest = z.infer<typeof ToolManifestSchema>;

export const KbPromotionPolicySchema = z.enum(['chief-review', 'require-approval']);
export type KbPromotionPolicy = z.infer<typeof KbPromotionPolicySchema>;

export const ToolPromotionPolicySchema = z.enum(['require-approval', 'auto-approve']);
export type ToolPromotionPolicy = z.infer<typeof ToolPromotionPolicySchema>;

/** Rev 2.3 safety floor: auto-approve is ONLY permitted for none/read-only filesystem AND no network. */
export function isToolEligibleForAutoApprove(permissions: ToolPermissions): boolean {
  return (permissions.filesystem === 'none' || permissions.filesystem === 'read-only') && permissions.network === false;
}

export const PromotionProposalSchema = z.object({
  ...nonempty('proposalId', 'workspaceId'),
  assetType: z.enum(['knowledge', 'tool', 'skill']),
  ...nonempty('assetId', 'sourceScope'),
  targetScope: z.enum(['workspace', 'global']),
  ...nonempty('snapshotHash', 'nominatedBy'),
  status: z.enum(['pending_chief', 'pending_human', 'publishing', 'published', 'rejected', 'revoked']),
  approvalId: z.string().min(1).nullable().optional(),
  reviewedBy: z.string().min(1).nullable().optional(),
  reviewNote: z.string().nullable().optional(),
  ...timestamps,
});
export type PromotionProposal = z.infer<typeof PromotionProposalSchema>;

export const CommonsPublishIntentSchema = z.object({
  ...nonempty('publishId', 'versionId'),
  assetType: z.enum(['knowledge', 'tool', 'skill']),
  ...nonempty('assetId', 'snapshotHash', 'stagingPath', 'targetPath'),
  status: z.enum(['publishing', 'published', 'rolled_back', 'failed']),
  sourceWorkspaceId: z.string().min(1).nullable().optional(),
  publishedBy: z.string().min(1).nullable().optional(),
  idempotencyKey: z.string().min(1).nullable().optional(),
  sourceSnapshotHash: z.string().min(1).nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  ...timestamps,
});
export type CommonsPublishIntent = z.infer<typeof CommonsPublishIntentSchema>;

export const KnowledgeDivergenceGroupSchema = z.object({
  supersededId: z.string().min(1),
  competingIds: z.array(z.string().min(1)),
  status: z.enum(['open', 'resolved']),
});
export type KnowledgeDivergenceGroup = z.infer<typeof KnowledgeDivergenceGroupSchema>;

export const KnowledgeSearchHitSchema = z.object({
  ...nonempty('id', 'title'),
  kind: KnowledgeKindSchema,
  scope: z.string().min(1),
  layer: z.enum(['L1', 'L1.5', 'L2']),
  status: KnowledgeStatusSchema,
  effectiveStatus: KnowledgeStatusSchema,
  ...properties(() => z.array(z.string()).default([]), 'tags', 'links', 'backlinks', 'supersedes', 'divergedWith'),
  author: z.string().min(1),
  reviewedBy: z.string().min(1).nullable().optional(),
  updatedAt: z.string().min(1),
  score: z.number().optional(),
  snippet: z.string().default(''),
  ...nonempty('filePath', 'snapshotHash'),
});
export type KnowledgeSearchHit = z.infer<typeof KnowledgeSearchHitSchema>;

export const ToolSelfTestReportSchema = z.object({
  passed: z.boolean(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  snapshotHash: z.string().min(1),
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  timedOut: z.boolean().default(false),
  testedAt: z.string().min(1),
});
export type ToolSelfTestReport = z.infer<typeof ToolSelfTestReportSchema>;

export const ToolRevocationTombstoneSchema = z.object({
  assetType: z.enum(['tool', 'skill']),
  ...nonempty('name', 'version'),
  snapshotHash: z.string().min(1).nullable().optional(),
  ...nonempty('revokedBy', 'reason', 'revokedAt'),
});
export type ToolRevocationTombstone = z.infer<typeof ToolRevocationTombstoneSchema>;

export const SkillManifestSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/),
  ...nonempty('version', 'scope', 'summary'),
  entry: z.string().min(1).default('SKILL.md'),
  author: z.string().min(1),
  snapshotHash: z.string().min(1).optional(),
});
export type SkillManifest = z.infer<typeof SkillManifestSchema>;

export const LocalAssetVersionStateSchema = z.enum([
  'enabled',
  'pending_local_enable',
  'disabled',
  'revoked_local',
  'revoked_global',
]);
export type LocalAssetVersionState = z.infer<typeof LocalAssetVersionStateSchema>;

export const LocalAssetVersionPolicySchema = z.object({
  ...nonempty('version', 'snapshotHash'),
  permissions: ToolPermissionsSchema.optional(),
  state: LocalAssetVersionStateSchema,
  permissionUpgrade: z.boolean().default(false),
  revocationReason: z.string().nullable().optional(),
  updatedAt: z.string().min(1),
});
export type LocalAssetVersionPolicy = z.infer<typeof LocalAssetVersionPolicySchema>;

export const LocalAssetPolicyEntrySchema = z.object({
  enabledVersion: z.string().min(1).nullable().default(null),
  previousEnabledVersion: z.string().min(1).nullable().default(null),
  approvedPermissions: ToolPermissionsSchema.optional(),
  locallyRevokedVersions: z.array(z.string().min(1)).default([]),
  versions: z.record(z.string(), LocalAssetVersionPolicySchema).default({}),
});
export type LocalAssetPolicyEntry = z.infer<typeof LocalAssetPolicyEntrySchema>;

export const LocalPolicyDocumentSchema = z.object({
  version: z.literal(1).default(1),
  autoEnableSyncedSafeTools: z.boolean().default(false),
  maxFilesystemPermission: ToolFilesystemPermissionSchema.default('workspace-write'),
  allowNetwork: z.boolean().default(true),
  tools: z.record(z.string(), LocalAssetPolicyEntrySchema).default({}),
  skills: z.record(z.string(), LocalAssetPolicyEntrySchema).default({}),
});
export type LocalPolicyDocument = z.infer<typeof LocalPolicyDocumentSchema>;

export const ToolDescriptorSchema = z.object({
  ...nonempty('name', 'version'),
  layer: z.enum(['L1', 'L1.5', 'L2']),
  ...nonempty('scope', 'summary'),
  runtime: ToolManifestSchema.shape.runtime,
  ...nonempty('entry', 'testEntry'),
  inputSchema: z.record(z.string(), z.unknown()),
  permissions: ToolPermissionsSchema,
  timeoutSec: z.number().int().positive(),
  ...nonempty('author', 'snapshotHash', 'snapshotDir', 'status'),
  localPolicyState: LocalAssetVersionStateSchema.nullable().optional(),
  enabled: z.boolean(),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

export const ToolRunResultSchema = z.object({
  executionId: z.string().min(1),
  ok: z.boolean(),
  ...nonempty('toolName', 'version'),
  layer: z.enum(['L1', 'L1.5', 'L2']),
  snapshotHash: z.string().min(1),
  effectivePermissions: ToolPermissionsSchema,
  exitCode: z.number().int().nullable(),
  output: z.unknown(),
  stderr: z.string().default(''),
  durationMs: z.number().int().nonnegative(),
  revokedWhileInFlight: z.boolean().default(false),
});
export type ToolRunResult = z.infer<typeof ToolRunResultSchema>;

export const CommonsSyncResultSchema = z.object({
  ...properties(() => z.boolean(), 'synced', 'gitSynced', 'preservedPreviousVersion'),
  previousHead: z.string().nullable(),
  currentHead: z.string().nullable(),
  ...properties(() => z.number().int().nonnegative(), 'knowledgeEntries', 'toolsDiscovered', 'skillsDiscovered'),
  pendingLocalEnablement: z.array(z.string()).default([]),
  revokedByTombstone: z.array(z.string()).default([]),
  error: z.string().nullable().optional(),
});
export type CommonsSyncResult = z.infer<typeof CommonsSyncResultSchema>;
