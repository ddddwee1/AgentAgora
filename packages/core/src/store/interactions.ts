import { fields } from '../support.js';
import type {
  ActorKey, ApprovalDecision, ApprovalDecisionState, ApprovalDeliveryState, ApprovalRecord,
  UserInputRecord,
} from '@agora/protocol';
import { nativeAllowOptions } from '@agora/protocol';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input } from './sql-store.js';

export abstract class InteractionsStore extends SqlStore {
  createApproval(params: {
    readonly approvalId?: string;
    readonly targetKind: 'native_tool';
    readonly attemptId?: string | null;
    readonly hostSessionId?: string | null;
    readonly nativeRef?: ApprovalRecord['nativeRef'];
    readonly summary: string;
    readonly options?: unknown[];
    readonly expiresAt: number | null;
  }): ApprovalRecord {
    const now = this.clock.now();
    const approvalId = params.approvalId ?? `apr-${randomUUID().slice(0, 8)}`;
    this.insert('approvals', {
      approvalId, targetKind: params.targetKind, attemptId: params.attemptId ?? null,
      hostSessionId: params.hostSessionId ?? null,
      connectionInstanceId: params.nativeRef?.connectionInstanceId ?? null,
      connectionGeneration: params.nativeRef?.connectionGeneration ?? null,
      turnId: params.nativeRef?.turnId ?? null, nativeRequestId: params.nativeRef?.nativeRequestId,
      summary: params.summary, options: params.options ?? [],
      decisionState: 'pending', decision: null, decidedBy: null, deliveryState: 'not_sent',
      expiresAt: params.expiresAt, createdAt: now, updatedAt: now,
    });
    this.appendEvent('approval.requested', {
      approvalId,
      targetKind: params.targetKind,
      attemptId: params.attemptId ?? null,
      allowOptions: nativeAllowOptions(params.options ?? []),
      summary: params.summary,
      expiresAt: params.expiresAt,
    });
    return this.getApproval(approvalId)!;
  }

  getApproval(approvalId: string): (ApprovalRecord & { hostSessionId: string | null; options: unknown[] }) | null {
    return this.one('approvals', { approvalId });
  }

  listApprovals(filter?: {
    decisionState?: ApprovalDecisionState;
  }): Array<ApprovalRecord & { hostSessionId: string | null; options: unknown[] }> {
    return this.filtered('approvals', filter, ['decisionState']);
  }

  /** Only a confirmed option mismatch may restore a still-live, unsent request. */
  reopenUnsentApproval(approvalId: string): boolean {
    return this.transaction(() => {
      const row = this.getApproval(approvalId);
      if (!row || row.targetKind !== 'native_tool' || row.decisionState !== 'decided' || row.deliveryState !== 'not_sent') return false;
      this.db.prepare(`UPDATE approvals SET decision_state = 'pending', decision_json = NULL,
        decided_by = NULL, updated_at = ? WHERE workspace_id = ? AND approval_id = ?`)
        .run(this.clock.now(), this.workspaceId, approvalId);
      this.appendEvent('approval.requested', { approvalId, ...fields(row, 'targetKind', 'attemptId', 'summary', 'expiresAt'),
        allowOptions: nativeAllowOptions(row.options) });
      return true;
    });
  }

  /** Atomic first-win approval decision transition. */
  decideApprovalAtomic(
    approvalId: string,
    decisionState: Exclude<ApprovalDecisionState, 'pending'>,
    decision: ApprovalDecision | null,
    decidedBy: ActorKey | null,
  ): boolean {
    const now = this.clock.now();
    const res = this.change(`UPDATE approvals
      SET decision_state = ?, decision_json = ?, decided_by = ?, updated_at = ?
      WHERE workspace_id = ? AND approval_id = ? AND decision_state = 'pending'`,
      decisionState, decision !== null ? JSON.stringify(decision) : null, decidedBy, now, this.workspaceId,
      approvalId);
    return this.changed('approval.decided', { approvalId, decisionState, decision, decidedBy }, res);
  }

  /** Compare the previous delivery state atomically so late notifications cannot downgrade terminal evidence. */
  updateApprovalDeliveryState(approvalId: string, deliveryState: ApprovalDeliveryState): boolean {
    const allowedFrom: Record<ApprovalDeliveryState, readonly ApprovalDeliveryState[]> = {
      not_sent: [],
      sent_unconfirmed: ['not_sent'],
      closed_unknown: ['not_sent', 'sent_unconfirmed'],
      stale_rejected: ['not_sent', 'sent_unconfirmed', 'closed_unknown'],
      engine_confirmed: ['not_sent', 'sent_unconfirmed', 'closed_unknown'],
    };
    const validPredecessors = allowedFrom[deliveryState];
    if (validPredecessors.length === 0) return false;
    const placeholders = validPredecessors.map(() => '?').join(', ');
    const res = this.change(`UPDATE approvals
      SET delivery_state = ?, updated_at = ?
      WHERE workspace_id = ? AND approval_id = ? AND delivery_state IN (${placeholders})`,
      deliveryState, this.clock.now(), this.workspaceId, approvalId, ...validPredecessors);
    return this.changed('approval.delivery_updated', { approvalId, deliveryState }, res);
  }

  createUserInput(params: Input<UserInputRecord,
    'taskId' | 'attemptId' | 'hostSessionId' | 'nativeRef' | 'isBlocking' | 'questions' | 'expiresAt',
    'inputId' | 'waveId'>): UserInputRecord {
    const now = this.clock.now();
    const inputId = params.inputId ?? `ui-${randomUUID().slice(0, 8)}`;
    const resolvedWaveId = params.waveId ?? this.one('tasks', { taskId: params.taskId })?.waveId ?? null;
    this.insert('user_inputs', {
      inputId, waveId: resolvedWaveId, ...fields(params, 'taskId', 'attemptId', 'hostSessionId', 'isBlocking'),
      ...fields(params.nativeRef, 'connectionInstanceId', 'connectionGeneration', 'turnId', 'nativeRequestId'),
      questions: params.questions, status: 'pending', answers: null, answeredBy: null, consumed: 0,
      deliveredAttemptId: null, expiresAt: params.expiresAt, createdAt: now, updatedAt: now,
    });
    const firstQuestion =
      Array.isArray(params.questions) &&
      params.questions[0] &&
      typeof params.questions[0] === 'object' &&
      typeof (params.questions[0] as { question?: unknown }).question === 'string'
        ? (params.questions[0] as { question: string }).question
        : null;
    this.appendEvent('user_input.requested', {
      inputId,
      waveId: resolvedWaveId,
      ...fields(params, 'taskId', 'attemptId', 'isBlocking', 'questions'),
      ...(firstQuestion ? { summary: firstQuestion } : {}),
      expiresAt: params.expiresAt,
    });
    return this.getUserInput(inputId)!;
  }

  getUserInput(inputId: string): UserInputRecord | null {
    return this.one('user_inputs', { inputId });
  }

  listUserInputs(filter?: { taskId?: string; waveId?: string; status?: UserInputRecord['status'] }): UserInputRecord[] {
    return this.filtered('user_inputs', filter, ['taskId', 'waveId', 'status']);
  }

  listUndeliveredAnsweredUserInputs(filter: {
    readonly taskId?: string;
    readonly waveId?: string;
    readonly hostSessionId?: string;
  }): UserInputRecord[] {
    return this.select('user_inputs', {
      ...(filter.taskId && { taskId: filter.taskId }),
      ...(filter.waveId && { waveId: filter.waveId }),
      ...(filter.hostSessionId && { hostSessionId: filter.hostSessionId }),
      status: 'answered', deliveredAttemptId: null,
    }, 'created_at, rowid').filter(u=>!this.getSetting('disposedInput:'+u.inputId));
  }

  markUserInputsDelivered(inputIds: readonly string[], attemptId: string): void {
    if (inputIds.length === 0) return;
    const now = this.clock.now();
    const stmt = this.db.prepare(
      `UPDATE user_inputs SET delivered_attempt_id = ?, updated_at = ?
       WHERE workspace_id = ? AND input_id = ? AND status = 'answered' AND delivered_attempt_id IS NULL`,
    );
    const member=this.one('attempts',{attemptId})?.executorAgentId;
    const generation=member && this.one('principals',{agentId:member})?.generation;
    for (const id of inputIds) {
      const result=stmt.run(attemptId, now, this.workspaceId, id);
      if (result.changes && generation) this.setSetting('answerRecipient:'+id,{recipient:member,generation});
    }
  }

  private clearDelivery(field: 'input_id' | 'delivered_attempt_id', value: string) {
    this.change(`UPDATE user_inputs SET delivered_attempt_id = NULL, updated_at = ?
      WHERE workspace_id = ? AND ${field} = ?`, this.clock.now(), this.workspaceId, value);
  }

  clearUserInputDelivered(inputId: string): void {
    this.clearDelivery('input_id', inputId);
  }

  clearUserInputsDeliveredForAttempt(attemptId: string): void {
    this.clearDelivery('delivered_attempt_id', attemptId);
  }

  answerUserInputAtomic(inputId: string, answers: Record<string, string[]>, answeredBy: ActorKey): boolean {
    const now = this.clock.now();
    const res = this.change(`UPDATE user_inputs
      SET status = 'answered', answers_json = ?, answered_by = ?, updated_at = ?
      WHERE workspace_id = ? AND input_id = ? AND status = 'pending'`,
      JSON.stringify(answers), answeredBy, now, this.workspaceId, inputId);
    return this.changed('user_input.answered', { inputId, answeredBy }, res);
  }

  markUserInputConsumed(inputId: string): boolean {
    const res = this.change(`UPDATE user_inputs SET consumed = 1, updated_at = ?
      WHERE workspace_id = ? AND input_id = ? AND status = 'answered' AND consumed = 0`,
      this.clock.now(), this.workspaceId, inputId);
    return res;
  }

  expireOrCancelUserInput(inputId: string, status: 'expired' | 'cancelled'): boolean {
    const res = this.change(`UPDATE user_inputs SET status = ?, updated_at = ?
      WHERE workspace_id = ? AND input_id = ? AND status = 'pending'`,
      status, this.clock.now(), this.workspaceId, inputId);
    return this.changed(`user_input.${status}`, { inputId }, res);
  }
}
