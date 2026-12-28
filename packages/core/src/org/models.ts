import { conflict, invalid, fields } from '../support.js';
import { dirname } from 'node:path';
import { unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { readConfig, replaceConfig } from './config-file.js';
import {
  MAX_YAML_ALIAS_COUNT,
  assertNonTargetFieldsUnchanged,
  getResolvedPath,
  isPlainRecord,
  readOwnRecord,
  setYamlPathIsolated,
  yamlText,
} from './yaml-config.js';
import {
  AgentTemplateConfigSchema, CyberPolicySchema, EngineKindSchema, EnginesSchema, ModelScopeSchema, ProductionEngineKindSchema, parseAgoraConfig,
  type AgoraConfigInput, type Profiles, type AgentPrincipal, type AgentTemplateConfig, type EngineKind, type ProductionEngineKind,
  type ModelCatalog, type MemberModel, type ModelChoice, type ModelHold, type ResolvedAgoraConfig, type Task,
} from '@agora/protocol';
import { engineLabel, type AgentRuntimeBinding, type MemberRuntime, type ModelInput } from './runtime.js';
import type { TurnScheduler } from '../scheduler/turn-scheduler.js';
export type { ModelInput } from './runtime.js';
import { EntityNotFoundError, PolicyForbiddenError } from '../errors.js';

interface ModelRuntime extends MemberRuntime {
  readonly workspaceId: string;
  readonly scheduler: Pick<TurnScheduler, 'setQuotaWaiting'>;
  getProvider(kind: EngineKind): Pick<import('@agora/adapters').AgentSessionProvider, 'modelCatalog'>;
  isModelPending(agentId: string): boolean;
  confirmedModel?(agentId: string): string | undefined;
  closeStaleModelSession(agentId: string): void;
  resolveMemberModel(principal: AgentPrincipal, input?: ModelInput): AgentRuntimeBinding;
  registerAgent(principal: AgentPrincipal, binding: AgentRuntimeBinding): void;
}

export function workspaceModels(source: unknown, engines: readonly EngineKind[]) {
  const config = parseAgoraConfig(source);
  const raw = source as AgoraConfigInput;
  // Choose an installed provider only for roles left unspecified by the user.
  const first = (...kinds: ProductionEngineKind[]) => kinds.find(kind => engines.includes(kind));
  const lead = first('agy-acp', 'codex-app-server', 'claude-code');
  if (!raw?.chief && lead) config.chief.adapter = lead;
  if (!raw?.defaults?.pm && lead) config.defaults.pm.adapter = lead;
  const worker = first('codex-app-server', 'agy-acp', 'claude-code');
  if (!raw?.defaults?.worker && worker) config.defaults.worker.default!.adapter = worker;
  return config;
}

function extractModelConfigSource(raw: unknown, projectIds: readonly string[]): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {};
  const pick = (row: Record<string, unknown>, fields: string[]) =>
    Object.fromEntries(Object.entries(row).filter(([key, value]) => fields.includes(key) && value !== undefined));
  const entries = readOwnRecord(raw, 'projects');
  const projects = Object.fromEntries(projectIds.flatMap(id => {
    const row = readOwnRecord(entries, id);
    return row ? [[id, pick(row, ['pm', 'worker', 'workers'])]] : [];
  }));
  return { ...pick(raw, ['engines', 'chief', 'defaults']), projects };
}

/** The engine default in `engines` that a provider uses. */
export function profileOf(adapter: ProductionEngineKind): 'codex' | 'gemini' | 'claude' {
  return adapter === 'agy-acp' ? 'gemini' : adapter === 'claude-code' ? 'claude' : 'codex';
}

function concrete(config: ResolvedAgoraConfig, choice: ModelChoice) {
  const engine = profileOf(choice.adapter);
  const base = config.engines?.[engine] ?? EnginesSchema.parse({})[engine];
  let model = choice.model ?? base.model;
  const gemini = choice.adapter === 'agy-acp' && /^gemini-4-(neon|carbon|hydrogen)(?:-(none|low|medium|high|xhigh|max|ultra))?$/.exec(model);
  const suffix = gemini && choice.model ? gemini[2] as ModelChoice['effort'] : undefined;
  const effort = choice.effort ?? suffix ?? base.effort;
  if (gemini) model = 'gemini-4-' + gemini[1] + '-' + effort;
  return { adapter: choice.adapter, model, effort };
}

/** The engine that takes over from Codex after a `cyber_policy` refusal, if one shall. A configuration saved by an earlier release lacks the setting. */
function refusalChoice(config: ResolvedAgoraConfig) {
  const choice = config.defaults.cyberPolicy ?? CyberPolicySchema.parse(undefined);
  return choice && concrete(config, choice);
}

export function resolveModel(config: ResolvedAgoraConfig, available: readonly EngineKind[],
  member: AgentPrincipal, input: ModelInput = {}): AgentRuntimeBinding {
  const project = member.projectId ? config.projects[member.projectId] : undefined;
  const id = member.agentId;
  const localId = member.projectId && id.startsWith(member.projectId + '/') ? id.slice(member.projectId.length + 1) : id;
  const rawSpecific = member.role === 'pm' ? project?.pm : project?.workers?.[id] ?? project?.workers?.[localId];
  const specific = rawSpecific && 'adapter' in rawSpecific ? rawSpecific : undefined;
  const projectDefault = member.role === 'worker' ? project?.worker : undefined;
  const workers = Object.values(config.defaults.worker);
  const global = member.role === 'chief' ? config.chief : member.role === 'pm' ? config.defaults.pm
    : config.defaults.worker.default ?? workers.find(t => available.includes(t.adapter)) ?? workers[0];
  const fallbackAvailable =
    member.role === 'worker' && available.includes('codex-app-server') ? 'codex-app-server' : available[0];
  const engineKind = EngineKindSchema.parse(input.engineKind ?? specific?.adapter ?? projectDefault?.adapter ??
    (available.length === 1 && available[0] === 'scripted-mock' ? available[0] : global?.adapter ?? fallbackAvailable));
  if (engineKind === 'scripted-mock') {
    if (!available.includes(engineKind)) throw new EntityNotFoundError('Provider', engineKind);
    return { engineKind, model: input.model, effort: input.effort, fallbacks: input.fallbacks };
  }
  // Never transfer a model name to a different engine.
  const layers = [specific, projectDefault, global, ...(member.role === 'worker' ? workers : [])]
    .filter((m): m is AgentTemplateConfig => m?.adapter === engineKind);
  const selected = AgentTemplateConfigSchema.parse({
    adapter: engineKind,
    model: input.model ?? layers.find(t => t.model)?.model,
    effort: input.effort ?? layers.find(t => t.effort)?.effort,
    fallbacks: input.fallbacks ?? layers.find(t => t.fallbacks)?.fallbacks,
  });
  const { model, effort } = concrete(config, selected);
  const modelInput = input.engineKind || input.model || input.effort || input.fallbacks
    ? { engineKind: input.engineKind, model: input.model, effort: input.effort, fallbacks: input.fallbacks } : undefined;
  return { engineKind, model, effort, modelInput, fallbacks: selected.fallbacks?.map(f => concrete(config, f)) };
}

// The adapters name what they know. For the other reasons a different model is no remedy, although their text may mention one.
const modelIssues = new Map<string | undefined, ModelHold['reason'] | undefined>([
  ['CODEX_QUOTA', 'quota'], ['AGY_RESOURCE_EXHAUSTED', 'quota'], ['CODEX_MODEL_UNAVAILABLE', 'unavailable'],
  ['CODEX_CYBER_POLICY', undefined], ['CODEX_CONTEXT_FULL', undefined], ['CODEX_BUSY', undefined], ['CODEX_LOGIN', undefined],
  ['AGY_INVALID_ARGUMENT', undefined], ['AGY_INCOMPLETE', undefined], ['ENGINE_EXITED', undefined],
  ['CLAUDE_QUOTA', 'quota'], ['CLAUDE_MODEL_UNAVAILABLE', 'unavailable'], ['CLAUDE_LOGIN', undefined], ['CLAUDE_BUSY', undefined],
  ['CLAUDE_INCOMPLETE', undefined], ['CLAUDE_TURN_FAILED', undefined], ['CLAUDE_TURN_START_REJECTED', undefined],
]);

export function modelFailure(error: unknown): ModelHold['reason'] | undefined {
  if (!error || typeof error !== 'object') return;
  const { code, message, statusCode } = error as { code?: string; message?: string; statusCode?: number };
  if (modelIssues.has(code)) return modelIssues.get(code);
  const text = [code, message].join(' ');
  if (statusCode === 429 || /\b429\b|quota|usage.?limit|rate.?limit|resource.?exhausted|too many requests|配额|额度用尽/i.test(text)) return 'quota';
  if (/model.{0,90}(unavailable|not.?found|not.?supported|does not|invalid|unknown|not available|不可用)|(?:unknown|unsupported|invalid|no such) model|does not offer/i.test(text)) return 'unavailable';
}

const ended = new Set(['succeeded', 'partial_success', 'failed', 'cancelled']);

/** What becomes of a task that Codex refused. */
export interface Refusal {
  /** The task runs again, on the engine that the member has now. */
  readonly switched: boolean;
  /** The owner of the task may give it to a member on another engine. */
  readonly reassign: boolean;
  readonly message: string;
}

export class MemberModels {
  constructor(private readonly org: ModelRuntime, private readonly bindings: Map<string, AgentRuntimeBinding>) {}

  private readonly directory = new Map<ModelCatalog['adapter'], ModelCatalog>();
  get catalogs() { return [...this.directory.values()]; }

  async discover(adapter: ModelCatalog['adapter'], refresh = false): Promise<ModelCatalog> {
    if (!this.org.hasProvider(adapter)) return {adapter, status: 'missing', models: []};
    const catalog = await this.org.getProvider(adapter).modelCatalog?.(refresh);
    if (!catalog || catalog.adapter !== adapter) return {adapter, status: 'unavailable', models: []};
    this.directory.set(adapter, catalog);
    return catalog;
  }

  profiles(): Profiles {
    const c = this.org.config;
    const workers = Object.values(c.defaults.worker);
    return {
      codex: concrete(c, { adapter: 'codex-app-server' }),
      gemini: concrete(c, { adapter: 'agy-acp' }),
      claude: concrete(c, { adapter: 'claude-code' }),
      chief: concrete(c, c.chief),
      pm: concrete(c, c.defaults.pm),
      worker: concrete(c, c.defaults.worker.default ?? workers.find(t => this.org.hasProvider(t.adapter)) ??
        workers[0] ?? { adapter: 'codex-app-server' }),
      cyberPolicy: refusalChoice(c),
    };
  }

  /** Read only model fields. Changing defaults never rewrites the project topology or runtime policy. */
  refresh(update?: { scope: unknown; choice: unknown }) {
    const { org } = this;
    const { store, config } = org;
    // A member that was paused when its goal ended still has the engine that stood in.
    this.restore();
    const file = store.getSetting<string>('configFile');
    if (!file) {
      if (update) throw new Error('No workspace configuration');
      return;
    }
    if (store.getSetting('org.active')) {
      if (update) throw new Error('重组期间不能更新模型配置文件');
      return;
    }
    const original = readConfig(file);
    const doc = original?.trim() ? YAML.parseDocument(original) : new YAML.Document({ version: 1 });
    if (doc.errors.length) {
      if (update) throw doc.errors[0];
      return; // An already-open workspace keeps its last complete configuration during a partial edit.
    }
    let beforeRaw: unknown;
    try {
      beforeRaw = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    } catch (error) {
      if (update) throw error;
      return;
    }
    if (beforeRaw !== null && beforeRaw !== undefined && !isPlainRecord(beforeRaw)) {
      if (update) throw new Error('配置文件根节点必须是 YAML 映射');
      return;
    }
    let updatedContent: string | undefined;
    let effectiveRaw: unknown = beforeRaw;
    if (update) {
      const scope = ModelScopeSchema.parse(update.scope);
      const engine = scope === 'gemini' || scope === 'codex' || scope === 'claude';
      const path = engine ? ['engines', scope] : scope === 'chief' ? ['chief'] :
        scope === 'worker' ? ['defaults', 'worker', 'default'] : ['defaults', scope];
      if (scope === 'cyberPolicy') setYamlPathIsolated(doc, path, CyberPolicySchema.parse(update.choice));
      else {
        const choice = AgentTemplateConfigSchema.parse(update.choice);
        if (engine && profileOf(choice.adapter) !== scope) {
          throw new Error('引擎和预设不匹配');
        }
        if (engine && !choice.model) throw new Error('请指定引擎的默认型号');
        const { model, effort } = concrete(config, choice);
        const fallbacks = getResolvedPath(beforeRaw, [...path, 'fallbacks']);
        setYamlPathIsolated(doc, path, engine ? { model, effort } : { ...choice, ...(fallbacks !== undefined ? { fallbacks } : {}) });
      }
      updatedContent = yamlText(doc, original);
      effectiveRaw = YAML.parse(updatedContent, { maxAliasCount: MAX_YAML_ALIAS_COUNT });
      assertNonTargetFieldsUnchanged(beforeRaw, effectiveRaw, [path]);
    }
    const parsed = workspaceModels(
      extractModelConfigSource(effectiveRaw, Object.keys(config.projects)),
      ProductionEngineKindSchema.options.filter(e => org.hasProvider(e)),
    );
    const projects = { ...config.projects };
    for (const [key, existing] of Object.entries(projects)) {
      const source = parsed.projects[key] ?? {};
      const { pm, worker, workers, ...project } = existing;
      projects[key] = { ...project, ...(source.pm !== undefined && { pm: source.pm }), ...(source.worker && { worker: source.worker }),
        ...(source.workers && { workers: source.workers }) };
    }
    const next = { ...config, chief: parsed.chief, defaults: parsed.defaults, engines: parsed.engines, projects };
    if (!update && isDeepStrictEqual(config, next) &&
        !this.list().some(m => m.engineKind !== 'scripted-mock' && (!m.model || !m.effort))) return;
    store.transaction(() => {
      if (update) {
        if (org.lockManager.inspect(dirname(file))) throw new Error('配置目录正在写入，请稍后重试');
        if (readConfig(file) !== original) throw new Error('配置文件已经发生变化，请重试');
        replaceConfig(file, updatedContent!);
        store.onRollback(() => original === undefined ? unlinkSync(file) : replaceConfig(file, original));
        store.setSetting('team.preview', undefined);
      }
      org.installTeam(next, false);
      for (const [id, old] of this.bindings) {
        const principal = store.getPrincipal(id);
        if (!principal?.active || old.engineKind === 'scripted-mock' || old.standIn || this.holds.some(h => h.agentId === id)) continue;
        const isRuntimeOverride = Boolean(old.userSelected || old.runtimeOverride);
        const proposed = isRuntimeOverride
          ? org.resolveMemberModel(principal, { engineKind: old.engineKind, model: old.model, effort: old.effort, fallbacks: old.fallbacks })
          : org.resolveMemberModel(principal, old.modelInput);
        if (old.engineKind === proposed.engineKind && old.model === proposed.model && old.effort === proposed.effort &&
            isDeepStrictEqual(old.fallbacks, proposed.fallbacks)) continue;
        store.clearSessionCheckpoint(org.workspaceId + ':' + id);
        const nextBinding: AgentRuntimeBinding = isRuntimeOverride
          ? { ...old, ...proposed, modelInput: old.modelInput, userSelected: old.userSelected, runtimeOverride: old.runtimeOverride }
          : { ...old, ...proposed };
        org.registerAgent(principal, nextBinding);
        store.appendEvent('model.changed', { agentId: id, from: old.model ?? old.engineKind,
          to: proposed.model + ' · ' + proposed.effort, reason: '配置更新' });
        store.onAfterCommit(() => org.closeStaleModelSession(id));
      }
      if (update) store.appendEvent('model.defaults_changed', { scope: update.scope });
    });
    return this.profiles();
  }

  get holds(): ModelHold[] {
    return this.org.store.getSetting<ModelHold[]>('model.holds') ?? [];
  }

  list(): MemberModel[] {
    const holds = this.holds;
    return Array.from(this.bindings, ([agentId, b]) => ({
      agentId, ...fields(b, 'engineKind', 'model', 'effort'), fallbacks: b.fallbacks ?? [],
      requestedModel: b.runtimeOverride ? (b.standIn?.own ?? b).model : b.modelInput?.model,
      confirmedModel: this.org.confirmedModel?.(agentId),
      pending: this.org.isModelPending(agentId),
      standInFor: b.standIn && engineLabel(b.standIn.own),
      hold: holds.find(h => h.agentId === agentId),
    })).sort((a, b) => a.agentId.localeCompare(b.agentId));
  }

  block(agentId: string, waveId: string | undefined, reason: ModelHold['reason'], failed?: AgentRuntimeBinding): void {
    const binding = this.bindings.get(agentId);
    if (!binding || (failed && binding !== failed)) return;
    const current = engineLabel(binding);
    const fallbacks = binding.fallbacks ?? [];
    const why = reason === 'quota' ? '配额耗尽' : '模型不可用';
    const message = agentId + ' · ' + current + ' ' + why + '，请重新选择模型。' +
      (fallbacks.length ? '可选备用模型（按顺序）' + fallbacks.map((f, i) => (i + 1) + '. ' + f.adapter + '/' + f.model).join('、') : '');
    const hold = { agentId, waveId: waveId ?? null, current, fallbacks, reason, message };
    const store = this.org.store;
    store.transaction(() => {
      const holds = this.holds;
      if (holds.some(h => h.agentId === agentId && h.waveId === hold.waveId)) return;
      store.setSetting('model.holds', [...holds, hold]);
      const usage = store.getSetting<import('@agora/protocol').WorkProgress>('usage:workspace') ??
        {turns:0,elapsedMs:0,engines:{},models:{}};
      const counts = (usage.models ??= {})[current] ??= {turns:0};
      const field = reason === 'quota' ? 'quotaHits' : 'unavailable';
      counts[field] = (counts[field] ?? 0) + 1;
      store.setSetting('usage:workspace',usage);
      store.appendEvent('model.selection_required', hold);
      if (reason === 'quota') store.onAfterCommit(() => this.org.scheduler.setQuotaWaiting(agentId, true));
    });
  }

  /**
   * Codex refused this member's work (`cyber_policy`). The member goes on with the goal on the configured engine, in a
   * new session, and the task runs again instead of failing. One change per goal: what the other engine cannot finish
   * either goes back to the owner of the task.
   */
  replaceRefused(agentId: string, { waveId, taskId }: Pick<Task, 'waveId' | 'taskId'>, refused: AgentRuntimeBinding): Refusal {
    const { store } = this.org;
    const result = (text: string, switched = false, reassign = !switched) =>
      ({ switched, reassign, message: 'Codex 因内容安全策略中止本轮（cyber_policy）。' + text });
    const next = refusalChoice(this.org.config);
    if (!next) return result('已关闭自动换引擎，任务未完成。', false, false);
    const binding = this.bindings.get(agentId);
    const member = store.getPrincipal(agentId);
    if (!binding || !member?.active) return result('成员已停用，任务未完成。');
    // Another model was chosen for the member while this turn ran. The next turn uses that one.
    if (engineLabel(binding) !== engineLabel(refused)) return result('改用已选定的 ' + engineLabel(binding) + ' 继续。', true);
    if (binding.standIn) return result('备用引擎同样被拒，任务未完成。', false, false);
    // The verdict counts only from the engine that was asked for it.
    if (store.getSetting('kb.wave:' + waveId)) return result('技术评审须由指定引擎完成，未换引擎。', false, false);
    const to = { engineKind: next.adapter, model: next.model, effort: next.effort };
    if (!this.org.hasProvider(to.engineKind)) return result('本机没有备用引擎 ' + to.engineKind + '，任务未完成。');
    if (engineLabel(to) === engineLabel(binding)) return result('备用引擎与当前相同，未切换，任务未完成。');
    this.rebind(member, { ...binding, ...to, standIn: { waveId, own: fields(binding, 'engineKind', 'model', 'effort') } },
      'Codex 因 cyber_policy 中止，本目标内由备用引擎接手', taskId);
    return result('改用 ' + engineLabel(to) + ' 继续。', true);
  }

  /** A member returns to its own engine once the goal in which Codex refused its work has ended. */
  restore(): void {
    const { store, scheduler } = this.org;
    for (const [agentId, binding] of [...this.bindings]) {
      if (!binding.standIn) continue;
      const { standIn, ...rest } = binding;
      const goal = store.getWave(standIn.waveId);
      const member = store.getPrincipal(agentId);
      if (!member?.active || (goal && !ended.has(goal.status))) continue;
      store.transaction(() => {
        // What held it concerned the other engine.
        if (this.holds.some(h => h.agentId === agentId)) {
          store.setSetting('model.holds', this.holds.filter(h => h.agentId !== agentId));
          store.onAfterCommit(() => scheduler.setQuotaWaiting(agentId, false));
        }
        this.rebind(member, { ...rest, ...standIn.own }, '目标已结束，恢复成员原来的引擎');
      });
    }
  }

  private rebind(member: AgentPrincipal, binding: AgentRuntimeBinding, reason: string, taskId?: string) {
    const { store, workspaceId } = this.org;
    const { agentId } = member;
    const from = engineLabel(this.bindings.get(agentId)!);
    store.clearSessionCheckpoint(workspaceId + ':' + agentId);
    this.org.registerAgent(member, binding);
    store.appendEvent('model.changed', { agentId, taskId, from, to: engineLabel(binding), effort: binding.effort, reason });
    store.onAfterCommit(() => this.org.closeStaleModelSession(agentId));
  }

  requireReady(agentId: string, waveId?: string): void {
    const binding = this.bindings.get(agentId);
    if (binding && this.org.store.getSetting('root') && !this.org.hasProvider(binding.engineKind)) {
      this.block(agentId, waveId, 'unavailable');
    }
    const hold = this.holds.find(h => h.agentId === agentId);
    if (!hold) return;
    this.block(agentId, waveId, hold.reason);
    conflict('MODEL_SELECTION_REQUIRED', hold.message);
  }

  assertConfigurable(agentId: string, template: AgentTemplateConfig) {
    const binding = this.bindings.get(agentId);
    const old = binding && { ...binding, ...binding.standIn?.own };
    if (!old) return;
    if (this.holds.some(h => h.agentId === agentId) || (old.userSelected &&
        (old.engineKind !== template.adapter || (template.model && old.model !== template.model) ||
          (template.effort && old.effort !== template.effort)))) {
      throw new PolicyForbiddenError('请使用 agora model set 明确调整已锁定或待重选的成员 ' + agentId);
    }
  }

  applyTemplate(agentId: string) {
    const old = this.bindings.get(agentId);
    if (!old || old.userSelected) return;
    const target = this.org.store.getPrincipal(agentId)!;
    const binding: AgentRuntimeBinding = {
      ...old,
      ...this.org.resolveMemberModel(target),
      modelInput: undefined,
      runtimeOverride: false,
      userSelected: false,
      standIn: undefined,
    };
    if (binding.engineKind === old.engineKind && binding.model === old.model && binding.effort === old.effort &&
        JSON.stringify(old.fallbacks) === JSON.stringify(binding.fallbacks) && !old.runtimeOverride && !old.modelInput && !old.standIn) return;
    this.org.store.clearSessionCheckpoint(this.org.workspaceId + ':' + agentId);
    this.org.registerAgent(target, binding);
    this.org.store.appendEvent('model.changed', { agentId, reason: 'setup', from: old.model ?? old.engineKind, to: binding.model ?? binding.engineKind });
    this.org.store.onAfterCommit(() => this.org.closeStaleModelSession(agentId));
  }

  select(agentId: string, requested: ModelChoice | number | 'inherit', actor?: AgentPrincipal) {
    const store = this.org.store;
    const target = store.getPrincipal(agentId);
    const old = this.bindings.get(agentId);
    if (!target?.active || !old) throw new EntityNotFoundError('Agent', agentId);
    const holds = this.holds;
    const hold = holds.find(h => h.agentId === agentId);
    if (actor) {
      const caller = this.org.policyGate.assertPrincipalActive(actor);
      const allowed = (caller.role === 'chief' && (target.role === 'pm' || target.role === 'worker')) ||
        (caller.role === 'pm' && target.role === 'worker' && caller.projectId === target.projectId);
      if (!allowed || hold || old.userSelected) throw new PolicyForbiddenError('A user model selection is required');
    }
    const fallback = typeof requested === 'number';
    if (fallback && (!Number.isInteger(requested) || !old.fallbacks?.[requested - 1]))
      invalid('INVALID_BACKUP', 'Choose a backup number shown by model list, starting at 1');
    const inherited = requested === 'inherit' ? this.org.resolveMemberModel(target) : undefined;
    const choice = AgentTemplateConfigSchema.parse(inherited ? { ...inherited, adapter: inherited.engineKind } :
      fallback ? old.fallbacks?.[requested - 1] : requested);
    if (!choice.model) invalid('MODEL_REQUIRED', 'Specify the model ID');
    this.org.getProvider(choice.adapter);
    const resolved = concrete(this.org.config, choice);
    // Runtime model switches are persisted strictly in SQLite (`runtimeOverride` / `userSelected`),
    // NEVER mutating declarative creation `modelInput` or leaking back to `agora.config.yaml`.
    const binding: AgentRuntimeBinding = {
      ...old,
      engineKind: choice.adapter,
      model: resolved.model,
      effort: resolved.effort,
      modelInput: inherited ? undefined : old.modelInput,
      userSelected: !actor && !inherited,
      runtimeOverride: !inherited,
      standIn: undefined,
      fallbacks: inherited ? inherited.fallbacks : old.fallbacks,
    };
    const result = {
      agentId, from: engineLabel(old), to: engineLabel(binding), effort: resolved.effort,
      reason: hold?.reason ?? (inherited ? 'inherit' : 'selection'), fallback, pending: this.org.isAgentBusy(agentId),
      resumeWaves: holds.filter(h => h.agentId === agentId && h.waveId).map(h => h.waveId!),
    };
    store.transaction(() => {
      store.setSetting('model.holds', holds.filter(h => h.agentId !== agentId));
      store.clearSessionCheckpoint(this.org.workspaceId + ':' + agentId);
      this.org.registerAgent(target, binding);
      store.appendEvent('model.changed', { ...result, actor: actor?.agentId ?? 'user' });
      store.onAfterCommit(() => {
        this.org.scheduler.setQuotaWaiting(agentId, false);
        this.org.closeStaleModelSession(agentId);
      });
    });
    return result;
  }
}
