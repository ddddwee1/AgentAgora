import { required, fields } from '../support.js';
import type { ResumeIntent, WaitGroup, WaitGroupStatus } from '@agora/protocol';
import type { StoredDependency, StoredTask } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input, type Patch } from './sql-store.js';

export type ReportReader = StoredTask | { chiefId: string };
export type PreviousDelivery = { taskId:string; evidenceRef:string };

export abstract class DependenciesStore extends SqlStore {
  // One coherent read per dispatch gate, including dependencies adopted in prior turns.
  // A changed attempt can invalidate even a result omitted from the warm prompt.
  targetVersions(input: { requesterTaskId?: string; waitGroupId?: string; targetTaskId?: string }) {
    const ids = input.targetTaskId ? 'SELECT ? AS id' :
      `SELECT DISTINCT target_task_id AS id FROM dependencies
       WHERE workspace_id=? AND stage='adopted' AND target_task_id IS NOT NULL AND
       (requester_task_id=? OR wait_group_id=?)`;
    const args = input.targetTaskId ? [input.targetTaskId] :
      [this.workspaceId,input.requesterTaskId ?? null,input.waitGroupId ?? null];
    return this.versions(ids,args);
  }

  // A task number in history grants no access by itself. A direct assignment
  // is proved by its parent or the durable receipt of a Chief chat assignment.
  readableVersions(reader: ReportReader, ref?: string, currentOnly=false) {
    const task='taskId' in reader ? reader : undefined;
    const agentId='chiefId' in reader ? reader.chiefId : reader.assignee;
    const principal=this.one('principals',{agentId});
    const chief=!currentOnly && principal?.role==='chief' && principal.active ? agentId : null;
    const wave=task?.waveId ?? null;
    const own=!currentOnly && !principal?.ownerWaveId && (task || chief) ? agentId : null;
    const previous=task && !currentOnly ? this.getSetting<PreviousDelivery>('previousDelivery:'+task.taskId) : undefined;
    const rows=this.versions(`SELECT t.task_id AS id FROM tasks t WHERE t.workspace_id=? AND t.status='succeeded'
        AND (? IS NULL OR t.task_id=(SELECT task_id FROM artifacts WHERE workspace_id=t.workspace_id AND artifact_id=?))
        AND (((t.wave_id=? OR t.assignee=? OR (t.task_id=? AND t.assignee=?)
              OR (? IS NOT NULL AND (
                EXISTS (SELECT 1 FROM tasks owner WHERE owner.workspace_id=t.workspace_id
                  AND owner.wave_id=t.wave_id AND owner.task_id=json_extract(t.helper_json,'$.parent')
                  AND owner.assignee=?)
                OR t.task_id IN (SELECT ids.value FROM idempotency_keys k, json_each(k.response_json,'$.taskIds') ids
                  WHERE k.workspace_id=? AND k.actor_key=? AND k.command_type='collaborate.start'))))
              AND NOT EXISTS (SELECT 1 FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='consult:' || t.task_id))
          OR (t.wave_id=? AND json_extract(t.helper_json,'$.parent')=?
              AND EXISTS (SELECT 1 FROM dependencies WHERE workspace_id=t.workspace_id
                AND requester_task_id=? AND target_task_id=t.task_id AND stage='adopted')))`,
      [this.workspaceId,ref ?? null,ref ?? null,wave,own,previous?.taskId??null,agentId,
        chief,chief,this.workspaceId,chief && 'agent:'+chief,wave,task?.taskId??null,task?.taskId??null]);
    // A continuation grants its worker one exact artifact, never a replacement
    // report or the rest of the previous goal.
    return previous ? rows.filter(r=>r.id!==previous.taskId || r.artifact===previous.evidenceRef) : rows;
  }

  private versions(ids: string, args: (string | number | null)[]) {
    return this.db.prepare(`WITH targets AS (${ids})
      SELECT x.id, t.assignee AS author, t.status, t.revision, t.wave_id AS wave,
        json_extract(t.helper_json,'$.action') AS action, t.repo_write AS repo_write, a.artifact_id AS artifact, a.version_ref AS version,
        a.verdict,
        (SELECT value FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='assessment:' || a.attempt_id) AS assessment,
        EXISTS(SELECT 1 FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='localPass:' || a.attempt_id AND value='true') AS local_passed,
        p.task_revision AS produced, p.status AS attempt,
        EXISTS(SELECT 1 FROM execution_intents WHERE workspace_id=t.workspace_id AND task_id=x.id
          AND status='needs_reconciliation') AS reconciling
      FROM targets x LEFT JOIN tasks t ON t.workspace_id=? AND t.task_id=x.id
      LEFT JOIN artifacts a ON a.rowid=(SELECT rowid FROM artifacts
        WHERE workspace_id=t.workspace_id AND task_id=x.id ORDER BY created_at DESC, rowid DESC LIMIT 1)
      LEFT JOIN attempts p ON p.workspace_id=t.workspace_id AND p.task_id=x.id AND p.attempt_id=a.attempt_id
      ORDER BY a.rowid,x.id`).all(...args,this.workspaceId);
  }

  createWaitGroup(params: Input<WaitGroup,
    'taskId' | 'taskRevision' | 'originTurnId' | 'quorum',
    'waitGroupId' | 'originTurnEnded'>): WaitGroup {
    const now = this.clock.now();
    const waitGroupId = params.waitGroupId ?? `wg-${randomUUID().slice(0, 8)}`;
    this.insert('wait_groups', {
      waitGroupId, ...fields(params, 'taskId', 'taskRevision', 'originTurnId'), originTurnEnded: !!params.originTurnEnded,
      quorumMode: params.quorum.mode, quorumThreshold: params.quorum.threshold,
      status: 'collecting',
      unreachableReason: null, createdAt: now, updatedAt: now,
    });
    this.appendEvent('wait_group.created', {
      waitGroupId,
      ...fields(params, 'taskId', 'taskRevision', 'originTurnId', 'quorum'),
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
    'originTurnEnded' | 'status' | 'unreachableReason'>): WaitGroup {
    const current = required(this.getWaitGroup(waitGroupId), 'WaitGroup', waitGroupId);
    this.patch('wait_groups', 'wait_group_id', waitGroupId, patch,
      ['originTurnEnded', 'status', 'unreachableReason']);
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
    'waitGroupId' | 'requesterTaskId' | 'requesterAgentId' | 'handlerAgentId',
    'requestId' | 'targetTaskId' | 'summary'>): StoredDependency {
    const now = this.clock.now();
    const requestId = params.requestId ?? `req-${randomUUID().slice(0, 8)}`;
    this.insert('dependencies', {
      requestId, ...fields(params, 'waitGroupId', 'requesterTaskId', 'requesterAgentId', 'handlerAgentId'),
      targetTaskId: params.targetTaskId ?? null,
      summary: params.summary ?? null,
      stage: 'requested', createdAt: now, updatedAt: now,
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
    'targetTaskId' | 'stage' | 'handlerAgentId'>): StoredDependency {
    const current = required(this.getDependency(requestId), 'Dependency', requestId);
    this.patch('dependencies', 'request_id', requestId, patch,
      ['targetTaskId', 'stage','handlerAgentId']);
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
