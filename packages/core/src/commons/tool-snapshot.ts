import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type SkillManifest,
  SkillManifestSchema,
  type ToolFilesystemPermission,
  type ToolManifest,
  ToolManifestSchema,
  type ToolPermissions,
} from '@agora/protocol';
import YAML from 'yaml';
import { AgoraCoreError } from '../errors.js';

const FS_RANK: Record<ToolFilesystemPermission, number> = {
  none: 0,
  'read-only': 1,
  'workspace-write': 2,
};

const RANK_TO_FS: readonly ToolFilesystemPermission[] = ['none', 'read-only', 'workspace-write'];

export function compareFilesystemPermission(
  a: ToolFilesystemPermission,
  b: ToolFilesystemPermission,
): number {
  return FS_RANK[a] - FS_RANK[b];
}

export function isPermissionUpgrade(
  prev: ToolPermissions | undefined,
  next: ToolPermissions,
): boolean {
  if (!prev) return false;
  return FS_RANK[next.filesystem] > FS_RANK[prev.filesystem] || (!prev.network && next.network);
}

/**
 * Computes `tool ∩ caller ∩ localPolicy` (Rev 2.3 §6.2 #4).
 * Fails closed (`allowed: false`) whenever caller or local policy caps effective permissions
 * strictly below what the tool declares it requires.
 */
export function evaluateToolPermissionIntersection(params: {
  readonly tool: ToolPermissions;
  readonly caller: ToolPermissions;
  readonly localPolicy: ToolPermissions;
}): {
  readonly effective: ToolPermissions;
  readonly allowed: boolean;
  readonly reason?: string;
} {
  const minFsRank = Math.min(
    FS_RANK[params.tool.filesystem],
    FS_RANK[params.caller.filesystem],
    FS_RANK[params.localPolicy.filesystem],
  );
  const effectiveFs = RANK_TO_FS[minFsRank]!;
  const effectiveNet = params.tool.network && params.caller.network && params.localPolicy.network;
  const effective: ToolPermissions = {
    filesystem: effectiveFs,
    network: effectiveNet,
  };

  if (FS_RANK[effectiveFs] < FS_RANK[params.tool.filesystem]) {
    return {
      effective,
      allowed: false,
      reason: `Tool requires filesystem="${params.tool.filesystem}", but intersection with caller ("${params.caller.filesystem}") and localPolicy ("${params.localPolicy.filesystem}") only permits "${effectiveFs}"`,
    };
  }
  if (params.tool.network && !effectiveNet) {
    return {
      effective,
      allowed: false,
      reason: `Tool requires network=true, but intersection with caller (${String(params.caller.network)}) and localPolicy (${String(params.localPolicy.network)}) denies network access`,
    };
  }
  return { effective, allowed: true };
}

export function assertSafeAssetName(name: string, kind: 'tool' | 'skill'): string {
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(name)) {
    throw new AgoraCoreError('INVALID_ASSET_NAME', 400, `Invalid ${kind} name "${name}"`);
  }
  return name;
}

export function assertSafeAssetVersion(version: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version) || version.includes('..')) {
    throw new AgoraCoreError('INVALID_ASSET_VERSION', 400, `Invalid asset version "${version}"`);
  }
  return version;
}

export function assertSafeRelativePath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    !normalized ||
    isAbsolute(normalized) ||
    normalized.includes('\0') ||
    normalized.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new AgoraCoreError('INVALID_SNAPSHOT_PATH', 400, `Unsafe relative file path "${relPath}" in snapshot`);
  }
  return normalized;
}

function isInsideRoot(target: string, root: string): boolean {
  const r = resolve(root);
  const t = resolve(target);
  return t === r || t.startsWith(`${r}${sep}`);
}

/** Recursively collects sorted relative file paths inside `rootDir`, rejecting symlinks escaping `rootDir`. */
export function listSnapshotRelativeFiles(rootDir: string): string[] {
  const canonicalRoot = realpathSync(resolve(rootDir));
  const files: string[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === '.git' || entry === '.agora-snapshot.json') continue;
      const fullPath = join(dir, entry);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        const real = realpathSync(fullPath);
        if (!isInsideRoot(real, canonicalRoot)) {
          throw new AgoraCoreError(
            'UNSAFE_SNAPSHOT_SYMLINK',
            400,
            `Snapshot symlink "${entry}" escapes snapshot root`,
          );
        }
        throw new AgoraCoreError(
          'UNSAFE_SNAPSHOT_SYMLINK',
          400,
          `Symlinks are forbidden inside immutable tool/skill snapshots ("${entry}")`,
        );
      }
      if (stat.isDirectory()) {
        walk(fullPath);
      } else if (stat.isFile()) {
        const rel = relative(canonicalRoot, fullPath).replace(/\\/g, '/');
        files.push(rel);
      }
    }
  };

  walk(canonicalRoot);
  return files.sort();
}

function normalizeManifestBytesForHash(relPath: string, raw: Buffer): Buffer {
  if (relPath !== 'tool.yaml' && relPath !== 'skill.yaml') return raw;
  try {
    const parsed = YAML.parse(raw.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const clone = { ...(parsed as Record<string, unknown>) };
      delete clone.snapshotHash;
      return Buffer.from(YAML.stringify(clone, { sortMapEntries: true }), 'utf8');
    }
  } catch {
    // fall back to raw bytes
  }
  return raw;
}

/** Computes deterministic SHA-256 over a sorted map of relative paths -> file contents (I1–I3 idempotency). */
export function computeFileMapDigest(files: Readonly<Record<string, string | Buffer>>): string {
  const hash = createHash('sha256');
  for (const key of Object.keys(files).sort()) {
    const raw = files[key]!;
    const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    hash.update(`FILE:${key}\n${bytes.length}\n`);
    hash.update(bytes);
    hash.update('\n');
  }
  return hash.digest('hex');
}

/** Computes deterministic SHA-256 over a UTF-8 string (e.g. SKILL.md body). */
export function computeTextDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Computes deterministic SHA-256 over all sorted relative files & normalized manifest inside a snapshot directory. */
export function computeDirectorySnapshotHash(rootDir: string): string {
  const canonicalRoot = realpathSync(resolve(rootDir));
  const relFiles = listSnapshotRelativeFiles(canonicalRoot);
  const hash = createHash('sha256');
  for (const rel of relFiles) {
    const full = join(canonicalRoot, rel);
    const bytes = normalizeManifestBytesForHash(rel, readFileSync(full));
    hash.update(`FILE:${rel}\n`);
    hash.update(String(bytes.length));
    hash.update('\n');
    hash.update(bytes);
    hash.update('\n');
  }
  return hash.digest('hex');
}

export function copyDirectoryImmutable(srcDir: string, dstDir: string): string[] {
  const canonicalSrc = realpathSync(resolve(srcDir));
  const relFiles = listSnapshotRelativeFiles(canonicalSrc);
  mkdirSync(dstDir, { recursive: true });
  for (const rel of relFiles) {
    assertSafeRelativePath(rel);
    const srcPath = join(canonicalSrc, rel);
    const dstPath = join(dstDir, rel);
    mkdirSync(dirname(dstPath), { recursive: true });
    writeFileSync(dstPath, readFileSync(srcPath));
  }
  return relFiles;
}

export function writeSnapshotFiles(
  targetDir: string,
  files: Readonly<Record<string, string | Buffer>>,
): void {
  mkdirSync(targetDir, { recursive: true });
  for (const [rawRel, content] of Object.entries(files)) {
    const rel = assertSafeRelativePath(rawRel);
    const full = join(targetDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    if (typeof content === 'string') {
      writeFileSync(full, content, 'utf8');
    } else {
      writeFileSync(full, content);
    }
  }
}

export interface ParsedToolSnapshot {
  readonly manifest: ToolManifest;
  readonly snapshotHash: string;
  readonly snapshotDir: string;
  readonly files: readonly string[];
}

export function parseToolSnapshotDir(snapshotDir: string): ParsedToolSnapshot {
  const absDir = resolve(snapshotDir);
  const manifestPath = join(absDir, 'tool.yaml');
  if (!existsSync(manifestPath)) {
    throw new AgoraCoreError('INVALID_TOOL_SNAPSHOT', 400, `Missing tool.yaml in "${absDir}"`);
  }
  const rawYaml = readFileSync(manifestPath, 'utf8');
  const parsedRaw = YAML.parse(rawYaml);
  const parsed = ToolManifestSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new AgoraCoreError(
      'INVALID_TOOL_MANIFEST',
      400,
      `Invalid tool.yaml manifest: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const manifest = parsed.data;
  assertSafeAssetName(manifest.name, 'tool');
  assertSafeAssetVersion(manifest.version);
  const safeEntry = assertSafeRelativePath(manifest.entry);
  const safeTestEntry = assertSafeRelativePath(manifest.testEntry);
  if (!existsSync(join(absDir, safeEntry))) {
    throw new AgoraCoreError('MISSING_TOOL_ENTRY', 400, `Declared tool entry "${safeEntry}" does not exist in snapshot`);
  }
  if (!existsSync(join(absDir, safeTestEntry))) {
    throw new AgoraCoreError(
      'MISSING_TOOL_TEST',
      400,
      `Mandatory tool test entry "${safeTestEntry}" does not exist in snapshot`,
    );
  }
  const files = listSnapshotRelativeFiles(absDir);
  const snapshotHash = computeDirectorySnapshotHash(absDir);
  return {
    manifest: { ...manifest, snapshotHash },
    snapshotHash,
    snapshotDir: absDir,
    files,
  };
}

export interface ParsedSkillSnapshot {
  readonly manifest: SkillManifest;
  readonly skillMarkdown: string;
  readonly snapshotHash: string;
  readonly snapshotDir: string;
  readonly files: readonly string[];
}

export function parseSkillSnapshotDir(snapshotDir: string): ParsedSkillSnapshot {
  const absDir = resolve(snapshotDir);
  const manifestPath = join(absDir, 'skill.yaml');
  if (!existsSync(manifestPath)) {
    throw new AgoraCoreError('INVALID_SKILL_SNAPSHOT', 400, `Missing skill.yaml in "${absDir}"`);
  }
  const parsedRaw = YAML.parse(readFileSync(manifestPath, 'utf8'));
  const parsed = SkillManifestSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new AgoraCoreError(
      'INVALID_SKILL_MANIFEST',
      400,
      `Invalid skill.yaml manifest: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const manifest = parsed.data;
  assertSafeAssetName(manifest.name, 'skill');
  assertSafeAssetVersion(manifest.version);
  const safeEntry = assertSafeRelativePath(manifest.entry);
  const entryPath = join(absDir, safeEntry);
  if (!existsSync(entryPath)) {
    throw new AgoraCoreError('MISSING_SKILL_ENTRY', 400, `Declared skill entry "${safeEntry}" does not exist in snapshot`);
  }
  const files = listSnapshotRelativeFiles(absDir);
  const snapshotHash = computeDirectorySnapshotHash(absDir);
  return {
    manifest: { ...manifest, snapshotHash },
    skillMarkdown: readFileSync(entryPath, 'utf8'),
    snapshotHash,
    snapshotDir: absDir,
    files,
  };
}
