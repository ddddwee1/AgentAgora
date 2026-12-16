import { fields } from '../support.js';
import type { ActorKey, ChannelMessage, ContractRecord } from '@agora/protocol';
import type { BoardItemRecord, InboxDeliveryRecord, InboxDeliveryStatus } from './records.js';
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

  getChannelMessage(messageId: string): ChannelMessage | null {
    return this.one('channel_messages', { messageId });
  }

  listChannelMessages(scopeId?: string, limit = 200, minSeq = 0): ChannelMessage[] {
    if (!scopeId) return this.select('channel_messages', {}, 'workspace_seq DESC', limit).reverse();
    const recent = this.select('channel_messages', { scopeId }, 'workspace_seq DESC', limit);
    return recent.filter(m => m.workspaceSeq >= minSeq).reverse();
  }

  enqueueInboxDelivery(params: {
    readonly messageId: string;
    readonly recipientAgentId: string;
    readonly generation: number;
    readonly scope: string;
    readonly body: string;
  }): InboxDeliveryRecord {
    const now = this.clock.now();
    this.insert('inbox_deliveries', {
      messageId: params.messageId,
      recipientAgentId: params.recipientAgentId,
      generation: params.generation,
      scope: params.scope,
      body: params.body,
      status: 'queued',
      turnLease: null,
      leaseAttemptId: null,
      outcomeNote: null,
      createdAt: now,
      updatedAt: now,
    });
    return this.getInboxDelivery(params.messageId, params.recipientAgentId)!;
  }

  getInboxDelivery(messageId: string, recipientAgentId: string): InboxDeliveryRecord | null {
    return this.one('inbox_deliveries', { messageId, recipientAgentId });
  }

  listInboxDeliveries(filter?: {
    readonly recipientAgentId?: string;
    readonly status?: InboxDeliveryStatus;
    readonly turnLease?: string;
    readonly leaseAttemptId?: string;
    readonly scope?: string;
    readonly generation?: number;
    readonly staleOnly?: boolean;
  }): InboxDeliveryRecord[] {
    const where: Record<string, string | number | null> = {};
    if (filter?.recipientAgentId) where.recipientAgentId = filter.recipientAgentId;
    if (filter?.status) where.status = filter.status;
    if (filter?.turnLease) where.turnLease = filter.turnLease;
    if (filter?.leaseAttemptId) where.leaseAttemptId = filter.leaseAttemptId;
    if (filter?.scope) where.scope = filter.scope;
    if (filter?.generation !== undefined) where.generation = filter.generation;
    const rows = this.select('inbox_deliveries', where, 'created_at, rowid');
    if (!filter?.staleOnly) return rows;
    return rows.filter((item) => {
      if (item.status !== 'queued' && item.status !== 'unknown') return false;
      const principal = this.lookupActivePrincipalGeneration(item.recipientAgentId);
      return !principal.active || principal.generation !== item.generation;
    });
  }

  /** Atomically leases queued inbox deliveries matching `(recipientAgentId, generation, scope)` (and Wave ownership for `pm-dm:*`) to `turnLease`. */
  leaseInboxDeliveries(params: {
    readonly recipientAgentId: string;
    readonly generation: number;
    readonly scopes: readonly string[];
    readonly turnLease: string;
    readonly leaseAttemptId: string;
    readonly waveId?: string;
    readonly waveProjectIds?: ReadonlySet<string>;
  }): InboxDeliveryRecord[] {
    const scopes = [...new Set(params.scopes.filter(Boolean))];
    if (!scopes.length) return [];
    return this.transaction(() => {
      const now = this.clock.now();
      const candidates = this.listInboxDeliveries({
        recipientAgentId: params.recipientAgentId,
        status: 'queued',
        generation: params.generation,
      }).filter((item) => {
        if (!scopes.includes(item.scope)) return false;
        if (item.scope.startsWith('pm-dm:')) {
          const suffix = item.scope.slice('pm-dm:'.length);
          const parts = suffix.split('__');
          if (
            parts.length !== 2 ||
            !parts[0] ||
            !parts[1] ||
            parts[0] === parts[1] ||
            [parts[0], parts[1]].sort().join('__') !== suffix
          ) {
            return false;
          }
          const channelMsg = this.getChannelMessage(item.messageId);
          const rawOrigin = channelMsg?.metadata?.originWaveId;
          const originWaveId = typeof rawOrigin === 'string' && rawOrigin.trim() ? rawOrigin.trim() : null;
          if (originWaveId !== null) {
            // Wave-bound pm-dm messages MUST ONLY be leased by the exact matching waveId (NEVER by a waveId-less direct call or another Wave).
            if (params.waveId === undefined || originWaveId !== params.waveId) return false;
          } else if (
            params.waveProjectIds &&
            !params.waveProjectIds.has(parts[0]) &&
            !params.waveProjectIds.has(parts[1])
          ) {
            return false;
          }
        }
        return true;
      });
      const leased: InboxDeliveryRecord[] = [];
      for (const item of candidates) {
        const updated = this.change(
          `UPDATE inbox_deliveries
           SET status = 'leased', turn_lease = ?, lease_attempt_id = ?, outcome_note = NULL, updated_at = ?
           WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ?
             AND generation = ? AND scope = ? AND status = 'queued'`,
          params.turnLease,
          params.leaseAttemptId,
          now,
          this.workspaceId,
          item.messageId,
          item.recipientAgentId,
          params.generation,
          item.scope,
        );
        if (updated) {
          leased.push(this.getInboxDelivery(item.messageId, item.recipientAgentId)!);
        }
      }
      return leased;
    });
  }

  /** Atomically leases one specific queued inbox delivery matching `(messageId, recipientAgentId, generation, scope)`. */
  leaseSpecificInboxDelivery(params: {
    readonly messageId: string;
    readonly recipientAgentId: string;
    readonly generation: number;
    readonly scope: string;
    readonly turnLease: string;
    readonly leaseAttemptId: string;
  }): InboxDeliveryRecord | null {
    const now = this.clock.now();
    const updated = this.change(
      `UPDATE inbox_deliveries
       SET status = 'leased', turn_lease = ?, lease_attempt_id = ?, outcome_note = NULL, updated_at = ?
       WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ?
         AND generation = ? AND scope = ? AND status = 'queued'`,
      params.turnLease,
      params.leaseAttemptId,
      now,
      this.workspaceId,
      params.messageId,
      params.recipientAgentId,
      params.generation,
      params.scope,
    );
    return updated ? this.getInboxDelivery(params.messageId, params.recipientAgentId) : null;
  }

  /** Promotes an in-flight steer lease (`steer-pending:<turnId>`) once provider receipt is known. */
  promoteInboxDeliveryLease(params: {
    readonly messageId: string;
    readonly recipientAgentId: string;
    readonly fromTurnLease: string;
    readonly toTurnLease: string;
    readonly nextStatus: 'leased' | 'confirmed' | 'unknown';
    readonly outcomeNote?: string | null;
  }): boolean {
    return this.change(
      `UPDATE inbox_deliveries
       SET status = ?, turn_lease = ?, outcome_note = ?, updated_at = ?
       WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ?
         AND status = 'leased' AND turn_lease = ?`,
      params.nextStatus,
      params.toTurnLease,
      params.outcomeNote ?? null,
      this.clock.now(),
      this.workspaceId,
      params.messageId,
      params.recipientAgentId,
      params.fromTurnLease,
    );
  }

  /** Confirms all inbox deliveries leased to `turnLease` strictly after confirmed turn completion. */
  confirmInboxLeases(turnLease: string, recipientAgentId?: string): number {
    const now = this.clock.now();
    if (recipientAgentId) {
      return Number(
        this.db
          .prepare(
            `UPDATE inbox_deliveries
             SET status = 'confirmed', outcome_note = NULL, updated_at = ?
             WHERE workspace_id = ? AND status = 'leased' AND turn_lease = ? AND recipient_agent_id = ?`,
          )
          .run(now, this.workspaceId, turnLease, recipientAgentId).changes,
      );
    }
    return Number(
      this.db
        .prepare(
          `UPDATE inbox_deliveries
           SET status = 'confirmed', outcome_note = NULL, updated_at = ?
           WHERE workspace_id = ? AND status = 'leased' AND turn_lease = ?`,
        )
        .run(now, this.workspaceId, turnLease).changes,
    );
  }

  private lookupActivePrincipalGeneration(agentId: string): { readonly active: boolean; readonly generation: number | null } {
    const row = this.db
      .prepare(`SELECT active, generation FROM principals WHERE workspace_id = ? AND agent_id = ?`)
      .get(this.workspaceId, agentId) as { active: number; generation: number } | undefined;
    if (!row) return { active: false, generation: null };
    return { active: Boolean(row.active), generation: Number(row.generation) };
  }

  /**
   * Generation-safe recovery helper for leased/unknown deliveries:
   * - If the recipient principal is still active at the exact matching generation, safely requeues to `queued`.
   * - If the recipient is inactive/missing or bumped to a newer generation, preserves/transitions to `unknown`
   *   (with explicit generation-mismatch note) so stale-generation messages are NEVER silently dead-lettered as `queued/oldGen`.
   */
  private requeueOrPreserveUnknownDeliveries(candidates: readonly InboxDeliveryRecord[]): number {
    if (!candidates.length) return 0;
    const now = this.clock.now();
    let requeued = 0;
    for (const item of candidates) {
      const principal = this.lookupActivePrincipalGeneration(item.recipientAgentId);
      if (principal.active && principal.generation === item.generation) {
        const updated = this.change(
          `UPDATE inbox_deliveries
           SET status = 'queued', turn_lease = NULL, lease_attempt_id = NULL, outcome_note = NULL, updated_at = ?
           WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ? AND status = ?`,
          now,
          this.workspaceId,
          item.messageId,
          item.recipientAgentId,
          item.status,
        );
        if (updated) requeued++;
      } else {
        const reason = !principal.active
          ? `Recipient "${item.recipientAgentId}" is inactive or missing; retained as unknown instead of requeueing at generation ${item.generation}`
          : `Recipient "${item.recipientAgentId}" generation changed (${item.generation} -> ${principal.generation}); retained as unknown for explicit inbox.reconcile`;
        this.change(
          `UPDATE inbox_deliveries
           SET status = 'unknown', outcome_note = ?, updated_at = ?
           WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ? AND status = ?`,
          reason,
          now,
          this.workspaceId,
          item.messageId,
          item.recipientAgentId,
          item.status,
        );
      }
    }
    return requeued;
  }

  /** Rolls leased inbox deliveries back to `queued` when dispatch failed/cancelled before external execution (generation-checked). */
  releaseInboxLeasesForTurn(
    turnLease: string,
    opts?: { readonly messageId?: string; readonly recipientAgentId?: string },
  ): number {
    return this.transaction(() => {
      const leased = this.listInboxDeliveries({
        status: 'leased',
        turnLease,
        ...(opts?.recipientAgentId ? { recipientAgentId: opts.recipientAgentId } : {}),
      }).filter((d) => !opts?.messageId || d.messageId === opts.messageId);
      return this.requeueOrPreserveUnknownDeliveries(leased);
    });
  }

  /** Marks leased inbox deliveries as `unknown` on crash or executionOutcomeUnknown without burning or losing them. */
  markInboxLeasesUnknown(
    turnLease: string,
    outcomeNote: string,
    opts?: { readonly messageId?: string; readonly recipientAgentId?: string },
  ): number {
    const now = this.clock.now();
    const clauses = ["workspace_id = ?", "status = 'leased'", "turn_lease = ?"];
    const args: Array<string | number> = [outcomeNote, now, this.workspaceId, turnLease];
    if (opts?.messageId) {
      clauses.push('message_id = ?');
      args.push(opts.messageId);
    }
    if (opts?.recipientAgentId) {
      clauses.push('recipient_agent_id = ?');
      args.push(opts.recipientAgentId);
    }
    return Number(
      this.db
        .prepare(
          `UPDATE inbox_deliveries
           SET status = 'unknown', outcome_note = ?, updated_at = ?
           WHERE ${clauses.join(' AND ')}`,
        )
        .run(...args).changes,
    );
  }

  /** Releases leased/unknown inbox deliveries bound to an attempt (generation-checked; mismatched generations stay `unknown`). */
  requeueInboxDeliveriesForAttempt(attemptId: string): number {
    return this.transaction(() => {
      const candidates = [
        ...this.listInboxDeliveries({ status: 'leased', leaseAttemptId: attemptId }),
        ...this.listInboxDeliveries({ status: 'unknown', leaseAttemptId: attemptId }),
      ];
      return this.requeueOrPreserveUnknownDeliveries(candidates);
    });
  }

  /** Marks leased inbox deliveries bound to an attempt as `unknown` (e.g. boot recovery of dispatched intent). */
  markInboxDeliveriesUnknownForAttempt(attemptId: string, outcomeNote: string): number {
    return Number(
      this.db
        .prepare(
          `UPDATE inbox_deliveries
           SET status = 'unknown', outcome_note = ?, updated_at = ?
           WHERE workspace_id = ? AND lease_attempt_id = ? AND status = 'leased'`,
        )
        .run(outcomeNote, this.clock.now(), this.workspaceId, attemptId).changes,
    );
  }

  /** Confirms leased/unknown inbox deliveries bound to an attempt (e.g. reconciliation `accept`), excluding unacknowledged `steer-pending:` leases. */
  confirmInboxDeliveriesForAttempt(attemptId: string): number {
    return Number(
      this.db
        .prepare(
          `UPDATE inbox_deliveries
           SET status = 'confirmed', outcome_note = NULL, updated_at = ?
           WHERE workspace_id = ? AND lease_attempt_id = ? AND status IN ('leased', 'unknown')
             AND (turn_lease IS NULL OR turn_lease NOT LIKE 'steer-pending:%')`,
        )
        .run(this.clock.now(), this.workspaceId, attemptId).changes,
    );
  }

  /** Operator recovery: requeues an `unknown` (or explicitly validated stale-generation `queued`) inbox delivery back to `queued` (never modifies `confirmed`). */
  requeueInboxDelivery(
    messageId: string,
    recipientAgentId: string,
    nextGeneration?: number,
    options?: { readonly allowStaleQueued?: boolean; readonly expectedGeneration?: number },
  ): InboxDeliveryRecord | null {
    const now = this.clock.now();
    const allowStaleQueued = Boolean(options?.allowStaleQueued && options?.expectedGeneration !== undefined);
    const whereClause = allowStaleQueued
      ? `WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ? AND status = 'queued' AND generation = ?`
      : `WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ? AND status = 'unknown'`;
    const whereArgs = allowStaleQueued
      ? [this.workspaceId, messageId, recipientAgentId, options!.expectedGeneration!]
      : [this.workspaceId, messageId, recipientAgentId];
    const updated =
      nextGeneration !== undefined
        ? this.change(
            `UPDATE inbox_deliveries
             SET status = 'queued', generation = ?, turn_lease = NULL, lease_attempt_id = NULL, outcome_note = NULL, updated_at = ?
             ${whereClause}`,
            nextGeneration,
            now,
            ...whereArgs,
          )
        : this.change(
            `UPDATE inbox_deliveries
             SET status = 'queued', turn_lease = NULL, lease_attempt_id = NULL, outcome_note = NULL, updated_at = ?
             ${whereClause}`,
            now,
            ...whereArgs,
          );
    return updated ? this.getInboxDelivery(messageId, recipientAgentId) : null;
  }

  /** Operator recovery: explicitly confirms an `unknown` (or explicitly validated stale-generation `queued`) inbox delivery as delivered. */
  confirmInboxDelivery(
    messageId: string,
    recipientAgentId: string,
    note?: string,
    options?: { readonly allowStaleQueued?: boolean; readonly expectedGeneration?: number },
  ): InboxDeliveryRecord | null {
    const allowStaleQueued = Boolean(options?.allowStaleQueued && options?.expectedGeneration !== undefined);
    const updated = allowStaleQueued
      ? this.change(
          `UPDATE inbox_deliveries
           SET status = 'confirmed', outcome_note = ?, updated_at = ?
           WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ? AND status = 'queued' AND generation = ?`,
          note ?? null,
          this.clock.now(),
          this.workspaceId,
          messageId,
          recipientAgentId,
          options!.expectedGeneration!,
        )
      : this.change(
          `UPDATE inbox_deliveries
           SET status = 'confirmed', outcome_note = ?, updated_at = ?
           WHERE workspace_id = ? AND message_id = ? AND recipient_agent_id = ? AND status = 'unknown'`,
          note ?? null,
          this.clock.now(),
          this.workspaceId,
          messageId,
          recipientAgentId,
        );
    return updated ? this.getInboxDelivery(messageId, recipientAgentId) : null;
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

  listBoardIndex(scopeId: string) {
    return this.db.prepare(`SELECT item_id AS itemId, revision, updated_at AS updatedAt,
        updated_by AS updatedBy, length(content_json) AS characters
      FROM board_items WHERE workspace_id = ? AND scope_id = ? ORDER BY updated_at DESC, item_id`)
      .all(this.workspaceId, scopeId);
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
