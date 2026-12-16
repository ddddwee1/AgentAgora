import type { AgoraEvent, ApprovalDecision, NativeApprovalRef, NativeRequestId } from '@agora/protocol';
import type {
  ApprovalDeliveryResult,
  CancelTurnResult,
  OpenSessionInput,
  OpenSessionResult,
  StartTurnInput,
  SteerTurnResult,
} from '../contract.js';
import { evaluateIsolationCapabilities, type VerifiedReadIsolation } from '../isolation.js';
import { makeApprovalRef, requestKey, toErrorMessage } from '../protocol-utils.js';
import { type BaseActiveTurn, BaseSessionProvider, type BaseSessionState } from '../session-provider-base.js';

export type ScriptedTurnHandler = (ctx: {
  readonly hostSessionId: string;
  readonly nativeSessionId: string;
  readonly connectionInstanceId: string;
  readonly connectionGeneration: number;
  readonly turnId: string;
  readonly prompt: string;
  readonly emit: (event: AgoraEvent) => void;
  readonly waitForApproval: (requestId: NativeRequestId, summary: string) => Promise<ApprovalDecision | 'cancelled'>;
  readonly isCancelled: () => boolean;
  readonly steeredInputs: readonly string[];
}) => Promise<void>;

export interface ScriptedMockAdapterOptions {
  readonly emulates?: 'codex-app-server' | 'agy-acp';
  readonly verifiedReadIsolation?: VerifiedReadIsolation;
  readonly onTurn: ScriptedTurnHandler;
}

interface MockActiveTurn extends BaseActiveTurn {
  terminalEmitted: boolean;
  readonly steeredInputs: string[];
  readonly pendingApprovals: Map<string, (decision: ApprovalDecision | 'cancelled') => void>;
  readonly settledPromise: Promise<void>;
}

interface MockSession extends BaseSessionState<MockActiveTurn> {}

const isTerminalEvent = (ev: AgoraEvent) =>
  ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed';

/**
 * Deterministic test-only adapter implementing AgentSessionProvider (`kind: 'scripted-mock'`).
 * Enforces identical session turn exclusivity, pre-abort guard, cross-process ref validation,
 * and single-terminal-event invariants as production adapters.
 */
export class ScriptedMockAdapter extends BaseSessionProvider<MockSession, MockActiveTurn> {
  readonly kind = 'scripted-mock' as const;
  private nextSessionSeq = 1;

  constructor(private readonly options: ScriptedMockAdapterOptions) {
    super();
  }

  protected async openSessionUnlocked(input: OpenSessionInput): Promise<OpenSessionResult> {
    if (this.sessions.has(input.hostSessionId)) await this.closeSessionUnlocked(input.hostSessionId);

    const { connectionGeneration, connectionInstanceId } = this.allocateConnection(input);
    const capabilities = evaluateIsolationCapabilities({
      engineKind: this.kind,
      engineVersion: `mock-1.0.0(${this.options.emulates ?? 'generic'})`,
      cwd: input.cwd,
      requestedIsolationMode: input.requestedIsolationMode,
      fileScope: input.principal.fileScope,
      verifiedWriteIsolation: 'enforced',
      verifiedReadIsolation: this.options.verifiedReadIsolation ?? 'advisory',
      steer: true,
      interactiveApproval: true,
    });

    const session: MockSession = {
      hostSessionId: input.hostSessionId,
      nativeSessionId: input.resumeNativeSessionId ?? `mock-session-${this.nextSessionSeq++}`,
      connectionInstanceId,
      connectionGeneration,
      capabilities,
      closing: false,
      activeTurn: null,
    };
    this.sessions.set(input.hostSessionId, session);
    return this.makeOpenResult(session, Boolean(input.resumeNativeSessionId));
  }

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent> {
    let resolveSettled!: () => void;
    return this.runTurn(
      hostSessionId,
      input,
      signal,
      (_session, base) => ({
        ...base,
        terminalEmitted: false,
        steeredInputs: [],
        pendingApprovals: new Map(),
        settledPromise: new Promise<void>((r) => {
          resolveSettled = r;
        }),
      }),
      (session, activeTurn) => {
        const emitChecked = (ev: AgoraEvent) => {
          if (activeTurn.terminalEmitted || activeTurn.state === 'ended') return;
          if (isTerminalEvent(ev)) activeTurn.terminalEmitted = true;
          activeTurn.queue.push(ev);
        };

        this.emitTurnStarted(hostSessionId, activeTurn, `mock-turn-${input.turnId}`);

        void this.options
          .onTurn({
            hostSessionId,
            nativeSessionId: session.nativeSessionId,
            connectionInstanceId: session.connectionInstanceId,
            connectionGeneration: session.connectionGeneration,
            turnId: input.turnId,
            prompt: input.prompt,
            emit: emitChecked,
            waitForApproval: (requestId, summary) =>
              new Promise<ApprovalDecision | 'cancelled'>((resolveDecision) => {
                if (activeTurn.state !== 'running') {
                  resolveDecision('cancelled');
                  return;
                }
                activeTurn.pendingApprovals.set(requestKey(requestId), resolveDecision);
                emitChecked({
                  type: 'approval.requested',
                  hostSessionId,
                  turnId: input.turnId,
                  ref: makeApprovalRef(session, input.turnId, requestId),
                  kind: 'command',
                  summary,
                  options: [
                    { id: 'allow_once', kind: 'allow_once', nativeKind: 'allow_once', scope: 'once', label: 'Allow once' },
                    { id: 'deny', kind: 'deny', nativeKind: 'reject_once', scope: 'once', label: 'Deny' },
                  ],
                  timestamp: Date.now(),
                });
              }),
            isCancelled: () => activeTurn.state === 'cancelling' || activeTurn.cancelRequested,
            steeredInputs: activeTurn.steeredInputs,
          })
          .catch((error) => {
            emitChecked({
              type: 'turn.failed',
              hostSessionId,
              turnId: input.turnId,
              code: 'MOCK_TURN_ERROR',
              message: toErrorMessage(error),
              retriable: false,
              ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
              timestamp: Date.now(),
            });
          })
          .finally(() => {
            if (!activeTurn.terminalEmitted) {
              activeTurn.terminalEmitted = true;
              if (activeTurn.cancelRequested) {
                this.finishWith(hostSessionId, activeTurn, 'turn.cancelled', {
                  reason: session.closing ? 'session_closed' : 'cancelled',
                  nativeStatus: session.closing ? 'process_terminated' : 'cancelled',
                  cancelRequested: true,
                });
              } else {
                this.finishWith(hostSessionId, activeTurn, 'turn.completed', {
                  finalText: '',
                  stopReason: 'end_turn',
                  nativeStatus: 'end_turn',
                });
              }
            } else {
              activeTurn.cleanupAbort?.();
              activeTurn.state = 'ended';
              activeTurn.queue.finish();
            }
            resolveSettled();
          });
      },
    );
  }

  async steerTurn(
    hostSessionId: string,
    turnId: string,
    text: string,
    options?: import('../contract.js').SteerTurnOptions,
  ): Promise<SteerTurnResult> {
    const session = this.requireSession(hostSessionId);
    if (!session.activeTurn || session.activeTurn.turnId !== turnId || session.activeTurn.state !== 'running') {
      options?.onOutcome?.('stale');
      return 'stale';
    }
    session.activeTurn.steeredInputs.push(text);
    options?.onOutcome?.('accepted');
    return 'accepted';
  }

  async cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult> {
    const cancel = this.beginCancelTurn(hostSessionId, turnId);
    if (!cancel) return 'already_ended';
    if (cancel.alreadyCancelling) return 'cancelling';
    for (const [key, resolveDecision] of cancel.active.pendingApprovals.entries()) {
      cancel.active.pendingApprovals.delete(key);
      resolveDecision('cancelled');
    }
    return 'cancelling';
  }

  async respondApproval(
    hostSessionId: string,
    ref: NativeApprovalRef,
    decision: ApprovalDecision,
  ): Promise<ApprovalDeliveryResult> {
    const session = this.requireSession(hostSessionId);
    if (!this.isRefValidForSession(session, ref)) return 'stale';
    if (typeof decision === 'object' && decision.optionId !== 'allow_once' && decision.optionId !== 'deny') {
      return 'unmatched_option';
    }
    const key = requestKey(ref.nativeRequestId);
    const resolveDecision = session.activeTurn!.pendingApprovals.get(key);
    if (!resolveDecision) return 'stale';
    session.activeTurn!.pendingApprovals.delete(key);
    resolveDecision(decision);
    return 'engine_confirmed';
  }

  protected async closeSessionUnlocked(hostSessionId: string): Promise<void> {
    const session = this.sessions.get(hostSessionId);
    if (!session) return;
    session.closing = true;
    try {
      const active = session.activeTurn;
      if (active && active.state !== 'ended') {
        await this.cancelTurn(hostSessionId, active.turnId);
        await Promise.race([active.settledPromise, new Promise<void>((r) => setTimeout(r, 100))]);
        if (!active.terminalEmitted) {
          active.terminalEmitted = true;
          this.finishWith(hostSessionId, active, 'turn.cancelled', {
            reason: 'session_closed',
            nativeStatus: 'process_terminated',
            cancelRequested: true,
          });
        }
      }
    } finally {
      if (this.sessions.get(hostSessionId) === session) this.sessions.delete(hostSessionId);
    }
  }
}
