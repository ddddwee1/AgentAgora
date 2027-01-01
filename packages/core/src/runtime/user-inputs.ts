import type { ActorKey, NativeApprovalRef, UserInputRecord } from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { AlreadyDecidedError } from '../errors.js';
import { command } from '../store/command.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { required } from '../support.js';
import { answerDeferral } from './acceptance.js';
import { answerResolution } from './resolution.js';

/** The questions of members to the user. A turn that is suspended for an answer must end before another one can run. */
export class UserInputs {
  constructor(private readonly store: WorkspaceStateStore, private readonly clock: Clock = SystemClock) {}

  /** Expires pending questions without unblocking a task that still has a blocking one. */
  sweepExpired(now = this.clock.now()): string[] {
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
    const status = next === 'ready' && this.store.listWaitGroups({ taskId, status:'collecting' })
      .some(g=>g.taskRevision === task.revision && g.originTurnEnded) ? 'waiting_dependency' : next;
    this.store.updateTask(taskId, paused ? { prePauseStatus: status } : { status });
  }

  record(params: {
    readonly waveId?: string | null;
    readonly taskId: string;
    readonly attemptId: string;
    readonly hostSessionId: string;
    readonly nativeRef: NativeApprovalRef;
    readonly isBlocking: boolean;
    readonly questions: unknown[];
    readonly timeoutMs?: number | null;
  }): UserInputRecord {
    return this.store.createUserInput({ ...params, expiresAt: params.timeoutMs == null ? null : this.clock.now() + params.timeoutMs });
  }

  /** Saves an answer for the next attempt. The turn that asked is being ended and never gets it. */
  answer(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly inputId: string;
      readonly answers: Record<string, string[]>;
    },
    isOriginTurnStillRunning: (attemptId: string) => boolean,
  ): {
    readonly replayed: boolean;
    readonly record: UserInputRecord;
    readonly action: 'buffered_until_origin_turn_ends' | 'trigger_single_resume' | 'already_consumed';
  } {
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
      answerDeferral(this.store,rec.inputId,actorKey,input.answers);
      answerResolution(this.store,rec.inputId,actorKey,input.answers);
      return this.store.getUserInput(rec.inputId)!;
    });

    const receipt = <A extends string>(action: A) => ({
      replayed: saved.replayed, record: this.store.getUserInput(input.inputId)!, action,
    });
    if (saved.replayed) return receipt('already_consumed');
    const { inputId, taskId, attemptId } = saved.result;
    if (isOriginTurnStillRunning(attemptId)) return receipt('buffered_until_origin_turn_ends');
    if (!this.store.markUserInputConsumed(inputId)) return receipt('already_consumed');
    this.resolveHumanWait(taskId, 'ready');
    return receipt('trigger_single_resume');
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
