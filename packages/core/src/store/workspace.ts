import { required } from '../support.js';
import { RemoteReceiptSchema, type ActorKey, type ProjectRecord, type ProjectStatus } from '@agora/protocol';
import type { PersistedSessionCheckpoint } from './records.js';
import { SqlStore, type Input } from './sql-store.js';

export abstract class WorkspaceStore extends SqlStore {
  // Persist before dispatch. An interrupted call stays indeterminate until the operator checks it.
  remoteReceipt(actorKey: ActorKey, input: unknown) {
    const { requestId, owner, digest, outcome } = RemoteReceiptSchema.parse(input);
    const commandId = 'remote:' + requestId;
    const key = { actorKey, commandId, commandType: 'remote.action', payload: { digest } };
    type Receipt = { owner: string; outcome?: { ok: boolean; message: string } };
    return this.transaction(() => {
      const entry = this.lookupIdempotentCommand<Receipt>(key);
      if (!entry.found) {
        if (outcome) throw new Error('未找到远程操作');
        this.recordIdempotentCommand({ actorKey, commandId, commandType: key.commandType,
          payloadHash: entry.payloadHash, response: { owner } });
        return { claimed: true };
      }
      if (outcome && !entry.result.outcome) {
        if (entry.result.owner !== owner) throw new Error('远程操作已由其他实例处理');
        this.updateIdempotentCommandResponse(actorKey, commandId, { owner, outcome });
      }
      return { claimed: false, outcome: entry.result.outcome ?? outcome };
    });
  }

  saveReorg<T extends { reorgId: string; phase: string; createdAt: number }>(record: T) {
    this.insert('org_reorgs', { ...record, record, updatedAt: this.clock.now() }, ['phase', 'record', 'updatedAt']);
  }

  reorgRecord<T>(id?: string): T | undefined {
    const row = id ? this.db.prepare('SELECT record_json FROM org_reorgs WHERE workspace_id=? AND reorg_id=?').get(this.workspaceId, id)
      : this.db.prepare('SELECT record_json FROM org_reorgs WHERE workspace_id=? ORDER BY rowid DESC LIMIT 1').get(this.workspaceId);
    return row ? JSON.parse(String(row.record_json)) as T : undefined;
  }

  clearProjectState(projectId: string) {
    const scope = 'project:' + projectId;
    const items = this.db.prepare('SELECT * FROM board_items WHERE workspace_id=? AND scope_id=?').all(this.workspaceId, scope);
    if (items.length) this.appendEvent('org.board_archived', { projectId, items });
    this.db.prepare('DELETE FROM board_items WHERE workspace_id=? AND scope_id=?').run(this.workspaceId, scope);
    this.setSetting('review.next:' + projectId, undefined);
  }

  contractOwner(id: string): { projectId: string | null; epoch: number | null } | undefined {
    const record = this.db.prepare('SELECT owner_project_id,owner_epoch FROM contract_owners WHERE workspace_id=? AND contract_id=?')
      .get(this.workspaceId, id);
    if (record) return { projectId: record.owner_project_id as string | null, epoch: record.owner_epoch as number | null };
    const latest = this.one('contracts', { contractId: id }, 'revision DESC');
    if (latest) return { projectId: latest.publisherProjectId, epoch: 1 };
  }

  transferContract(contractId: string, ownerProjectId: string | null, reorgId: string) {
    const ownerEpoch = ownerProjectId ? this.getProject(ownerProjectId)?.epoch : null;
    if (ownerProjectId && !ownerEpoch) throw new Error('未知的契约维护者');
    this.insert('contract_owners', { contractId, ownerProjectId, ownerEpoch, reorgId, transferredAt: this.clock.now() },
      ['ownerProjectId', 'ownerEpoch', 'reorgId', 'transferredAt']);
  }


  discardUnusedMain(): void {
    this.db.prepare("DELETE FROM agent_runtime_bindings WHERE workspace_id = ? AND agent_id = 'main/pm'").run(this.workspaceId);
    this.db.prepare("DELETE FROM principals WHERE workspace_id = ? AND agent_id = 'main/pm'").run(this.workspaceId);
    this.db.prepare("DELETE FROM projects WHERE workspace_id = ? AND project_id = 'main'").run(this.workspaceId);
  }

  clearSessionCheckpoint(hostSessionId: string, nativeSessionId?: string): void {
    const key = 'taskSessions:' + hostSessionId;
    const saved = nativeSessionId ? this.getSetting<PersistedSessionCheckpoint[]>(key) : undefined;
    this.setSetting(key, saved?.filter(s => s.nativeSessionId !== nativeSessionId));
    this.db.prepare('DELETE FROM session_checkpoints WHERE workspace_id = ? AND host_session_id = ? AND (? IS NULL OR native_session_id = ?)')
      .run(this.workspaceId, hostSessionId, nativeSessionId ?? null, nativeSessionId ?? null);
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
    const key = 'taskSessions:' + input.hostSessionId;
    // Save the displaced task, never an approval, setup or coordination session.
    const previous = this.getSessionCheckpoint(input.hostSessionId);
    if (previous?.lastTaskId?.startsWith('iso:v1:task_') && previous.lastTaskId !== input.lastTaskId) {
      const saved = this.getSetting<PersistedSessionCheckpoint[]>(key) ?? [];
      this.setSetting(key, [previous, ...saved.filter(s => s.lastTaskId !== previous.lastTaskId &&
        s.nativeSessionId !== previous.nativeSessionId)].slice(0, 8));
    }
    this.insert('session_checkpoints', { ...input, updatedAt: now }, [
      'agentId', 'engineKind', 'nativeSessionId', 'principalGeneration', 'lastTaskId', 'cwd', 'updatedAt',
    ]);
  }

  getSessionCheckpoint(hostSessionId: string, scope?: string): PersistedSessionCheckpoint | null {
    const current = this.one('session_checkpoints', { hostSessionId });
    if (!scope || current?.lastTaskId === scope) return current;
    if (!scope.startsWith('iso:v1:task_')) return null;
    return this.getSetting<PersistedSessionCheckpoint[]>('taskSessions:' + hostSessionId)
      ?.find(s => s.hostSessionId === hostSessionId && s.lastTaskId === scope && s.nativeSessionId !== current?.nativeSessionId) ?? null;
  }

  upsertProject(input: Input<ProjectRecord,
    'projectId' | 'name' | 'rootDir' | 'pmAgentId',
    'status' | 'epoch' | 'epochStartedSeq' | 'lineage' | 'focusPaths'>): ProjectRecord {
    const now = this.clock.now();
    const { projectId, name, rootDir, pmAgentId } = input;
    const old = this.getProject(projectId);
    const status = input.status ?? old?.status ?? 'active';
    const epoch = input.epoch ?? old?.epoch ?? 1;
    const epochStartedSeq = input.epochStartedSeq ?? old?.epochStartedSeq ?? 0;
    const focusPaths = input.focusPaths ?? old?.focusPaths ??
      this.getSetting<{projects: Record<string, {focusPaths?: string[]}>}>('config')?.projects?.[projectId]?.focusPaths ?? [];
    const lineage = input.lineage ?? old?.lineage ?? null;
    this.insert('projects', { projectId, name, rootDir, pmAgentId: pmAgentId ?? '', status, epoch, epochStartedSeq, focusPaths, lineage, createdAt: now, updatedAt: now },
      ['name', 'rootDir', 'pmAgentId', 'status', 'epoch', 'epochStartedSeq', 'focusPaths', 'lineage', 'updatedAt']);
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
