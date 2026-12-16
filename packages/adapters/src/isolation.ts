import { tmpdir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { EffectiveSessionCapabilities, EngineKind, IsolationMode, ProjectFileScope } from '@agora/protocol';
import { IsolationRequirementError } from './contract.js';

export type VerifiedWriteIsolation = EffectiveSessionCapabilities['verifiedWriteIsolation'];
export type VerifiedReadIsolation = EffectiveSessionCapabilities['verifiedReadIsolation'];

// Support is scoped to the native sandbox integration. Binary versions are diagnostic only.
export function supportsNativeSandbox(platform: NodeJS.Platform) {
  return platform === 'darwin';
}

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
  const unavailable = (verifiedWriteIsolation: 'unknown' | 'unavailable', reason: string) => ({
    verifiedWriteIsolation, verifiedReadIsolation: 'unknown' as const, notices: [reason],
  });
  if (params.engineKind !== 'scripted-mock') {
    if (!supportsNativeSandbox(params.platform)) return unavailable('unknown', 'Unsupported native sandbox platform.');
    if (!params.sandboxRequested) return unavailable('unavailable', 'The native sandbox is disabled.');
    if (params.engineKind === 'agy-acp' && !params.settingsProfileIsolated) {
      return unavailable('unavailable', 'AGY needs a separate settings profile for each session.');
    }
    if (params.engineKind === 'codex-app-server' && isUnderSharedTempDir([params.cwd, ...params.fileScope.writableRoots])) {
      notices.push(
        'Codex Seatbelt workspaceWrite allows writes to /tmp and $TMPDIR by default; place managed projects outside shared temp directories for cross-project write isolation.',
      );
    }
  }

  // Each adapter checks its handshake before returning a session. This does not
  // constitute a live cross-directory write test of the installed binary.
  return {
    verifiedWriteIsolation: params.writeOverride ?? (params.engineKind === 'scripted-mock' ? 'enforced' : 'configured'),
    verifiedReadIsolation: params.readOverride ?? 'advisory',
    notices,
  };
}

export function evaluateIsolationCapabilities(input: EvaluateIsolationInput): EffectiveSessionCapabilities {
  const platform = input.platform ?? process.platform;
  const refuse = (message: string): never => {
    throw new IsolationRequirementError(input.engineKind, input.requestedIsolationMode, message);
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
    sandboxRequested: input.sandboxRequested === true,
    settingsProfileIsolated: input.settingsProfileIsolated,
    writeOverride: input.verifiedWriteIsolation,
    readOverride: input.verifiedReadIsolation,
  });

  const notices = [...resolved.notices];
  if (resolved.verifiedWriteIsolation !== 'enforced' && resolved.verifiedWriteIsolation !== 'configured') {
    refuse(`Cannot configure file write isolation for ${input.engineKind} on ${platform}. ${notices.join(' ')}`);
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
    engineVersion: input.engineVersion || 'unknown',
    platform,
    requestedIsolationMode: input.requestedIsolationMode,
    verifiedWriteIsolation: resolved.verifiedWriteIsolation,
    verifiedReadIsolation: resolved.verifiedReadIsolation,
    steer: input.steer,
    interactiveApproval: input.interactiveApproval,
    degradationNotices: notices,
  };
}
