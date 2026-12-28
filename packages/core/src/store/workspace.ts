import { required } from '../support.js';
import { RemoteReceiptSchema, type ActorKey, type ProjectRecord } from '@agora/protocol';
import type { PersistedSessionCheckpoint } from './records.js';
import { SqlStore, type Input } from './sql-store.js';

export abstract class WorkspaceStore extends SqlStore {
  // Persist before dispatch. An interrupted call stays indeterminate until the operator checks it.
  remoteReceipt(actorKey: ActorKey, input: unknown) {
    const { requestId, owner, digest, outcome } = RemoteReceiptSchema.parse(input);
    const commandId = 'remote:' + requestId;
    const key = { actorKey, commandId, commandType: 'remote.action', payload: { digest } };
    type Receipt = { owner: string; outcome?: { ok: boolean; message: string; refused?: boolean } };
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
    // Save the displaced task, never a conversation.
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

  upsertProject(input: Input<ProjectRecord, 'projectId' | 'name' | 'rootDir', 'epoch'>): ProjectRecord {
    const now = this.clock.now();
    const { projectId, name, rootDir } = input;
    const epoch = input.epoch ?? this.getProject(projectId)?.epoch ?? 1;
    this.insert('projects', { projectId, name, rootDir, epoch, createdAt: now, updatedAt: now }, ['name', 'rootDir', 'epoch', 'updatedAt']);
    return this.getProject(projectId)!;
  }

  getProject(projectId: string): ProjectRecord | null {
    return this.one('projects', { projectId });
  }

  /** The directory that this workspace works in. */
  get project(): ProjectRecord {
    return required(this.select('projects', {}, 'created_at', 1)[0], 'Project', this.workspaceId);
  }
}
