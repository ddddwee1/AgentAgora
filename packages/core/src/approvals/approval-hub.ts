import { command } from '../store/command.js';
import { required, invalid, fields } from '../support.js';
import type {
  ActorKey, ApprovalDecision, ApprovalDeliveryState, ApprovalRecord, NativeApprovalRef, UserInputRecord,
} from '@agora/protocol';
import { nativeAllowOptions } from '@agora/protocol';
import type { ApprovalDeliveryResult } from '@agora/adapters';
import { type Clock, SystemClock } from '../clock.js';
import { AlreadyDecidedError } from '../errors.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export type DeliverApprovalFn = (
  hostSessionId: string,
  ref: NativeApprovalRef,
  decision: ApprovalDecision,
) => Promise<ApprovalDeliveryResult>;

export type DeliverUserInputFn = (
  hostSessionId: string,
  ref: NativeApprovalRef,
  answers: Record<string, string[]>,
) => Promise<ApprovalDeliveryResult>;

export type UserInputPolicy = 'in_turn' | 'suspend_for_new_attempt';

/** Keep first-writer decisions separate from adapter delivery. A suspended turn must end before a replacement can run. */
export class ApprovalHub {

  constructor(private readonly store: WorkspaceStateStore, private readonly clock: Clock = SystemClock) {}

  private deadline(timeout?: number | null) {
    return timeout == null ? null : this.clock.now() + timeout;
  }

  recordNativeToolApproval(params: {
    readonly attemptId: string;
    readonly hostSessionId: string;
    readonly nativeRef: NativeApprovalRef;
    readonly summary: string;
    readonly options?: unknown[];
    readonly timeoutMs?: number | null;
  }): ApprovalRecord {
    const expiresAt = this.deadline(params.timeoutMs);
    return this.store.createApproval({
      targetKind: 'native_tool',
      ...fields(params, 'attemptId', 'hostSessionId', 'nativeRef', 'summary'),
      options: params.options ?? [],
      expiresAt,
    });
  }

  recordAssetPromotionApproval(params: {
    readonly approvalId?: string;
    readonly assetRef: NonNullable<ApprovalRecord['assetRef']>;
    readonly summary: string;
    readonly timeoutMs?: number | null;
  }): ApprovalRecord {
    const expiresAt = this.deadline(params.timeoutMs);
    return this.store.createApproval({
      ...(params.approvalId ? { approvalId: params.approvalId } : {}),
      targetKind: 'asset_promotion',
      assetRef: params.assetRef,
      summary: params.summary,
      expiresAt,
    });
  }

  /** Persist the decision once, then deliver it to the owning connection. */
  async decideApproval(
    actorKey: ActorKey,
    commandId: string,
    input: { readonly approvalId: string; readonly decision: ApprovalDecision },
    deliverFn?: DeliverApprovalFn,
    beforeDecide?: (current: ApprovalRecord) => void,
  ): Promise<{
    readonly replayed: boolean;
    readonly approval: ApprovalRecord;
    readonly deliveryResult?: ApprovalDeliveryResult;
  }> {
    const decisionPhase = command(this.store, actorKey, commandId, 'approval.decide', input, () => {
      const current = required(this.store.getApproval(input.approvalId), 'Approval', input.approvalId);
      if (current.expiresAt !== null && this.clock.now() > current.expiresAt && current.decisionState === 'pending') {
        this.store.decideApprovalAtomic(current.approvalId, 'expired', null, null);
        throw new AlreadyDecidedError('Approval', current.approvalId, 'expired');
      }
      if (current.decisionState === 'pending' && beforeDecide) {
        beforeDecide(current);
      }
      if (current.targetKind === 'native_tool' && (input.decision === 'allow_session' || input.decision === 'allow_once')) {
        const choices = nativeAllowOptions(current.options);
        if (choices && !choices.includes(input.decision))
          invalid('UNMATCHED_APPROVAL_OPTION', '引擎未提供该授权选项，审批仍待处理。' + (choices.includes('allow_once') ? '请选择允许一次。' : ''));
      }
      // Validate explicit `{ optionId }` against declared options BEFORE locking decisionState='decided'!
      if (typeof input.decision === 'object' && input.decision !== null && current.options.length > 0) {
        const validIds = new Set(
          current.options
            .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null && 'id' in o)
            .map((o) => String(o.id)),
        );
        if (validIds.size > 0 && !validIds.has(input.decision.optionId)) invalid('UNMATCHED_APPROVAL_OPTION',
          `Option "${input.decision.optionId}" is not among valid options for approval "${current.approvalId}"`);
      }
      const won = this.store.decideApprovalAtomic(current.approvalId, 'decided', input.decision, actorKey);
      if (!won) {
        const latest = this.store.getApproval(current.approvalId)!;
        throw new AlreadyDecidedError('Approval', current.approvalId, latest.decisionState);
      }
      return fields(current, 'approvalId', 'targetKind', 'hostSessionId', 'nativeRef');
    });

    if (decisionPhase.replayed) {
      return {
        replayed: true,
        approval: this.store.getApproval(input.approvalId)!,
      };
    }

    let deliveryResult: ApprovalDeliveryResult | undefined;
    const { targetKind, hostSessionId, nativeRef } = decisionPhase.result;

    if (targetKind === 'native_tool' && deliverFn && hostSessionId && nativeRef) {
      try {
        deliveryResult = await deliverFn(hostSessionId, nativeRef, input.decision);
        const mappedState: ApprovalDeliveryState =
          deliveryResult === 'engine_confirmed'
            ? 'engine_confirmed'
            : deliveryResult === 'sent_unconfirmed'
              ? 'sent_unconfirmed'
              : deliveryResult === 'stale'
                ? 'stale_rejected'
                : 'not_sent';
        this.store.updateApprovalDeliveryState(input.approvalId, mappedState);
      } catch {
        this.store.updateApprovalDeliveryState(input.approvalId, 'closed_unknown');
      }
      // The adapter explicitly left the request open. Never retry an uncertain delivery.
      if (deliveryResult === 'unmatched_option' && this.store.reopenUnsentApproval(input.approvalId)) {
        invalid('UNMATCHED_APPROVAL_OPTION', '授权选项未被引擎接受，请重新选择。');
      }
    }

    return {
      replayed: false,
      approval: this.store.getApproval(input.approvalId)!,
      ...(deliveryResult ? { deliveryResult } : {}),
    };
  }

  /** Updates engine-side delivery confirmation when adapter emits `approval.resolved`. */
  recordNativeApprovalResolution(ref: NativeApprovalRef, deliveryState: ApprovalDeliveryState): void {
    const approvals = this.store.listApprovals();
    const matched = approvals.find(
      (a) =>
        a.nativeRef &&
        a.nativeRef.connectionInstanceId === ref.connectionInstanceId &&
        a.nativeRef.connectionGeneration === ref.connectionGeneration &&
        a.nativeRef.turnId === ref.turnId &&
        a.nativeRef.nativeRequestId === ref.nativeRequestId,
    );
    if (matched) {
      this.store.updateApprovalDeliveryState(matched.approvalId, deliveryState);
    }
  }

  /** Expire unattended approvals without granting permission or publishing assets. */
  async sweepExpiredApprovals(now = this.clock.now(), deliverFn?: DeliverApprovalFn): Promise<string[]> {
    const expiredIds: string[] = [];
    const pending = this.store.listApprovals({ decisionState: 'pending' });
    for (const apr of pending) {
      if (apr.expiresAt === null || apr.expiresAt > now) continue;
      const won = this.store.decideApprovalAtomic(apr.approvalId, 'expired', 'deny', null);
      if (!won) continue;
      expiredIds.push(apr.approvalId);
      if (apr.targetKind === 'native_tool' && deliverFn && apr.hostSessionId && apr.nativeRef) {
        try {
          const res = await deliverFn(apr.hostSessionId, apr.nativeRef, 'deny');
          this.store.updateApprovalDeliveryState(
            apr.approvalId,
            res === 'engine_confirmed' ? 'engine_confirmed' : res === 'sent_unconfirmed' ? 'sent_unconfirmed' : 'stale_rejected',
          );
        } catch {
          this.store.updateApprovalDeliveryState(apr.approvalId, 'closed_unknown');
        }
      }
    }
    return expiredIds;
  }

  /** Expire pending inputs without unblocking a task that still has a blocking question. */
  sweepExpiredUserInputs(now = this.clock.now()): string[] {
    return this.store.transaction(() => {
      const expiredIds: string[] = [];
      for (const rec of this.store.listUserInputs({ status: 'pending' })) {
        if (rec.expiresAt === null || rec.expiresAt > now) continue;
        if (!this.store.expireOrCancelUserInput(rec.inputId, 'expired')) continue;
        expiredIds.push(rec.inputId);
        if (rec.isBlocking) this.resolveHumanWait(rec.taskId, 'timed_out');
      }
      return expiredIds;
    });
  }

  private resolveHumanWait(taskId: string, next: 'ready' | 'timed_out') {
    const task = this.store.getTask(taskId);
    if (!task) return;
    const paused = task.status === 'paused';
    if ((paused ? task.prePauseStatus : task.status) !== 'awaiting_human') return;
    if ((paused || next === 'timed_out') && this.store.listUserInputs({ taskId, status: 'pending' }).some(u => u.isBlocking)) return;
    this.store.updateTask(taskId, paused ? { prePauseStatus: next } : { status: next });
  }

  recordUserInputRequest(params: {
    readonly waveId?: string | null;
    readonly taskId: string;
    readonly attemptId: string;
    readonly hostSessionId: string;
    readonly nativeRef: NativeApprovalRef;
    readonly isBlocking: boolean;
    readonly questions: unknown[];
    readonly timeoutMs?: number | null;
  }): UserInputRecord {
    const expiresAt = this.deadline(params.timeoutMs);
    return this.store.createUserInput({
      ...params,
      expiresAt,
    });
  }

  /** Deliver in-turn or buffer for the next attempt. Never send an answer to a turn being suspended. */
  async submitUserInputAnswer(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly inputId: string;
      readonly answers: Record<string, string[]>;
    },
    options: {
      readonly policy: UserInputPolicy;
      readonly isOriginTurnStillRunning: (attemptId: string) => boolean;
      readonly deliverInTurn?: DeliverUserInputFn;
    },
  ): Promise<{
    readonly replayed: boolean;
    readonly record: UserInputRecord;
    readonly action:
      | 'delivered_in_turn'
      | 'delivery_stale'
      | 'buffered_until_origin_turn_ends'
      | 'trigger_single_resume'
      | 'already_consumed';
  }> {
    const saved = command(this.store, actorKey, commandId, 'user_input.answer', input, () => {
      const rec = required(this.store.getUserInput(input.inputId), 'UserInput', input.inputId);
      if (rec.expiresAt !== null && this.clock.now() > rec.expiresAt && rec.status === 'pending') {
        this.store.expireOrCancelUserInput(rec.inputId, 'expired');
        throw new AlreadyDecidedError('UserInput', rec.inputId, 'expired');
      }
      const won = this.store.answerUserInputAtomic(rec.inputId, input.answers, actorKey);
      if (!won) {
        const latest = this.store.getUserInput(rec.inputId)!;
        throw new AlreadyDecidedError('UserInput', rec.inputId, latest.status);
      }
      return this.store.getUserInput(rec.inputId)!;
    });

    const receipt = <A extends string>(action: A) => ({
      replayed: saved.replayed, record: this.store.getUserInput(input.inputId)!, action,
    });
    if (saved.replayed) return receipt('already_consumed');
    const { inputId, taskId, attemptId, hostSessionId, nativeRef } = saved.result;
    const live = options.isOriginTurnStillRunning(attemptId);
    const deliver = options.policy === 'in_turn' ? options.deliverInTurn : undefined;
    if (live && !deliver) return receipt('buffered_until_origin_turn_ends');
    if (!this.store.markUserInputConsumed(inputId)) return receipt('already_consumed');
    if (!live) {
      this.resolveHumanWait(taskId, 'ready');
      return receipt('trigger_single_resume');
    }

    // Mark before awaiting the adapter. Roll back only this answer, preserving earlier deliveries.
    this.store.markUserInputsDelivered([inputId], attemptId);
    let result: ApprovalDeliveryResult;
    try {
      result = await deliver!(hostSessionId, nativeRef, input.answers);
    } catch (error) {
      this.store.clearUserInputDelivered(inputId);
      throw error;
    }
    if (result === 'stale') this.store.clearUserInputDelivered(inputId);
    return receipt(result === 'stale' ? 'delivery_stale' : 'delivered_in_turn');
  }

  /** After confirmed turn end, consume a buffered answer once or enter the human wait state. */
  onOriginTurnConfirmedEnded(
    taskId: string,
    attemptId: string,
  ): { readonly action: 'none' | 'enter_awaiting_human' | 'consume_buffered_answer_and_resume'; readonly inputId?: string } {
    return this.store.transaction(() => {
      const inputs = this.store.listUserInputs({ taskId }).filter((u) => u.attemptId === attemptId && u.isBlocking);
      if (inputs.length === 0) return { action: 'none' as const };
      const latest = inputs.at(-1)!;

      if (latest.status === 'answered' && !latest.consumed) {
        const consumed = this.store.markUserInputConsumed(latest.inputId);
        if (consumed) {
          const task = this.store.getTask(taskId);
          if (task && (task.status === 'running' || task.status === 'awaiting_human')) {
            this.store.updateTask(taskId, { status: 'ready' });
          }
          return { action: 'consume_buffered_answer_and_resume' as const, inputId: latest.inputId };
        }
        return { action: 'none' as const };
      }

      if (latest.status === 'pending') {
        const task = this.store.getTask(taskId);
        if (task && task.status === 'running') {
          this.store.updateTask(taskId, { status: 'awaiting_human' });
        }
        return { action: 'enter_awaiting_human' as const, inputId: latest.inputId };
      }

      return { action: 'none' as const };
    });
  }
}
