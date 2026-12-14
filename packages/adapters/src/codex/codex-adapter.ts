import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type {
  AgoraEvent,
  ApprovalDecision,
  EffectiveSessionCapabilities,
  NativeApprovalRef,
  NativeRequestId,
  PermissionMode,
  TokenUsageBreakdown,
  UsageSnapshot,
} from '@agora/protocol';
import { AsyncPushQueue } from '../async-queue.js';
import {
  AdapterRpcError,
  type AgentSessionProvider,
  type ApprovalDeliveryResult,
  type CancelTurnResult,
  type OpenSessionInput,
  type OpenSessionResult,
  SessionCloseTimeoutError,
  SessionNotFoundError,
  type StartTurnInput,
  type SteerTurnResult,
} from '../contract.js';
import {
  evaluateIsolationCapabilities,
  type VerifiedReadIsolation,
  type VerifiedWriteIsolation,
} from '../isolation.js';
import { type JsonObject, JsonRpcStdioTransport, type SpawnFunction } from '../json-rpc-stdio.js';
import {
  type CodexItemTracker,
  type CodexTurnUsageState,
  createCodexItemTracker,
  extractCodexVersionFromUserAgent,
  mapCodexNotificationToEvents,
  mapCodexServerRequestToEvent,
  mapCodexTokenUsage,
  mapMcpServersToCodexConfig,
} from './codex-event-mapper.js';

export interface CodexAdapterOptions {
  readonly command?: string;
  readonly extraArgs?: readonly string[];
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly requestTimeoutMs?: number;
  readonly verifiedWriteIsolationOverride?: VerifiedWriteIsolation;
  readonly verifiedReadIsolationOverride?: VerifiedReadIsolation;
  readonly spawnFn?: SpawnFunction;
  readonly onEnvelope?: (hostSessionId: string, direction: 'inbound' | 'outbound', envelope: JsonObject) => void;
}

interface PendingCodexRequest {
  readonly id: NativeRequestId;
  readonly method: string;
  readonly params: JsonObject;
  readonly turnId: string;
  responded: boolean;
  cancelledByHost?: boolean;
}

type BufferedCodexInbound =
  | { readonly kind: 'notification'; readonly method: string; readonly params: JsonObject }
  | { readonly kind: 'server_request'; readonly id: NativeRequestId; readonly method: string; readonly params: JsonObject };

interface ActiveCodexTurn {
  readonly turnId: string;
  nativeTurnId?: string;
  state: 'starting' | 'running' | 'cancelling' | 'ended';
  startedEmitted: boolean;
  cancelRequested: boolean;
  pendingInterrupt: boolean;
  interruptSent: boolean;
  readonly pendingSteers: string[];
  readonly bufferedInbound: BufferedCodexInbound[];
  readonly usageState: CodexTurnUsageState;
  receivedCumulativeSnapshot: boolean;
  readonly queue: AsyncPushQueue<AgoraEvent>;
  readonly tracker: CodexItemTracker;
  accumulatedText: string;
  authoritativeFinalText?: string;
  latestUsage?: UsageSnapshot;
  cleanupAbort?: () => void;
}

interface CodexSessionState {
  readonly hostSessionId: string;
  readonly nativeSessionId: string;
  readonly connectionInstanceId: string;
  readonly connectionGeneration: number;
  readonly cwd: string;
  readonly permissionMode: PermissionMode;
  readonly writableRoots: readonly string[];
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly model?: string;
  readonly capabilities: EffectiveSessionCapabilities;
  readonly transport: JsonRpcStdioTransport;
  readonly pendingRequests: Map<string, PendingCodexRequest>;
  readonly completedNativeTurnIds: Set<string>;
  lastTrustedCumulativeTotal?: TokenUsageBreakdown;
  baselineBrokenByGap: boolean;
  closing: boolean;
  reconciliationRequired: boolean;
  activeTurn: ActiveCodexTurn | null;
}

const MAX_BUFFERED_EARLY_INBOUND = 256;

function requestKey(id: NativeRequestId): string {
  return `${typeof id}:${String(id)}`;
}

function asRecord(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function mapPermissionToCodexPolicy(mode: PermissionMode): {
  sandbox: 'read-only' | 'workspace-write';
  approvalPolicy: 'untrusted' | 'on-request' | 'never';
} {
  switch (mode) {
    case 'plan':
      return { sandbox: 'read-only', approvalPolicy: 'on-request' };
    case 'ask':
      return { sandbox: 'workspace-write', approvalPolicy: 'untrusted' };
    case 'auto-edit':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
    case 'yolo':
      return { sandbox: 'workspace-write', approvalPolicy: 'never' };
  }
}

function buildCodexSandboxPolicy(mode: PermissionMode, writableRoots: readonly string[]): JsonObject {
  if (mode === 'plan') {
    return { type: 'readOnly', networkAccess: false };
  }
  return {
    type: 'workspaceWrite',
    writableRoots: [...writableRoots],
    networkAccess: false,
    excludeSlashTmp: false,
    excludeTmpdirEnvVar: false,
  };
}

/**
 * CodexAppServerAdapter — Phase 1 per-session isolated `codex app-server --listen stdio://` adapter.
 * Implements per-hostSessionId open/close serialization, lossless NativeRequestId + cross-process
 * connectionInstanceId correlation, synchronous native turn binding & unified inbound buffering
 * (both notifications and server requests), accurate multi-step turnUsage deltas, pre-ack cancel safety,
 * queued steer flushing, race-safe terminal outcome preservation, and close-after-exit guarantees.
 */
export class CodexAppServerAdapter implements AgentSessionProvider {
  readonly kind = 'codex-app-server' as const;
  private readonly options: CodexAdapterOptions;
  private readonly sessions = new Map<string, CodexSessionState>();
  private readonly pendingShutdowns = new Map<
    string,
    { readonly connectionInstanceId: string; readonly transport: JsonRpcStdioTransport }
  >();
  private readonly sessionOpChains = new Map<string, Promise<void>>();
  private nextConnectionGeneration = 1;

  constructor(options: CodexAdapterOptions = {}) {
    this.options = options;
  }

  openSession(input: OpenSessionInput, signal?: AbortSignal): Promise<OpenSessionResult> {
    return this.runSessionOp(input.hostSessionId, () => this.openSessionUnlocked(input, signal));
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

  private async openSessionUnlocked(input: OpenSessionInput, signal?: AbortSignal): Promise<OpenSessionResult> {
    const pendingShutdown = this.pendingShutdowns.get(input.hostSessionId);
    if (pendingShutdown) {
      if (pendingShutdown.transport.exitConfirmed) {
        this.pendingShutdowns.delete(input.hostSessionId);
      } else {
        throw new SessionCloseTimeoutError(input.hostSessionId, pendingShutdown.connectionInstanceId);
      }
    }

    if (this.sessions.has(input.hostSessionId)) {
      await this.closeSessionUnlocked(input.hostSessionId);
    }

    const connectionGeneration =
      input.connectionGeneration !== undefined ? input.connectionGeneration : this.nextConnectionGeneration++;
    this.nextConnectionGeneration = Math.max(this.nextConnectionGeneration, connectionGeneration + 1);
    const connectionInstanceId = randomUUID();

    const cwd = resolve(input.cwd);
    const writableRoots =
      input.principal.fileScope.writableRoots.length > 0
        ? input.principal.fileScope.writableRoots.map((r) => resolve(r))
        : [cwd];

    const args = ['app-server', '--listen', 'stdio://', ...(this.options.extraArgs ?? [])];
    let sessionRef: CodexSessionState | null = null;

    const transport = new JsonRpcStdioTransport({
      command: this.options.command ?? 'codex',
      args,
      cwd,
      includeJsonRpcVersionField: false,
      idStyle: 'number',
      defaultRequestTimeoutMs: this.options.requestTimeoutMs ?? 120_000,
      spawnFn: this.options.spawnFn,
      onEnvelope: (direction, envelope) => this.options.onEnvelope?.(input.hostSessionId, direction, envelope),
      onNotification: (method, params) => {
        if (sessionRef) this.handleNotification(sessionRef, method, params);
      },
      onServerRequest: (id, method, params) => {
        if (sessionRef) this.handleServerRequest(sessionRef, id, method, params);
      },
      onExit: ({ code, signal: exitSignal, stderrTail }) => {
        if (sessionRef) this.handleTransportExit(sessionRef, code, exitSignal, stderrTail);
      },
    });

    try {
      const initRaw = await transport.request<JsonObject>(
        'initialize',
        {
          clientInfo: {
            name: this.options.clientName ?? 'agent-agora',
            version: this.options.clientVersion ?? '0.1.0',
          },
        },
        { signal },
      );
      transport.notify('initialized', {});

      const engineVersion = extractCodexVersionFromUserAgent(asRecord(initRaw)?.userAgent);
      const capabilities = evaluateIsolationCapabilities({
        engineKind: this.kind,
        engineVersion,
        cwd,
        requestedIsolationMode: input.requestedIsolationMode,
        fileScope: input.principal.fileScope,
        sandboxRequested: true,
        ...(this.options.verifiedWriteIsolationOverride !== undefined
          ? { verifiedWriteIsolation: this.options.verifiedWriteIsolationOverride }
          : {}),
        ...(this.options.verifiedReadIsolationOverride !== undefined
          ? { verifiedReadIsolation: this.options.verifiedReadIsolationOverride }
          : {}),
        steer: true,
        interactiveApproval: true,
      });

      const { sandbox, approvalPolicy } = mapPermissionToCodexPolicy(input.permissionMode);
      const mcpConfig = mapMcpServersToCodexConfig(input.mcpServers);
      const commonThreadParams: JsonObject = {
        cwd,
        sandbox,
        approvalPolicy,
        developerInstructions: input.systemPrompt,
        ...(input.model ? { model: input.model } : {}),
        ...(mcpConfig ? { config: mcpConfig } : {}),
      };

      const verifyModel = (response: JsonObject) => {
        if (input.model && typeof response.model === 'string' && response.model !== input.model) {
          throw new Error('Model unavailable. Requested ' + input.model + ', engine returned ' + response.model);
        }
      };
      let nativeSessionId: string;
      let resumed = false;

      if (input.resumeNativeSessionId) {
        const resumeResp = await transport.request<JsonObject>(
          'thread/resume',
          {
            ...commonThreadParams,
            threadId: input.resumeNativeSessionId,
          },
          { signal },
        );
        verifyModel(resumeResp);
        const thread = asRecord(asRecord(resumeResp)?.thread);
        const returnedId = typeof thread?.id === 'string' ? thread.id : '';
        if (!returnedId) {
          throw new Error('Codex thread/resume response did not return thread.id');
        }
        nativeSessionId = returnedId;
        resumed = returnedId === input.resumeNativeSessionId;
      } else {
        const startResp = await transport.request<JsonObject>('thread/start', commonThreadParams, { signal });
        verifyModel(startResp);
        const thread = asRecord(asRecord(startResp)?.thread);
        const returnedId = typeof thread?.id === 'string' ? thread.id : '';
        if (!returnedId) {
          throw new Error('Codex thread/start response did not return thread.id');
        }
        nativeSessionId = returnedId;
        resumed = false;
      }

      const session: CodexSessionState = {
        hostSessionId: input.hostSessionId,
        nativeSessionId,
        connectionInstanceId,
        connectionGeneration,
        cwd,
        permissionMode: input.permissionMode,
        writableRoots,
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.model ? { model: input.model } : {}),
        capabilities,
        transport,
        pendingRequests: new Map(),
        completedNativeTurnIds: new Set(),
        baselineBrokenByGap: false,
        closing: false,
        reconciliationRequired: false,
        activeTurn: null,
      };
      sessionRef = session;
      this.sessions.set(input.hostSessionId, session);

      return {
        nativeSessionId,
        connectionInstanceId,
        connectionGeneration,
        resumed,
        capabilities,
      };
    } catch (error) {
      const exited = await transport.close();
      if (!exited) {
        this.registerPendingShutdown(input.hostSessionId, connectionInstanceId, transport);
      }
      throw error;
    }
  }

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent> {
    const session = this.sessions.get(hostSessionId);
    if (!session) {
      throw new SessionNotFoundError(hostSessionId);
    }
    if (session.closing) {
      throw new Error(`Session ${hostSessionId} is closing`);
    }
    if (session.reconciliationRequired) {
      throw new Error(
        `Session ${hostSessionId} has an unknown prior turn outcome and requires reconciliation / closeSession before reuse`,
      );
    }
    if (session.activeTurn && session.activeTurn.state !== 'ended') {
      throw new Error(`Session ${hostSessionId} already has an active turn (${session.activeTurn.turnId})`);
    }

    const queue = new AsyncPushQueue<AgoraEvent>();

    // Separate pre-send abort from post-send cancellation so we never write turn/start when already aborted.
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

    const activeTurn: ActiveCodexTurn = {
      turnId: input.turnId,
      state: 'starting',
      startedEmitted: false,
      cancelRequested: false,
      pendingInterrupt: false,
      interruptSent: false,
      pendingSteers: [],
      bufferedInbound: [],
      usageState: {
        ...(session.lastTrustedCumulativeTotal ? { baselineTotal: session.lastTrustedCumulativeTotal } : {}),
        ...(session.baselineBrokenByGap ? { baselineBrokenByGap: true } : {}),
      },
      receivedCumulativeSnapshot: false,
      queue,
      tracker: createCodexItemTracker(),
      accumulatedText: '',
    };
    session.activeTurn = activeTurn;

    const onAbort = () => {
      void this.cancelTurn(hostSessionId, input.turnId);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      activeTurn.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }

    const { approvalPolicy } = mapPermissionToCodexPolicy(session.permissionMode);
    const sandboxPolicy = buildCodexSandboxPolicy(session.permissionMode, session.writableRoots);

    // IMPORTANT: Do NOT pass `signal` to transport.request('turn/start')!
    // Once turn/start is written to stdin, we MUST preserve the pending RPC entry so a delayed
    // ack still binds nativeTurnId and triggers turn/interrupt instead of being silently dropped.
    void session.transport
      .request<JsonObject>(
        'turn/start',
        {
          threadId: session.nativeSessionId,
          input: [{ type: 'text', text: input.prompt }],
          cwd: session.cwd,
          approvalPolicy,
          sandboxPolicy,
          ...(session.model ? { model: session.model } : {}),
          ...(session.effort ? { effort: session.effort } : {}),
        },
        {
          onResultSync: (resp) => {
            this.handleTurnStartAck(session, activeTurn, resp);
          },
        },
      )
      .then((resp) => {
        // Idempotent safeguard in case transport resolved without invoking sync hook.
        this.handleTurnStartAck(session, activeTurn, resp);
      })
      .catch((error) => {
        if (session.activeTurn !== activeTurn || activeTurn.state === 'ended') return;
        this.declineBufferedServerRequests(session, activeTurn);
        this.finalizeTurnUsageBaseline(session, activeTurn);
        activeTurn.cleanupAbort?.();
        activeTurn.state = 'ended';

        if (error instanceof AdapterRpcError) {
          queue.push({
            type: 'turn.failed',
            hostSessionId,
            turnId: input.turnId,
            code: 'CODEX_TURN_START_REJECTED',
            message: error.message,
            retriable: false,
            nativeStatus: 'rejected',
            ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
            timestamp: Date.now(),
          });
          queue.finish();
          return;
        }

        // Transport closed or timed out AFTER turn/start was written without native confirmation:
        // block session reuse and flag executionOutcomeUnknown for Rev 2.3 §4.3 reconciliation.
        session.reconciliationRequired = true;
        queue.push({
          type: 'turn.failed',
          hostSessionId,
          turnId: input.turnId,
          code: 'CODEX_TURN_START_OUTCOME_UNKNOWN',
          message: error instanceof Error ? error.message : String(error),
          retriable: false,
          nativeStatus: 'unknown',
          executionOutcomeUnknown: true,
          ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
          timestamp: Date.now(),
        });
        queue.finish();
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
    const active = session.activeTurn;
    if (!active || active.turnId !== turnId || active.state === 'ended' || active.state === 'cancelling') {
      return 'stale';
    }
    if (active.state === 'starting' || !active.nativeTurnId) {
      active.pendingSteers.push(text);
      return 'queued';
    }
    try {
      await session.transport.request('turn/steer', {
        threadId: session.nativeSessionId,
        expectedTurnId: active.nativeTurnId,
        input: [{ type: 'text', text }],
      });
      return 'accepted';
    } catch {
      return 'rejected';
    }
  }

  async cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult> {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    const active = session.activeTurn;
    if (!active || active.turnId !== turnId || active.state === 'ended') {
      return 'already_ended';
    }
    if (active.state === 'cancelling') {
      return 'cancelling';
    }
    active.state = 'cancelling';
    active.cancelRequested = true;
    active.pendingSteers.length = 0;

    // Decline any pre-bind buffered server requests cleanly.
    this.declineBufferedServerRequests(session, active);

    // Fail-closed decline any open approval requests so the turn can unwind cleanly.
    // Keep the entry marked `cancelledByHost` so a follow-up `serverRequest/resolved`
    // is still correlated to this turn and reported as `closed_unknown` (Rev 2.3 P0-4).
    for (const pending of session.pendingRequests.values()) {
      if (pending.turnId === turnId && !pending.responded) {
        pending.responded = true;
        pending.cancelledByHost = true;
        try {
          this.sendDeclineForPending(session, pending, true);
        } catch {
          // ignore if transport already closed
        }
        active.queue.push({
          type: 'approval.resolved',
          hostSessionId,
          turnId,
          ref: this.makeApprovalRef(session, turnId, pending.id),
          deliveryState: 'sent_unconfirmed',
          reason: 'turn_cancelled',
          timestamp: Date.now(),
        });
      }
    }

    if (active.nativeTurnId) {
      if (!active.interruptSent) {
        active.interruptSent = true;
        try {
          await session.transport.request('turn/interrupt', {
            threadId: session.nativeSessionId,
            turnId: active.nativeTurnId,
          });
        } catch {
          // Terminal completion or process exit will finalize the cancelling turn.
        }
      }
    } else {
      active.pendingInterrupt = true;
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
      ref.connectionGeneration !== session.connectionGeneration
    ) {
      return 'stale';
    }
    const active = session.activeTurn;
    if (!active || active.state === 'ended' || active.turnId !== ref.turnId) {
      return 'stale';
    }
    const key = requestKey(ref.nativeRequestId);
    const pending = session.pendingRequests.get(key);
    if (!pending || pending.responded || pending.turnId !== ref.turnId) {
      return 'stale';
    }

    const result = this.buildCodexApprovalResponse(pending, decision);
    if (!result) {
      return 'unmatched_option';
    }

    pending.responded = true;
    try {
      session.transport.respondResult(pending.id, result);
      return 'sent_unconfirmed';
    } catch {
      session.pendingRequests.delete(key);
      return 'stale';
    }
  }

  async respondUserInput(
    hostSessionId: string,
    ref: NativeApprovalRef,
    answers: Record<string, string[]>,
  ): Promise<ApprovalDeliveryResult> {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    if (
      ref.connectionInstanceId !== session.connectionInstanceId ||
      ref.connectionGeneration !== session.connectionGeneration
    ) {
      return 'stale';
    }
    const active = session.activeTurn;
    if (!active || active.state === 'ended' || active.turnId !== ref.turnId) {
      return 'stale';
    }
    const key = requestKey(ref.nativeRequestId);
    const pending = session.pendingRequests.get(key);
    if (!pending || pending.responded || pending.turnId !== ref.turnId || pending.method !== 'item/tool/requestUserInput') {
      return 'stale';
    }

    pending.responded = true;
    const formatted: JsonObject = {};
    for (const [questionId, values] of Object.entries(answers)) {
      formatted[questionId] = { answers: [...values] };
    }
    try {
      session.transport.respondResult(pending.id, { answers: formatted });
      return 'sent_unconfirmed';
    } catch {
      session.pendingRequests.delete(key);
      return 'stale';
    }
  }

  private async closeSessionUnlocked(hostSessionId: string): Promise<void> {
    const pendingShutdown = this.pendingShutdowns.get(hostSessionId);
    if (pendingShutdown) {
      if (pendingShutdown.transport.exitConfirmed) {
        this.pendingShutdowns.delete(hostSessionId);
      } else {
        const exited = await pendingShutdown.transport.close();
        if (!exited) {
          throw new SessionCloseTimeoutError(hostSessionId, pendingShutdown.connectionInstanceId);
        }
        if (this.pendingShutdowns.get(hostSessionId)?.connectionInstanceId === pendingShutdown.connectionInstanceId) {
          this.pendingShutdowns.delete(hostSessionId);
        }
      }
    }

    const session = this.sessions.get(hostSessionId);
    if (!session) return;
    session.closing = true;
    this.sessions.delete(hostSessionId);

    if (session.activeTurn) {
      this.declineBufferedServerRequests(session, session.activeTurn);
    }

    for (const pending of session.pendingRequests.values()) {
      if (!pending.responded) {
        pending.responded = true;
        try {
          this.sendDeclineForPending(session, pending, true);
        } catch {
          // ignore if transport already closed
        }
      }
    }
    session.pendingRequests.clear();

    // IMPORTANT: Wait for confirmed OS subprocess exit BEFORE emitting turn.cancelled or allowing reopen.
    // If close times out while the child is still alive, keep the turn open until real exit arrives,
    // record a pendingShutdown guard to block overlapping openSession, and reject with SessionCloseTimeoutError.
    const exited = await session.transport.close();
    if (!exited) {
      this.registerPendingShutdown(hostSessionId, session.connectionInstanceId, session.transport);
      throw new SessionCloseTimeoutError(hostSessionId, session.connectionInstanceId);
    }

    const active = session.activeTurn;
    if (active && active.state !== 'ended') {
      active.cleanupAbort?.();
      active.state = 'ended';
      active.queue.push({
        type: 'turn.cancelled',
        hostSessionId,
        turnId: active.turnId,
        reason: 'session_closed',
        nativeStatus: 'process_terminated',
        cancelRequested: true,
        executionOutcomeUnknown: true,
        ...(active.latestUsage ? { usage: active.latestUsage } : {}),
        timestamp: Date.now(),
      });
      active.queue.finish();
    }
  }

  private registerPendingShutdown(
    hostSessionId: string,
    connectionInstanceId: string,
    transport: JsonRpcStdioTransport,
  ): void {
    this.pendingShutdowns.set(hostSessionId, { connectionInstanceId, transport });
    void transport.waitForExit().finally(() => {
      if (this.pendingShutdowns.get(hostSessionId)?.connectionInstanceId === connectionInstanceId) {
        this.pendingShutdowns.delete(hostSessionId);
      }
    });
  }

  private finalizeTurnUsageBaseline(session: CodexSessionState, active: ActiveCodexTurn): void {
    if (active.receivedCumulativeSnapshot) {
      session.baselineBrokenByGap = false;
    } else {
      session.lastTrustedCumulativeTotal = undefined;
      session.baselineBrokenByGap = true;
    }
  }

  private declineBufferedServerRequests(session: CodexSessionState, activeTurn: ActiveCodexTurn): void {
    const remaining = activeTurn.bufferedInbound.splice(0, activeTurn.bufferedInbound.length);
    for (const item of remaining) {
      if (item.kind === 'server_request') {
        try {
          this.sendDeclineForMethod(session, item.id, item.method, true);
        } catch {
          // ignore if transport already closed
        }
      }
    }
  }

  private makeApprovalRef(session: CodexSessionState, turnId: string, id: NativeRequestId): NativeApprovalRef {
    return {
      connectionInstanceId: session.connectionInstanceId,
      connectionGeneration: session.connectionGeneration,
      turnId,
      nativeRequestId: id,
    };
  }

  private handleTurnStartAck(session: CodexSessionState, activeTurn: ActiveCodexTurn, resp: JsonObject): void {
    if (session.activeTurn !== activeTurn || activeTurn.state === 'ended') return;
    const turn = asRecord(asRecord(resp)?.turn);
    const nativeTurnId = asString(turn?.id);
    this.bindNativeTurn(session, activeTurn, nativeTurnId);
  }

  private bindNativeTurn(session: CodexSessionState, activeTurn: ActiveCodexTurn, nativeTurnId?: string): void {
    if (session.activeTurn !== activeTurn || activeTurn.state === 'ended') return;

    if (nativeTurnId && !activeTurn.nativeTurnId) {
      activeTurn.nativeTurnId = nativeTurnId;
    }

    if (!activeTurn.startedEmitted) {
      activeTurn.startedEmitted = true;
      if (activeTurn.state === 'starting') {
        activeTurn.state = 'running';
      }
      activeTurn.queue.push({
        type: 'turn.started',
        hostSessionId: session.hostSessionId,
        turnId: activeTurn.turnId,
        ...(activeTurn.nativeTurnId ? { nativeTurnOrRpcId: activeTurn.nativeTurnId } : {}),
        timestamp: Date.now(),
      });
    }

    // Flush any early notifications AND server requests in exact arrival order AFTER turn.started.
    if (activeTurn.nativeTurnId && activeTurn.bufferedInbound.length > 0) {
      const buffered = activeTurn.bufferedInbound.splice(0, activeTurn.bufferedInbound.length);
      for (const item of buffered) {
        if (this.isTurnEnded(activeTurn)) {
          if (item.kind === 'server_request') {
            try {
              this.sendDeclineForMethod(session, item.id, item.method, true);
            } catch {
              // ignore
            }
          }
          continue;
        }
        if (item.kind === 'notification') {
          this.processBoundNotification(session, activeTurn, item.method, item.params);
        } else {
          this.processBoundServerRequest(session, activeTurn, item.id, item.method, item.params);
        }
      }
    }

    if (this.isTurnEnded(activeTurn)) return;

    // Trigger deferred interrupt once nativeTurnId is known.
    if (activeTurn.pendingInterrupt || activeTurn.cancelRequested) {
      activeTurn.pendingSteers.length = 0;
      if (activeTurn.nativeTurnId && !activeTurn.interruptSent) {
        activeTurn.interruptSent = true;
        activeTurn.state = 'cancelling';
        void session.transport
          .request('turn/interrupt', {
            threadId: session.nativeSessionId,
            turnId: activeTurn.nativeTurnId,
          })
          .catch(() => {});
      }
      return;
    }

    // Flush queued steers in FIFO order once nativeTurnId is known.
    if (activeTurn.nativeTurnId && activeTurn.pendingSteers.length > 0) {
      const steers = activeTurn.pendingSteers.splice(0, activeTurn.pendingSteers.length);
      for (const text of steers) {
        void session.transport
          .request('turn/steer', {
            threadId: session.nativeSessionId,
            expectedTurnId: activeTurn.nativeTurnId,
            input: [{ type: 'text', text }],
          })
          .catch(() => {});
      }
    }
  }

  private isTurnEnded(turn: ActiveCodexTurn): boolean {
    return turn.state === 'ended';
  }

  private extractTurnId(params: JsonObject): string | undefined {
    return asString(params.turnId) ?? asString(asRecord(params.turn)?.id);
  }

  private extractThreadId(params: JsonObject): string | undefined {
    return asString(params.threadId) ?? asString(asRecord(params.turn)?.threadId);
  }

  private handleNotification(session: CodexSessionState, method: string, params: JsonObject): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;

    const msgThreadId = this.extractThreadId(params);
    if (msgThreadId && msgThreadId !== session.nativeSessionId) {
      return;
    }

    // serverRequest/resolved is correlated by native requestId rather than turnId.
    if (method === 'serverRequest/resolved') {
      const rawReqId = params.requestId;
      if (typeof rawReqId === 'string' || (typeof rawReqId === 'number' && Number.isInteger(rawReqId))) {
        const key = requestKey(rawReqId);
        const pending = session.pendingRequests.get(key);
        if (!pending || pending.turnId !== active.turnId) return;
        session.pendingRequests.delete(key);
        // Rev 2.3 P0-4: serverRequest/resolved alone cannot prove adoption when raced with cancel/interrupt.
        const deliveryState =
          pending.responded === true &&
          !pending.cancelledByHost &&
          !active.cancelRequested &&
          active.state !== 'cancelling'
            ? 'engine_confirmed'
            : 'closed_unknown';
        active.queue.push({
          type: 'approval.resolved',
          hostSessionId: session.hostSessionId,
          turnId: active.turnId,
          ref: this.makeApprovalRef(session, active.turnId, rawReqId),
          deliveryState,
          timestamp: Date.now(),
        });
      }
      return;
    }

    const msgTurnId = this.extractTurnId(params);
    if (msgTurnId && session.completedNativeTurnIds.has(msgTurnId)) {
      return;
    }

    if (method === 'turn/started') {
      if (active.nativeTurnId && msgTurnId && active.nativeTurnId !== msgTurnId) {
        return;
      }
      if (msgTurnId) {
        this.bindNativeTurn(session, active, msgTurnId);
      }
      return;
    }

    if (!active.nativeTurnId) {
      if (msgTurnId && active.bufferedInbound.length < MAX_BUFFERED_EARLY_INBOUND) {
        active.bufferedInbound.push({ kind: 'notification', method, params });
      }
      return;
    }

    if (msgTurnId && msgTurnId !== active.nativeTurnId) {
      return;
    }

    this.processBoundNotification(session, active, method, params);
  }

  private processBoundNotification(
    session: CodexSessionState,
    active: ActiveCodexTurn,
    method: string,
    params: JsonObject,
  ): void {
    if (active.state === 'ended') return;
    const msgTurnId = this.extractTurnId(params);
    if (msgTurnId && active.nativeTurnId && msgTurnId !== active.nativeTurnId) {
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const usage = mapCodexTokenUsage(params, active.usageState);
      if (usage) {
        if (usage.sessionCumulativeUsage) {
          active.receivedCumulativeSnapshot = true;
          session.lastTrustedCumulativeTotal = usage.sessionCumulativeUsage;
        }
        active.latestUsage = usage;
        active.queue.push({
          type: 'usage.updated',
          hostSessionId: session.hostSessionId,
          turnId: active.turnId,
          usage,
          timestamp: Date.now(),
        });
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = asRecord(params.turn);
      const status = typeof turn?.status === 'string' ? turn.status : 'completed';
      if (active.nativeTurnId) session.completedNativeTurnIds.add(active.nativeTurnId);
      if (msgTurnId) session.completedNativeTurnIds.add(msgTurnId);

      this.finalizeTurnUsageBaseline(session, active);
      active.cleanupAbort?.();
      active.state = 'ended';

      // Clear any pending requests still unresolved at turn end.
      for (const [key, pending] of session.pendingRequests.entries()) {
        if (pending.turnId === active.turnId) {
          session.pendingRequests.delete(key);
          active.queue.push({
            type: 'approval.resolved',
            hostSessionId: session.hostSessionId,
            turnId: active.turnId,
            ref: this.makeApprovalRef(session, active.turnId, pending.id),
            deliveryState: 'closed_unknown',
            reason: 'turn_ended',
            timestamp: Date.now(),
          });
        }
      }

      const finalText = active.authoritativeFinalText ?? active.accumulatedText;

      // Preserve the engine's authoritative native outcome even when cancelTurn raced with natural completion/failure.
      if (status === 'interrupted' || status === 'cancelled') {
        active.queue.push({
          type: 'turn.cancelled',
          hostSessionId: session.hostSessionId,
          turnId: active.turnId,
          reason: status,
          nativeStatus: status,
          cancelRequested: active.cancelRequested,
          ...(finalText ? { finalText } : {}),
          ...(active.latestUsage ? { usage: active.latestUsage } : {}),
          timestamp: Date.now(),
        });
      } else if (status === 'failed') {
        const err = asRecord(turn?.error);
        active.queue.push({
          type: 'turn.failed',
          hostSessionId: session.hostSessionId,
          turnId: active.turnId,
          code: 'CODEX_TURN_FAILED',
          message: typeof err?.message === 'string' ? err.message : 'Codex turn failed',
          retriable: false,
          nativeStatus: status,
          ...(active.cancelRequested ? { cancelRequested: true } : {}),
          timestamp: Date.now(),
        });
      } else {
        active.queue.push({
          type: 'turn.completed',
          hostSessionId: session.hostSessionId,
          turnId: active.turnId,
          finalText,
          stopReason: status,
          nativeStatus: status,
          ...(active.cancelRequested ? { cancelRequested: true } : {}),
          ...(active.latestUsage ? { usage: active.latestUsage } : {}),
          timestamp: Date.now(),
        });
      }
      active.queue.finish();
      return;
    }

    const mapped = mapCodexNotificationToEvents(method, params, {
      hostSessionId: session.hostSessionId,
      turnId: active.turnId,
      tracker: active.tracker,
    });
    for (const ev of mapped) {
      if (ev.type === 'message.delta') {
        active.accumulatedText += ev.delta;
      } else if (ev.type === 'message.final') {
        active.authoritativeFinalText = ev.text;
      }
      active.queue.push(ev);
    }
  }

  private handleServerRequest(
    session: CodexSessionState,
    id: NativeRequestId,
    method: string,
    params: JsonObject,
  ): void {
    const active = session.activeTurn;
    const msgThreadId = this.extractThreadId(params);
    const msgTurnId = this.extractTurnId(params);

    if (
      !active ||
      active.state === 'ended' ||
      active.state === 'cancelling' ||
      (msgThreadId && msgThreadId !== session.nativeSessionId) ||
      (msgTurnId && session.completedNativeTurnIds.has(msgTurnId))
    ) {
      this.sendDeclineForMethod(session, id, method, true);
      return;
    }

    // If nativeTurnId is not bound yet, buffer the server request alongside notifications so it
    // is verified and emitted strictly AFTER turn.started (preventing out-of-order business events).
    if (!active.nativeTurnId) {
      if (active.bufferedInbound.length < MAX_BUFFERED_EARLY_INBOUND) {
        active.bufferedInbound.push({ kind: 'server_request', id, method, params });
      } else {
        this.sendDeclineForMethod(session, id, method, true);
      }
      return;
    }

    this.processBoundServerRequest(session, active, id, method, params);
  }

  private processBoundServerRequest(
    session: CodexSessionState,
    active: ActiveCodexTurn,
    id: NativeRequestId,
    method: string,
    params: JsonObject,
  ): void {
    const msgTurnId = this.extractTurnId(params);
    if (
      active.state === 'ended' ||
      active.state === 'cancelling' ||
      (msgTurnId && active.nativeTurnId && msgTurnId !== active.nativeTurnId)
    ) {
      this.sendDeclineForMethod(session, id, method, true);
      return;
    }

    const ev = mapCodexServerRequestToEvent(id, method, params, {
      hostSessionId: session.hostSessionId,
      turnId: active.turnId,
      connectionInstanceId: session.connectionInstanceId,
      connectionGeneration: session.connectionGeneration,
    });

    if (!ev) {
      session.transport.respondError(id, -32601, `Unsupported server request method: ${method}`);
      return;
    }

    session.pendingRequests.set(requestKey(id), {
      id,
      method,
      params,
      turnId: active.turnId,
      responded: false,
    });
    active.queue.push(ev);
  }

  private handleTransportExit(
    session: CodexSessionState,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;
    active.bufferedInbound.length = 0;
    const wasCancelling = active.state === 'cancelling' || active.cancelRequested;
    active.cleanupAbort?.();
    active.state = 'ended';

    if (session.closing) {
      active.queue.push({
        type: 'turn.cancelled',
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        reason: 'session_closed',
        nativeStatus: 'process_terminated',
        cancelRequested: true,
        executionOutcomeUnknown: true,
        ...(active.latestUsage ? { usage: active.latestUsage } : {}),
        timestamp: Date.now(),
      });
    } else if (wasCancelling) {
      active.queue.push({
        type: 'turn.cancelled',
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        reason: `process_exited_during_cancel(code=${String(code)},signal=${String(signal)})`,
        nativeStatus: 'disconnected_unknown',
        cancelRequested: true,
        executionOutcomeUnknown: true,
        ...(active.latestUsage ? { usage: active.latestUsage } : {}),
        timestamp: Date.now(),
      });
    } else {
      active.queue.push({
        type: 'turn.failed',
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        code: 'CODEX_PROCESS_EXITED',
        message: `Codex app-server exited unexpectedly (code=${String(code)}, signal=${String(signal)})${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`,
        retriable: true,
        nativeStatus: 'process_exited',
        executionOutcomeUnknown: true,
        timestamp: Date.now(),
      });
    }
    active.queue.finish();
  }

  private buildCodexApprovalResponse(pending: PendingCodexRequest, decision: ApprovalDecision): JsonObject | null {
    if (typeof decision === 'object') {
      const optId = decision.optionId;
      if (pending.method === 'item/commandExecution/requestApproval' || pending.method === 'item/fileChange/requestApproval') {
        if (optId === 'accept' || optId === 'acceptForSession' || optId === 'decline' || optId === 'cancel') {
          return { decision: optId };
        }
        return null;
      }
      if (pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval') {
        if (optId === 'approved' || optId === 'approved_for_session' || optId === 'denied') {
          return { decision: optId };
        }
        if (optId === 'accept') return { decision: 'approved' };
        if (optId === 'acceptForSession') return { decision: 'approved_for_session' };
        if (optId === 'decline') return { decision: 'denied' };
        return null;
      }
      if (pending.method === 'item/permissions/requestApproval') {
        if (optId === 'decline') return { permissions: {}, scope: 'turn' };
        if (optId === 'accept') return { permissions: asRecord(pending.params.permissions) ?? {}, scope: 'turn' };
        if (optId === 'acceptForSession') {
          return { permissions: asRecord(pending.params.permissions) ?? {}, scope: 'session' };
        }
        return null;
      }
      if (pending.method === 'mcpServer/elicitation/request') {
        if (optId === 'accept') return { action: 'accept', content: {}, _meta: null };
        if (optId === 'decline') return { action: 'decline', content: null, _meta: null };
        if (optId === 'cancel') return { action: 'cancel', content: null, _meta: null };
        return null;
      }
      return null;
    }

    if (pending.method === 'item/commandExecution/requestApproval' || pending.method === 'item/fileChange/requestApproval') {
      return {
        decision: decision === 'allow_once' ? 'accept' : decision === 'allow_session' ? 'acceptForSession' : 'decline',
      };
    }
    if (pending.method === 'execCommandApproval' || pending.method === 'applyPatchApproval') {
      return {
        decision: decision === 'allow_once' ? 'approved' : decision === 'allow_session' ? 'approved_for_session' : 'denied',
      };
    }
    if (pending.method === 'item/permissions/requestApproval') {
      if (decision === 'deny') {
        return { permissions: {}, scope: 'turn' };
      }
      return {
        permissions: asRecord(pending.params.permissions) ?? {},
        scope: decision === 'allow_session' ? 'session' : 'turn',
      };
    }
    if (pending.method === 'mcpServer/elicitation/request') {
      if (decision === 'deny') {
        return { action: 'decline', content: null, _meta: null };
      }
      return { action: 'accept', content: {}, _meta: null };
    }
    return { decision: 'decline' };
  }

  private sendDeclineForPending(session: CodexSessionState, pending: PendingCodexRequest, cancelTurn: boolean): void {
    this.sendDeclineForMethod(session, pending.id, pending.method, cancelTurn);
  }

  private sendDeclineForMethod(
    session: CodexSessionState,
    id: NativeRequestId,
    method: string,
    cancelTurn: boolean,
  ): void {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      session.transport.respondResult(id, { decision: cancelTurn ? 'cancel' : 'decline' });
      return;
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      session.transport.respondResult(id, { decision: 'denied' });
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      session.transport.respondResult(id, { permissions: {}, scope: 'turn' });
      return;
    }
    if (method === 'item/tool/requestUserInput') {
      session.transport.respondResult(id, { answers: {} });
      return;
    }
    if (method === 'mcpServer/elicitation/request') {
      session.transport.respondResult(id, { action: cancelTurn ? 'cancel' : 'decline', content: null, _meta: null });
      return;
    }
    session.transport.respondError(id, -32601, `Declined unsupported method: ${method}`);
  }
}
