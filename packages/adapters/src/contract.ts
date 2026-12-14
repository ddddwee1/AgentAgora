import type {
  AgentPrincipal,
  AgoraEvent,
  ApprovalDecision,
  EffectiveSessionCapabilities,
  EngineKind,
  IsolationMode,
  McpServerSpec,
  NativeApprovalRef,
  PermissionMode,
} from '@agora/protocol';

export interface OpenSessionInput {
  readonly hostSessionId: string;
  readonly principal: AgentPrincipal;
  readonly cwd: string;
  readonly requestedIsolationMode: IsolationMode;
  readonly model?: string;
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly permissionMode: PermissionMode;
  readonly systemPrompt: string;
  readonly mcpServers: readonly McpServerSpec[];
  readonly resumeNativeSessionId?: string;
  /** Optional Daemon-persisted monotonic generation to guarantee uniqueness across process restarts. */
  readonly connectionGeneration?: number;
}

export interface OpenSessionResult {
  readonly nativeSessionId: string;
  readonly connectionInstanceId: string;
  readonly connectionGeneration: number;
  readonly resumed: boolean;
  readonly capabilities: EffectiveSessionCapabilities;
}

export interface StartTurnInput {
  readonly turnId: string;
  readonly prompt: string;
}

export type SteerTurnResult = 'accepted' | 'queued' | 'stale' | 'rejected';
export type CancelTurnResult = 'cancelling' | 'already_ended';
export type ApprovalDeliveryResult = 'sent_unconfirmed' | 'engine_confirmed' | 'stale' | 'unmatched_option';

/**
 * Unified provider-neutral runtime contract (Rev 2.3 §7.1).
 * Only exposes methods actually implemented and verified in v1.
 * Implementations serialize openSession/closeSession per hostSessionId so concurrent
 * opens never orphan child processes.
 */
export interface AgentSessionProvider {
  readonly kind: EngineKind;

  openSession(input: OpenSessionInput, signal?: AbortSignal): Promise<OpenSessionResult>;

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent>;

  steerTurn(hostSessionId: string, turnId: string, text: string): Promise<SteerTurnResult>;

  cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult>;

  respondApproval(
    hostSessionId: string,
    ref: NativeApprovalRef,
    decision: ApprovalDecision,
  ): Promise<ApprovalDeliveryResult>;

  respondUserInput?(
    hostSessionId: string,
    ref: NativeApprovalRef,
    answers: Record<string, string[]>,
  ): Promise<ApprovalDeliveryResult>;

  closeSession(hostSessionId: string): Promise<void>;
}

export class IsolationRequirementError extends Error {
  readonly code = 'ISOLATION_REQUIREMENT_UNMET';
  readonly requestedMode: IsolationMode;
  readonly engineKind: EngineKind;

  constructor(engineKind: EngineKind, requestedMode: IsolationMode, message: string) {
    super(message);
    this.name = 'IsolationRequirementError';
    this.engineKind = engineKind;
    this.requestedMode = requestedMode;
  }
}

export class AdapterCapabilityError extends Error {
  readonly code = 'ADAPTER_CAPABILITY_UNSUPPORTED';
  readonly engineKind: EngineKind;

  constructor(engineKind: EngineKind, message: string) {
    super(message);
    this.name = 'AdapterCapabilityError';
    this.engineKind = engineKind;
  }
}

export class AdapterRpcError extends Error {
  readonly rpcCode: number;
  readonly method: string;
  readonly data?: unknown;

  constructor(method: string, rpcCode: number, message: string, data?: unknown) {
    super(`RPC ${method} failed (${rpcCode}): ${message}`);
    this.name = 'AdapterRpcError';
    this.method = method;
    this.rpcCode = rpcCode;
    this.data = data;
  }
}

export class SessionNotFoundError extends Error {
  readonly code = 'SESSION_NOT_FOUND';
  readonly hostSessionId: string;

  constructor(hostSessionId: string) {
    super(`Host session not found: ${hostSessionId}`);
    this.name = 'SessionNotFoundError';
    this.hostSessionId = hostSessionId;
  }
}

export class SessionCloseTimeoutError extends Error {
  readonly code = 'SESSION_CLOSE_TIMEOUT';
  readonly hostSessionId: string;
  readonly connectionInstanceId: string;

  constructor(hostSessionId: string, connectionInstanceId: string, message?: string) {
    super(
      message ??
        `Previous connection (${connectionInstanceId}) for host session "${hostSessionId}" has not confirmed exit; reopen blocked until exit is observed`,
    );
    this.name = 'SessionCloseTimeoutError';
    this.hostSessionId = hostSessionId;
    this.connectionInstanceId = connectionInstanceId;
  }
}
