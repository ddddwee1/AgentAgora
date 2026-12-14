import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { ToolManifest, ToolPermissions, ToolSelfTestReport } from '@agora/protocol';
import { AgoraCoreError } from '../errors.js';
import { assertSafeRelativePath, computeDirectorySnapshotHash } from './tool-snapshot.js';

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const SELF_TEST_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Validates tool input arguments against a JSON Schema subset (`type`, `required`, `properties`,
 * `additionalProperties`, `enum`, `items`, `minLength`, `maxLength`, `minimum`, `maximum`).
 */
export function validateToolInputAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$',
): void {
  if (!schema || typeof schema !== 'object') return;

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((opt) => Object.is(opt, value));
    if (!matched) {
      throw new AgoraCoreError(
        'INVALID_TOOL_INPUT',
        400,
        `Tool input at "${path}" must be one of ${JSON.stringify(schema.enum)}`,
      );
    }
  }

  const expectedType = schema.type;
  if (typeof expectedType === 'string') {
    const ok =
      (expectedType === 'null' && value === null) ||
      (expectedType === 'boolean' && typeof value === 'boolean') ||
      (expectedType === 'string' && typeof value === 'string') ||
      (expectedType === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
      (expectedType === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
      (expectedType === 'array' && Array.isArray(value)) ||
      (expectedType === 'object' && typeof value === 'object' && value !== null && !Array.isArray(value));
    if (!ok) {
      throw new AgoraCoreError(
        'INVALID_TOOL_INPUT',
        400,
        `Tool input at "${path}" expected type "${expectedType}", received ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
      );
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      throw new AgoraCoreError(
        'INVALID_TOOL_INPUT',
        400,
        `Tool input at "${path}" length ${value.length} < minLength ${schema.minLength}`,
      );
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      throw new AgoraCoreError(
        'INVALID_TOOL_INPUT',
        400,
        `Tool input at "${path}" length ${value.length} > maxLength ${schema.maxLength}`,
      );
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      throw new AgoraCoreError('INVALID_TOOL_INPUT', 400, `Tool input at "${path}" value ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      throw new AgoraCoreError('INVALID_TOOL_INPUT', 400, `Tool input at "${path}" value ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
    for (let i = 0; i < value.length; i++) {
      validateToolInputAgainstSchema(value[i], schema.items as Record<string, unknown>, `${path}[${i}]`);
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !(reqKey in obj)) {
          throw new AgoraCoreError(
            'INVALID_TOOL_INPUT',
            400,
            `Tool input missing required field "${path === '$' ? reqKey : `${path}.${reqKey}`}"`,
          );
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : undefined;
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in obj && obj[k] !== undefined) {
          validateToolInputAgainstSchema(obj[k], propSchema, `${path}.${k}`);
        }
      }
    }
    if (schema.additionalProperties === false && props) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) {
          throw new AgoraCoreError(
            'INVALID_TOOL_INPUT',
            400,
            `Tool input contains disallowed additional property "${path}.${k}"`,
          );
        }
      }
    }
  }
}

function buildRuntimeCommand(
  runtime: ToolManifest['runtime'],
  entryAbsPath: string,
): { readonly command: string; readonly args: string[] } {
  const ext = extname(entryAbsPath).toLowerCase();
  if (runtime === 'node') {
    if (ext === '.ts' || ext === '.mts') {
      return { command: process.execPath, args: ['--experimental-strip-types', entryAbsPath] };
    }
    return { command: process.execPath, args: [entryAbsPath] };
  }
  if (runtime === 'python3') {
    return { command: 'python3', args: [entryAbsPath] };
  }
  if (runtime === 'bash') {
    return { command: '/bin/bash', args: ['-euo', 'pipefail', entryAbsPath] };
  }
  return { command: entryAbsPath, args: [] };
}

function buildSanitizedEnv(params: {
  readonly sandboxTempDir: string;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly snapshotHash: string;
  readonly snapshotDir: string;
  readonly permissions: ToolPermissions;
  readonly allowedRoots: readonly string[];
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    HOME: params.sandboxTempDir,
    TMPDIR: params.sandboxTempDir,
    AGORA_TOOL_NAME: params.toolName,
    AGORA_TOOL_VERSION: params.toolVersion,
    AGORA_TOOL_SNAPSHOT_HASH: params.snapshotHash,
    AGORA_TOOL_SNAPSHOT_DIR: params.snapshotDir,
    AGORA_TOOL_FS_MODE: params.permissions.filesystem,
    AGORA_TOOL_NETWORK: params.permissions.network ? '1' : '0',
    AGORA_TOOL_ALLOWED_ROOTS: JSON.stringify(params.allowedRoots),
  };
  if (!params.permissions.network) {
    env.AGORA_NO_NETWORK = '1';
  }
  return env;
}

interface SpawnCapturedResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly outputTruncated: boolean;
}

/**
 * Spawns a tool or test process with `shell: false`, JSON `stdin`, strict timeout, and bounded stdout/stderr.
 * NEVER interpolates arguments into a shell command string (Rev 2.3 §6.2 #4)!
 */
async function spawnSandboxedProcess(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdinPayload: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly onSpawned?: (pid: number | undefined) => void;
}): Promise<SpawnCapturedResult> {
  const startedAt = Date.now();
  return new Promise<SpawnCapturedResult>((resolvePromise, rejectPromise) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outputTruncated = false;
    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const child = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      env: params.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    params.onSpawned?.(child.pid);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      resolvePromise({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Math.max(0, Date.now() - startedAt),
        timedOut,
        outputTruncated,
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 250);
      killEscalationTimer.unref();
    }, params.timeoutMs);
    timeoutTimer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= params.maxOutputBytes) {
        outputTruncated = true;
        return;
      }
      const remaining = params.maxOutputBytes - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (slice.length < chunk.length) outputTruncated = true;
      stdoutBytes += slice.length;
      stdoutChunks.push(slice);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= params.maxOutputBytes) {
        outputTruncated = true;
        return;
      }
      const remaining = params.maxOutputBytes - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (slice.length < chunk.length) outputTruncated = true;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      rejectPromise(err);
    });

    child.on('close', (code) => {
      finish(code);
    });

    child.stdin.on('error', () => {
      // Child may exit before consuming stdin
    });
    child.stdin.end(params.stdinPayload, 'utf8');
  });
}

/**
 * Runs a candidate tool's mandatory `testEntry` inside an isolated ephemeral temp directory
 * with bounded timeout & output caps, verifying exact pinned `snapshotHash` before execution (Rev 2.3 §6.2 #2).
 */
export async function runSandboxedToolSelfTest(params: {
  readonly manifest: ToolManifest;
  readonly snapshotDir: string;
  readonly expectedSnapshotHash: string;
  readonly now?: number;
}): Promise<ToolSelfTestReport> {
  const actualHash = computeDirectorySnapshotHash(params.snapshotDir);
  if (actualHash !== params.expectedSnapshotHash) {
    throw new AgoraCoreError(
      'TOOL_SNAPSHOT_TAMPERED',
      409,
      `Tool snapshot "${params.manifest.name}@${params.manifest.version}" hash mismatch before self-test`,
    );
  }
  const safeTestEntry = assertSafeRelativePath(params.manifest.testEntry);
  const testAbsPath = resolve(params.snapshotDir, safeTestEntry);
  if (!existsSync(testAbsPath)) {
    throw new AgoraCoreError('MISSING_TOOL_TEST', 400, `Test entry "${safeTestEntry}" missing`);
  }

  const sandboxDir = mkdtempSync(join(tmpdir(), `agora-tool-selftest-${params.manifest.name}-`));
  try {
    const { command, args } = buildRuntimeCommand(params.manifest.runtime, testAbsPath);
    const env = buildSanitizedEnv({
      sandboxTempDir: sandboxDir,
      toolName: params.manifest.name,
      toolVersion: params.manifest.version,
      snapshotHash: actualHash,
      snapshotDir: params.snapshotDir,
      permissions: { filesystem: 'none', network: false },
      allowedRoots: [sandboxDir],
    });
    const res = await spawnSandboxedProcess({
      command,
      args,
      cwd: sandboxDir,
      env,
      stdinPayload: JSON.stringify({ selfTest: true, toolEntry: resolve(params.snapshotDir, assertSafeRelativePath(params.manifest.entry)) }),
      timeoutMs: Math.min(params.manifest.timeoutSec, 60) * 1000,
      maxOutputBytes: SELF_TEST_MAX_OUTPUT_BYTES,
    });
    return {
      passed: !res.timedOut && res.exitCode === 0,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      snapshotHash: actualHash,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
      testedAt: new Date(params.now ?? Date.now()).toISOString(),
    };
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

/**
 * Executes a pinned tool snapshot via JSON `stdin` (`shell: false`), verifying snapshot integrity
 * and applying the exact effective permission intersection `tool ∩ caller ∩ localPolicy`.
 */
export async function executeSandboxedTool(params: {
  readonly manifest: ToolManifest;
  readonly snapshotDir: string;
  readonly expectedSnapshotHash: string;
  readonly effectivePermissions: ToolPermissions;
  readonly allowedRoots: readonly string[];
  readonly workingDir?: string;
  readonly input: unknown;
  readonly onSpawned?: (pid: number | undefined) => void;
}): Promise<{
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly output: unknown;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
}> {
  const actualHash = computeDirectorySnapshotHash(params.snapshotDir);
  if (actualHash !== params.expectedSnapshotHash) {
    throw new AgoraCoreError(
      'TOOL_SNAPSHOT_TAMPERED',
      409,
      `Tool snapshot "${params.manifest.name}@${params.manifest.version}" hash mismatch before execution`,
    );
  }
  validateToolInputAgainstSchema(params.input, params.manifest.inputSchema);

  const safeEntry = assertSafeRelativePath(params.manifest.entry);
  const entryAbsPath = resolve(params.snapshotDir, safeEntry);
  if (!existsSync(entryAbsPath)) {
    throw new AgoraCoreError('MISSING_TOOL_ENTRY', 400, `Tool entry "${safeEntry}" missing`);
  }

  const sandboxTempDir = mkdtempSync(join(tmpdir(), `agora-tool-run-${params.manifest.name}-`));
  try {
    const effectiveCwd =
      params.effectivePermissions.filesystem === 'none'
        ? sandboxTempDir
        : (params.workingDir && existsSync(params.workingDir) ? params.workingDir : sandboxTempDir);
    const scopedRoots =
      params.effectivePermissions.filesystem === 'none' ? [] : [...params.allowedRoots];

    const { command, args } = buildRuntimeCommand(params.manifest.runtime, entryAbsPath);
    const env = buildSanitizedEnv({
      sandboxTempDir,
      toolName: params.manifest.name,
      toolVersion: params.manifest.version,
      snapshotHash: actualHash,
      snapshotDir: params.snapshotDir,
      permissions: params.effectivePermissions,
      allowedRoots: scopedRoots,
    });

    const res = await spawnSandboxedProcess({
      command,
      args,
      cwd: effectiveCwd,
      env,
      stdinPayload: JSON.stringify(params.input ?? {}),
      timeoutMs: params.manifest.timeoutSec * 1000,
      maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
      ...(params.onSpawned ? { onSpawned: params.onSpawned } : {}),
    });

    if (res.timedOut) {
      throw new AgoraCoreError(
        'TOOL_EXECUTION_TIMEOUT',
        408,
        `Tool "${params.manifest.name}@${params.manifest.version}" timed out after ${params.manifest.timeoutSec}s`,
      );
    }

    let parsedOutput: unknown = res.stdout.trim();
    if (res.stdout.trim().length > 0) {
      try {
        parsedOutput = JSON.parse(res.stdout.trim());
      } catch {
        parsedOutput = res.stdout.trim();
      }
    }

    return {
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      output: parsedOutput,
      stderr: res.stderr,
      durationMs: res.durationMs,
      timedOut: false,
    };
  } finally {
    rmSync(sandboxTempDir, { recursive: true, force: true });
  }
}
