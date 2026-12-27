import type {
  AgentPrincipal,
  AgoraEvent,
  ApprovalDecision,
  EffectiveSessionCapabilities,
  EngineKind,
  McpServerSpec,
  NativeApprovalRef,
  PermissionMode,
} from '@agora/protocol';

export interface OpenSessionInput {
  readonly hostSessionId: string;
  readonly principal: AgentPrincipal;
  readonly cwd: string;
  /** Host-created task scratch for a read-only session. Never a project write grant. */
  readonly temporaryDirectory?: string;
  readonly model?: string;
  readonly effort?: import('@agora/protocol').ReasoningEffort;
  readonly permissionMode: PermissionMode;
  readonly systemPrompt: string;
  readonly mcpServers: readonly McpServerSpec[];
  /** Set only for the daemon's role-checked stdio bridge, never for a supplied MCP configuration. */
  readonly autoApproveDelivery?: boolean;
  readonly resumeNativeSessionId?: string;
  /** Optional Daemon-persisted monotonic generation to guarantee uniqueness across process restarts. */
  readonly connectionGeneration?: number;
}

export interface OpenSessionResult {
  readonly confirmedModel?: string;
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

export type SteerTurnResult = 'accepted' | 'queued' | 'stale' | 'rejected' | 'unknown';
export interface SteerTurnOptions {
  /** When true, wait for native delivery confirmation instead of returning an unconfirmed `'queued'` placeholder. */
  readonly awaitDelivery?: boolean;
  /** Optional callback receiving the final native delivery outcome (`accepted | stale | rejected | unknown`). */
  readonly onOutcome?: (result: Exclude<SteerTurnResult, 'queued'>) => void;
}
export type CancelTurnResult = 'cancelling' | 'already_ended';
export type ApprovalDeliveryResult = 'sent_unconfirmed' | 'engine_confirmed' | 'stale' | 'unmatched_option';

/**
 * Unified provider-neutral runtime contract (Rev 2.3 §7.1).
 * Implementations serialize openSession/closeSession per hostSessionId so concurrent
 * opens never orphan child processes.
 */
export interface AgentSessionProvider {
  modelCatalog?(refresh?: boolean): Promise<import('@agora/protocol').ModelCatalog>;
  readonly kind: EngineKind;
  openSession(input: OpenSessionInput, signal?: AbortSignal): Promise<OpenSessionResult>;
  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent>;
  steerTurn(hostSessionId: string, turnId: string, text: string, options?: SteerTurnOptions): Promise<SteerTurnResult>;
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
  /** False once an open session cannot take another turn, for example because its process exited. */
  isSessionReusable?(hostSessionId: string): boolean;
}

export class IsolationRequirementError extends Error {
  readonly code = 'ISOLATION_REQUIREMENT_UNMET';

  constructor(
    readonly engineKind: EngineKind,
    message: string,
  ) {
    super(message);
    this.name = 'IsolationRequirementError';
  }
}

export class AdapterCapabilityError extends Error {
  readonly code = 'ADAPTER_CAPABILITY_UNSUPPORTED';

  constructor(
    readonly engineKind: EngineKind,
    message: string,
  ) {
    super(message);
    this.name = 'AdapterCapabilityError';
  }
}

export class AdapterRpcError extends Error {
  constructor(
    readonly method: string,
    readonly rpcCode: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`RPC ${method} failed (${rpcCode}): ${message}`);
    this.name = 'AdapterRpcError';
  }
}

export class SessionNotFoundError extends Error {
  readonly code = 'SESSION_NOT_FOUND';

  constructor(readonly hostSessionId: string) {
    super(`Host session not found: ${hostSessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionCloseTimeoutError extends Error {
  readonly code = 'SESSION_CLOSE_TIMEOUT';

  constructor(
    readonly hostSessionId: string,
    readonly connectionInstanceId: string,
    message?: string,
  ) {
    super(
      message ??
        `Previous connection (${connectionInstanceId}) for host session "${hostSessionId}" has not confirmed exit; reopen blocked until exit is observed`,
    );
    this.name = 'SessionCloseTimeoutError';
  }
}
