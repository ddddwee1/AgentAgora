import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type {
  AgoraEvent,
  ApprovalDecision,
  EffectiveSessionCapabilities,
  EngineKind,
  NativeApprovalRef,
  NativeRequestId,
  UsageSnapshot,
} from '@agora/protocol';
import { AsyncPushQueue } from './async-queue.js';
import {
  type AgentSessionProvider,
  type ApprovalDeliveryResult,
  type CancelTurnResult,
  type OpenSessionInput,
  type OpenSessionResult,
  SessionCloseTimeoutError,
  SessionNotFoundError,
  type StartTurnInput,
  type SteerTurnResult,
} from './contract.js';
import { evaluateIsolationCapabilities } from './isolation.js';
import { type JsonObject, JsonRpcStdioTransport, type NativeSandbox, protectedProviderPaths, providerInvocation, type SpawnFunction, type WireFormat } from './json-rpc-stdio.js';
import { descendants, killSurvivors } from './process-tree.js';
import { makeApprovalRef, requestKey } from './protocol-utils.js';

const packageVersion: string = createRequire(import.meta.url)('../package.json').version;

type TerminalType = 'turn.completed' | 'turn.cancelled' | 'turn.failed';
type TerminalPayload<T extends TerminalType> = Omit<
  Extract<AgoraEvent, { type: T }>,
  'type' | 'hostSessionId' | 'turnId' | 'timestamp'
>;

export interface BaseActiveTurn {
  readonly turnId: string;
  state: 'starting' | 'running' | 'cancelling' | 'ended';
  cancelRequested: boolean;
  readonly queue: AsyncPushQueue;
  cleanupAbort?: () => void;
}

export interface BaseSessionState<TTurn extends BaseActiveTurn> {
  readonly confirmedModel?: string;
  readonly hostSessionId: string;
  readonly nativeSessionId: string;
  readonly connectionInstanceId: string;
  readonly connectionGeneration: number;
  readonly capabilities: EffectiveSessionCapabilities;
  closing: boolean;
  reconciliationRequired?: boolean;
  activeTurn: TTurn | null;
}

/**
 * Shared lifecycle base for all AgentSessionProvider implementations:
 * per-hostSessionId open/close serialization, monotonic connection generations,
 * active-turn exclusivity, pre-abort guard, AbortSignal cleanup, and ref validation.
 */
export abstract class BaseSessionProvider<
  TSession extends BaseSessionState<TTurn>,
  TTurn extends BaseActiveTurn,
> implements AgentSessionProvider {
  abstract readonly kind: EngineKind;
  protected readonly sessions = new Map<string, TSession>();
  private readonly sessionOpChains = new Map<string, Promise<void>>();
  private nextConnectionGeneration = 1;

  openSession(input: OpenSessionInput, signal?: AbortSignal): Promise<OpenSessionResult> {
    return this.runSessionOp(input.hostSessionId, () => this.openSessionUnlocked(input, signal));
  }

  closeSession(hostSessionId: string): Promise<void> {
    return this.runSessionOp(hostSessionId, () => this.closeSessionUnlocked(hostSessionId));
  }

  isSessionReusable(hostSessionId: string): boolean {
    const session = this.sessions.get(hostSessionId);
    return !!session && !session.closing && !session.reconciliationRequired;
  }

  abstract startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent>;
  abstract steerTurn(
    hostSessionId: string,
    turnId: string,
    text: string,
    options?: import('./contract.js').SteerTurnOptions,
  ): Promise<SteerTurnResult>;
  abstract cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult>;
  abstract respondApproval(
    hostSessionId: string,
    ref: NativeApprovalRef,
    decision: ApprovalDecision,
  ): Promise<ApprovalDeliveryResult>;

  protected abstract openSessionUnlocked(input: OpenSessionInput, signal?: AbortSignal): Promise<OpenSessionResult>;
  protected abstract closeSessionUnlocked(hostSessionId: string): Promise<void>;

  protected runSessionOp<T>(hostSessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionOpChains.get(hostSessionId) ?? Promise.resolve();
    // The previous operation's failure went to its own caller. This one runs after it either way.
    const next = prev.catch(() => {}).then(fn);
    const tail = next.then(() => undefined, () => undefined);
    this.sessionOpChains.set(hostSessionId, tail);
    void tail.finally(() => {
      if (this.sessionOpChains.get(hostSessionId) === tail) this.sessionOpChains.delete(hostSessionId);
    });
    return next;
  }

  protected allocateConnection(input: OpenSessionInput): { connectionGeneration: number; connectionInstanceId: string } {
    const connectionGeneration = input.connectionGeneration ?? this.nextConnectionGeneration++;
    this.nextConnectionGeneration = Math.max(this.nextConnectionGeneration, connectionGeneration + 1);
    return { connectionGeneration, connectionInstanceId: randomUUID() };
  }

  protected requireSession(hostSessionId: string): TSession {
    const session = this.sessions.get(hostSessionId);
    if (!session) throw new SessionNotFoundError(hostSessionId);
    return session;
  }

  protected runTurn(
    hostSessionId: string,
    input: StartTurnInput,
    signal: AbortSignal | undefined,
    init: (session: TSession, base: BaseActiveTurn) => TTurn,
    launch: (session: TSession, turn: TTurn) => void,
  ): AsyncIterable<AgoraEvent> {
    const session = this.requireSession(hostSessionId);
    if (session.closing) throw new Error(`Session ${hostSessionId} is closing`);
    if (session.reconciliationRequired) {
      throw new Error(
        `Session ${hostSessionId} has an unknown prior turn outcome and requires reconciliation / closeSession before reuse`,
      );
    }
    if (session.activeTurn && session.activeTurn.state !== 'ended') {
      throw new Error(`Session ${hostSessionId} already has an active turn (${session.activeTurn.turnId})`);
    }

    const queue = new AsyncPushQueue();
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

    const turn = init(session, { turnId: input.turnId, state: 'running', cancelRequested: false, queue });
    session.activeTurn = turn;
    if (signal) {
      const onAbort = () => void this.cancelTurn(hostSessionId, turn.turnId);
      signal.addEventListener('abort', onAbort, { once: true });
      turn.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }
    launch(session, turn);

    return {
      [Symbol.asyncIterator]: () => {
        const inner = queue[Symbol.asyncIterator]();
        return {
          async next() {
            const res = await inner.next();
            if (res.done) turn.cleanupAbort?.();
            return res;
          },
        };
      },
    };
  }

  protected beginCancelTurn(hostSessionId: string, turnId: string) {
    const session = this.requireSession(hostSessionId);
    const active = session.activeTurn;
    if (!active || active.turnId !== turnId || active.state === 'ended') return null;
    if (active.state === 'cancelling') return { session, active, alreadyCancelling: true };
    active.state = 'cancelling';
    active.cancelRequested = true;
    return { session, active, alreadyCancelling: false };
  }

  protected isRefValidForSession(session: TSession, ref: NativeApprovalRef): boolean {
    const active = session.activeTurn;
    return (
      ref.connectionInstanceId === session.connectionInstanceId &&
      ref.connectionGeneration === session.connectionGeneration &&
      active !== null &&
      active.state !== 'ended' &&
      active.turnId === ref.turnId
    );
  }

  protected emitTurnStarted(hostSessionId: string, turn: TTurn, nativeTurnOrRpcId?: NativeRequestId): void {
    turn.queue.push({
      type: 'turn.started',
      hostSessionId,
      turnId: turn.turnId,
      ...(nativeTurnOrRpcId !== undefined ? { nativeTurnOrRpcId } : {}),
      timestamp: Date.now(),
    });
  }

  protected finishWith<T extends TerminalType>(
    hostSessionId: string,
    turn: TTurn,
    type: T,
    payload: TerminalPayload<T>,
  ): void {
    turn.cleanupAbort?.();
    turn.state = 'ended';
    turn.queue.push({ type, hostSessionId, turnId: turn.turnId, ...payload, timestamp: Date.now() } as AgoraEvent);
    turn.queue.finish();
  }

  protected makeOpenResult(session: TSession, resumed: boolean): OpenSessionResult {
    return {
      nativeSessionId: session.nativeSessionId,
      connectionInstanceId: session.connectionInstanceId,
      connectionGeneration: session.connectionGeneration,
      resumed,
      capabilities: session.capabilities,
      ...(session.confirmedModel ? { confirmedModel: session.confirmedModel } : {}),
    };
  }
}

export interface StdioAdapterBaseOptions {
  readonly command?: string;
  readonly extraArgs?: readonly string[];
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly requestTimeoutMs?: number;
  readonly spawnFn?: SpawnFunction;
  readonly onEnvelope?: (hostSessionId: string, direction: 'inbound' | 'outbound', envelope: JsonObject) => void;
}

export interface PendingApprovalBase {
  readonly id: NativeRequestId;
  readonly turnId: string;
  responded: boolean;
}

export interface StdioActiveTurn extends BaseActiveTurn {
  accumulatedText: string;
  latestUsage?: UsageSnapshot;
}

export interface StdioSessionState<
  TTurn extends StdioActiveTurn,
  TPending extends PendingApprovalBase,
> extends BaseSessionState<TTurn> {
  readonly cwd: string;
  readonly transport: JsonRpcStdioTransport;
  readonly pendingApprovals: Map<string, TPending>;
  readonly onCleanup?: () => void;
}

export interface StdioSpawnConfig {
  readonly command: string;
  readonly args: readonly string[];
  readonly includeJsonRpcVersionField: boolean;
  readonly nativeSandbox: NativeSandbox;
  /** The engine's environment. The Daemon's own is used when it is left out. */
  readonly env?: NodeJS.ProcessEnv;
  readonly wire?: WireFormat;
  readonly onCleanup?: () => void;
}

type StdioBaseKeys =
  | 'hostSessionId'
  | 'connectionInstanceId'
  | 'connectionGeneration'
  | 'cwd'
  | 'transport'
  | 'pendingApprovals'
  | 'onCleanup'
  | 'closing'
  | 'activeTurn';

/**
 * Shared base for stdio JSON-RPC subprocess adapters (Codex app-server & AGY ACP).
 * Centralizes open/close templates, close-after-exit guards, transport wiring,
 * isolation evaluation, approval correlation/cleanup, and subprocess exit handling.
 */
export abstract class StdioSessionProviderBase<
  TOptions extends StdioAdapterBaseOptions,
  TSession extends StdioSessionState<TTurn, TPending>,
  TTurn extends StdioActiveTurn,
  TPending extends PendingApprovalBase,
> extends BaseSessionProvider<TSession, TTurn> {
  protected abstract readonly processExitCode: string;
  protected abstract readonly processDisplayName: string;
  protected readonly includeUsageOnProcessExit: boolean = false;
  private readonly pendingShutdowns = new Map<
    string,
    { readonly connectionInstanceId: string; readonly transport: JsonRpcStdioTransport; readonly onCleanup?: () => void }
  >();

  constructor(protected readonly options: TOptions) {
    super();
  }

  protected abstract buildSpawnConfig(input: OpenSessionInput, cwd: string): StdioSpawnConfig;
  protected abstract initializeSession(
    input: OpenSessionInput,
    cwd: string,
    transport: JsonRpcStdioTransport,
    signal?: AbortSignal,
  ): Promise<{ session: Omit<TSession, StdioBaseKeys>; resumed: boolean }>;
  protected abstract handleNotification(session: TSession, method: string, params: JsonObject): void;
  protected abstract handleServerRequest(
    session: TSession,
    id: NativeRequestId,
    method: string,
    params: JsonObject,
  ): void;
  protected abstract beforeCloseTransport(session: TSession): Promise<void> | void;
  protected onBeforeTransportExit(_session: TSession, _active: TTurn): void {}

  override isSessionReusable(hostSessionId: string): boolean {
    return super.isSessionReusable(hostSessionId) && this.sessions.get(hostSessionId)!.transport.isAlive;
  }

  protected clientInfo(): JsonObject {
    return { name: this.options.clientName ?? 'agent-agora', version: this.options.clientVersion ?? packageVersion };
  }

  protected override async openSessionUnlocked(
    input: OpenSessionInput,
    signal?: AbortSignal,
  ): Promise<OpenSessionResult> {
    await this.ensurePendingShutdownCleared(input.hostSessionId, false);
    if (this.sessions.has(input.hostSessionId)) await this.closeSessionUnlocked(input.hostSessionId);

    const { connectionGeneration, connectionInstanceId } = this.allocateConnection(input);
    const cwd = resolve(input.cwd);
    const temp=input.temporaryDirectory;
    if (temp!==undefined) {
      const info=lstatSync(temp);
      const {projectRoots,sharedReadOnlyDeps}=input.principal.fileScope;
      const roots=[cwd,...projectRoots,...sharedReadOnlyDeps,...protectedProviderPaths()];
      if (input.permissionMode!=='plan' || !info.isDirectory() || realpathSync(temp)!==temp ||
          (info.mode & 0o077)!==0 || info.uid!==process.getuid?.() || roots.some(path=>{
            const root=lstatSync(path,{throwIfNoEntry:false})?realpathSync(path):resolve(path);
            return root===temp || root.startsWith(temp+sep) || temp.startsWith(root+sep);
          })) throw new Error('Expected a private temporary directory outside project and protected paths');
    }
    // All engines start their stdio servers as separate processes outside the command sandbox.
    input={...input,mcpServers:input.mcpServers.map(server=>server.transport==='stdio'
      ? {...server,...providerInvocation(server.command,server.args)} : server)};
    const spawnConfig = this.buildSpawnConfig(input, cwd);

    let sessionRef: TSession | null = null;
    let transport: JsonRpcStdioTransport;
    try {
      transport = new JsonRpcStdioTransport({
        command: spawnConfig.command,
        args: spawnConfig.args,
        nativeSandbox: spawnConfig.nativeSandbox,
        cwd,
        env: input.temporaryDirectory ? {
          ...(spawnConfig.env ?? process.env), TMPDIR:input.temporaryDirectory, TMP:input.temporaryDirectory,
          TEMP:input.temporaryDirectory, PYTHONDONTWRITEBYTECODE:'1',
        } : spawnConfig.env,
        ...(spawnConfig.wire ? { wire: spawnConfig.wire } : {}),
        includeJsonRpcVersionField: spawnConfig.includeJsonRpcVersionField,
        idStyle: 'number',
        defaultRequestTimeoutMs: this.options.requestTimeoutMs ?? 120_000,
        spawnFn: this.options.spawnFn,
        onEnvelope: (direction, envelope) => this.options.onEnvelope?.(input.hostSessionId, direction, envelope),
        onNotification: (method, payload) => sessionRef && this.handleNotification(sessionRef, method, payload),
        onServerRequest: (id, method, payload) => sessionRef && this.handleServerRequest(sessionRef, id, method, payload),
        onExit: ({ code, signal: exitSignal, stderrTail }) =>
          sessionRef && this.handleTransportExit(sessionRef, code, exitSignal, stderrTail),
      });
    } catch (error) {
      spawnConfig.onCleanup?.();
      throw error;
    }

    try {
      const { session: extra, resumed } = await this.initializeSession(input, cwd, transport, signal);
      const session = {
        ...extra,
        hostSessionId: input.hostSessionId,
        connectionInstanceId,
        connectionGeneration,
        cwd,
        transport,
        pendingApprovals: new Map<string, TPending>(),
        ...(spawnConfig.onCleanup ? { onCleanup: spawnConfig.onCleanup } : {}),
        closing: false,
        activeTurn: null,
      } as unknown as TSession;
      sessionRef = session;
      this.sessions.set(input.hostSessionId, session);
      return this.makeOpenResult(session, resumed);
    } catch (error) {
      await this.closeTransportOrDefer(input.hostSessionId, connectionInstanceId, transport, spawnConfig.onCleanup);
      throw error;
    }
  }

  protected evaluateStdioIsolation(
    input: OpenSessionInput,
    cwd: string,
    engineVersion: string,
    extra: { readonly settingsProfileIsolated?: boolean } = {},
  ): EffectiveSessionCapabilities {
    return evaluateIsolationCapabilities({
      engineKind: this.kind,
      engineVersion,
      cwd,
      fileScope: input.principal.fileScope,
      sandboxRequested: true,
      settingsProfileIsolated: extra.settingsProfileIsolated,
      steer: true,
      interactiveApproval: true,
    });
  }

  protected lookupPendingApproval(hostSessionId: string, ref: NativeApprovalRef) {
    const session = this.requireSession(hostSessionId);
    if (!this.isRefValidForSession(session, ref)) return null;
    const key = requestKey(ref.nativeRequestId);
    const pending = session.pendingApprovals.get(key);
    return pending && !pending.responded && pending.turnId === ref.turnId ? { session, key, pending } : null;
  }

  protected respondPendingApproval(
    session: TSession,
    key: string,
    pending: TPending,
    result: JsonObject,
    deleteBeforeSend = false,
  ): ApprovalDeliveryResult {
    pending.responded = true;
    if (deleteBeforeSend) session.pendingApprovals.delete(key);
    try {
      session.transport.respondResult(pending.id, result);
      return 'sent_unconfirmed';
    } catch {
      session.pendingApprovals.delete(key);
      return 'stale';
    }
  }

  protected emitApprovalResolved(
    session: TSession,
    turn: TTurn,
    id: NativeRequestId,
    deliveryState: 'sent_unconfirmed' | 'engine_confirmed' | 'closed_unknown',
    reason?: string,
  ): void {
    turn.queue.push({
      type: 'approval.resolved',
      hostSessionId: session.hostSessionId,
      turnId: turn.turnId,
      ref: makeApprovalRef(session, turn.turnId, id),
      deliveryState,
      ...(reason ? { reason } : {}),
      timestamp: Date.now(),
    });
  }

  protected pushMappedEvents(active: TTurn, events: readonly AgoraEvent[], onEvent?: (ev: AgoraEvent) => void): void {
    for (const ev of events) {
      onEvent?.(ev);
      if (ev.type === 'message.delta') active.accumulatedText += ev.delta;
      active.queue.push(ev);
    }
  }

  protected closeLeftoverPendingApprovals(session: TSession, turn: TTurn): void {
    for (const [key, pending] of session.pendingApprovals.entries()) {
      if (pending.turnId !== turn.turnId) continue;
      session.pendingApprovals.delete(key);
      this.emitApprovalResolved(session, turn, pending.id, 'closed_unknown', 'turn_ended');
    }
  }

  protected declinePendingApprovals(
    session: TSession,
    onDecline: (pending: TPending) => void,
    turnCtx?: { readonly turn: TTurn; readonly reason: string; readonly deleteEntry?: boolean },
  ): void {
    for (const [key, pending] of session.pendingApprovals.entries()) {
      if (pending.responded || (turnCtx && pending.turnId !== turnCtx.turn.turnId)) continue;
      pending.responded = true;
      if (turnCtx?.deleteEntry) session.pendingApprovals.delete(key);
      try {
        onDecline(pending);
      } catch {
        // ignore if transport already closed
      }
      if (turnCtx) this.emitApprovalResolved(session, turnCtx.turn, pending.id, 'sent_unconfirmed', turnCtx.reason);
    }
    if (!turnCtx) session.pendingApprovals.clear();
  }

  private clearShutdownIfMatching(hostSessionId: string, connectionInstanceId: string): void {
    if (this.pendingShutdowns.get(hostSessionId)?.connectionInstanceId === connectionInstanceId) {
      this.pendingShutdowns.delete(hostSessionId);
    }
  }

  private async ensurePendingShutdownCleared(hostSessionId: string, attemptClose: boolean): Promise<void> {
    const pending = this.pendingShutdowns.get(hostSessionId);
    if (!pending) return;
    if (pending.transport.exitConfirmed) {
      this.pendingShutdowns.delete(hostSessionId);
      return;
    }
    if (!attemptClose || !(await pending.transport.close())) {
      throw new SessionCloseTimeoutError(hostSessionId, pending.connectionInstanceId);
    }
    this.clearShutdownIfMatching(hostSessionId, pending.connectionInstanceId);
  }

  private async closeTransportOrDefer(
    hostSessionId: string,
    connectionInstanceId: string,
    transport: JsonRpcStdioTransport,
    onCleanup?: () => void,
  ): Promise<boolean> {
    if (await transport.close()) {
      onCleanup?.();
      return true;
    }
    this.pendingShutdowns.set(hostSessionId, { connectionInstanceId, transport, onCleanup });
    void transport.waitForExit().finally(() => {
      this.clearShutdownIfMatching(hostSessionId, connectionInstanceId);
      onCleanup?.();
    });
    return false;
  }

  private usageOnExit(active: TTurn): { usage?: UsageSnapshot } {
    return this.includeUsageOnProcessExit && active.latestUsage ? { usage: active.latestUsage } : {};
  }

  private finishClosedTurn(session: TSession, active: TTurn, confirmed: boolean): void {
    this.finishWith(session.hostSessionId, active, 'turn.cancelled', {
      reason: 'session_closed',
      nativeStatus: confirmed ? 'process_terminated' : 'disconnected_unknown',
      cancelRequested: true,
      executionOutcomeUnknown: true,
      ...this.usageOnExit(active),
    });
  }

  protected override async closeSessionUnlocked(hostSessionId: string): Promise<void> {
    await this.ensurePendingShutdownCleared(hostSessionId, true);
    const session = this.sessions.get(hostSessionId);
    if (!session) return;
    session.closing = true;
    this.sessions.delete(hostSessionId);

    // A running turn can own commands that outlive the engine. A confirmed stop has to cover them too.
    // Closing the session can already end their parent, and an orphan is no longer found below the engine.
    const active = session.activeTurn;
    const { pid } = session.transport;
    const list = async () => active && (active.state !== 'ended' || session.reconciliationRequired) && pid ? descendants(pid) : [];
    const before = await list();
    await this.beforeCloseTransport(session);
    const after = await list();

    // Wait for confirmed OS exit BEFORE emitting turn.cancelled, cleaning up settings, or allowing reopen.
    const exited = await this.closeTransportOrDefer(
      hostSessionId,
      session.connectionInstanceId,
      session.transport,
      session.onCleanup,
    );
    const ended = await killSurvivors([...before ?? [], ...after ?? []]) && before !== null && after !== null;
    // The terminal event releases the write lock, so it follows the last command, not the engine.
    const settle = () => {
      if (active && active.state !== 'ended') this.finishClosedTurn(session, active, ended);
    };
    if (!exited) {
      void session.transport.waitForExit().then(settle);
      throw new SessionCloseTimeoutError(hostSessionId, session.connectionInstanceId);
    }
    settle();
  }

  protected handleTransportExit(
    session: TSession,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;
    this.onBeforeTransportExit(session, active);

    if (session.closing) {
      // closeSessionUnlocked settles this turn. Detached, its rejected request cannot settle it first.
      session.activeTurn = null;
    } else if (active.state === 'cancelling' || active.cancelRequested) {
      this.finishWith(session.hostSessionId, active, 'turn.cancelled', {
        reason: `process_exited_during_cancel(code=${String(code)},signal=${String(signal)})`,
        nativeStatus: 'disconnected_unknown',
        cancelRequested: true,
        executionOutcomeUnknown: true,
        ...this.usageOnExit(active),
      });
    } else {
      this.finishWith(session.hostSessionId, active, 'turn.failed', {
        code: this.processExitCode,
        message: `${this.processDisplayName} exited unexpectedly (code=${String(code)}, signal=${String(signal)})${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`,
        retriable: true,
        nativeStatus: 'process_exited',
        executionOutcomeUnknown: true,
      });
    }
  }
}
