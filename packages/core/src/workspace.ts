import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { invalid, conflict, fields } from './support.js';
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import YAML from 'yaml';
import {
  formatAgentActorKey,
  AgoraConfigInputSchema,
  type AgentPrincipal,
  type ActorKey,
} from '@agora/protocol';
import type { AgoraOrchestratorOptions } from './orchestrator.js';
import { AgoraOrchestrator } from './orchestrator.js';
import { EntityNotFoundError } from './errors.js';

export { validName } from './org/team.js';
import { validateFocus } from './org/repositories.js';
import { allowedChecks } from './runtime/checks.js';
import { sessionStartFailure } from './runtime/dispatch.js';
import { turnFailure } from './runtime/turn-stream.js';
import { workspaceModels } from './org/models.js';
import { MAX_YAML_ALIAS_COUNT, isPlainRecord, readOwnValue } from './org/yaml-config.js';
import { readConfig, fingerprint } from './org/config-file.js';
import { validName } from './org/team.js';

export function openWorkspace(options: AgoraOrchestratorOptions & { rootDir: string; configFile?: string }): AgoraOrchestrator {
  const { dbPath, workspaceId, providers } = options;
  validName(workspaceId, 'workspace ID');
  const firstOpen = !existsSync(dbPath);
  const root = realpathSync(options.rootDir);
  if (!statSync(root).isDirectory()) throw new Error('Expected a workspace directory');
  const file = options.configFile ?? join(root, 'agora.config.yaml');
  let config = options.config;
  if (firstOpen && !config) {
    const supplied = options.configFile || existsSync(file);
    const raw = supplied ? YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: MAX_YAML_ALIAS_COUNT }) : {};
    config = workspaceModels(raw, (['agy-acp', 'codex-app-server'] as const).filter(e => providers[e]));
  }
  const org = new AgoraOrchestrator({ ...options, config });
  const { store, topologyManager, config: effective } = org;
  try {
    if (!store.getSetting<string>('root')) {
      const chief: AgentPrincipal = {
        workspaceId, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
        allowedScopes: ['root', 'council'], fileScope: {
          projectRoots: [root], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [],
        },
      };
      const entries = Object.entries(effective.projects);
      if (!entries.length) entries.push(['main', { name: 'Main', rootDir: root }]);
      store.transaction(() => {
        store.setSetting('root', root);
        store.setSetting('configFile', join(realpathSync(dirname(file)), basename(file)));
        store.setSetting('implicitMain', Object.keys(effective.projects).length === 0);
        store.setSetting('config', effective);
        store.setSetting('config.version', 1);
        store.setSetting('config.fingerprint', fingerprint(readConfig(file)));
        org.registerAgent(chief, org.resolveMemberModel(chief));
        for (const [projectId, spec] of entries) {
          validName(projectId, 'project ID');
          const rootDir = realpathSync(resolve(dirname(file), spec.rootDir ?? (spec.focusPaths?.length ? '.' : projectId)));
          if (!statSync(rootDir).isDirectory()) throw new Error('Expected a project directory ' + rootDir);
          validateFocus(rootDir, spec);
          const { pmPrincipal } = topologyManager.createProject(chief, 'init:' + projectId, {
            projectId, name: spec.name ?? projectId, rootDir, ...(spec.pm === null ? { pmAgentId: null } : {}),
          });
          for (const name of Object.keys(spec.workers ?? {})) {
            const agentId = name.startsWith(projectId + '/') ? name : projectId + '/' + name;
            formatAgentActorKey(agentId);
            topologyManager.createWorker(pmPrincipal ?? chief, 'init:' + agentId, { agentId, projectId });
          }
        }
      });
    } else if (!options.config) {
      restoreRuntime(org, store.getSetting<string>('configFile'));
    }
    // Pin the initial script definitions once. Reopening a workspace must not approve edits.
    if (store.getSetting('local.checks') === undefined)
      store.setSetting('local.checks', allowedChecks(store.getSetting<string>('root')!));
    org.boot();
    return org;
  } catch (error) {
    const incomplete = firstOpen && !store.getSetting('root');
    store.close();
    if (incomplete && dbPath !== ':memory:') rmSync(dbPath, { force: true });
    throw error;
  }
}

// Policy and limits are restored independently. A malformed field must not
// block opening the workspace or change another field.
function restoreRuntime(org: AgoraOrchestrator, path?: string) {
  if (!path) return;
  const { config, store, workspaceId } = org;
  const { runtime } = config;
  let parsed: unknown;
  const raw = readConfig(path);
  try { parsed = YAML.parse(raw?.trim() || '{}', { maxAliasCount: MAX_YAML_ALIAS_COUNT }); }
  catch { return; }
  if (!isPlainRecord(parsed)) return;
  const policy = readOwnValue(parsed, 'runtime') ?? {};
  if (!isPlainRecord(policy)) return;
  const next = { ...runtime };
  const fields = AgoraConfigInputSchema.shape.runtime.removeDefault().shape;
  for (const [key, schema] of Object.entries(fields)) {
    const value = readOwnValue(policy, key);
    if (value === undefined) continue;
    const field = schema.safeParse(value);
    if (field.success) Object.assign(next, { [key]: field.data });
  }
  if (isDeepStrictEqual(next, runtime)) return;
  store.transaction(() => {
    org.installTeam({ ...config, runtime: next }, false);
    if (runtime.defaultPermissionMode !== next.defaultPermissionMode) {
      for (const p of store.listPrincipals()) store.clearSessionCheckpoint(workspaceId + ':' + p.agentId);
    }
  });
  org.scheduler.setLimits(next.concurrency);
  org.scheduler.setMaxResidentProcesses(next.maxResidentProcesses);
}

export interface Submission {
  text: string;
  setup?: boolean;
  dryRun?: boolean;
  readOnly?: boolean;
  worktree?: boolean;
  applyPreview?: boolean;
  projectId?: string;
  worker?: string;
  requestedWorkerIds?: string[];
  chief?: boolean;
}

export class UserWorkspace {
  private readonly launches = new Map<string, Promise<unknown>>();
  constructor(private readonly org: Pick<AgoraOrchestrator,
    'store' | 'workspaceId' | 'config' | 'team' | 'models' | 'converse' | 'policyGate' | 'ensureRequestedWorkers' |
    'isAgentBusy' | 'intervene' | 'runWave' | 'parallel'>) {}

  private chief() {
    const chief = this.org.store.listPrincipals().find(p => p.active && p.role === 'chief');
    if (!chief) throw new EntityNotFoundError('Chief', this.org.workspaceId);
    return chief;
  }

  async submit(actor: ActorKey, commandId: string, input: Submission): Promise<unknown> {
    try {
      return await this.routeSubmission(actor, commandId, input);
    } catch (error) {
      const startupError = sessionStartFailure(error);
      if (!startupError) throw error;
      return { status: 'failed', reason: 'session_start_failed', startupError, exitCode: 1 };
    }
  }

  private async routeSubmission(actor: ActorKey, commandId: string, input: Submission): Promise<unknown> {
    const { org } = this;
    const { store } = org;
    const chief = this.chief();
    if (input.setup && input.applyPreview) return org.team.applyPreview(chief, commandId);
    const readOnly = !!input.readOnly || org.config.runtime.defaultPermissionMode !== 'yolo';
    const text = input.text.trim();
    if (!text) invalid('EMPTY_GOAL', 'Enter a goal or message');
    const addressed = !input.setup && !input.chief && !input.projectId
      ? /^@([^\s]+)\s+([\s\S]+)$/.exec(text) : null;
    if (addressed) {
      const name = addressed[1]!.toLowerCase();
      const members = store.listPrincipals().filter(p => p.active && p.tenure !== 'ephemeral');
      const exact = members.find(p => p.agentId.toLowerCase() === name);
      const matches = exact ? [exact] : members.filter(p => p.agentId.split('/').at(-1)?.toLowerCase() === name);
      if (matches.length !== 1) invalid('AMBIGUOUS_MEMBER', '请指定唯一成员，例如 @main/gpt');
      const recipient = matches[0]!;
      const body = addressed[2]!.trim();
      if (org.isAgentBusy(recipient.agentId)) {
        if (readOnly) invalid('MEMBER_BUSY', '成员正在执行任务，请稍后发起只读分析');
        return org.intervene(actor, recipient.agentId, body);
      }
      if (recipient.role === 'chief') return this.submit(actor, commandId, { ...input, text: body, chief: true });
      return this.submit(actor, commandId, { ...input, text: body, projectId: recipient.projectId!,
        worker: recipient.role === 'worker' ? recipient.agentId : undefined });
    }
    const projects = store.listProjects('active');
    const root = store.getSetting<string>('root');
    const direct = projects.every(p => p.rootDir === root) ? projects[0] : undefined;
    if (!input.projectId && (input.worker || input.requestedWorkerIds || input.worktree))
      invalid('PROJECT_REQUIRED', '请用 --project 指定项目');
    if (input.worktree && (readOnly || input.chief)) invalid('WORKTREE_SCOPE', '独立副本需要可写项目任务');
    if (input.setup || (!input.projectId && !input.chief)) {
      const request = {actorKey:actor,commandId,commandType:'workspace.submit',payload:input};
      if (!input.setup) {
        const prior = store.lookupIdempotentCommand<{waveId?:string; reply?:unknown}>(request);
        if (prior.found) {
          if (prior.result.reply) return prior.result.reply;
          if (prior.result.waveId && store.getWave(prior.result.waveId) && !store.getSetting('planning:'+prior.result.waveId))
            return this.run(prior.result.waveId);
          return {status:'running',reason:'in_progress',exitCode:2};
        }
      }
      const blocked = org.models.holds.find(h => h.agentId === chief.agentId);
      if (blocked) return { modelRequests: [blocked], exitCode: 2 };
      if (input.setup) return org.team.setup(chief, commandId, text, input.dryRun === true);
      if (org.isAgentBusy(chief.agentId)) conflict('SESSION_BUSY','Chief is busy');
      // Reserve the same durable command receipt as a named task before contacting the provider.
      const {result} = store.executeIdempotentCommand({...request,handler:()=>{
        store.appendChannelMessage({scopeId:'root',fromActor:actor,toActor:formatAgentActorKey(chief.agentId),body:text});
        return {waveId:'wave-'+randomUUID()};
      }});
      try {
        const { terminalEvent: ev, waveId } = await org.converse(chief.agentId,text,readOnly,result.waveId);
        const answer = 'finalText' in ev ? ev.finalText ?? '' : '';
        const hold = org.models.holds.find(h => h.agentId === chief.agentId);
        if (answer) store.appendChannelMessage({ scopeId:'root',fromActor:formatAgentActorKey(chief.agentId),toActor:actor,body:answer });
        if (waveId) {
          if (hold) org.models.block(chief.agentId,waveId,hold.reason);
          return this.run(waveId);
        }
        const reply = {answer,status:ev.type,turnError:turnFailure(ev),...(hold ? {modelRequests:[hold]} : {}),
          exitCode:hold ? 2 : ev.type==='turn.completed' ? 0 : 1};
        store.updateIdempotentCommandResponse(actor,commandId,{reply});
        return reply;
      } catch(error) {
        const startupError=sessionStartFailure(error);
        store.updateIdempotentCommandResponse(actor,commandId,{reply:{status:'failed',exitCode:1,startupError}});
        throw error;
      }
    }
    const { result: waveId } = store.executeIdempotentCommand({
      actorKey: actor, commandId, commandType: 'workspace.submit', payload: input,
      handler: () => {
        const wave = store.createWave({ goal: text });
        store.appendChannelMessage({ scopeId: 'root', fromActor: actor, toActor: formatAgentActorKey(chief.agentId),
          body: text, metadata: { waveId: wave.waveId } });
        if (readOnly) store.setSetting('readOnly.wave:' + wave.waveId, true);
        const projectId = input.projectId ?? direct?.projectId ?? (projects.length === 1 ? projects[0]?.projectId : undefined);
        const project = projectId && store.getProject(projectId);
        if (!project || project.status !== 'active') invalid('PROJECT_INACTIVE', '请选择活跃项目');
        const id = project.projectId;
        const inline = input.chief;
        let assignee = chief.agentId;
        if (inline) {
          if (input.worker || input.requestedWorkerIds || !chief.fileScope.projectRoots.includes(project.rootDir))
            invalid('CHIEF_SCOPE', 'Chief 只能直接执行当前工作区根目录的任务');
        } else {
          const manager = org.policyGate.projectCoordinator(id);
          if (input.requestedWorkerIds) org.ensureRequestedWorkers(wave.waveId, manager, input.requestedWorkerIds, {}, id);
          assignee = manager.agentId;
          if (input.worker || manager.role === 'chief') {
            const selected = input.worker && (input.worker.includes('/') ? input.worker : id + '/' + input.worker);
            const available = store.listPrincipals().filter(p => p.active && p.projectId === id &&
              p.role === 'worker' && (!p.ownerWaveId || p.ownerWaveId === wave.waveId) && (!selected || p.agentId === selected));
            if (available.length !== 1) invalid('WORKER_REQUIRED', '请通过 --worker 指定一位本项目的活跃成员');
            assignee = available[0]!.agentId;
          }
        }
        const task = store.createTask({ waveId:wave.waveId, projectId:id, title:text, acceptanceCriteria:text,
          assignee, acceptor: inline ? project.pmAgentId ?? chief.agentId : chief.agentId,
          targetDir:inline ? project.rootDir : null, readOnly, delivery:'auto' });
        if (inline) store.setSetting('chiefTask:' + task.taskId, true);
        if (input.worktree) org.parallel.isolate(task);
        return wave.waveId;
      },
    });
    return this.run(waveId);
  }

  run(waveId: string): Promise<unknown> {
    const existing = this.launches.get(waveId);
    if (existing) return existing;
    const promise = this.start(waveId).finally(() => this.launches.delete(waveId));
    this.launches.set(waveId, promise);
    return promise;
  }

  private async start(waveId: string) {
    const { org } = this;
    const { store } = org;
    const summary = await org.runWave(waveId);
    const tasks = store.listTasks({ waveId });
    const deliveries = tasks.map(t => {
      const a = store.listArtifacts(t.taskId).at(-1);
      const { helper } = t;
      // Hide the first round only when Chief also delivered its synthesis.
      const parentTaskId = helper ? (helper.background ? undefined : helper.parent)
        : store.getSetting('consult:' + t.taskId) && store.listDependencies({targetTaskId:t.taskId})
          .find(d => store.getSetting('chiefTask:' + d.requesterTaskId))?.requesterTaskId;
      return { ...fields(t, 'taskId', 'title', 'assignee', 'status'),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(helper && !t.required ? { optional: true } : {}),
        version: a?.versionRef, evidence: a?.evidence, verdict: a?.verdict, review: a?.verdictNote,
        turnError: t.status === 'failed' ? store.getSetting<string>('turnError:' + t.taskId) : undefined,
        startupError: t.status === 'failed' ? store.getSetting<string>('startupError:' + t.taskId) : undefined,
        worktreeIssue: org.parallel.state(t.taskId)?.issue,
        worktrees: store.listWorktreeRecords({ taskId: t.taskId }).map(w => ({ id: w.worktreeId, status: w.status })) };
    });
    return { ...summary, deliveries };
  }
}
