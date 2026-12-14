import type {
  ActorKey,
  ApprovalDecision,
  ApprovalDeliveryState,
  ApprovalRecord,
  NativeApprovalRef,
  UserInputRecord,
} from '@agora/protocol';
import { nativeAllowOptions } from '@agora/protocol';
import type { ApprovalDeliveryResult } from '@agora/adapters';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError, AlreadyDecidedError, EntityNotFoundError } from '../errors.js';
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

/**
 * ApprovalHub — Implements Rev 2.2 / Rev 2.3 P0-4 & Rule C1:
 *  - Atomic first-win multi-terminal approval decisions (same commandId replays receipt; second terminal gets 409)
 *  - Separated `decisionState` vs `deliveryState` (`sent_unconfirmed`, `engine_confirmed`, `closed_unknown`, `stale_rejected`)
 *  - Unmatched ACP option handling (never locks decision as delivered when engine option doesn't match)
 *  - `awaiting_human` strictly decoupled from native execution (Rule C1):
 *      - Non-blocking `user_input` records without releasing slots
 *      - Blocking `user_input` under suspend policy NEVER launches a duplicate attempt before origin turn confirms ended
 *        AND NEVER delivers to a dying turn if user answers early; answer is consumed EXACTLY ONCE
 *  - Unattended / deadline expiry sweeps for all 3 categories (native_tool fail-closed deny, user_input awaiting_human, asset_promotion no-publish)
 */
export class ApprovalHub {
  private readonly store: WorkspaceStateStore;
  private readonly clock: Clock;

  constructor(store: WorkspaceStateStore, clock: Clock = SystemClock) {
    this.store = store;
    this.clock = clock;
  }

  recordNativeToolApproval(params: {
    readonly attemptId: string;
    readonly hostSessionId: string;
    readonly nativeRef: NativeApprovalRef;
    readonly summary: string;
    readonly options?: unknown[];
    readonly timeoutMs?: number | null;
  }): ApprovalRecord {
    const expiresAt =
      params.timeoutMs !== undefined && params.timeoutMs !== null ? this.clock.now() + params.timeoutMs : null;
    return this.store.createApproval({
      targetKind: 'native_tool',
      attemptId: params.attemptId,
      hostSessionId: params.hostSessionId,
      nativeRef: params.nativeRef,
      summary: params.summary,
      options: params.options ?? [],
      expiresAt,
    });
  }

  recordAssetPromotionApproval(params: {
    readonly assetRef: NonNullable<ApprovalRecord['assetRef']>;
    readonly summary: string;
    readonly timeoutMs?: number | null;
  }): ApprovalRecord {
    const expiresAt =
      params.timeoutMs !== undefined && params.timeoutMs !== null ? this.clock.now() + params.timeoutMs : null;
    return this.store.createApproval({
      targetKind: 'asset_promotion',
      assetRef: params.assetRef,
      summary: params.summary,
      expiresAt,
    });
  }

  /**
   * Multi-terminal first-win approval decision with strict idempotency.
   * For `native_tool`, delivers via `deliverFn` and persists exact `deliveryState`.
   */
  async decideApproval(
    actorKey: ActorKey,
    commandId: string,
    input: { readonly approvalId: string; readonly decision: ApprovalDecision },
    deliverFn?: DeliverApprovalFn,
  ): Promise<{
    readonly replayed: boolean;
    readonly approval: ApprovalRecord;
    readonly deliveryResult?: ApprovalDeliveryResult;
  }> {
    const decisionPhase = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'approval.decide',
      payload: input,
      handler: () => {
        const current = this.store.getApproval(input.approvalId);
        if (!current) throw new EntityNotFoundError('Approval', input.approvalId);
        if (current.expiresAt !== null && this.clock.now() > current.expiresAt && current.decisionState === 'pending') {
          this.store.decideApprovalAtomic(current.approvalId, 'expired', null, null);
          throw new AlreadyDecidedError('Approval', current.approvalId, 'expired');
        }
        if (current.targetKind === 'native_tool' && (input.decision === 'allow_session' || input.decision === 'allow_once')) {
          const choices = nativeAllowOptions(current.options);
          if (choices && !choices.includes(input.decision)) {
            throw new AgoraCoreError('UNMATCHED_APPROVAL_OPTION', 400,
              '引擎未提供该授权选项，审批仍待处理。' + (choices.includes('allow_once') ? '请选择允许一次。' : ''));
          }
        }
        // Validate explicit `{ optionId }` against declared options BEFORE locking decisionState='decided'!
        if (typeof input.decision === 'object' && input.decision !== null && current.options.length > 0) {
          const validIds = new Set(
            current.options
              .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null && 'id' in o)
              .map((o) => String(o.id)),
          );
          if (validIds.size > 0 && !validIds.has(input.decision.optionId)) {
            throw new AgoraCoreError(
              'UNMATCHED_APPROVAL_OPTION',
              400,
              `Option "${input.decision.optionId}" is not among valid options for approval "${current.approvalId}"`,
            );
          }
        }
        const won = this.store.decideApprovalAtomic(current.approvalId, 'decided', input.decision, actorKey);
        if (!won) {
          const latest = this.store.getApproval(current.approvalId)!;
          throw new AlreadyDecidedError('Approval', current.approvalId, latest.decisionState);
        }
        return {
          approvalId: current.approvalId,
          targetKind: current.targetKind,
          hostSessionId: current.hostSessionId,
          nativeRef: current.nativeRef,
        };
      },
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
        throw new AgoraCoreError('UNMATCHED_APPROVAL_OPTION', 400, '授权选项未被引擎接受，请重新选择。');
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

  /**
   * Unattended / timeout sweep across all pending approvals (Rev 2.3 §7.2 table):
   *  - `native_tool`: fail-closed deny to engine + mark `expired`
   *  - `asset_promotion`: mark `expired`, never publish candidate snapshot
   */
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

  /**
   * Unattended / timeout sweep across pending `user_input` records (Rev 2.3 §7.2):
   * marks overdue pending requests `expired` so late answers are deterministically rejected,
   * and transitions blocked `awaiting_human` tasks with no remaining pending input to `timed_out`
   * so they never dead-end in `exitCode=2` with an empty `pendingHumanInputs` list.
   */
  sweepExpiredUserInputs(now = this.clock.now()): string[] {
    return this.store.transaction(() => {
      const expiredIds: string[] = [];
      for (const rec of this.store.listUserInputs({ status: 'pending' })) {
        if (rec.expiresAt === null || rec.expiresAt > now) continue;
        if (this.store.expireOrCancelUserInput(rec.inputId, 'expired')) {
          expiredIds.push(rec.inputId);
          if (rec.isBlocking) {
            const task = this.store.getTask(rec.taskId);
            if (
              task &&
              (task.status === 'awaiting_human' ||
                (task.status === 'paused' && task.prePauseStatus === 'awaiting_human'))
            ) {
              const otherPending = this.store
                .listUserInputs({ taskId: rec.taskId, status: 'pending' })
                .some((u) => u.isBlocking);
              if (!otherPending) {
                if (task.status === 'awaiting_human') {
                  this.store.updateTask(task.taskId, { status: 'timed_out' });
                } else {
                  this.store.updateTask(task.taskId, { prePauseStatus: 'timed_out' });
                }
              }
            }
          }
        }
      }
      return expiredIds;
    });
  }

  // ---- User Input & Rule C1 (`awaiting_human` decoupled from native execution) ----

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
    const expiresAt =
      params.timeoutMs !== undefined && params.timeoutMs !== null ? this.clock.now() + params.timeoutMs : null;
    return this.store.createUserInput({
      ...params,
      expiresAt,
    });
  }

  /**
   * Submits human answer to a pending `user_input` request under strict Rule C1 single-path semantics:
   *  - If policy is `in_turn` and origin attempt is still running -> delivers in-turn and marks `consumed = true`.
   *  - If policy is `suspend_for_new_attempt` and origin attempt is still running -> ONLY persists answer (`consumed = false`)
   *    without replying to dying turn or starting a duplicate attempt!
   *  - If origin attempt has ALREADY confirmed ended -> atomically consumes answer ONCE (`trigger_single_resume`).
   */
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
    const saved = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'user_input.answer',
      payload: input,
      handler: () => {
        const rec = this.store.getUserInput(input.inputId);
        if (!rec) throw new EntityNotFoundError('UserInput', input.inputId);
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
      },
    });

    if (saved.replayed) {
      return {
        replayed: true,
        record: this.store.getUserInput(input.inputId)!,
        action: 'already_consumed',
      };
    }

    const rec = saved.result;
    const stillRunning = options.isOriginTurnStillRunning(rec.attemptId);

    if (stillRunning) {
      if (options.policy === 'in_turn' && options.deliverInTurn) {
        const consumed = this.store.markUserInputConsumed(rec.inputId);
        if (consumed) {
          // Mark ONLY this input delivered before awaiting deliverInTurn (prevents race with immediate rework),
          // and roll back ONLY this single input if delivery fails or is stale (never wiping earlier confirmed answers)!
          this.store.markUserInputsDelivered([rec.inputId], rec.attemptId);
          let deliveryRes: ApprovalDeliveryResult;
          try {
            deliveryRes = await options.deliverInTurn(rec.hostSessionId, rec.nativeRef, input.answers);
          } catch (error) {
            this.store.clearUserInputDelivered(rec.inputId);
            throw error;
          }
          if (deliveryRes === 'stale') {
            this.store.clearUserInputDelivered(rec.inputId);
            return {
              replayed: false,
              record: this.store.getUserInput(rec.inputId)!,
              action: 'delivery_stale',
            };
          }
          return {
            replayed: false,
            record: this.store.getUserInput(rec.inputId)!,
            action: 'delivered_in_turn',
          };
        }
        return { replayed: false, record: this.store.getUserInput(rec.inputId)!, action: 'already_consumed' };
      }
      // Rule C1: under suspend policy, NEVER reply to the dying turn and NEVER launch a second turn early!
      return {
        replayed: false,
        record: this.store.getUserInput(rec.inputId)!,
        action: 'buffered_until_origin_turn_ends',
      };
    }

    // Origin turn has already confirmed ended -> consume ONCE and trigger single resume!
    const consumed = this.store.markUserInputConsumed(rec.inputId);
    if (consumed) {
      const task = this.store.getTask(rec.taskId);
      if (task) {
        if (task.status === 'awaiting_human') {
          this.store.updateTask(task.taskId, { status: 'ready' });
        } else if (task.status === 'paused' && task.prePauseStatus === 'awaiting_human') {
          const otherPending = this.store
            .listUserInputs({ taskId: task.taskId, status: 'pending' })
            .some((u) => u.isBlocking);
          if (!otherPending) {
            this.store.updateTask(task.taskId, { prePauseStatus: 'ready' });
          }
        }
      }
      return {
        replayed: false,
        record: this.store.getUserInput(rec.inputId)!,
        action: 'trigger_single_resume',
      };
    }

    return {
      replayed: false,
      record: this.store.getUserInput(rec.inputId)!,
      action: 'already_consumed',
    };
  }

  /**
   * Rule C1 hook invoked ONLY AFTER an attempt's native turn has confirmed ended and released slots/locks.
   * Handles both arrival orders identically:
   *  - Answer arrived BEFORE turn ended -> consumes answer ONCE now and triggers single resume.
   *  - Turn ended BEFORE answer arrived -> marks task `awaiting_human`.
   */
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
