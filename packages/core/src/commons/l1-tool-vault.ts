import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type SkillManifest,
  SkillManifestSchema,
  type ToolManifest,
  ToolManifestSchema,
} from '@agora/protocol';
import YAML from 'yaml';
import { AgoraCoreError } from '../errors.js';
import {
  assertSafeAssetName,
  assertSafeAssetVersion,
  assertSafeRelativePath,
  computeDirectorySnapshotHash,
  type ParsedSkillSnapshot,
  parseSkillSnapshotDir,
  type ParsedToolSnapshot,
  parseToolSnapshotDir,
  writeSnapshotFiles,
} from './tool-snapshot.js';

/**
 * Project-scoped L1 private Tool & Skill Vault (`projects/<projectId>/vault/tools/` & `skills/`).
 * Freezes immutable candidate snapshots (code + `tool.yaml` + optional lockfile + mandatory `testEntry`)
 * with deterministic SHA-256 hashes bound across self-test, PM review, L2 nomination, and execution.
 */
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
    if (!(safeEntry in normalizedFiles)) {
      throw new AgoraCoreError('MISSING_TOOL_ENTRY', 400, `Tool entry file "${safeEntry}" must be provided in files`);
    }
    if (!(safeTestEntry in normalizedFiles)) {
      throw new AgoraCoreError(
        'MISSING_TOOL_TEST',
        400,
        `Mandatory test file "${safeTestEntry}" must be provided in files`,
      );
    }

    const targetDir = this.getToolVersionDir(input.projectId, safeName, safeVer);
    const stagingDir = join(
      this.getProjectToolsDir(input.projectId),
      `.staging-${safeName}-${safeVer}-${Date.now()}`,
    );
    mkdirSync(stagingDir, { recursive: true });
    try {
      writeSnapshotFiles(stagingDir, normalizedFiles);
      const manifestWithoutHash = { ...validatedManifest };
      delete manifestWithoutHash.snapshotHash;
      writeFileSync(join(stagingDir, 'tool.yaml'), YAML.stringify(manifestWithoutHash, { sortMapEntries: true }), 'utf8');
      const snapshotHash = computeDirectorySnapshotHash(stagingDir);
      const finalManifest: ToolManifest = { ...validatedManifest, snapshotHash };
      writeFileSync(join(stagingDir, 'tool.yaml'), YAML.stringify(finalManifest, { sortMapEntries: true }), 'utf8');

      if (existsSync(targetDir)) {
        const existing = parseToolSnapshotDir(targetDir);
        if (existing.snapshotHash === snapshotHash) {
          return existing;
        }
        throw new AgoraCoreError(
          'L1_TOOL_VERSION_CONFLICT',
          409,
          `L1 tool "${safeName}@${safeVer}" already exists in project "${input.projectId}" with different content; bump version`,
        );
      }

      mkdirSync(join(this.getProjectToolsDir(input.projectId), safeName), { recursive: true });
      writeSnapshotFiles(targetDir, normalizedFiles);
      writeFileSync(join(targetDir, 'tool.yaml'), YAML.stringify(finalManifest, { sortMapEntries: true }), 'utf8');
      return parseToolSnapshotDir(targetDir);
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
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
    for (const toolName of readdirSync(root).sort()) {
      if (toolName.startsWith('.')) continue;
      if (name && toolName !== name) continue;
      const toolBase = join(root, toolName);
      if (!statSync(toolBase).isDirectory()) continue;
      for (const ver of readdirSync(toolBase).sort()) {
        if (ver.startsWith('.')) continue;
        const verDir = join(toolBase, ver);
        if (!statSync(verDir).isDirectory()) continue;
        try {
          results.push(parseToolSnapshotDir(verDir));
        } catch {
          // skip malformed
        }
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

    const targetDir = this.getSkillVersionDir(input.projectId, safeName, safeVer);
    const stagingDir = join(
      this.getProjectSkillsDir(input.projectId),
      `.staging-${safeName}-${safeVer}-${Date.now()}`,
    );
    mkdirSync(stagingDir, { recursive: true });
    try {
      writeSnapshotFiles(stagingDir, files);
      const manifestWithoutHash = { ...validatedManifest };
      delete manifestWithoutHash.snapshotHash;
      writeFileSync(join(stagingDir, 'skill.yaml'), YAML.stringify(manifestWithoutHash, { sortMapEntries: true }), 'utf8');
      const snapshotHash = computeDirectorySnapshotHash(stagingDir);
      const finalManifest: SkillManifest = { ...validatedManifest, snapshotHash };
      writeFileSync(join(stagingDir, 'skill.yaml'), YAML.stringify(finalManifest, { sortMapEntries: true }), 'utf8');

      if (existsSync(targetDir)) {
        const existing = parseSkillSnapshotDir(targetDir);
        if (existing.snapshotHash === snapshotHash) return existing;
        throw new AgoraCoreError(
          'L1_SKILL_VERSION_CONFLICT',
          409,
          `L1 skill "${safeName}@${safeVer}" already exists with different content; bump version`,
        );
      }
      mkdirSync(join(this.getProjectSkillsDir(input.projectId), safeName), { recursive: true });
      writeSnapshotFiles(targetDir, files);
      writeFileSync(join(targetDir, 'skill.yaml'), YAML.stringify(finalManifest, { sortMapEntries: true }), 'utf8');
      return parseSkillSnapshotDir(targetDir);
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  readSkillSnapshot(projectId: string, name: string, version: string): ParsedSkillSnapshot | null {
    const dir = this.getSkillVersionDir(projectId, name, version);
    if (!existsSync(dir)) return null;
    return parseSkillSnapshotDir(dir);
  }
}
