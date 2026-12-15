import type { WorkspaceSnapshot } from '@agora/protocol';

export interface OrgTreeNode {
  readonly id: string;
  readonly agentId: string;
  readonly role: 'chief' | 'pm' | 'worker';
  readonly projectId: string | null;
  readonly label: string;
  readonly depth: number;
  readonly active: boolean;
  readonly resident: boolean;
  readonly running: boolean;
}


type Principal = WorkspaceSnapshot['principals'][number];

export function orgTree(principals: Principal[], resident: Set<string>, running: Set<string>) {
  const nodes: OrgTreeNode[] = [];
  const append = ({ role, agentId, active, projectId }: Principal) => {
    const chief = role === 'chief';
    nodes.push({
      id: agentId, agentId, role, projectId: chief ? null : projectId, active,
      label: chief ? `Chief (${agentId})` : role === 'pm' ? `[${projectId}] PM ${agentId}` : agentId,
      depth: chief ? 0 : role === 'pm' ? 1 : 2,
      resident: resident.has(agentId), running: running.has(agentId),
    });
  };
  const projects = new Map<string, { pm: Principal[]; worker: Principal[] }>();
  for (const p of principals) {
    if (p.role === 'chief') append(p);
    else if (p.projectId) {
      const group = projects.get(p.projectId) ?? { pm: [], worker: [] };
      group[p.role].push(p);
      projects.set(p.projectId, group);
    }
  }
  for (const id of [...projects.keys()].sort()) {
    const group = projects.get(id)!;
    group.pm.forEach(append);
    group.worker.forEach(append);
  }
  return nodes;
}
