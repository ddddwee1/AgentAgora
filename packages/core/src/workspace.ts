import { prepareSession } from './session.js';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { formatAgentActorKey, log, KnowledgeConfigSchema, RuntimeConfigSchema, type ActorKey } from '@agora/protocol';
import { EntityNotFoundError } from './errors.js';
import { readConfig } from './org/config-file.js';
import { workPlan, planSummary } from './runtime/work-plan.js';
import { AutonomySchema } from '@agora/protocol';
import { workspaceModels } from './org/models.js';
import { MAX_YAML_ALIAS_COUNT, isPlainRecord, readOwnValue } from './org/yaml-config.js';
import { AgoraOrchestrator, type AgoraOrchestratorOptions } from './orchestrator.js';
import { sessionStartFailure } from './runtime/dispatch.js';
import { turnFailure } from './runtime/turn-stream.js';
import { fields, invalid, trimMessage, validName } from './support.js';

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
  const start=prepareSession(dbPath,workspaceId);
  const firstOpen = !!start || !existsSync(dbPath);
  const root = realpathSync(start?.root ?? options.rootDir ?? dirname(dbPath));
  if (!statSync(root).isDirectory()) throw new Error('Expected a workspace directory');
  const file = start?.file ?? options.configFile ?? join(root, 'agora.config.yaml');
  let config = options.config;
  if (firstOpen && !config) {
    const supplied = options.configFile || existsSync(file);
    const raw = supplied ? YAML.parse(readFileSync(file, 'utf8'), { maxAliasCount: MAX_YAML_ALIAS_COUNT }) : {};
    if (listsProjects(raw)) throw new Error('一个工作区只对应一个目录。请删去配置里的 projects，其他目录各自打开为工作区，文件 ' + file);
    // Invalid optional defaults are shown in the settings panel, without blocking unrelated tasks.
    if (isPlainRecord(raw) && !AutonomySchema.optional().safeParse(raw.autonomy).success) delete raw.autonomy;
    config = workspaceModels(raw, (['agy-acp', 'codex-app-server', 'claude-code'] as const).filter(e => providers[e]));
  }
  const org = new AgoraOrchestrator({ ...options, config });
  const { store } = org;
  try {
    if (!store.getSetting<string>('root')) {
      if (!start && options.rootDir === null) throw new Error('数据文件缺少项目目录记录，请还原备份，要重新初始化请先移走它');
      store.transaction(() => {
        store.setSetting('root', root);
        store.setSetting('session.id',randomUUID());
        if(start){
          store.setSetting('session.start',undefined);
          store.setSetting('session.archive',start);
          store.appendEvent('wave.control_report',{agentId:'chief',text:'已归档旧版 Agora 会话 '+start.archive+'，已开启新会话。'});
        }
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
    const incomplete = firstOpen && !start && !store.getSetting('root');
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


export class UserWorkspace {
  private readonly launches = new Map<string, Promise<unknown>>();
  constructor(private readonly org: Pick<AgoraOrchestrator,
    'store' | 'workspaceId' | 'models' | 'converse' | 'hasTurn' | 'intervene' | 'runWave' | 'controlGoal'>) {}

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
    // A member with a turn under way hears the words in that turn, or in its next one. Any other talks in its own session.
    if (org.hasTurn(recipient.agentId)) {
      if (input.repoWrite === false) invalid('MEMBER_BUSY', '成员正在执行任务，请稍后发起受限任务');
      store.executeIdempotentCommand({...request, handler: () => ({})});
      const reply = await org.intervene(actor, recipient.agentId, text);
      store.updateIdempotentCommandResponse(actor,commandId,{reply});
      return reply;
    }
    const scopeId = recipient.role === 'chief' ? 'root' : 'project:' + recipient.projectId;
    const to = formatAgentActorKey(recipient.agentId);
    if (input.repoWrite === false) {
      const { result: waveId } = store.executeIdempotentCommand({...request, handler: () => {
        const { waveId } = store.createWave({ goal: text });
        store.appendChannelMessage({ scopeId, fromActor:actor, toActor:to, body:text, metadata:{ waveId } });
        const task = store.createTask({ waveId, projectId:store.project.projectId, title:text, acceptanceCriteria:text,
          assignee:recipient.agentId, targetDir:null, repoWrite:false });
        if (recipient === chief) store.setSetting('chiefTask:' + task.taskId, true);
        return waveId;
      }});
      return this.run(waveId);
    }
    const blocked = org.models.holds.find(h => h.agentId === recipient.agentId);
    if (blocked) return { modelRequests: [blocked], exitCode: 2 };
    // Reserve the same durable command receipt before contacting the provider.
    const {result} = store.executeIdempotentCommand({...request,handler:()=>{
      store.appendChannelMessage({scopeId,fromActor:actor,toActor:to,body:text});
      return {waveId:'wave-'+randomUUID()};
    }});
    const engine = () => { const m = org.models.list().find(x => x.agentId === recipient.agentId); return m && m.engineKind + '/' + m.model; };
    const before = engine();
    try {
      const { terminalEvent: ev, waveId } = await org.converse(recipient.agentId,text,result.waveId,actor);
      const answer = 'finalText' in ev ? ev.finalText ?? '' : '';
      // Out of quota or out of reach, the member moved to the fallback engine. Nothing is sent again by itself.
      const moved = ev.type !== 'turn.completed' && engine() !== before ? engine() : undefined;
      const hold = org.models.holds.find(h => h.agentId === recipient.agentId);
      if (answer) store.appendChannelMessage({ scopeId,fromActor:to,toActor:actor,body:answer });
      if (waveId) {
        if (hold) org.models.block(recipient.agentId,waveId,hold.reason);
        return this.run(waveId);
      }
      const reply = {answer,status:ev.type,
        turnError:[turnFailure(ev), moved && '已改用备用引擎 ' + moved + '，重新发送即可。'].filter(Boolean).join(' ') || undefined,
        ...(hold ? {modelRequests:[hold]} : {}),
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
      const a = artifactId ? store.getArtifact(artifactId) : undefined;
      const { helper } = t;
      // Hide the first round only when Chief also delivered its synthesis.
      const parentTaskId = helper && (!helper.background || joined.has(t.taskId)) ? helper.parent : undefined;
      return { ...fields(t, 'taskId', 'title', 'assignee', 'status'),
        ...(parentTaskId ? { parentTaskId } : {}),
        ...(!t.required ? { optional: true } : {}),
        version: a?.versionRef, evidence: a?.evidence, verdict, ...delivery,
        turnError: t.status === 'failed' ? store.getSetting<string>('turnError:' + t.taskId) : undefined,
        startupError: t.status === 'failed' ? store.getSetting<string>('startupError:' + t.taskId) : undefined };
    });
    const plan=workPlan(store,waveId);
    return { ...summary, ...(plan && {workPlan:planSummary(plan,['failed','succeeded','partial_success','cancelled'].includes(summary.status)),deliverySteps:plan.steps}), ...(store.goalControl(waveId).paused && summary.exitCode===2 && {goalPaused:true}), deliveries };
  }
}
