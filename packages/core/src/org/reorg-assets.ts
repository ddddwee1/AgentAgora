import { cpSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type ReorgAllocation, type ReorgPlan, type ToolSelfTestReport } from '@agora/protocol';
import { versionDirectories } from '../commons/asset-policy.js';
import { ProjectKnowledgeVault } from '../commons/l1-vault.js';
import { ProjectToolVault } from '../commons/l1-tool-vault.js';
import { copySnapshot, sharedAssetPath } from '../commons/workspace-library.js';
import { runSandboxedToolSelfTest } from '../commons/tool-sandbox.js';
import { parseToolSnapshotDir, parseSkillSnapshotDir } from '../commons/tool-snapshot.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { fingerprint, readConfig, replaceConfig } from './config-file.js';

export interface Cutover {
  stage: string;
  moves: [string, string][];
  file: string;
  previous: string | null;
  output: string;
}

export function undoCutover(journal: Cutover) {
  const { file, previous, output, moves } = journal;
  const live = readConfig(file);
  if (fingerprint(live) === fingerprint(output)) {
    if (previous === null) unlinkSync(file);
    else replaceConfig(file, previous);
  }
  for (const [from, to] of [...moves].reverse()) {
    if (!existsSync(from) && existsSync(to)) {
      mkdirSync(dirname(from), { recursive: true });
      renameSync(to, from);
    }
  }

}

export function inspectProject(org: AgoraOrchestrator, projectId: string) {
  const { store, l1Vault, l1ToolVault } = org;
  const skills = join(l1ToolVault.baseDir, 'projects', projectId, 'vault', 'skills');
  const contracts = [...new Set(store.listContracts().map(c => c.contractId))]
    .filter(id => store.contractOwner(id)?.projectId === projectId).map(id => store.getContract(id)!);
  return {
    projectId, contracts,
    board: store.listBoardItems('project:' + projectId),
    knowledge: l1Vault.listEntries(projectId).filter(d => d.entry.status === 'verified')
      .map(({ entry, snapshotHash, body }) => ({ entry, snapshotHash, body })),
    tools: store.listL1ToolCandidates(projectId).filter(t => t.status === 'verified')
      .map(({ manifest, snapshotHash, selfTestReport }) => ({ manifest, snapshotHash, selfTestReport })),
    skills: (existsSync(skills) ? [...versionDirectories(skills, undefined, true)] : []).map(path => {
      const { manifest, snapshotHash } = parseSkillSnapshotDir(path);
      return { manifest, snapshotHash };
    }),
  };
}

export function validateAllocation(org: AgoraOrchestrator, plan: ReorgPlan, allocation: ReorgAllocation) {
  const targets = new Set(plan.targets.map(t => t.projectId));
  const valid = (id?: string) => {
    if (!id || !targets.has(id)) throw new Error('缺少有效的目标项目 ' + (id ?? ''));
  };
  for (const id of Object.keys(allocation.onboardingBriefs)) valid(id);
  for (const { projectId } of plan.targets)
    if (!Object.hasOwn(allocation.onboardingBriefs, projectId)) throw new Error('缺少入职简报 ' + projectId);
  const sources = new Map(plan.sources.map(id => [id, inspectProject(org, id)]));
  const contracts = new Set([...sources.values()].flatMap(s => s.contracts.map(c => c.contractId)));
  for (const item of allocation.contractTransfers) {
    if (!contracts.delete(item.contractId) || (item.deprecate && item.targetProjectId)) throw new Error('契约移交冲突 ' + item.contractId);
    if (!item.deprecate) valid(item.targetProjectId);
  }
  if (contracts.size) throw new Error('未处理的契约 ' + [...contracts].join(', '));
  const keys = new Set<string>();
  const unique = (key: string) => {
    if (keys.has(key)) throw new Error('重复分配 ' + key);
    keys.add(key);
  };
  for (const op of allocation.knowledgeOps) {
    const doc = sources.get(op.sourceProjectId)?.knowledge.find(d => d.entry.id === op.entryId);
    if (doc?.snapshotHash !== op.snapshotHash) throw new Error('知识来源或快照不匹配 ' + op.entryId);
    if (op.action === 'copy' || op.targetProjectId) valid(op.targetProjectId);
    if (op.action === 'synthesize' && !op.body?.trim()) throw new Error('合并条目需要正文');
    if (['promote_l1_5', 'nominate_l2', 'drop'].includes(op.action) && op.targetProjectId) throw new Error('知识目标冲突');
    if (op.action !== 'drop') unique(['knowledge', op.targetProjectId ?? 'workspace', op.newId ?? op.entryId].join('/'));
  }
  for (const type of ['tool', 'skill'] as const) {
    for (const op of type === 'tool' ? allocation.toolOps : allocation.skillOps) {
      const source = sources.get(op.sourceProjectId);
      const match = (type === 'tool' ? source?.tools : source?.skills)
        ?.find(t => t.manifest.name === op.name && t.manifest.version === op.version);
      if (match?.snapshotHash !== op.snapshotHash) throw new Error('工具或技能快照不匹配 ' + op.name);
      if (op.action === 'copy_to_project') valid(op.targetProjectId);
      else if (op.targetProjectId) throw new Error('共享资产不能指定私有目标');
      if (op.action !== 'drop') unique([type, op.targetProjectId ?? 'workspace', op.name, op.version].join('/'));
      if (op.action === 'promote_l1_5' && org.store.workspaceAssets(type, op.name, op.version).length)
        throw new Error('共享版本已存在 ' + op.name);
    }
  }
  for (const op of allocation.boardCarryovers) {
    valid(op.targetProjectId);
    const match = sources.get(op.sourceProjectId)?.board.find(b => b.itemId === op.itemId);
    if (match?.revision !== op.revision) throw new Error('看板修订已变化 ' + op.itemId);
    unique(['board', op.targetProjectId, op.newId ?? op.itemId].join('/'));
  }
}

export async function stageAssets(org: AgoraOrchestrator, plan: ReorgPlan, a: ReorgAllocation, stage: string, chief: string) {
  validateAllocation(org, plan, a);
  const { l1Vault, l1ToolVault, store } = org;
  const root = l1Vault.baseDir;
  const vault = new ProjectKnowledgeVault(stage), tools = new ProjectToolVault(stage);
  const changes: (() => void)[] = [];
  const moves: Cutover['moves'] = [];
  const share = a.knowledgeOps.some(op => op.action === 'promote_l1_5' || (op.action === 'synthesize' && !op.targetProjectId)) ||
    [...a.toolOps, ...a.skillOps].some(op => op.action === 'promote_l1_5');
  const shared = join(root, 'commons');
  const vaultDir = (base: string, id: string) => join(base, 'projects', id, 'vault');
  for (const id of plan.sources) {
    const old = vaultDir(root, id);
    const archive = join(dirname(old), 'archive', 'epoch-' + store.getProject(id)!.epoch);
    if (existsSync(archive)) throw new Error('归档目录已存在 ' + id);
    if (existsSync(old)) moves.push([old, archive]);
  }
  for (const { projectId: id } of plan.targets) {
    if (!plan.sources.includes(id) && existsSync(vaultDir(root, id))) throw new Error('目标知识目录已存在 ' + id);
    mkdirSync(vaultDir(stage, id), { recursive: true });
    moves.push([vaultDir(stage, id), vaultDir(root, id)]);
  }
  if (share) {
    if (existsSync(shared)) {
      cpSync(shared, join(stage, 'commons'), { recursive: true });
      moves.push([shared, join(stage, 'previous-commons')]);
    }
    moves.push([join(stage, 'commons'), shared]);
  }
  for (const op of a.knowledgeOps) {
    if (op.action === 'drop') continue;
    const doc = l1Vault.readEntry(op.sourceProjectId, op.entryId)!;
    if (op.action === 'nominate_l2') {
      changes.push(() => store.createKbPromotionProposal({ entryId: op.entryId, sourceScope: 'project:' + op.sourceProjectId,
        snapshotHash: doc.snapshotHash, nominatedBy: chief, markdownContent: doc.markdown }));
      continue;
    }
    const target = op.targetProjectId ?? '@workspace', id = op.newId ?? op.entryId;
    if (vault.readEntry(target, id)) throw new Error('目标知识条目冲突 ' + id);
    vault.proposeEntry({ ...doc.entry, id, projectId: target, initialStatus: 'verified', reviewedBy: chief,
      title: op.title ?? doc.entry.title, supersedes: op.supersedes ?? doc.entry.supersedes,
      body: op.action === 'synthesize' ? op.body! : doc.body,
      evidence: [...doc.entry.evidence, 'migratedFrom=' + op.sourceProjectId + '/' + op.entryId + '@' + op.snapshotHash] });
  }
  for (const type of ['tool', 'skill'] as const) {
    for (const op of type === 'tool' ? a.toolOps : a.skillOps) {
      if (op.action === 'drop') continue;
      const { sourceProjectId: from, targetProjectId: to, name, version, snapshotHash } = op;
      const path = (v: ProjectToolVault, id: string) => type === 'tool'
        ? v.getToolVersionDir(id, name, version) : v.getSkillVersionDir(id, name, version);
      const target = (v: ProjectToolVault) => to ? path(v, to) : sharedAssetPath(v.baseDir, type, name, version);
      const dest = target(tools);
      copySnapshot(path(l1ToolVault, from), dest, snapshotHash);
      const candidate = type === 'tool' ? store.getL1ToolCandidate(from, name, version) : null;
      let report: ToolSelfTestReport | null = null;
      if (!to && type === 'tool') {
        report = await runSandboxedToolSelfTest({ manifest: parseToolSnapshotDir(dest).manifest, snapshotDir: dest,
          expectedSnapshotHash: snapshotHash, isolate: true });
        if (!report.passed) throw new Error('共享工具自测失败 ' + name);
      }
      const snapshotDir = target(l1ToolVault);
      if (to && candidate) changes.push(() => store.upsertL1ToolCandidate({
        ...candidate, candidateId: undefined, projectId: to, snapshotDir,
      }));
      if (!to) changes.push(() => store.saveWorkspaceAsset({ assetType: type, name, version, snapshotHash, snapshotDir,
        sourceScope: 'project:' + from, approvedBy: chief, status: 'active', selfTestReport: report }));
    }
  }
  for (const op of a.boardCarryovers) {
    const { content } = store.getBoardItem('project:' + op.sourceProjectId, op.itemId)!;
    changes.push(() => store.upsertBoardItem({ scopeId: 'project:' + op.targetProjectId,
      itemId: op.newId ?? op.itemId, content, updatedBy: 'agent:' + chief }));
  }
  return { moves, apply: () => changes.forEach(change => change()) };
}
