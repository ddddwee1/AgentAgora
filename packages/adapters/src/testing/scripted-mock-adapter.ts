import { randomUUID } from 'node:crypto';
import type {
  AgoraEvent,
  ApprovalDecision,
  EffectiveSessionCapabilities,
  NativeApprovalRef,
  NativeRequestId,
} from '@agora/protocol';
import { AsyncPushQueue } from '../async-queue.js';
import {
  type AgentSessionProvider,
  type ApprovalDeliveryResult,
  type CancelTurnResult,
  type OpenSessionInput,
  type OpenSessionResult,
  SessionNotFoundError,
  type StartTurnInput,
  type SteerTurnResult,
} from '../contract.js';
import { evaluateIsolationCapabilities, type VerifiedReadIsolation } from '../isolation.js';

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

interface MockActiveTurn {
  readonly turnId: string;
  state: 'running' | 'cancelling' | 'ended';
  cancelRequested: boolean;
  terminalEmitted: boolean;
  readonly steeredInputs: string[];
  readonly pendingApprovals: Map<string, (decision: ApprovalDecision | 'cancelled') => void>;
  readonly queue: AsyncPushQueue<AgoraEvent>;
  readonly settledPromise: Promise<void>;
  cleanupAbort?: () => void;
}

interface MockSession {
  readonly hostSessionId: string;
  readonly nativeSessionId: string;
  readonly connectionInstanceId: string;
  readonly connectionGeneration: number;
  readonly capabilities: EffectiveSessionCapabilities;
  closing: boolean;
  activeTurn: MockActiveTurn | null;
}

function requestKey(id: NativeRequestId): string {
  return `${typeof id}:${String(id)}`;
}

function isTerminalEvent(ev: AgoraEvent): boolean {
  return ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed';
}

/**
 * Deterministic test-only adapter implementing AgentSessionProvider (`kind: 'scripted-mock'`).
 * Enforces identical session turn exclusivity, pre-abort guard, cross-process ref validation,
 * and single-terminal-event invariants as production adapters.
 */
export class ScriptedMockAdapter implements AgentSessionProvider {
  readonly kind = 'scripted-mock' as const;
  private readonly options: ScriptedMockAdapterOptions;
  private readonly sessions = new Map<string, MockSession>();
  private readonly sessionOpChains = new Map<string, Promise<void>>();
  private nextGeneration = 1;
  private nextSessionSeq = 1;

  constructor(options: ScriptedMockAdapterOptions) {
    this.options = options;
  }

  openSession(input: OpenSessionInput): Promise<OpenSessionResult> {
    return this.runSessionOp(input.hostSessionId, () => this.openSessionUnlocked(input));
  }

  closeSession(hostSessionId: string): Promise<void> {
    return this.runSessionOp(hostSessionId, () => this.closeSessionUnlocked(hostSessionId));
  }

  private runSessionOp<T>(hostSessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionOpChains.get(hostSessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.sessionOpChains.set(hostSessionId, tail);
    void tail.finally(() => {
      if (this.sessionOpChains.get(hostSessionId) === tail) {
        this.sessionOpChains.delete(hostSessionId);
      }
    });
    return next;
  }

  private async openSessionUnlocked(input: OpenSessionInput): Promise<OpenSessionResult> {
    if (this.sessions.has(input.hostSessionId)) {
      await this.closeSessionUnlocked(input.hostSessionId);
    }

    const connectionGeneration =
      input.connectionGeneration !== undefined ? input.connectionGeneration : this.nextGeneration++;
    this.nextGeneration = Math.max(this.nextGeneration, connectionGeneration + 1);
    const connectionInstanceId = randomUUID();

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

    const nativeSessionId = input.resumeNativeSessionId ?? `mock-session-${this.nextSessionSeq++}`;
    const resumed = Boolean(input.resumeNativeSessionId);
    this.sessions.set(input.hostSessionId, {
      hostSessionId: input.hostSessionId,
      nativeSessionId,
      connectionInstanceId,
      connectionGeneration,
      capabilities,
      closing: false,
      activeTurn: null,
    });

    return { nativeSessionId, connectionInstanceId, connectionGeneration, resumed, capabilities };
  }

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent> {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    if (session.closing) {
      throw new Error(`Session ${hostSessionId} is closing`);
    }
    if (session.activeTurn && session.activeTurn.state !== 'ended') {
      throw new Error(`Session ${hostSessionId} already has an active turn (${session.activeTurn.turnId})`);
    }

    const queue = new AsyncPushQueue<AgoraEvent>();

    // Parity with production adapters: never invoke turn handler if already aborted before start.
    if (signal?.aborted) {
      queue.push({
        type: 'turn.cancelled',
        hostSessionId,
        turnId: input.turnId,
        reason: 'aborted_before_start',
        nativeStatus: 'not_started',
        cancelRequested: true,
        timestamp: Date.now(),
      });
      queue.finish();
      return queue;
    }

    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((r) => {
      resolveSettled = r;
    });

    const activeTurn: MockActiveTurn = {
      turnId: input.turnId,
      state: 'running',
      cancelRequested: false,
      terminalEmitted: false,
      steeredInputs: [],
      pendingApprovals: new Map(),
      queue,
      settledPromise,
    };
    session.activeTurn = activeTurn;

    const onAbort = () => {
      void this.cancelTurn(hostSessionId, input.turnId);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      activeTurn.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }

    const emitChecked = (ev: AgoraEvent) => {
      if (activeTurn.terminalEmitted || activeTurn.state === 'ended') return;
      if (isTerminalEvent(ev)) {
        activeTurn.terminalEmitted = true;
      }
      queue.push(ev);
    };

    queue.push({
      type: 'turn.started',
      hostSessionId,
      turnId: input.turnId,
      nativeTurnOrRpcId: `mock-turn-${input.turnId}`,
      timestamp: Date.now(),
    });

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
            const key = requestKey(requestId);
            activeTurn.pendingApprovals.set(key, resolveDecision);
            emitChecked({
              type: 'approval.requested',
              hostSessionId,
              turnId: input.turnId,
              ref: {
                connectionInstanceId: session.connectionInstanceId,
                connectionGeneration: session.connectionGeneration,
                turnId: input.turnId,
                nativeRequestId: requestId,
              },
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
          message: error instanceof Error ? error.message : String(error),
          retriable: false,
          ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
          timestamp: Date.now(),
        });
      })
      .finally(() => {
        activeTurn.cleanupAbort?.();
        if (!activeTurn.terminalEmitted) {
          emitChecked(
            activeTurn.cancelRequested
              ? {
                  type: 'turn.cancelled',
                  hostSessionId,
                  turnId: input.turnId,
                  reason: session.closing ? 'session_closed' : 'cancelled',
                  nativeStatus: session.closing ? 'process_terminated' : 'cancelled',
                  cancelRequested: true,
                  timestamp: Date.now(),
                }
              : {
                  type: 'turn.completed',
                  hostSessionId,
                  turnId: input.turnId,
                  finalText: '',
                  stopReason: 'end_turn',
                  nativeStatus: 'end_turn',
                  timestamp: Date.now(),
                },
          );
        }
        activeTurn.state = 'ended';
        queue.finish();
        resolveSettled();
      });

    return {
      [Symbol.asyncIterator]: () => {
        const inner = queue[Symbol.asyncIterator]();
        return {
          async next() {
            const res = await inner.next();
            if (res.done) activeTurn.cleanupAbort?.();
            return res;
          },
        };
      },
    };
  }

  async steerTurn(hostSessionId: string, turnId: string, text: string): Promise<SteerTurnResult> {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    if (!session.activeTurn || session.activeTurn.turnId !== turnId || session.activeTurn.state !== 'running') {
      return 'stale';
    }
    session.activeTurn.steeredInputs.push(text);
    return 'accepted';
  }

  async cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult> {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    if (!session.activeTurn || session.activeTurn.turnId !== turnId || session.activeTurn.state === 'ended') {
      return 'already_ended';
    }
    if (session.activeTurn.state === 'cancelling') {
      return 'cancelling';
    }
    session.activeTurn.state = 'cancelling';
    session.activeTurn.cancelRequested = true;
    for (const [key, resolveDecision] of session.activeTurn.pendingApprovals.entries()) {
      session.activeTurn.pendingApprovals.delete(key);
      resolveDecision('cancelled');
    }
    return 'cancelling';
  }

  async respondApproval(
    hostSessionId: string,
    ref: NativeApprovalRef,
    decision: ApprovalDecision,
  ): Promise<ApprovalDeliveryResult> {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    if (
      ref.connectionInstanceId !== session.connectionInstanceId ||
      ref.connectionGeneration !== session.connectionGeneration ||
      !session.activeTurn ||
      session.activeTurn.state === 'ended' ||
      session.activeTurn.turnId !== ref.turnId
    ) {
      return 'stale';
    }
    if (typeof decision === 'object' && decision.optionId !== 'allow_once' && decision.optionId !== 'deny') {
      return 'unmatched_option';
    }
    const key = requestKey(ref.nativeRequestId);
    const resolveDecision = session.activeTurn.pendingApprovals.get(key);
    if (!resolveDecision) return 'stale';
    session.activeTurn.pendingApprovals.delete(key);
    resolveDecision(decision);
    return 'engine_confirmed';
  }

  private async closeSessionUnlocked(hostSessionId: string): Promise<void> {
    const session = this.sessions.get(hostSessionId);
    if (!session) return;
    // Mark closing BEFORE cancelling so new turns are rejected while cancelTurn can still look up the session.
    session.closing = true;
    try {
      const active = session.activeTurn;
      if (active && active.state !== 'ended') {
        await this.cancelTurn(hostSessionId, active.turnId);
        await Promise.race([active.settledPromise, new Promise<void>((r) => setTimeout(r, 100))]);
        if (!active.terminalEmitted) {
          active.cleanupAbort?.();
          active.terminalEmitted = true;
          active.state = 'ended';
          active.queue.push({
            type: 'turn.cancelled',
            hostSessionId,
            turnId: active.turnId,
            reason: 'session_closed',
            nativeStatus: 'process_terminated',
            cancelRequested: true,
            timestamp: Date.now(),
          });
          active.queue.finish();
        }
      }
    } finally {
      if (this.sessions.get(hostSessionId) === session) {
        this.sessions.delete(hostSessionId);
      }
    }
  }
}
