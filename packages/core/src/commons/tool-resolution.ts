import { parseToolSnapshotDir } from './tool-snapshot.js';
import type { WorkspaceAsset } from '../store/workspace.js';
import type { AgentPrincipal, ToolDescriptor } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import type { StoredL1ToolCandidate } from '../store/state-store.js';
import { fail, fields } from '../support.js';
import type { PromotionOptions } from './promotion.js';

export function descriptor(c: StoredL1ToolCandidate): ToolDescriptor {
  return {
    name: c.toolName,
    version: c.version,
    layer: 'L1',
    scope: `project:${c.projectId}`,
    ...fields(c.manifest, 'summary', 'runtime', 'entry', 'testEntry', 'inputSchema', 'permissions', 'timeoutSec'),
    ...fields(c, 'author', 'snapshotHash', 'snapshotDir', 'status'),
    localPolicyState: null,
    enabled: c.status === 'verified',
  };
}

export function sharedDescriptor(asset: WorkspaceAsset): ToolDescriptor {
  const { manifest, snapshotHash } = parseToolSnapshotDir(asset.snapshotDir);
  if (asset.snapshotHash !== snapshotHash) fail('TOOL_SNAPSHOT_TAMPERED', 409, '工作区工具快照已改变');
  return { ...manifest, snapshotHash, snapshotDir: asset.snapshotDir, layer: 'L1.5', scope: 'workspace',
    enabled: asset.status === 'active', status: asset.status, localPolicyState: null };
}

export function resolveExecutable(store: PromotionOptions['store'], policyGate: PromotionOptions['policyGate'],
  commons: ReturnType<PromotionOptions['getCommonsCoordinator']>, verified: AgentPrincipal,
  input: { name: string; version?: string; scope?: string }): ToolDescriptor {
  const { scope, name, version } = input;
  const all = !scope || scope === 'all';
  if ((all || scope === 'L1') && verified.role !== 'chief' && verified.projectId) {
    const local = store.listL1ToolCandidates(verified.projectId, name).find(c => c.status === 'verified' && (!version || c.version === version));
    if (local) return descriptor(local);
  }
  if (scope === 'L1') throw new EntityNotFoundError('L1Tool', name);
  if (all || scope === 'workspace' || scope === 'L1.5') {
    const candidates = store.workspaceAssets('tool', name, version);
    const asset = candidates.find(c => c.status === 'active');
    if (asset) return sharedDescriptor(asset);
    if (candidates.length) fail('TOOL_VERSION_REVOKED', 403, '工作区工具已撤回');
    if (!all) throw new EntityNotFoundError('WorkspaceTool', name);
  }
  const id = version ? name + '@' + version : name;

  if (input.scope?.startsWith('project:')) {
    const targetProject = input.scope.slice('project:'.length);
    policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
    const candidates = store.listL1ToolCandidates(targetProject, input.name);
    const candidate = input.version
      ? candidates.find((c) => c.version === input.version)
      : candidates.find((c) => c.status === 'verified') ?? candidates[0];
    if (!candidate) {
      throw new EntityNotFoundError('L1Tool', id);
    }
    if (candidate.status !== 'verified') fail('L1_TOOL_NOT_VERIFIED', 403,
      `L1 tool "${candidate.toolName}@${candidate.version}" is "${candidate.status}" and must be PM-verified before execution`);
    return descriptor(candidate);
  } else {

    if (commons) {
      const allL2 = commons.listL2Tools({ name: input.name });
      const candidateL2 = version ? allL2.find(t => t.version === version) : commons.resolveL2Tool(name) ?? allL2[0];
      if (candidateL2) {
        if (
          candidateL2.localPolicyState === 'revoked_global' ||
          candidateL2.localPolicyState === 'revoked_local'
        ) {
          fail('TOOL_VERSION_REVOKED', 403,
            `Tool "${candidateL2.name}@${candidateL2.version}" is revoked (${candidateL2.localPolicyState}) and cannot be invoked`);
        }
        if (!candidateL2.enabled) fail('TOOL_NOT_ENABLED_LOCALLY', 403,
          `Tool "${candidateL2.name}@${candidateL2.version}" is "${candidateL2.localPolicyState}" in local-policy.json; enable it locally before running`);
        return candidateL2;
      }
    }

  }
  throw new EntityNotFoundError('Tool', id);
}
