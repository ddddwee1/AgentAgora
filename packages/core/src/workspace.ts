import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { formatAgentActorKey, log, KnowledgeConfigSchema, RuntimeConfigSchema, type ActorKey } from '@agora/protocol';
import { EntityNotFoundError } from './errors.js';
import { readConfig } from './org/config-file.js';
import { workspaceModels } from './org/models.js';
import { MAX_YAML_ALIAS_COUNT, isPlainRecord, readOwnValue } from './org/yaml-config.js';
import { AgoraOrchestrator, type AgoraOrchestratorOptions } from './orchestrator.js';
import { sessionStartFailure } from './runtime/dispatch.js';
import { goalDirective } from './runtime/goal-control.js';
import { turnFailure } from './runtime/turn-stream.js';
import { fields, invalid, trimMessage, validName } from './support.js';
import { interruptedOwner } from './waitgroup/waitgroup-engine.js';

/** Reopen only what was set up before. `rootDir` is absent, so a damaged record can never be set up again somewhere else. */
export function reopenWorkspace(options: AgoraOrchestratorOptions): AgoraOrchestrator {
  if (!statSync(options.dbPath).size) throw new Error('数据文件为空，请还原备份，要重新初始化请先移走它');
  return openWorkspace({ ...options, rootDir: null });
}

/** A workspace is one directory. A file that lists several must not be opened as if it named one. */
function listsProjects(raw: unknown) {
  const projects = isPlainRecord(raw) ? readOwnValue(raw, 'projects') : undefined;
  return isPlainRecord(projects) && Object.keys(projects).length > 0;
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
    if (listsProjects(raw)) throw new Error('一个工作区只对应一个目录。请删去配置里的 projects，其他目录各自打开为工作区，文件 ' + file);
    config = workspaceModels(raw, (['agy-acp', 'codex-app-server', 'claude-code'] as const).filter(e => providers[e]));
  }
  const org = new AgoraOrchestrator({ ...options, config });
  const { store } = org;
  try {
    if (!store.getSetting<string>('root')) {
      if (options.rootDir === null) throw new Error('数据文件缺少项目目录记录，请还原备份，要重新初始化请先移走它');
      store.transaction(() => {
        store.setSetting('root', root);
        store.setSetting('configFile', join(realpathSync(dirname(file)), basename(file)));
        store.setSetting('config', org.config);
        store.upsertProject({ projectId: 'main', name: 'Main', rootDir: root });
        const chief = { workspaceId, agentId: 'chief', role: 'chief' as const, projectId: null, generation: 1, allowedScopes: ['root', 'council'],
          fileScope: { projectRoots: [root], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [] } };
        org.registerAgent(chief, org.resolveMemberModel(chief));
      });
    } else if (!options.config) {
      restoreRuntime(org, store.getSetting<string>('configFile'));
    }
    org.boot();
    return org;
  } catch (error) {
    const incomplete = firstOpen && !store.getSetting('root');
    store.close();
    if (incomplete && dbPath !== ':memory:') rmSync(dbPath, { force: true });
    throw error;
  }
}

// Each limit is restored on its own. A malformed one must not block opening the workspace or change another.
function restoreRuntime(org: AgoraOrchestrator, path?: string) {
  if (!path) return;
  const { config, store } = org;
  const { runtime } = config;
  let parsed: unknown;
  const raw = readConfig(path);
  try { parsed = YAML.parse(raw?.trim() || '{}', { maxAliasCount: MAX_YAML_ALIAS_COUNT }); }
  catch { return; }
  if (!isPlainRecord(parsed)) return;
  if (listsProjects(parsed)) log('warn', 'config', '配置里的 projects 已不再使用，一个工作区只对应一个目录 · ' + path);
  const policy = readOwnValue(parsed, 'runtime') ?? {};
  if (!isPlainRecord(policy)) return;
  const next = { ...runtime };
  const { defaultPermissionMode: mode, ...fields } = RuntimeConfigSchema.shape;
  // A file that asks for approvals is not opened as if it did not.
  const retired = mode.safeParse(readOwnValue(policy, 'defaultPermissionMode'));
  if (!retired.success) throw new Error(retired.error.issues[0]!.message + '，文件 ' + path);
  for (const [key, schema] of Object.entries(fields)) {
    const value = readOwnValue(policy, key);
    // A saved snapshot contains resolved defaults. Read capacity from the file
    // on each boot so an omitted limit follows the installed release.
    if (value === undefined && key !== 'concurrency' && key !== 'maxResidentProcesses') continue;
    const field = schema.safeParse(value);
    if (field.success) Object.assign(next, { [key]: field.data });
  }
  const parsedKnowledge=KnowledgeConfigSchema.safeParse(readOwnValue(parsed,'knowledge')??{});
  const knowledge=parsedKnowledge.success?parsedKnowledge.data:KnowledgeConfigSchema.parse({autoCapture:false});
  if (isDeepStrictEqual(next, runtime) && isDeepStrictEqual(knowledge,config.knowledge)) return;
  store.transaction(() => org.applyConfig({ ...config, knowledge, runtime: next }));
  org.scheduler.setLimits(next.concurrency);
  org.scheduler.setMaxResidentProcesses(next.maxResidentProcesses);
}

export interface Submission {
  text: string;
  /** Only `false` says anything: the work must not change the project. */
  repoWrite?: boolean;
}

export function submissionControl(input: Submission) {
  return input.repoWrite === false || typeof input.text !== 'string' ? undefined : goalDirective(input.text);
}

export class UserWorkspace {
  private readonly launches = new Map<string, Promise<unknown>>();
  constructor(private readonly org: Pick<AgoraOrchestrator,
    'store' | 'workspaceId' | 'models' | 'converse' | 'isAgentBusy' | 'intervene' | 'runWave' | 'controlGoal'>) {}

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
    let text = trimMessage(input.text);
    if (!text) invalid('EMPTY_GOAL', 'Enter a goal or message');
    // Handle explicit instructions to Chief before the busy-member path.
    // A user can pause an older goal while Chief has a turn of its own.
    const directive = submissionControl(input);
    if (directive) return org.controlGoal(actor,commandId,directive,text);
    const request = {actorKey:actor,commandId,commandType:'workspace.submit',payload:input};
    // Replays must keep the original decision even if the recipient is now idle.
    const prior = store.lookupIdempotentCommand<string | {waveId?:string; reply?:unknown}>(request);
    if (prior.found) {
      if (typeof prior.result === 'string') return this.run(prior.result);
      if (prior.result.reply) return prior.result.reply;
      if (prior.result.waveId && store.getWave(prior.result.waveId) && !store.getSetting('planning:'+prior.result.waveId))
        return this.run(prior.result.waveId);
      return {status:'running',reason:'in_progress',exitCode:2};
    }

    const members = store.listPrincipals().filter(p => p.active);
    const chief = members.find(p => p.role === 'chief');
    if (!chief) throw new EntityNotFoundError('Chief', org.workspaceId);
    let recipient = chief;
    const addressed = /^\s*@(\S+)(?:[^\S\n]*\n|\s)([\s\S]+)$/.exec(text);
    if (addressed) {
      const name = addressed[1]!.toLowerCase();
      const exact = members.find(p => p.agentId.toLowerCase() === name);
      const matches = exact ? [exact] : members.filter(p => p.agentId.split('/').at(-1)?.toLowerCase() === name);
      if (matches.length !== 1) invalid('AMBIGUOUS_MEMBER', '请指定唯一成员，例如 @main/gpt');
      recipient = matches[0]!;
      text = trimMessage(addressed[2]!);
    }
    if (org.isAgentBusy(recipient.agentId)) {
      if (input.repoWrite === false) invalid('MEMBER_BUSY', '成员正在执行任务，请稍后发起受限任务');
      store.executeIdempotentCommand({...request, handler: () => ({})});
      const reply = await org.intervene(actor, recipient.agentId, text);
      store.updateIdempotentCommandResponse(actor,commandId,{reply});
      return reply;
    }
    // Members join a goal when Chief needs them. On their own they take no work.
    if (recipient !== chief) invalid('MEMBER_IDLE', '该成员没有执行中的任务，请直接告诉 Chief');

    if (input.repoWrite === false) {
      const { result: waveId } = store.executeIdempotentCommand({...request, handler: () => {
        const { waveId } = store.createWave({ goal: text });
        store.appendChannelMessage({ scopeId:'root', fromActor:actor, toActor:formatAgentActorKey(chief.agentId), body:text, metadata:{ waveId } });
        const task = store.createTask({ waveId, projectId:store.project.projectId, title:text, acceptanceCriteria:text,
          assignee:chief.agentId, targetDir:null, repoWrite:false });
        store.setSetting('chiefTask:' + task.taskId, true);
        return waveId;
      }});
      return this.run(waveId);
    }
    const blocked = org.models.holds.find(h => h.agentId === chief.agentId);
    if (blocked) return { modelRequests: [blocked], exitCode: 2 };
    // Reserve the same durable command receipt before contacting the provider.
    const {result} = store.executeIdempotentCommand({...request,handler:()=>{
      store.appendChannelMessage({scopeId:'root',fromActor:actor,toActor:formatAgentActorKey(chief.agentId),body:text});
      return {waveId:'wave-'+randomUUID()};
    }});
    try {
      const { terminalEvent: ev, waveId } = await org.converse(chief.agentId,text,result.waveId,actor);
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
        engineSwitch: store.getSetting('engineSwitch:' + t.taskId) };
    });
    const recovery = interruptedOwner(store,waveId);
    return { ...summary, ...(store.goalControl(waveId).paused && summary.exitCode===2 && {goalPaused:true}), ...(recovery && {resumeOwner:recovery.owner.taskId}), deliveries };
  }
}
