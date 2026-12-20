import { modelFailure } from '../org/models.js';
import { recordProgress } from './progress.js';
import type {
  AgentPrincipal, AgoraEvent, PersistentWorkspaceEvent, TransientStreamDelta, UserInputRecord,
} from '@agora/protocol';
import { ApprovalHub, type UserInputPolicy } from '../approvals/approval-hub.js';
import type { Clock } from '../clock.js';
import { TurnScheduler } from '../scheduler/turn-scheduler.js';
import { WorkspaceStateStore } from '../store/state-store.js';
import type { BoundSessionRecord } from './sessions.js';

export interface OrchestratorSubscriber {
  readonly onPersistentEvent?: (event: PersistentWorkspaceEvent) => void;
  readonly onTransientDelta?: (delta: TransientStreamDelta) => void;
}

export function formatHumanAnswersSuffix(inputs: readonly UserInputRecord[]): string {
  if (inputs.length === 0) return '';
  const payload = inputs.map((u) => ({
    inputId: u.inputId,
    questions: u.questions,
    answers: u.answers ?? {},
  }));
  return ` | human_answers: ${JSON.stringify(payload)}`;
}

interface TurnServices {
  readonly store: WorkspaceStateStore;
  readonly clock: Clock;
  readonly scheduler: TurnScheduler;
  readonly approvalHub: ApprovalHub;
}

// This is a task-scoped protocol line, never a guess from the wording of a reply.
export const completionLine = (id: string) => '[[agora:done:' + id + ']]';

interface Turn {
  principal: AgentPrincipal;
  bound: BoundSessionRecord;
  turnId: string;
  attemptId: string;
  waveId?: string;
  startedAt: number;
  task?: { taskId: string; pool: 'execution' | 'interaction' };
}

export function cancelled(hostSessionId: string, turnId: string, clock: Clock): AgoraEvent {
  return { type: 'turn.cancelled', hostSessionId, turnId, reason: 'cancelled_before_dispatch',
    cancelRequested: true, executionOutcomeUnknown: false, timestamp: clock.now() };
}

// Only adapter-generated notices are safe to surface in history and on Remote.
// RPC exceptions and subprocess stderr can contain credentials or local paths.
export function turnFailure(event: AgoraEvent) {
  if (event.type !== 'turn.failed' || event.executionOutcomeUnknown) return;
  if (event.code === 'AGY_INVALID_ARGUMENT' || event.code === 'AGY_INCOMPLETE') return event.message;
}

export function turnRecord(bound: BoundSessionRecord, turnId: string, workspaceId: string, startedAt: number) {
  const { connectionInstanceId, connectionGeneration, nativeSessionId } = bound.openResult;
  return { turnId, workspaceId, hostSessionId: bound.hostSessionId, connectionInstanceId,
    connectionGeneration, nativeSessionId, startedAt };
}

// Both execution pools share event handling. The caller owns the transaction
// that commits the terminal record together with its task or coordination side effects.
export async function consumeTurn(services: TurnServices, stream: AsyncIterable<AgoraEvent>, turn: Turn,
  subscribers: Set<OrchestratorSubscriber>, policy: UserInputPolicy,
  approve: (event: Extract<AgoraEvent, { type: 'approval.requested' }>) => Promise<void>) {
  const { store, scheduler, approvalHub, clock } = services;
  const { task, turnId, principal, attemptId, bound, startedAt } = turn;
  const { agentId, role } = principal;
  const { hostSessionId, provider } = bound;
  const { workspaceId, daemonEpoch } = store;
  const record = turnRecord(bound, turnId, workspaceId, startedAt);
  const ids = task ? { taskId: task.taskId, attemptId } : {};
  const context = { ...ids, turnId, agentId };
  const execution = task ? { ...context, pool: task.pool } : context;
  let terminal: AgoraEvent | undefined;
  let lastMessage: string | undefined;
  const marker = task && completionLine(task.taskId);
  let confirmed = false;
  let tail = '';
  function reply(raw: string) {
    if (!marker) return raw;
    const trimmed = raw.trimEnd();
    const tagged = trimmed === marker || trimmed.endsWith('\n' + marker);
    const text = tagged ? trimmed.slice(0,-marker.length).trimEnd() : raw;
    confirmed = tagged && !!text.trim();
    return text;
  }
  for await (const ev of stream) {
    // A separate final message can supply a missing terminal body, but prose
    // preceding another tool call or a new message is only progress.
    if (ev.type === 'tool.started' || ev.type === 'tool.completed' || ev.type === 'message.delta') {
      lastMessage = undefined;
      confirmed = false;
    }
    if (ev.type === 'message.delta' || ev.type === 'thinking.delta' || ev.type === 'tool.progress') {
      let chunk = ev.type === 'tool.progress' ? ev.outputDelta : ev.delta;
      if (marker && ev.type === 'message.delta') {
        // Buffer only a possible protocol suffix, even when split across tokens.
        const joined = tail + chunk;
        const split = joined.lastIndexOf('\n') + 1;
        const last = joined.slice(split);
        tail = last.startsWith('[') && marker.startsWith(last.trimEnd()) ? last : '';
        chunk = tail ? joined.slice(0,split) : joined;
        if (!chunk) continue;
      }
      const delta = {
        daemonEpoch, workspaceId, hostSessionId, turnId, deltaType: ev.type, timestamp: ev.timestamp,
        delta: chunk,
        ...(ev.type === 'tool.progress' ? { toolCallId: ev.toolCallId } : {}),
      };
      for (const sub of subscribers) sub.onTransientDelta?.(task ? delta : { ...delta });
    } else if (ev.type === 'turn.started') {
      store.upsertTurnRecord({ ...record, nativeTurnOrRpcId: ev.nativeTurnOrRpcId ?? null, terminalStatus: 'running', endedAt: null });
      store.appendEvent('turn.started', { ...execution, role, scheduler: scheduler.getStatusSnapshot(store) });
    } else if (ev.type === 'approval.requested') {
      await approve(ev);
    } else if (ev.type === 'approval.resolved') {
      approvalHub.recordNativeApprovalResolution(ev.ref, ev.deliveryState);
      const pending = store.listApprovals({ decisionState: 'pending' }).some(a => a.hostSessionId === hostSessionId);
      scheduler.touchResidentSession(hostSessionId, { hasPendingApproval: pending });
    } else if (ev.type === 'user_input.requested') {
      approvalHub.recordUserInputRequest({
        waveId: turn.waveId ?? null, taskId: task?.taskId ?? attemptId, attemptId, hostSessionId,
        nativeRef: ev.ref, isBlocking: ev.isBlocking, questions: ev.questions, timeoutMs: ev.autoResolutionMs ?? null,
      });
      if (ev.isBlocking && policy === 'suspend_for_new_attempt') void provider.cancelTurn(hostSessionId, turnId);
    } else if (ev.type === 'message.final') {
      tail = '';
      lastMessage = reply(ev.text);
      if (lastMessage) store.appendEvent('turn.message_final', { ...context, text: lastMessage });
    } else if (ev.type === 'tool.completed') {
      const { toolCallId, toolName, status } = ev;
      store.appendEvent('turn.tool_completed', { ...context, toolCallId, toolName, status });
    } else if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
      if ('finalText' in ev && ev.finalText?.trim()) {
        terminal = {...ev, finalText:reply(ev.finalText)};
      } else terminal = ev;
    }
  }
  const finalEv = terminal ?? {
    type: 'turn.failed' as const, hostSessionId, turnId, code: 'STREAM_ENDED_WITHOUT_TERMINAL',
    message: (task ? 'Adapter event' : 'Coordination adapter') + ' stream ended without emitting a terminal event',
    retriable: false, executionOutcomeUnknown: true, timestamp: clock.now(),
  };
  const outcomeUnknown = (finalEv.type === 'turn.failed' || finalEv.type === 'turn.cancelled') && finalEv.executionOutcomeUnknown === true;
  const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
  function persist() {
    if (outcomeUnknown) store.markInboxLeasesUnknown(turnId,'Turn finished with executionOutcomeUnknown');
    else if (finalEv.type==='turn.completed') store.confirmInboxLeases(turnId);
    else if (issue) store.releaseInboxLeasesForTurn(turnId);
    else store.markInboxLeasesUnknown(turnId,'Turn terminated without confirmed completion ('+finalEv.type+')');

    recordProgress(store, task?.taskId, bound.binding.engineKind, clock.now() - startedAt,
      'usage' in finalEv ? finalEv.usage : undefined);
    const terminalStatus = outcomeUnknown ? 'unknown' : finalEv.type === 'turn.completed' ? 'completed'
      : finalEv.type === 'turn.cancelled' ? 'cancelled' : 'failed';
    store.upsertTurnRecord({ ...record, terminalStatus, endedAt: clock.now(),
      ...('usage' in finalEv && finalEv.usage ? { usage: finalEv.usage } : {}) });
    const turnError = turnFailure(finalEv);
    if (finalEv.type === 'turn.failed' && finalEv.code === 'AGY_INVALID_ARGUMENT' && !outcomeUnknown) {
      // Never resume a rejected provider context, even after a daemon restart.
      store.clearSessionCheckpoint(hostSessionId, record.nativeSessionId);
    }
    if (task && turnError) store.setSetting('turnError:' + task.taskId, turnError);
    store.appendEvent('turn.terminal', { ...execution, terminalType: finalEv.type, ...(turnError && { turnError }),
      ...(lastMessage && 'finalText' in finalEv && lastMessage === finalEv.finalText ? { mirrorsMessage: true } : {}),
      finalText: 'finalText' in finalEv ? finalEv.finalText ?? '' : '', outcomeUnknown });
  }
  return { finalEv, outcomeUnknown, issue, persist, lastMessage, confirmed };
}
