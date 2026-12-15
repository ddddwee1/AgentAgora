import { conflict, invalid, fail, fields } from '../support.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type CommonsPublishIntent, type CommonsSyncResult, type KnowledgeEntry, type LocalPolicyDocument,
  LocalPolicyDocumentSchema, type SkillManifest, type ToolDescriptor, type ToolManifest,
  type ToolPermissions, type ToolRevocationTombstone, ToolRevocationTombstoneSchema,
} from '@agora/protocol';
import YAML from 'yaml';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError, EntityNotFoundError } from '../errors.js';
import { computeSnapshotHash, parseKnowledgeMarkdown, serializeKnowledgeMarkdown } from './knowledge-markdown.js';
import {
  assertSafeAssetName, assertSafeAssetVersion, computeDirectorySnapshotHash, copyDirectoryImmutable,
  parseSkillSnapshotDir, parseToolSnapshotDir,
} from './tool-snapshot.js';
import { enable, policyEntry, reconcileAssets, versionDirectories } from './asset-policy.js';
import { KnowledgeIndex } from './knowledge-index.js';
import { gitCommands, propagateTombstoneToGit, type TombstonePropagationStatus } from './propagation.js';
export type { TombstonePropagationStatus } from './propagation.js';

export type CommonsCrashPoint = 'after_rename_before_commit';

export class SimulatedCommonsCrashError extends Error {
  constructor(readonly crashPoint: CommonsCrashPoint) {
    super(`Simulated Commons crash at "${crashPoint}"`);
    this.name = 'SimulatedCommonsCrashError';
  }
}

export interface CommonsCoordinatorOptions {
  readonly commonsDir: string;
  readonly stateDbPath?: string;
  readonly localPolicyPath?: string;
  readonly gitRemote?: string;
  readonly clock?: Clock;
}

export interface CommonsStatusSnapshot {
  readonly commonsDir: string;
  readonly stateDbPath: string;
  readonly localPolicyPath: string;
  readonly totalEntries: number;
  readonly verifiedEntries: number;
  readonly divergedGroups: number;
  readonly totalTools: number;
  readonly enabledTools: number;
  readonly pendingEnableTools: number;
  readonly totalSkills: number;
  readonly enabledSkills: number;
  readonly activeTombstones: number;
  readonly pendingPublishIntents: number;
  readonly publishedVersions: number;
}

const DEFAULT_GITIGNORE = `# AgentAgora L2 Commons derived local artifacts (NEVER commit to Git!)
_index.md
index.sqlite
index.sqlite-wal
index.sqlite-shm
.staging/
`;

const DEFAULT_TAXONOMY = {
  version: 1,
  kinds: ['finding', 'pattern', 'playbook', 'decision', 'concept'],
  domains: ['architecture', 'runtime', 'security', 'testing', 'operations'],
};

type Kind = 'tool' | 'skill';
interface PublishOptions {
  readonly expectedSourceHash?: string;
  readonly publishedBy: string;
  readonly sourceWorkspaceId?: string;
  readonly idempotencyKey?: string;
  readonly crashPoint?: CommonsCrashPoint;
}
interface DirectoryPublish extends PublishOptions {
  readonly sourceSnapshotDir: string;
}
interface Published<M> {
  readonly publishIntent: CommonsPublishIntent;
  readonly manifest: M;
  readonly targetDir: string;
  readonly snapshotHash: string;
}
interface Revocation extends Readonly<Pick<ToolRevocationTombstone, 'name' | 'version' | 'revokedBy' | 'reason'>> {
  readonly remote?: string;
  readonly branch?: string;
}

export class CommonsCoordinator extends KnowledgeIndex {
  readonly commonsDir: string;
  readonly knowledgeDir: string;
  readonly toolsDir: string;
  readonly toolsTombstoneDir: string;
  readonly skillsDir: string;
  readonly skillsTombstoneDir: string;
  readonly stagingDir: string;
  readonly stateDbPath: string;
  readonly localPolicyPath: string;
  readonly indexDbPath: string;
  readonly indexMdPath: string;
  private readonly gitRemote: string;
  private readonly clock: Clock;
  private readonly stateDb: DatabaseSync;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: CommonsCoordinatorOptions) {
    super();
    this.commonsDir = resolve(options.commonsDir);
    this.knowledgeDir = join(this.commonsDir, 'knowledge');
    this.toolsDir = join(this.commonsDir, 'tools');
    this.toolsTombstoneDir = join(this.toolsDir, '_tombstones');
    this.skillsDir = join(this.commonsDir, 'skills');
    this.skillsTombstoneDir = join(this.skillsDir, '_tombstones');
    this.stagingDir = join(this.commonsDir, '.staging');
    this.stateDbPath = options.stateDbPath
      ? resolve(options.stateDbPath)
      : join(dirname(this.commonsDir), 'commons-state.sqlite');
    this.localPolicyPath = options.localPolicyPath
      ? resolve(options.localPolicyPath)
      : join(dirname(this.commonsDir), 'local-policy.json');
    this.indexDbPath = join(this.commonsDir, 'index.sqlite');
    this.indexMdPath = join(this.commonsDir, '_index.md');
    this.gitRemote = options.gitRemote?.trim() ?? '';
    this.clock = options.clock ?? SystemClock;

    this.ensureDirectoryLayout();
    mkdirSync(dirname(this.stateDbPath), { recursive: true });
    mkdirSync(dirname(this.localPolicyPath), { recursive: true });
    this.stateDb = new DatabaseSync(this.stateDbPath);
    this.stateDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.initStateSchema();
    this.recoverPendingPublishes();
    this.reconcileLocalPolicyWithCommons();
    this.rebuildDerivedIndex();
  }

  close(): void {
    this.stateDb.close();
  }

  protected ensureDirectoryLayout(): void {
    for (const dir of [this.knowledgeDir, this.toolsTombstoneDir, this.skillsTombstoneDir, this.stagingDir]) {
      mkdirSync(dir, { recursive: true });
    }
    const gitignorePath = join(this.commonsDir, '.gitignore');
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, DEFAULT_GITIGNORE, 'utf8');
    }
    const taxonomyPath = join(this.knowledgeDir, '_taxonomy.yaml');
    if (!existsSync(taxonomyPath)) {
      writeFileSync(taxonomyPath, YAML.stringify(DEFAULT_TAXONOMY), 'utf8');
    }
  }

  private initStateSchema(): void {
    this.stateDb.exec(`
      CREATE TABLE IF NOT EXISTS publish_intents (
        publish_id TEXT PRIMARY KEY,
        version_id TEXT NOT NULL,
        asset_type TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        staging_path TEXT NOT NULL,
        target_path TEXT NOT NULL,
        status TEXT NOT NULL,
        source_workspace_id TEXT,
        published_by TEXT,
        idempotency_key TEXT,
        source_snapshot_hash TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_intents_idempotency
        ON publish_intents(idempotency_key)
        WHERE idempotency_key IS NOT NULL AND status IN ('publishing', 'published');

      CREATE TABLE IF NOT EXISTS published_versions (
        version_id TEXT PRIMARY KEY,
        asset_type TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        target_path TEXT NOT NULL,
        published_by TEXT NOT NULL,
        source_workspace_id TEXT,
        created_at INTEGER NOT NULL
      );
    `);
  }

  /** Serializes all L2 Commons writes across concurrent workspaces within the Daemon. */
  private enqueueWrite<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.writeQueue.then(() => fn());
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Complete interrupted renames only when the target hash matches. Roll back other intents and remove staging files. */
  recoverPendingPublishes(): { readonly completed: string[]; readonly rolledBack: string[] } {
    const pending = this.listPublishIntents('publishing');
    const completed: string[] = [];
    const rolledBack: string[] = [];
    const now = this.clock.now();

    for (const intent of pending) {
      let targetMatches = false;
      if (existsSync(intent.targetPath)) {
        try {
          const isDir = statSync(intent.targetPath).isDirectory();
          const computed = isDir
            ? computeDirectorySnapshotHash(intent.targetPath)
            : computeSnapshotHash(readFileSync(intent.targetPath, 'utf8'));
          targetMatches = computed === intent.snapshotHash;
        } catch {
          targetMatches = false;
        }
      }

      if (targetMatches) {
        this.commitVersion(intent, now, true);
        const { assetType, targetPath } = intent;
        if ((assetType === 'tool' || assetType === 'skill') && existsSync(targetPath)) {
          try {
            const { manifest, snapshotHash } = assetType === 'tool' ? parseToolSnapshotDir(targetPath) : parseSkillSnapshotDir(targetPath);
            this.recordLocalPublishPolicy(assetType, manifest.name, manifest.version, snapshotHash,
              'permissions' in manifest ? manifest.permissions : undefined);
          } catch {
            // The next local policy scan retries malformed snapshots.
          }
        }
        completed.push(intent.publishId);
      } else {
        // Release `idempotency_key` upon confirmed pre-rename rollback so retrying the exact same command succeeds (S3)!
        this.stateDb
          .prepare(
            `UPDATE publish_intents
             SET status = 'rolled_back', idempotency_key = NULL, error_message = ?, updated_at = ?
             WHERE publish_id = ?`,
          )
          .run('Target file missing or hash mismatch on recovery', now, intent.publishId);
        rolledBack.push(intent.publishId);
      }

      if (existsSync(intent.stagingPath)) {
        rmSync(intent.stagingPath, { recursive: true, force: true });
      }
    }
    return { completed, rolledBack };
  }


  private replay(key?: string) {
    if (!key) return;
    let intent = this.findPublishIntentByIdempotencyKey(key);
    if (intent?.status === 'publishing') {
      this.recoverPendingPublishes();
      intent = this.findPublishIntentByIdempotencyKey(key);
    }
    if (intent?.status === 'published' && existsSync(intent.targetPath)) return intent;
  }

  private previous(kind: string, id: string) {
    const row = this.stateDb.prepare(`SELECT * FROM publish_intents WHERE asset_type = ? AND asset_id = ?
      AND status = 'published' ORDER BY created_at DESC LIMIT 1`).get(kind, id);
    return row ? this.mapPublishIntentRow(row) : null;
  }

  private published(kind: string, id: string) {
    return this.stateDb.prepare('SELECT 1 FROM published_versions WHERE asset_type = ? AND asset_id = ?').get(kind, id);
  }

  // Intent must be durable before rename. Recovery verifies the target hash before committing a pending version.
  private commitSnapshot(input: PublishOptions, kind: string, assetId: string, publishId: string, versionId: string,
    sourceHash: string, hash: string, staging: string, target: string, now: number) {
    const { sourceWorkspaceId = null, publishedBy, idempotencyKey = null } = input;
    this.stateDb.prepare(`INSERT INTO publish_intents (
      publish_id, version_id, asset_type, asset_id, snapshot_hash, staging_path, target_path,
      status, source_workspace_id, published_by, idempotency_key, source_snapshot_hash, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'publishing', ?, ?, ?, ?, NULL, ?, ?)`)
      .run(publishId, versionId, kind, assetId, hash, staging, target, sourceWorkspaceId,
        publishedBy, idempotencyKey, sourceHash, now, now);
    renameSync(staging, target);
    if (input.crashPoint === 'after_rename_before_commit') throw new SimulatedCommonsCrashError(input.crashPoint);
    this.commitVersion({ publishId, versionId, assetType: kind, assetId, snapshotHash: hash, targetPath: target,
      publishedBy, sourceWorkspaceId }, this.clock.now(), false);
  }

  private commitVersion(intent: Pick<CommonsPublishIntent, 'publishId' | 'versionId' | 'assetId' | 'snapshotHash' |
    'targetPath' | 'publishedBy' | 'sourceWorkspaceId'> & { assetType: string }, now: number, recovering: boolean) {
    const { publishId, versionId, assetType, assetId, snapshotHash, targetPath, publishedBy, sourceWorkspaceId } = intent;
    this.stateDb.prepare("UPDATE publish_intents SET status = 'published', updated_at = ? WHERE publish_id = ?")
      .run(now, publishId);
    const conflict = recovering ? 'IGNORE' : 'REPLACE';
    this.stateDb.prepare(`INSERT OR ${conflict} INTO published_versions (
      version_id, asset_type, asset_id, snapshot_hash, target_path, published_by, source_workspace_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(versionId, assetType, assetId, snapshotHash, targetPath, publishedBy ?? 'recovered', sourceWorkspaceId ?? null, now);
  }

  publishKnowledgeSnapshot(input: PublishOptions & {
    readonly markdownContent: string;
    readonly forceL2Metadata?: {
      readonly reviewedBy?: string;
      readonly supersedes?: readonly string[];
    };
  }): Promise<{
    readonly publishIntent: CommonsPublishIntent;
    readonly entry: KnowledgeEntry;
    readonly filePath: string;
    readonly snapshotHash: string;
  }> {
    return this.enqueueWrite(() => {
      const parsed = parseKnowledgeMarkdown(input.markdownContent);
      if (input.expectedSourceHash && parsed.snapshotHash !== input.expectedSourceHash) conflict('SNAPSHOT_HASH_MISMATCH',
        `Candidate snapshot hash "${parsed.snapshotHash}" does not match pinned hash "${input.expectedSourceHash}"`);

      const safeId = parsed.entry.id.replace(/[^a-zA-Z0-9._-]/g, '');
      if (!safeId || safeId !== parsed.entry.id)
        invalid('INVALID_KNOWLEDGE_ID', `Invalid knowledge entry id "${parsed.entry.id}"`);

      const replay = this.replay(input.idempotencyKey);
      if (replay) {
        const { entry } = parseKnowledgeMarkdown(readFileSync(replay.targetPath, 'utf8'));
        return { publishIntent: replay, entry, filePath: replay.targetPath, snapshotHash: replay.snapshotHash };
      }

      const targetPath = join(this.knowledgeDir, `${safeId}.md`);
      // 0b. Immutability guard (Rev 2.3 §6.1 / R4): NEVER overwrite an already-published entry ID with different content!
      if (existsSync(targetPath) || this.published('knowledge', safeId)) {
        const existingDoc = existsSync(targetPath)
          ? parseKnowledgeMarkdown(readFileSync(targetPath, 'utf8'))
          : null;
        const mappedPrior = this.previous('knowledge', safeId);
        const sameSourceHash = mappedPrior?.sourceSnapshotHash === parsed.snapshotHash;
        const sameContent =
          existingDoc !== null &&
          existingDoc.body.trim() === parsed.body.trim() &&
          existingDoc.entry.title === parsed.entry.title &&
          existingDoc.entry.kind === parsed.entry.kind;
        if (mappedPrior && existingDoc && (sameSourceHash || (!input.idempotencyKey && sameContent))) {
          return {
            publishIntent: mappedPrior,
            entry: existingDoc.entry,
            filePath: targetPath,
            snapshotHash: mappedPrior.snapshotHash,
          };
        }
        conflict('KNOWLEDGE_ID_CONFLICT',
          `Knowledge entry ID "${safeId}" is already published with different content; publish a new ID with "supersedes: ['${safeId}']" instead of overwriting`);
      }

      const now = this.clock.now();
      const finalEntry: KnowledgeEntry = {
        ...parsed.entry,
        scope: 'global',
        status: parsed.entry.status === 'deprecated' ? 'deprecated' : 'verified',
        reviewedBy: input.forceL2Metadata?.reviewedBy ?? input.publishedBy,
        supersedes: input.forceL2Metadata?.supersedes
          ? [...new Set([...parsed.entry.supersedes, ...input.forceL2Metadata.supersedes])]
          : parsed.entry.supersedes,
        updatedAt: new Date(now).toISOString(),
      };
      const finalMarkdown = serializeKnowledgeMarkdown(finalEntry, parsed.body);
      const finalHash = computeSnapshotHash(finalMarkdown);

      const publishId = `pub-${randomUUID().slice(0, 10)}`;
      const versionId = `kbv-${safeId}-${finalHash.slice(0, 10)}`;
      const stagingPath = join(this.stagingDir, `${publishId}.md`);

      this.ensureDirectoryLayout();

      // 1. Write & verify staging file hash BEFORE persisting publish intent
      writeFileSync(stagingPath, finalMarkdown, 'utf8');
      const verifiedStagingHash = computeSnapshotHash(readFileSync(stagingPath, 'utf8'));
      if (verifiedStagingHash !== finalHash) {
        rmSync(stagingPath, { force: true });
        throw new AgoraCoreError('STAGING_VERIFY_FAILED', 500, 'Staged knowledge file hash mismatch');
      }

      this.commitSnapshot(input, 'knowledge', finalEntry.id, publishId, versionId,
        parsed.snapshotHash, finalHash, stagingPath, targetPath, now);
      this.rebuildDerivedIndex();
      return { publishIntent: this.getPublishIntent(publishId)!, entry: finalEntry, filePath: targetPath, snapshotHash: finalHash };
    });
  }

  listPublishIntents(status?: CommonsPublishIntent['status']): CommonsPublishIntent[] {
    const sql = status
      ? `SELECT * FROM publish_intents WHERE status = ? ORDER BY created_at ASC`
      : `SELECT * FROM publish_intents ORDER BY created_at ASC`;
    const rows = (status ? this.stateDb.prepare(sql).all(status) : this.stateDb.prepare(sql).all()) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapPublishIntentRow(r));
  }

  getPublishIntent(publishId: string): CommonsPublishIntent | null {
    const row = this.stateDb.prepare(`SELECT * FROM publish_intents WHERE publish_id = ?`).get(publishId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapPublishIntentRow(row) : null;
  }

  findPublishIntentByIdempotencyKey(idempotencyKey: string): CommonsPublishIntent | null {
    const row = this.stateDb
      .prepare(`SELECT * FROM publish_intents WHERE idempotency_key = ? LIMIT 1`)
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.mapPublishIntentRow(row) : null;
  }

  getStatus(): CommonsStatusSnapshot {
    const all = this.searchKnowledge('', { includeSuperseded: true, limit: 100_000 });
    const verified = all.filter((e) => e.effectiveStatus === 'verified').length;
    const divergences = this.listDivergences().length;
    const pendingPublishIntents = this.listPublishIntents('publishing').length;
    const versionRow = this.stateDb.prepare(`SELECT COUNT(*) AS cnt FROM published_versions`).get() as { cnt: number };
    const tools = this.listL2Tools();
    const skills = this.listL2Skills();
    const tombstones = [...this.listTombstones('tool'), ...this.listTombstones('skill')];
    return {
      commonsDir: this.commonsDir,
      stateDbPath: this.stateDbPath,
      localPolicyPath: this.localPolicyPath,
      totalEntries: all.length,
      verifiedEntries: verified,
      divergedGroups: divergences,
      totalTools: tools.length,
      enabledTools: tools.filter((t) => t.enabled).length,
      pendingEnableTools: tools.filter((t) => t.localPolicyState === 'pending_local_enable').length,
      totalSkills: skills.length,
      enabledSkills: skills.filter((s) => s.enabled).length,
      activeTombstones: tombstones.length,
      pendingPublishIntents,
      publishedVersions: Number(versionRow.cnt),
    };
  }

  // ---- Phase 4: Local Policy (`~/.agora/local-policy.json`), L2 Tools, Skills, Tombstones & Sync ----

  getLocalPolicy(): LocalPolicyDocument {
    try {
      const raw = JSON.parse(readFileSync(this.localPolicyPath, 'utf8'));
      return LocalPolicyDocumentSchema.parse(raw);
    } catch {
      return LocalPolicyDocumentSchema.parse({});
    }
  }

  private saveLocalPolicyAtomic(doc: LocalPolicyDocument): LocalPolicyDocument {
    const parsed = LocalPolicyDocumentSchema.parse(doc);
    mkdirSync(dirname(this.localPolicyPath), { recursive: true });
    const tmpPath = `${this.localPolicyPath}.tmp-${randomUUID().slice(0, 8)}`;
    writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.localPolicyPath);
    return parsed;
  }

  updateLocalPolicySettings(patch: Readonly<Partial<Pick<LocalPolicyDocument,
    'autoEnableSyncedSafeTools' | 'maxFilesystemPermission' | 'allowNetwork'>>>): Promise<LocalPolicyDocument> {
    return this.enqueueWrite(() => {
      const policy = this.getLocalPolicy();
      const { autoEnableSyncedSafeTools = policy.autoEnableSyncedSafeTools,
        maxFilesystemPermission = policy.maxFilesystemPermission, allowNetwork = policy.allowNetwork } = patch;
      return this.saveLocalPolicyAtomic({ ...policy, autoEnableSyncedSafeTools, maxFilesystemPermission, allowNetwork });
    });
  }

  private tombstonePath(assetType: 'tool' | 'skill', name: string, version: string): string {
    const safeName = assertSafeAssetName(name, assetType);
    const safeVer = assertSafeAssetVersion(version);
    const dir = assetType === 'tool' ? this.toolsTombstoneDir : this.skillsTombstoneDir;
    return join(dir, `${safeName}__${safeVer}.json`);
  }

  listTombstones(assetType: 'tool' | 'skill'): ToolRevocationTombstone[] {
    const dir = assetType === 'tool' ? this.toolsTombstoneDir : this.skillsTombstoneDir;
    if (!existsSync(dir)) return [];
    const results: ToolRevocationTombstone[] = [];
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = ToolRevocationTombstoneSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
        results.push(parsed);
      } catch {
        // skip malformed tombstone
      }
    }
    return results;
  }

  getTombstone(assetType: 'tool' | 'skill', name: string, version: string): ToolRevocationTombstone | null {
    const path = this.tombstonePath(assetType, name, version);
    if (!existsSync(path)) return null;
    try {
      return ToolRevocationTombstoneSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    } catch {
      return null;
    }
  }

  private recordLocalPublishPolicy(
    assetType: 'tool' | 'skill',
    name: string,
    version: string,
    snapshotHash: string,
    permissions?: ToolPermissions,
  ): LocalPolicyDocument {
    const policy = this.getLocalPolicy();

    const bucket = assetType === 'tool' ? policy.tools : policy.skills;
    const entry = policyEntry(bucket[name]);
    const updatedAt = new Date(this.clock.now()).toISOString();
    const tomb = this.getTombstone(assetType, name, version);
    if (tomb || entry.locallyRevokedVersions.includes(version)) {
      entry.versions[version] = {
        version, snapshotHash, ...(permissions ? { permissions } : {}), updatedAt,
        state: tomb ? 'revoked_global' : 'revoked_local', permissionUpgrade: false,
        revocationReason: tomb?.reason ?? entry.versions[version]?.revocationReason ?? 'Locally revoked',
      };
    } else enable(entry, version, snapshotHash, updatedAt, permissions);
    bucket[name] = entry;
    return this.saveLocalPolicyAtomic(policy);
  }

  reconcileLocalPolicyWithCommons(): {
    readonly toolsDiscovered: number;
    readonly skillsDiscovered: number;
    readonly pendingLocalEnablement: string[];
    readonly revokedByTombstone: string[];
  } {
    this.ensureDirectoryLayout();
    const policy = this.getLocalPolicy();
    const nowIso = new Date(this.clock.now()).toISOString();
    const pendingLocalEnablement: string[] = [];
    const revokedByTombstone: string[] = [];

    const scan = (kind: Kind, root: string) => reconcileAssets(kind, root, policy, nowIso,
      this.listTombstones(kind), pendingLocalEnablement, revokedByTombstone);
    const toolsDiscovered = scan('tool', this.toolsDir);
    const skillsDiscovered = scan('skill', this.skillsDir);
    this.saveLocalPolicyAtomic(policy);
    return { toolsDiscovered, skillsDiscovered, pendingLocalEnablement, revokedByTombstone };
  }

  publishToolSnapshot(input: DirectoryPublish): Promise<Published<ToolManifest>> {
    return this.publishDirectory('tool', input, parseToolSnapshotDir);
  }

  publishSkillSnapshot(input: DirectoryPublish): Promise<Published<SkillManifest>> {
    return this.publishDirectory('skill', input, parseSkillSnapshotDir);
  }

  private publishDirectory<M extends ToolManifest | SkillManifest>(kind: Kind, input: DirectoryPublish,
    parse: (path: string) => { manifest: M; snapshotHash: string; snapshotDir: string }): Promise<Published<M>> {
    return this.enqueueWrite(() => {
      const tool = kind === 'tool';
      const label = tool ? 'Tool' : 'Skill';
      const root = tool ? this.toolsDir : this.skillsDir;
      const parsed = parse(input.sourceSnapshotDir);
      if (input.expectedSourceHash && parsed.snapshotHash !== input.expectedSourceHash) conflict('SNAPSHOT_HASH_MISMATCH',
        `${label} candidate snapshot hash "${parsed.snapshotHash}" does not match pinned hash "${input.expectedSourceHash}"`);
      const name = assertSafeAssetName(parsed.manifest.name, kind);
      const version = assertSafeAssetVersion(parsed.manifest.version);
      const id = name + '@' + version;
      if (this.getTombstone(kind, name, version)) {
        const extra = tool ? ' and cannot be republished' : '';
        conflict(kind.toUpperCase() + '_VERSION_REVOKED',
          `${label} version "${id}" has been globally revoked${extra}; bump version instead`);
      }
      const replay = this.replay(input.idempotencyKey);
      if (replay) return {
        publishIntent: replay, manifest: parse(replay.targetPath).manifest,
        targetDir: replay.targetPath, snapshotHash: replay.snapshotHash,
      };
      const targetDir = join(root, name, version);
      if (existsSync(targetDir) || (tool && this.published(kind, id))) {
        const old = existsSync(targetDir) ? parse(targetDir) : null;
        const prior = this.previous(kind, id);
        if (prior && old && (prior.sourceSnapshotHash === parsed.snapshotHash || old.snapshotHash === parsed.snapshotHash)) {
          return { publishIntent: prior, manifest: old.manifest, targetDir, snapshotHash: tool ? prior.snapshotHash : old.snapshotHash };
        }
        conflict(kind.toUpperCase() + '_VERSION_CONFLICT',
          `${label} "${id}" is already published with different content; bump version instead${tool ? ' of overwriting' : ''}`);
      }
      const now = this.clock.now();
      const publishId = `pub-${kind}-${randomUUID().slice(0, 10)}`;
      const versionId = `${kind}v-${name}-${version}-${parsed.snapshotHash.slice(0, 10)}`;
      const stage = join(this.stagingDir, publishId);
      this.ensureDirectoryLayout();
      mkdirSync(join(root, name), { recursive: true });
      copyDirectoryImmutable(parsed.snapshotDir, stage);
      const manifest = { ...parsed.manifest, scope: 'global' as const };
      delete manifest.snapshotHash;
      const write = () => writeFileSync(join(stage, kind + '.yaml'), YAML.stringify(manifest, { sortMapEntries: true }), 'utf8');
      write();
      const snapshotHash = computeDirectorySnapshotHash(stage);
      manifest.snapshotHash = snapshotHash;
      write();
      if (tool && computeDirectorySnapshotHash(stage) !== snapshotHash) {
        rmSync(stage, { recursive: true, force: true });
        throw new AgoraCoreError('STAGING_VERIFY_FAILED', 500, 'Staged tool snapshot directory hash mismatch');
      }
      this.commitSnapshot(input, kind, id, publishId, versionId, parsed.snapshotHash, snapshotHash, stage, targetDir, now);
      this.recordLocalPublishPolicy(kind, name, version, snapshotHash, 'permissions' in manifest ? manifest.permissions : undefined);
      return { publishIntent: this.getPublishIntent(publishId)!, manifest, targetDir, snapshotHash };
    });
  }


  private catalog<T extends { manifest: { name: string; version: string } }, R>(kind: Kind,
    options: { name?: string; onlyEnabled?: boolean } | undefined, parse: (path: string) => T,
    describe: (snapshot: T, state: {
      enabled: boolean; localPolicyState: NonNullable<ToolDescriptor['localPolicyState']>;
    }, revoked: boolean) => R) {
    const root = kind === 'tool' ? this.toolsDir : this.skillsDir;
    const results: R[] = [];
    if (!existsSync(root)) return results;
    const policy = this.getLocalPolicy();
    const entries = kind === 'tool' ? policy.tools : policy.skills;
    for (const dir of versionDirectories(root, options?.name)) {
      try {
        const item = parse(dir);
        const { name, version } = item.manifest;
        const entry = entries[name];
        const tomb = this.getTombstone(kind, name, version);
        const localPolicyState = tomb ? 'revoked_global' : entry?.versions[version]?.state ?? 'pending_local_enable';
        const enabled = !tomb && localPolicyState === 'enabled' && entry?.enabledVersion === version;
        if (enabled || !options?.onlyEnabled) results.push(describe(item, { localPolicyState, enabled }, !!tomb));
      } catch {
        // Skip only the malformed snapshot.
      }
    }
    return results;
  }

  listL2Tools(options?: { readonly name?: string; readonly onlyEnabled?: boolean }): ToolDescriptor[] {
    return this.catalog('tool', options, parseToolSnapshotDir, ({ manifest, snapshotDir, snapshotHash }, state, revoked) => {
      const { name, version, summary, runtime, entry, testEntry, inputSchema, permissions, timeoutSec, author } = manifest;
      return { name, version, layer: 'L2', scope: 'global', summary, runtime, entry, testEntry, inputSchema,
        permissions, timeoutSec, author, snapshotHash, snapshotDir, status: revoked ? 'revoked' : 'published', ...state };
    });
  }

  listL2Skills(options?: { readonly name?: string; readonly onlyEnabled?: boolean }): Array<{
    readonly manifest: SkillManifest;
    readonly skillMarkdown: string;
    readonly snapshotHash: string;
    readonly snapshotDir: string;
    readonly localPolicyState: string;
    readonly enabled: boolean;
  }> {
    return this.catalog('skill', options, parseSkillSnapshotDir, (parsed, state) => {
      const { manifest, skillMarkdown, snapshotHash, snapshotDir } = parsed;
      return { manifest, skillMarkdown, snapshotHash, snapshotDir, ...state };
    });
  }

  resolveL2Tool(name: string, version?: string): ToolDescriptor | null {
    const policy = this.getLocalPolicy();
    const entry = policy.tools[name];
    const targetVer = version ?? entry?.enabledVersion ?? undefined;
    if (!targetVer) return null;
    const matched = this.listL2Tools({ name }).find((t) => t.version === targetVer);
    return matched ?? null;
  }

  enableLocalTool(name: string, version: string) {
    return this.enableLocal('tool', name, version);
  }

  enableLocalSkill(name: string, version: string) {
    return this.enableLocal('skill', name, version);
  }

  private enableLocal(kind: Kind, name: string, version: string) {
    return this.enqueueWrite(() => {
      name = assertSafeAssetName(name, kind);
      version = assertSafeAssetVersion(version);
      const tool = kind === 'tool';
      const target = join(tool ? this.toolsDir : this.skillsDir, name, version);
      const id = name + '@' + version;
      if (!existsSync(target)) throw new EntityNotFoundError(tool ? 'L2Tool' : 'L2Skill', id);
      const tomb = this.getTombstone(kind, name, version);
      if (tomb) {
        if (!tool) throw new AgoraCoreError('SKILL_VERSION_REVOKED', 403, `Skill "${id}" is globally revoked`);
        fail('TOOL_VERSION_REVOKED', 403, `Tool "${id}" is globally revoked (${tomb.reason}) and cannot be enabled`);
      }
      const { manifest, snapshotHash } = tool ? parseToolSnapshotDir(target) : parseSkillSnapshotDir(target);
      const policy = this.getLocalPolicy();
      const bucket = tool ? policy.tools : policy.skills;
      const entry = policyEntry(bucket[name]);
      entry.locallyRevokedVersions = entry.locallyRevokedVersions.filter(v => v !== version);
      enable(entry, version, snapshotHash, new Date(this.clock.now()).toISOString(),
        'permissions' in manifest ? manifest.permissions : undefined);
      bucket[name] = entry;
      return this.saveLocalPolicyAtomic(policy);
    });
  }

  rollbackLocalTool(name: string): Promise<{ readonly policy: LocalPolicyDocument; readonly enabledVersion: string }> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(name, 'tool');
      const policy = this.getLocalPolicy();
      const entry = policy.tools[safeName];
      const prevVer = entry?.previousEnabledVersion;
      if (!entry || !prevVer)
        conflict('NO_ROLLBACK_VERSION', `Tool "${safeName}" has no previous usable version for rollback`);
      const tomb = this.getTombstone('tool', safeName, prevVer);
      if (tomb || entry.locallyRevokedVersions.includes(prevVer))
        conflict('ROLLBACK_TARGET_REVOKED', `Previous version "${safeName}@${prevVer}" is revoked and cannot be rolled back to`);
      const targetDir = join(this.toolsDir, safeName, prevVer);
      if (!existsSync(targetDir)) {
        throw new EntityNotFoundError('L2Tool', `${safeName}@${prevVer}`);
      }
      const parsed = parseToolSnapshotDir(targetDir);
      const nowIso = new Date(this.clock.now()).toISOString();
      entry.previousEnabledVersion = null;
      enable(entry, prevVer, parsed.snapshotHash, nowIso, parsed.manifest.permissions);
      return { policy: this.saveLocalPolicyAtomic(policy), enabledVersion: prevVer };
    });
  }

  /** Local-only revocation: updates `~/.agora/local-policy.json` immediately without touching Git-tracked commons. */
  revokeLocalTool(name: string, version: string, reason = 'Locally revoked') {
    return this.revokeLocal('tool', name, version, reason);
  }

  revokeLocalSkill(name: string, version: string, reason = 'Locally revoked') {
    return this.revokeLocal('skill', name, version, reason);
  }

  private revokeLocal(kind: Kind, name: string, version: string, reason: string) {
    return this.enqueueWrite(() => {
      name = assertSafeAssetName(name, kind);
      version = assertSafeAssetVersion(version);
      const policy = this.getLocalPolicy();
      const bucket = kind === 'tool' ? policy.tools : policy.skills;
      const entry = policyEntry(bucket[name]);
      entry.locallyRevokedVersions = [...new Set([...entry.locallyRevokedVersions, version])];
      const previous = entry.versions[version];
      entry.versions[version] = {
        version, snapshotHash: previous?.snapshotHash ?? 'unknown',
        ...(kind === 'tool' && previous?.permissions ? { permissions: previous.permissions } : {}),
        state: 'revoked_local', permissionUpgrade: false, revocationReason: reason, updatedAt: new Date(this.clock.now()).toISOString(),
      };
      if (entry.enabledVersion === version) entry.enabledVersion = null;
      bucket[name] = entry;
      return this.saveLocalPolicyAtomic(policy);
    });
  }

  revokeGlobalTool(input: Revocation) {
    return this.revokeGlobal('tool', input);
  }

  revokeGlobalSkill(input: Revocation) {
    return this.revokeGlobal('skill', input);
  }

  private revokeGlobal(kind: Kind, input: Revocation): Promise<{
    readonly tombstone: ToolRevocationTombstone;
    readonly tombstonePath: string;
    readonly propagation: TombstonePropagationStatus;
  }> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(input.name, kind);
      const safeVer = assertSafeAssetVersion(input.version);
      this.ensureDirectoryLayout();
      const toolDir = join(kind === 'tool' ? this.toolsDir : this.skillsDir, safeName, safeVer);
      let snapshotHash: string | null = null;
      if (existsSync(toolDir)) {
        try {
          snapshotHash = computeDirectorySnapshotHash(toolDir);
        } catch {
          snapshotHash = null;
        }
      }
      const tombstone: ToolRevocationTombstone = ToolRevocationTombstoneSchema.parse({
        assetType: kind,
        name: safeName,
        version: safeVer,
        snapshotHash,
        revokedBy: input.revokedBy,
        reason: input.reason,
        revokedAt: new Date(this.clock.now()).toISOString(),
      });
      const dest = this.tombstonePath(kind, safeName, safeVer);
      const tmp = join(this.stagingDir, `tomb-${kind}-${randomUUID().slice(0, 8)}.json`);
      writeFileSync(tmp, `${JSON.stringify(tombstone, null, 2)}\n`, 'utf8');
      renameSync(tmp, dest);
      this.reconcileLocalPolicyWithCommons();

      const propagation = propagateTombstoneToGit(this.commonsDir, this.gitRemote, dest,
        `revoke(${kind}): ${safeName}@${safeVer} (${input.reason})`, input);
      return { tombstone, tombstonePath: dest, propagation };
    });
  }

  /** Fast-forward only. Reconcile revocations, local enablement and derived indexes even when the remote is unavailable. */
  sync(options?: { readonly remote?: string; readonly branch?: string }): Promise<CommonsSyncResult> {
    return this.enqueueWrite(() => {
      this.ensureDirectoryLayout();
      const configured = options?.remote?.trim() || this.gitRemote;
      let previousHead: string | null = null;
      let currentHead: string | null = null;
      let gitSynced = false;
      let gitError: string | null = null;
      if (existsSync(join(this.commonsDir, '.git'))) {
        const git = gitCommands(this.commonsDir);
        previousHead = git.probe('rev-parse', 'HEAD');
        currentHead = previousHead;
        const remote = git.remote(configured);
        if (remote) {
          try {
            const requested = options?.branch?.trim();
            const branch = requested || (previousHead ? git.branch() : '');
            const ref = branch && (requested || branch !== 'HEAD') ? [branch] : [];
            git.run(['fetch', '--no-tags', remote, ...ref]);
            git.run(['merge', '--ff-only', 'FETCH_HEAD']);
            currentHead = git.run(['rev-parse', 'HEAD']);
            gitSynced = true;
          } catch (error) {
            gitError = error instanceof Error ? error.message : String(error);
            git.probe('merge', '--abort');
            currentHead = git.probe('rev-parse', 'HEAD') ?? previousHead;
          }
        }
      } else if (configured) {
        gitError = `Commons directory "${this.commonsDir}" is not initialized as a Git repository`;
      }

      const policyRes = this.reconcileLocalPolicyWithCommons();
      const indexRes = this.rebuildDerivedIndex();

      return {
        synced: gitError === null,
        gitSynced,
        preservedPreviousVersion: gitError !== null,
        previousHead,
        currentHead,
        knowledgeEntries: indexRes.totalEntries,
        ...fields(policyRes, 'toolsDiscovered', 'skillsDiscovered', 'pendingLocalEnablement', 'revokedByTombstone'),
        ...(gitError ? { error: gitError } : {}),
      };
    });
  }

  private mapPublishIntentRow(r: Record<string, unknown>): CommonsPublishIntent {
    return {
      publishId: String(r.publish_id),
      versionId: String(r.version_id),
      assetType: String(r.asset_type) as CommonsPublishIntent['assetType'],
      assetId: String(r.asset_id),
      snapshotHash: String(r.snapshot_hash),
      stagingPath: String(r.staging_path),
      targetPath: String(r.target_path),
      status: String(r.status) as CommonsPublishIntent['status'],
      sourceWorkspaceId: r.source_workspace_id === null ? null : String(r.source_workspace_id),
      publishedBy: r.published_by === null ? null : String(r.published_by),
      idempotencyKey: r.idempotency_key === null || r.idempotency_key === undefined ? null : String(r.idempotency_key),
      sourceSnapshotHash:
        r.source_snapshot_hash === null || r.source_snapshot_hash === undefined ? null : String(r.source_snapshot_hash),
      errorMessage: r.error_message === null ? null : String(r.error_message),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
