import { required, fields } from '../support.js';
import type { AgentPrincipal } from '@agora/protocol';
import { SqlStore } from './sql-store.js';

export abstract class IdentityStore extends SqlStore {
  /** Allocates a persisted monotonic connectionGeneration per hostSessionId across Daemon restarts. */
  allocateConnectionGeneration(hostSessionId: string): number {
    return this.nextGeneration('session_generations', hostSessionId);
  }

  upsertPrincipal(principal: AgentPrincipal, active = true): void {
    this.insert('principals', {
      ...fields(principal, 'agentId', 'role', 'projectId', 'generation', 'allowedScopes', 'fileScope'), active: active ? 1 : 0,
      tenure: principal.tenure ?? 'persistent', ownerWaveId: principal.ownerWaveId ?? null,
      projectEpoch: principal.projectEpoch ?? 1,
    }, ['role', 'projectId', 'generation', 'allowedScopes', 'fileScope', 'active', 'tenure', 'ownerWaveId', 'projectEpoch'], principal);
  }

  getPrincipal(agentId: string): (AgentPrincipal & { active: boolean }) | null {
    return this.one('principals', { agentId });
  }

  listPrincipals(): Array<AgentPrincipal & { active: boolean }> {
    return this.select('principals', {}, 'agent_id');
  }

  bumpPrincipalGeneration(agentId: string): number {
    return this.transaction(() => {
      const existing = required(this.getPrincipal(agentId), 'Principal', agentId);
      const nextGen = existing.generation + 1;
      this.db
        .prepare(`UPDATE principals SET generation = ? WHERE workspace_id = ? AND agent_id = ?`)
        .run(nextGen, this.workspaceId, agentId);
      this.appendEvent('principal.generation_bumped', { agentId, generation: nextGen });
      return nextGen;
    });
  }
}
