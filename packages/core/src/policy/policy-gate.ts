import { deny } from '../support.js';
import type { AgentPrincipal } from '@agora/protocol';
import { StaleGenerationError } from '../errors.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

/** Members act under their present identity, and read the channels that they belong to. */
export class PolicyGate {

  constructor(private readonly store: WorkspaceStateStore) {}

  /** Validates that the caller belongs to this workspace, is active, and holds the current generation. */
  assertPrincipalActive(principal: AgentPrincipal): AgentPrincipal {
    if (principal.workspaceId !== this.store.workspaceId)
      deny(`Cross-workspace access denied: token workspace "${principal.workspaceId}" != active workspace "${this.store.workspaceId}"`);
    const stored = this.store.getPrincipal(principal.agentId);
    if (!stored || !stored.active)
      deny(`Agent "${principal.agentId}" is not an active principal in workspace "${this.store.workspaceId}"`);
    if (stored.generation !== principal.generation) {
      throw new StaleGenerationError(principal.agentId, principal.generation, stored.generation);
    }
    if (stored.role !== principal.role || stored.projectId !== principal.projectId)
      deny(`Principal role/project mismatch for "${principal.agentId}"`);
    return stored;
  }

  /** Chief reads its conversation with the user and the notes from before a goal, members read the channel they share. */
  assertCanReadChannel(caller: AgentPrincipal, scopeId: string): void {
    const { agentId, role, projectId } = this.assertPrincipalActive(caller);
    if (role === 'chief' ? scopeId === 'root' || scopeId === 'council' : scopeId === 'project:' + projectId) return;
    deny(`"${agentId}" cannot read channel "${scopeId}"`);
  }

  /** A direct message opens its question and answer to the other side, never the rest of the channel. */
  assertCanSendMessage(caller: AgentPrincipal, scopeId: string, recipient: AgentPrincipal): void {
    this.assertPrincipalActive(caller);
    if (recipient.role === 'chief' ? scopeId === 'root' : scopeId === 'project:' + recipient.projectId) return;
    deny(`"${recipient.agentId}" does not receive channel "${scopeId}"`);
  }
}
