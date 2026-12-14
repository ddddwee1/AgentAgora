import { tmpdir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type {
  EffectiveSessionCapabilities,
  EngineKind,
  IsolationMode,
  ProjectFileScope,
} from '@agora/protocol';
import { IsolationRequirementError } from './contract.js';

export type VerifiedWriteIsolation = 'enforced' | 'unknown' | 'unavailable';
export type VerifiedReadIsolation = 'enforced' | 'advisory' | 'unknown';

/**
 * Exact empirically verified (engineKind, platform, engineVersion) matrix.
 * Unverified versions — including newer releases on the same platform — are NEVER
 * optimistically upgraded via a minimum-version floor; they resolve to `unknown`
 * until live probes verify them and record an evidence entry here.
 */
export const VERIFIED_ISOLATION_MATRIX: Readonly<
  Record<'codex-app-server' | 'agy-acp', Readonly<Partial<Record<NodeJS.Platform, ReadonlySet<string>>>>>
> = {
  'codex-app-server': {
    darwin: new Set(['0.171.0']),
  },
  'agy-acp': {
    // Only server handshake versions (`agentInfo.version`) with direct empirical probe evidence.
    darwin: new Set(['1.5.30']),
  },
};

export interface EvaluateIsolationInput {
  readonly engineKind: EngineKind;
  readonly engineVersion: string;
  readonly platform?: NodeJS.Platform;
  readonly cwd: string;
  readonly requestedIsolationMode: IsolationMode;
  readonly fileScope: ProjectFileScope;
  readonly sandboxRequested?: boolean;
  readonly settingsProfileIsolated?: boolean;
  readonly verifiedWriteIsolation?: VerifiedWriteIsolation;
  readonly verifiedReadIsolation?: VerifiedReadIsolation;
  readonly steer: boolean;
  readonly interactiveApproval: boolean;
}

function isExactVerifiedTuple(
  engineKind: 'codex-app-server' | 'agy-acp',
  platform: NodeJS.Platform,
  engineVersion: string,
): boolean {
  const verifiedSet = VERIFIED_ISOLATION_MATRIX[engineKind][platform];
  return verifiedSet ? verifiedSet.has(engineVersion) : false;
}

function isInsideDir(targetPath: string, containerDir: string): boolean {
  const normalizedTarget = resolve(targetPath);
  const normalizedContainer = resolve(containerDir);
  return normalizedTarget === normalizedContainer || normalizedTarget.startsWith(`${normalizedContainer}${sep}`);
}

function isUnderSharedTempDir(paths: readonly string[]): boolean {
  const tempRoots = ['/tmp', '/private/tmp', tmpdir()];
  return paths.some((p) => tempRoots.some((root) => isInsideDir(p, root)));
}

/**
 * Resolves verified write/read isolation strictly from exact empirically verified
 * (engineKind, engineVersion, platform, effective sandbox/settings) records.
 * Unverified combinations — including newer untested versions on a verified OS —
 * report `unknown` rather than optimistically assuming `enforced`.
 */
export function resolveVerifiedIsolation(params: {
  readonly engineKind: EngineKind;
  readonly engineVersion: string;
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly fileScope: ProjectFileScope;
  readonly sandboxRequested: boolean;
  readonly settingsProfileIsolated?: boolean;
  readonly writeOverride?: VerifiedWriteIsolation;
  readonly readOverride?: VerifiedReadIsolation;
}): {
  readonly verifiedWriteIsolation: VerifiedWriteIsolation;
  readonly verifiedReadIsolation: VerifiedReadIsolation;
  readonly notices: string[];
} {
  const notices: string[] = [];

  if (params.engineKind === 'scripted-mock') {
    return {
      verifiedWriteIsolation: params.writeOverride ?? 'enforced',
      verifiedReadIsolation: params.readOverride ?? 'advisory',
      notices,
    };
  }

  if (!params.sandboxRequested) {
    return {
      verifiedWriteIsolation: params.writeOverride ?? 'unavailable',
      verifiedReadIsolation: params.readOverride ?? 'advisory',
      notices,
    };
  }

  let verifiedWrite: VerifiedWriteIsolation = 'unknown';
  let verifiedRead: VerifiedReadIsolation = 'unknown';

  if (params.engineKind === 'codex-app-server') {
    if (isExactVerifiedTuple('codex-app-server', params.platform, params.engineVersion)) {
      verifiedWrite = 'enforced';
      verifiedRead = 'advisory';
      if (isUnderSharedTempDir([params.cwd, ...params.fileScope.writableRoots])) {
        notices.push(
          'Codex Seatbelt workspaceWrite allows writes to /tmp and $TMPDIR by default; place managed projects outside shared temp directories for cross-project write isolation.',
        );
      }
    } else {
      notices.push(
        `No exact empirical sandbox verification record for codex-app-server@${params.engineVersion} on ${params.platform}; write/read isolation treated as unknown.`,
      );
    }
  } else if (params.engineKind === 'agy-acp') {
    if (params.settingsProfileIsolated === false) {
      verifiedWrite = 'unknown';
      verifiedRead = 'unknown';
      notices.push(
        'AGY settings profile isolation is disabled; user-local ~/.gemini/antigravity-cli/settings.json may override sandbox and approval settings.',
      );
    } else if (isExactVerifiedTuple('agy-acp', params.platform, params.engineVersion)) {
      verifiedWrite = 'enforced';
      verifiedRead = 'advisory';
    } else {
      notices.push(
        `No exact empirical sandbox verification record for agy-acp@${params.engineVersion} on ${params.platform}; write/read isolation treated as unknown.`,
      );
    }
  }

  return {
    verifiedWriteIsolation: params.writeOverride ?? verifiedWrite,
    verifiedReadIsolation: params.readOverride ?? verifiedRead,
    notices,
  };
}

/**
 * Evaluates requested vs verified isolation capabilities for both openSession and resume.
 * Enforces Rev 2.3 P0-5 / §3.4:
 *   - write isolation MUST be empirically verified as `enforced` in BOTH write-sandboxed and strict modes;
 *   - strict mode MUST additionally verify OS-level read isolation and valid roots;
 *   - write-sandboxed mode allows advisory read isolation with an explicit degradation notice;
 *   - unverified (engine, exact version, platform, config) combinations fail closed (`unknown`).
 */
export function evaluateIsolationCapabilities(input: EvaluateIsolationInput): EffectiveSessionCapabilities {
  const platform = input.platform ?? process.platform;

  if (!isAbsolute(input.cwd)) {
    throw new IsolationRequirementError(
      input.engineKind,
      input.requestedIsolationMode,
      `Session cwd must be an absolute path, got "${input.cwd}"`,
    );
  }

  const normalizedCwd = resolve(input.cwd);
  const normalizedProjectRoots = input.fileScope.projectRoots.map((root) => resolve(root));
  if (normalizedProjectRoots.length === 0) {
    throw new IsolationRequirementError(
      input.engineKind,
      input.requestedIsolationMode,
      'Project fileScope.projectRoots must contain at least one directory',
    );
  }

  const resolved = resolveVerifiedIsolation({
    engineKind: input.engineKind,
    engineVersion: input.engineVersion,
    platform,
    cwd: normalizedCwd,
    fileScope: input.fileScope,
    sandboxRequested: input.sandboxRequested !== false,
    ...(input.settingsProfileIsolated !== undefined ? { settingsProfileIsolated: input.settingsProfileIsolated } : {}),
    ...(input.verifiedWriteIsolation !== undefined ? { writeOverride: input.verifiedWriteIsolation } : {}),
    ...(input.verifiedReadIsolation !== undefined ? { readOverride: input.verifiedReadIsolation } : {}),
  });

  const notices = [...resolved.notices];

  if (resolved.verifiedWriteIsolation !== 'enforced') {
    throw new IsolationRequirementError(
      input.engineKind,
      input.requestedIsolationMode,
      `Engine ${input.engineKind}@${input.engineVersion} on ${platform} does not have verified file write isolation (state=${resolved.verifiedWriteIsolation})${notices.length > 0 ? `: ${notices.join(' ')}` : ''}`,
    );
  }

  if (input.requestedIsolationMode === 'strict' && resolved.verifiedReadIsolation !== 'enforced') {
    throw new IsolationRequirementError(
      input.engineKind,
      input.requestedIsolationMode,
      `Strict isolation refused: ${input.engineKind}@${input.engineVersion} on ${platform} has verifiedReadIsolation=${resolved.verifiedReadIsolation} (cwd=${normalizedCwd}). Switch fileIsolationMode to "write-sandboxed" or wrap with an OS read sandbox.`,
    );
  }

  if (resolved.verifiedReadIsolation === 'advisory') {
    notices.push(
      `Read isolation is advisory for ${input.engineKind}@${input.engineVersion} on ${platform}: Daemon enforces message/MCP/board/L1 interfaces and write boundaries, while host filesystem read containment is not OS-enforced across all tools.`,
    );
  }

  return {
    engineKind: input.engineKind,
    engineVersion: input.engineVersion,
    platform,
    requestedIsolationMode: input.requestedIsolationMode,
    verifiedWriteIsolation: resolved.verifiedWriteIsolation,
    verifiedReadIsolation: resolved.verifiedReadIsolation,
    steer: input.steer,
    interactiveApproval: input.interactiveApproval,
    degradationNotices: notices,
  };
}
