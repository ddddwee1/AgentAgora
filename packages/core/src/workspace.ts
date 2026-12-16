import { isDeepStrictEqual } from 'node:util';
import { required, invalid, conflict, fields } from './support.js';
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import YAML from 'yaml';
import {
  formatAgentActorKey,
  PermissionModeSchema,
  WaveBudgetFieldSchemas, applyWaveLimits,
  type AgentPrincipal,
  type ActorKey,
} from '@agora/protocol';
import type { AgoraOrchestratorOptions } from './orchestrator.js';
import { AgoraOrchestrator } from './orchestrator.js';
import { EntityNotFoundError } from './errors.js';

export { validName } from './org/team.js';
import { validateFocus } from './org/repositories.js';
import { workspaceModels } from './org/models.js';
import { MAX_YAML_ALIAS_COUNT, isPlainRecord, readOwnRecord, readOwnValue } from './org/yaml-config.js';
import { readConfig, fingerprint } from './org/config-file.js';
import { validName, validateReviewPair } from './org/team.js';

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
          validateReviewPair(projectId, spec);
          const rootDir = realpathSync(resolve(dirname(file), spec.rootDir ?? (spec.focusPaths?.length ? '.' : projectId)));
          if (!statSync(rootDir).isDirectory()) throw new Error('Expected a project directory ' + rootDir);
          validateFocus(rootDir, spec);
          const { pmPrincipal } = topologyManager.createProject(chief, 'init:' + projectId, {
            projectId, name: spec.name ?? projectId, rootDir,
          });
          for (const name of Object.keys(spec.workers ?? {})) {
            const agentId = name.startsWith(projectId + '/') ? name : projectId + '/' + name;
            formatAgentActorKey(agentId);
            topologyManager.createWorker(pmPrincipal, 'init:' + agentId, { agentId });
          }
        }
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
  const mode = PermissionModeSchema.safeParse(readOwnValue(policy, 'defaultPermissionMode'));
  const defaultPermissionMode = mode.success ? mode.data : runtime.defaultPermissionMode;
  const limits = readOwnRecord(policy, 'waveBudget');
  const patch = readOwnValue(policy, 'waveBudget') === undefined ? { maxTotalTurns: null, maxDurationMin: null } :
    Object.fromEntries(Object.entries(WaveBudgetFieldSchemas).flatMap(([key, schema]) => {
      const field = schema.safeParse(readOwnValue(limits, key));
      return field.success ? [[key, field.data]] : [];
    }));
  const waveBudget = applyWaveLimits(runtime.waveBudget, patch);
  const reset = defaultPermissionMode !== runtime.defaultPermissionMode;
  if (!reset && isDeepStrictEqual(runtime.waveBudget, waveBudget)) return;
  store.transaction(() => {
    org.installTeam({ ...config, runtime: { ...runtime, defaultPermissionMode, waveBudget } }, false);
    if (reset) for (const p of store.listPrincipals()) store.clearSessionCheckpoint(workspaceId + ':' + p.agentId);
  });
}

export interface Submission {
  text: string;
  mode: 'chat' | 'run' | 'auto' | 'setup';
  dryRun?: boolean;
  readOnly?: boolean;
  applyPreview?: boolean;
  projectId?: string;
  requestedWorkerIds?: string[];
}

export class UserWorkspace {
  private readonly launches = new Map<string, Promise<unknown>>();
  constructor(private readonly org: Pick<AgoraOrchestrator,
    'store' | 'workspaceId' | 'team' | 'models' | 'converse' | 'config' | 'policyGate' | 'ensureRequestedWorkers' |
    'budgetTracker' | 'isAgentBusy' | 'dispatchCoordinationTurn' | 'runWave' | 'parallel'>) {}

  private chief() {
    const chief = this.org.store.listPrincipals().find(p => p.active && p.role === 'chief');
    if (!chief) throw new EntityNotFoundError('Chief', this.org.workspaceId);
    return chief;
  }

  async submit(actor: ActorKey, commandId: string, input: Submission) {
    const { org } = this;
    const { store } = org;
    const chief = this.chief();
    if (input.mode === 'setup' && input.applyPreview) return org.team.applyPreview(chief, commandId);
    const text = input.text.trim();
    if (!text) invalid('EMPTY_GOAL', 'Enter a goal or message');
    if (input.mode !== 'run') {
      const blocked = org.models.holds.find(h => h.agentId === chief.agentId);
      if (blocked) return { modelRequests: [blocked], exitCode: 2 };
      if (input.mode === 'setup') {
        return org.team.setup(chief, commandId, text, input.dryRun === true);
      }
      store.appendChannelMessage({ scopeId: 'root', fromActor: actor, toActor: formatAgentActorKey(chief.agentId), body: text });
      const { terminalEvent: ev, waveId } = await org.converse(chief.agentId, text, input.mode === 'auto');
      const answer = 'finalText' in ev ? ev.finalText ?? '' : '';
      const hold = org.models.holds.find(h => h.agentId === chief.agentId);
      if (answer) store.appendChannelMessage({ scopeId: 'root', fromActor: formatAgentActorKey(chief.agentId), toActor: actor, body: answer });
      if (waveId) {
        if (hold) org.models.block(chief.agentId, waveId, hold.reason);
        return this.run(waveId);
      }
      return { answer, status: ev.type, ...(hold ? { modelRequests: [hold] } : {}),
        exitCode: hold ? 2 : ev.type === 'turn.completed' ? 0 : 1 };
    }
    const { result: waveId } = store.executeIdempotentCommand({
      actorKey: actor, commandId, commandType: 'workspace.submit', payload: input,
      handler: () => {
        const wave = store.createWave({ goal: text, budget: org.config.runtime.waveBudget });
        store.appendChannelMessage({ scopeId: 'root', fromActor: actor, toActor: formatAgentActorKey(chief.agentId),
          body: text, metadata: { waveId: wave.waveId } });
        if (input.readOnly) store.setSetting('readOnly.wave:' + wave.waveId, true);
        if (input.projectId) {
          // A named project is already an unambiguous routing decision.
          const pm = org.policyGate.resolveProjectPm(input.projectId);
          if (input.requestedWorkerIds) org.ensureRequestedWorkers(wave.waveId, pm, input.requestedWorkerIds);
          if (input.readOnly || !org.team.launchReview(chief, commandId, input.projectId, wave.waveId, text, text)) {
            store.createTask({ waveId: wave.waveId, projectId: input.projectId, title: text, assignee: pm.agentId,
              acceptor: chief.agentId, acceptanceCriteria: text });
          }
        } else {
          if (input.requestedWorkerIds) throw new Error('Use --project with --create-workers');
          store.setSetting('planning:' + wave.waveId, true);
        }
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
    const key = 'planning:' + waveId;
    const wave = required(store.getWave(waveId), 'Wave', waveId);
    if (store.getSetting(key) && !wave.cancelledByUser) {
      if (org.models.holds.some(h => h.waveId === waveId)) return org.budgetTracker.evaluateWaveSummary(waveId);
      org.budgetTracker.evaluateWaveSummary(waveId);
      const chief = this.chief();
      if (!store.listTasks({ waveId }).length) {
        if (org.isAgentBusy(chief.agentId)) conflict('SESSION_BUSY', 'Chief busy. Resume --wave ' + waveId);
        const prompt = [
          '[LAUNCH] waveId=' + waveId + ' Projects=' + JSON.stringify(org.team.routing()),
          '请立即在此 waveId 用 agora_handoff 创建任务，写明验收标准。审阅、互审或第二意见用 action="consult" 直接邀请只读成员，无需 PM 中转。项目实施用 delegate 交给对应 PM。按用户要求设置成员和模型。无需等待结果，交由 Daemon 调度。',
          store.getSetting('readOnly.wave:' + waveId) ? '只读分析，不修改文件。' : '',
          wave.goal,
        ].join('\n');
        try {
          await org.dispatchCoordinationTurn(chief.agentId, { waveId, scopes: ['root', 'council'], prompt });
        } catch (error) {
          if (!org.models.holds.some(h => h.waveId === waveId)) {
            throw new Error('Launch failed for ' + waveId + ' · ' + (error as Error).message);
          }
        }
      }
      if (org.models.holds.some(h => h.waveId === waveId)) return org.budgetTracker.evaluateWaveSummary(waveId);
      store.setSetting(key, undefined);
    }
    const summary = await org.runWave(waveId);
    const tasks = store.listTasks({ waveId });
    const deliveries = tasks.map(t => {
      const a = store.listArtifacts(t.taskId).at(-1);
      return { ...fields(t, 'taskId', 'title', 'assignee', 'status'),
        version: a?.versionRef, evidence: a?.evidence, verdict: a?.verdict, review: a?.verdictNote,
        worktreeIssue: org.parallel.state(t.taskId)?.issue,
        worktrees: store.listWorktreeRecords({ taskId: t.taskId }).map(w => ({ id: w.worktreeId, status: w.status })) };
    });
    return { ...summary, deliveries };
  }
}
