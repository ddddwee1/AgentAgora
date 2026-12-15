import { invalid } from '../support.js';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type SkillManifest, SkillManifestSchema, type ToolFilesystemPermission, type ToolManifest,
  ToolManifestSchema, type ToolPermissions,
} from '@agora/protocol';
import YAML from 'yaml';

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

/** Deny invocation if either the caller or local policy caps a required permission. */
export function evaluateToolPermissionIntersection(params: {
  readonly tool: ToolPermissions;
  readonly caller: ToolPermissions;
  readonly localPolicy: ToolPermissions;
}): {
  readonly effective: ToolPermissions;
  readonly allowed: boolean;
  readonly reason?: string;
} {
  const { tool, caller, localPolicy } = params;
  const limits = [tool, caller, localPolicy];
  const filesystem = RANK_TO_FS[Math.min(...limits.map(p => FS_RANK[p.filesystem]))]!;
  const network = limits.every(p => p.network);
  const effective = { filesystem, network };
  const refused = (reason: string) => ({ effective, allowed: false, reason });
  if (FS_RANK[filesystem] < FS_RANK[tool.filesystem]) {
    return refused(`Tool requires filesystem="${tool.filesystem}", but intersection with caller ("${caller.filesystem}") and localPolicy ("${localPolicy.filesystem}") only permits "${filesystem}"`);
  }
  if (tool.network && !network) {
    return refused(`Tool requires network=true, but intersection with caller (${caller.network}) and localPolicy (${localPolicy.network}) denies network access`);
  }
  return { effective, allowed: true };
}

export function assertSafeAssetName(name: string, kind: 'tool' | 'skill'): string {
  if (!/^[a-z][a-z0-9_-]{1,63}$/.test(name)) invalid('INVALID_ASSET_NAME', `Invalid ${kind} name "${name}"`);
  return name;
}

export function assertSafeAssetVersion(version: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(version) || version.includes('..'))
    invalid('INVALID_ASSET_VERSION', `Invalid asset version "${version}"`);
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
    invalid('INVALID_SNAPSHOT_PATH', `Unsafe relative file path "${relPath}" in snapshot`);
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
        if (!isInsideRoot(real, canonicalRoot))
          invalid('UNSAFE_SNAPSHOT_SYMLINK', `Snapshot symlink "${entry}" escapes snapshot root`);
        invalid('UNSAFE_SNAPSHOT_SYMLINK', `Symlinks are forbidden inside immutable tool/skill snapshots ("${entry}")`);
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

function digestFiles(paths: readonly string[], read: (path: string) => Buffer | string) {
  const hash = createHash('sha256');
  for (const path of paths) {
    const data = read(path);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    hash.update(`FILE:${path}\n${bytes.length}\n`).update(bytes).update('\n');
  }
  return hash.digest('hex');
}

export function computeFileMapDigest(files: Readonly<Record<string, string | Buffer>>): string {
  return digestFiles(Object.keys(files).sort(), key => files[key]!);
}

/** Computes deterministic SHA-256 over a UTF-8 string (e.g. SKILL.md body). */
export function computeTextDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Computes deterministic SHA-256 over all sorted relative files & normalized manifest inside a snapshot directory. */
export function computeDirectorySnapshotHash(rootDir: string): string {
  const canonicalRoot = realpathSync(resolve(rootDir));
  return digestFiles(listSnapshotRelativeFiles(canonicalRoot), rel =>
    normalizeManifestBytesForHash(rel, readFileSync(join(canonicalRoot, rel))));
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
    writeFileSync(full, content);
  }
}

interface ManifestError {
  issues: readonly { path: (string | number)[]; message: string }[];
}

interface Snapshot<M> {
  readonly manifest: M;
  readonly snapshotHash: string;
  readonly snapshotDir: string;
  readonly files: readonly string[];
}

export interface ParsedToolSnapshot extends Snapshot<ToolManifest> {}
export interface ParsedSkillSnapshot extends Snapshot<SkillManifest> {
  readonly skillMarkdown: string;
}

function parseSnapshot<M extends ToolManifest | SkillManifest>(dir: string, kind: 'tool' | 'skill',
  schema: { safeParse(input: unknown): { success: true; data: M } | { success: false; error: ManifestError } },
  validate: (manifest: M, root: string) => void): Snapshot<M> {
  const snapshotDir = resolve(dir);
  const path = join(snapshotDir, kind + '.yaml');
  const prefix = kind.toUpperCase();
  if (!existsSync(path)) invalid(`INVALID_${prefix}_SNAPSHOT`, `Missing ${kind}.yaml in "${snapshotDir}"`);
  const parsed = schema.safeParse(YAML.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) {
    const why = parsed.error.issues.map(i => i.path.join('.') + ': ' + i.message).join('; ');
    invalid(`INVALID_${prefix}_MANIFEST`, `Invalid ${kind}.yaml manifest: ${why}`);
  }
  const manifest = parsed.data;
  assertSafeAssetName(manifest.name, kind);
  assertSafeAssetVersion(manifest.version);
  validate(manifest, snapshotDir);
  const files = listSnapshotRelativeFiles(snapshotDir);
  const snapshotHash = computeDirectorySnapshotHash(snapshotDir);
  return { manifest: { ...manifest, snapshotHash }, snapshotHash, snapshotDir, files };
}

export function parseToolSnapshotDir(snapshotDir: string): ParsedToolSnapshot {
  return parseSnapshot<ToolManifest>(snapshotDir, 'tool', ToolManifestSchema, (manifest, root) => {
    const entry = assertSafeRelativePath(manifest.entry);
    const test = assertSafeRelativePath(manifest.testEntry);
    if (!existsSync(join(root, entry)))
      invalid('MISSING_TOOL_ENTRY', `Declared tool entry "${entry}" does not exist in snapshot`);
    if (!existsSync(join(root, test)))
      invalid('MISSING_TOOL_TEST', `Mandatory tool test entry "${test}" does not exist in snapshot`);
  });
}

export function parseSkillSnapshotDir(snapshotDir: string): ParsedSkillSnapshot {
  let path = '';
  const result = parseSnapshot<SkillManifest>(snapshotDir, 'skill', SkillManifestSchema, (manifest, root) => {
    const entry = assertSafeRelativePath(manifest.entry);
    path = join(root, entry);
    if (!existsSync(path)) invalid('MISSING_SKILL_ENTRY', `Declared skill entry "${entry}" does not exist in snapshot`);
  });
  return { ...result, skillMarkdown: readFileSync(path, 'utf8') };
}
