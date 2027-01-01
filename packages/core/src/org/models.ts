import { conflict, invalid, fields } from '../support.js';
import { unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { readConfig, replaceConfig } from './config-file.js';
import {
  MAX_YAML_ALIAS_COUNT,
  assertNonTargetFieldsUnchanged,
  isPlainRecord,
  setYamlPathIsolated,
  yamlText,
} from './yaml-config.js';
import {
  KnowledgeConfigSchema, CyberPolicySchema, FallbackSchema, EngineKindSchema, EnginesSchema, ModelChoiceSchema, ModelScopeSchema, ProductionEngineKindSchema, parseAgoraConfig,
  type AgoraConfigInput, type Profiles, type AgentPrincipal, type EngineKind, type ProductionEngineKind,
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
  // Choose an installed engine only where the file names none.
  const first = (...kinds: ProductionEngineKind[]) => kinds.find(kind => engines.includes(kind));
  const lead = first('agy-acp', 'codex-app-server', 'claude-code');
  if (!raw?.chief && lead) config.chief.adapter = lead;
  const worker = first('codex-app-server', 'agy-acp', 'claude-code');
  if (!raw?.defaults?.worker && worker) config.defaults.worker.default!.adapter = worker;
  return config;
}

/** Only the model fields of a configuration. Another part may be wrong or incomplete while the user edits the file. */
function modelFields(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {};
  return Object.fromEntries(['engines', 'chief', 'defaults'].filter(key => raw[key] !== undefined).map(key => [key, raw[key]]));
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

/** The engine that takes over from Codex after a `cyber_policy` refusal, if one shall. */
function refusalChoice(config: ResolvedAgoraConfig) {
  const choice = config.defaults.cyberPolicy;
  return choice && concrete(config, choice);
}

/** The engine that a member moves to when its own runs out of quota or out of reach, if one shall. */
function fallbackChoice(config: ResolvedAgoraConfig) {
  const choice = config.defaults.fallback;
  return choice && concrete(config, choice);
}

export function resolveModel(config: ResolvedAgoraConfig, available: readonly EngineKind[],
  member: AgentPrincipal, input: ModelInput = {}): AgentRuntimeBinding {
  const { worker } = config.defaults;
  const own = member.role === 'chief' ? config.chief : worker.default ?? Object.values(worker)[0];
  const engineKind = EngineKindSchema.parse(input.engineKind ??
    (available.length === 1 && available[0] === 'scripted-mock' ? available[0] : own?.adapter ?? available[0]));
  if (engineKind === 'scripted-mock') {
    if (!available.includes(engineKind)) throw new EntityNotFoundError('Provider', engineKind);
    return { engineKind, model: input.model, effort: input.effort };
  }
  // Never transfer a model name to a different engine.
  const base = own?.adapter === engineKind ? own : undefined;
  const { model, effort } = concrete(config, ModelChoiceSchema.parse({
    adapter: engineKind, model: input.model ?? base?.model, effort: input.effort ?? base?.effort }));
  const modelInput = input.engineKind || input.model || input.effort
    ? { engineKind: input.engineKind, model: input.model, effort: input.effort } : undefined;
  return { engineKind, model, effort, modelInput };
}

// The adapters name what they know. For the other reasons a different model is no remedy, although their text may mention one.
const modelIssues = new Map<string | undefined, ModelHold['reason'] | undefined>([
  ['CODEX_QUOTA', 'quota'], ['AGY_RESOURCE_EXHAUSTED', 'quota'], ['CODEX_MODEL_UNAVAILABLE', 'unavailable'],
  ['CODEX_CYBER_POLICY', undefined], ['CODEX_CONTEXT_FULL', undefined], ['CODEX_BUSY', undefined], ['CODEX_LOGIN', undefined],
  ['AGY_INVALID_ARGUMENT', undefined], ['AGY_INCOMPLETE', undefined], ['AGY_TRANSPORT', undefined], ['ENGINE_EXITED', undefined],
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

/** What becomes of a task that Codex refused. */
export interface Refusal {
  /** The task runs again, on the engine that the member has now. */
  readonly switched: boolean;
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
    return {
      codex: concrete(c, { adapter: 'codex-app-server' }),
      gemini: concrete(c, { adapter: 'agy-acp' }),
      claude: concrete(c, { adapter: 'claude-code' }),
      cyberPolicy: refusalChoice(c),
      fallback: fallbackChoice(c),
    };
  }

  /** Reads the model fields of the configuration file, or changes one of them there. The rest of the file stays as it is. */
  refresh(update?: { scope: unknown; choice: unknown }) {
    const { org } = this;
    const { store, config } = org;
    const file = store.getSetting<string>('configFile');
    if (!file) {
      if (update) throw new Error('No workspace configuration');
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
      const backup = scope === 'cyberPolicy' || scope === 'fallback';
      const path = backup ? ['defaults', scope] : ['engines', scope];
      if (backup) setYamlPathIsolated(doc, path, (scope === 'fallback' ? FallbackSchema : CyberPolicySchema).parse(update.choice));
      else {
        const choice = ModelChoiceSchema.parse(update.choice);
        if (profileOf(choice.adapter) !== scope) throw new Error('引擎和预设不匹配');
        if (!choice.model) throw new Error('请指定引擎的默认型号');
        const { model, effort } = concrete(config, choice);
        setYamlPathIsolated(doc, path, { model, effort });
      }
      updatedContent = yamlText(doc, original);
      effectiveRaw = YAML.parse(updatedContent, { maxAliasCount: MAX_YAML_ALIAS_COUNT });
      assertNonTargetFieldsUnchanged(beforeRaw, effectiveRaw, [path]);
    }
    const { chief, defaults, engines } = workspaceModels(modelFields(effectiveRaw),
      ProductionEngineKindSchema.options.filter(e => org.hasProvider(e)));
    const capture=KnowledgeConfigSchema.safeParse(isPlainRecord(effectiveRaw)?effectiveRaw.knowledge??{}:{});
    const knowledge=capture.success?capture.data:KnowledgeConfigSchema.parse({autoCapture:false});
    const next = { ...config, chief, defaults, engines, knowledge };
    if (!update && isDeepStrictEqual(config, next) &&
        !this.list().some(m => m.engineKind !== 'scripted-mock' && (!m.model || !m.effort))) return;
    store.transaction(() => {
      if (update) {
        // Writers elsewhere in the checkout do not prevent changing this file. Recheck its actual contents.
        if (readConfig(file) !== original) throw new Error('配置文件已经发生变化，请重试');
        replaceConfig(file, updatedContent!);
        store.onRollback(() => original === undefined ? unlinkSync(file) : replaceConfig(file, original));
      }
      org.applyConfig(next);
      for (const [id, old] of this.bindings) {
        const principal = store.getPrincipal(id);
        if (!principal?.active || old.engineKind === 'scripted-mock' || this.holds.some(h => h.agentId === id)) continue;
        const isRuntimeOverride = Boolean(old.userSelected || old.runtimeOverride);
        const proposed = isRuntimeOverride
          ? org.resolveMemberModel(principal, { engineKind: old.engineKind, model: old.model, effort: old.effort })
          : org.resolveMemberModel(principal, old.modelInput);
        if (old.engineKind === proposed.engineKind && old.model === proposed.model && old.effort === proposed.effort) continue;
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
      agentId, ...fields(b, 'engineKind', 'model', 'effort'),
      requestedModel: b.runtimeOverride ? b.model : b.modelInput?.model,
      confirmedModel: this.org.confirmedModel?.(agentId),
      pending: this.org.isModelPending(agentId),
      hold: holds.find(h => h.agentId === agentId),
    })).sort((a, b) => a.agentId.localeCompare(b.agentId));
  }

  /**
   * The member's engine ran out of quota or out of reach. It moves to the fallback engine for good, as after a refusal,
   * and its task goes on there. Without a fallback to move to, it waits for the user to choose. Returns whether it moved.
   */
  block(agentId: string, waveId: string | undefined, reason: ModelHold['reason'], failed?: AgentRuntimeBinding, taskId?: string): boolean {
    const binding = this.bindings.get(agentId);
    if (!binding || (failed && binding !== failed)) return false;
    if (!this.holds.some(h => h.agentId === agentId) && this.fallBack(agentId, binding, reason, taskId)) return true;
    const current = engineLabel(binding);
    const why = reason === 'quota' ? '配额耗尽' : '模型不可用';
    const message = agentId + ' · ' + current + ' ' + why + '，请重新选择模型。';
    const hold = { agentId, waveId: waveId ?? null, current, reason, message };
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
    return false;
  }

  // It does not go back by itself: quota comes back at its own time, and the user may choose another model or the preset.
  private fallBack(agentId: string, binding: AgentRuntimeBinding, reason: ModelHold['reason'], taskId?: string) {
    const next = fallbackChoice(this.org.config);
    const member = this.org.store.getPrincipal(agentId);
    if (!next || !member?.active) return false;
    const to = { engineKind: next.adapter, model: next.model, effort: next.effort };
    if (!this.org.hasProvider(to.engineKind) || engineLabel(to) === engineLabel(binding)) return false;
    this.rebind(member, { ...binding, ...to, runtimeOverride: true },
      engineLabel(binding) + (reason === 'quota' ? ' 配额耗尽' : ' 不可用') + '，此后改用备用引擎', taskId);
    return true;
  }

  /**
   * Codex refused this member's work (`cyber_policy`). From now on the member works on the configured engine, in a new
   * session, and the task runs again instead of failing. It stays there until someone chooses another model for it.
   */
  replaceRefused(agentId: string, { taskId }: Pick<Task, 'taskId'>, refused: AgentRuntimeBinding): Refusal {
    const { store } = this.org;
    const result = (text: string, switched = false) =>
      ({ switched, message: 'Codex 因内容安全策略中止本轮（cyber_policy）。' + text });
    const next = refusalChoice(this.org.config);
    if (!next) return result('已关闭自动换引擎，任务未完成。');
    const binding = this.bindings.get(agentId);
    const member = store.getPrincipal(agentId);
    if (!binding || !member?.active) return result('成员已停用，任务未完成。');
    // Another model was chosen for the member while this turn ran. The next turn uses that one.
    if (engineLabel(binding) !== engineLabel(refused)) return result('改用已选定的 ' + engineLabel(binding) + ' 继续。', true);
    const to = { engineKind: next.adapter, model: next.model, effort: next.effort };
    if (!this.org.hasProvider(to.engineKind)) return result('本机没有备用引擎 ' + to.engineKind + '，任务未完成。');
    if (engineLabel(to) === engineLabel(binding)) return result('备用引擎就是当前引擎，同样被拒，任务未完成。');
    this.rebind(member, { ...binding, ...to, runtimeOverride: true }, 'Codex 因 cyber_policy 中止，此后改用备用引擎', taskId);
    return result('此后改用 ' + engineLabel(to) + ' 继续。', true);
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

  /** Gives a member a model of its own, or takes it back (`inherit`). Chief may not overrule what the user chose. */
  select(agentId: string, requested: ModelChoice | 'inherit', actor?: AgentPrincipal) {
    const store = this.org.store;
    const target = store.getPrincipal(agentId);
    const old = this.bindings.get(agentId);
    if (!target?.active || !old) throw new EntityNotFoundError('Agent', agentId);
    const holds = this.holds;
    const hold = holds.find(h => h.agentId === agentId);
    if (actor) {
      const caller = this.org.policyGate.assertPrincipalActive(actor);
      if (caller.role !== 'chief' || target.role !== 'worker' || hold || old.userSelected) throw new PolicyForbiddenError('A user model selection is required');
    }
    const inherited = requested === 'inherit' ? this.org.resolveMemberModel(target) : undefined;
    const choice = ModelChoiceSchema.parse(inherited ? { ...inherited, adapter: inherited.engineKind } : requested);
    if (!choice.model) invalid('MODEL_REQUIRED', 'Specify the model ID');
    this.org.getProvider(choice.adapter);
    const resolved = concrete(this.org.config, choice);
    const binding: AgentRuntimeBinding = {
      ...old,
      engineKind: choice.adapter,
      model: resolved.model,
      effort: resolved.effort,
      modelInput: inherited ? undefined : old.modelInput,
      userSelected: !actor && !inherited,
      runtimeOverride: !inherited,
    };
    const result = {
      agentId, from: engineLabel(old), to: engineLabel(binding), effort: resolved.effort,
      reason: hold?.reason ?? (inherited ? 'inherit' : 'selection'), pending: this.org.isAgentBusy(agentId),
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
