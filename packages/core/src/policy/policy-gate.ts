import { deny } from '../support.js';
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
    if (this.sharesCheckout(from,to)) return true;
    return this.store.getSetting('local.trust') === 'autonomous' &&
      this.store.getProject(from)?.status === 'active' && this.store.getProject(to)?.status === 'active';
  }

  filterVisibleRoster(caller: AgentPrincipal): AgentPrincipal[] {
    const { role, projectId } = this.assertPrincipalActive(caller);
    return this.store.listPrincipals().filter(p => p.active &&
      (role === 'chief' || p.role === 'chief' || p.projectId === projectId || this.canContact(projectId, p.projectId) || (role === 'pm' && p.role === 'pm')));
  }

  /** Enforces channel read permissions per Rev 2.3 §3.3 & §7.3. */
  assertCanReadChannel(caller: AgentPrincipal, scopeId: string, options?: { audit?: boolean }): void {
    const verified = this.assertPrincipalActive(caller);

    if (verified.role === 'chief') {
      if (scopeId === 'root' || scopeId === 'council') return;
      if (scopeId.startsWith('pm-dm:') && options?.audit === true) return;
      deny(`Chief "${verified.agentId}" cannot read channel "${scopeId}" (pm-dm requires explicit audit=true; project channels are private)`);
    }

    if (verified.role === 'pm') {
      if (scopeId === 'council' || scopeId === `project:${verified.projectId}`) return;
      const pair = parsePmDmProjects(scopeId);
      if (pair && pair[0] !== pair[1] && verified.projectId && (pair[0] === verified.projectId || pair[1] === verified.projectId)) {
        return;
      }
      throw new PolicyForbiddenError(`PM "${verified.agentId}" cannot read channel "${scopeId}"`);
    }

    // Worker
    if (scopeId === `project:${verified.projectId}`) return;
    deny(`Worker "${verified.agentId}" (project=${verified.projectId}) is forbidden from reading channel "${scopeId}"`);
  }

  /** Enforces channel / agent-to-agent send permissions per Rev 2.3 §3.3 matrix. */
  channelStart(scopeId: string) {
    const ids = parsePmDmProjects(scopeId) ?? (scopeId.startsWith('project:') ? [scopeId.slice(8)] : []);
    return Math.max(0, ...ids.map(id => this.store.getProject(id)?.epochStartedSeq ?? 0));
  }

  /** Strictly validates `pm-dm:<pair>` scope, peer projects/PMs, caller membership, and recipient membership on send. */
  assertValidPmDmSend(scopeId: string, caller?: AgentPrincipal, recipient?: AgentPrincipal): void {
    if (!scopeId.startsWith('pm-dm:')) return;
    const pair = parsePmDmProjects(scopeId);
    if (!pair) deny(`Invalid pm-dm scope "${scopeId}"`);
    if (pair[0] === pair[1]) {
      deny(`Invalid self pm-dm scope "${scopeId}": projects must be distinct`);
    }
    const canonical = formatPmDmScope(pair[0], pair[1]);
    if (canonical !== scopeId) {
      deny(`Non-canonical pm-dm scope "${scopeId}"; expected "${canonical}"`);
    }
    const hasProjectRegistry = this.store.listProjects().length > 0;
    for (const projId of pair) {
      const project = this.store.getProject(projId);
      if (project) {
        if (project.status === 'archived') {
          deny('归档项目的私聊仅供查阅');
        }
        const pm = (project.pmAgentId ? this.store.getPrincipal(project.pmAgentId) : null);
        if (!pm || !pm.active || pm.role !== 'pm' || pm.projectId !== projId) {
          deny(`Project "${projId}" does not have an active PM for pm-dm scope "${scopeId}"`);
        }
      } else if (hasProjectRegistry) {
        deny(`Unknown project "${projId}" in pm-dm scope "${scopeId}"`);
      } else {
        const pm = this.store.listPrincipals().find((p) => p.active && p.role === 'pm' && p.projectId === projId);
        if (!pm) {
          deny(`Unknown project "${projId}" in pm-dm scope "${scopeId}"`);
        }
      }
    }
    if (caller) {
      if (caller.role !== 'pm' || !caller.projectId || (pair[0] !== caller.projectId && pair[1] !== caller.projectId)) {
        deny(`Agent "${caller.agentId}" cannot send into pm-dm scope "${scopeId}"`);
      }
    }
    if (recipient) {
      const storedRecipient = this.store.getPrincipal(recipient.agentId);
      if (!storedRecipient || !storedRecipient.active || storedRecipient.role !== 'pm' || !storedRecipient.projectId) {
        deny(`Recipient "${recipient.agentId}" is not an active PM eligible for pm-dm scope "${scopeId}"`);
      }
      if (pair[0] !== storedRecipient.projectId && pair[1] !== storedRecipient.projectId) {
        deny(`Recipient "${storedRecipient.agentId}" (project=${storedRecipient.projectId}) does not belong to pm-dm scope "${scopeId}"`);
      }
      if (caller && (storedRecipient.projectId === caller.projectId || storedRecipient.agentId === caller.agentId)) {
        deny(`PM "${caller.agentId}" cannot send a directed pm-dm to own project "${storedRecipient.agentId}" in "${scopeId}"`);
      }
    }
  }

  assertCanSendMessage(caller: AgentPrincipal, scopeId: string, recipientAgentId?: string): void {
    if (parsePmDmProjects(scopeId)?.some(id => this.store.getProject(id)?.status === 'archived'))
      deny('归档项目的私聊仅供查阅');
    const sender = this.assertPrincipalActive(caller);
    const recipient = recipientAgentId ? this.store.getPrincipal(recipientAgentId) ?? undefined : undefined;
    if (recipientAgentId && !recipient?.active) deny('Unknown or inactive recipient ' + recipientAgentId);
    if (scopeId.startsWith('pm-dm:')) return this.assertValidPmDmSend(scopeId, sender, recipient);

    // Direct notes never grant the sender access to the recipient's channel history.
    if (recipient?.role === 'chief' && scopeId === 'root') return;
    if (recipient?.projectId && scopeId === 'project:' + recipient.projectId &&
        (sender.role === 'chief' || this.canContact(sender.projectId, recipient.projectId))) return;
    this.assertCanReadChannel(sender, scopeId);
    if (recipient) this.assertCanReadChannel(recipient, scopeId);
  }

  /** Enforces board read/write permissions per Rev 2.3 §7.3. */
  assertCanAccessBoard(caller: AgentPrincipal, scopeId: string, action: 'read' | 'write' | 'publish_contract'): void {
    const verified = this.assertPrincipalActive(caller);

    if (action === 'publish_contract') {
      if (verified.role !== 'pm') deny(`Only a PM can publish contracts to council (caller role=${verified.role})`);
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

  assertSanitizedExternalDependencyPayload(summary: string, metadata?: Record<string, unknown>): void {
    if (metadata) {
      for (const forbiddenKey of ['internalTaskId', 'taskId', 'workerId', 'workerAgentId', 'reviewNotes']) {
        if (forbiddenKey in metadata)
          deny(`Cross-domain external dependency request must not expose internal field "${forbiddenKey}"`);
      }
    }
    if (/\btask-[a-f0-9]{8}\b/i.test(summary))
      deny('Cross-domain external dependency summary must not leak internal taskId references');
  }
}
