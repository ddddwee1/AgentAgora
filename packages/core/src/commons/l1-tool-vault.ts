import { versionDirectories } from './asset-policy.js';
import { invalid, conflict } from '../support.js';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type SkillManifest, SkillManifestSchema, type ToolManifest, ToolManifestSchema } from '@agora/protocol';
import YAML from 'yaml';
import {
  assertSafeAssetName, assertSafeAssetVersion, assertSafeRelativePath, computeDirectorySnapshotHash,
  type ParsedSkillSnapshot, parseSkillSnapshotDir, type ParsedToolSnapshot, parseToolSnapshotDir,
  writeSnapshotFiles,
} from './tool-snapshot.js';

/** Keep project tool and skill versions immutable. Equal hashes are idempotent retries. */
export class ProjectToolVault {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = resolve(baseDir);
  }

  private getProjectToolsDir(projectId: string): string {
    return join(this.baseDir, 'projects', projectId, 'vault', 'tools');
  }

  private getProjectSkillsDir(projectId: string): string {
    return join(this.baseDir, 'projects', projectId, 'vault', 'skills');
  }

  getToolVersionDir(projectId: string, name: string, version: string): string {
    return join(
      this.getProjectToolsDir(projectId),
      assertSafeAssetName(name, 'tool'),
      assertSafeAssetVersion(version),
    );
  }

  getSkillVersionDir(projectId: string, name: string, version: string): string {
    return join(
      this.getProjectSkillsDir(projectId),
      assertSafeAssetName(name, 'skill'),
      assertSafeAssetVersion(version),
    );
  }

  registerToolSnapshot(input: {
    readonly projectId: string;
    readonly manifest: Omit<ToolManifest, 'scope' | 'snapshotHash'> & { readonly scope?: string };
    readonly files: Readonly<Record<string, string | Buffer>>;
  }): ParsedToolSnapshot {
    const validatedManifest = ToolManifestSchema.parse({
      ...input.manifest,
      scope: `project:${input.projectId}`,
    });
    const safeName = assertSafeAssetName(validatedManifest.name, 'tool');
    const safeVer = assertSafeAssetVersion(validatedManifest.version);
    const safeEntry = assertSafeRelativePath(validatedManifest.entry);
    const safeTestEntry = assertSafeRelativePath(validatedManifest.testEntry);

    const normalizedFiles: Record<string, string | Buffer> = {};
    for (const [k, v] of Object.entries(input.files)) {
      normalizedFiles[assertSafeRelativePath(k)] = v;
    }
    if (!(safeEntry in normalizedFiles))
      invalid('MISSING_TOOL_ENTRY', `Tool entry file "${safeEntry}" must be provided in files`);
    if (!(safeTestEntry in normalizedFiles))
      invalid('MISSING_TOOL_TEST', `Mandatory test file "${safeTestEntry}" must be provided in files`);

    return this.register('tool', this.getProjectToolsDir(input.projectId), validatedManifest, normalizedFiles,
      parseToolSnapshotDir, `L1 tool "${safeName}@${safeVer}" already exists in project "${input.projectId}" with different content; bump version`);
  }

  private register<T extends { snapshotHash: string }>(kind: 'tool' | 'skill', root: string,
    manifest: ToolManifest | SkillManifest, files: Readonly<Record<string, string | Buffer>>,
    parse: (dir: string) => T, error: string): T {
    const { name, version } = manifest;
    const target = join(root, name, version);
    const stage = join(root, `.staging-${name}-${version}-${Date.now()}`);
    const write = (dir: string, data: typeof manifest) =>
      writeFileSync(join(dir, kind + '.yaml'), YAML.stringify(data, { sortMapEntries: true }), 'utf8');
    mkdirSync(stage, { recursive: true });
    try {
      writeSnapshotFiles(stage, files);
      const canonical = { ...manifest };
      delete canonical.snapshotHash;
      write(stage, canonical);
      canonical.snapshotHash = computeDirectorySnapshotHash(stage);
      write(stage, canonical);
      if (existsSync(target)) {
        const existing = parse(target);
        if (existing.snapshotHash === canonical.snapshotHash) return existing;
        conflict(kind === 'tool' ? 'L1_TOOL_VERSION_CONFLICT' : 'L1_SKILL_VERSION_CONFLICT', error);
      }
      mkdirSync(join(root, name), { recursive: true });
      writeSnapshotFiles(target, files);
      write(target, canonical);
      return parse(target);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }

  readToolSnapshot(projectId: string, name: string, version: string): ParsedToolSnapshot | null {
    const dir = this.getToolVersionDir(projectId, name, version);
    if (!existsSync(dir)) return null;
    return parseToolSnapshotDir(dir);
  }

  listToolSnapshots(projectId: string, name?: string): ParsedToolSnapshot[] {
    const root = this.getProjectToolsDir(projectId);
    if (!existsSync(root)) return [];
    const results: ParsedToolSnapshot[] = [];
    for (const dir of versionDirectories(root, name, true)) {
      try {
        results.push(parseToolSnapshotDir(dir));
      } catch {
        // Ignore malformed snapshots independently.
      }
    }
    return results;
  }

  registerSkillSnapshot(input: {
    readonly projectId: string;
    readonly manifest: Omit<SkillManifest, 'scope' | 'snapshotHash'> & { readonly scope?: string };
    readonly skillMarkdown: string;
    readonly extraFiles?: Readonly<Record<string, string | Buffer>>;
  }): ParsedSkillSnapshot {
    const validatedManifest = SkillManifestSchema.parse({
      ...input.manifest,
      scope: `project:${input.projectId}`,
    });
    const safeName = assertSafeAssetName(validatedManifest.name, 'skill');
    const safeVer = assertSafeAssetVersion(validatedManifest.version);
    const safeEntry = assertSafeRelativePath(validatedManifest.entry);

    const files: Record<string, string | Buffer> = {
      ...(input.extraFiles ?? {}),
      [safeEntry]: input.skillMarkdown,
    };

    return this.register('skill', this.getProjectSkillsDir(input.projectId), validatedManifest, files,
      parseSkillSnapshotDir, `L1 skill "${safeName}@${safeVer}" already exists with different content; bump version`);
  }

  readSkillSnapshot(projectId: string, name: string, version: string): ParsedSkillSnapshot | null {
    const dir = this.getSkillVersionDir(projectId, name, version);
    if (!existsSync(dir)) return null;
    return parseSkillSnapshotDir(dir);
  }
}
