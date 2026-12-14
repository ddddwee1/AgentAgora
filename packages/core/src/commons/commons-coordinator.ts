import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type CommonsPublishIntent,
  type CommonsSyncResult,
  isToolEligibleForAutoApprove,
  type KnowledgeDivergenceGroup,
  type KnowledgeEntry,
  type KnowledgeKind,
  type KnowledgeSearchHit,
  type KnowledgeStatus,
  type LocalAssetPolicyEntry,
  type LocalPolicyDocument,
  LocalPolicyDocumentSchema,
  type SkillManifest,
  type ToolDescriptor,
  type ToolManifest,
  type ToolPermissions,
  type ToolRevocationTombstone,
  ToolRevocationTombstoneSchema,
} from '@agora/protocol';
import YAML from 'yaml';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError, EntityNotFoundError } from '../errors.js';
import {
  computeSnapshotHash,
  parseKnowledgeMarkdown,
  type ParsedKnowledgeDocument,
  serializeKnowledgeMarkdown,
} from './knowledge-markdown.js';
import {
  assertSafeAssetName,
  assertSafeAssetVersion,
  computeDirectorySnapshotHash,
  copyDirectoryImmutable,
  isPermissionUpgrade,
  parseSkillSnapshotDir,
  parseToolSnapshotDir,
} from './tool-snapshot.js';

export type CommonsCrashPoint = 'after_rename_before_commit';

export class SimulatedCommonsCrashError extends Error {
  readonly crashPoint: CommonsCrashPoint;
  constructor(crashPoint: CommonsCrashPoint) {
    super(`Simulated Commons crash at "${crashPoint}"`);
    this.name = 'SimulatedCommonsCrashError';
    this.crashPoint = crashPoint;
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

export interface TombstonePropagationStatus {
  readonly propagated: boolean;
  readonly committed: boolean;
  readonly pushed: boolean;
  readonly retryable: boolean;
  readonly remote: string | null;
  readonly branch: string | null;
  readonly commitSha: string | null;
  readonly error?: string;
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

/**
 * CommonsCoordinator — Daemon-Exclusive Single Writer for L2 Shared Knowledge Commons (Rev 2.3 §6.1):
 *  - Owns `~/.agora/commons/` & `~/.agora/commons-state.sqlite` across ALL workspaces in a Daemon
 *  - Serializes concurrent multi-workspace L2 promotions through a single write queue
 *  - Implements intent-then-rename atomic publishing (`publish_intents`: `publishing` -> atomic `renameSync` -> `published`)
 *    with crash-restart hash verification recovery (`recoverPendingPublishes`)
 *  - Derives gitignored `commons/_index.md` + `commons/index.sqlite` (FTS5 BM25 + backlinks + `supersedes` / `diverged` detection)
 */
export class CommonsCoordinator {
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

  private ensureDirectoryLayout(): void {
    mkdirSync(this.knowledgeDir, { recursive: true });
    mkdirSync(this.toolsDir, { recursive: true });
    mkdirSync(this.toolsTombstoneDir, { recursive: true });
    mkdirSync(this.skillsDir, { recursive: true });
    mkdirSync(this.skillsTombstoneDir, { recursive: true });
    mkdirSync(this.stagingDir, { recursive: true });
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

  /**
   * Startup crash recovery for intent-then-rename publishing (Rev 2.3 §6.1 / §6.2):
   * Inspects all `status='publishing'` intents left by a crashed Daemon:
   *  - If `targetPath` exists with exact matching SHA-256 -> completes registration as `published`!
   *  - Otherwise -> marks `rolled_back` and removes leftover staging file, preserving any prior version!
   */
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
        this.stateDb
          .prepare(`UPDATE publish_intents SET status = 'published', updated_at = ? WHERE publish_id = ?`)
          .run(now, intent.publishId);
        this.stateDb
          .prepare(
            `INSERT OR IGNORE INTO published_versions (
               version_id, asset_type, asset_id, snapshot_hash, target_path, published_by, source_workspace_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            intent.versionId,
            intent.assetType,
            intent.assetId,
            intent.snapshotHash,
            intent.targetPath,
            intent.publishedBy ?? 'recovered',
            intent.sourceWorkspaceId ?? null,
            now,
          );
        // Ensure locally published recovered tools/skills are registered in local-policy.json
        if (intent.assetType === 'tool' && existsSync(intent.targetPath)) {
          try {
            const parsedTool = parseToolSnapshotDir(intent.targetPath);
            this.recordLocalPublishPolicy('tool', parsedTool.manifest.name, parsedTool.manifest.version, parsedTool.snapshotHash, parsedTool.manifest.permissions);
          } catch {
            // reconciled cleanly on next scan
          }
        } else if (intent.assetType === 'skill' && existsSync(intent.targetPath)) {
          try {
            const parsedSkill = parseSkillSnapshotDir(intent.targetPath);
            this.recordLocalPublishPolicy('skill', parsedSkill.manifest.name, parsedSkill.manifest.version, parsedSkill.snapshotHash);
          } catch {
            // reconciled cleanly on next scan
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

  /**
   * Atomically publishes an L2 Knowledge Markdown snapshot via serialized intent-then-rename!
   *  - Rewrites `scope: 'global'` and `status: 'verified'` (or accepts already-canonical L2 markdown if `expectedSnapshotHash` is supplied).
   *  - Persists `publish_intents(status='publishing')` BEFORE `renameSync`, then commits `status='published'` and rebuilds derived indexes.
   */
  publishKnowledgeSnapshot(input: {
    readonly markdownContent: string;
    readonly expectedSourceHash?: string;
    readonly publishedBy: string;
    readonly sourceWorkspaceId?: string;
    readonly idempotencyKey?: string;
    readonly forceL2Metadata?: {
      readonly reviewedBy?: string;
      readonly supersedes?: readonly string[];
    };
    readonly crashPoint?: CommonsCrashPoint;
  }): Promise<{
    readonly publishIntent: CommonsPublishIntent;
    readonly entry: KnowledgeEntry;
    readonly filePath: string;
    readonly snapshotHash: string;
  }> {
    return this.enqueueWrite(() => {
      const parsed = parseKnowledgeMarkdown(input.markdownContent);
      if (input.expectedSourceHash && parsed.snapshotHash !== input.expectedSourceHash) {
        throw new AgoraCoreError(
          'SNAPSHOT_HASH_MISMATCH',
          409,
          `Candidate snapshot hash "${parsed.snapshotHash}" does not match pinned hash "${input.expectedSourceHash}"`,
        );
      }

      const safeId = parsed.entry.id.replace(/[^a-zA-Z0-9._-]/g, '');
      if (!safeId || safeId !== parsed.entry.id) {
        throw new AgoraCoreError('INVALID_KNOWLEDGE_ID', 400, `Invalid knowledge entry id "${parsed.entry.id}"`);
      }

      // 0a. Idempotent retry check for the exact same publish (including post-crash recovered publish!)
      if (input.idempotencyKey) {
        let existingIntent = this.findPublishIntentByIdempotencyKey(input.idempotencyKey);
        if (existingIntent?.status === 'publishing') {
          this.recoverPendingPublishes();
          existingIntent = this.findPublishIntentByIdempotencyKey(input.idempotencyKey);
        }
        if (existingIntent?.status === 'published' && existsSync(existingIntent.targetPath)) {
          const existingDoc = parseKnowledgeMarkdown(readFileSync(existingIntent.targetPath, 'utf8'));
          return {
            publishIntent: existingIntent,
            entry: existingDoc.entry,
            filePath: existingIntent.targetPath,
            snapshotHash: existingIntent.snapshotHash,
          };
        }
      }

      const targetPath = join(this.knowledgeDir, `${safeId}.md`);
      // 0b. Immutability guard (Rev 2.3 §6.1 / R4): NEVER overwrite an already-published entry ID with different content!
      const priorVersion = this.stateDb
        .prepare(`SELECT * FROM published_versions WHERE asset_type = 'knowledge' AND asset_id = ? LIMIT 1`)
        .get(safeId) as Record<string, unknown> | undefined;
      if (existsSync(targetPath) || priorVersion) {
        const existingDoc = existsSync(targetPath)
          ? parseKnowledgeMarkdown(readFileSync(targetPath, 'utf8'))
          : null;
        const priorIntent = this.stateDb
          .prepare(
            `SELECT * FROM publish_intents
             WHERE asset_type = 'knowledge' AND asset_id = ? AND status = 'published'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(safeId) as Record<string, unknown> | undefined;
        const mappedPrior = priorIntent ? this.mapPublishIntentRow(priorIntent) : null;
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
        throw new AgoraCoreError(
          'KNOWLEDGE_ID_CONFLICT',
          409,
          `Knowledge entry ID "${safeId}" is already published with different content; publish a new ID with "supersedes: ['${safeId}']" instead of overwriting`,
        );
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

      // 2. Persist publish intent BEFORE atomic rename (intent-then-rename!)
      this.stateDb
        .prepare(
          `INSERT INTO publish_intents (
             publish_id, version_id, asset_type, asset_id, snapshot_hash, staging_path, target_path,
             status, source_workspace_id, published_by, idempotency_key, source_snapshot_hash, error_message, created_at, updated_at
           ) VALUES (?, ?, 'knowledge', ?, ?, ?, ?, 'publishing', ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          publishId,
          versionId,
          finalEntry.id,
          finalHash,
          stagingPath,
          targetPath,
          input.sourceWorkspaceId ?? null,
          input.publishedBy,
          input.idempotencyKey ?? null,
          parsed.snapshotHash,
          now,
          now,
        );

      // 3. Atomic rename into commons/knowledge/<id>.md
      renameSync(stagingPath, targetPath);

      if (input.crashPoint === 'after_rename_before_commit') {
        throw new SimulatedCommonsCrashError('after_rename_before_commit');
      }

      // 4. Commit published state & version record
      const commitNow = this.clock.now();
      this.stateDb
        .prepare(`UPDATE publish_intents SET status = 'published', updated_at = ? WHERE publish_id = ?`)
        .run(commitNow, publishId);
      this.stateDb
        .prepare(
          `INSERT OR REPLACE INTO published_versions (
             version_id, asset_type, asset_id, snapshot_hash, target_path, published_by, source_workspace_id, created_at
           ) VALUES (?, 'knowledge', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          versionId,
          finalEntry.id,
          finalHash,
          targetPath,
          input.publishedBy,
          input.sourceWorkspaceId ?? null,
          commitNow,
        );

      // 5. Rebuild derived gitignored _index.md & FTS5 index.sqlite
      this.rebuildDerivedIndex();

      return {
        publishIntent: this.getPublishIntent(publishId)!,
        entry: finalEntry,
        filePath: targetPath,
        snapshotHash: finalHash,
      };
    });
  }

  /**
   * Rebuilds gitignored local derived indexes (`commons/index.sqlite` with FTS5 BM25 + backlinks +
   * `supersedes` / `diverged` computation, and `commons/_index.md`) in milliseconds from Git-tracked Markdown files.
   */
  rebuildDerivedIndex(): {
    readonly totalEntries: number;
    readonly divergences: KnowledgeDivergenceGroup[];
  } {
    this.ensureDirectoryLayout();
    const docs: Array<ParsedKnowledgeDocument & { readonly filePath: string }> = [];

    for (const file of readdirSync(this.knowledgeDir).sort()) {
      if (!file.endsWith('.md')) continue;
      const filePath = join(this.knowledgeDir, file);
      try {
        const parsed = parseKnowledgeMarkdown(readFileSync(filePath, 'utf8'));
        docs.push({ ...parsed, filePath });
      } catch {
        // skip non-entry markdown files
      }
    }

    // Build supersedes graph & backlinks
    const supersededBy = new Map<string, Set<string>>();
    const backlinksById = new Map<string, Set<string>>();
    const docById = new Map<string, ParsedKnowledgeDocument & { readonly filePath: string }>();
    for (const d of docs) {
      docById.set(d.entry.id, d);
    }

    for (const d of docs) {
      for (const oldId of d.entry.supersedes) {
        let set = supersededBy.get(oldId);
        if (!set) {
          set = new Set();
          supersededBy.set(oldId, set);
        }
        set.add(d.entry.id);
      }
      for (const link of d.extractedLinks) {
        let set = backlinksById.get(link);
        if (!set) {
          set = new Set();
          backlinksById.set(link, set);
        }
        set.add(d.entry.id);
      }
    }

    // Determine which entries are themselves superseded by at least one non-deprecated successor
    const isSuperseded = (id: string): boolean => {
      const succs = supersededBy.get(id);
      if (!succs || succs.size === 0) return false;
      for (const succId of succs) {
        const succ = docById.get(succId);
        if (succ && succ.entry.status !== 'deprecated') return true;
      }
      return false;
    };

    // Detect cross-machine divergences: >= 2 active (non-superseded, non-deprecated) entries superseding the SAME oldId!
    const divergedWith = new Map<string, Set<string>>();
    const divergences: KnowledgeDivergenceGroup[] = [];
    for (const [oldId, successors] of [...supersededBy.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const activeCompeting = [...successors]
        .filter((sid) => {
          const s = docById.get(sid);
          return s && s.entry.status !== 'deprecated' && !isSuperseded(sid);
        })
        .sort();
      if (activeCompeting.length >= 2) {
        divergences.push({
          supersededId: oldId,
          competingIds: activeCompeting,
          status: 'open',
        });
        for (const id of activeCompeting) {
          let peers = divergedWith.get(id);
          if (!peers) {
            peers = new Set();
            divergedWith.set(id, peers);
          }
          for (const other of activeCompeting) {
            if (other !== id) peers.add(other);
          }
        }
      }
    }

    const computeEffectiveStatus = (d: ParsedKnowledgeDocument): KnowledgeStatus => {
      if (d.entry.status === 'deprecated') return 'deprecated';
      if (isSuperseded(d.entry.id)) return 'superseded';
      if ((divergedWith.get(d.entry.id)?.size ?? 0) > 0) return 'diverged';
      return d.entry.status;
    };

    // Rebuild index.sqlite cleanly with FTS5
    const indexDb = new DatabaseSync(this.indexDbPath);
    try {
      indexDb.exec(`
        PRAGMA journal_mode = WAL;
        DROP TABLE IF EXISTS kb_entries;
        DROP TABLE IF EXISTS kb_divergences;
        DROP TABLE IF EXISTS kb_fts;

        CREATE TABLE kb_entries (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope TEXT NOT NULL,
          status TEXT NOT NULL,
          effective_status TEXT NOT NULL,
          tags_json TEXT NOT NULL,
          links_json TEXT NOT NULL,
          backlinks_json TEXT NOT NULL,
          supersedes_json TEXT NOT NULL,
          diverged_with_json TEXT NOT NULL,
          author TEXT NOT NULL,
          reviewed_by TEXT,
          updated_at TEXT NOT NULL,
          body TEXT NOT NULL,
          file_path TEXT NOT NULL,
          snapshot_hash TEXT NOT NULL
        );

        CREATE TABLE kb_divergences (
          superseded_id TEXT PRIMARY KEY,
          competing_ids_json TEXT NOT NULL,
          status TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE kb_fts USING fts5(
          entry_id UNINDEXED,
          title,
          tags,
          body,
          tokenize = 'unicode61'
        );
      `);

      const insertEntry = indexDb.prepare(
        `INSERT INTO kb_entries (
           id, title, kind, scope, status, effective_status, tags_json, links_json, backlinks_json,
           supersedes_json, diverged_with_json, author, reviewed_by, updated_at, body, file_path, snapshot_hash
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = indexDb.prepare(`INSERT INTO kb_fts (entry_id, title, tags, body) VALUES (?, ?, ?, ?)`);
      const insertDiv = indexDb.prepare(
        `INSERT INTO kb_divergences (superseded_id, competing_ids_json, status) VALUES (?, ?, ?)`,
      );

      indexDb.exec('BEGIN IMMEDIATE');
      try {
        for (const d of docs) {
          const eff = computeEffectiveStatus(d);
          const backlinks = [...(backlinksById.get(d.entry.id) ?? [])].sort();
          const peers = [...(divergedWith.get(d.entry.id) ?? [])].sort();
          insertEntry.run(
            d.entry.id,
            d.entry.title,
            d.entry.kind,
            d.entry.scope,
            d.entry.status,
            eff,
            JSON.stringify(d.entry.tags),
            JSON.stringify(d.extractedLinks),
            JSON.stringify(backlinks),
            JSON.stringify(d.entry.supersedes),
            JSON.stringify(peers),
            d.entry.author,
            d.entry.reviewedBy ?? null,
            d.entry.updatedAt,
            d.body,
            d.filePath,
            d.snapshotHash,
          );
          insertFts.run(d.entry.id, d.entry.title, d.entry.tags.join(' '), d.body);
        }
        for (const div of divergences) {
          insertDiv.run(div.supersededId, JSON.stringify(div.competingIds), div.status);
        }
        indexDb.exec('COMMIT');
      } catch (err) {
        indexDb.exec('ROLLBACK');
        throw err;
      }
    } finally {
      indexDb.close();
    }

    // Generate derived _index.md (gitignored)
    const lines: string[] = [
      '# AgentAgora L2 Knowledge Commons Index (Derived — Do Not Commit)',
      '',
      `Entries: ${docs.length} · Open Divergences: ${divergences.length}`,
      '',
    ];
    if (divergences.length > 0) {
      lines.push('## Open Divergences (Requires Resolution)', '');
      for (const div of divergences) {
        lines.push(`- \`${div.supersededId}\` superseded concurrently by: ${div.competingIds.map((c) => `\`${c}\``).join(', ')}`);
      }
      lines.push('');
    }
    lines.push('## Knowledge Entries', '');
    for (const d of docs) {
      const eff = computeEffectiveStatus(d);
      const backlinks = [...(backlinksById.get(d.entry.id) ?? [])].sort();
      const blText = backlinks.length > 0 ? ` · backlinks: ${backlinks.join(', ')}` : '';
      lines.push(`- [${d.entry.title}](./knowledge/${d.entry.id}.md) (\`${d.entry.id}\`, ${d.entry.kind}, **${eff}**)${blText}`);
    }
    writeFileSync(this.indexMdPath, `${lines.join('\n')}\n`, 'utf8');

    return { totalEntries: docs.length, divergences };
  }

  searchKnowledge(
    query: string,
    options?: {
      readonly kind?: KnowledgeKind;
      readonly includeSuperseded?: boolean;
      readonly limit?: number;
    },
  ): KnowledgeSearchHit[] {
    if (!existsSync(this.indexDbPath)) {
      this.rebuildDerivedIndex();
    }
    const indexDb = new DatabaseSync(this.indexDbPath, { readOnly: true });
    try {
      const limit = options?.limit ?? 20;
      const trimmed = query.trim();
      let rows: Array<Record<string, unknown>> = [];

      if (trimmed) {
        // Safe FTS5 query tokenization: split on whitespace & FTS5 operators/punctuation so hyphenated IDs
        // like "auth-v2" become ["auth", "v2"] matching unicode61 tokens instead of colliding into "authv2"!
        const ftsTerms = trimmed
          .split(/[\s"'*^():\-/\\]+/)
          .filter(Boolean);
        if (ftsTerms.length > 0) {
          const matchExpr = ftsTerms.map((t) => `"${t}"`).join(' OR ');
          let sql = `
            SELECT e.*, bm25(kb_fts) AS rank_score
            FROM kb_fts
            JOIN kb_entries e ON e.id = kb_fts.entry_id
            WHERE kb_fts MATCH ?
          `;
          const args: Array<string | number> = [matchExpr];
          if (options?.kind) {
            sql += ` AND e.kind = ?`;
            args.push(options.kind);
          }
          if (!options?.includeSuperseded) {
            sql += ` AND e.effective_status NOT IN ('superseded', 'deprecated')`;
          }
          sql += ` ORDER BY rank_score ASC, e.updated_at DESC LIMIT ?`;
          args.push(limit);
          rows = indexDb.prepare(sql).all(...args) as Array<Record<string, unknown>>;
        }

        // Substring fallback (handles CJK phrases without spaces that unicode61 indexes as single tokens)
        if (rows.length === 0) {
          const pattern = `%${trimmed.toLowerCase()}%`;
          let sql = `
            SELECT e.*, 0 AS rank_score
            FROM kb_entries e
            WHERE (LOWER(e.id) LIKE ? OR LOWER(e.title) LIKE ? OR LOWER(e.tags_json) LIKE ? OR LOWER(e.body) LIKE ?)
          `;
          const args: Array<string | number> = [pattern, pattern, pattern, pattern];
          if (options?.kind) {
            sql += ` AND e.kind = ?`;
            args.push(options.kind);
          }
          if (!options?.includeSuperseded) {
            sql += ` AND e.effective_status NOT IN ('superseded', 'deprecated')`;
          }
          sql += ` ORDER BY e.updated_at DESC LIMIT ?`;
          args.push(limit);
          rows = indexDb.prepare(sql).all(...args) as Array<Record<string, unknown>>;
        }
      }

      if (rows.length === 0 && !trimmed) {
        let sql = `SELECT e.*, 0 AS rank_score FROM kb_entries e WHERE 1=1`;
        const args: Array<string | number> = [];
        if (options?.kind) {
          sql += ` AND e.kind = ?`;
          args.push(options.kind);
        }
        if (!options?.includeSuperseded) {
          sql += ` AND e.effective_status NOT IN ('superseded', 'deprecated')`;
        }
        sql += ` ORDER BY e.updated_at DESC LIMIT ?`;
        args.push(limit);
        rows = indexDb.prepare(sql).all(...args) as Array<Record<string, unknown>>;
      }

      return rows.map((r) => this.mapIndexEntryRow(r));
    } finally {
      indexDb.close();
    }
  }

  readKnowledge(entryId: string): (KnowledgeSearchHit & { readonly body: string; readonly markdown: string }) | null {
    if (!existsSync(this.indexDbPath)) {
      this.rebuildDerivedIndex();
    }
    const indexDb = new DatabaseSync(this.indexDbPath, { readOnly: true });
    try {
      const row = indexDb.prepare(`SELECT * FROM kb_entries WHERE id = ?`).get(entryId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      const hit = this.mapIndexEntryRow(row);
      const body = String(row.body ?? '');
      const markdown = existsSync(hit.filePath) ? readFileSync(hit.filePath, 'utf8') : body;
      return { ...hit, body, markdown };
    } finally {
      indexDb.close();
    }
  }

  listDivergences(): KnowledgeDivergenceGroup[] {
    if (!existsSync(this.indexDbPath)) {
      this.rebuildDerivedIndex();
    }
    const indexDb = new DatabaseSync(this.indexDbPath, { readOnly: true });
    try {
      const rows = indexDb.prepare(`SELECT * FROM kb_divergences ORDER BY superseded_id ASC`).all() as Array<
        Record<string, unknown>
      >;
      return rows.map((r) => ({
        supersededId: String(r.superseded_id),
        competingIds: JSON.parse(String(r.competing_ids_json)) as string[],
        status: String(r.status) as 'open' | 'resolved',
      }));
    } finally {
      indexDb.close();
    }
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
    if (!existsSync(this.localPolicyPath)) {
      return LocalPolicyDocumentSchema.parse({});
    }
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

  updateLocalPolicySettings(patch: {
    readonly autoEnableSyncedSafeTools?: boolean;
    readonly maxFilesystemPermission?: ToolPermissions['filesystem'];
    readonly allowNetwork?: boolean;
  }): Promise<LocalPolicyDocument> {
    return this.enqueueWrite(() => {
      const policy = this.getLocalPolicy();
      const next: LocalPolicyDocument = {
        ...policy,
        ...(patch.autoEnableSyncedSafeTools !== undefined
          ? { autoEnableSyncedSafeTools: patch.autoEnableSyncedSafeTools }
          : {}),
        ...(patch.maxFilesystemPermission !== undefined
          ? { maxFilesystemPermission: patch.maxFilesystemPermission }
          : {}),
        ...(patch.allowNetwork !== undefined ? { allowNetwork: patch.allowNetwork } : {}),
      };
      return this.saveLocalPolicyAtomic(next);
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
    const bucket = assetType === 'tool' ? { ...policy.tools } : { ...policy.skills };
    const existing: LocalAssetPolicyEntry = bucket[name] ?? {
      enabledVersion: null,
      previousEnabledVersion: null,
      locallyRevokedVersions: [],
      versions: {},
    };
    const nowIso = new Date(this.clock.now()).toISOString();
    const tombstone = this.getTombstone(assetType, name, version);
    const locallyRevoked = existing.locallyRevokedVersions.includes(version);
    const nextVersions = { ...existing.versions };

    if (tombstone) {
      nextVersions[version] = {
        version,
        snapshotHash,
        ...(permissions ? { permissions } : {}),
        state: 'revoked_global',
        permissionUpgrade: false,
        revocationReason: tombstone.reason,
        updatedAt: nowIso,
      };
      bucket[name] = { ...existing, versions: nextVersions };
    } else if (locallyRevoked) {
      nextVersions[version] = {
        version,
        snapshotHash,
        ...(permissions ? { permissions } : {}),
        state: 'revoked_local',
        permissionUpgrade: false,
        revocationReason: existing.versions[version]?.revocationReason ?? 'Locally revoked',
        updatedAt: nowIso,
      };
      bucket[name] = { ...existing, versions: nextVersions };
    } else {
      const prevEnabled =
        existing.enabledVersion && existing.enabledVersion !== version
          ? existing.enabledVersion
          : existing.previousEnabledVersion;
      if (existing.enabledVersion && existing.enabledVersion !== version && nextVersions[existing.enabledVersion]?.state === 'enabled') {
        nextVersions[existing.enabledVersion] = {
          ...nextVersions[existing.enabledVersion]!,
          state: 'disabled',
          updatedAt: nowIso,
        };
      }
      nextVersions[version] = {
        version,
        snapshotHash,
        ...(permissions ? { permissions } : {}),
        state: 'enabled',
        permissionUpgrade: false,
        revocationReason: null,
        updatedAt: nowIso,
      };
      bucket[name] = {
        ...existing,
        enabledVersion: version,
        previousEnabledVersion: prevEnabled,
        ...(permissions ? { approvedPermissions: permissions } : {}),
        versions: nextVersions,
      };
    }

    return this.saveLocalPolicyAtomic({
      ...policy,
      ...(assetType === 'tool' ? { tools: bucket } : { skills: bucket }),
    });
  }

  /**
   * Scans `commons/tools/`, `commons/skills/`, and `_tombstones/` and reconciles `~/.agora/local-policy.json`:
   *  - Applies all global revocation tombstones immediately (disabling any globally revoked version).
   *  - Marks newly discovered remote versions (or permission upgrades) as `pending_local_enable` unless
   *    `autoEnableSyncedSafeTools` is enabled for a brand-new safe (`none|read-only` + `no-net`) tool.
   *  - Always preserves the previously enabled safe version until local enablement or rollback!
   */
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
    let toolsDiscovered = 0;
    let skillsDiscovered = 0;

    const toolTombstones = new Map<string, ToolRevocationTombstone>();
    for (const t of this.listTombstones('tool')) {
      toolTombstones.set(`${t.name}@${t.version}`, t);
    }
    const skillTombstones = new Map<string, ToolRevocationTombstone>();
    for (const t of this.listTombstones('skill')) {
      skillTombstones.set(`${t.name}@${t.version}`, t);
    }

    const nextTools: Record<string, LocalAssetPolicyEntry> = { ...policy.tools };
    for (const toolDirName of readdirSync(this.toolsDir).sort()) {
      if (toolDirName.startsWith('_') || toolDirName.startsWith('.')) continue;
      const toolBase = join(this.toolsDir, toolDirName);
      if (!statSync(toolBase).isDirectory()) continue;
      for (const verName of readdirSync(toolBase).sort()) {
        if (verName.startsWith('.')) continue;
        const verDir = join(toolBase, verName);
        if (!statSync(verDir).isDirectory()) continue;
        try {
          const parsed = parseToolSnapshotDir(verDir);
          toolsDiscovered++;
          const name = parsed.manifest.name;
          const version = parsed.manifest.version;
          const key = `${name}@${version}`;
          const entry: LocalAssetPolicyEntry = nextTools[name]
            ? {
                ...nextTools[name]!,
                locallyRevokedVersions: [...nextTools[name]!.locallyRevokedVersions],
                versions: { ...nextTools[name]!.versions },
              }
            : {
                enabledVersion: null,
                previousEnabledVersion: null,
                locallyRevokedVersions: [],
                versions: {},
              };

          const tomb = toolTombstones.get(key);
          if (tomb) {
            entry.versions[version] = {
              version,
              snapshotHash: parsed.snapshotHash,
              permissions: parsed.manifest.permissions,
              state: 'revoked_global',
              permissionUpgrade: false,
              revocationReason: tomb.reason,
              updatedAt: nowIso,
            };
            if (entry.enabledVersion === version) {
              entry.enabledVersion = null;
            }
            revokedByTombstone.push(key);
          } else if (entry.locallyRevokedVersions.includes(version)) {
            entry.versions[version] = {
              version,
              snapshotHash: parsed.snapshotHash,
              permissions: parsed.manifest.permissions,
              state: 'revoked_local',
              permissionUpgrade: false,
              revocationReason: entry.versions[version]?.revocationReason ?? 'Locally revoked',
              updatedAt: nowIso,
            };
            if (entry.enabledVersion === version) {
              entry.enabledVersion = null;
            }
          } else {
            const existingVer = entry.versions[version];
            if (!existingVer || existingVer.snapshotHash !== parsed.snapshotHash) {
              const upgrade = isPermissionUpgrade(entry.approvedPermissions, parsed.manifest.permissions);
              const canAutoEnable =
                policy.autoEnableSyncedSafeTools &&
                !upgrade &&
                !entry.enabledVersion &&
                isToolEligibleForAutoApprove(parsed.manifest.permissions);
              if (canAutoEnable) {
                entry.enabledVersion = version;
                entry.approvedPermissions = parsed.manifest.permissions;
                entry.versions[version] = {
                  version,
                  snapshotHash: parsed.snapshotHash,
                  permissions: parsed.manifest.permissions,
                  state: 'enabled',
                  permissionUpgrade: false,
                  revocationReason: null,
                  updatedAt: nowIso,
                };
              } else {
                entry.versions[version] = {
                  version,
                  snapshotHash: parsed.snapshotHash,
                  permissions: parsed.manifest.permissions,
                  state: 'pending_local_enable',
                  permissionUpgrade: upgrade,
                  revocationReason: null,
                  updatedAt: nowIso,
                };
                pendingLocalEnablement.push(key);
              }
            } else if (existingVer.state === 'pending_local_enable') {
              pendingLocalEnablement.push(key);
            }
          }
          nextTools[name] = entry;
        } catch {
          // skip malformed tool directory
        }
      }
    }

    // Apply tombstones even if the directory was pruned
    for (const [key, tomb] of toolTombstones.entries()) {
      const existing = nextTools[tomb.name];
      if (!existing) continue;
      if (existing.enabledVersion === tomb.version) {
        existing.enabledVersion = null;
        if (!revokedByTombstone.includes(key)) revokedByTombstone.push(key);
      }
      if (existing.versions[tomb.version] && existing.versions[tomb.version]!.state !== 'revoked_global') {
        existing.versions[tomb.version] = {
          ...existing.versions[tomb.version]!,
          state: 'revoked_global',
          revocationReason: tomb.reason,
          updatedAt: nowIso,
        };
      }
    }

    const nextSkills: Record<string, LocalAssetPolicyEntry> = { ...policy.skills };
    for (const skillDirName of readdirSync(this.skillsDir).sort()) {
      if (skillDirName.startsWith('_') || skillDirName.startsWith('.')) continue;
      const skillBase = join(this.skillsDir, skillDirName);
      if (!statSync(skillBase).isDirectory()) continue;
      for (const verName of readdirSync(skillBase).sort()) {
        if (verName.startsWith('.')) continue;
        const verDir = join(skillBase, verName);
        if (!statSync(verDir).isDirectory()) continue;
        try {
          const parsed = parseSkillSnapshotDir(verDir);
          skillsDiscovered++;
          const name = parsed.manifest.name;
          const version = parsed.manifest.version;
          const key = `${name}@${version}`;
          const entry: LocalAssetPolicyEntry = nextSkills[name]
            ? {
                ...nextSkills[name]!,
                locallyRevokedVersions: [...nextSkills[name]!.locallyRevokedVersions],
                versions: { ...nextSkills[name]!.versions },
              }
            : {
                enabledVersion: null,
                previousEnabledVersion: null,
                locallyRevokedVersions: [],
                versions: {},
              };

          const tomb = skillTombstones.get(key);
          if (tomb) {
            entry.versions[version] = {
              version,
              snapshotHash: parsed.snapshotHash,
              state: 'revoked_global',
              permissionUpgrade: false,
              revocationReason: tomb.reason,
              updatedAt: nowIso,
            };
            if (entry.enabledVersion === version) {
              entry.enabledVersion = null;
            }
            revokedByTombstone.push(`skill:${key}`);
          } else if (entry.locallyRevokedVersions.includes(version)) {
            entry.versions[version] = {
              version,
              snapshotHash: parsed.snapshotHash,
              state: 'revoked_local',
              permissionUpgrade: false,
              revocationReason: entry.versions[version]?.revocationReason ?? 'Locally revoked',
              updatedAt: nowIso,
            };
            if (entry.enabledVersion === version) {
              entry.enabledVersion = null;
            }
          } else {
            const existingVer = entry.versions[version];
            if (!existingVer || existingVer.snapshotHash !== parsed.snapshotHash) {
              entry.versions[version] = {
                version,
                snapshotHash: parsed.snapshotHash,
                state: 'pending_local_enable',
                permissionUpgrade: false,
                revocationReason: null,
                updatedAt: nowIso,
              };
              pendingLocalEnablement.push(`skill:${key}`);
            } else if (existingVer.state === 'pending_local_enable') {
              pendingLocalEnablement.push(`skill:${key}`);
            }
          }
          nextSkills[name] = entry;
        } catch {
          // skip malformed skill directory
        }
      }
    }

    this.saveLocalPolicyAtomic({
      ...policy,
      tools: nextTools,
      skills: nextSkills,
    });

    return {
      toolsDiscovered,
      skillsDiscovered,
      pendingLocalEnablement,
      revokedByTombstone,
    };
  }

  /**
   * Atomically publishes an immutable Tool snapshot to L2 Commons (`commons/tools/<name>/<version>/`)
   * using the exact same intent-then-rename protocol + single-writer queue as Knowledge publishing (Rev 2.3 §6.2)!
   */
  publishToolSnapshot(input: {
    readonly sourceSnapshotDir: string;
    readonly expectedSourceHash?: string;
    readonly publishedBy: string;
    readonly sourceWorkspaceId?: string;
    readonly idempotencyKey?: string;
    readonly crashPoint?: CommonsCrashPoint;
  }): Promise<{
    readonly publishIntent: CommonsPublishIntent;
    readonly manifest: ToolManifest;
    readonly targetDir: string;
    readonly snapshotHash: string;
  }> {
    return this.enqueueWrite(() => {
      const parsed = parseToolSnapshotDir(input.sourceSnapshotDir);
      if (input.expectedSourceHash && parsed.snapshotHash !== input.expectedSourceHash) {
        throw new AgoraCoreError(
          'SNAPSHOT_HASH_MISMATCH',
          409,
          `Tool candidate snapshot hash "${parsed.snapshotHash}" does not match pinned hash "${input.expectedSourceHash}"`,
        );
      }

      const safeName = assertSafeAssetName(parsed.manifest.name, 'tool');
      const safeVer = assertSafeAssetVersion(parsed.manifest.version);
      const assetId = `${safeName}@${safeVer}`;

      if (this.getTombstone('tool', safeName, safeVer)) {
        throw new AgoraCoreError(
          'TOOL_VERSION_REVOKED',
          409,
          `Tool version "${assetId}" has been globally revoked and cannot be republished; bump version instead`,
        );
      }

      // 0a. Idempotent retry check
      if (input.idempotencyKey) {
        let existingIntent = this.findPublishIntentByIdempotencyKey(input.idempotencyKey);
        if (existingIntent?.status === 'publishing') {
          this.recoverPendingPublishes();
          existingIntent = this.findPublishIntentByIdempotencyKey(input.idempotencyKey);
        }
        if (existingIntent?.status === 'published' && existsSync(existingIntent.targetPath)) {
          const existingParsed = parseToolSnapshotDir(existingIntent.targetPath);
          return {
            publishIntent: existingIntent,
            manifest: existingParsed.manifest,
            targetDir: existingIntent.targetPath,
            snapshotHash: existingIntent.snapshotHash,
          };
        }
      }

      const targetDir = join(this.toolsDir, safeName, safeVer);
      // 0b. Immutability guard: NEVER overwrite an already-published tool version with different content!
      const priorVersion = this.stateDb
        .prepare(`SELECT * FROM published_versions WHERE asset_type = 'tool' AND asset_id = ? LIMIT 1`)
        .get(assetId) as Record<string, unknown> | undefined;
      if (existsSync(targetDir) || priorVersion) {
        const existingParsed = existsSync(targetDir) ? parseToolSnapshotDir(targetDir) : null;
        const priorIntent = this.stateDb
          .prepare(
            `SELECT * FROM publish_intents
             WHERE asset_type = 'tool' AND asset_id = ? AND status = 'published'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(assetId) as Record<string, unknown> | undefined;
        const mappedPrior = priorIntent ? this.mapPublishIntentRow(priorIntent) : null;
        if (
          mappedPrior &&
          existingParsed &&
          (mappedPrior.sourceSnapshotHash === parsed.snapshotHash || existingParsed.snapshotHash === parsed.snapshotHash)
        ) {
          return {
            publishIntent: mappedPrior,
            manifest: existingParsed.manifest,
            targetDir,
            snapshotHash: mappedPrior.snapshotHash,
          };
        }
        throw new AgoraCoreError(
          'TOOL_VERSION_CONFLICT',
          409,
          `Tool "${assetId}" is already published with different content; bump version instead of overwriting`,
        );
      }

      const now = this.clock.now();
      const publishId = `pub-tool-${randomUUID().slice(0, 10)}`;
      const versionId = `toolv-${safeName}-${safeVer}-${parsed.snapshotHash.slice(0, 10)}`;
      const stagingDir = join(this.stagingDir, publishId);

      this.ensureDirectoryLayout();
      mkdirSync(join(this.toolsDir, safeName), { recursive: true });

      // 1. Copy immutable snapshot into staging directory & rewrite canonical L2 tool.yaml (`scope: 'global'`)
      copyDirectoryImmutable(parsed.snapshotDir, stagingDir);
      const l2Manifest: ToolManifest = {
        ...parsed.manifest,
        scope: 'global',
      };
      // Compute canonical L2 hash (note: changing scope from project:X to global alters tool.yaml hash!)
      const manifestWithoutHash = { ...l2Manifest };
      delete manifestWithoutHash.snapshotHash;
      writeFileSync(join(stagingDir, 'tool.yaml'), YAML.stringify(manifestWithoutHash, { sortMapEntries: true }), 'utf8');
      const finalHash = computeDirectorySnapshotHash(stagingDir);
      const finalManifest: ToolManifest = { ...l2Manifest, snapshotHash: finalHash };
      writeFileSync(join(stagingDir, 'tool.yaml'), YAML.stringify(finalManifest, { sortMapEntries: true }), 'utf8');
      const verifiedStagingHash = computeDirectorySnapshotHash(stagingDir);
      if (verifiedStagingHash !== finalHash) {
        rmSync(stagingDir, { recursive: true, force: true });
        throw new AgoraCoreError('STAGING_VERIFY_FAILED', 500, 'Staged tool snapshot directory hash mismatch');
      }

      // 2. Persist publish intent BEFORE atomic rename!
      this.stateDb
        .prepare(
          `INSERT INTO publish_intents (
             publish_id, version_id, asset_type, asset_id, snapshot_hash, staging_path, target_path,
             status, source_workspace_id, published_by, idempotency_key, source_snapshot_hash, error_message, created_at, updated_at
           ) VALUES (?, ?, 'tool', ?, ?, ?, ?, 'publishing', ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          publishId,
          versionId,
          assetId,
          finalHash,
          stagingDir,
          targetDir,
          input.sourceWorkspaceId ?? null,
          input.publishedBy,
          input.idempotencyKey ?? null,
          parsed.snapshotHash,
          now,
          now,
        );

      // 3. Atomic rename into commons/tools/<name>/<version>/
      renameSync(stagingDir, targetDir);

      if (input.crashPoint === 'after_rename_before_commit') {
        throw new SimulatedCommonsCrashError('after_rename_before_commit');
      }

      // 4. Commit published state, update local policy (auto-enable local publish preserving previousEnabledVersion), rebuild index
      const commitNow = this.clock.now();
      this.stateDb
        .prepare(`UPDATE publish_intents SET status = 'published', updated_at = ? WHERE publish_id = ?`)
        .run(commitNow, publishId);
      this.stateDb
        .prepare(
          `INSERT OR REPLACE INTO published_versions (
             version_id, asset_type, asset_id, snapshot_hash, target_path, published_by, source_workspace_id, created_at
           ) VALUES (?, 'tool', ?, ?, ?, ?, ?, ?)`,
        )
        .run(versionId, assetId, finalHash, targetDir, input.publishedBy, input.sourceWorkspaceId ?? null, commitNow);

      this.recordLocalPublishPolicy('tool', safeName, safeVer, finalHash, finalManifest.permissions);

      return {
        publishIntent: this.getPublishIntent(publishId)!,
        manifest: finalManifest,
        targetDir,
        snapshotHash: finalHash,
      };
    });
  }

  /** Atomically publishes an immutable Skill (`SKILL.md`) snapshot to L2 Commons (`commons/skills/<name>/<version>/`). */
  publishSkillSnapshot(input: {
    readonly sourceSnapshotDir: string;
    readonly expectedSourceHash?: string;
    readonly publishedBy: string;
    readonly sourceWorkspaceId?: string;
    readonly idempotencyKey?: string;
    readonly crashPoint?: CommonsCrashPoint;
  }): Promise<{
    readonly publishIntent: CommonsPublishIntent;
    readonly manifest: SkillManifest;
    readonly targetDir: string;
    readonly snapshotHash: string;
  }> {
    return this.enqueueWrite(() => {
      const parsed = parseSkillSnapshotDir(input.sourceSnapshotDir);
      if (input.expectedSourceHash && parsed.snapshotHash !== input.expectedSourceHash) {
        throw new AgoraCoreError(
          'SNAPSHOT_HASH_MISMATCH',
          409,
          `Skill candidate snapshot hash "${parsed.snapshotHash}" does not match pinned hash "${input.expectedSourceHash}"`,
        );
      }

      const safeName = assertSafeAssetName(parsed.manifest.name, 'skill');
      const safeVer = assertSafeAssetVersion(parsed.manifest.version);
      const assetId = `${safeName}@${safeVer}`;

      if (this.getTombstone('skill', safeName, safeVer)) {
        throw new AgoraCoreError(
          'SKILL_VERSION_REVOKED',
          409,
          `Skill version "${assetId}" has been globally revoked; bump version instead`,
        );
      }

      if (input.idempotencyKey) {
        let existingIntent = this.findPublishIntentByIdempotencyKey(input.idempotencyKey);
        if (existingIntent?.status === 'publishing') {
          this.recoverPendingPublishes();
          existingIntent = this.findPublishIntentByIdempotencyKey(input.idempotencyKey);
        }
        if (existingIntent?.status === 'published' && existsSync(existingIntent.targetPath)) {
          const existingParsed = parseSkillSnapshotDir(existingIntent.targetPath);
          return {
            publishIntent: existingIntent,
            manifest: existingParsed.manifest,
            targetDir: existingIntent.targetPath,
            snapshotHash: existingIntent.snapshotHash,
          };
        }
      }

      const targetDir = join(this.skillsDir, safeName, safeVer);
      if (existsSync(targetDir)) {
        const existingParsed = parseSkillSnapshotDir(targetDir);
        const priorIntent = this.stateDb
          .prepare(
            `SELECT * FROM publish_intents
             WHERE asset_type = 'skill' AND asset_id = ? AND status = 'published'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(assetId) as Record<string, unknown> | undefined;
        const mappedPrior = priorIntent ? this.mapPublishIntentRow(priorIntent) : null;
        if (
          mappedPrior &&
          existingParsed &&
          (mappedPrior.sourceSnapshotHash === parsed.snapshotHash || existingParsed.snapshotHash === parsed.snapshotHash)
        ) {
          return {
            publishIntent: mappedPrior,
            manifest: existingParsed.manifest,
            targetDir,
            snapshotHash: existingParsed.snapshotHash,
          };
        }
        throw new AgoraCoreError(
          'SKILL_VERSION_CONFLICT',
          409,
          `Skill "${assetId}" is already published with different content; bump version instead`,
        );
      }

      const now = this.clock.now();
      const publishId = `pub-skill-${randomUUID().slice(0, 10)}`;
      const versionId = `skillv-${safeName}-${safeVer}-${parsed.snapshotHash.slice(0, 10)}`;
      const stagingDir = join(this.stagingDir, publishId);

      this.ensureDirectoryLayout();
      mkdirSync(join(this.skillsDir, safeName), { recursive: true });
      copyDirectoryImmutable(parsed.snapshotDir, stagingDir);
      const l2Manifest: SkillManifest = { ...parsed.manifest, scope: 'global' };
      const manifestWithoutHash = { ...l2Manifest };
      delete manifestWithoutHash.snapshotHash;
      writeFileSync(join(stagingDir, 'skill.yaml'), YAML.stringify(manifestWithoutHash, { sortMapEntries: true }), 'utf8');
      const finalHash = computeDirectorySnapshotHash(stagingDir);
      const finalManifest: SkillManifest = { ...l2Manifest, snapshotHash: finalHash };
      writeFileSync(join(stagingDir, 'skill.yaml'), YAML.stringify(finalManifest, { sortMapEntries: true }), 'utf8');

      this.stateDb
        .prepare(
          `INSERT INTO publish_intents (
             publish_id, version_id, asset_type, asset_id, snapshot_hash, staging_path, target_path,
             status, source_workspace_id, published_by, idempotency_key, source_snapshot_hash, error_message, created_at, updated_at
           ) VALUES (?, ?, 'skill', ?, ?, ?, ?, 'publishing', ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          publishId,
          versionId,
          assetId,
          finalHash,
          stagingDir,
          targetDir,
          input.sourceWorkspaceId ?? null,
          input.publishedBy,
          input.idempotencyKey ?? null,
          parsed.snapshotHash,
          now,
          now,
        );

      renameSync(stagingDir, targetDir);
      if (input.crashPoint === 'after_rename_before_commit') {
        throw new SimulatedCommonsCrashError('after_rename_before_commit');
      }

      const commitNow = this.clock.now();
      this.stateDb
        .prepare(`UPDATE publish_intents SET status = 'published', updated_at = ? WHERE publish_id = ?`)
        .run(commitNow, publishId);
      this.stateDb
        .prepare(
          `INSERT OR REPLACE INTO published_versions (
             version_id, asset_type, asset_id, snapshot_hash, target_path, published_by, source_workspace_id, created_at
           ) VALUES (?, 'skill', ?, ?, ?, ?, ?, ?)`,
        )
        .run(versionId, assetId, finalHash, targetDir, input.publishedBy, input.sourceWorkspaceId ?? null, commitNow);

      this.recordLocalPublishPolicy('skill', safeName, safeVer, finalHash);

      return {
        publishIntent: this.getPublishIntent(publishId)!,
        manifest: finalManifest,
        targetDir,
        snapshotHash: finalHash,
      };
    });
  }

  listL2Tools(options?: { readonly name?: string; readonly onlyEnabled?: boolean }): ToolDescriptor[] {
    if (!existsSync(this.toolsDir)) return [];
    const policy = this.getLocalPolicy();
    const descriptors: ToolDescriptor[] = [];
    for (const toolDirName of readdirSync(this.toolsDir).sort()) {
      if (toolDirName.startsWith('_') || toolDirName.startsWith('.')) continue;
      if (options?.name && toolDirName !== options.name) continue;
      const toolBase = join(this.toolsDir, toolDirName);
      if (!statSync(toolBase).isDirectory()) continue;
      for (const verName of readdirSync(toolBase).sort()) {
        if (verName.startsWith('.')) continue;
        const verDir = join(toolBase, verName);
        if (!statSync(verDir).isDirectory()) continue;
        try {
          const parsed = parseToolSnapshotDir(verDir);
          const polEntry = policy.tools[parsed.manifest.name];
          const verPol = polEntry?.versions[parsed.manifest.version];
          const tomb = this.getTombstone('tool', parsed.manifest.name, parsed.manifest.version);
          const localPolicyState = tomb
            ? 'revoked_global'
            : (verPol?.state ?? 'pending_local_enable');
          const enabled =
            !tomb &&
            localPolicyState === 'enabled' &&
            polEntry?.enabledVersion === parsed.manifest.version;
          if (options?.onlyEnabled && !enabled) continue;
          descriptors.push({
            name: parsed.manifest.name,
            version: parsed.manifest.version,
            layer: 'L2',
            scope: 'global',
            summary: parsed.manifest.summary,
            runtime: parsed.manifest.runtime,
            entry: parsed.manifest.entry,
            testEntry: parsed.manifest.testEntry,
            inputSchema: parsed.manifest.inputSchema,
            permissions: parsed.manifest.permissions,
            timeoutSec: parsed.manifest.timeoutSec,
            author: parsed.manifest.author,
            snapshotHash: parsed.snapshotHash,
            snapshotDir: parsed.snapshotDir,
            status: tomb ? 'revoked' : 'published',
            localPolicyState,
            enabled,
          });
        } catch {
          // skip malformed
        }
      }
    }
    return descriptors;
  }

  resolveL2Tool(name: string, version?: string): ToolDescriptor | null {
    const policy = this.getLocalPolicy();
    const entry = policy.tools[name];
    const targetVer = version ?? entry?.enabledVersion ?? undefined;
    if (!targetVer) return null;
    const matched = this.listL2Tools({ name }).find((t) => t.version === targetVer);
    return matched ?? null;
  }

  enableLocalTool(name: string, version: string): Promise<LocalPolicyDocument> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(name, 'tool');
      const safeVer = assertSafeAssetVersion(version);
      const targetDir = join(this.toolsDir, safeName, safeVer);
      if (!existsSync(targetDir)) {
        throw new EntityNotFoundError('L2Tool', `${safeName}@${safeVer}`);
      }
      const tomb = this.getTombstone('tool', safeName, safeVer);
      if (tomb) {
        throw new AgoraCoreError(
          'TOOL_VERSION_REVOKED',
          403,
          `Tool "${safeName}@${safeVer}" is globally revoked (${tomb.reason}) and cannot be enabled`,
        );
      }
      const parsed = parseToolSnapshotDir(targetDir);
      const policy = this.getLocalPolicy();
      const entry: LocalAssetPolicyEntry = policy.tools[safeName]
        ? {
            ...policy.tools[safeName]!,
            locallyRevokedVersions: policy.tools[safeName]!.locallyRevokedVersions.filter((v) => v !== safeVer),
            versions: { ...policy.tools[safeName]!.versions },
          }
        : {
            enabledVersion: null,
            previousEnabledVersion: null,
            locallyRevokedVersions: [],
            versions: {},
          };
      const nowIso = new Date(this.clock.now()).toISOString();
      const prevEnabled =
        entry.enabledVersion && entry.enabledVersion !== safeVer ? entry.enabledVersion : entry.previousEnabledVersion;
      if (entry.enabledVersion && entry.enabledVersion !== safeVer && entry.versions[entry.enabledVersion]?.state === 'enabled') {
        entry.versions[entry.enabledVersion] = {
          ...entry.versions[entry.enabledVersion]!,
          state: 'disabled',
          updatedAt: nowIso,
        };
      }
      entry.enabledVersion = safeVer;
      entry.previousEnabledVersion = prevEnabled;
      entry.approvedPermissions = parsed.manifest.permissions;
      entry.versions[safeVer] = {
        version: safeVer,
        snapshotHash: parsed.snapshotHash,
        permissions: parsed.manifest.permissions,
        state: 'enabled',
        permissionUpgrade: false,
        revocationReason: null,
        updatedAt: nowIso,
      };
      return this.saveLocalPolicyAtomic({
        ...policy,
        tools: { ...policy.tools, [safeName]: entry },
      });
    });
  }

  rollbackLocalTool(name: string): Promise<{ readonly policy: LocalPolicyDocument; readonly enabledVersion: string }> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(name, 'tool');
      const policy = this.getLocalPolicy();
      const entry = policy.tools[safeName];
      const prevVer = entry?.previousEnabledVersion;
      if (!entry || !prevVer) {
        throw new AgoraCoreError('NO_ROLLBACK_VERSION', 409, `Tool "${safeName}" has no previous usable version for rollback`);
      }
      const tomb = this.getTombstone('tool', safeName, prevVer);
      if (tomb || entry.locallyRevokedVersions.includes(prevVer)) {
        throw new AgoraCoreError(
          'ROLLBACK_TARGET_REVOKED',
          409,
          `Previous version "${safeName}@${prevVer}" is revoked and cannot be rolled back to`,
        );
      }
      const targetDir = join(this.toolsDir, safeName, prevVer);
      if (!existsSync(targetDir)) {
        throw new EntityNotFoundError('L2Tool', `${safeName}@${prevVer}`);
      }
      const parsed = parseToolSnapshotDir(targetDir);
      const nowIso = new Date(this.clock.now()).toISOString();
      const nextVersions = { ...entry.versions };
      const currentEnabled = entry.enabledVersion;
      if (currentEnabled && nextVersions[currentEnabled]?.state === 'enabled') {
        nextVersions[currentEnabled] = { ...nextVersions[currentEnabled]!, state: 'disabled', updatedAt: nowIso };
      }
      nextVersions[prevVer] = {
        version: prevVer,
        snapshotHash: parsed.snapshotHash,
        permissions: parsed.manifest.permissions,
        state: 'enabled',
        permissionUpgrade: false,
        revocationReason: null,
        updatedAt: nowIso,
      };
      const nextPolicy = this.saveLocalPolicyAtomic({
        ...policy,
        tools: {
          ...policy.tools,
          [safeName]: {
            ...entry,
            enabledVersion: prevVer,
            previousEnabledVersion: currentEnabled && currentEnabled !== prevVer ? currentEnabled : null,
            approvedPermissions: parsed.manifest.permissions,
            versions: nextVersions,
          },
        },
      });
      return { policy: nextPolicy, enabledVersion: prevVer };
    });
  }

  /** Local-only revocation: updates `~/.agora/local-policy.json` immediately without touching Git-tracked commons. */
  revokeLocalTool(name: string, version: string, reason = 'Locally revoked'): Promise<LocalPolicyDocument> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(name, 'tool');
      const safeVer = assertSafeAssetVersion(version);
      const policy = this.getLocalPolicy();
      const existing: LocalAssetPolicyEntry = policy.tools[safeName]
        ? {
            ...policy.tools[safeName]!,
            locallyRevokedVersions: [...new Set([...policy.tools[safeName]!.locallyRevokedVersions, safeVer])],
            versions: { ...policy.tools[safeName]!.versions },
          }
        : {
            enabledVersion: null,
            previousEnabledVersion: null,
            locallyRevokedVersions: [safeVer],
            versions: {},
          };
      const nowIso = new Date(this.clock.now()).toISOString();
      const prevVerPol = existing.versions[safeVer];
      existing.versions[safeVer] = {
        version: safeVer,
        snapshotHash: prevVerPol?.snapshotHash ?? 'unknown',
        ...(prevVerPol?.permissions ? { permissions: prevVerPol.permissions } : {}),
        state: 'revoked_local',
        permissionUpgrade: false,
        revocationReason: reason,
        updatedAt: nowIso,
      };
      if (existing.enabledVersion === safeVer) {
        existing.enabledVersion = null;
      }
      return this.saveLocalPolicyAtomic({
        ...policy,
        tools: { ...policy.tools, [safeName]: existing },
      });
    });
  }

  /**
   * Commits ONLY the single tombstone file (`git add -- <rel>` + `git commit --only -- <rel>`) and pushes
   * when a Git remote is configured (Rev 2.3 §6.2 / G1). On push failure, local disablement remains active
   * and `{ propagated: false, retryable: true, error }` is returned so callers can retry safely.
   */
  private propagateTombstoneToGit(
    tombstoneAbsPath: string,
    commitMessage: string,
    options?: { readonly remote?: string; readonly branch?: string },
  ): TombstonePropagationStatus {
    if (!existsSync(join(this.commonsDir, '.git'))) {
      return {
        propagated: false,
        committed: false,
        pushed: false,
        retryable: false,
        remote: null,
        branch: null,
        commitSha: null,
        error: 'Commons directory is not a Git repository; revocation applied locally only',
      };
    }

    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'AgentAgora',
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'agora@local',
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'AgentAgora',
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'agora@local',
    };
    const runGit = (args: readonly string[]): string =>
      execFileSync('git', [...args], {
        cwd: this.commonsDir,
        env: gitEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
      }).trim();

    const relPath = relative(this.commonsDir, tombstoneAbsPath).replace(/\\/g, '/');
    const remoteTarget = options?.remote?.trim() || this.gitRemote || '';
    let resolvedRemote = remoteTarget;
    if (!resolvedRemote) {
      try {
        const remotes = runGit(['remote'])
          .split(/\s+/)
          .filter(Boolean);
        if (remotes.includes('origin')) {
          resolvedRemote = 'origin';
        }
      } catch {
        resolvedRemote = '';
      }
    }

    let currentBranch = '';
    try {
      currentBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
    } catch {
      currentBranch = '';
    }
    let historyConfirmed = false;
    const requestedBranch = options?.branch?.trim() ?? '';
    const resolvedBranch = requestedBranch || (currentBranch && currentBranch !== 'HEAD' ? currentBranch : '');

    // G1b: Refuse false-positive push when HEAD is detached or current branch != target branch!
    if (resolvedRemote) {
      if (!currentBranch || currentBranch === 'HEAD') {
        return {
          propagated: false,
          committed: false,
          pushed: false,
          retryable: true,
          remote: resolvedRemote,
          branch: resolvedBranch || null,
          commitSha: null,
          error: `Detached HEAD cannot propagate revocation to "${resolvedRemote}/${resolvedBranch || 'default'}"; checkout target branch and retry`,
        };
      }
      if (requestedBranch && currentBranch !== requestedBranch) {
        return {
          propagated: false,
          committed: false,
          pushed: false,
          retryable: true,
          remote: resolvedRemote,
          branch: requestedBranch,
          commitSha: null,
          error: `Current Git branch "${currentBranch}" does not match target revocation branch "${requestedBranch}"; local revocation active, switch to "${requestedBranch}" and retry`,
        };
      }

      // G1c / G1d: Query the ACTUAL remote branch tip via `ls-remote --refs` and refuse pushing unless
      // the target branch exists on remote, is a local ancestor of HEAD, and EVERY outgoing commit touches ONLY `relPath`!
      if (resolvedBranch) {
        let remoteBaseSha: string | null = null;
        try {
          const ref = `refs/heads/${resolvedBranch}`;
          const lsOut = runGit(['ls-remote', '--refs', resolvedRemote, ref]);
          const row = lsOut
            .split('\n')
            .map((line) => line.trim())
            .find((line) => line.endsWith(`\t${ref}`));
          remoteBaseSha = row?.split('\t')[0]?.trim() || null;
        } catch {
          // Remote unreachable or ref missing — keep local revocation effective without pushing unverified range.
          remoteBaseSha = null;
        }
        if (remoteBaseSha) {
          try {
            // Confirm remote tip is strictly an ancestor of HEAD so `remoteBaseSha..HEAD` is the exact push range.
            runGit(['merge-base', '--is-ancestor', remoteBaseSha, 'HEAD']);
            const unpushedCommits = runGit(['rev-list', `${remoteBaseSha}..HEAD`])
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean);
            for (const sha of unpushedCommits) {
              const touchedFiles = runGit(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '-m', sha])
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
              const hasUnrelated = touchedFiles.length === 0 || touchedFiles.some((f) => f !== relPath);
              if (hasUnrelated) {
                return {
                  propagated: false,
                  committed: false,
                  pushed: false,
                  retryable: true,
                  remote: resolvedRemote,
                  branch: resolvedBranch,
                  commitSha: null,
                  error: `Local branch "${currentBranch}" has unpushed unrelated commit(s) ahead of "${resolvedRemote}/${resolvedBranch}"; refusing to push unrelated commits alongside revocation tombstone`,
                };
              }
            }
            historyConfirmed = true;
          } catch {
            historyConfirmed = false;
          }
        }
      }
    }

    let committed = false;
    let commitSha: string | null = null;
    try {
      runGit(['add', '--', relPath]);
      const stagedForTombstone = runGit(['diff', '--cached', '--name-only', '--', relPath]);
      if (stagedForTombstone.length > 0) {
        runGit(['commit', '--only', '-m', commitMessage, '--', relPath]);
      }
      committed = true;
      try {
        commitSha = runGit(['rev-parse', 'HEAD']);
      } catch {
        commitSha = null;
      }
    } catch (err) {
      return {
        propagated: false,
        committed: false,
        pushed: false,
        retryable: true,
        remote: resolvedRemote || null,
        branch: resolvedBranch || null,
        commitSha: null,
        error: `Failed to commit revocation tombstone: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!resolvedRemote) {
      return {
        propagated: false,
        committed,
        pushed: false,
        retryable: false,
        remote: null,
        branch: resolvedBranch || null,
        commitSha,
        error: 'No Git remote configured; tombstone committed locally only',
      };
    }

    if (!historyConfirmed) {
      return {
        propagated: false,
        committed,
        pushed: false,
        retryable: true,
        remote: resolvedRemote,
        branch: resolvedBranch || null,
        commitSha,
        error: `Cannot verify target remote branch "${resolvedRemote}/${resolvedBranch || '(unknown)'}" and outgoing commit range; local revocation is active without pushing`,
      };
    }

    try {
      const pushRefspec = resolvedBranch ? `HEAD:refs/heads/${resolvedBranch}` : 'HEAD';
      runGit(['push', resolvedRemote, pushRefspec]);
      // Verify the pushed commit tree actually contains this tombstone file before reporting `propagated: true`!
      const verifiedInTree = runGit(['ls-tree', '-r', '--name-only', 'HEAD', '--', relPath]);
      if (verifiedInTree !== relPath) {
        return {
          propagated: false,
          committed,
          pushed: false,
          retryable: true,
          remote: resolvedRemote,
          branch: resolvedBranch || null,
          commitSha,
          error: `Pushed commit does not contain tombstone "${relPath}"`,
        };
      }
      return {
        propagated: true,
        committed,
        pushed: true,
        retryable: false,
        remote: resolvedRemote,
        branch: resolvedBranch || null,
        commitSha,
      };
    } catch (err) {
      return {
        propagated: false,
        committed,
        pushed: false,
        retryable: true,
        remote: resolvedRemote,
        branch: resolvedBranch || null,
        commitSha,
        error: `Local revocation active, but failed to push tombstone to "${resolvedRemote}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Global revocation (Rev 2.3 §6.2 #3 / G1): writes a Git-tracked tombstone under `commons/tools/_tombstones/`,
   * immediately disables the version in local policy, and commits + pushes ONLY the tombstone when a Git remote exists!
   */
  revokeGlobalTool(input: {
    readonly name: string;
    readonly version: string;
    readonly revokedBy: string;
    readonly reason: string;
    readonly remote?: string;
    readonly branch?: string;
  }): Promise<{
    readonly tombstone: ToolRevocationTombstone;
    readonly tombstonePath: string;
    readonly propagation: TombstonePropagationStatus;
  }> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(input.name, 'tool');
      const safeVer = assertSafeAssetVersion(input.version);
      this.ensureDirectoryLayout();
      const toolDir = join(this.toolsDir, safeName, safeVer);
      let snapshotHash: string | null = null;
      if (existsSync(toolDir)) {
        try {
          snapshotHash = computeDirectorySnapshotHash(toolDir);
        } catch {
          snapshotHash = null;
        }
      }
      const tombstone: ToolRevocationTombstone = ToolRevocationTombstoneSchema.parse({
        assetType: 'tool',
        name: safeName,
        version: safeVer,
        snapshotHash,
        revokedBy: input.revokedBy,
        reason: input.reason,
        revokedAt: new Date(this.clock.now()).toISOString(),
      });
      const dest = this.tombstonePath('tool', safeName, safeVer);
      const tmp = join(this.stagingDir, `tomb-tool-${randomUUID().slice(0, 8)}.json`);
      writeFileSync(tmp, `${JSON.stringify(tombstone, null, 2)}\n`, 'utf8');
      renameSync(tmp, dest);
      this.reconcileLocalPolicyWithCommons();
      const propagation = this.propagateTombstoneToGit(
        dest,
        `revoke(tool): ${safeName}@${safeVer} (${input.reason})`,
        {
          ...(input.remote ? { remote: input.remote } : {}),
          ...(input.branch ? { branch: input.branch } : {}),
        },
      );
      return { tombstone, tombstonePath: dest, propagation };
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
    if (!existsSync(this.skillsDir)) return [];
    const policy = this.getLocalPolicy();
    const results: Array<{
      readonly manifest: SkillManifest;
      readonly skillMarkdown: string;
      readonly snapshotHash: string;
      readonly snapshotDir: string;
      readonly localPolicyState: string;
      readonly enabled: boolean;
    }> = [];
    for (const skillDirName of readdirSync(this.skillsDir).sort()) {
      if (skillDirName.startsWith('_') || skillDirName.startsWith('.')) continue;
      if (options?.name && skillDirName !== options.name) continue;
      const skillBase = join(this.skillsDir, skillDirName);
      if (!statSync(skillBase).isDirectory()) continue;
      for (const verName of readdirSync(skillBase).sort()) {
        if (verName.startsWith('.')) continue;
        const verDir = join(skillBase, verName);
        if (!statSync(verDir).isDirectory()) continue;
        try {
          const parsed = parseSkillSnapshotDir(verDir);
          const polEntry = policy.skills[parsed.manifest.name];
          const verPol = polEntry?.versions[parsed.manifest.version];
          const tomb = this.getTombstone('skill', parsed.manifest.name, parsed.manifest.version);
          const localPolicyState = tomb ? 'revoked_global' : (verPol?.state ?? 'pending_local_enable');
          const enabled =
            !tomb &&
            localPolicyState === 'enabled' &&
            polEntry?.enabledVersion === parsed.manifest.version;
          if (options?.onlyEnabled && !enabled) continue;
          results.push({
            manifest: parsed.manifest,
            skillMarkdown: parsed.skillMarkdown,
            snapshotHash: parsed.snapshotHash,
            snapshotDir: parsed.snapshotDir,
            localPolicyState,
            enabled,
          });
        } catch {
          // skip malformed
        }
      }
    }
    return results;
  }

  enableLocalSkill(name: string, version: string): Promise<LocalPolicyDocument> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(name, 'skill');
      const safeVer = assertSafeAssetVersion(version);
      const targetDir = join(this.skillsDir, safeName, safeVer);
      if (!existsSync(targetDir)) {
        throw new EntityNotFoundError('L2Skill', `${safeName}@${safeVer}`);
      }
      const tomb = this.getTombstone('skill', safeName, safeVer);
      if (tomb) {
        throw new AgoraCoreError('SKILL_VERSION_REVOKED', 403, `Skill "${safeName}@${safeVer}" is globally revoked`);
      }
      const parsed = parseSkillSnapshotDir(targetDir);
      const policy = this.getLocalPolicy();
      const entry: LocalAssetPolicyEntry = policy.skills[safeName]
        ? {
            ...policy.skills[safeName]!,
            locallyRevokedVersions: policy.skills[safeName]!.locallyRevokedVersions.filter((v) => v !== safeVer),
            versions: { ...policy.skills[safeName]!.versions },
          }
        : { enabledVersion: null, previousEnabledVersion: null, locallyRevokedVersions: [], versions: {} };
      const nowIso = new Date(this.clock.now()).toISOString();
      const prevEnabled =
        entry.enabledVersion && entry.enabledVersion !== safeVer ? entry.enabledVersion : entry.previousEnabledVersion;
      if (entry.enabledVersion && entry.enabledVersion !== safeVer && entry.versions[entry.enabledVersion]?.state === 'enabled') {
        entry.versions[entry.enabledVersion] = { ...entry.versions[entry.enabledVersion]!, state: 'disabled', updatedAt: nowIso };
      }
      entry.enabledVersion = safeVer;
      entry.previousEnabledVersion = prevEnabled;
      entry.versions[safeVer] = {
        version: safeVer,
        snapshotHash: parsed.snapshotHash,
        state: 'enabled',
        permissionUpgrade: false,
        revocationReason: null,
        updatedAt: nowIso,
      };
      return this.saveLocalPolicyAtomic({ ...policy, skills: { ...policy.skills, [safeName]: entry } });
    });
  }

  revokeLocalSkill(name: string, version: string, reason = 'Locally revoked'): Promise<LocalPolicyDocument> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(name, 'skill');
      const safeVer = assertSafeAssetVersion(version);
      const policy = this.getLocalPolicy();
      const existing: LocalAssetPolicyEntry = policy.skills[safeName]
        ? {
            ...policy.skills[safeName]!,
            locallyRevokedVersions: [...new Set([...policy.skills[safeName]!.locallyRevokedVersions, safeVer])],
            versions: { ...policy.skills[safeName]!.versions },
          }
        : { enabledVersion: null, previousEnabledVersion: null, locallyRevokedVersions: [safeVer], versions: {} };
      const nowIso = new Date(this.clock.now()).toISOString();
      existing.versions[safeVer] = {
        version: safeVer,
        snapshotHash: existing.versions[safeVer]?.snapshotHash ?? 'unknown',
        state: 'revoked_local',
        permissionUpgrade: false,
        revocationReason: reason,
        updatedAt: nowIso,
      };
      if (existing.enabledVersion === safeVer) existing.enabledVersion = null;
      return this.saveLocalPolicyAtomic({ ...policy, skills: { ...policy.skills, [safeName]: existing } });
    });
  }

  revokeGlobalSkill(input: {
    readonly name: string;
    readonly version: string;
    readonly revokedBy: string;
    readonly reason: string;
    readonly remote?: string;
    readonly branch?: string;
  }): Promise<{
    readonly tombstone: ToolRevocationTombstone;
    readonly tombstonePath: string;
    readonly propagation: TombstonePropagationStatus;
  }> {
    return this.enqueueWrite(() => {
      const safeName = assertSafeAssetName(input.name, 'skill');
      const safeVer = assertSafeAssetVersion(input.version);
      this.ensureDirectoryLayout();
      const skillDir = join(this.skillsDir, safeName, safeVer);
      let snapshotHash: string | null = null;
      if (existsSync(skillDir)) {
        try {
          snapshotHash = computeDirectorySnapshotHash(skillDir);
        } catch {
          snapshotHash = null;
        }
      }
      const tombstone = ToolRevocationTombstoneSchema.parse({
        assetType: 'skill',
        name: safeName,
        version: safeVer,
        snapshotHash,
        revokedBy: input.revokedBy,
        reason: input.reason,
        revokedAt: new Date(this.clock.now()).toISOString(),
      });
      const dest = this.tombstonePath('skill', safeName, safeVer);
      const tmp = join(this.stagingDir, `tomb-skill-${randomUUID().slice(0, 8)}.json`);
      writeFileSync(tmp, `${JSON.stringify(tombstone, null, 2)}\n`, 'utf8');
      renameSync(tmp, dest);
      this.reconcileLocalPolicyWithCommons();
      const propagation = this.propagateTombstoneToGit(
        dest,
        `revoke(skill): ${safeName}@${safeVer} (${input.reason})`,
        {
          ...(input.remote ? { remote: input.remote } : {}),
          ...(input.branch ? { branch: input.branch } : {}),
        },
      );
      return { tombstone, tombstonePath: dest, propagation };
    });
  }

  /**
   * Stage 1 Sync (`agora commons sync` / Rev 2.3 §6.2 #1):
   *  - Pulls latest commits from Git remote (when configured/available) using fast-forward only.
   *  - If remote is unreachable or pull fails, preserves the previous working tree & enabled versions untouched!
   *  - Always reconciles tombstones + local-policy.json and rebuilds derived FTS5/_index.md indexes.
   */
  sync(options?: { readonly remote?: string; readonly branch?: string }): Promise<CommonsSyncResult> {
    return this.enqueueWrite(() => {
      this.ensureDirectoryLayout();
      const isGitRepo = existsSync(join(this.commonsDir, '.git'));
      const runGit = (args: readonly string[]): string =>
        execFileSync('git', args, {
          cwd: this.commonsDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15_000,
        }).trim();

      let previousHead: string | null = null;
      let currentHead: string | null = null;
      let gitSynced = false;
      let gitError: string | null = null;

      if (isGitRepo) {
        try {
          previousHead = runGit(['rev-parse', 'HEAD']);
        } catch {
          previousHead = null;
        }

        const remoteTarget = options?.remote?.trim() || this.gitRemote || 'origin';
        let hasRemote = Boolean(options?.remote?.trim() || this.gitRemote);
        if (!hasRemote) {
          try {
            const remotes = runGit(['remote']);
            hasRemote = remotes.split(/\s+/).includes('origin');
          } catch {
            hasRemote = false;
          }
        }

        if (hasRemote) {
          try {
            let targetBranch = options?.branch?.trim() ?? '';
            if (!targetBranch && previousHead) {
              try {
                const abbrev = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
                if (abbrev && abbrev !== 'HEAD') targetBranch = abbrev;
              } catch {
                targetBranch = '';
              }
            }
            const fetchArgs = targetBranch
              ? ['fetch', '--no-tags', remoteTarget, targetBranch]
              : ['fetch', '--no-tags', remoteTarget];
            runGit(fetchArgs);
            runGit(['merge', '--ff-only', 'FETCH_HEAD']);
            currentHead = runGit(['rev-parse', 'HEAD']);
            gitSynced = true;
          } catch (err) {
            gitError = err instanceof Error ? err.message : String(err);
            // Safely abort any partial merge and preserve previousHead untouched!
            try {
              runGit(['merge', '--abort']);
            } catch {
              // ignore if no merge in progress
            }
            try {
              currentHead = runGit(['rev-parse', 'HEAD']);
            } catch {
              currentHead = previousHead;
            }
          }
        } else {
          currentHead = previousHead;
        }
      } else if (options?.remote?.trim() || this.gitRemote) {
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
        toolsDiscovered: policyRes.toolsDiscovered,
        skillsDiscovered: policyRes.skillsDiscovered,
        pendingLocalEnablement: policyRes.pendingLocalEnablement,
        revokedByTombstone: policyRes.revokedByTombstone,
        ...(gitError ? { error: gitError } : {}),
      };
    });
  }

  private mapIndexEntryRow(r: Record<string, unknown>): KnowledgeSearchHit {
    return {
      id: String(r.id),
      title: String(r.title),
      kind: String(r.kind) as KnowledgeKind,
      scope: String(r.scope),
      layer: 'L2',
      status: String(r.status) as KnowledgeStatus,
      effectiveStatus: String(r.effective_status) as KnowledgeStatus,
      tags: JSON.parse(String(r.tags_json)) as string[],
      links: JSON.parse(String(r.links_json)) as string[],
      backlinks: JSON.parse(String(r.backlinks_json)) as string[],
      supersedes: JSON.parse(String(r.supersedes_json)) as string[],
      divergedWith: JSON.parse(String(r.diverged_with_json)) as string[],
      author: String(r.author),
      reviewedBy: r.reviewed_by === null ? null : String(r.reviewed_by),
      updatedAt: String(r.updated_at),
      score: r.rank_score !== undefined ? Number(r.rank_score) : undefined,
      snippet: String(r.body ?? '').slice(0, 200),
      filePath: String(r.file_path),
      snapshotHash: String(r.snapshot_hash),
    };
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
