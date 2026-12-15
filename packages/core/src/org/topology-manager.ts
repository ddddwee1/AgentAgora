import { command } from '../store/command.js';
import { required, deny, conflict, invalid, fields } from '../support.js';
import type { AgentRuntimeBinding, ModelInput } from './runtime.js';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentPrincipal, ProjectRecord, ProjectStatus } from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export interface DynamicAgentRuntimeBinding extends Omit<AgentRuntimeBinding, 'userSelected' | 'modelInput'> {}
type MemberSettings = Partial<Omit<DynamicAgentRuntimeBinding, 'fallbacks' | 'isolationMode'>>;

export interface TopologyRuntimeHooks {
  readonly resolveModel: (principal: AgentPrincipal, input: ModelInput) => DynamicAgentRuntimeBinding;
  readonly registerAgentRuntime: (principal: AgentPrincipal, binding: DynamicAgentRuntimeBinding) => void;
  readonly closeAgentSession?: (hostSessionId: string) => Promise<void>;
  readonly onProjectStatusChanged?: (project: ProjectRecord) => void;
}

/** Chief manages projects. PMs manage their workers. Invalidate retired identities by advancing their generation. */
export class TopologyManager {
  constructor(private readonly store: WorkspaceStateStore, private readonly policyGate: PolicyGate,
    private readonly hooks: TopologyRuntimeHooks) {}

  private register(principal: AgentPrincipal, input: MemberSettings) {
    const { permissionMode, systemPrompt, mcpServers } = input;
    this.hooks.registerAgentRuntime(principal, {
      ...this.hooks.resolveModel(principal, input),
      ...(permissionMode && { permissionMode }), ...(systemPrompt && { systemPrompt }), ...(mcpServers && { mcpServers }),
    });
  }

  createProject(
    chief: AgentPrincipal,
    commandId: string,
    input: MemberSettings & {
      readonly projectId: string;
      readonly name: string;
      readonly rootDir: string;
      readonly pmAgentId?: string;
    },
  ): { readonly replayed: boolean; readonly project: ProjectRecord; readonly pmPrincipal: AgentPrincipal } {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief')
      deny(`Only Chief may create projects (caller="${verified.agentId}", role="${verified.role}")`);
    const actorKey = formatAgentActorKey(verified.agentId);
    const pmAgentId = input.pmAgentId ?? `${input.projectId}/pm`;
    const normalizedRoot = resolve(input.rootDir);

    const { replayed, result } = command(this.store, actorKey, commandId, 'org.project.create',
      { ...input, pmAgentId, rootDir: normalizedRoot }, () => {
      if (this.store.getPrincipal(pmAgentId) && !this.store.getProject(input.projectId))
        conflict('AGENT_ID_CONFLICT', 'PM ID already in use');
      if (this.store.getProject(input.projectId))
        conflict('PROJECT_ALREADY_EXISTS', `Project "${input.projectId}" already exists`);
      mkdirSync(normalizedRoot, { recursive: true });
      const project = this.store.upsertProject({
        projectId: input.projectId,
        name: input.name,
        rootDir: normalizedRoot,
        pmAgentId,
        status: 'active',
      });
      const pmPrincipal: AgentPrincipal = {
        workspaceId: this.store.workspaceId,
        agentId: pmAgentId,
        role: 'pm',
        projectId: input.projectId,
        generation: 1,
        allowedScopes: ['council', `project:${input.projectId}`],
        fileScope: {
          projectRoots: [normalizedRoot],
          sharedReadOnlyDeps: [],
          runtimeReadOnlyDirs: [],
          writableRoots: [normalizedRoot],
        },
      };
      this.register(pmPrincipal, input);
      this.store.appendEvent('org.project_created', {
        ...fields(project, 'projectId', 'name', 'rootDir', 'pmAgentId'),
        pmPrincipal: { ...pmPrincipal, active: true },
        createdBy: verified.agentId,
      });
      return { project, pmPrincipal };
    });
    return { replayed, ...result };
  }

  setProjectStatus(
    chief: AgentPrincipal,
    commandId: string,
    input: { readonly projectId: string; readonly status: ProjectStatus },
  ): { readonly replayed: boolean; readonly project: ProjectRecord; readonly affectedAgents: string[] } {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief') deny(`Only Chief may manage project lifecycle (caller="${verified.agentId}")`);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'org.project.status', input, () => {
      const project = this.store.updateProjectStatus(input.projectId, input.status);
      const affectedAgents: string[] = [];
      // Keep project lifecycle (`paused` / `active`) strictly separate from individual member `active` flags (R2b)!
      // Only permanent `archived` status revokes member generations & marks project principals inactive.
      if (input.status === 'archived') {
        for (const p of this.store.listPrincipals()) {
          if (p.projectId !== input.projectId) continue;
          const { active: _prev, ...base } = p;
          this.store.upsertPrincipal({ ...base, generation: p.generation + 1 }, false);
          affectedAgents.push(p.agentId);
        }
      }
      this.store.appendEvent('org.project_updated', {
        projectId: project.projectId,
        status: project.status,
        affectedAgents,
        updatedBy: verified.agentId,
      });
      return { project, affectedAgents };
    });
    if (!replayed) {
      this.hooks.onProjectStatusChanged?.(result.project);
    }
    return { replayed, ...result };
  }

  createWorker(
    pm: AgentPrincipal,
    commandId: string,
    input: MemberSettings & {
      readonly agentId: string;
      readonly writableRoots?: readonly string[];
      readonly sharedReadOnlyDeps?: readonly string[];
    },
  ): { readonly replayed: boolean; readonly worker: AgentPrincipal } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId)
      deny(`Only a Project PM may spawn workers (caller="${verified.agentId}")`);
    const projectId = verified.projectId;
    const project = this.store.getProject(projectId);
    if (project && project.status === 'archived')
      conflict('PROJECT_ARCHIVED', `Cannot spawn worker in archived project "${projectId}"`);

    const projectRoot = project?.rootDir ?? verified.fileScope.projectRoots[0];
    if (!projectRoot) invalid('PROJECT_ROOT_MISSING', `Project "${projectId}" has no configured rootDir`);
    const normalizedRoot = resolve(projectRoot);
    const writableRoots =
      input.writableRoots && input.writableRoots.length > 0
        ? input.writableRoots.map((r) => resolve(r))
        : [normalizedRoot];
    // Hard boundary: PM cannot grant a Worker writable roots outside the PM's own project root!
    for (const wr of writableRoots) {
      if (wr !== normalizedRoot && !wr.startsWith(`${normalizedRoot}/`))
        deny(`PM "${verified.agentId}" cannot grant writableRoot "${wr}" outside project root "${normalizedRoot}"`);
    }

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'org.worker.create',
      { ...input, projectId, writableRoots }, () => {
      const existing = this.store.getPrincipal(input.agentId);
      if (existing && this.store.getSetting('root'))
        conflict('WORKER_ID_CONFLICT', 'Member already registered. Use resume or set_model for an existing Worker');
      if (existing && (existing.projectId !== projectId || existing.role !== 'worker'))
        deny(`Worker ID "${input.agentId}" belongs to another project or a non-Worker member`);
      for (const wr of writableRoots) {
        mkdirSync(wr, { recursive: true });
      }
      const nextGen = existing ? existing.generation + 1 : 1;
      const worker: AgentPrincipal = {
        workspaceId: this.store.workspaceId,
        agentId: input.agentId,
        role: 'worker',
        projectId,
        generation: nextGen,
        allowedScopes: [`project:${projectId}`],
        fileScope: {
          projectRoots: [normalizedRoot],
          sharedReadOnlyDeps: [...(input.sharedReadOnlyDeps ?? [])],
          runtimeReadOnlyDirs: [],
          writableRoots,
        },
      };
      this.register(worker, input);
      this.store.appendEvent('org.worker_created', {
        agentId: worker.agentId,
        projectId,
        generation: worker.generation,
        writableRoots,
        principal: { ...worker, active: true },
        createdBy: verified.agentId,
      });
      return worker;
    });
    return { replayed, worker: result };
  }

  setWorkerActive(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly agentId: string; readonly active: boolean },
  ): { readonly replayed: boolean; readonly agentId: string; readonly active: boolean; readonly generation: number } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId)
      deny(`Only a Project PM may manage workers (caller="${verified.agentId}")`);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'org.worker.active', input, () => {
      const target = required(this.store.getPrincipal(input.agentId), 'Worker', input.agentId);
      if (target.role !== 'worker' || target.projectId !== verified.projectId)
        deny(`PM "${verified.agentId}" cannot manage agent "${input.agentId}" outside project "${verified.projectId}"`);
      // Bump generation on deactivation so any previously issued token is immediately revoked (403)!
      const nextGen = input.active ? target.generation : target.generation + 1;
      const { active: _prev, ...base } = target;
      this.store.upsertPrincipal({ ...base, generation: nextGen }, input.active);
      this.store.appendEvent('org.worker_updated', {
        agentId: target.agentId,
        projectId: verified.projectId,
        active: input.active,
        generation: nextGen,
        updatedBy: verified.agentId,
      });
      return { agentId: target.agentId, active: input.active, generation: nextGen };
    });
    if (!replayed && !input.active && this.hooks.closeAgentSession) {
      const hostSessionId = `${this.store.workspaceId}:${input.agentId}`;
      void this.hooks.closeAgentSession(hostSessionId).catch(() => {});
    }
    return { replayed, ...result };
  }
}
