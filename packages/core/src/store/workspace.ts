import { required } from '../support.js';
import type { ProjectRecord, ProjectStatus } from '@agora/protocol';
import type { PersistedSessionCheckpoint } from './records.js';
import { SqlStore, type Input } from './sql-store.js';

export abstract class WorkspaceStore extends SqlStore {
  discardUnusedMain(): void {
    this.db.prepare("DELETE FROM agent_runtime_bindings WHERE workspace_id = ? AND agent_id = 'main/pm'").run(this.workspaceId);
    this.db.prepare("DELETE FROM principals WHERE workspace_id = ? AND agent_id = 'main/pm'").run(this.workspaceId);
    this.db.prepare("DELETE FROM projects WHERE workspace_id = ? AND project_id = 'main'").run(this.workspaceId);
  }

  clearSessionCheckpoint(hostSessionId: string): void {
    this.db.prepare('DELETE FROM session_checkpoints WHERE workspace_id = ? AND host_session_id = ?')
      .run(this.workspaceId, hostSessionId);
  }

  upsertAgentRuntimeBinding(agentId: string, binding: Record<string, unknown>): void {
    const now = this.clock.now();
    this.insert('agent_runtime_bindings', {
      agentId, binding, updatedAt: now,
    }, ['binding', 'updatedAt']);
  }

  listAgentRuntimeBindings(): Array<{ readonly agentId: string; readonly binding: Record<string, unknown> }> {
    const rows = this.db
      .prepare(`SELECT agent_id, binding_json FROM agent_runtime_bindings WHERE workspace_id = ? ORDER BY agent_id ASC`)
      .all(this.workspaceId) as Array<{ agent_id: string; binding_json: string }>;
    return rows.map((r) => ({
      agentId: r.agent_id,
      binding: JSON.parse(r.binding_json) as Record<string, unknown>,
    }));
  }

  upsertSessionCheckpoint(input: Input<PersistedSessionCheckpoint,
    'hostSessionId' | 'agentId' | 'engineKind' | 'nativeSessionId' | 'principalGeneration' | 'lastTaskId',
    'cwd'>): void {
    const now = this.clock.now();
    this.insert('session_checkpoints', { ...input, updatedAt: now }, [
      'agentId', 'engineKind', 'nativeSessionId', 'principalGeneration', 'lastTaskId', 'cwd', 'updatedAt',
    ]);
  }

  getSessionCheckpoint(hostSessionId: string): PersistedSessionCheckpoint | null {
    return this.one('session_checkpoints', { hostSessionId });
  }

  upsertProject(input: Input<ProjectRecord,
    'projectId' | 'name' | 'rootDir' | 'pmAgentId',
    'status'>): ProjectRecord {
    const now = this.clock.now();
    const { projectId, name, rootDir, pmAgentId } = input;
    const status = input.status ?? this.getProject(projectId)?.status ?? 'active';
    this.insert('projects', { projectId, name, rootDir, pmAgentId, status, createdAt: now, updatedAt: now },
      ['name', 'rootDir', 'pmAgentId', 'status', 'updatedAt']);
    return this.getProject(projectId)!;
  }

  getProject(projectId: string): ProjectRecord | null {
    return this.one('projects', { projectId });
  }

  listProjects(status?: ProjectStatus): ProjectRecord[] {
    return this.select('projects', status ? { status } : {}, 'created_at');
  }

  updateProjectStatus(projectId: string, status: ProjectStatus): ProjectRecord {
    required(this.getProject(projectId), 'Project', projectId);
    const now = this.clock.now();
    this.db
      .prepare(`UPDATE projects SET status = ?, updated_at = ? WHERE workspace_id = ? AND project_id = ?`)
      .run(status, now, this.workspaceId, projectId);
    return this.getProject(projectId)!;
  }
}
