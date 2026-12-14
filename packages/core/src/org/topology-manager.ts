import type { ModelInput } from './models.js';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  AgentPrincipal,
  EngineKind,
  IsolationMode,
  McpServerSpec,
  PermissionMode,
  ProjectRecord,
  ProjectStatus,
} from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export interface DynamicAgentRuntimeBinding extends ModelInput {
  readonly engineKind: EngineKind;
  readonly model?: string;
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly isolationMode?: IsolationMode;
  readonly permissionMode?: PermissionMode;
  readonly systemPrompt?: string;
  readonly mcpServers?: readonly McpServerSpec[];
}

export interface TopologyRuntimeHooks {
  readonly resolveModel: (principal: AgentPrincipal, input: ModelInput) => DynamicAgentRuntimeBinding;
  readonly registerAgentRuntime: (principal: AgentPrincipal, binding: DynamicAgentRuntimeBinding) => void;
  readonly closeAgentSession?: (hostSessionId: string) => Promise<void>;
  readonly onProjectStatusChanged?: (project: ProjectRecord) => void;
}

/**
 * TopologyManager — Phase 3 Dynamic Organization Management (Rev 2.3 §7.3 & §9.1):
 *  - Chief-only dynamic project creation / pause / resume / archive (`agora_manage_project`)
 *  - PM-only own-project dynamic Worker creation / pause / resume / retirement (`agora_manage_worker`)
 *  - Bumps principal `generation` immediately upon deactivation/archive so revoked tokens fail closed (403)
 */
export class TopologyManager {
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly hooks: TopologyRuntimeHooks;

  constructor(store: WorkspaceStateStore, policyGate: PolicyGate, hooks: TopologyRuntimeHooks) {
    this.store = store;
    this.policyGate = policyGate;
    this.hooks = hooks;
  }

  createProject(
    chief: AgentPrincipal,
    commandId: string,
    input: {
      readonly projectId: string;
      readonly name: string;
      readonly rootDir: string;
      readonly pmAgentId?: string;
      readonly engineKind?: EngineKind;
      readonly model?: string;
      readonly effort?: DynamicAgentRuntimeBinding['effort'];
      readonly permissionMode?: PermissionMode;
      readonly systemPrompt?: string;
      readonly mcpServers?: readonly McpServerSpec[];
    },
  ): { readonly replayed: boolean; readonly project: ProjectRecord; readonly pmPrincipal: AgentPrincipal } {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief') {
      throw new PolicyForbiddenError(`Only Chief may create projects (caller="${verified.agentId}", role="${verified.role}")`);
    }
    const actorKey = formatAgentActorKey(verified.agentId);
    const pmAgentId = input.pmAgentId ?? `${input.projectId}/pm`;
    const normalizedRoot = resolve(input.rootDir);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'org.project.create',
      payload: { ...input, pmAgentId, rootDir: normalizedRoot },
      handler: () => {
        if (this.store.getPrincipal(pmAgentId) && !this.store.getProject(input.projectId)) {
          throw new AgoraCoreError('AGENT_ID_CONFLICT', 409, 'PM ID already in use');
        }
        if (this.store.getProject(input.projectId)) {
          throw new AgoraCoreError('PROJECT_ALREADY_EXISTS', 409, `Project "${input.projectId}" already exists`);
        }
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
        this.hooks.registerAgentRuntime(pmPrincipal, {
          ...this.hooks.resolveModel(pmPrincipal, input),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
        });
        this.store.appendEvent('org.project_created', {
          projectId: project.projectId,
          name: project.name,
          rootDir: project.rootDir,
          pmAgentId: project.pmAgentId,
          pmPrincipal: { ...pmPrincipal, active: true },
          createdBy: verified.agentId,
        });
        return { project, pmPrincipal };
      },
    });
    return { replayed, ...result };
  }

  setProjectStatus(
    chief: AgentPrincipal,
    commandId: string,
    input: { readonly projectId: string; readonly status: ProjectStatus },
  ): { readonly replayed: boolean; readonly project: ProjectRecord; readonly affectedAgents: string[] } {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief') {
      throw new PolicyForbiddenError(`Only Chief may manage project lifecycle (caller="${verified.agentId}")`);
    }
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'org.project.status',
      payload: input,
      handler: () => {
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
      },
    });
    if (!replayed) {
      this.hooks.onProjectStatusChanged?.(result.project);
    }
    return { replayed, ...result };
  }

  createWorker(
    pm: AgentPrincipal,
    commandId: string,
    input: {
      readonly agentId: string;
      readonly engineKind?: EngineKind;
      readonly model?: string;
      readonly effort?: DynamicAgentRuntimeBinding['effort'];
      readonly writableRoots?: readonly string[];
      readonly sharedReadOnlyDeps?: readonly string[];
      readonly permissionMode?: PermissionMode;
      readonly systemPrompt?: string;
      readonly mcpServers?: readonly McpServerSpec[];
    },
  ): { readonly replayed: boolean; readonly worker: AgentPrincipal } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError(`Only a Project PM may spawn workers (caller="${verified.agentId}")`);
    }
    const projectId = verified.projectId;
    const project = this.store.getProject(projectId);
    if (project && project.status === 'archived') {
      throw new AgoraCoreError('PROJECT_ARCHIVED', 409, `Cannot spawn worker in archived project "${projectId}"`);
    }

    const projectRoot = project?.rootDir ?? verified.fileScope.projectRoots[0];
    if (!projectRoot) {
      throw new AgoraCoreError('PROJECT_ROOT_MISSING', 400, `Project "${projectId}" has no configured rootDir`);
    }
    const normalizedRoot = resolve(projectRoot);
    const writableRoots =
      input.writableRoots && input.writableRoots.length > 0
        ? input.writableRoots.map((r) => resolve(r))
        : [normalizedRoot];
    // Hard boundary: PM cannot grant a Worker writable roots outside the PM's own project root!
    for (const wr of writableRoots) {
      if (wr !== normalizedRoot && !wr.startsWith(`${normalizedRoot}/`)) {
        throw new PolicyForbiddenError(
          `PM "${verified.agentId}" cannot grant writableRoot "${wr}" outside project root "${normalizedRoot}"`,
        );
      }
    }

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'org.worker.create',
      payload: { ...input, projectId, writableRoots },
      handler: () => {
        const existing = this.store.getPrincipal(input.agentId);
        if (existing && this.store.getSetting('root')) {
          throw new AgoraCoreError('WORKER_ID_CONFLICT', 409, 'Member already registered. Use resume or set_model for an existing Worker');
        }
        if (existing && (existing.projectId !== projectId || existing.role !== 'worker')) {
          throw new PolicyForbiddenError(
            `Worker ID "${input.agentId}" belongs to another project or a non-Worker member`,
          );
        }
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
        this.hooks.registerAgentRuntime(worker, {
          ...this.hooks.resolveModel(worker, input),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
        });
        this.store.appendEvent('org.worker_created', {
          agentId: worker.agentId,
          projectId,
          generation: worker.generation,
          writableRoots,
          principal: { ...worker, active: true },
          createdBy: verified.agentId,
        });
        return worker;
      },
    });
    return { replayed, worker: result };
  }

  setWorkerActive(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly agentId: string; readonly active: boolean },
  ): { readonly replayed: boolean; readonly agentId: string; readonly active: boolean; readonly generation: number } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError(`Only a Project PM may manage workers (caller="${verified.agentId}")`);
    }
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'org.worker.active',
      payload: input,
      handler: () => {
        const target = this.store.getPrincipal(input.agentId);
        if (!target) throw new EntityNotFoundError('Worker', input.agentId);
        if (target.role !== 'worker' || target.projectId !== verified.projectId) {
          throw new PolicyForbiddenError(
            `PM "${verified.agentId}" cannot manage agent "${input.agentId}" outside project "${verified.projectId}"`,
          );
        }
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
      },
    });
    if (!replayed && !input.active && this.hooks.closeAgentSession) {
      const hostSessionId = `${this.store.workspaceId}:${input.agentId}`;
      void this.hooks.closeAgentSession(hostSessionId).catch(() => {});
    }
    return { replayed, ...result };
  }
}
