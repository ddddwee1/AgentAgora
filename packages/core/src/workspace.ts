import { goalDirective } from './runtime/goal-control.js';
import { preferenceOwner, remember } from './knowledge/preferences.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fields, invalid, trimMessage } from './support.js';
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
import { interruptedOwner } from './waitgroup/waitgroup-engine.js';
import { canLeadProject } from './runtime/write-scope.js';
import { sessionStartFailure } from './runtime/dispatch.js';
import { turnFailure } from './runtime/turn-stream.js';
import { workspaceModels } from './org/models.js';
import { MAX_YAML_ALIAS_COUNT, isPlainRecord, readOwnValue } from './org/yaml-config.js';
import { readConfig, fingerprint } from './org/config-file.js';
import { validName } from './org/team.js';

/** Reopen only what was set up before. `rootDir` is absent, so a damaged record can never be set up again somewhere else. */
export function reopenWorkspace(options: AgoraOrchestratorOptions): AgoraOrchestrator {
  if (!statSync(options.dbPath).size) throw new Error('数据文件为空，请还原备份，要重新初始化请先移走它');
  return openWorkspace({ ...options, rootDir: null });
}

export function openWorkspace(options: AgoraOrchestratorOptions & { rootDir: string | null; configFile?: string }): AgoraOrchestrator {
  const { dbPath, workspaceId, providers } = options;
  validName(workspaceId, 'workspace ID');
  const firstOpen = !existsSync(dbPath);
  const root = realpathSync(options.rootDir ?? dirname(dbPath));
  if (!statSync(root).isDirectory()) throw new Error('Expected a workspace directory');
  const file = options.configFile ?? join(root, 'agora.config.yaml');
  let config = options.config;
  if (firstOpen && !config) {
    const supplied = options.configFile || existsSync(file);
    const raw = supplied ? YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: MAX_YAML_ALIAS_COUNT }) : {};
    config = workspaceModels(raw, (['agy-acp', 'codex-app-server', 'claude-code'] as const).filter(e => providers[e]));
  }
  const org = new AgoraOrchestrator({ ...options, config });
  const { store, topologyManager, config: effective } = org;
  try {
    if (!store.getSetting<string>('root')) {
      if (options.rootDir === null) throw new Error('数据文件缺少项目目录记录，请还原备份，要重新初始化请先移走它');
      const chief: AgentPrincipal = {
        workspaceId, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
        allowedScopes: ['root', 'council'], fileScope: {
          projectRoots: [root], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [],
        },
      };
      const entries = Object.entries(effective.projects);
      if (!entries.length) entries.push(['main', { name: 'Main', rootDir: root, pm: null }]);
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
    // A saved snapshot contains resolved defaults. Read capacity from the file
    // on each boot so an omitted limit follows the installed release.
    if (value === undefined && key !== 'concurrency' && key !== 'maxResidentProcesses') continue;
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
  pairingOrigin?: string;
  text: string;
  setup?: boolean;
  dryRun?: boolean;
  readOnly?: boolean;
  repoWrite?: boolean;
  worktree?: boolean;
  applyPreview?: boolean;
  projectId?: string;
  worker?: string;
  requestedWorkerIds?: string[];
  chief?: boolean;
}

export function submissionControl(input:Submission) {
  if (input.setup || input.projectId!=null || input.worker || input.requestedWorkerIds || input.worktree ||
      input.repoWrite===false || typeof input.text!=='string') return;
  const directive=goalDirective(input.text);
  if (directive && input.readOnly && directive.action!=='status')
    invalid('READ_ONLY','只读请求不能修改目标暂停状态');
  return directive;
}

export class UserWorkspace {
  private readonly launches = new Map<string, Promise<unknown>>();
  constructor(private readonly org: Pick<AgoraOrchestrator,
    'store' | 'workspaceId' | 'config' | 'team' | 'models' | 'converse' | 'policyGate' | 'ensureRequestedWorkers' |
    'isAgentBusy' | 'intervene' | 'runWave' | 'parallel' | 'controlGoal'>) {}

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
    let text = trimMessage(input.text);
    if (!text) invalid('EMPTY_GOAL', 'Enter a goal or message');
    if (!input.projectId && (input.worker || input.requestedWorkerIds || input.worktree))
      invalid('PROJECT_REQUIRED', '请用 --project 指定项目');
    if (input.worktree && (readOnly || input.chief || input.repoWrite === false)) invalid('WORKTREE_SCOPE', '独立副本需要可写项目任务');
    // Handle explicit instructions to Chief before the busy-member path.
    // A user can pause an older goal while Chief has a turn of its own.
    const directive = submissionControl(input);
    if (directive) return org.controlGoal(actor,commandId,directive,text);
    const request = {actorKey:actor,commandId,commandType:'workspace.submit',payload:input};
    const saveMemory=(projectId?:string)=>!input.setup && !input.readOnly
      ? remember(store,actor,commandId,text,projectId,input.pairingOrigin) : undefined;
    if (input.projectId || input.chief) {
      const memory=saveMemory(input.projectId);
      if (memory) return memory;
    }
    let recipient = chief;
    if (!input.setup && !input.chief && !input.projectId) {
      // Replays must keep the original decision even if the recipient is now idle.
      const prior = store.lookupIdempotentCommand<string | {waveId?:string; reply?:unknown}>(request);
      if (prior.found) {
        if (typeof prior.result === 'string') return this.run(prior.result);
        if (prior.result.reply) return prior.result.reply;
        if (prior.result.waveId && store.getWave(prior.result.waveId) && !store.getSetting('planning:'+prior.result.waveId))
          return this.run(prior.result.waveId);
        return {status:'running',reason:'in_progress',exitCode:2};
      }

      const addressed = /^\s*@(\S+)(?:[^\S\n]*\n|\s)([\s\S]+)$/.exec(text);
      if (addressed) {
        const name = addressed[1]!.toLowerCase();
        const members = store.listPrincipals().filter(p => p.active);
        const exact = members.find(p => p.agentId.toLowerCase() === name);
        const matches = exact ? [exact] : members.filter(p => p.agentId.split('/').at(-1)?.toLowerCase() === name);
        if (matches.length !== 1) invalid('AMBIGUOUS_MEMBER', '请指定唯一成员，例如 @main/gpt');
        recipient = matches[0]!;
        text = trimMessage(addressed[2]!);
      }
      const memory=saveMemory(recipient.projectId??undefined);
      if (memory) return memory;
      if (org.isAgentBusy(recipient.agentId)) {
        if (input.readOnly || input.repoWrite === false) invalid('MEMBER_BUSY', '成员正在执行任务，请稍后发起受限任务');
        store.executeIdempotentCommand({...request, handler: () => ({})});
        const reply = await org.intervene(actor, recipient.agentId, text);
        store.updateIdempotentCommandResponse(actor,commandId,{reply});
        return reply;
      }
      if (recipient.tenure === 'ephemeral') invalid('MEMBER_IDLE', '临时成员没有执行中的任务，请联系 Chief');
      if (recipient.role !== 'chief') input = {...input, projectId:recipient.projectId!,
        worker:recipient.role === 'worker' ? recipient.agentId : undefined};
    }

    if (!input.projectId && input.repoWrite === false) input = {...input,chief:true};
    const projects = store.listProjects('active');
    const root = store.getSetting<string>('root');
    const direct = projects.every(p => p.rootDir === root) ? projects[0] : undefined;
    if (input.setup || (!input.projectId && !input.chief)) {
      const blocked = org.models.holds.find(h => h.agentId === chief.agentId);
      if (blocked) return { modelRequests: [blocked], exitCode: 2 };
      if (input.setup) return org.team.setup(chief, commandId, text, input.dryRun === true);
      // Reserve the same durable command receipt as a named task before contacting the provider.
      const {result} = store.executeIdempotentCommand({...request,handler:()=>{
        store.appendChannelMessage({scopeId:'root',fromActor:actor,toActor:formatAgentActorKey(chief.agentId),body:text});
        return {waveId:'wave-'+randomUUID()};
      }});
      try {
        const { terminalEvent: ev, waveId } = await org.converse(chief.agentId,text,readOnly,result.waveId,actor,input.pairingOrigin);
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
      ...request,
      handler: () => {
        const wave = store.createWave({ goal: text });
        store.setSetting('initiator:'+wave.waveId,preferenceOwner(actor,input.pairingOrigin));
        store.appendChannelMessage({ scopeId: recipient.projectId ? 'project:' + recipient.projectId : 'root',
          fromActor: actor, toActor: formatAgentActorKey(recipient.agentId), body: text, metadata: { waveId: wave.waveId } });
        if (readOnly) store.setSetting('readOnly.wave:' + wave.waveId, true);
        const projectId = input.projectId ?? direct?.projectId ?? (projects.length === 1 ? projects[0]?.projectId : undefined);
        const project = projectId && store.getProject(projectId);
        if (!project || project.status !== 'active') invalid('PROJECT_INACTIVE', '请选择活跃项目');
        const id = project.projectId;
        if (input.chief && (input.worker || input.requestedWorkerIds))
          invalid('CHIEF_SCOPE', '请指定 Chief 或项目成员');
        const manager = input.chief ? chief : org.policyGate.projectCoordinator(id);
        if (input.requestedWorkerIds) org.ensureRequestedWorkers(wave.waveId, manager, input.requestedWorkerIds, {}, id);
        let assignee = manager.agentId;
        if (input.worker || (!input.chief && manager.role === 'chief')) {
          // A member keeps the name it was given: `worker add` and requested members take it as typed, a configuration
          // file puts the project in front. Either finds the member, its exact name first.
          const selected = input.worker && (input.worker.includes('/') ? [input.worker] : [input.worker, id + '/' + input.worker]);
          const candidates = store.listPrincipals().filter(p => p.active && p.projectId === id && p.role === 'worker' &&
            (!p.ownerWaveId || p.ownerWaveId === wave.waveId) && (!selected || selected.includes(p.agentId)));
          const exact = candidates.filter(p => p.agentId === input.worker);
          const chosen = exact.length === 1 ? exact : candidates;
          if (chosen.length === 1) assignee = chosen[0]!.agentId;
          else if (selected || input.worktree) invalid('WORKER_REQUIRED', '请指定一位本项目的活跃成员');
        }
        const inline = assignee === chief.agentId;
        if (inline && !canLeadProject(chief,project))
          invalid('CHIEF_SCOPE', '请为工作区外或另有负责人的项目指定项目成员');
        const task = store.createTask({ waveId:wave.waveId, projectId:id, title:text, acceptanceCriteria:text,
          assignee,
          targetDir:inline && input.repoWrite !== false ? project.rootDir : null, readOnly,repoWrite:input.repoWrite });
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
    const facts = store.deliveryFacts(tasks, waveId);
    const joined = new Set(tasks.filter(t=>t.helper?.background &&
      store.listDependencies({targetTaskId:t.taskId}).some(d=>d.stage==='adopted' && d.requesterTaskId===t.helper!.parent))
      .map(t=>t.taskId));
    const deliveries = tasks.map(t => {
      const {artifactId, deliveryState: verdict, ...delivery} = facts.get(t.taskId)!;
      // The answer of an owner whose required branch failed: shown, not delivered.
      const kept = t.status === 'failed' && !artifactId ? store.getSetting<{artifactId: string; revision: number}>('keptAnswer:' + t.taskId) : undefined;
      const a = artifactId ? store.getArtifact(artifactId) : kept?.revision === t.revision ? store.getArtifact(kept.artifactId) : undefined;
      const { helper } = t;
      // Hide the first round only when Chief also delivered its synthesis.
      const parentTaskId = helper && (!helper.background || joined.has(t.taskId)) ? helper.parent : undefined;
      return { ...fields(t, 'taskId', 'title', 'assignee', 'status'),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(!t.required ? { optional: true } : {}),
        version: a?.versionRef, evidence: a?.evidence, verdict, ...delivery, review: a?.verdictNote,
        turnError: t.status === 'failed' ? store.getSetting<string>('turnError:' + t.taskId) : undefined,
        startupError: t.status === 'failed' ? store.getSetting<string>('startupError:' + t.taskId) : undefined,
        engineSwitch: store.getSetting('engineSwitch:' + t.taskId),
        worktreeIssue: org.parallel.state(t.taskId)?.issue,
        worktrees: store.listWorktreeRecords({ taskId: t.taskId }).map(w => ({ id: w.worktreeId, status: w.status })) };
    });
    const recovery = interruptedOwner(store,waveId);
    return { ...summary, ...(store.goalControl(waveId).paused && summary.exitCode===2 && {goalPaused:true}), ...(recovery && {resumeOwner:recovery.owner.taskId}), deliveries };
  }
}
