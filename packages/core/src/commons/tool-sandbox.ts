import { invalid, conflict, fail, fields } from '../support.js';
import { spawn } from 'node:child_process';
import { realpathSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import type { ToolManifest, ToolPermissions, ToolSelfTestReport } from '@agora/protocol';
import { assertSafeRelativePath, computeDirectorySnapshotHash } from './tool-snapshot.js';

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const SELF_TEST_MAX_OUTPUT_BYTES = 64 * 1024;

/** Validate the supported JSON Schema subset before spawning the tool. */
export function validateToolInputAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  path = '$',
): void {
  if (!schema || typeof schema !== 'object') return;

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((opt) => Object.is(opt, value));
    if (!matched)
      invalid('INVALID_TOOL_INPUT', `Tool input at "${path}" must be one of ${JSON.stringify(schema.enum)}`);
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
    if (!ok) invalid('INVALID_TOOL_INPUT',
      `Tool input at "${path}" expected type "${expectedType}", received ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength)
      invalid('INVALID_TOOL_INPUT', `Tool input at "${path}" length ${value.length} < minLength ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength)
      invalid('INVALID_TOOL_INPUT', `Tool input at "${path}" length ${value.length} > maxLength ${schema.maxLength}`);
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum)
      invalid('INVALID_TOOL_INPUT', `Tool input at "${path}" value ${value} < minimum ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum)
      invalid('INVALID_TOOL_INPUT', `Tool input at "${path}" value ${value} > maximum ${schema.maximum}`);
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
        if (typeof reqKey === 'string' && !(reqKey in obj))
          invalid('INVALID_TOOL_INPUT', `Tool input missing required field "${path === '$' ? reqKey : `${path}.${reqKey}`}"`);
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
        if (!(k in props))
          invalid('INVALID_TOOL_INPUT', `Tool input contains disallowed additional property "${path}.${k}"`);
      }
    }
  }
}

function buildRuntimeCommand(runtime: ToolManifest['runtime'], entry: string) {
  if (runtime === 'node') {
    const strip = ['.ts', '.mts'].includes(extname(entry).toLowerCase());
    return { command: process.execPath, args: strip ? ['--experimental-strip-types', entry] : [entry] };
  }
  if (runtime === 'python3') return { command: runtime, args: [entry] };
  if (runtime === 'bash') return { command: '/bin/bash', args: ['-euo', 'pipefail', entry] };
  return { command: entry, args: [] };
}

// Workspace-wide executable assets are shared across project boundaries.
// Enforce the intersection in the OS for both self-test and use. Fail closed
// if this host has no supported isolation provider.
function confined(cmd: ReturnType<typeof buildRuntimeCommand>, dir: string, home: string, permissions: ToolPermissions, roots: string[]) {
  const read = [dir, ...roots].map(p => realpathSync(p));
  const write = [realpathSync(home), ...(permissions.filesystem === 'workspace-write' ? roots.map(p => realpathSync(p)) : [])];
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const paths = (dirs: string[]) => dirs.map(path => '(subpath ' + JSON.stringify(path) + ')').join(' ');
    const profile = [
      '(version 1)(deny default)',
      '(allow process* sysctl-read mach-lookup file-read-metadata)',
      '(allow file-read* (literal "/") ' + paths([...read, ...write, '/System', '/usr', '/bin', '/sbin', '/Library/Apple', '/private/etc', '/dev',
        realpathSync(process.execPath), '/opt/homebrew']) + ')',
      '(allow file-write* ' + paths(write) + ' (literal "/dev/null"))',
      permissions.network ? '(allow network*)' : '',
    ].join('\n');
    return { command: '/usr/bin/sandbox-exec', args: ['-p', profile, cmd.command, ...cmd.args] };
  }
  if (process.platform === 'linux' && existsSync('/usr/bin/bwrap')) {
    const system = ['/usr', '/lib', '/lib64', '/bin', '/etc', process.execPath].filter(p => existsSync(p));
    return { command: '/usr/bin/bwrap', args: ['--die-with-parent', '--unshare-all', ...(permissions.network ? ['--share-net'] : []),
      '--dev', '/dev', '--proc', '/proc', ...[...system, ...read].flatMap(path => ['--ro-bind', path, path]),
      ...write.flatMap(path => ['--bind', path, path]), '--', cmd.command, ...cmd.args] };
  }
  throw new Error('工作区工具需要可用的系统隔离执行环境');
}

interface PinnedTool {
  readonly isolate?: boolean;
  readonly manifest: ToolManifest;
  readonly snapshotDir: string;
  readonly expectedSnapshotHash: string;
}

function buildSanitizedEnv(tool: PinnedTool, home: string, permissions: ToolPermissions, roots: readonly string[]) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    HOME: home,
    TMPDIR: home,
    AGORA_TOOL_NAME: tool.manifest.name,
    AGORA_TOOL_VERSION: tool.manifest.version,
    AGORA_TOOL_SNAPSHOT_HASH: tool.expectedSnapshotHash,
    AGORA_TOOL_SNAPSHOT_DIR: tool.snapshotDir,
    AGORA_TOOL_FS_MODE: permissions.filesystem,
    AGORA_TOOL_NETWORK: permissions.network ? '1' : '0',
    AGORA_TOOL_ALLOWED_ROOTS: JSON.stringify(roots),
  };
  if (!permissions.network) {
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

/** Pass JSON on stdin without a shell and bound time and output independently. */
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

    const capture = (chunks: Buffer[]) => {
      let remaining = params.maxOutputBytes;
      return (chunk: Buffer) => {
        if (chunk.length > remaining || remaining <= 0) outputTruncated = true;
        if (remaining <= 0) return;
        const slice = chunk.subarray(0, remaining);
        remaining -= slice.length;
        chunks.push(slice);
      };
    };
    child.stdout.on('data', capture(stdoutChunks));
    child.stderr.on('data', capture(stderrChunks));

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

interface Invocation extends PinnedTool {
  readonly effectivePermissions: ToolPermissions;
  readonly allowedRoots: readonly string[];
  readonly workingDir?: string;
  readonly input: unknown;
  readonly onSpawned?: (pid: number | undefined) => void;
}

// Pin, validate and stage both execution modes identically. Self-tests have their
// own root, no network, a shorter timeout and a smaller output allowance.
async function invoke(tool: PinnedTool, run?: Invocation) {
  const { manifest, snapshotDir, expectedSnapshotHash } = tool;
  const { name, version, runtime, timeoutSec } = manifest;
  if (computeDirectorySnapshotHash(snapshotDir) !== expectedSnapshotHash) {
    conflict('TOOL_SNAPSHOT_TAMPERED', `Tool snapshot "${name}@${version}" hash mismatch before ${run ? 'execution' : 'self-test'}`);
  }
  if (run) validateToolInputAgainstSchema(run.input, manifest.inputSchema);
  const entry = assertSafeRelativePath(run ? manifest.entry : manifest.testEntry);
  const path = resolve(snapshotDir, entry);
  if (!existsSync(path)) {
    if (run) invalid('MISSING_TOOL_ENTRY', `Tool entry "${entry}" missing`);
    invalid('MISSING_TOOL_TEST', `Test entry "${entry}" missing`);
  }

  const home = mkdtempSync(join(tmpdir(), `agora-tool-${run ? 'run' : 'selftest'}-${name}-`));
  try {
    const permissions = run?.effectivePermissions ?? { filesystem: 'none', network: false };
    const scoped = permissions.filesystem !== 'none';
    const cwd = scoped && run?.workingDir && existsSync(run.workingDir) ? run.workingDir : home;
    const roots = !run ? [home] : scoped ? [...run.allowedRoots] : [];
    const request = run ? run.input ?? {} : {
      selfTest: true, toolEntry: resolve(snapshotDir, assertSafeRelativePath(manifest.entry)),
    };
    const cmd = buildRuntimeCommand(runtime, path);
    return await spawnSandboxedProcess({
      ...(tool.isolate ? confined(cmd, snapshotDir, home, permissions, roots) : cmd), cwd, env: buildSanitizedEnv(tool, home, permissions, roots),
      stdinPayload: JSON.stringify(request), timeoutMs: (run ? timeoutSec : Math.min(timeoutSec, 60)) * 1000,
      maxOutputBytes: run ? DEFAULT_MAX_OUTPUT_BYTES : SELF_TEST_MAX_OUTPUT_BYTES, onSpawned: run?.onSpawned,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export async function runSandboxedToolSelfTest(params: PinnedTool & { readonly now?: number }): Promise<ToolSelfTestReport> {
  const result = await invoke(params);
  return {
    passed: !result.timedOut && result.exitCode === 0, snapshotHash: params.expectedSnapshotHash,
    ...fields(result, 'exitCode', 'durationMs', 'stdout', 'stderr', 'timedOut'),
    testedAt: new Date(params.now ?? Date.now()).toISOString(),
  };
}

export async function executeSandboxedTool(params: Invocation): Promise<Pick<SpawnCapturedResult,
  'exitCode' | 'stderr' | 'durationMs' | 'timedOut'> & { readonly ok: boolean; readonly output: unknown }> {
  const result = await invoke(params, params);
  const { name, version, timeoutSec } = params.manifest;
  if (result.timedOut) fail('TOOL_EXECUTION_TIMEOUT', 408, `Tool "${name}@${version}" timed out after ${timeoutSec}s`);
  const text = result.stdout.trim();
  let output: unknown = text;
  if (text) {
    try { output = JSON.parse(text); } catch { /* Preserve non-JSON stdout. */ }
  }
  return { ok: result.exitCode === 0, output, ...fields(result, 'exitCode', 'stderr', 'durationMs', 'timedOut') };
}
