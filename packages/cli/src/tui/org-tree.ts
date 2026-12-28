import type { WorkspaceSnapshot } from '@agora/protocol';

export interface OrgTreeNode {
  readonly id: string;
  readonly agentId: string;
  readonly role: 'chief' | 'worker';
  readonly projectId: string | null;
  readonly temporary?: boolean;
  readonly label: string;
  readonly depth: number;
  readonly active: boolean;
  readonly resident: boolean;
  readonly running: boolean;
}

type Principal = WorkspaceSnapshot['principals'][number];

/** Chief, and below it the members that are still at work. */
export function orgTree(principals: Principal[], resident: Set<string>, running: Set<string>): OrgTreeNode[] {
  const node = ({ role, agentId, active, projectId, tenure }: Principal): OrgTreeNode => {
    const chief = role === 'chief';
    return { id: agentId, agentId, role, temporary: tenure === 'ephemeral', projectId: chief ? null : projectId, active,
      label: chief ? `Chief (${agentId})` : agentId, depth: chief ? 0 : 1,
      resident: resident.has(agentId), running: running.has(agentId) };
  };
  return [...principals.filter(p => p.role === 'chief'), ...principals.filter(p => p.role !== 'chief' && p.active)].map(node);
}
