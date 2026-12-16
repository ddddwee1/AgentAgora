import { tmpdir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { EffectiveSessionCapabilities, EngineKind, IsolationMode, ProjectFileScope } from '@agora/protocol';
import { IsolationRequirementError } from './contract.js';

export type VerifiedWriteIsolation = 'enforced' | 'unknown' | 'unavailable';
export type VerifiedReadIsolation = 'enforced' | 'advisory' | 'unknown';

/**
 * Exact empirically verified (engineKind, platform, engineVersion) matrix.
 * Unverified versions — including newer releases on the same platform — resolve to `unknown`
 * until live probes verify them and record an evidence entry here.
 */
export const VERIFIED_ISOLATION_MATRIX: Readonly<
  Record<'codex-app-server' | 'agy-acp', Readonly<Partial<Record<NodeJS.Platform, ReadonlySet<string>>>>>
> = {
  'codex-app-server': { darwin: new Set(['0.171.0']) },
  // Only server handshake versions (`agentInfo.version`) with direct empirical probe evidence.
  // AGY 1.5.32 verified with the real ACP adapter on macOS arm64, 2026-12-16. See fixtures/
  'agy-acp': { darwin: new Set(['1.5.30', '1.5.31', '1.5.32']) },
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

function isUnderSharedTempDir(paths: readonly string[]): boolean {
  const tempRoots = ['/tmp', '/private/tmp', tmpdir()].map((r) => resolve(r));
  return paths.some((p) => {
    const target = resolve(p);
    return tempRoots.some((root) => target === root || target.startsWith(`${root}${sep}`));
  });
}

/**
 * Resolves verified write/read isolation strictly from exact empirically verified
 * (engineKind, engineVersion, platform, effective sandbox/settings) records.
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
  if (params.engineKind === 'scripted-mock' || !params.sandboxRequested) {
    return {
      verifiedWriteIsolation: params.writeOverride ?? (params.engineKind === 'scripted-mock' ? 'enforced' : 'unavailable'),
      verifiedReadIsolation: params.readOverride ?? 'advisory',
      notices,
    };
  }

  let verifiedWrite: VerifiedWriteIsolation = 'unknown';
  let verifiedRead: VerifiedReadIsolation = 'unknown';

  if (params.engineKind === 'agy-acp' && params.settingsProfileIsolated === false) {
    notices.push(
      'AGY settings profile isolation is disabled; user-local ~/.gemini/antigravity-cli/settings.json may override sandbox and approval settings.',
    );
  } else if (VERIFIED_ISOLATION_MATRIX[params.engineKind][params.platform]?.has(params.engineVersion)) {
    verifiedWrite = 'enforced';
    verifiedRead = 'advisory';
    if (params.engineKind === 'codex-app-server' && isUnderSharedTempDir([params.cwd, ...params.fileScope.writableRoots])) {
      notices.push(
        'Codex Seatbelt workspaceWrite allows writes to /tmp and $TMPDIR by default; place managed projects outside shared temp directories for cross-project write isolation.',
      );
    }
  } else {
    notices.push(
      `No exact empirical sandbox verification record for ${params.engineKind}@${params.engineVersion} on ${params.platform}; write/read isolation treated as unknown.`,
    );
  }

  return {
    verifiedWriteIsolation: params.writeOverride ?? verifiedWrite,
    verifiedReadIsolation: params.readOverride ?? verifiedRead,
    notices,
  };
}

/**
 * Evaluates requested vs verified isolation capabilities for both openSession and resume.
 * Enforces Rev 2.3 P0-5 / §3.4: write isolation must be `enforced`; strict mode additionally
 * requires OS-enforced read isolation; unverified combinations fail closed (`unknown`).
 */
export function evaluateIsolationCapabilities(input: EvaluateIsolationInput): EffectiveSessionCapabilities {
  const platform = input.platform ?? process.platform;
  const refuse = (message: string, unverifiedVersion?: string): never => {
    throw new IsolationRequirementError(input.engineKind, input.requestedIsolationMode, message, unverifiedVersion);
  };

  if (!isAbsolute(input.cwd)) refuse(`Session cwd must be an absolute path, got "${input.cwd}"`);
  if (input.fileScope.projectRoots.length === 0) refuse('Project fileScope.projectRoots must contain at least one directory');

  const normalizedCwd = resolve(input.cwd);
  const resolved = resolveVerifiedIsolation({
    engineKind: input.engineKind,
    engineVersion: input.engineVersion,
    platform,
    cwd: normalizedCwd,
    fileScope: input.fileScope,
    sandboxRequested: input.sandboxRequested !== false,
    settingsProfileIsolated: input.settingsProfileIsolated,
    writeOverride: input.verifiedWriteIsolation,
    readOverride: input.verifiedReadIsolation,
  });

  const notices = [...resolved.notices];
  if (resolved.verifiedWriteIsolation !== 'enforced') {
    if (resolved.verifiedWriteIsolation === 'unknown' && input.engineKind !== 'scripted-mock' &&
        input.settingsProfileIsolated !== false && input.sandboxRequested !== false &&
        !VERIFIED_ISOLATION_MATRIX[input.engineKind][platform]?.has(input.engineVersion)) {
      refuse(
        `Agora 尚未验证 ${input.engineKind} ${input.engineVersion} 在 ${platform} 上的写入隔离，会话未启动。` +
        '请运行 agora doctor 核对版本，更新 Agora 或选择已验证的引擎。无需修改项目目录权限。',
        input.engineVersion,
      );
    }
    refuse(
      `Engine ${input.engineKind}@${input.engineVersion} on ${platform} does not have verified file write isolation (state=${resolved.verifiedWriteIsolation})${notices.length > 0 ? `: ${notices.join(' ')}` : ''}`,
    );
  }
  if (input.requestedIsolationMode === 'strict' && resolved.verifiedReadIsolation !== 'enforced') {
    refuse(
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
