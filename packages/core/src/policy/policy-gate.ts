import type { AgentPrincipal } from '@agora/protocol';
import { EntityNotFoundError, PolicyForbiddenError, StaleGenerationError } from '../errors.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export function formatPmDmScope(projectA: string, projectB: string): string {
  const [first, second] = [projectA, projectB].sort();
  return `pm-dm:${first}__${second}`;
}

export function parsePmDmProjects(scopeId: string): readonly [string, string] | null {
  if (!scopeId.startsWith('pm-dm:')) return null;
  const parts = scopeId.slice('pm-dm:'.length).split('__');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return [parts[0], parts[1]];
}

/**
 * PolicyGate — Enforces Rev 2.3 §3.3 & §3.4 hard Daemon interface ACLs:
 *  - Verifies (workspaceId, agentId, generation) liveness against state.sqlite
 *  - Blocks all cross-project Worker communication, channel reads, board access, and L1 access (403)
 *  - Prevents Chief from bypassing PM to directly read/write project private channels or L1
 *  - Enforces PM cross-domain sanitization on external dependency requests
 */
export class PolicyGate {
  private readonly store: WorkspaceStateStore;

  constructor(store: WorkspaceStateStore) {
    this.store = store;
  }

  /** Validates that the caller belongs to this workspace, is active, and holds the current generation. */
  assertPrincipalActive(principal: AgentPrincipal): AgentPrincipal {
    if (principal.workspaceId !== this.store.workspaceId) {
      throw new PolicyForbiddenError(
        `Cross-workspace access denied: token workspace "${principal.workspaceId}" != active workspace "${this.store.workspaceId}"`,
      );
    }
    const stored = this.store.getPrincipal(principal.agentId);
    if (!stored || !stored.active) {
      throw new PolicyForbiddenError(`Agent "${principal.agentId}" is not an active principal in workspace "${this.store.workspaceId}"`);
    }
    if (stored.generation !== principal.generation) {
      throw new StaleGenerationError(principal.agentId, principal.generation, stored.generation);
    }
    if (stored.role !== principal.role || stored.projectId !== principal.projectId) {
      throw new PolicyForbiddenError(`Principal role/project mismatch for "${principal.agentId}"`);
    }
    return stored;
  }

  resolveProjectPm(projectId: string): AgentPrincipal {
    const project = this.store.getProject(projectId);
    const pm = project
      ? this.store.getPrincipal(project.pmAgentId)
      : this.store.listPrincipals().find(p => p.active && p.role === 'pm' && p.projectId === projectId);
    if (!pm?.active || pm.role !== 'pm' || pm.projectId !== projectId) {
      throw new EntityNotFoundError('ProjectPM', projectId);
    }
    return pm;
  }

  /** Validate direct PM work and return the independent acceptor for the new or existing task. */
  validatePmTask(pm: AgentPrincipal, task: { projectId: string; acceptor?: string; targetDir?: string | null }): string {
    if (pm.role !== 'pm' || pm.projectId !== task.projectId) {
      throw new PolicyForbiddenError('A PM can only execute tasks in their own project');
    }
    if (task.targetDir && !pm.fileScope.writableRoots.includes(task.targetDir)) {
      throw new PolicyForbiddenError('PM task targetDir must be a registered writable root of this project');
    }
    const reviewer = task.acceptor === undefined
      ? this.store.listPrincipals().find(p => p.role === 'chief' && p.active)
      : this.store.getPrincipal(task.acceptor);
    if (
      !reviewer?.active || reviewer.agentId === pm.agentId ||
      !(reviewer.role === 'chief' || (reviewer.role === 'pm' && reviewer.projectId === pm.projectId))
    ) {
      throw new PolicyForbiddenError('A PM task needs an independent active Chief or another PM of the same project');
    }
    return reviewer.agentId;
  }

  /** Filters roster visibility per Rev 2.3 §7.3. */
  filterVisibleRoster(caller: AgentPrincipal): AgentPrincipal[] {
    const verified = this.assertPrincipalActive(caller);
    const all = this.store.listPrincipals().filter((p) => p.active);

    if (verified.role === 'chief') {
      // Chief sees Chief + all PMs (does NOT bypass PM to directly talk to Workers)
      return all.filter((p) => p.role === 'chief' || p.role === 'pm');
    }
    if (verified.role === 'pm') {
      // PM sees Chief + all PMs + own project's Workers ONLY
      return all.filter(
        (p) => p.role === 'chief' || p.role === 'pm' || (p.role === 'worker' && p.projectId === verified.projectId),
      );
    }
    // Worker sees ONLY own project's PM + own project's Workers
    return all.filter((p) => p.projectId === verified.projectId && (p.role === 'pm' || p.role === 'worker'));
  }

  /** Enforces channel read permissions per Rev 2.3 §3.3 & §7.3. */
  assertCanReadChannel(caller: AgentPrincipal, scopeId: string, options?: { audit?: boolean }): void {
    const verified = this.assertPrincipalActive(caller);

    if (verified.role === 'chief') {
      if (scopeId === 'root' || scopeId === 'council') return;
      if (scopeId.startsWith('pm-dm:') && options?.audit === true) return;
      throw new PolicyForbiddenError(
        `Chief "${verified.agentId}" cannot read channel "${scopeId}" (pm-dm requires explicit audit=true; project channels are private)`,
      );
    }

    if (verified.role === 'pm') {
      if (scopeId === 'council' || scopeId === `project:${verified.projectId}`) return;
      const pair = parsePmDmProjects(scopeId);
      if (pair && verified.projectId && (pair[0] === verified.projectId || pair[1] === verified.projectId)) {
        return;
      }
      throw new PolicyForbiddenError(`PM "${verified.agentId}" cannot read channel "${scopeId}"`);
    }

    // Worker
    if (scopeId === `project:${verified.projectId}`) return;
    throw new PolicyForbiddenError(
      `Worker "${verified.agentId}" (project=${verified.projectId}) is forbidden from reading channel "${scopeId}"`,
    );
  }

  /** Enforces channel / agent-to-agent send permissions per Rev 2.3 §3.3 matrix. */
  assertCanSendMessage(caller: AgentPrincipal, scopeId: string, recipientAgentId?: string): void {
    const verified = this.assertPrincipalActive(caller);

    if (verified.role === 'chief') {
      if (scopeId !== 'root' && scopeId !== 'council') {
        throw new PolicyForbiddenError(`Chief "${verified.agentId}" cannot send into "${scopeId}"`);
      }
      if (recipientAgentId) {
        const target = this.store.getPrincipal(recipientAgentId);
        if (!target || target.role === 'worker') {
          throw new PolicyForbiddenError(`Chief "${verified.agentId}" is forbidden from directly messaging Worker "${recipientAgentId}"`);
        }
      }
      return;
    }

    if (verified.role === 'pm') {
      const pair = parsePmDmProjects(scopeId);
      const allowedScope =
        scopeId === 'council' ||
        scopeId === `project:${verified.projectId}` ||
        (pair !== null && verified.projectId !== null && (pair[0] === verified.projectId || pair[1] === verified.projectId));
      if (!allowedScope) {
        throw new PolicyForbiddenError(`PM "${verified.agentId}" cannot send into "${scopeId}"`);
      }
      if (recipientAgentId) {
        const target = this.store.getPrincipal(recipientAgentId);
        if (!target || !target.active) {
          throw new PolicyForbiddenError(`Unknown or inactive recipient "${recipientAgentId}"`);
        }
        if (target.role === 'worker' && target.projectId !== verified.projectId) {
          throw new PolicyForbiddenError(
            `PM "${verified.agentId}" (project=${verified.projectId}) cannot message Worker "${recipientAgentId}" in project "${target.projectId}"`,
          );
        }
      }
      return;
    }

    // Worker
    if (scopeId !== `project:${verified.projectId}`) {
      throw new PolicyForbiddenError(
        `Worker "${verified.agentId}" can only send in "project:${verified.projectId}", not "${scopeId}"`,
      );
    }
    if (recipientAgentId) {
      const target = this.store.getPrincipal(recipientAgentId);
      if (!target || !target.active) {
        throw new PolicyForbiddenError(`Unknown or inactive recipient "${recipientAgentId}"`);
      }
      if (target.role === 'chief' || target.projectId !== verified.projectId) {
        throw new PolicyForbiddenError(
          `Worker "${verified.agentId}" (project=${verified.projectId}) is forbidden from messaging "${recipientAgentId}" (role=${target.role}, project=${target.projectId})`,
        );
      }
    }
  }

  /** Enforces board read/write permissions per Rev 2.3 §7.3. */
  assertCanAccessBoard(caller: AgentPrincipal, scopeId: string, action: 'read' | 'write' | 'publish_contract'): void {
    const verified = this.assertPrincipalActive(caller);

    if (action === 'publish_contract') {
      if (verified.role !== 'pm') {
        throw new PolicyForbiddenError(`Only a PM can publish contracts to council (caller role=${verified.role})`);
      }
      return;
    }

    if (verified.role === 'chief') {
      if (scopeId === 'council' || scopeId === 'root') return;
      throw new PolicyForbiddenError(`Chief cannot directly access project private board "${scopeId}"`);
    }

    if (verified.role === 'pm') {
      if (scopeId === 'council' || scopeId === `project:${verified.projectId}`) return;
      throw new PolicyForbiddenError(`PM "${verified.agentId}" cannot access board "${scopeId}"`);
    }

    // Worker
    if (scopeId === `project:${verified.projectId}`) return;
    throw new PolicyForbiddenError(`Worker "${verified.agentId}" cannot access board "${scopeId}"`);
  }

  /** Enforces L1 project-private Vault boundaries (Chief cannot bypass PM to read L1 directly!). */
  assertCanAccessProjectL1(caller: AgentPrincipal, targetProjectId: string, action: 'read' | 'propose' | 'approve'): void {
    const verified = this.assertPrincipalActive(caller);
    if (verified.role === 'chief') {
      throw new PolicyForbiddenError(
        `Chief "${verified.agentId}" cannot directly read or write project private L1 vault for "${targetProjectId}" (must review nominated snapshots only)`,
      );
    }
    if (verified.projectId !== targetProjectId) {
      throw new PolicyForbiddenError(
        `Agent "${verified.agentId}" (project=${verified.projectId}) cannot access L1 vault of project "${targetProjectId}"`,
      );
    }
    if (action === 'approve' && verified.role !== 'pm') {
      throw new PolicyForbiddenError(`Only project PM can approve L1 entries (caller role=${verified.role})`);
    }
  }

  /** Enforces PM cross-domain sanitization on external dependency requests (Rev 2.3 §3.4.B). */
  assertSanitizedExternalDependencyPayload(summary: string, metadata?: Record<string, unknown>): void {
    if (metadata) {
      for (const forbiddenKey of ['internalTaskId', 'taskId', 'workerId', 'workerAgentId', 'reviewNotes']) {
        if (forbiddenKey in metadata) {
          throw new PolicyForbiddenError(
            `Cross-domain external dependency request must not expose internal field "${forbiddenKey}"`,
          );
        }
      }
    }
    if (/\btask-[a-f0-9]{8}\b/i.test(summary)) {
      throw new PolicyForbiddenError('Cross-domain external dependency summary must not leak internal taskId references');
    }
  }
}
