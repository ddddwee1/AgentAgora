import { isAbsolute } from 'node:path';
import type { EffectiveSessionCapabilities } from '@agora/protocol';
import { IsolationRequirementError, type AgentSessionProvider, type OpenSessionInput } from './contract.js';

/** Where the process guard exists, and with it the MCP servers and the tasks with a limit. */
export function supportedPlatform(platform: NodeJS.Platform) {
  return platform === 'darwin' || platform === 'linux';
}

/** What a session can do. Versions are diagnostic only: an adapter checks what the engine confirms. */
export function sessionCapabilities(engineKind: AgentSessionProvider['kind'], engineVersion: string, input: OpenSessionInput,
  platform: NodeJS.Platform = process.platform): EffectiveSessionCapabilities {
  if (!isAbsolute(input.cwd) || !input.principal.fileScope.projectRoots.length)
    throw new IsolationRequirementError(engineKind, 'Expected a project and an absolute session directory.');
  if (engineKind !== 'scripted-mock' && !supportedPlatform(platform))
    throw new IsolationRequirementError(engineKind, 'Unsupported platform.');
  return {
    engineKind, engineVersion: engineVersion || 'unknown', platform,
    access: input.knowledgeReview ? 'none' : input.readOnlyRoots?.length ? 'limited' : 'full',
    steer: true, interactiveApproval: true,
  };
}
