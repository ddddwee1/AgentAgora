import { randomUUID } from 'node:crypto';
import { dirname, join, relative, sep } from 'node:path';
import { mkdirSync } from 'node:fs';
import YAML from 'yaml';
import {
  ReorgPlanSchema, parseAgoraConfig, type ReorgPlan,
  type ProjectConfig, type AgentPrincipal, type ReorgSummary, type ProjectRecord,
} from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { projectPath, validName } from './team.js';
import { fingerprint, readConfig, replaceConfig } from './config-file.js';
import { inspectProject, carryBoard, undoCutover, validateAllocation, type Cutover } from './reorg-assets.js';
import { validateFocus } from './repositories.js';
import { updateYamlPath, yamlText } from './yaml-config.js';
import { insideGit, required } from '../support.js';

interface RecordState {
  reorgId: string;
  plan: ReorgPlan;
  phase: ReorgSummary['phase'];
  createdAt: number;
  original: ProjectRecord[];
  configHash: string | null;
  warnings: string[];
  brief?: string;
  journal?: Cutover;
  error?: string;
}
const finished = new Set(['committed', 'failed', 'cancelled']);
const terminal = new Set(['succeeded','failed','cancelled','timed_out']);
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export class OrgEvolutionService {
  private applying = false;
  constructor(private readonly org: AgoraOrchestrator) {}
  private get store() { return this.org.store; }
  private get file() { return required(this.store.getSetting<string>('configFile'), 'Workspace', 'configFile'); }
  private get root() { return required(this.store.getSetting<string>('root'), 'Workspace', 'root'); }
  private get chief() { return required(this.store.listPrincipals().find(p => p.role === 'chief' && p.active), 'Chief', 'active'); }
  private get current() { return this.store.reorgRecord<RecordState>(); }
  get busy() { return this.applying; }

  private save(r: RecordState) {
    this.store.saveReorg(r);
    this.store.appendEvent('org.reorg_' + r.phase, { reorgId: r.reorgId, sources: r.plan.sources, targets: r.plan.targets.map(t => t.projectId) });
  }

  private blockers(r: RecordState) {
    const { store } = this;
    const sources = new Set(r.plan.sources);
    const tasks = store.listTasks().filter(t => sources.has(t.projectId));
    const ids = new Set(tasks.map(t => t.taskId));
    const members = new Set(store.listPrincipals().filter(p => p.projectId && sources.has(p.projectId)).map(p => p.agentId));
    return [
      ...tasks.filter(t => !terminal.has(t.status)).map(t => t.taskId + ' · ' + t.status),
      ...store.listWorktreeRecords().filter(w => sources.has(w.projectId) && ['active','conflict'].includes(w.status)).map(w => w.worktreeId),
      ...store.listDirectoryLocks().filter(l => members.has(l.holderAgentId) || ids.has(l.taskId)).map(l => 'lock ' + l.taskId),
      ...store.listExecutionIntents().filter(i => ids.has(i.taskId) && ['needs_reconciliation','pending_dispatch','dispatched'].includes(i.status)).map(i => i.intentId),
      ...[...members].filter(id => this.org.isAgentBusy(id)),
    ];
  }

  summary(r = this.current): ReorgSummary | undefined {
    if (!r || finished.has(r.phase)) return;
    return { reorgId: r.reorgId, kind: r.plan.kind, phase: r.phase, sources: r.plan.sources,
      targets: r.plan.targets.map(t => t.projectId), blockers: this.blockers(r),
      details:r.brief, warnings:r.warnings, error:r.error };
  }

  private projection(plan: ReorgPlan) {
    const { root, file, org } = this;
    const original = readConfig(file);
    const doc = original?.trim() ? YAML.parseDocument(original) : new YAML.Document({ version: 1 });
    if (doc.errors.length) throw doc.errors[0];
    const raw = doc.toJS({ maxAliasCount: 32 }) ?? {};
    const projects = { ...org.config.projects };
    const before = { ...raw.projects };
    const output = { ...before };
    for (const source of plan.sources) { delete projects[source]; delete output[source]; }
    const dirs = new Map<string, string>();
    for (const { projectId, derivedFrom, ...spec } of plan.targets) {
      const prior = this.store.getProject(projectId);
      const directory = projectPath(root, spec.rootDir ?? prior?.rootDir ?? (spec.focusPaths?.length ? '.' : projectId));
      if (insideGit(relative(root, directory))) throw new Error('项目不能位于 .git 内');
      if (prior && !plan.sources.includes(projectId) || (!prior && Object.hasOwn(before, projectId))) throw new Error('目标项目已存在 ' + projectId);
      dirs.set(projectId, directory);
      const config: ProjectConfig = { ...spec, name: spec.name ?? prior?.name ?? projectId, rootDir: relative(this.store.getSetting<string>('configBase')??dirname(file), directory) || '.' };
      validateFocus(directory, config);
      for (const template of [spec.pm, spec.worker, ...Object.values(spec.workers ?? {})]) {
        const adapter = template && 'adapter' in template ? (template as { adapter: 'codex-app-server' | 'agy-acp' | 'claude-code' }).adapter : undefined;
        if (adapter && !org.hasProvider(adapter)) throw new Error('不可用的引擎 ' + adapter);
      }
      const workers = new Set<string>();
      for (const worker of Object.keys(spec.workers ?? {})) {
        const name = validName(worker.startsWith(projectId + '/') ? worker.slice(projectId.length + 1) : worker, 'Worker');
        if (workers.has(name) || name === 'pm') throw new Error('重复的 Worker ' + name);
        workers.add(name);
      }
      projects[projectId] = output[projectId] = config;
    }
    updateYamlPath(doc, ['projects'], raw.projects, output);
    const yaml = yamlText(doc, original, { lineWidth: 0 });
    parseAgoraConfig(YAML.parse(yaml));
    return { original, yaml, projects, dirs, diff: { removed: plan.sources, added: Object.fromEntries([...dirs.keys()].map(id => [id, projects[id]])) } };
  }

  preview(input: unknown) {
    if (this.busy || this.store.getSetting('org.active')) throw new Error('当前工作区已有重组正在进行');
    const plan = ReorgPlanSchema.parse(input);
    if (new Set(plan.sources).size !== plan.sources.length || new Set(plan.targets.map(t => t.projectId)).size !== plan.targets.length)
      throw new Error('项目 ID 重复');
    if ((plan.kind === 'archive') !== !plan.targets.length ||
        (plan.kind === 'split' && plan.targets.length < 2) || (plan.kind === 'merge' && plan.sources.length < 2))
      throw new Error('重组类型与源、目标项目数量不符');
    const original = plan.sources.map(id => {
      const p = required(this.store.getProject(validName(id, 'project')), 'Project', id);
      if (!['active','paused'].includes(p.status)) throw new Error('不能重组当前状态的项目 ' + id);
      return p;
    });
    for (const t of plan.targets) {
      validName(t.projectId, 'project');
      if (t.derivedFrom?.some(id => !plan.sources.includes(id))) throw new Error('未知的派生来源');
    }
    const projection = this.projection(plan);
    const warnings: string[] = [];
    const paths = new Map<string, string>();
    for (const [id, spec] of Object.entries(projection.projects)) {
      for (const path of spec.focusPaths ?? []) {
        const full = join(spec.rootDir ?? id, path);
        for (const [prior, owner] of paths) if (full === prior || full.startsWith(prior + sep) || prior.startsWith(full + sep))
          warnings.push('职责重叠 ' + owner + ' / ' + id + ' · ' + full);
        paths.set(full, id);
      }
    }
    for (const p of original) for (const path of p.focusPaths ?? [])
      if (!plan.targets.some(t => t.focusPaths?.includes(path))) warnings.push('请核对原职责 ' + p.projectId + '/' + path);
    const r: RecordState = { reorgId: randomUUID(), phase: 'previewed', plan, original, warnings,
      createdAt: Date.now(), configHash: fingerprint(projection.original) };
    validateAllocation(this.org,plan,plan.allocation);
    const assets = plan.sources.map(id => {
      const p = inspectProject(this.org, id);
      return { projectId: id,
        board: p.board.length };
    });
    r.brief = '目标配置与看板\n```json\n' + JSON.stringify({ ...projection.diff, assets, ...plan.allocation }, null, 2) + '\n```';
    this.store.transaction(() => {
      const old = this.current;
      if (old?.phase === 'previewed') this.save({ ...old, phase: 'cancelled' });
      this.save(r);
    });
    return { ...this.summary(r), diff: projection.diff, assets };
  }

  private check(r: RecordState) {
    if (fingerprint(readConfig(this.file)) !== r.configHash) throw new Error('配置文件已变化，取消并重新预览');
    if (this.current?.reorgId !== r.reorgId || this.current?.phase !== r.phase) throw new Error('当前操作已失效');
  }

  private active(id: string) {
    const r = this.current;
    if (!r || r.reorgId !== id || finished.has(r.phase)) throw new Error('该重组已结束或预览已失效');
    return r;
  }

  status(id?: string) {
    const r = this.store.reorgRecord<RecordState>(id);
    if (!r) return null;
    return this.summary(r) ? { ...this.summary(r), plan: r.plan }
      : { reorgId: r.reorgId, phase: r.phase, error: r.error };
  }

  private reset(r: RecordState, phase: 'failed' | 'cancelled', error?: string) {
    this.store.transaction(() => {
      if (r.phase !== 'previewed') for (const p of r.original) this.store.updateProjectStatus(p.projectId, p.status);
      this.store.setSetting('org.active', undefined);
      this.store.setSetting('org.frozen', undefined);
      this.save({ ...r, phase, error, journal: undefined });
    });
  }

  cancel(id: string) {
    const r = this.active(id);
    if (this.applying || r.phase === 'committing') throw new Error('正在切换，无法取消');
    this.reset(r, 'cancelled');
    return this.status(id);
  }

  recover() {
    const r = this.current;
    if (!r) return;
    if (r.phase === 'committing' && r.journal) {
      undoCutover(r.journal);
      this.reset(r, 'failed', '已恢复中断前的团队和文件');
    } else if (r.phase === 'committed' && r.journal) {
      this.store.saveReorg({ ...r, journal: undefined });
    }
  }

  private switchTeam(r: RecordState, projection: ReturnType<OrgEvolutionService['projection']>, chief: AgentPrincipal) {
    const { org, store } = this;
    const { reorgId, plan } = r;
    const old = store.listPrincipals().filter(p => p.projectId && plan.sources.includes(p.projectId));
    const oldIds = new Set(old.map(p => p.agentId));
    for (const p of old) {
      store.clearSessionCheckpoint(org.workspaceId + ':' + p.agentId);
      store.upsertPrincipal({ ...p, generation: p.generation + 1 }, false);
      store.onAfterCommit(() => org.scheduler.setQuotaWaiting(p.agentId, false));
    }
    store.setSetting('model.holds', org.models.holds.filter(h => !oldIds.has(h.agentId)));
    for (const id of plan.sources) {
      store.updateProjectStatus(id, 'archived');
      store.clearProjectState(id);
    }
    org.installTeam({ ...org.config, projects: projection.projects }, false);
    store.setSetting('implicitMain', false);
    store.setSetting('team.preview', undefined);
    for (const target of plan.targets) {
      const id = target.projectId;
      const row = store.getProject(id);
      const epoch = Math.max((row?.epoch ?? 0) + 1,this.store.getSetting<number>('reset.epochFloor')??1);
      const pm = projection.projects[id]!.pm === null ? null : row?.pmAgentId ?? id + '/pm';
      const rootDir = projection.dirs.get(id)!;
      const from = (target.derivedFrom ?? plan.sources).map(projectId => ({
        projectId, epoch: r.original.find(p => p.projectId === projectId)!.epoch!,
      }));
      const stamp = '[ORG_REORG epoch=' + epoch + ' reorgId=' + reorgId + ']';
      const { workspaceSeq } = store.appendChannelMessage({ scopeId: 'project:' + id,
        fromActor: 'agent:' + chief.agentId, body: stamp, metadata: { epoch, reorgId, from } });
      store.upsertProject({ projectId: id, rootDir, pmAgentId: pm, status: 'active', epoch, epochStartedSeq: workspaceSeq,
        name: projection.projects[id]!.name!, focusPaths: target.focusPaths ?? [],
        lineage: { kind: plan.kind, reorgId, from, at: Date.now() } });
      const create = (agentId: string, role: 'pm' | 'worker') => {
        const prior = store.getPrincipal(agentId);
        if (prior && (!oldIds.has(agentId) || prior.projectId !== id || prior.role !== role)) throw new Error('成员 ID 冲突 ' + agentId);
        const member: AgentPrincipal = { workspaceId: org.workspaceId, projectId: id, agentId, role,
          generation: prior?.generation ?? 1, tenure: 'persistent', ownerWaveId: null, projectEpoch: epoch,
          allowedScopes: [...(role === 'pm' ? ['council'] : []), 'project:' + id],
          fileScope: { projectRoots: [rootDir], writableRoots: [rootDir], runtimeReadOnlyDirs: [], sharedReadOnlyDeps: [] } };
        org.registerAgent(member, org.resolveMemberModel(member));
      };
      if (pm) create(pm, 'pm');
      for (const name of Object.keys(target.workers ?? {})) create(name.startsWith(id + '/') ? name : id + '/' + name, 'worker');
      if (plan.allocation.onboardingBriefs[id]) for (const memberId of pm ? [pm] : store.listPrincipals().filter(p => p.active && p.projectId === id).map(p => p.agentId))
        store.enqueueInboxDelivery({ messageId: 'onboard-' + reorgId, recipientAgentId: memberId,
          generation: store.getPrincipal(memberId)!.generation, scope: 'project:' + id,
          body: stamp + ' 职责 ' + JSON.stringify(target.focusPaths ?? []) + '\n' + plan.allocation.onboardingBriefs[id] });
    }
  }

  async commit(id: string) {
    const r = this.active(id);
    if (this.busy || r.phase !== 'previewed') throw new Error('请先预览并确认团队变更');
    const { org, store, chief } = this;
    const ready = () => {
      this.check(r);
      if (this.blockers(r).length || org.lockManager.inspect(dirname(this.file))) throw new Error('项目或配置仍在使用中');
      validateAllocation(org, r.plan, r.plan.allocation);
    };
    ready();
    this.applying = true;
    try {
      const projection = this.projection(r.plan);
      r.phase = 'committing';
      const journal = r.journal = { file: this.file,
        previous: projection.original ?? null, output: projection.yaml };
      store.transaction(() => {
        store.setSetting('org.active', id);
        store.setSetting('org.frozen', r.plan.sources);
        for (const source of r.plan.sources) store.updateProjectStatus(source,'draining');
        this.save(r);
      });
      for (const member of store.listPrincipals()) {
        if (member.projectId && r.plan.sources.includes(member.projectId)) await org.closeMember(member.agentId);
      }
      ready();
      this.projection(r.plan);
      for (const dir of projection.dirs.values()) mkdirSync(dir, { recursive: true });
      if (fingerprint(readConfig(journal.file)) !== r.configHash) throw new Error('提交前配置发生变化');
      replaceConfig(journal.file, journal.output);
      store.transaction(() => {
        const items = carryBoard(org, r.plan.allocation, chief.agentId);
        this.switchTeam(r, projection, chief);
        for (const item of items) store.upsertBoardItem(item);
        store.setSetting('org.active', undefined);
        store.setSetting('org.frozen', undefined);
        this.save({ ...r, phase: 'committed' });
      });
      this.recover();
      return this.status(id);
    } catch (error) {
      if (this.current?.phase === 'committing' && r.journal) {
        undoCutover(r.journal);
        this.reset(r, 'failed', message(error));
      }
      throw error;
    } finally { this.applying = false; }
  }

  async handle(action: string, args: Record<string, unknown>) {
    const id = String(args.reorgId ?? '');
    switch (action) {
      case 'preview': return this.preview(args.plan);
      case 'status': return this.status(id || undefined);
      case 'commit': return this.commit(id);
      case 'cancel': return this.cancel(id);
      default: throw new Error('未知的重组操作');
    }
  }
}
