import { cliModelCatalog } from '../model-catalog.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  AgoraEvent,
  ApprovalDecision,
  NativeApprovalRef,
  NativeRequestId,
  TokenUsageBreakdown,
  UsageSnapshot,
} from '@agora/protocol';
import {
  AdapterCapabilityError,
  AdapterRpcError,
  type ApprovalDeliveryResult,
  type CancelTurnResult,
  IsolationRequirementError,
  type OpenSessionInput,
  type StartTurnInput,
  type SteerTurnResult,
} from '../contract.js';
import { type JsonObject, type JsonRpcStdioTransport } from '../json-rpc-stdio.js';
import { protectedProviderPaths } from '../process-guard.js';
import {
  addTokenBreakdowns,
  asNonEmptyString,
  asRecord,
  asRecords,
  requestKey,
  toErrorMessage,
  ZERO_TOKEN_BREAKDOWN,
} from '../protocol-utils.js';
import {
  type PendingApprovalBase,
  type StdioActiveTurn,
  type StdioAdapterBaseOptions,
  StdioSessionProviderBase,
  type StdioSessionState,
  type StdioSpawnConfig,
} from '../session-provider-base.js';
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

export interface AgyAcpAdapterOptions extends StdioAdapterBaseOptions {
  /** Idle limit for an unacknowledged live steer. Ordinary turns have no time limit. */
  readonly steerIdleMs?: number;
  readonly processPerSession?: boolean;
  readonly disableTelemetry?: boolean;
  /**
   * When true (default for real subprocesses), materializes an Agora-owned
   * settings.json under `~/.gemini/antigravity-cli/<cli_dir_name>/` so user-local
   * settings never silently bypass Agora isolation or approval boundaries.
   */
  readonly isolateSettingsProfile?: boolean;
}

interface PendingAcpPermission extends PendingApprovalBase {
  readonly options: readonly AcpPermissionOption[];
}

interface ActiveAgyTurn extends StdioActiveTurn {
  pendingPrompts: number;
  pendingSteers: number;
  readonly promptWait: AbortController;
  idle?: ReturnType<typeof setTimeout>;
  priorUsage?: TokenUsageBreakdown;
  awaitingContinuation?: boolean;
  usageSettled: boolean;
  toolAfterMessage?: boolean;
  readonly tracker: AgyUpdateTracker;
}

interface AgySessionState extends StdioSessionState<ActiveAgyTurn, PendingAcpPermission> {
  readonly resumed: boolean;
  cumulativeTotals?: TokenUsageBreakdown;
}

/** The agent works on its own. Its `plan` mode only drafts, then waits for the user to approve the draft. */
const AGENT_MODE = 'auto';

const rejectedPrompt = {
  code: 'AGY_INVALID_ARGUMENT', nativeStatus: 'http_400',
  message: 'AGY 在生成回复时收到 HTTP 400（INVALID_ARGUMENT），本轮未完成。请先核对已有操作，再重新发送。下次将使用新模型会话。',
};

const quotaNotice = /^⚠\uFE0F?\s+(?:(?:individual|third-party|model|team|enterprise|gemini|weekly|daily|\d+-hour) ){1,3}quota reached\b[^\r\n]*$/iu;
/** Its exact words. Only these count after a reply, because a reply can end with a warning that it quotes. */
const quotaAfterText = /^⚠\uFE0F?\s+(?:Individual|Third-party|Model) quota reached\.(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in [0-9dhms ]+\.)?$/iu;

// AGY can resolve session/prompt successfully and send its transport error as
// ordinary text chunks. Match the complete provider envelope, never a substring
// of a model's report. Do not forward the upstream detail to shared clients.
// `text` is what the member had written before, so that it is not lost.
function promptFailure(reply: string, stop: string, error: JsonObject | null) {
  const whole = reply.trim(), start = whole.lastIndexOf('\n') + 1, last = whole.slice(start).trim();
  if (start ? quotaAfterText.test(last) : quotaNotice.test(last)) {
    const reset = /\bResets in ([0-9dhms ]+)/i.exec(last)?.[1]?.trim();
    return {code:'AGY_RESOURCE_EXHAUSTED', nativeStatus:'quota', text: whole.slice(0, start).trimEnd(),
      message:'AGY 配额耗尽，请重新选择模型。' + (reset ? '预计 ' + reset + ' 后恢复。' : '')};
  }
  const warning = /^⚠\uFE0F?\s+([A-Z][A-Z_]{2,40}) \(code ([45]\d\d)\):[^\r\n]+$/u.exec(whole);
  const text = warning ? '' : whole;
  const status = warning?.[1] ?? asNonEmptyString(error?.status);
  const http = Number(warning?.[2] ?? error?.code);
  if (http === 400 && (!status || status === 'INVALID_ARGUMENT')) return { ...rejectedPrompt, text };
  if (http === 429) {
    return { code: 'AGY_RESOURCE_EXHAUSTED', nativeStatus: 'http_429', text,
      message: 'AGY 收到 HTTP 429，请检查配额或请求频率后重新选择模型。' };
  }
  if (warning || error || stop !== 'end_turn') {
    const reason = warning ? 'HTTP ' + http : error ? '模型请求失败' : stop;
    return { code: 'AGY_INCOMPLETE', nativeStatus: reason, text,
      message: 'AGY 未完成本轮回复（' + reason + '）。请核对已有操作后再试。' };
  }
}

const ACP_CANCELLED_RESULT: JsonObject = { outcome: { outcome: 'cancelled' } };

/**
 * AgyAcpAdapter — Latest `agy acp --process-per-session` adapter (ACP v1, no legacy fallback).
 * Asserts `_meta.antigravity.systemPrompt.append === true`, enforces non-widening ACP permission
 * selection, preserves native terminal outcomes on cancel races, and accumulates honest session usage.
 */
export class AgyAcpAdapter extends StdioSessionProviderBase<
  AgyAcpAdapterOptions,
  AgySessionState,
  ActiveAgyTurn,
  PendingAcpPermission
> {
  readonly kind = 'agy-acp' as const;
  readonly modelCatalog = cliModelCatalog(this.kind, this.options.command);
  protected readonly processExitCode = 'AGY_PROCESS_EXITED';
  protected readonly processDisplayName = 'AGY ACP server';

  constructor(options: AgyAcpAdapterOptions = {}) {
    super(options);
  }

  protected override buildSpawnConfig(input: OpenSessionInput, cwd: string): StdioSpawnConfig {
    const args: string[] = ['acp', '--sandbox', '--include-default-customizations=false'];
    if (this.options.processPerSession !== false) args.push('--process-per-session');
    if (this.options.disableTelemetry !== false) args.push('--disable-telemetry');
    const isolatedSettingsDir = this.materializeIsolatedSettings(input, cwd, args);
    if (this.options.extraArgs) args.push(...this.options.extraArgs);

    return {
      command: this.options.command ?? 'agy',
      nativeSandbox: {engine:this.kind},
      args,
      includeJsonRpcVersionField: true,
      ...(isolatedSettingsDir ? { onCleanup: () => rmSync(isolatedSettingsDir, { recursive: true, force: true }) } : {}),
    };
  }

  protected override async initializeSession(
    input: OpenSessionInput,
    cwd: string,
    transport: JsonRpcStdioTransport,
    signal?: AbortSignal,
  ) {
    const initResult = await transport.request<JsonObject>(
      'initialize',
      { protocolVersion: 1, clientCapabilities: {}, clientInfo: this.clientInfo() },
      { signal },
    );

    const initRec = asRecord(initResult);
    const engineVersion = asNonEmptyString(asRecord(initRec?.agentInfo)?.version) ?? 'unknown';
    if (initRec?.protocolVersion !== 1)
      throw new AdapterCapabilityError(this.kind, 'AGY did not negotiate the requested ACP protocol.');
    const agentCaps = asRecord(initRec.agentCapabilities);
    if (asRecord(asRecord(asRecord(agentCaps?._meta)?.antigravity)?.systemPrompt)?.append !== true) {
      throw new AdapterCapabilityError(
        this.kind,
        'AGY ACP server does not advertise _meta.antigravity.systemPrompt.append === true.',
      );
    }

    const capabilities = this.evaluateStdioIsolation(input, cwd, engineVersion, {
      settingsProfileIsolated: this.options.isolateSettingsProfile !== false,
    });

    const sessionParams: JsonObject = {
      cwd,
      mcpServers: mapMcpServersToAcp(input.mcpServers),
      _meta: { antigravity: {
        systemPrompt: { append: input.systemPrompt },
        // The daemon already provides a short, role-scoped catalog. Keep other
        // MCP servers lazy and never change permission handling.
        ...(input.mcpServers.some(s => s.name === 'agora' && s.transport === 'stdio' && s.env?.AGORA_AGENT_TOKEN)
          ? { eagerMcpServers: ['agora'] } : {}),
      } },
    };

    let sessionResp: JsonObject;
    let nativeSessionId: string;
    let resumed = false;

    if (input.resumeNativeSessionId) {
      const sessionCaps = asRecord(agentCaps?.sessionCapabilities) ?? asRecord(agentCaps?.session_capabilities);
      const resumeMethod = sessionCaps?.resume !== undefined ? 'session/resume' : 'session/load';
      sessionResp = await transport.request<JsonObject>(
        resumeMethod,
        { sessionId: input.resumeNativeSessionId, ...sessionParams },
        { signal },
      );
      const explicitReturnedId = asNonEmptyString(asRecord(sessionResp)?.sessionId);
      // ACP v1 session/resume & session/load may omit sessionId on success; a different ID indicates replacement.
      nativeSessionId = explicitReturnedId ?? input.resumeNativeSessionId;
      resumed = explicitReturnedId === undefined || explicitReturnedId === input.resumeNativeSessionId;
    } else {
      sessionResp = await transport.request<JsonObject>('session/new', sessionParams, { signal });
      const returnedId = asNonEmptyString(asRecord(sessionResp)?.sessionId);
      if (!returnedId) throw new AdapterCapabilityError(this.kind, 'ACP session/new response did not return sessionId');
      nativeSessionId = returnedId;
    }

    await this.applySessionOptions(transport, nativeSessionId, sessionResp, input, signal);
    // ACP accepted the advertised model/config option, or already had the exact selection.
    return { resumed, session: { nativeSessionId, resumed, capabilities, confirmedModel: input.model } };
  }

  startTurn(hostSessionId: string, input: StartTurnInput, signal?: AbortSignal): AsyncIterable<AgoraEvent> {
    return this.runTurn(
      hostSessionId, input, signal,
      (_session, base) => ({ ...base, pendingPrompts: 0, pendingSteers: 0, promptWait: new AbortController(),
        usageSettled: false, tracker: createAgyUpdateTracker(), accumulatedText: '' }),
      (session, active) => {
        const detach = active.cleanupAbort;
        active.cleanupAbort = () => {
          detach?.();
          clearTimeout(active.idle);
          active.promptWait.abort();
        };
        void this.sendPrompt(session, active, input.prompt, true);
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
    const outcome = active?.turnId === turnId && active.state === 'running'
      ? await this.sendPrompt(session, active, text, false) : 'stale';
    options?.onOutcome?.(outcome);
    return outcome;
  }

  // A live ACP process can lose its stream and stay idle waiting for a
  // steered input forever. Stop waiting for its receipts, never infer a stop.
  private watchSteer(session:AgySessionState, active:ActiveAgyTurn) {
    if (!active.pendingSteers || active.state!=='running' || session.closing || session.pendingApprovals.size ||
        active.tracker.startedToolCalls.size>active.tracker.completedToolCalls.size) {
      clearTimeout(active.idle);
      active.idle=undefined;
      return;
    }
    if (active.idle) {
      active.idle.refresh();
      return;
    }
    active.idle=setTimeout(()=>{
      if (session.activeTurn!==active || session.closing || active.state!=='running' || !active.pendingSteers) return;
      session.reconciliationRequired=true;
      this.finishWith(session.hostSessionId,active,'turn.failed',{
        code:'AGY_STEER_STALLED',nativeStatus:'steer_unconfirmed',retriable:false,executionOutcomeUnknown:true,
        message:'AGY 插话后长期无进展，无法确认本轮结果。请核对旧执行和插话送达情况。',
      });
    },this.options.steerIdleMs??15*60_000);
    active.idle.unref();
  }

  // AGY can finish the previous RPC as soon as a new prompt takes over. Both
  // requests share one stream, approval channel, write lease and terminal event.
  private async sendPrompt(session: AgySessionState, active: ActiveAgyTurn, text: string, initial: boolean): Promise<'accepted' | 'unknown' | 'rejected'> {
    active.pendingPrompts++;
    if (!initial) {
      active.pendingSteers++;
      this.watchSteer(session,active);
    }
    let result: JsonObject;
    try {
      result = await session.transport.sendRequestWithId<JsonObject>('session/prompt', {
        sessionId: session.nativeSessionId, prompt: [{ type: 'text', text }],
      }, {
        timeoutMs: 0, signal: active.promptWait.signal,
        preWrite: initial ? id => this.emitTurnStarted(session.hostSessionId, active, id) : undefined,
        onResultSync: () => {
          // The next message can arrive in the very same stdout buffer.
          if (active.pendingPrompts > 1 && active.accumulatedText.trim()) active.awaitingContinuation = true;
        },
      }).promise;
    } catch (error) {
      active.pendingPrompts--;
      if (!initial) active.pendingSteers--;
      this.watchSteer(session,active);
      // A refused addition leaves the original prompt in control.
      if (!session.closing && active.pendingPrompts === 0 && session.activeTurn === active && active.state !== 'ended')
        this.failPrompt(session, active, error);
      return error instanceof AdapterRpcError ? 'rejected' : 'unknown';
    }

    active.pendingPrompts--;
    if (!initial) active.pendingSteers--;
    this.watchSteer(session,active);
    if (session.activeTurn !== active || active.state === 'ended') return 'unknown';
    if (active.pendingPrompts) {
      const usage = mapAcpTurnUsageBucket(result?.usage);
      if (usage) active.priorUsage = addTokenBreakdowns(active.priorUsage ?? ZERO_TOKEN_BREAKDOWN, usage);
    } else {
      this.finishPrompt(session, active, result);
    }
    return result?.stopReason === 'end_turn' && !result.error ? 'accepted' : 'unknown';
  }

  private finishPrompt(session: AgySessionState, activeTurn: ActiveAgyTurn, result: JsonObject) {
    const { hostSessionId } = session;
    const response = asRecord(result);
    const stopReason = asNonEmptyString(response?.stopReason) ?? 'end_turn';
    this.closeLeftoverPendingApprovals(session, activeTurn);

    // Settle usage ONCE across ALL terminal outcomes (including cancelled turns that report usage).
    const finalUsage = this.settleTurnUsage(session, activeTurn, response?.usage);
    const usageField = finalUsage ? { usage: finalUsage } : {};

    if (stopReason === 'cancelled') {
      this.finishWith(hostSessionId, activeTurn, 'turn.cancelled', {
        reason: stopReason,
        nativeStatus: stopReason,
        cancelRequested: activeTurn.cancelRequested,
        ...(activeTurn.accumulatedText ? { finalText: activeTurn.accumulatedText } : {}),
        ...usageField,
      });
      return;
    }
    const failure = promptFailure(activeTurn.accumulatedText, stopReason, asRecord(response?.error));
    if (failure || activeTurn.awaitingContinuation) {
      const { text = '', ...reason } = failure ?? {code:'AGY_INCOMPLETE', message:'补充指令后没有收到最终答复，请核对已执行的操作。'};
      if (text) activeTurn.queue.push({ type: 'message.final', hostSessionId, turnId: activeTurn.turnId, text, timestamp: Date.now() });
      this.finishWith(hostSessionId, activeTurn, 'turn.failed', {
        ...reason,
        retriable: false, ...usageField,
      });
      return;
    }
    if (activeTurn.accumulatedText.length > 0) {
      activeTurn.queue.push({
        type: 'message.final',
        hostSessionId,
        turnId: activeTurn.turnId,
        text: activeTurn.accumulatedText,
        timestamp: Date.now(),
      });
    }
    this.finishWith(hostSessionId, activeTurn, 'turn.completed', {
      finalText: activeTurn.accumulatedText,
      stopReason,
      nativeStatus: stopReason,
      ...(activeTurn.cancelRequested ? { cancelRequested: true } : {}),
      ...usageField,
    });
  }

  private failPrompt(session: AgySessionState, activeTurn: ActiveAgyTurn, error: unknown) {
    const { hostSessionId } = session;
    const wasCancelling = activeTurn.state === 'cancelling' || activeTurn.cancelRequested;
    const finalUsage = this.settleTurnUsage(session, activeTurn, undefined);
    const isRpc = error instanceof AdapterRpcError;
    if (!isRpc) session.reconciliationRequired=true;

    if (isRpc && !wasCancelling && (error.rpcCode === 400 || /\bINVALID_ARGUMENT \(code 400\)/.test(error.message))) {
      this.finishWith(hostSessionId, activeTurn, 'turn.failed', {
        ...rejectedPrompt, retriable: false, ...(finalUsage ? { usage: finalUsage } : {}),
      });
    } else if (!isRpc && wasCancelling) {
      this.finishWith(hostSessionId, activeTurn, 'turn.cancelled', {
        reason: 'cancelled_with_rpc_abort',
        nativeStatus: 'disconnected_unknown',
        cancelRequested: true,
        executionOutcomeUnknown: true,
        ...(activeTurn.accumulatedText ? { finalText: activeTurn.accumulatedText } : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
      });
    } else {
      this.finishWith(hostSessionId, activeTurn, 'turn.failed', {
        code: !isRpc && (error as {code?:string})?.code==='ENGINE_OUTPUT_CLOSED' ? 'AGY_OUTPUT_CLOSED' : 'AGY_PROMPT_FAILED',
        message: toErrorMessage(error),
        retriable: false,
        nativeStatus: isRpc ? 'rpc_error' : 'unknown',
        ...(isRpc ? (wasCancelling ? { cancelRequested: true } : {}) : { executionOutcomeUnknown: true }),
      });
    }
  }

  async cancelTurn(hostSessionId: string, turnId: string): Promise<CancelTurnResult> {
    const cancel = this.beginCancelTurn(hostSessionId, turnId);
    if (!cancel) return 'already_ended';
    if (cancel.alreadyCancelling) return 'cancelling';
    const { session, active } = cancel;
    clearTimeout(active.idle);

    // ACP v1 cancellation protocol: respond cancelled to ALL pending permissions BEFORE session/cancel.
    this.declinePendingApprovals(
      session,
      (pending) => session.transport.respondResult(pending.id, ACP_CANCELLED_RESULT),
      { turn: active, reason: 'acp_cancel_replied', deleteEntry: true },
    );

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
    const found = this.lookupPendingApproval(hostSessionId, ref);
    if (!found) return 'stale';
    const resolved = resolveAcpPermissionOption(found.pending.options, decision);
    if (!resolved.matched) return 'unmatched_option';
    const outcome=this.respondPendingApproval(found.session,found.key,found.pending,resolved.payload,true);
    if (found.session.activeTurn) this.watchSteer(found.session,found.session.activeTurn);
    return outcome;
  }

  protected override async beforeCloseTransport(session: AgySessionState): Promise<void> {
    this.declinePendingApprovals(session, (pending) => session.transport.respondResult(pending.id, ACP_CANCELLED_RESULT));
    try {
      await session.transport.request('session/close', { sessionId: session.nativeSessionId }, { timeoutMs: 2_000 });
    } catch {
      // Best-effort close before terminating subprocess
    }
  }

  private materializeIsolatedSettings(
    input: OpenSessionInput,
    cwd: string,
    args: string[],
  ): string | undefined {
    if (!(this.options.isolateSettingsProfile ?? !this.options.spawnFn)) return undefined;

    const cliDirName = `agora-session-${randomUUID().slice(0, 12)}`;
    const isolatedSettingsDir = join(homedir(), '.gemini', 'antigravity-cli', cliDirName);
    const allow = new Set(['read_url(*)']);
    // On Linux the sandbox hides every path that no rule names, apart from the system folders. Toolchains, dependencies and
    // Git data often lie elsewhere, and commands of Codex and Claude Code can read them too. The first rule alone would
    // seal the caches, which commands may otherwise write.
    if (process.platform === 'linux')
      allow.add('read_file(*)').add('write_file(' + (process.env.XDG_CACHE_HOME || join(homedir(), '.cache')) + ')');
    const deny = protectedProviderPaths().flatMap(path=>['read_file('+path+')','write_file('+path+')']);
    // --add-dir grants workspace writes. Shared dependencies are read-only.
    const { projectRoots, sharedReadOnlyDeps } = input.principal.fileScope;
    for (const path of [...projectRoots, ...sharedReadOnlyDeps]) {
      const root = resolve(path);
      if (root !== cwd) allow.add('read_file(' + root + ')');
    }
    if (input.autoApproveDelivery && input.mcpServers.some(s =>
      s.name === 'agora' && s.transport === 'stdio' && s.env?.AGORA_AGENT_TOKEN)) allow.add('mcp(agora/*)');
    if (input.knowledgeReview) {
      allow.clear();
      deny.push('run_command(*)','read_file(*)','write_file(*)','read_url(*)','mcp(*)');
    }
    const settings = {
      agentMode: AGENT_MODE,
      toolPermission: 'proceed-in-sandbox',
      enableTerminalSandbox: true,
      allowNonWorkspaceAccess: false,
      trustedWorkspaces: [cwd],
      permissions: { allow: [...allow], deny },
    };
    mkdirSync(isolatedSettingsDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(isolatedSettingsDir, 'settings.json'), JSON.stringify(settings) + '\n', { mode: 0o600 });
    args.push(`--cli_dir_name=${cliDirName}`);
    return isolatedSettingsDir;
  }

  private settleTurnUsage(
    session: AgySessionState,
    activeTurn: ActiveAgyTurn,
    rawResultUsage: unknown,
  ): UsageSnapshot | undefined {
    const resultTurnUsage = mapAcpTurnUsageBucket(rawResultUsage);
    const progressTurnUsage = activeTurn.latestUsage?.turnUsage;
    const current: TokenUsageBreakdown | undefined =
      resultTurnUsage || progressTurnUsage ? { ...(progressTurnUsage ?? {}), ...(resultTurnUsage ?? {}) } : undefined;
    const effectiveTurnUsage = activeTurn.priorUsage
      ? addTokenBreakdowns(activeTurn.priorUsage, current ?? ZERO_TOKEN_BREAKDOWN) : current;
    if (!activeTurn.latestUsage && !effectiveTurnUsage) return undefined;

    let sessionCumulativeUsage = activeTurn.latestUsage?.sessionCumulativeUsage;
    let cumulativeSource = activeTurn.latestUsage?.sources?.sessionCumulativeUsage ?? 'unavailable';

    if (!sessionCumulativeUsage && effectiveTurnUsage && !session.resumed) {
      if (!activeTurn.usageSettled) {
        activeTurn.usageSettled = true;
        session.cumulativeTotals = addTokenBreakdowns(session.cumulativeTotals ?? ZERO_TOKEN_BREAKDOWN, effectiveTurnUsage);
      }
      sessionCumulativeUsage = session.cumulativeTotals;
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

  private async applySessionOptions(
    transport: JsonRpcStdioTransport,
    sessionId: string,
    sessionResp: JsonObject,
    input: OpenSessionInput,
    signal?: AbortSignal,
  ): Promise<void> {
    const configOptions = asRecords(sessionResp.configOptions);
    const pickStrings = (raw: unknown, ...keys: string[]) =>
      asRecords(raw).flatMap((rec) => {
        for (const k of keys) if (typeof rec[k] === 'string') return [rec[k]];
        return [];
      });

    const setConfig = async (configId: string, desired: string, strict: boolean) => {
      const opt = configOptions.find((o) => o.id === configId || o.category === configId);
      if (!opt) {
        if (configId === 'mode') throw new AdapterCapabilityError(this.kind, 'AGY cannot select the requested permission mode.');
        if (strict) throw new AdapterCapabilityError(this.kind, 'Model unavailable. AGY did not advertise a model selection option');
        return;
      }
      if (opt.currentValue === desired) return;
      const values = pickStrings(opt.options, 'value');
      const matched = values.find((v) => v.toLowerCase() === desired.toLowerCase());
      if (!matched) {
        // AGY hides the mode in which commands run without asking where its own sandbox cannot start.
        if (configId === 'mode') throw new IsolationRequirementError(this.kind, 'AGY does not offer the requested permission mode. Its sandbox may be unavailable.');
        if (strict) {
          throw new AdapterCapabilityError(
            this.kind,
            `AGY ACP option "${configId}" does not offer "${desired}". Available: ${values.join(', ')}`,
          );
        }
        return;
      }
      const response = await transport.request<JsonObject>('session/set_config_option', { sessionId, configId: String(opt.id), value: matched }, { signal });
      const reported = asRecords(asRecord(response)?.configOptions).find(o => o.id === opt.id)?.currentValue;
      if (configId === 'mode' && reported !== undefined && reported !== matched)
        throw new AdapterCapabilityError(this.kind, 'AGY confirmed a different permission mode.');
      if (strict && typeof reported === 'string' && reported !== matched)
        throw new AdapterCapabilityError(this.kind, 'Model unavailable. Engine confirmed a different selection');
    };

    if (input.model) {
      const modelsObj = asRecord(sessionResp.models);
      const availableModels = pickStrings(modelsObj?.availableModels, 'modelId', 'id');
      if (modelsObj?.currentModelId === input.model || availableModels.includes(input.model)) {
        if (modelsObj?.currentModelId !== input.model) {
          const result = await transport.request<JsonObject>('session/set_model', { sessionId, modelId: input.model }, { signal });
          const returned = asRecord(result)?.currentModelId ?? asRecord(result)?.modelId;
          if (typeof returned === 'string' && returned !== input.model)
            throw new AdapterCapabilityError(this.kind, 'Model unavailable. Engine confirmed a different selection');
        }
      } else {
        await setConfig('model', input.model, true);
      }
    }
    if (input.effort) await setConfig('thought_level', input.effort, false);

    const modesObj = asRecord(sessionResp.modes);
    const availableModes = pickStrings(modesObj?.availableModes, 'id');
    if (modesObj?.currentModeId === AGENT_MODE) return;
    if (availableModes.includes(AGENT_MODE)) {
      const response = await transport.request<JsonObject>('session/set_mode', { sessionId, modeId: AGENT_MODE }, { signal });
      const reported = asRecord(response)?.currentModeId;
      if (reported !== undefined && reported !== AGENT_MODE)
        throw new AdapterCapabilityError(this.kind, 'AGY confirmed a different permission mode.');
    } else {
      await setConfig('mode', AGENT_MODE, false);
    }
  }

  protected override handleNotification(session: AgySessionState, method: string, params: JsonObject): void {
    const active = session.activeTurn;
    if (!active || active.state === 'ended' || method !== 'session/update') return;
    const msgSessionId = asNonEmptyString(params.sessionId);
    if (msgSessionId && msgSessionId !== session.nativeSessionId) return;

    this.pushMappedEvents(
      active,
      mapAcpSessionUpdateToEvents(params, {
        hostSessionId: session.hostSessionId,
        turnId: active.turnId,
        tracker: active.tracker,
      }),
      (ev) => {
        // ACP streams text chunks without a final event per message. Split only
        // if new prose follows a tool, keeping the last reply if the tool ends the turn.
        if (ev.type === 'tool.started' && active.accumulatedText.trim()) active.toolAfterMessage = true;
        if (ev.type === 'message.delta' && (active.toolAfterMessage || active.awaitingContinuation) && ev.delta.trim()) {
          active.queue.push({ type: 'message.final', hostSessionId: session.hostSessionId,
            turnId: active.turnId, text: active.accumulatedText, timestamp: ev.timestamp });
          active.accumulatedText = '';
          active.toolAfterMessage = false;
          active.awaitingContinuation = false;
        }
        if (ev.type === 'usage.updated') active.latestUsage = ev.usage;
        else if (active.pendingSteers && (!('delta' in ev) || ev.delta)) this.watchSteer(session,active);
      },
    );
  }

  protected override handleServerRequest(
    session: AgySessionState,
    id: NativeRequestId,
    method: string,
    params: JsonObject,
  ): void {
    if (method !== 'session/request_permission') {
      session.transport.respondError(id, -32601, `Unsupported ACP agent request: ${method}`);
      return;
    }

    const active = session.activeTurn;
    const msgSessionId = asNonEmptyString(params.sessionId);
    if (
      !active ||
      active.state === 'ended' ||
      active.state === 'cancelling' ||
      (msgSessionId && msgSessionId !== session.nativeSessionId)
    ) {
      session.transport.respondResult(id, ACP_CANCELLED_RESULT);
      return;
    }

    const { event, options } = mapAcpPermissionRequestToEvent(id, params, {
      hostSessionId: session.hostSessionId,
      turnId: active.turnId,
      connectionInstanceId: session.connectionInstanceId,
      connectionGeneration: session.connectionGeneration,
    });
    session.pendingApprovals.set(requestKey(id), { id, turnId: active.turnId, options, responded: false });
    this.watchSteer(session,active);
    active.queue.push(event);
  }
}
