import type { WorkspaceSnapshot } from '@agora/protocol';

export interface OrgTreeNode {
  readonly id: string;
  readonly agentId: string;
  readonly role: 'chief' | 'pm' | 'worker';
  readonly projectId: string | null;
  readonly temporary?: boolean;
  readonly epoch?: number;
  readonly label: string;
  readonly depth: number;
  readonly active: boolean;
  readonly resident: boolean;
  readonly running: boolean;
}


type Principal = WorkspaceSnapshot['principals'][number];

export function orgTree(principals: Principal[], resident: Set<string>, running: Set<string>) {
  const nodes: OrgTreeNode[] = [];
  const append = ({ role, agentId, active, projectId, tenure, projectEpoch }: Principal, direct = false) => {
    const chief = role === 'chief';
    nodes.push({
      id: agentId, agentId, role, temporary: tenure === 'ephemeral', epoch: projectEpoch, projectId: chief ? null : projectId, active,
      label: chief ? `Chief (${agentId})` : role === 'pm' ? `[${projectId}] PM ${agentId}` : agentId,
      depth: chief ? 0 : role === 'pm' || direct ? 1 : 2,
      resident: resident.has(agentId), running: running.has(agentId),
    });
  };
  const projects = new Map<string, { pm: Principal[]; worker: Principal[] }>();
  for (const p of principals) {
    if (!p.active && p.role === 'worker') continue;
    if (p.role === 'chief') append(p);
    else if (p.projectId) {
      const group = projects.get(p.projectId) ?? { pm: [], worker: [] };
      group[p.role].push(p);
      projects.set(p.projectId, group);
    }
  }
  for (const id of [...projects.keys()].sort()) {
    const group = projects.get(id)!;
    group.pm.forEach(p => append(p));
    group.worker.forEach(p => append(p, !group.pm.length));
  }
  return nodes;
}
