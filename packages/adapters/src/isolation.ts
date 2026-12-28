import { tmpdir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import type { EffectiveSessionCapabilities, EngineKind, ProjectFileScope } from '@agora/protocol';
import { IsolationRequirementError } from './contract.js';

export type VerifiedReadIsolation = EffectiveSessionCapabilities['verifiedReadIsolation'];

// Support is scoped to the native sandbox integration. Binary versions are diagnostic only.
export function supportsNativeSandbox(platform: NodeJS.Platform) {
  return platform === 'darwin' || platform === 'linux';
}

export interface EvaluateIsolationInput {
  readonly engineKind: EngineKind;
  readonly engineVersion: string;
  readonly platform?: NodeJS.Platform;
  readonly cwd: string;
  readonly fileScope: ProjectFileScope;
  readonly sandboxRequested?: boolean;
  readonly settingsProfileIsolated?: boolean;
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

// Native adapters check the negotiated mode before returning a session.
// A configured file policy is not evidence of a live filesystem probe.
export function evaluateIsolationCapabilities(input: EvaluateIsolationInput): EffectiveSessionCapabilities {
  const { engineKind, cwd, fileScope } = input;
  const platform = input.platform ?? process.platform;
  const mock = engineKind === 'scripted-mock';
  const refuse = (message: string): never => { throw new IsolationRequirementError(engineKind, message); };
  if (!isAbsolute(cwd) || !fileScope.projectRoots.length) refuse('Expected a project and an absolute session directory.');
  if (!mock) {
    if (!supportsNativeSandbox(platform)) refuse('Unsupported native sandbox platform.');
    if (!input.sandboxRequested) refuse('The native sandbox is disabled.');
    if (engineKind === 'agy-acp' && !input.settingsProfileIsolated)
      refuse('AGY needs a separate settings profile for each session.');
  }

  const verifiedReadIsolation = mock ? input.verifiedReadIsolation ?? 'advisory' : 'advisory';
  const degradationNotices: string[] = [];
  if (engineKind === 'codex-app-server' && isUnderSharedTempDir([cwd, ...fileScope.writableRoots]))
    degradationNotices.push('Codex workspace writes include /tmp and $TMPDIR. Keep projects outside shared temp directories.');
  if (engineKind === 'claude-code' && isUnderSharedTempDir([cwd, ...fileScope.writableRoots]))
    degradationNotices.push('Claude Code sandbox writes include /tmp and $TMPDIR. Keep projects outside shared temp directories.');
  if (verifiedReadIsolation === 'advisory')
    degradationNotices.push('Read isolation is advisory. Native tools may read outside the project.');

  return {
    engineKind, engineVersion: input.engineVersion || 'unknown', platform,
    requestedIsolationMode: 'write-sandboxed',
    verifiedWriteIsolation: mock ? 'enforced' : 'configured',
    verifiedReadIsolation, degradationNotices,
    steer: input.steer, interactiveApproval: input.interactiveApproval,
  };
}
