import { deny } from '../support.js';
import type { AgentPrincipal } from '@agora/protocol';
import { EntityNotFoundError, PolicyForbiddenError, StaleGenerationError } from '../errors.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

/** Validate live generations, project membership, scoped channels and project access at the daemon boundary. */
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

  projectCoordinator(projectId: string): AgentPrincipal {
    if (this.store.getProject(projectId)?.pmAgentId !== null) return this.resolveProjectPm(projectId);
    const chief = this.store.listPrincipals().find(p => p.active && p.role === 'chief');
    if (!chief) throw new EntityNotFoundError('Chief', projectId);
    return chief;
  }

  resolveProjectPm(projectId: string): AgentPrincipal {
    const project = this.store.getProject(projectId);
    const pm = project
      ? (project.pmAgentId ? this.store.getPrincipal(project.pmAgentId) : null)
      : this.store.listPrincipals().find(p => p.active && p.role === 'pm' && p.projectId === projectId);
    if (!pm?.active || pm.role !== 'pm' || pm.projectId !== projectId) {
      throw new EntityNotFoundError('ProjectPM', projectId);
    }
    return pm;
  }

  /** Validate direct PM work and return the independent acceptor for the new or existing task. */
  validatePmTask(pm: AgentPrincipal, task: { projectId: string; acceptor?: string; targetDir?: string | null }): string {
    if (pm.role !== 'pm' || pm.projectId !== task.projectId) deny('A PM can only execute tasks in their own project');
    if (task.targetDir && !pm.fileScope.writableRoots.includes(task.targetDir))
      deny('PM task targetDir must be a registered writable root of this project');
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

  // A physical checkout may have several logical projects. Directed requests
  // between them do not grant access to one another's channel history.
  sharesCheckout(from?: string | null, to?: string | null) {
    if (!from || !to) return false;
    const a = this.store.getProject(from), b = this.store.getProject(to);
    return a?.status === 'active' && b?.status === 'active' && a.rootDir === b.rootDir;
  }

  // A directed exchange shares only its question and answer. It never grants a
  // channel subscription, another project's board, its files or write rights.
  canContact(from?:string|null,to?:string|null) {
    if (!from || !to) return false;
    const frozen = this.store.getSetting<string[]>('org.frozen') ?? [];
    if (frozen.includes(from) || frozen.includes(to)) return false;
    return this.store.getProject(from)?.status === 'active' && this.store.getProject(to)?.status === 'active';
  }

  filterVisibleRoster(caller: AgentPrincipal): AgentPrincipal[] {
    const { role, projectId } = this.assertPrincipalActive(caller);
    return this.store.listPrincipals().filter(p => p.active &&
      (role === 'chief' || p.role === 'chief' || p.projectId === projectId || this.canContact(projectId, p.projectId) || (role === 'pm' && p.role === 'pm')));
  }

  /** Enforces channel read permissions per Rev 2.3 §3.3 & §7.3. */
  assertCanReadChannel(caller: AgentPrincipal, scopeId: string): void {
    const verified = this.assertPrincipalActive(caller);

    if (verified.role === 'chief') {
      if (scopeId === 'root' || scopeId === 'council') return;
      deny(`Chief "${verified.agentId}" cannot read channel "${scopeId}"`);
    }

    if (verified.role === 'pm') {
      if (scopeId === 'council' || scopeId === `project:${verified.projectId}`) return;
      throw new PolicyForbiddenError(`PM "${verified.agentId}" cannot read channel "${scopeId}"`);
    }

    // Worker
    if (scopeId === `project:${verified.projectId}`) return;
    deny(`Worker "${verified.agentId}" (project=${verified.projectId}) is forbidden from reading channel "${scopeId}"`);
  }

  /** Enforces channel / agent-to-agent send permissions per Rev 2.3 §3.3 matrix. */
  channelStart(scopeId: string) {
    return scopeId.startsWith('project:') ? this.store.getProject(scopeId.slice(8))?.epochStartedSeq ?? 0 : 0;
  }

  assertCanSendMessage(caller: AgentPrincipal, scopeId: string, recipientAgentId?: string): void {
    const sender = this.assertPrincipalActive(caller);
    const recipient = recipientAgentId ? this.store.getPrincipal(recipientAgentId) ?? undefined : undefined;
    if (recipientAgentId && !recipient?.active) deny('Unknown or inactive recipient ' + recipientAgentId);

    // Direct notes never grant the sender access to the recipient's channel history.
    if (recipient?.role === 'chief' && scopeId === 'root') return;
    if (recipient?.projectId && scopeId === 'project:' + recipient.projectId &&
        (sender.role === 'chief' || this.canContact(sender.projectId, recipient.projectId))) return;
    this.assertCanReadChannel(sender, scopeId);
    if (recipient) this.assertCanReadChannel(recipient, scopeId);
  }
}
