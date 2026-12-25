import { cliModelCatalog } from '../model-catalog.js';
import { isAbsolute, resolve } from 'node:path';
import type {
  AgoraEvent,
  ApprovalDecision,
  NativeApprovalRef,
  NativeRequestId,
  TokenUsageBreakdown,
} from '@agora/protocol';
import {
  AdapterRpcError,
  AdapterCapabilityError,
  IsolationRequirementError,
  type ApprovalDeliveryResult,
  type CancelTurnResult,
  type OpenSessionInput,
  type StartTurnInput,
  type SteerTurnResult,
} from '../contract.js';
import type { JsonObject, JsonRpcStdioTransport } from '../json-rpc-stdio.js';
import { asNonEmptyString, asRecord, isNativeRequestId, requestKey, toErrorMessage } from '../protocol-utils.js';
import {
  type PendingApprovalBase,
  type StdioActiveTurn,
  type StdioAdapterBaseOptions,
  StdioSessionProviderBase,
  type StdioSessionState,
  type StdioSpawnConfig,
} from '../session-provider-base.js';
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

export interface CodexAdapterOptions extends StdioAdapterBaseOptions {}

// Codex names the reason of a failed turn. The wording of its message changes between versions.
const failureCodes = new Map([
  ['cyberPolicy', 'CODEX_CYBER_POLICY'],
  ['usageLimitExceeded', 'CODEX_QUOTA'], ['rateLimitExceeded', 'CODEX_QUOTA'],
  ['modelNotFound', 'CODEX_MODEL_UNAVAILABLE'],
  ['contextWindowExceeded', 'CODEX_CONTEXT_FULL'],
  ['serverOverloaded', 'CODEX_BUSY'], ['flexUnavailable', 'CODEX_BUSY'], ['policyCapacityUnavailable', 'CODEX_BUSY'],
  ['unauthorized', 'CODEX_LOGIN'],
]);
function failureCode(error: JsonObject | null): string | undefined {
  const info = error?.codexErrorInfo ?? error?.codex_error_info;
  const [name, detail] = typeof info === 'string' ? [info] : Object.entries(asRecord(info) ?? {})[0] ?? [];
  const http = asRecord(detail)?.httpStatusCode;
  const code = failureCodes.get((name ?? '').replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())) ??
    (http === 429 ? 'CODEX_QUOTA' : http === 401 ? 'CODEX_LOGIN' : undefined);
  if (code) return code;
  // A policy stop is terminal. Text inside its notice is no quota signal, and it may contain submitted content.
  if (typeof error?.message === 'string' && /content was flagged for possible cybersecurity risk/i.test(error.message)) return 'CODEX_CYBER_POLICY';
}

interface PendingCodexRequest extends PendingApprovalBase {
  readonly method: string;
  readonly params: JsonObject;
  cancelledByHost?: boolean;
}

type BufferedCodexInbound =
  | { readonly kind: 'notification'; readonly method: string; readonly params: JsonObject }
  | { readonly kind: 'server_request'; readonly id: NativeRequestId; readonly method: string; readonly params: JsonObject };

interface PendingCodexSteer {
  readonly text: string;
  readonly onOutcome?: (result: Exclude<SteerTurnResult, 'queued'>) => void;
}

interface ActiveCodexTurn extends StdioActiveTurn {
  nativeTurnId?: string;
  startedEmitted: boolean;
  pendingInterrupt: boolean;
  interruptSent: boolean;
  flushingSteers: boolean;
  readonly pendingSteers: PendingCodexSteer[];
  readonly bufferedInbound: BufferedCodexInbound[];
  readonly usageState: CodexTurnUsageState;
  receivedCumulativeSnapshot: boolean;
  readonly tracker: CodexItemTracker;
  authoritativeFinalText?: string;
}

interface CodexSessionState extends StdioSessionState<ActiveCodexTurn, PendingCodexRequest> {
  readonly sandboxPolicy: JsonObject;
  readonly effort?: import('@agora/protocol').ReasoningEffort;
  readonly model?: string;
  readonly completedNativeTurnIds: Set<string>;
  lastTrustedCumulativeTotal?: TokenUsageBreakdown;
  baselineBrokenByGap: boolean;
}

const MAX_BUFFERED_EARLY_INBOUND = 256;

const LEGACY_DECISION_MAP: Record<string, string> = {
  accept: 'approved',
  acceptForSession: 'approved_for_session',
  decline: 'denied',
  approved: 'approved',
  approved_for_session: 'approved_for_session',
  denied: 'denied',
};

function buildCodexDeclineResponse(method: string, cancelTurn: boolean): JsonObject | null {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: cancelTurn ? 'cancel' : 'decline' };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'denied' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: cancelTurn ? 'cancel' : 'decline', content: null, _meta: null };
    default:
      return null;
  }
}

function buildCodexApprovalResponse(pending: PendingCodexRequest, decision: ApprovalDecision): JsonObject | null {
  const isExplicit = typeof decision === 'object';
  const optId = isExplicit
    ? decision.optionId
    : decision === 'allow_once'
      ? 'accept'
      : decision === 'allow_session'
        ? 'acceptForSession'
        : 'decline';

  switch (pending.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return optId === 'accept' || optId === 'acceptForSession' || optId === 'decline' || optId === 'cancel'
        ? { decision: optId }
        : null;
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return LEGACY_DECISION_MAP[optId] ? { decision: LEGACY_DECISION_MAP[optId] } : null;
    case 'item/permissions/requestApproval':
      if (optId === 'decline') return { permissions: {}, scope: 'turn' };
      if (optId === 'accept' || optId === 'acceptForSession') {
        return {
          permissions: asRecord(pending.params.permissions) ?? {},
          scope: optId === 'acceptForSession' ? 'session' : 'turn',
        };
      }
      return null;
    case 'mcpServer/elicitation/request': {
      const action = !isExplicit && decision === 'allow_session' ? 'accept' : optId;
      if (action === 'accept') return { action: 'accept', content: {}, _meta: null };
      return action === 'decline' || action === 'cancel' ? { action, content: null, _meta: null } : null;
    }
    default:
      return isExplicit ? null : { decision: 'decline' };
  }
}

const extractTurnId = (p: JsonObject) => asNonEmptyString(p.turnId) ?? asNonEmptyString(asRecord(p.turn)?.id);
const extractThreadId = (p: JsonObject) => asNonEmptyString(p.threadId) ?? asNonEmptyString(asRecord(p.turn)?.threadId);

/**
 * CodexAppServerAdapter — per-session isolated `codex app-server --listen stdio://` adapter.
 * Implements synchronous native turn binding, unified inbound buffering, multi-step turnUsage
 * deltas, pre-ack cancel safety, queued steer flushing, and race-safe outcome preservation.
 */
export class CodexAppServerAdapter extends StdioSessionProviderBase<
  CodexAdapterOptions,
  CodexSessionState,
  ActiveCodexTurn,
  PendingCodexRequest
> {
  readonly kind = 'codex-app-server' as const;
  readonly modelCatalog = cliModelCatalog(this.kind, this.options.command);
  protected readonly processExitCode = 'CODEX_PROCESS_EXITED';
  protected readonly processDisplayName = 'Codex app-server';
  protected override readonly includeUsageOnProcessExit = true;

  constructor(options: CodexAdapterOptions = {}) {
    super(options);
  }

  protected override buildSpawnConfig(): StdioSpawnConfig {
    return {
      command: this.options.command ?? 'codex',
      args: ['app-server', '--listen', 'stdio://', ...(this.options.extraArgs ?? [])],
      includeJsonRpcVersionField: false,
    };
  }

  protected override async initializeSession(
    input: OpenSessionInput,
    cwd: string,
    transport: JsonRpcStdioTransport,
    signal?: AbortSignal,
  ) {
    const initRaw = await transport.request<JsonObject>('initialize', { clientInfo: this.clientInfo() }, { signal });
    transport.notify('initialized', {});

    const capabilities = this.evaluateStdioIsolation(
      input,
      cwd,
      extractCodexVersionFromUserAgent(asRecord(initRaw)?.userAgent),
    );
    const readOnly = input.permissionMode === 'plan';
    const delivery = input.autoApproveDelivery ? readOnly ? 'report' : 'write' : undefined;
    const mcpConfig = mapMcpServersToCodexConfig(input.mcpServers, delivery);
    const threadMethod = input.resumeNativeSessionId ? 'thread/resume' : 'thread/start';
    const threadResp = await transport.request<JsonObject>(
      threadMethod,
      {
        cwd,
        sandbox: readOnly ? 'read-only' : 'workspace-write',
        approvalPolicy: 'never',
        developerInstructions: input.systemPrompt,
        ...(input.model ? { model: input.model } : {}),
        ...(mcpConfig ? { config: mcpConfig } : {}),
        ...(input.resumeNativeSessionId ? { threadId: input.resumeNativeSessionId } : {}),
      },
      { signal },
    );

    if (input.model && typeof threadResp.model === 'string' && threadResp.model !== input.model) {
      throw new Error(`Model unavailable. Requested ${input.model}, engine returned ${threadResp.model}`);
    }
    const returnedId = asNonEmptyString(asRecord(asRecord(threadResp)?.thread)?.id);
    if (!returnedId) throw new AdapterCapabilityError(this.kind, `Codex ${threadMethod} response did not return thread.id`);

    const writableRoots =
      input.principal.fileScope.writableRoots.length > 0
        ? input.principal.fileScope.writableRoots.map((r) => resolve(r))
        : [cwd];
    // The thread response describes the file boundary. Networking is set on every turn.
    const policy = asRecord(threadResp.sandbox);
    const expected = readOnly ? 'readOnly' : 'workspaceWrite';
    const extraRoots = policy?.writableRoots ?? [];
    if (policy?.type !== expected ||
        !Array.isArray(extraRoots) || extraRoots.some(root =>
          expected === 'readOnly' || typeof root !== 'string' || !isAbsolute(root) || !writableRoots.includes(resolve(root)))) {
      throw new IsolationRequirementError(this.kind,
        'Codex did not confirm the requested file sandbox.');
    }
    if (threadResp.approvalPolicy !== undefined && threadResp.approvalPolicy !== 'never')
      throw new AdapterCapabilityError(this.kind, 'Codex did not confirm the requested approval policy.');

    return {
      resumed: Boolean(input.resumeNativeSessionId && returnedId === input.resumeNativeSessionId),
      session: {
        nativeSessionId: returnedId,
        capabilities,
        sandboxPolicy: readOnly ? { type: 'readOnly', networkAccess: true } : {
          type: 'workspaceWrite', networkAccess: true, writableRoots,
          excludeSlashTmp: false, excludeTmpdirEnvVar: false,
        },
        ...(typeof threadResp.model === 'string' ? { confirmedModel: threadResp.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.model ? { model: input.model } : {}),
        completedNativeTurnIds: new Set<string>(),
        baselineBrokenByGap: false,
        reconciliationRequired: false,
      },
    };
  }

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent> {
    return this.runTurn(
      hostSessionId,
      input,
      signal,
      (session, base) => ({
        ...base,
        state: 'starting',
        startedEmitted: false,
        pendingInterrupt: false,
        interruptSent: false,
        flushingSteers: false,
        pendingSteers: [],
        bufferedInbound: [],
        usageState: {
          ...(session.lastTrustedCumulativeTotal ? { baselineTotal: session.lastTrustedCumulativeTotal } : {}),
          ...(session.baselineBrokenByGap ? { baselineBrokenByGap: true } : {}),
        },
        receivedCumulativeSnapshot: false,
        tracker: createCodexItemTracker(),
        accumulatedText: '',
      }),
      (session, activeTurn) => {
        const onAck = (resp: JsonObject) => {
          if (session.activeTurn === activeTurn && !activeTurn.queue.isEnded) {
            this.bindNativeTurn(session, activeTurn, asNonEmptyString(asRecord(asRecord(resp)?.turn)?.id));
          }
        };
        // IMPORTANT: Do NOT pass `signal` to turn/start so a delayed ack still binds nativeTurnId for turn/interrupt.
        void session.transport
          .request<JsonObject>(
            'turn/start',
            {
              threadId: session.nativeSessionId,
              input: [{ type: 'text', text: input.prompt }],
              cwd: session.cwd,
              approvalPolicy: 'never',
              sandboxPolicy: session.sandboxPolicy,
              ...(session.model ? { model: session.model } : {}),
              ...(session.effort ? { effort: session.effort } : {}),
            },
            { onResultSync: onAck },
          )
          .then(onAck)
          .catch((error) => {
            if (session.activeTurn !== activeTurn || activeTurn.queue.isEnded) return;
            this.resolvePendingSteers(activeTurn, 'stale');
            this.declineBufferedServerRequests(session, activeTurn);
            this.finalizeTurnUsageBaseline(session, activeTurn);
            const isRpc = error instanceof AdapterRpcError;
            const refused = isRpc && failureCode({message:toErrorMessage(error)}) === 'CODEX_CYBER_POLICY';
            if (!isRpc) session.reconciliationRequired = true;
            this.finishWith(hostSessionId, activeTurn, 'turn.failed', {
              code: refused ? 'CODEX_CYBER_POLICY' : isRpc ? 'CODEX_TURN_START_REJECTED' : 'CODEX_TURN_START_OUTCOME_UNKNOWN',
              message: refused ? 'Codex cyber_policy' : toErrorMessage(error),
              retriable: false,
              nativeStatus: isRpc ? 'rejected' : 'unknown',
              ...(isRpc ? {} : { executionOutcomeUnknown: true }),
              ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
            });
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
    const active = session.activeTurn;
    if (
      !active ||
      active.turnId !== turnId ||
      active.state === 'ended' ||
      active.state === 'cancelling' ||
      active.cancelRequested ||
      active.queue.isEnded
    ) {
      options?.onOutcome?.('stale');
      return 'stale';
    }
    if (active.state === 'starting' || !active.nativeTurnId || active.flushingSteers || active.pendingSteers.length > 0) {
      if (options?.awaitDelivery) {
        return new Promise<SteerTurnResult>((resolve) => {
          active.pendingSteers.push({
            text,
            onOutcome: (outcome) => {
              options.onOutcome?.(outcome);
              resolve(outcome);
            },
          });
          if (active.nativeTurnId && active.state === 'running' && !active.flushingSteers) {
            this.flushPendingSteers(session, active);
          }
        });
      }
      active.pendingSteers.push({ text, onOutcome: options?.onOutcome });
      if (active.nativeTurnId && active.state === 'running' && !active.flushingSteers) {
        this.flushPendingSteers(session, active);
      }
      return 'queued';
    }
    try {
      await this.sendSteerRequest(session, active.nativeTurnId, text);
      options?.onOutcome?.('accepted');
      return 'accepted';
    } catch (error) {
      const outcome: Exclude<SteerTurnResult, 'queued'> = error instanceof AdapterRpcError ? 'rejected' : 'unknown';
      options?.onOutcome?.(outcome);
      return outcome;
    }
  }

  async cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult> {
    const cancel = this.beginCancelTurn(hostSessionId, turnId);
    if (!cancel) return 'already_ended';
    if (cancel.alreadyCancelling) return 'cancelling';
    const { session, active } = cancel;

    this.resolvePendingSteers(active, 'stale');
    this.declineBufferedServerRequests(session, active);
    // Keep entries marked `cancelledByHost` so follow-up `serverRequest/resolved` reports `closed_unknown` (Rev 2.3 P0-4).
    this.declinePendingApprovals(
      session,
      (pending) => {
        pending.cancelledByHost = true;
        this.declineMethod(session, pending.id, pending.method, true);
      },
      { turn: active, reason: 'turn_cancelled' },
    );

    if (active.nativeTurnId) await this.sendInterruptIfNeeded(session, active);
    else active.pendingInterrupt = true;
    return 'cancelling';
  }

  async respondApproval(
    hostSessionId: string,
    ref: NativeApprovalRef,
    decision: ApprovalDecision,
  ): Promise<ApprovalDeliveryResult> {
    const found = this.lookupPendingApproval(hostSessionId, ref);
    if (!found) return 'stale';
    const result = buildCodexApprovalResponse(found.pending, decision);
    return result ? this.respondPendingApproval(found.session, found.key, found.pending, result) : 'unmatched_option';
  }

  async respondUserInput(
    hostSessionId: string,
    ref: NativeApprovalRef,
    answers: Record<string, string[]>,
  ): Promise<ApprovalDeliveryResult> {
    const found = this.lookupPendingApproval(hostSessionId, ref);
    if (!found || found.pending.method !== 'item/tool/requestUserInput') return 'stale';
    const formatted: JsonObject = {};
    for (const [qId, vals] of Object.entries(answers)) formatted[qId] = { answers: [...vals] };
    return this.respondPendingApproval(found.session, found.key, found.pending, { answers: formatted });
  }

  protected override beforeCloseTransport(session: CodexSessionState): void {
    if (session.activeTurn) {
      this.resolvePendingSteers(session.activeTurn, 'stale');
      this.declineBufferedServerRequests(session, session.activeTurn);
    }
    this.declinePendingApprovals(session, (pending) => this.declineMethod(session, pending.id, pending.method, true));
  }

  protected override onBeforeTransportExit(_session: CodexSessionState, active: ActiveCodexTurn): void {
    this.resolvePendingSteers(active, 'stale');
    active.bufferedInbound.length = 0;
  }

  private resolvePendingSteers(activeTurn: ActiveCodexTurn, result: Exclude<SteerTurnResult, 'queued'>): void {
    for (const item of activeTurn.pendingSteers.splice(0)) {
      item.onOutcome?.(result);
    }
  }

  private flushPendingSteers(session: CodexSessionState, activeTurn: ActiveCodexTurn): void {
    if (activeTurn.flushingSteers) return;
    activeTurn.flushingSteers = true;
    void (async () => {
      try {
        while (activeTurn.pendingSteers.length > 0) {
          if (
            session.activeTurn !== activeTurn ||
            activeTurn.state === 'ended' ||
            activeTurn.state === 'cancelling' ||
            activeTurn.queue.isEnded ||
            activeTurn.pendingInterrupt ||
            activeTurn.cancelRequested ||
            !activeTurn.nativeTurnId
          ) {
            this.resolvePendingSteers(activeTurn, 'stale');
            return;
          }
          const item = activeTurn.pendingSteers.shift()!;
          try {
            await this.sendSteerRequest(session, activeTurn.nativeTurnId, item.text);
            item.onOutcome?.('accepted');
          } catch (error) {
            item.onOutcome?.(error instanceof AdapterRpcError ? 'rejected' : 'unknown');
          }
        }
      } finally {
        activeTurn.flushingSteers = false;
        if (
          activeTurn.pendingSteers.length > 0 &&
          session.activeTurn === activeTurn &&
          activeTurn.state === 'running' &&
          !activeTurn.queue.isEnded &&
          activeTurn.nativeTurnId
        ) {
          this.flushPendingSteers(session, activeTurn);
        }
      }
    })();
  }

  private async sendSteerRequest(session: CodexSessionState, nativeTurnId: string, text: string): Promise<void> {
    const rawResult = await session.transport.request('turn/steer', {
      threadId: session.nativeSessionId,
      expectedTurnId: nativeTurnId,
      input: [{ type: 'text', text }],
    });
    const record = asRecord(rawResult);
    if (!record) {
      throw new Error('Invalid Codex turn/steer response: expected plain object result');
    }
    // Strict explicit allowlist validation: reject ANY unrecognized top-level key (e.g. success/delivered/error/failed/reason).
    const allowedTopLevelKeys = new Set([
      'accepted',
      'ok',
      'status',
      'rejected',
      'stale',
      'queued',
      'threadId',
      'turnId',
      'turn',
    ]);
    const allowedTopLevelStatuses = new Set(['accepted', 'ok', 'applied', 'delivered']);
    const allowedNestedTurnKeys = new Set(['id', 'threadId', 'status']);
    const allowedNestedTurnStatuses = new Set(['inProgress', 'in_progress', 'running', 'active', 'accepted']);

    for (const key of Object.keys(record)) {
      if (!allowedTopLevelKeys.has(key)) {
        throw new Error(`Codex turn/steer response contained unrecognized key "${key}"`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'accepted') && record.accepted !== true) {
      throw new Error(`Codex turn/steer response reported invalid accepted=${JSON.stringify(record.accepted)}`);
    }
    if (Object.prototype.hasOwnProperty.call(record, 'ok') && record.ok !== true) {
      throw new Error(`Codex turn/steer response reported invalid ok=${JSON.stringify(record.ok)}`);
    }
    if (Object.prototype.hasOwnProperty.call(record, 'rejected') && record.rejected !== false) {
      throw new Error(`Codex turn/steer response reported invalid rejected=${JSON.stringify(record.rejected)}`);
    }
    if (Object.prototype.hasOwnProperty.call(record, 'stale') && record.stale !== false) {
      throw new Error(`Codex turn/steer response reported invalid stale=${JSON.stringify(record.stale)}`);
    }
    if (Object.prototype.hasOwnProperty.call(record, 'queued') && record.queued !== false) {
      throw new Error(`Codex turn/steer response reported invalid queued=${JSON.stringify(record.queued)}`);
    }
    if (Object.prototype.hasOwnProperty.call(record, 'status')) {
      if (typeof record.status !== 'string' || !allowedTopLevelStatuses.has(record.status)) {
        throw new Error(`Codex turn/steer response reported non-accepted status=${JSON.stringify(record.status)}`);
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'threadId')) {
      if (typeof record.threadId !== 'string' || record.threadId !== session.nativeSessionId) {
        throw new Error(
          `Codex turn/steer response threadId mismatch: expected "${session.nativeSessionId}", got "${String(record.threadId)}"`,
        );
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'turnId')) {
      if (typeof record.turnId !== 'string' || record.turnId !== nativeTurnId) {
        throw new Error(
          `Codex turn/steer response turnId mismatch: expected "${nativeTurnId}", got "${String(record.turnId)}"`,
        );
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'turn')) {
      const nestedTurn = asRecord(record.turn);
      if (!nestedTurn) {
        throw new Error('Invalid Codex turn/steer response: expected plain object for result.turn');
      }
      const turnKeys = Object.keys(nestedTurn);
      if (turnKeys.length === 0) {
        throw new Error('Invalid Codex turn/steer response: result.turn cannot be empty');
      }
      for (const turnKey of turnKeys) {
        if (!allowedNestedTurnKeys.has(turnKey)) {
          throw new Error(`Codex turn/steer response result.turn contained unrecognized key "${turnKey}"`);
        }
      }
      if (Object.prototype.hasOwnProperty.call(nestedTurn, 'id')) {
        if (typeof nestedTurn.id !== 'string' || nestedTurn.id !== nativeTurnId) {
          throw new Error(
            `Codex turn/steer response turn.id mismatch: expected "${nativeTurnId}", got "${String(nestedTurn.id)}"`,
          );
        }
      }
      if (Object.prototype.hasOwnProperty.call(nestedTurn, 'threadId')) {
        if (typeof nestedTurn.threadId !== 'string' || nestedTurn.threadId !== session.nativeSessionId) {
          throw new Error(
            `Codex turn/steer response turn.threadId mismatch: expected "${session.nativeSessionId}", got "${String(nestedTurn.threadId)}"`,
          );
        }
      }
      if (Object.prototype.hasOwnProperty.call(nestedTurn, 'status')) {
        if (typeof nestedTurn.status !== 'string' || !allowedNestedTurnStatuses.has(nestedTurn.status)) {
          throw new Error(
            `Codex turn/steer response reported invalid turn.status=${JSON.stringify(nestedTurn.status)}`,
          );
        }
      }
    }
  }

  private async sendInterruptIfNeeded(session: CodexSessionState, active: ActiveCodexTurn): Promise<void> {
    if (!active.nativeTurnId || active.interruptSent) return;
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

  private finalizeTurnUsageBaseline(session: CodexSessionState, active: ActiveCodexTurn): void {
    session.baselineBrokenByGap = !active.receivedCumulativeSnapshot;
    if (!active.receivedCumulativeSnapshot) session.lastTrustedCumulativeTotal = undefined;
  }

  private declineBufferedServerRequests(session: CodexSessionState, activeTurn: ActiveCodexTurn): void {
    for (const item of activeTurn.bufferedInbound.splice(0)) {
      if (item.kind === 'server_request') this.declineMethod(session, item.id, item.method, true, true);
    }
  }

  private bindNativeTurn(session: CodexSessionState, activeTurn: ActiveCodexTurn, nativeTurnId?: string): void {
    if (session.activeTurn !== activeTurn || activeTurn.queue.isEnded) return;
    if (nativeTurnId && !activeTurn.nativeTurnId) activeTurn.nativeTurnId = nativeTurnId;

    if (!activeTurn.startedEmitted) {
      activeTurn.startedEmitted = true;
      if (activeTurn.state === 'starting') activeTurn.state = 'running';
      this.emitTurnStarted(session.hostSessionId, activeTurn, activeTurn.nativeTurnId);
    }

    // Flush early notifications & server requests in exact arrival order AFTER turn.started.
    if (activeTurn.nativeTurnId && activeTurn.bufferedInbound.length > 0) {
      for (const item of activeTurn.bufferedInbound.splice(0)) {
        if (activeTurn.queue.isEnded) {
          if (item.kind === 'server_request') this.declineMethod(session, item.id, item.method, true, true);
          continue;
        }
        if (item.kind === 'notification') this.processBoundNotification(session, activeTurn, item.method, item.params);
        else this.processBoundServerRequest(session, activeTurn, item.id, item.method, item.params);
      }
    }

    if (activeTurn.state === 'ended' || activeTurn.queue.isEnded || !activeTurn.nativeTurnId) {
      if (activeTurn.state === 'ended' || activeTurn.queue.isEnded) {
        this.resolvePendingSteers(activeTurn, 'stale');
      }
      return;
    }
    if (activeTurn.pendingInterrupt || activeTurn.cancelRequested) {
      this.resolvePendingSteers(activeTurn, 'stale');
      activeTurn.state = 'cancelling';
      void this.sendInterruptIfNeeded(session, activeTurn);
      return;
    }
    if (activeTurn.pendingSteers.length > 0) {
      this.flushPendingSteers(session, activeTurn);
    }
  }

  protected override handleNotification(session: CodexSessionState, method: string, params: JsonObject): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended') return;
    const msgThreadId = extractThreadId(params);
    if (msgThreadId && msgThreadId !== session.nativeSessionId) return;

    if (method === 'serverRequest/resolved') {
      const rawReqId = params.requestId;
      if (!isNativeRequestId(rawReqId)) return;
      const key = requestKey(rawReqId);
      const pending = session.pendingApprovals.get(key);
      if (!pending || pending.turnId !== active.turnId) return;
      session.pendingApprovals.delete(key);
      // Rev 2.3 P0-4: serverRequest/resolved alone cannot prove adoption when raced with cancel/interrupt.
      const deliveryState =
        pending.responded && !pending.cancelledByHost && !active.cancelRequested && active.state !== 'cancelling'
          ? 'engine_confirmed'
          : 'closed_unknown';
      this.emitApprovalResolved(session, active, rawReqId, deliveryState);
      return;
    }

    const msgTurnId = extractTurnId(params);
    if (msgTurnId && session.completedNativeTurnIds.has(msgTurnId)) return;

    if (method === 'turn/started') {
      if (msgTurnId && (!active.nativeTurnId || active.nativeTurnId === msgTurnId)) {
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
    if (msgTurnId && msgTurnId !== active.nativeTurnId) return;
    this.processBoundNotification(session, active, method, params);
  }

  private processBoundNotification(
    session: CodexSessionState,
    active: ActiveCodexTurn,
    method: string,
    params: JsonObject,
  ): void {
    if (active.state === 'ended') return;
    const msgTurnId = extractTurnId(params);
    if (msgTurnId && active.nativeTurnId && msgTurnId !== active.nativeTurnId) return;

    if (method === 'thread/tokenUsage/updated') {
      const usage = mapCodexTokenUsage(params, active.usageState);
      if (!usage) return;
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
      return;
    }

    if (method === 'turn/completed') {
      this.resolvePendingSteers(active, 'stale');
      const turn = asRecord(params.turn);
      const status = typeof turn?.status === 'string' ? turn.status : 'completed';
      if (active.nativeTurnId) session.completedNativeTurnIds.add(active.nativeTurnId);
      if (msgTurnId) session.completedNativeTurnIds.add(msgTurnId);

      this.finalizeTurnUsageBaseline(session, active);
      this.closeLeftoverPendingApprovals(session, active);

      const finalText = active.authoritativeFinalText ?? active.accumulatedText;
      const usageField = active.latestUsage ? { usage: active.latestUsage } : {};
      const cancelFlag = active.cancelRequested ? { cancelRequested: true } : {};

      if (status === 'interrupted' || status === 'cancelled') {
        this.finishWith(session.hostSessionId, active, 'turn.cancelled', {
          reason: status,
          nativeStatus: status,
          cancelRequested: active.cancelRequested,
          ...(finalText ? { finalText } : {}),
          ...usageField,
        });
      } else if (status !== 'completed') {
        // Only a completed turn is an answer. A status that this version does not know is not one.
        const err = asRecord(turn?.error);
        const code = failureCode(err) ?? 'CODEX_TURN_FAILED';
        this.finishWith(session.hostSessionId, active, 'turn.failed', {
          code,
          message: code === 'CODEX_CYBER_POLICY' ? 'Codex cyber_policy' : typeof err?.message === 'string' ? err.message : 'Codex turn ended as ' + status,
          retriable: false,
          nativeStatus: status,
          ...cancelFlag,
        });
      } else {
        this.finishWith(session.hostSessionId, active, 'turn.completed', {
          finalText,
          stopReason: status,
          nativeStatus: status,
          ...cancelFlag,
          ...usageField,
        });
      }
      return;
    }

    this.pushMappedEvents(
      active,
      mapCodexNotificationToEvents(method, params, {
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        tracker: active.tracker,
      }),
      (ev) => {
        if (ev.type === 'message.final') active.authoritativeFinalText = ev.text;
      },
    );
  }

  protected override handleServerRequest(
    session: CodexSessionState,
    id: NativeRequestId,
    method: string,
    params: JsonObject,
  ): void {
    const active = session.activeTurn;
    const msgThreadId = extractThreadId(params);
    const msgTurnId = extractTurnId(params);

    if (
      !active ||
      active.state === 'ended' ||
      active.state === 'cancelling' ||
      (msgThreadId && msgThreadId !== session.nativeSessionId) ||
      (msgTurnId && session.completedNativeTurnIds.has(msgTurnId))
    ) {
      this.declineMethod(session, id, method, true);
      return;
    }

    if (!active.nativeTurnId) {
      if (active.bufferedInbound.length < MAX_BUFFERED_EARLY_INBOUND) {
        active.bufferedInbound.push({ kind: 'server_request', id, method, params });
      } else {
        this.declineMethod(session, id, method, true);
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
    const msgTurnId = extractTurnId(params);
    if (
      active.state === 'ended' ||
      active.state === 'cancelling' ||
      (msgTurnId && active.nativeTurnId && msgTurnId !== active.nativeTurnId)
    ) {
      this.declineMethod(session, id, method, true);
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

    session.pendingApprovals.set(requestKey(id), { id, method, params, turnId: active.turnId, responded: false });
    active.queue.push(ev);
  }

  private declineMethod(
    session: CodexSessionState,
    id: NativeRequestId,
    method: string,
    cancelTurn: boolean,
    ignoreErrors = false,
  ): void {
    try {
      const payload = buildCodexDeclineResponse(method, cancelTurn);
      if (payload) session.transport.respondResult(id, payload);
      else session.transport.respondError(id, -32601, `Declined unsupported method: ${method}`);
    } catch (error) {
      if (!ignoreErrors) throw error;
    }
  }
}
