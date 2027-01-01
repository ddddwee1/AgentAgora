import { fields } from '../support.js';
import type { ActorKey, UserInputRecord } from '@agora/protocol';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input } from './sql-store.js';

export abstract class InteractionsStore extends SqlStore {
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
      ...(resolvedWaveId && this.getSetting<{mode:string}>('workPlan:'+resolvedWaveId)?.mode==='unattended' && {deferNotice:true}),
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
    }, 'created_at, rowid');
  }

  markUserInputsDelivered(inputIds: readonly string[], attemptId: string): void {
    if (inputIds.length === 0) return;
    const now = this.clock.now();
    const stmt = this.db.prepare(
      `UPDATE user_inputs SET delivered_attempt_id = ?, updated_at = ?
       WHERE workspace_id = ? AND input_id = ? AND status = 'answered' AND delivered_attempt_id IS NULL`,
    );
    for (const id of inputIds) stmt.run(attemptId, now, this.workspaceId, id);
  }

  clearUserInputsDeliveredForAttempt(attemptId: string): void {
    this.change(`UPDATE user_inputs SET delivered_attempt_id = NULL, updated_at = ?
      WHERE workspace_id = ? AND delivered_attempt_id = ?`, this.clock.now(), this.workspaceId, attemptId);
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
