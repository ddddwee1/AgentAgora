import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { NativeRequestId } from '@agora/protocol';
import { AdapterRpcError } from './contract.js';
import { asRecord, isNativeRequestId, requestKey, toErrorMessage } from './protocol-utils.js';

// Use the same names and real paths for the MCP guard and all three native sandboxes.
export function protectedProviderPaths() {
  const home=resolve(process.env.AGORA_HOME||join(homedir(),'.agora'));
  const base=existsSync(home)?realpathSync(home):home;
  const denied=[join(homedir(),'.config','agora-knowledge'),
    ...['tokens','contributors','libraries','operator','archives','libraries.yaml','remote.key'].map(n=>join(base,n))];
  return [...new Set(denied.flatMap(p=>existsSync(p)?[p,realpathSync(p)]:[p]))];
}

export function providerInvocation(command:string,args:readonly string[]) {
  if(process.platform!=='darwin')return {command,args:[...args]};
  const rules=protectedProviderPaths().map(p=>'(subpath '+JSON.stringify(p)+')').join(' ');
  const profile='(version 1)(allow default)(deny file-read-data file-write* '+rules+')';
  return {command:'/usr/bin/sandbox-exec',args:['-p',profile,command,...args]};
}

export type JsonObject = Record<string, unknown>;

export interface SpawnedProcessLike {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => SpawnedProcessLike;

/**
 * How messages are framed. Both are one JSON object per line.
 * - `json-rpc`: JSON-RPC 2.0 (Codex app-server, AGY ACP).
 * - `claude-stream`: the stream-json control protocol of Claude Code. A request is a `control_request` whose `request`
 *   carries the method as `subtype`; the engine answers with a `control_response`. Its own requests arrive as
 *   `control_request` too. Every other line, such as `assistant` or `result`, is a notification named by its `type`, with
 *   the whole line as its parameters. `notify(type, fields)` writes `{type, ...fields}`, which is how a user message is sent.
 */
export type WireFormat = 'json-rpc' | 'claude-stream';

// Model hosts use exactly one engine-native command sandbox. Only helper
// processes that do not themselves apply Seatbelt receive our process guard.
export type NativeSandbox =
  | { readonly engine: 'codex-app-server'; readonly name: string; readonly definition: string }
  | { readonly engine: 'claude-code' }
  | { readonly engine: 'agy-acp' };

export interface JsonRpcTransportOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly nativeSandbox?: NativeSandbox;
  readonly env?: NodeJS.ProcessEnv;
  readonly wire?: WireFormat;
  readonly includeJsonRpcVersionField?: boolean;
  readonly idStyle?: 'number' | 'string';
  readonly defaultRequestTimeoutMs?: number;
  readonly spawnFn?: SpawnFunction;
  readonly onNotification?: (method: string, params: JsonObject) => void;
  readonly onServerRequest?: (id: NativeRequestId, method: string, params: JsonObject) => void;
  readonly onEnvelope?: (direction: 'inbound' | 'outbound', envelope: JsonObject) => void;
  readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void;
}

interface PendingRpc {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly onResultSync?: (value: unknown) => void;
}

const MAX_STDERR_TAIL = 8_192;
const CLOSE_GRACE_MS = 1_500;

/**
 * Bidirectional NDJSON JSON-RPC 2.0 transport over stdio.
 * Losslessly preserves both string and integer request IDs on incoming server requests.
 */
export class JsonRpcStdioTransport {
  private readonly child: SpawnedProcessLike;
  private readonly readline?: ReadlineInterface;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly exitPromise: Promise<void>;
  private exitPromiseResolve?: () => void;
  private nextId = 1;
  private stderrTail = '';
  private closed = false;
  private exited = false;

  constructor(private readonly options: JsonRpcTransportOptions) {
    const spawnFn: SpawnFunction =
      options.spawnFn ??
      ((command, args, spawnOpts) => nodeSpawn(command, args, spawnOpts) as unknown as ChildProcess);

    // Engine hosts apply Seatbelt to each command. Wrapping them would
    // make the second sandbox_apply fail with EPERM before even pwd can run.
    const native = options.nativeSandbox;
    const profile = native?.engine==='codex-app-server' ? native : undefined;
    if (native?.engine==='agy-acp' && (options.args[0]!=='acp' || !options.args.includes('--sandbox') ||
        (!options.spawnFn && !options.args.some(a=>a.startsWith('--cli_dir_name=agora-session-')))))
      throw new Error('Expected a managed AGY sandbox session');
    if (profile && options.args[0] !== 'app-server') throw new Error('Expected Codex app-server');
    if (native?.engine==='claude-code') {
      const args = options.args;
      if (options.wire !== 'claude-stream' || args[0] !== '-p' ||
          !args.includes('--strict-mcp-config') || !args.includes('--await-initialize') ||
          args[args.indexOf('--setting-sources') + 1] !== '' ||
          args[args.indexOf('--initialize-fields') + 1] !== 'settings')
        throw new Error('Expected a managed Claude Code session');
    }
    const invocation = profile ? {
      command: options.command,
      args: [...options.args, '-c', 'permissions.' + profile.name + '=' + profile.definition,
        '-c', 'default_permissions=' + JSON.stringify(profile.name)],
    } : options.spawnFn || native ? options : providerInvocation(options.command,options.args);
    this.child = spawnFn(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.exitPromise = new Promise<void>((resolve) => {
      this.exitPromiseResolve = resolve;
    });
    // Listen before anything can throw. A process that could not start reports it on a later tick.
    this.child.on('error', (error) => {
      this.rejectAllPending(new Error(`Transport process error (${options.command}): ${error.message}`));
      // Without a PID nothing was started, so no exit event will ever confirm the stop.
      if (this.child.pid === undefined) this.finishExit(null, null);
    });
    if (!this.child.stdin || !this.child.stdout) {
      throw new Error(`Failed to open stdio pipes for command "${options.command}"`);
    }

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL);
    });

    this.readline = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.readline.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        this.handleInboundLine(trimmed);
      } catch (error) {
        // One message that cannot be handled must not end the daemon and every other session with it.
        this.noteError(error);
      }
    });

    // ACP may lose stdout without its process exiting. Its prompt RPC has no
    // wall-clock timeout. Reject pending calls without manufacturing an OS exit.
    if (native?.engine==='agy-acp') {
      const lost=()=>{
        if (this.closed || this.exited) return;
        this.closed=true;
        this.rejectAllPending(Object.assign(new Error('AGY output stream closed'),{code:'ENGINE_OUTPUT_CLOSED'}));
      };
      this.readline.on('error',lost);
      this.readline.on('close',lost);
      this.child.stdout.on('close',lost);
    }

    // A pipe can fail asynchronously even after write() returned successfully.
    this.child.stdin.on('error', error => {
      if (this.closed) return;
      this.closed = true;
      this.rejectAllPending(new Error('Engine input pipe closed: ' + error.message));
      // Only an actual child exit confirms that remote execution has stopped.
      void this.close();
    });
    this.child.on('exit', (code, signal) => this.finishExit(code, signal));
  }

  private finishExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.closed = true;
    this.readline?.close();
    const tail = this.stderrTail.trim();
    const suffix = tail ? ` | stderr: ${tail.slice(-500)}` : '';
    // The code keeps words in the error output from being read as a reason.
    this.rejectAllPending(Object.assign(
      new Error(`Transport process exited (code=${String(code)}, signal=${String(signal)})${suffix}`), { code: 'ENGINE_EXITED' }));
    this.options.onExit?.({ code, signal, stderrTail: tail });
    this.exitPromiseResolve?.();
  }

  private noteError(error: unknown): void {
    this.stderrTail = `${this.stderrTail}\n[agora] ${toErrorMessage(error)}\n`.slice(-MAX_STDERR_TAIL);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get codexProfileName() {
    return this.options.nativeSandbox?.engine==='codex-app-server' ? this.options.nativeSandbox.name : undefined;
  }

  get isAlive(): boolean {
    return !this.closed && !this.exited && this.child.exitCode === null && this.child.signalCode === null;
  }

  get exitConfirmed(): boolean {
    return this.exited;
  }

  waitForExit(): Promise<void> {
    return this.exitPromise;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  /**
   * Sends a JSON-RPC request and returns both the minted request ID and the response promise.
   * Exposing `id` lets callers (such as ACP prompt turns) correlate without guessing.
   */
  sendRequestWithId<T = unknown>(
    method: string,
    params: JsonObject,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onResultSync?: (result: T) => void;
      preWrite?: (id: NativeRequestId) => void;
    },
  ): { id: NativeRequestId; promise: Promise<T> } {
    const id = this.allocateId();
    if (this.closed || !this.child.stdin) {
      return { id, promise: Promise.reject(new Error(`Cannot send "${method}": transport is closed`)) };
    }

    const key = requestKey(id);
    const timeoutMs = options?.timeoutMs ?? this.options.defaultRequestTimeoutMs ?? 120_000;

    const claude = this.options.wire === 'claude-stream';
    const promise = new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(key);
        fn();
      };

      const onAbort = () => settle(() => reject(new Error(`RPC "${method}" aborted by caller signal`)));
      const timer =
        timeoutMs > 0
          ? setTimeout(() => settle(() => reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`))), timeoutMs)
          : undefined;

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(key, {
        method,
        resolve: (value) => settle(() => resolve(value as T)),
        reject: (error) => settle(() => reject(error)),
        ...(options?.onResultSync ? { onResultSync: (value) => options.onResultSync?.(value as T) } : {}),
      });

      try {
        // Invoke preWrite BEFORE stdin write so synchronous replies never precede turn.started.
        options?.preWrite?.(id);
        this.writeEnvelope(claude
          ? { type: 'control_request', request_id: String(id), request: { ...params, subtype: method } }
          : this.buildEnvelope({ id, method, params }));
      } catch (error) {
        settle(() => reject(error instanceof Error ? error : new Error(toErrorMessage(error))));
      }
    });

    return { id, promise };
  }

  request<T = unknown>(
    method: string,
    params: JsonObject,
    options?: { timeoutMs?: number; signal?: AbortSignal; onResultSync?: (result: T) => void },
  ): Promise<T> {
    return this.sendRequestWithId<T>(method, params, options).promise;
  }

  notify(method: string, params?: JsonObject): void {
    if (this.options.wire === 'claude-stream') {
      if (this.closed || !this.child.stdin) throw new Error(`Cannot send "${method}": transport is closed`);
      this.writeEnvelope({ ...params, type: method });
      return;
    }
    this.sendMessage({ method, ...(params !== undefined ? { params } : {}) }, `send notification "${method}"`);
  }

  /** Responds to an incoming server-initiated request preserving exact string/number ID type. */
  respondResult(id: NativeRequestId, result: JsonObject): void {
    if (this.options.wire === 'claude-stream') {
      if (this.closed || !this.child.stdin) throw new Error(`Cannot respond to request ${String(id)}: transport is closed`);
      this.writeEnvelope({ type: 'control_response', response: { subtype: 'success', request_id: String(id), response: result } });
      return;
    }
    this.sendMessage({ id, result }, `respond to request ${String(id)}`);
  }

  respondError(id: NativeRequestId, code: number, message: string, data?: unknown): void {
    if (this.closed || !this.child.stdin) return;
    if (this.options.wire === 'claude-stream') {
      this.writeEnvelope({ type: 'control_response', response: { subtype: 'error', request_id: String(id), error: message } });
      return;
    }
    this.writeEnvelope(this.buildEnvelope({ id, error: { code, message, ...(data !== undefined ? { data } : {}) } }));
  }

  /**
   * Attempts graceful SIGTERM -> SIGKILL shutdown and waits up to the close grace window.
   * Returns `true` ONLY when child exit has actually been observed.
   */
  async close(): Promise<boolean> {
    if (this.exited) return true;
    this.closed = true;
    const ignore = (fn: () => void) => {
      try {
        fn();
      } catch {
        // ignore broken pipe or already-exited subprocess
      }
    };
    ignore(() => this.child.stdin?.end());
    ignore(() => this.child.kill('SIGTERM'));

    const graceTimer = setTimeout(() => {
      if (!this.exited) ignore(() => this.child.kill('SIGKILL'));
    }, CLOSE_GRACE_MS);

    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.exitPromise, new Promise<void>(resolve => {
        timeout = setTimeout(resolve, CLOSE_GRACE_MS + 500);
      })]);
    } finally {
      clearTimeout(timeout);
      clearTimeout(graceTimer);
      if (this.exited) this.readline?.close();
    }
    return this.exited;
  }

  private allocateId(): NativeRequestId {
    const seq = this.nextId++;
    // Claude Code names requests with strings, and answers with the same string.
    if (this.options.wire === 'claude-stream') return `agora-${seq}`;
    return this.options.idStyle === 'string' ? `req-${seq}` : seq;
  }

  private buildEnvelope(body: JsonObject): JsonObject {
    return this.options.includeJsonRpcVersionField === false ? body : { jsonrpc: '2.0', ...body };
  }

  private sendMessage(body: JsonObject, action: string): void {
    if (this.closed || !this.child.stdin) throw new Error(`Cannot ${action}: transport is closed`);
    this.writeEnvelope(this.buildEnvelope(body));
  }

  private writeEnvelope(envelope: JsonObject): void {
    if (!this.child.stdin) throw new Error('Transport stdin is unavailable');
    this.options.onEnvelope?.('outbound', envelope);
    this.child.stdin.write(`${JSON.stringify(envelope)}\n`);
  }

  private handleInboundLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const envelope = asRecord(parsed);
    if (!envelope) return;
    // config/read may include credentials from unrelated servers. Never trace its body.
    if (!this.codexProfileName || !asRecord(envelope.result)?.config)
      this.options.onEnvelope?.('inbound', envelope);
    if (this.options.wire === 'claude-stream') {
      this.handleClaudeLine(envelope);
      return;
    }

    const hasMethod = typeof envelope.method === 'string';
    const hasId = isNativeRequestId(envelope.id);
    if (hasMethod) {
      const params = asRecord(envelope.params) ?? {};
      if (!hasId) {
        this.options.onNotification?.(envelope.method as string, params);
        return;
      }
      // An engine may still ask for something while it is being shut down. Nobody is left to answer.
      if (this.closed) return;
      const id = envelope.id as NativeRequestId;
      try {
        this.options.onServerRequest?.(id, envelope.method as string, params);
      } catch (error) {
        this.respondError(id, -32603, 'Request could not be handled');
        throw error;
      }
      return;
    }
    if (!hasId) return;

    const pending = this.pending.get(requestKey(envelope.id as NativeRequestId));
    if (!pending) return;

    const hasError = Object.prototype.hasOwnProperty.call(envelope, 'error') && envelope.error !== undefined && envelope.error !== null;
    const hasResult = Object.prototype.hasOwnProperty.call(envelope, 'result') && envelope.result !== undefined;

    if (hasError && hasResult) {
      pending.reject(new Error(`Malformed JSON-RPC response for "${pending.method}": contains both result and error`));
      return;
    }

    if (hasError) {
      const err = asRecord(envelope.error);
      if (
        err &&
        typeof err.code === 'number' &&
        Number.isInteger(err.code) &&
        typeof err.message === 'string' &&
        err.message.trim().length > 0
      ) {
        pending.reject(new AdapterRpcError(pending.method, err.code, err.message, err.data));
      } else {
        pending.reject(new Error(`Malformed JSON-RPC error response for "${pending.method}"`));
      }
      return;
    }

    if (!hasResult) {
      pending.reject(new Error(`Malformed JSON-RPC response for "${pending.method}": missing both result and error`));
      return;
    }

    // Invoke synchronous wire-order hook BEFORE resolving microtask promise.
    pending.onResultSync?.(envelope.result);
    pending.resolve(envelope.result);
  }

  private handleClaudeLine(envelope: JsonObject): void {
    const type = typeof envelope.type === 'string' ? envelope.type : 'unknown';
    if (type === 'control_response') {
      const response = asRecord(envelope.response);
      const id = response?.request_id;
      if (typeof id !== 'string' || !id) return;
      const pending = this.pending.get(requestKey(id));
      if (!pending) return;
      if (response!.subtype === 'success') {
        const result = asRecord(response!.response) ?? {};
        pending.onResultSync?.(result);
        pending.resolve(result);
        return;
      }
      const message = typeof response!.error === 'string' && response!.error.trim() ? response!.error : 'request failed';
      pending.reject(new AdapterRpcError(pending.method, -32000, message));
      return;
    }
    if (type === 'control_request') {
      const id = envelope.request_id;
      const request = asRecord(envelope.request);
      if (typeof id !== 'string' || !id || !request || typeof request.subtype !== 'string') return;
      // An engine may still ask for something while it is being shut down. Nobody is left to answer.
      if (this.closed) return;
      try {
        this.options.onServerRequest?.(id, request.subtype, request);
      } catch (error) {
        this.respondError(id, -32603, 'Request could not be handled');
        throw error;
      }
      return;
    }
    this.options.onNotification?.(type, envelope);
  }

  private rejectAllPending(error: Error): void {
    for (const pending of [...this.pending.values()]) pending.reject(error);
    this.pending.clear();
  }
}
