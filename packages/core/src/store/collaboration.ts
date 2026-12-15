import { fields } from '../support.js';
import type { ActorKey, ChannelMessage, ContractRecord } from '@agora/protocol';
import type { BoardItemRecord } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input } from './sql-store.js';

export abstract class CollaborationStore extends SqlStore {
  publishContract(params: Input<ContractRecord,
    'contractId' | 'publisherProjectId' | 'publishedByAgentId' | 'schemaPayload',
    'changelog'>): ContractRecord {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT COALESCE(MAX(revision), 0) AS rev FROM contracts WHERE workspace_id = ? AND contract_id = ?`,
        )
        .get(this.workspaceId, params.contractId) as { rev: number };
      const revision = Number(row.rev) + 1;
      const registered = this.db.prepare('SELECT owner_project_id,owner_epoch FROM contract_owners WHERE workspace_id=? AND contract_id=?')
        .get(this.workspaceId, params.contractId);
      const id = params.publisherProjectId;
      const project = this.one('projects', { projectId: id });
      if (registered ? registered.owner_project_id !== id || registered.owner_epoch !== project?.epoch :
          revision > 1 && this.getContract(params.contractId)?.publisherProjectId !== id)
        throw new Error('契约已停用或归其他项目维护');
      if (project?.status === 'archived') throw new Error('归档项目不能发布契约');
      const now = this.clock.now();
      this.insert('contracts', {
        contractId: params.contractId, revision, publisherProjectId: params.publisherProjectId,
        publishedByAgentId: params.publishedByAgentId, schemaPayload: params.schemaPayload,
        changelog: params.changelog ?? '', createdAt: now,
      });
      this.appendEvent('contract.published', {
        contractId: params.contractId,
        revision,
        publisherProjectId: params.publisherProjectId,
        publishedByAgentId: params.publishedByAgentId,
      });
      return this.getContract(params.contractId, revision)!;
    });
  }

  getContract(contractId: string, revision?: number): ContractRecord | null {
    return this.one('contracts', revision === undefined ? { contractId } : { contractId, revision }, 'revision DESC');
  }

  listContracts(contractId?: string): ContractRecord[] {
    return this.select('contracts', contractId ? { contractId } : {}, contractId ? 'revision' : 'created_at, rowid');
  }

  appendChannelMessage(params: Input<ChannelMessage,
    'scopeId' | 'fromActor' | 'body',
    'toActor' | 'metadata'>): ChannelMessage {
    return this.transaction(() => {
      const now = this.clock.now();
      const messageId = `msg-${randomUUID().slice(0, 8)}`;
      const { scopeId, fromActor, body } = params;
      const payload = { messageId, scopeId, fromActor, toActor: params.toActor ?? null, body, metadata: params.metadata ?? {} };
      const { workspaceSeq } = this.appendEvent('channel.message', payload);
      const message = { ...payload, workspaceId: this.workspaceId, workspaceSeq, createdAt: now };
      this.insert('channel_messages', message);
      return message;
    });
  }

  listChannelMessages(scopeId?: string, limit = 200, minSeq = 0): ChannelMessage[] {
    if (!scopeId) return this.select('channel_messages', {}, 'workspace_seq DESC', limit).reverse();
    const recent = this.select('channel_messages', { scopeId }, 'workspace_seq DESC', limit);
    return recent.filter(m => m.workspaceSeq >= minSeq).reverse();
  }

  upsertBoardItem(params: {
    readonly scopeId: string;
    readonly itemId: string;
    readonly content: Record<string, unknown>;
    readonly expectedRevision?: number;
    readonly updatedBy: ActorKey;
  }): { readonly ok: true; readonly record: BoardItemRecord } | { readonly ok: false; readonly actualRevision: number } {
    return this.transaction(() => {
      const existing = this.getBoardItem(params.scopeId, params.itemId);
      const actualRev = existing?.revision ?? 0;
      if (params.expectedRevision !== undefined && params.expectedRevision !== actualRev) {
        return { ok: false as const, actualRevision: actualRev };
      }
      const nextRev = actualRev + 1;
      const now = this.clock.now();
      this.insert('board_items', {
        ...fields(params, 'scopeId', 'itemId', 'content'), revision: nextRev,
        updatedBy: params.updatedBy, updatedAt: now,
      }, ['content', 'revision', 'updatedBy', 'updatedAt']);
      this.appendEvent('board.updated', {
        scopeId: params.scopeId,
        itemId: params.itemId,
        revision: nextRev,
        updatedBy: params.updatedBy,
      });
      return { ok: true as const, record: this.getBoardItem(params.scopeId, params.itemId)! };
    });
  }

  getBoardItem(scopeId: string, itemId: string): BoardItemRecord | null {
    return this.one('board_items', { scopeId, itemId });
  }

  listBoardItems(scopeId: string): BoardItemRecord[] {
    return this.select('board_items', { scopeId }, 'updated_at');
  }

  /** Returns the earliest pending deadline timestamp across approvals, user_inputs, and non-paused WaitGroups. */
  getNextDeadlineAt(): number | null {
    let earliest: number | null = null;
    const consider = (ts: number | null | undefined) => {
      if (ts === null || ts === undefined) return;
      if (earliest === null || ts < earliest) earliest = ts;
    };

    const aprRow = this.db
      .prepare(`SELECT MIN(expires_at) AS ts FROM approvals WHERE workspace_id = ? AND decision_state = 'pending' AND expires_at IS NOT NULL`)
      .get(this.workspaceId) as { ts: number | null } | undefined;
    consider(aprRow?.ts);

    const uiRow = this.db
      .prepare(`SELECT MIN(expires_at) AS ts FROM user_inputs WHERE workspace_id = ? AND status = 'pending' AND expires_at IS NOT NULL`)
      .get(this.workspaceId) as { ts: number | null } | undefined;
    consider(uiRow?.ts);

    const wgRow = this.db
      .prepare(
        `SELECT MIN(wg.deadline_at) AS ts
         FROM wait_groups wg
         LEFT JOIN tasks t ON t.workspace_id = wg.workspace_id AND t.task_id = wg.task_id
         WHERE wg.workspace_id = ? AND wg.status = 'collecting' AND wg.deadline_at IS NOT NULL
           AND (t.status IS NULL OR t.status != 'paused')`,
      )
      .get(this.workspaceId) as { ts: number | null } | undefined;
    consider(wgRow?.ts);

    return earliest;
  }
}
