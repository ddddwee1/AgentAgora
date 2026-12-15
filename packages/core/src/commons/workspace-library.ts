import { cpSync, existsSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { formatAgentActorKey, KnowledgeKindSchema, type AgentPrincipal } from '@agora/protocol';
import { conflict, deny, fields, required } from '../support.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { WorkspaceAsset } from '../store/workspace.js';
import { parseKnowledgeMarkdown } from './knowledge-markdown.js';
import { assertSafeAssetName, assertSafeAssetVersion, computeDirectorySnapshotHash, parseToolSnapshotDir } from './tool-snapshot.js';
import { runSandboxedToolSelfTest } from './tool-sandbox.js';
import { command } from '../store/command.js';

export function copySnapshot(source: string, destination: string, expected: string) {
  if (computeDirectorySnapshotHash(source) !== expected) throw new Error('源资产快照已改变');
  if (existsSync(destination)) {
    if (computeDirectorySnapshotHash(destination) !== expected) throw new Error('同名资产版本冲突');
    return false;
  }
  const temp = destination + '.stage-' + randomUUID();
  mkdirSync(dirname(destination), { recursive: true });
  try {
    cpSync(source, temp, { recursive: true, errorOnExist: true, force: false });
    if (computeDirectorySnapshotHash(temp) !== expected) throw new Error('资产复制校验失败');
    renameSync(temp, destination);
    return true;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export function sharedAssetPath(root: string, type: 'tool' | 'skill', name: string, version: string) {
  return join(root, 'commons', type + 's', assertSafeAssetName(name, type), assertSafeAssetVersion(version));
}

export class WorkspaceLibrary {
  constructor(private readonly org: AgoraOrchestrator) {}

  async manage(caller: AgentPrincipal, commandId: string, kind: 'knowledge' | 'tool' | 'skill', args: Record<string, unknown>) {
    const { store, policyGate, l1Vault, l1ToolVault } = this.org;
    const actor = policyGate.assertPrincipalActive(caller);
    const action = String(args.action);
    const nominate = action === 'nominate_workspace';
    if (nominate ? actor.role !== 'pm' || !actor.projectId : actor.role !== 'chief') deny('该角色无权管理工作区资产');
    const name = String(args.name), version = String(args.version), entryId = String(args.entryId ?? args.id ?? '');
    const scope = nominate ? actor.projectId! : '@workspace';
    const sourceScope = nominate ? 'project:' + scope : 'workspace';
    const targetScope = nominate ? 'workspace' : 'global';
    const id = String(args.proposalId);
    const knowledge = kind === 'knowledge';
    const proposal = knowledge ? store.getKbPromotionProposal(id) : store.getToolPromotionProposal(id);
    const approve = action === 'review_workspace_promotion' && args.verdict === 'approve';
    let trial: Awaited<ReturnType<typeof runSandboxedToolSelfTest>> | undefined;
    if (approve && proposal?.targetScope === 'workspace' && proposal.status === 'pending_chief' &&
        proposal.assetType === 'tool' && 'snapshotDir' in proposal) {
      const { manifest } = parseToolSnapshotDir(proposal.snapshotDir);
      trial = await runSandboxedToolSelfTest({ manifest, snapshotDir: proposal.snapshotDir, expectedSnapshotHash: proposal.snapshotHash, isolate: true });
      if (!trial.passed) throw new Error('工作区工具隔离自测未通过');
    }
    policyGate.assertPrincipalActive(actor);
    return command(store, formatAgentActorKey(actor.agentId), commandId, kind + '.' + action, args, () => {
      if (store.getSetting('org.frozen')) throw new Error('重组交接期间暂停资产变更');
      const save = (input: Parameters<typeof l1Vault.proposeEntry>[0]) => {
        const previous = input.id && l1Vault.readEntry('@workspace', input.id);
        const doc = l1Vault.proposeEntry(input);
        store.onRollback(() => previous ? writeFileSync(doc.filePath, previous.markdown) : unlinkSync(doc.filePath));
        store.appendEvent('kb.workspace_updated', { entryId: doc.entry.id, snapshotHash: doc.snapshotHash });
        return doc;
      };
      if (knowledge && action === 'write_workspace') {
        if (!args.body || !args.title) throw new Error('请提供标题和正文');
        return save({ projectId: '@workspace', id: entryId || undefined, title: String(args.title), body: String(args.body),
          kind: KnowledgeKindSchema.parse(args.kind ?? 'decision'), author: actor.agentId, reviewedBy: actor.agentId,
          initialStatus: 'verified', tags: Array.isArray(args.tags) ? args.tags.map(String) : [] });
      }
      if (knowledge && action === 'deprecate_workspace') {
        const result = l1Vault.reviewEntry({ projectId: '@workspace', entryId, verdict: 'deprecated', reviewedBy: actor.agentId });
        store.appendEvent('kb.workspace_deprecated', { entryId });
        return result;
      }
      if (nominate || action === 'nominate_l2') {
        const source = { sourceScope, targetScope, nominatedBy: actor.agentId } as const;
        if (knowledge) {
          const doc = required(l1Vault.readEntry(scope, entryId), 'Knowledge', entryId);
          if (doc.entry.status !== 'verified') throw new Error('仅可提名已核验的条目');
          return store.createKbPromotionProposal({ ...source, entryId, snapshotHash: doc.snapshotHash, markdownContent: doc.markdown });
        }
        const shared = nominate ? null : store.workspaceAssets(kind, name, version).find(a => a.status === 'active');
        const tool = nominate && kind === 'tool' ? store.getL1ToolCandidate(scope, name, version) : undefined;
        const skill = nominate && kind === 'skill' ? l1ToolVault.readSkillSnapshot(scope, name, version) : undefined;
        const asset = shared ?? (tool?.status === 'verified' ? tool : skill);
        if (!asset || computeDirectorySnapshotHash(asset.snapshotDir) !== asset.snapshotHash) throw new Error('资产未核验或内容已变化');
        return store.createToolPromotionProposal({ ...source, assetType: kind, toolName: name, version,
          ...fields(asset, 'snapshotDir', 'snapshotHash'),
          manifest: kind === 'tool' ? parseToolSnapshotDir(asset.snapshotDir).manifest : null,
          selfTestReport: shared?.selfTestReport ?? tool?.selfTestReport ?? null });
      }
      if (!knowledge && action === 'revoke_workspace') {
        const asset = required(store.workspaceAssets(kind, name, version)[0], 'Workspace asset', name);
        store.saveWorkspaceAsset({ ...asset, status: 'revoked', reason: String(args.reason ?? '') });
        store.appendEvent('tool.workspace_revoked', { kind, name, version });
        return { revoked: true };
      }
      const p = knowledge ? store.getKbPromotionProposal(id) : store.getToolPromotionProposal(id);
      if (!p || p.targetScope !== 'workspace' || p.status !== 'pending_chief' || action !== 'review_workspace_promotion' ||
          (!approve && args.verdict !== 'reject')) conflict('INVALID_PROPOSAL', '请核对工作区提案和审批结论');
      const patch = { status: approve ? 'published' as const : 'rejected' as const, reviewedBy: actor.agentId, reviewNote: String(args.note ?? '') };
      if ('entryId' in p) {
        if (approve) {
          const doc = parseKnowledgeMarkdown(p.markdownContent);
          if (doc.snapshotHash !== p.snapshotHash || doc.entry.status !== 'verified' ||
              l1Vault.readEntry(p.sourceScope.slice(8), p.entryId)?.snapshotHash !== p.snapshotHash)
            throw new Error('知识快照已改变，请再次提名');
          if (l1Vault.readEntry('@workspace', p.entryId)) throw new Error('已有同名共享条目，请先合并');
          save({ ...doc.entry, body: doc.body, projectId: '@workspace', initialStatus: 'verified', reviewedBy: actor.agentId });
        }
        return store.updateKbPromotionProposal(id, patch);
      }
      if (approve) {
        const type = p.assetType === 'skill' ? 'skill' : 'tool';
        if (type === 'tool' && (!trial?.passed || trial.snapshotHash !== p.snapshotHash)) throw new Error('缺少隔离自测');
        if (store.workspaceAssets(type, p.toolName, p.version).length) throw new Error('共享版本已存在，请使用新版本');
        const path = sharedAssetPath(l1ToolVault.baseDir, type, p.toolName, p.version);
        if (copySnapshot(p.snapshotDir, path, p.snapshotHash)) store.onRollback(() => rmSync(path, { recursive: true, force: true }));
        const record: WorkspaceAsset = { assetType: type, name: p.toolName, version: p.version, sourceScope: p.sourceScope,
          snapshotDir: path, snapshotHash: p.snapshotHash, approvedBy: actor.agentId, status: 'active', selfTestReport: trial };
        store.saveWorkspaceAsset(record);
        store.appendEvent('tool.workspace_published', { id, name: p.toolName, version: p.version });
      }
      return store.updateToolPromotionProposal(id, patch);
    });
  }
}
