import { required, fields } from '../support.js';
import type { ResumeIntent, WaitGroup, WaitGroupStatus } from '@agora/protocol';
import type { StoredDependency } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input, type Patch } from './sql-store.js';

export abstract class DependenciesStore extends SqlStore {
  createWaitGroup(params: Input<WaitGroup,
    'taskId' | 'taskRevision' | 'originTurnId' | 'quorum' | 'deadlineAt',
    'waitGroupId' | 'originTurnEnded' | 'partialPolicy'>): WaitGroup {
    const now = this.clock.now();
    const waitGroupId = params.waitGroupId ?? `wg-${randomUUID().slice(0, 8)}`;
    this.insert('wait_groups', {
      waitGroupId, ...fields(params, 'taskId', 'taskRevision', 'originTurnId'), originTurnEnded: !!params.originTurnEnded,
      quorumMode: params.quorum.mode, quorumThreshold: params.quorum.threshold, deadlineAt: params.deadlineAt,
      pausedRemainingMs: null, partialPolicy: params.partialPolicy ?? 'fail', status: 'collecting',
      unreachableReason: null, createdAt: now, updatedAt: now,
    });
    this.appendEvent('wait_group.created', {
      waitGroupId,
      ...fields(params, 'taskId', 'taskRevision', 'originTurnId', 'quorum', 'deadlineAt'),
    });
    return this.getWaitGroup(waitGroupId)!;
  }

  getWaitGroup(waitGroupId: string): WaitGroup | null {
    return this.one('wait_groups', { waitGroupId });
  }

  listWaitGroups(filter?: { status?: WaitGroupStatus; taskId?: string; originTurnId?: string }): WaitGroup[] {
    return this.filtered('wait_groups', filter, ['status', 'taskId', 'originTurnId']);
  }

  updateWaitGroup(waitGroupId: string, patch: Patch<WaitGroup,
    'originTurnEnded' | 'status' | 'deadlineAt' | 'pausedRemainingMs' | 'unreachableReason'>): WaitGroup {
    const current = required(this.getWaitGroup(waitGroupId), 'WaitGroup', waitGroupId);
    this.patch('wait_groups', 'wait_group_id', waitGroupId, patch,
      ['originTurnEnded', 'status', 'deadlineAt', 'pausedRemainingMs', 'unreachableReason']);
    if (patch.status !== undefined && patch.status !== current.status) {
      this.appendEvent('wait_group.updated', {
        waitGroupId, taskId: current.taskId, status: patch.status,
        unreachableReason: patch.unreachableReason === undefined ? current.unreachableReason ?? null : patch.unreachableReason,
      });
    }
    return this.getWaitGroup(waitGroupId)!;
  }

  extendJoin(waitGroupId: string, count: number) {
    this.change("UPDATE wait_groups SET quorum_threshold=quorum_threshold+?, updated_at=? WHERE workspace_id=? AND wait_group_id=? AND status='collecting' AND quorum_mode='all' AND origin_turn_ended=0",
      count, this.clock.now(), this.workspaceId, waitGroupId);
    return this.getWaitGroup(waitGroupId)!;
  }

  createDependency(params: Input<StoredDependency,
    'waitGroupId' | 'requesterTaskId' | 'requesterAgentId' | 'handlerAgentId' | 'deadlineAt',
    'requestId' | 'targetTaskId' | 'summary'>): StoredDependency {
    const now = this.clock.now();
    const requestId = params.requestId ?? `req-${randomUUID().slice(0, 8)}`;
    this.insert('dependencies', {
      requestId, ...fields(params, 'waitGroupId', 'requesterTaskId', 'requesterAgentId', 'handlerAgentId'),
      targetTaskId: params.targetTaskId ?? null,
      summary: params.summary ?? null,
      stage: 'requested', deadlineAt: params.deadlineAt, createdAt: now, updatedAt: now,
    });
    this.appendEvent('dependency.created', {
      requestId,
      ...fields(params, 'waitGroupId', 'requesterTaskId', 'handlerAgentId'),
    });
    return this.getDependency(requestId)!;
  }

  getDependency(requestId: string): StoredDependency | null {
    return this.one('dependencies', { requestId });
  }

  listDependencies(filter?: { waitGroupId?: string; requesterTaskId?: string; targetTaskId?: string }): StoredDependency[] {
    return this.filtered('dependencies', filter, ['waitGroupId', 'requesterTaskId', 'targetTaskId']);
  }

  updateDependency(requestId: string, patch: Patch<StoredDependency,
    'targetTaskId' | 'stage'>): StoredDependency {
    const current = required(this.getDependency(requestId), 'Dependency', requestId);
    this.patch('dependencies', 'request_id', requestId, patch,
      ['targetTaskId', 'stage']);
    if (patch.stage !== undefined && patch.stage !== current.stage) {
      this.appendEvent('dependency.updated', {
        requestId, waitGroupId: current.waitGroupId, stage: patch.stage,
      });
    }
    return this.getDependency(requestId)!;
  }

  insertUniqueResumeIntent(params: Input<ResumeIntent,
    'taskId' | 'waitGroupId' | 'taskRevision'>): { readonly created: boolean; readonly intent: ResumeIntent } {
    const existing = this.getResumeIntentByTaskAndWaitGroup(params.taskId, params.waitGroupId);
    if (existing) {
      return { created: false, intent: existing };
    }
    const now = this.clock.now();
    const intentId = `ri-${randomUUID().slice(0, 8)}`;
    const event = { intentId, ...fields(params, 'taskId', 'waitGroupId', 'taskRevision') };
    this.insert('resume_intents', { ...event, status: 'queued', leaseOwner: null, createdAt: now, updatedAt: now });
    this.appendEvent('resume_intent.created', event);
    return { created: true, intent: this.getResumeIntent(intentId)! };
  }

  getResumeIntent(intentId: string): ResumeIntent | null {
    return this.one('resume_intents', { intentId });
  }

  getResumeIntentLeaseOwner(intentId: string): string | null {
    const row = this.db
      .prepare(`SELECT lease_owner FROM resume_intents WHERE workspace_id = ? AND intent_id = ?`)
      .get(this.workspaceId, intentId) as { lease_owner?: string | null } | undefined;
    return typeof row?.lease_owner === 'string' ? row.lease_owner : null;
  }

  getResumeIntentByTaskAndWaitGroup(taskId: string, waitGroupId: string): ResumeIntent | null {
    return this.one('resume_intents', { taskId, waitGroupId });
  }

  listResumeIntents(status?: 'queued' | 'claimed' | 'cancelled'): ResumeIntent[] {
    return this.select('resume_intents', status ? { status } : {}, 'created_at, rowid');
  }

  claimResumeIntent(
    intentId: string,
    leaseOwner: string,
    expected?: { readonly taskId?: string; readonly taskRevision?: number },
  ): boolean {
    const now = this.clock.now();
    let sql = `UPDATE resume_intents
         SET status = 'claimed', lease_owner = ?, updated_at = ?
         WHERE workspace_id = ? AND intent_id = ? AND status = 'queued'`;
    const args: Array<string | number> = [leaseOwner, now, this.workspaceId, intentId];
    if (expected?.taskId !== undefined) {
      sql += ` AND task_id = ?`;
      args.push(expected.taskId);
    }
    if (expected?.taskRevision !== undefined) {
      sql += ` AND task_revision = ?`;
      args.push(expected.taskRevision);
    }
    return this.change(sql, ...args);
  }

  cancelResumeIntent(intentId: string, expectedLeaseOwner?: string): boolean {
    const now = this.clock.now();
    if (expectedLeaseOwner !== undefined) {
      return this.change(
        `UPDATE resume_intents
         SET status = 'cancelled', lease_owner = NULL, updated_at = ?
         WHERE workspace_id = ? AND intent_id = ? AND status = 'claimed' AND lease_owner = ?`,
        now,
        this.workspaceId,
        intentId,
        expectedLeaseOwner,
      );
    }
    return this.change(`UPDATE resume_intents
      SET status = 'cancelled', updated_at = ?
      WHERE workspace_id = ? AND intent_id = ? AND status = 'queued'`,
      now, this.workspaceId, intentId);
  }

  requeueResumeIntent(intentId: string, expectedLeaseOwner?: string): boolean {
    const now = this.clock.now();
    const res =
      expectedLeaseOwner !== undefined
        ? this.change(
            `UPDATE resume_intents
             SET status = 'queued', lease_owner = NULL, updated_at = ?
             WHERE workspace_id = ? AND intent_id = ? AND status = 'claimed' AND lease_owner = ?`,
            now, this.workspaceId, intentId, expectedLeaseOwner,
          )
        : this.change(
            `UPDATE resume_intents
             SET status = 'queued', lease_owner = NULL, updated_at = ?
             WHERE workspace_id = ? AND intent_id = ? AND status = 'claimed'`,
            now, this.workspaceId, intentId,
          );
    return this.changed('resume_intent.requeued', { intentId }, res);
  }
}
