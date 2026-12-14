import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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
  AdapterCapabilityError,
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
  type AcpPermissionOption,
  type AgyUpdateTracker,
  createAgyUpdateTracker,
  mapAcpPermissionRequestToEvent,
  mapAcpSessionUpdateToEvents,
  mapAcpTurnUsageBucket,
  mapMcpServersToAcp,
  resolveAcpPermissionOption,
} from './agy-event-mapper.js';

export interface AgyAcpAdapterOptions {
  readonly command?: string;
  readonly processPerSession?: boolean;
  readonly enableSandbox?: boolean;
  readonly disableTelemetry?: boolean;
  /**
   * When true (default for real subprocesses), materializes an Agora-owned
   * settings.json under `~/.gemini/antigravity-cli/<cli_dir_name>/` so user-local
   * settings (`always-proceed`, `allowNonWorkspaceAccess: true`) never silently
   * bypass Agora isolation or approval boundaries while still reusing OAuth login.
   */
  readonly isolateSettingsProfile?: boolean;
  readonly extraArgs?: readonly string[];
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly requestTimeoutMs?: number;
  readonly verifiedWriteIsolationOverride?: VerifiedWriteIsolation;
  readonly verifiedReadIsolationOverride?: VerifiedReadIsolation;
  readonly spawnFn?: SpawnFunction;
  readonly onEnvelope?: (hostSessionId: string, direction: 'inbound' | 'outbound', envelope: JsonObject) => void;
}

interface PendingAcpPermission {
  readonly id: NativeRequestId;
  readonly turnId: string;
  readonly options: readonly AcpPermissionOption[];
  responded: boolean;
}

interface ActiveAgyTurn {
  readonly turnId: string;
  promptRpcId?: NativeRequestId;
  state: 'running' | 'cancelling' | 'ended';
  cancelRequested: boolean;
  usageSettled: boolean;
  readonly queue: AsyncPushQueue<AgoraEvent>;
  readonly tracker: AgyUpdateTracker;
  accumulatedText: string;
  latestUsage?: UsageSnapshot;
  cleanupAbort?: () => void;
}

interface MutableCumulativeTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  hasAny: boolean;
}

interface AgySessionState {
  readonly hostSessionId: string;
  readonly nativeSessionId: string;
  readonly connectionInstanceId: string;
  readonly connectionGeneration: number;
  readonly resumed: boolean;
  readonly cwd: string;
  readonly capabilities: EffectiveSessionCapabilities;
  readonly transport: JsonRpcStdioTransport;
  readonly pendingPermissions: Map<string, PendingAcpPermission>;
  readonly cumulativeTotals: MutableCumulativeTotals;
  readonly isolatedSettingsDir?: string;
  closing: boolean;
  activeTurn: ActiveAgyTurn | null;
}

function requestKey(id: NativeRequestId): string {
  return `${typeof id}:${String(id)}`;
}

function asRecord(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function mapEffortToAgyThoughtLevel(effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'): string {
  switch (effort) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    case 'max':
      return 'max';
  }
}

function mapPermissionModeToAgyMode(mode: PermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'ask':
      return 'default';
    case 'auto-edit':
      return 'accept-edits';
    case 'yolo':
      return 'auto';
  }
}

function accumulateTurnUsage(totals: MutableCumulativeTotals, turnUsage: TokenUsageBreakdown): TokenUsageBreakdown {
  if (turnUsage.inputTokens !== undefined) {
    totals.inputTokens += turnUsage.inputTokens;
    totals.hasAny = true;
  }
  if (turnUsage.outputTokens !== undefined) {
    totals.outputTokens += turnUsage.outputTokens;
    totals.hasAny = true;
  }
  if (turnUsage.cachedInputTokens !== undefined) {
    totals.cachedInputTokens += turnUsage.cachedInputTokens;
    totals.hasAny = true;
  }
  if (turnUsage.reasoningOutputTokens !== undefined) {
    totals.reasoningOutputTokens += turnUsage.reasoningOutputTokens;
    totals.hasAny = true;
  }
  if (turnUsage.totalTokens !== undefined) {
    totals.totalTokens += turnUsage.totalTokens;
    totals.hasAny = true;
  }
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cachedInputTokens: totals.cachedInputTokens,
    reasoningOutputTokens: totals.reasoningOutputTokens,
    totalTokens: totals.totalTokens,
  };
}

/**
 * AgyAcpAdapter — Latest `agy acp --process-per-session` adapter (ACP v1, no legacy fallback).
 * Strictly asserts `_meta.antigravity.systemPrompt.append === true` on handshake,
 * enforces non-widening ACP permission selection, preserves native terminal outcomes on cancel races,
 * accumulates honest session usage, and waits for process exit on closeSession.
 */
export class AgyAcpAdapter implements AgentSessionProvider {
  readonly kind = 'agy-acp' as const;
  private readonly options: AgyAcpAdapterOptions;
  private readonly sessions = new Map<string, AgySessionState>();
  private readonly pendingShutdowns = new Map<
    string,
    {
      readonly connectionInstanceId: string;
      readonly transport: JsonRpcStdioTransport;
      readonly isolatedSettingsDir?: string;
    }
  >();
  private readonly sessionOpChains = new Map<string, Promise<void>>();
  private nextConnectionGeneration = 1;

  constructor(options: AgyAcpAdapterOptions = {}) {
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
    const enableSandbox = this.options.enableSandbox !== false;

    const addDirs = new Set<string>();
    for (const root of [...input.principal.fileScope.projectRoots, ...input.principal.fileScope.sharedReadOnlyDeps]) {
      const normalized = resolve(root);
      if (normalized !== cwd) addDirs.add(normalized);
    }

    const args: string[] = ['acp'];
    if (this.options.processPerSession !== false) args.push('--process-per-session');
    if (enableSandbox) args.push('--sandbox');
    if (this.options.disableTelemetry !== false) args.push('--disable-telemetry');
    for (const dir of addDirs) args.push('--add-dir', dir);

    // Materialize an isolated Agora-controlled settings.json via --cli_dir_name for real
    // subprocesses so personal user settings (e.g. always-proceed / allowNonWorkspaceAccess)
    // cannot silently defeat Agora's write sandbox or interactive approval gates.
    let isolatedSettingsDir: string | undefined;
    const shouldIsolateSettings = this.options.isolateSettingsProfile ?? !this.options.spawnFn;
    if (shouldIsolateSettings) {
      const cliDirName = `agora-session-${randomUUID().slice(0, 12)}`;
      isolatedSettingsDir = join(homedir(), '.gemini', 'antigravity-cli', cliDirName);
      mkdirSync(isolatedSettingsDir, { recursive: true });
      const toolPermission = input.permissionMode === 'yolo' ? 'proceed-in-sandbox' : 'request-review';
      writeFileSync(
        join(isolatedSettingsDir, 'settings.json'),
        JSON.stringify(
          {
            agentMode:
              mapPermissionModeToAgyMode(input.permissionMode) === 'default'
                ? ''
                : mapPermissionModeToAgyMode(input.permissionMode),
            toolPermission,
            enableTerminalSandbox: enableSandbox,
            allowNonWorkspaceAccess: false,
            trustedWorkspaces: [cwd, ...addDirs],
          },
          null,
          2,
        ) + '\n',
      );
      args.push(`--cli_dir_name=${cliDirName}`);
    }

    if (this.options.extraArgs) args.push(...this.options.extraArgs);

    let sessionRef: AgySessionState | null = null;
    const transport = new JsonRpcStdioTransport({
      command: this.options.command ?? 'agy',
      args,
      cwd,
      includeJsonRpcVersionField: true,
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
      const initResult = await transport.request<JsonObject>(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: {
            name: this.options.clientName ?? 'agent-agora',
            version: this.options.clientVersion ?? '0.1.0',
          },
        },
        { signal },
      );

      const agentInfo = asRecord(asRecord(initResult)?.agentInfo);
      const engineVersion = typeof agentInfo?.version === 'string' ? agentInfo.version : 'unknown';
      const agentCaps = asRecord(asRecord(initResult)?.agentCapabilities);
      const antigravityMeta = asRecord(asRecord(agentCaps?._meta)?.antigravity);
      const systemPromptAppend = asRecord(antigravityMeta?.systemPrompt)?.append === true;

      if (!systemPromptAppend) {
        throw new AdapterCapabilityError(
          this.kind,
          `AGY ACP server (${engineVersion}) does not advertise _meta.antigravity.systemPrompt.append === true. Upgrade agy to >= 1.5.`,
        );
      }

      const capabilities = evaluateIsolationCapabilities({
        engineKind: this.kind,
        engineVersion,
        cwd,
        requestedIsolationMode: input.requestedIsolationMode,
        fileScope: input.principal.fileScope,
        sandboxRequested: enableSandbox,
        // Explicitly passing isolateSettingsProfile: false degrades isolation to unknown.
        settingsProfileIsolated: this.options.isolateSettingsProfile === false ? false : true,
        ...(this.options.verifiedWriteIsolationOverride !== undefined
          ? { verifiedWriteIsolation: this.options.verifiedWriteIsolationOverride }
          : {}),
        ...(this.options.verifiedReadIsolationOverride !== undefined
          ? { verifiedReadIsolation: this.options.verifiedReadIsolationOverride }
          : {}),
        steer: true,
        interactiveApproval: true,
      });

      const acpMcpServers = mapMcpServersToAcp(input.mcpServers);
      const sessionMeta: JsonObject = {
        antigravity: {
          systemPrompt: { append: input.systemPrompt },
        },
      };

      const sessionCaps = asRecord(agentCaps?.sessionCapabilities) ?? asRecord(agentCaps?.session_capabilities);
      let sessionResp: JsonObject;
      let nativeSessionId: string;
      let resumed = false;

      if (input.resumeNativeSessionId) {
        const resumeMethod = sessionCaps?.resume !== undefined ? 'session/resume' : 'session/load';
        sessionResp = await transport.request<JsonObject>(
          resumeMethod,
          {
            sessionId: input.resumeNativeSessionId,
            cwd,
            mcpServers: acpMcpServers,
            _meta: sessionMeta,
          },
          { signal },
        );
        const explicitReturnedId = asString(asRecord(sessionResp)?.sessionId);
        // ACP v1 session/resume & session/load may return `{ configOptions, modes }` without echoing sessionId;
        // an RPC success acknowledges the requested sessionId, while a different explicit ID indicates replacement.
        nativeSessionId = explicitReturnedId ?? input.resumeNativeSessionId;
        resumed = explicitReturnedId === undefined || explicitReturnedId === input.resumeNativeSessionId;
      } else {
        sessionResp = await transport.request<JsonObject>(
          'session/new',
          {
            cwd,
            mcpServers: acpMcpServers,
            _meta: sessionMeta,
          },
          { signal },
        );
        const returnedId = asString(asRecord(sessionResp)?.sessionId) ?? '';
        if (!returnedId) {
          throw new Error('ACP session/new response did not return sessionId');
        }
        nativeSessionId = returnedId;
        resumed = false;
      }

      await this.applySessionOptions(transport, nativeSessionId, sessionResp, input, signal);

      const session: AgySessionState = {
        hostSessionId: input.hostSessionId,
        nativeSessionId,
        connectionInstanceId,
        connectionGeneration,
        resumed,
        cwd,
        capabilities,
        transport,
        pendingPermissions: new Map(),
        cumulativeTotals: {
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
          hasAny: false,
        },
        ...(isolatedSettingsDir ? { isolatedSettingsDir } : {}),
        closing: false,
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
      if (exited) {
        if (isolatedSettingsDir) {
          rmSync(isolatedSettingsDir, { recursive: true, force: true });
        }
      } else {
        this.registerPendingShutdown(input.hostSessionId, connectionInstanceId, transport, isolatedSettingsDir);
      }
      throw error;
    }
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

    const activeTurn: ActiveAgyTurn = {
      turnId: input.turnId,
      state: 'running',
      cancelRequested: false,
      usageSettled: false,
      queue,
      tracker: createAgyUpdateTracker(),
      accumulatedText: '',
    };
    // Register activeTurn BEFORE writing session/prompt so immediate inbound updates/requests never drop.
    session.activeTurn = activeTurn;

    const { id: promptRpcId, promise: promptPromise } = session.transport.sendRequestWithId<JsonObject>(
      'session/prompt',
      {
        sessionId: session.nativeSessionId,
        prompt: [{ type: 'text', text: input.prompt }],
      },
      // Do not time out long-running model turns at the RPC transport layer; caller controls timeout/cancel.
      // Emit turn.started in preWrite (after ID allocation, BEFORE writing bytes) so synchronous
      // replies never enqueue session/update events ahead of turn.started.
      {
        timeoutMs: 0,
        preWrite: (allocatedId) => {
          activeTurn.promptRpcId = allocatedId;
          queue.push({
            type: 'turn.started',
            hostSessionId,
            turnId: input.turnId,
            nativeTurnOrRpcId: allocatedId,
            timestamp: Date.now(),
          });
        },
      },
    );
    activeTurn.promptRpcId = promptRpcId;

    const onAbort = () => {
      void this.cancelTurn(hostSessionId, input.turnId);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      activeTurn.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }

    void promptPromise
      .then((result) => {
        activeTurn.cleanupAbort?.();
        if (session.activeTurn !== activeTurn || activeTurn.state === 'ended') return;
        const stopReason = typeof asRecord(result)?.stopReason === 'string' ? (result.stopReason as string) : 'end_turn';
        activeTurn.state = 'ended';

        // Close any leftover pending permissions cleanly.
        for (const [key, pending] of session.pendingPermissions.entries()) {
          if (pending.turnId === activeTurn.turnId) {
            session.pendingPermissions.delete(key);
            activeTurn.queue.push({
              type: 'approval.resolved',
              hostSessionId,
              turnId: activeTurn.turnId,
              ref: this.makeApprovalRef(session, activeTurn.turnId, pending.id),
              deliveryState: 'closed_unknown',
              reason: 'turn_ended',
              timestamp: Date.now(),
            });
          }
        }

        // Settle usage ONCE across ALL terminal outcomes (including cancelled turns that report usage!)
        // BEFORE branching on stopReason, so sessionCumulativeUsage never drops cancelled-turn tokens.
        const finalUsage = this.settleTurnUsage(session, activeTurn, asRecord(result)?.usage);

        // Preserve authoritative engine stopReason even if cancelTurn raced with natural completion!
        if (stopReason === 'cancelled') {
          queue.push({
            type: 'turn.cancelled',
            hostSessionId,
            turnId: input.turnId,
            reason: stopReason,
            nativeStatus: stopReason,
            cancelRequested: activeTurn.cancelRequested,
            ...(activeTurn.accumulatedText ? { finalText: activeTurn.accumulatedText } : {}),
            ...(finalUsage ? { usage: finalUsage } : {}),
            timestamp: Date.now(),
          });
        } else {
          if (activeTurn.accumulatedText.length > 0) {
            queue.push({
              type: 'message.final',
              hostSessionId,
              turnId: input.turnId,
              text: activeTurn.accumulatedText,
              timestamp: Date.now(),
            });
          }
          queue.push({
            type: 'turn.completed',
            hostSessionId,
            turnId: input.turnId,
            finalText: activeTurn.accumulatedText,
            stopReason,
            nativeStatus: stopReason,
            ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
            ...(finalUsage ? { usage: finalUsage } : {}),
            timestamp: Date.now(),
          });
        }
        queue.finish();
      })
      .catch((error) => {
        activeTurn.cleanupAbort?.();
        if (session.activeTurn !== activeTurn || activeTurn.state === 'ended') return;
        const wasCancelling = activeTurn.state === 'cancelling' || activeTurn.cancelRequested;
        activeTurn.state = 'ended';
        const finalUsage = this.settleTurnUsage(session, activeTurn, undefined);

        if (error instanceof AdapterRpcError) {
          queue.push({
            type: 'turn.failed',
            hostSessionId,
            turnId: input.turnId,
            code: 'AGY_PROMPT_FAILED',
            message: error.message,
            retriable: false,
            nativeStatus: 'rpc_error',
            ...(wasCancelling ? { cancelRequested: true } : {}),
            timestamp: Date.now(),
          });
        } else if (wasCancelling) {
          queue.push({
            type: 'turn.cancelled',
            hostSessionId,
            turnId: input.turnId,
            reason: 'cancelled_with_rpc_abort',
            nativeStatus: 'disconnected_unknown',
            cancelRequested: true,
            executionOutcomeUnknown: true,
            ...(activeTurn.accumulatedText ? { finalText: activeTurn.accumulatedText } : {}),
            ...(finalUsage ? { usage: finalUsage } : {}),
            timestamp: Date.now(),
          });
        } else {
          queue.push({
            type: 'turn.failed',
            hostSessionId,
            turnId: input.turnId,
            code: 'AGY_PROMPT_FAILED',
            message: error instanceof Error ? error.message : String(error),
            retriable: false,
            nativeStatus: 'unknown',
            executionOutcomeUnknown: true,
            timestamp: Date.now(),
          });
        }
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
    if (!active || active.turnId !== turnId || active.state !== 'running') {
      return 'stale';
    }
    try {
      await session.transport.request('session/prompt', {
        sessionId: session.nativeSessionId,
        prompt: [{ type: 'text', text }],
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

    // ACP v1 cancellation protocol: respond `{ outcome: { outcome: 'cancelled' } }` to ALL pending permissions FIRST.
    for (const [key, pending] of session.pendingPermissions.entries()) {
      if (pending.turnId === turnId && !pending.responded) {
        pending.responded = true;
        session.pendingPermissions.delete(key);
        try {
          session.transport.respondResult(pending.id, { outcome: { outcome: 'cancelled' } });
        } catch {
          // ignore if transport already closed
        }
        active.queue.push({
          type: 'approval.resolved',
          hostSessionId,
          turnId,
          ref: this.makeApprovalRef(session, turnId, pending.id),
          deliveryState: 'sent_unconfirmed',
          reason: 'acp_cancel_replied',
          timestamp: Date.now(),
        });
      }
    }

    try {
      session.transport.notify('session/cancel', { sessionId: session.nativeSessionId });
    } catch {
      // Transport exit handler will close the queue if disconnected.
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
    const pending = session.pendingPermissions.get(key);
    if (!pending || pending.responded || pending.turnId !== ref.turnId) {
      return 'stale';
    }

    const resolved = resolveAcpPermissionOption(pending.options, decision);
    if (!resolved.matched) {
      // Keep pending intact so caller/UI can present exact native options or explicitly choose deny / { optionId }.
      return 'unmatched_option';
    }

    pending.responded = true;
    session.pendingPermissions.delete(key);

    try {
      session.transport.respondResult(pending.id, resolved.payload);
      return 'sent_unconfirmed';
    } catch {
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

    for (const pending of session.pendingPermissions.values()) {
      if (!pending.responded) {
        pending.responded = true;
        try {
          session.transport.respondResult(pending.id, { outcome: { outcome: 'cancelled' } });
        } catch {
          // ignore
        }
      }
    }
    session.pendingPermissions.clear();

    try {
      await session.transport.request('session/close', { sessionId: session.nativeSessionId }, { timeoutMs: 2_000 });
    } catch {
      // Best-effort close before terminating subprocess
    }

    // IMPORTANT: Wait for confirmed OS subprocess exit BEFORE emitting turn.cancelled,
    // deleting isolatedSettingsDir, or allowing another openSession for the same hostSessionId.
    const exited = await session.transport.close();
    if (!exited) {
      this.registerPendingShutdown(
        hostSessionId,
        session.connectionInstanceId,
        session.transport,
        session.isolatedSettingsDir,
      );
      throw new SessionCloseTimeoutError(hostSessionId, session.connectionInstanceId);
    }

    if (session.isolatedSettingsDir) {
      rmSync(session.isolatedSettingsDir, { recursive: true, force: true });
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
        timestamp: Date.now(),
      });
      active.queue.finish();
    }
  }

  private registerPendingShutdown(
    hostSessionId: string,
    connectionInstanceId: string,
    transport: JsonRpcStdioTransport,
    isolatedSettingsDir?: string,
  ): void {
    this.pendingShutdowns.set(hostSessionId, {
      connectionInstanceId,
      transport,
      ...(isolatedSettingsDir ? { isolatedSettingsDir } : {}),
    });
    void transport.waitForExit().finally(() => {
      if (this.pendingShutdowns.get(hostSessionId)?.connectionInstanceId === connectionInstanceId) {
        this.pendingShutdowns.delete(hostSessionId);
      }
      if (isolatedSettingsDir) {
        rmSync(isolatedSettingsDir, { recursive: true, force: true });
      }
    });
  }

  private settleTurnUsage(
    session: AgySessionState,
    activeTurn: ActiveAgyTurn,
    rawResultUsage: unknown,
  ): UsageSnapshot | undefined {
    const resultTurnUsage = mapAcpTurnUsageBucket(rawResultUsage);
    const progressTurnUsage = activeTurn.latestUsage?.turnUsage;
    // Authoritative final session/prompt response usage takes precedence over intermediate
    // progress usage_update snapshots; missing fields fall back to the latest progress snapshot.
    const effectiveTurnUsage: TokenUsageBreakdown | undefined =
      resultTurnUsage || progressTurnUsage
        ? {
            ...(progressTurnUsage ?? {}),
            ...(resultTurnUsage ?? {}),
          }
        : undefined;
    if (!activeTurn.latestUsage && !effectiveTurnUsage) {
      return undefined;
    }

    let sessionCumulativeUsage = activeTurn.latestUsage?.sessionCumulativeUsage;
    let cumulativeSource = activeTurn.latestUsage?.sources?.sessionCumulativeUsage ?? 'unavailable';

    if (!sessionCumulativeUsage && effectiveTurnUsage && !session.resumed) {
      if (!activeTurn.usageSettled) {
        activeTurn.usageSettled = true;
        sessionCumulativeUsage = accumulateTurnUsage(session.cumulativeTotals, effectiveTurnUsage);
      } else if (session.cumulativeTotals.hasAny) {
        sessionCumulativeUsage = {
          inputTokens: session.cumulativeTotals.inputTokens,
          outputTokens: session.cumulativeTotals.outputTokens,
          cachedInputTokens: session.cumulativeTotals.cachedInputTokens,
          reasoningOutputTokens: session.cumulativeTotals.reasoningOutputTokens,
          totalTokens: session.cumulativeTotals.totalTokens,
        };
      }
      cumulativeSource = 'adapter_accumulated';
    }

    return {
      ...(activeTurn.latestUsage ?? {}),
      ...(effectiveTurnUsage ? { turnUsage: effectiveTurnUsage } : {}),
      ...(sessionCumulativeUsage ? { sessionCumulativeUsage } : {}),
      sources: {
        turnUsage: effectiveTurnUsage ? 'engine_reported' : 'unavailable',
        sessionCumulativeUsage: cumulativeSource,
        contextUsedTokens:
          activeTurn.latestUsage?.contextUsedTokens !== undefined ? 'engine_reported' : 'unavailable',
      },
    };
  }

  private makeApprovalRef(session: AgySessionState, turnId: string, id: NativeRequestId): NativeApprovalRef {
    return {
      connectionInstanceId: session.connectionInstanceId,
      connectionGeneration: session.connectionGeneration,
      turnId,
      nativeRequestId: id,
    };
  }

  private async applySessionOptions(
    transport: JsonRpcStdioTransport,
    sessionId: string,
    sessionResp: JsonObject,
    input: OpenSessionInput,
    signal?: AbortSignal,
  ): Promise<void> {
    const configOptions = Array.isArray(sessionResp.configOptions)
      ? sessionResp.configOptions.map((o) => asRecord(o)).filter((o): o is JsonObject => o !== null)
      : [];

    const setConfigOptionIfAvailable = async (configId: string, desiredValue: string, strict: boolean) => {
      const opt = configOptions.find((o) => o.id === configId || o.category === configId);
      if (!opt) {
        if (strict) throw new AdapterCapabilityError(this.kind, 'Model unavailable. AGY did not advertise a model selection option');
        return;
      }
      if (opt.currentValue === desiredValue) return;
      const optValues = Array.isArray(opt.options)
        ? opt.options.map((v) => asRecord(v)?.value).filter((v): v is string => typeof v === 'string')
        : [];
      const matched = optValues.find((v) => v.toLowerCase() === desiredValue.toLowerCase());
      if (!matched) {
        if (strict) {
          throw new AdapterCapabilityError(
            this.kind,
            `AGY ACP option "${configId}" does not offer "${desiredValue}". Available: ${optValues.join(', ')}`,
          );
        }
        return;
      }
      await transport.request(
        'session/set_config_option',
        { sessionId, configId: String(opt.id), value: matched },
        { signal },
      );
    };

    if (input.model) {
      const modelsObj = asRecord(sessionResp.models);
      const availableModels = Array.isArray(modelsObj?.availableModels)
        ? modelsObj.availableModels
            .map((m) => {
              const rec = asRecord(m);
              return typeof rec?.modelId === 'string'
                ? rec.modelId
                : typeof rec?.id === 'string'
                  ? rec.id
                  : undefined;
            })
            .filter((id): id is string => typeof id === 'string')
        : [];

      if (modelsObj?.currentModelId === input.model || availableModels.includes(input.model)) {
        if (modelsObj?.currentModelId !== input.model) {
          await transport.request('session/set_model', { sessionId, modelId: input.model }, { signal });
        }
      } else {
        await setConfigOptionIfAvailable('model', input.model, true);
      }
    }
    if (input.effort) {
      await setConfigOptionIfAvailable('thought_level', mapEffortToAgyThoughtLevel(input.effort), false);
    }

    const desiredMode = mapPermissionModeToAgyMode(input.permissionMode);
    const modesObj = asRecord(sessionResp.modes);
    const availableModes = Array.isArray(modesObj?.availableModes)
      ? modesObj.availableModes
          .map((m) => asRecord(m)?.id)
          .filter((id): id is string => typeof id === 'string')
      : [];

    if (availableModes.includes(desiredMode) && modesObj?.currentModeId !== desiredMode) {
      await transport.request('session/set_mode', { sessionId, modeId: desiredMode }, { signal });
    } else if (configOptions.some((o) => o.id === 'mode')) {
      await setConfigOptionIfAvailable('mode', desiredMode, false);
    }
  }

  private handleNotification(session: AgySessionState, method: string, params: JsonObject): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;
    if (method !== 'session/update') return;

    const msgSessionId = asString(params.sessionId);
    if (msgSessionId && msgSessionId !== session.nativeSessionId) return;

    const events = mapAcpSessionUpdateToEvents(params, {
      hostSessionId: session.hostSessionId,
      turnId: active.turnId,
      tracker: active.tracker,
    });
    for (const ev of events) {
      if (ev.type === 'message.delta') {
        active.accumulatedText += ev.delta;
      } else if (ev.type === 'usage.updated') {
        active.latestUsage = ev.usage;
      }
      active.queue.push(ev);
    }
  }

  private handleServerRequest(
    session: AgySessionState,
    id: NativeRequestId,
    method: string,
    params: JsonObject,
  ): void {
    const active = session.activeTurn;
    if (method === 'session/request_permission') {
      const msgSessionId = asString(params.sessionId);
      if (
        !active ||
        active.state === 'ended' ||
        active.state === 'cancelling' ||
        (msgSessionId && msgSessionId !== session.nativeSessionId)
      ) {
        session.transport.respondResult(id, { outcome: { outcome: 'cancelled' } });
        return;
      }
      const { event, options } = mapAcpPermissionRequestToEvent(id, params, {
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        connectionInstanceId: session.connectionInstanceId,
        connectionGeneration: session.connectionGeneration,
      });
      session.pendingPermissions.set(requestKey(id), {
        id,
        turnId: active.turnId,
        options,
        responded: false,
      });
      active.queue.push(event);
      return;
    }

    session.transport.respondError(id, -32601, `Unsupported ACP agent request: ${method}`);
  }

  private handleTransportExit(
    session: AgySessionState,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;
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
        timestamp: Date.now(),
      });
    } else {
      active.queue.push({
        type: 'turn.failed',
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        code: 'AGY_PROCESS_EXITED',
        message: `AGY ACP server exited unexpectedly (code=${String(code)}, signal=${String(signal)})${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`,
        retriable: true,
        nativeStatus: 'process_exited',
        executionOutcomeUnknown: true,
        timestamp: Date.now(),
      });
    }
    active.queue.finish();
  }
}
