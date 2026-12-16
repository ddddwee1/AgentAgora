import { command } from '../store/command.js';
import { required, deny, conflict, invalid, fields } from '../support.js';
import type { AgentRuntimeBinding, ModelInput } from './runtime.js';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentPrincipal, AgentTemplateConfig, ProjectRecord, ProjectStatus } from '@agora/protocol';
import { AgentTemplateConfigSchema, formatAgentActorKey } from '@agora/protocol';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export interface DynamicAgentRuntimeBinding extends Omit<AgentRuntimeBinding, 'userSelected' | 'runtimeOverride' | 'modelInput'> {}
type MemberSettings = Partial<Omit<DynamicAgentRuntimeBinding, 'fallbacks' | 'isolationMode'>>;

type ProjectInput = MemberSettings & { projectId: string; name: string; rootDir: string; pmAgentId?: string | null };
type ProjectResult = { replayed: boolean; project: ProjectRecord; pmPrincipal: AgentPrincipal | null };

export interface ProjectChangedOptions {
  readonly pinRuntimeModels?: ReadonlySet<string>;
  readonly inheritDeclaredFor?: ReadonlySet<string>;
  readonly declaredPm?: AgentTemplateConfig;
  readonly declaredWorkers?: ReadonlyMap<string, AgentTemplateConfig>;
}

export interface TopologyRuntimeHooks {
  readonly resolveModel: (principal: AgentPrincipal, input: ModelInput) => DynamicAgentRuntimeBinding;
  readonly registerAgentRuntime: (principal: AgentPrincipal, binding: DynamicAgentRuntimeBinding) => void;
  readonly closeAgentSession?: (hostSessionId: string) => Promise<void>;
  readonly projectChanged?: (id: string, options?: ProjectChangedOptions) => void;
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

  createProject(chief: AgentPrincipal, commandId: string, input: ProjectInput & {pmAgentId?: string}): ProjectResult & {pmPrincipal: AgentPrincipal};
  createProject(chief: AgentPrincipal, commandId: string, input: ProjectInput): ProjectResult;
  createProject(chief: AgentPrincipal, commandId: string, input: ProjectInput): ProjectResult {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief')
      deny(`Only Chief may create projects (caller="${verified.agentId}", role="${verified.role}")`);
    const actorKey = formatAgentActorKey(verified.agentId);
    if (this.store.getSetting('org.active')) conflict('ORG_BUSY', '重组期间不能变更项目');
    const pmAgentId = input.pmAgentId === null ? null : input.pmAgentId ?? `${input.projectId}/pm`;
    const normalizedRoot = resolve(input.rootDir);

    const { replayed, result } = command(this.store, actorKey, commandId, 'org.project.create',
      { ...input, pmAgentId, rootDir: normalizedRoot }, () => {
      if (pmAgentId && this.store.getPrincipal(pmAgentId) && !this.store.getProject(input.projectId))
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
      if (pmAgentId === null) {
        this.store.appendEvent('org.project_created', {
          ...fields(project, 'projectId', 'name', 'rootDir', 'pmAgentId'), createdBy: verified.agentId,
        });
        if (!commandId.startsWith('setup:')) this.hooks.projectChanged?.(project.projectId);
        return { project, pmPrincipal: null };
      }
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
      const resolvedPm = this.store.listAgentRuntimeBindings().find((row) => row.agentId === pmPrincipal.agentId)?.binding;
      const explicitPmModel =
        (input.engineKind || input.model || input.effort) && resolvedPm && resolvedPm.engineKind !== 'scripted-mock'
          ? AgentTemplateConfigSchema.parse({
              adapter: input.engineKind ?? resolvedPm.engineKind,
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.effort !== undefined ? { effort: input.effort } : {}),
            })
          : undefined;
      this.store.appendEvent('org.project_created', {
        ...fields(project, 'projectId', 'name', 'rootDir', 'pmAgentId'),
        pmPrincipal: { ...pmPrincipal, active: true },
        createdBy: verified.agentId,
      });
      if (!commandId.startsWith('setup:')) {
        this.hooks.projectChanged?.(project.projectId, explicitPmModel ? { declaredPm: explicitPmModel } : undefined);
      }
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
      if (input.status === 'draining' || this.store.getSetting('org.active'))
        conflict('ORG_BUSY', '重组期间不能变更项目状态');
      const original = this.store.getProject(input.projectId);
      if (original?.status === 'archived' && input.status !== 'archived')
        conflict('PROJECT_ARCHIVED', '归档项目不能恢复旧身份');
      if (input.status === 'archived' && this.store.getSetting('root') &&
          (this.store.listTasks({ projectId: input.projectId }).some(t => !['failed','succeeded','cancelled','superseded_by_quorum','timed_out','budget_exhausted'].includes(t.status)) ||
          this.store.listWorktreeRecords({ projectId: input.projectId }).some(w => ['active','conflict'].includes(w.status)) ||
          this.store.listContracts().some(c => this.store.contractOwner(c.contractId)?.projectId === input.projectId) ||
          this.store.listExternalDependencies().some(d => [d.fromProjectId,d.toProjectId].includes(input.projectId) && ['requested','offered'].includes(d.stage))))
        conflict('PROJECT_IN_USE', '请通过重组预览排空项目并移交契约');
      const project = this.store.updateProjectStatus(input.projectId, input.status);
      const affectedAgents: string[] = [];
      // Keep project lifecycle (`paused` / `active`) strictly separate from individual member `active` flags (R2b)!
      // Only permanent `archived` status revokes member generations & marks project principals inactive.
      if (input.status === 'archived') {
        for (const p of this.store.listPrincipals()) {
          if (p.projectId !== input.projectId) continue;
          const { active: _prev, ...base } = p;
          this.store.upsertPrincipal({ ...base, generation: p.generation + 1 }, false);
          this.store.clearSessionCheckpoint(this.store.workspaceId + ':' + p.agentId);
          this.store.setSetting('inbox:' + p.agentId, undefined);
          this.store.onAfterCommit(() => { void this.hooks.closeAgentSession?.(this.store.workspaceId + ':' + p.agentId).catch(() => {}); });
          affectedAgents.push(p.agentId);
        }
      }
      this.store.appendEvent('org.project_updated', {
        projectId: project.projectId,
        status: project.status,
        affectedAgents,
        updatedBy: verified.agentId,
      });
      if (input.status === 'archived') this.hooks.projectChanged?.(project.projectId);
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
      readonly projectId?: string;
      readonly ownerWaveId?: string;
      readonly writableRoots?: readonly string[];
      readonly sharedReadOnlyDeps?: readonly string[];
    },
  ): { readonly replayed: boolean; readonly worker: AgentPrincipal } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    const projectId = verified.projectId ?? input.projectId;
    if (!projectId || (input.projectId && input.projectId !== projectId) ||
        (verified.role !== 'pm' && !(verified.role === 'chief' && this.store.getProject(projectId)?.pmAgentId === null)))
      deny('Worker creation requires the project coordinator');
    const project = this.store.getProject(projectId);
    if (project && ['archived', 'draining'].includes(project.status))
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
      if (input.ownerWaveId && this.store.getWave(input.ownerWaveId)?.status !== 'running')
        conflict('WAVE_INACTIVE', '临时成员需要运行中的目标');
      if (existing && this.store.getSetting('root') && (existing.active || existing.tenure !== 'ephemeral'))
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
        projectEpoch: project?.epoch ?? 1,
        tenure: input.ownerWaveId ? 'ephemeral' : 'persistent',
        ownerWaveId: input.ownerWaveId ?? null,
        allowedScopes: [`project:${projectId}`],
        fileScope: {
          projectRoots: [normalizedRoot],
          sharedReadOnlyDeps: [...(input.sharedReadOnlyDeps ?? [])],
          runtimeReadOnlyDirs: [],
          writableRoots,
        },
      };
      this.register(worker, input);
      const resolved = this.store.listAgentRuntimeBindings().find(row => row.agentId === worker.agentId)?.binding;
      this.store.appendEvent('org.worker_created', {
        agentId: worker.agentId,
        projectId,
        generation: worker.generation, model: resolved?.model, effort: resolved?.effort, engineKind: resolved?.engineKind,
        writableRoots,
        principal: { ...worker, active: true },
        createdBy: verified.agentId,
      });
      const explicitWorkerModel =
        !input.ownerWaveId && (input.engineKind || input.model || input.effort) && resolved && resolved.engineKind !== 'scripted-mock'
          ? AgentTemplateConfigSchema.parse({
              adapter: input.engineKind ?? resolved.engineKind,
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.effort !== undefined ? { effort: input.effort } : {}),
            })
          : undefined;
      if (!input.ownerWaveId && !commandId.startsWith('setup:')) {
        this.hooks.projectChanged?.(
          projectId,
          explicitWorkerModel ? { declaredWorkers: new Map([[worker.agentId, explicitWorkerModel]]) } : undefined,
        );
      }
      return worker;
    });
    return { replayed, worker: result };
  }

  setWorkerActive(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly agentId: string; readonly projectId?: string; readonly active: boolean; readonly retire?: boolean },
  ): { readonly replayed: boolean; readonly agentId: string; readonly active: boolean; readonly generation: number } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    const projectId = verified.projectId ?? input.projectId;
    if (!projectId || (input.projectId && input.projectId !== projectId) ||
        (verified.role !== 'pm' && !(verified.role === 'chief' && this.store.getProject(projectId)?.pmAgentId === null)))
      deny('Only the project coordinator may manage workers');
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'org.worker.active', input, () => {
      const target = required(this.store.getPrincipal(input.agentId), 'Worker', input.agentId);
      if (target.role !== 'worker' || target.projectId !== projectId)
        deny(`PM "${verified.agentId}" cannot manage agent "${input.agentId}" outside project "${verified.projectId}"`);
      // Bump generation on deactivation so any previously issued token is immediately revoked (403)!
      if (input.active && target.tenure === 'ephemeral' && this.store.getWave(target.ownerWaveId!)?.status !== 'running')
        conflict('WAVE_INACTIVE', '临时成员的目标已结束');
      const nextGen = input.active ? target.generation : target.generation + 1;
      const { active: _prev, ...base } = target;
      this.store.upsertPrincipal({ ...base, generation: nextGen }, input.active);
      if (input.retire && target.tenure !== 'ephemeral') {
        if (this.store.listTasks().some(t => t.assignee === target.agentId && !['succeeded','cancelled','failed','superseded_by_quorum','timed_out','budget_exhausted'].includes(t.status)))
          conflict('MEMBER_IN_USE', '成员仍有未完成的任务');
        this.hooks.projectChanged?.(target.projectId!);
      }
      if (!input.active) this.store.clearSessionCheckpoint(this.store.workspaceId + ':' + target.agentId);
      this.store.appendEvent('org.worker_updated', {
        agentId: target.agentId,
        projectId,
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
