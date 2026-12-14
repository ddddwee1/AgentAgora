import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { NativeRequestId } from '@agora/protocol';
import { AdapterRpcError } from './contract.js';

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

export interface JsonRpcTransportOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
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
  readonly timer?: ReturnType<typeof setTimeout>;
}

const MAX_STDERR_TAIL = 8_192;
const CLOSE_GRACE_MS = 1_500;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNativeRequestId(value: unknown): value is NativeRequestId {
  return (typeof value === 'number' && Number.isInteger(value)) || (typeof value === 'string' && value.length > 0);
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 transport over stdio.
 * Losslessly preserves both string and integer request IDs on incoming server requests.
 */
export class JsonRpcStdioTransport {
  private readonly child: SpawnedProcessLike;
  private readonly readline: ReadlineInterface;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly includeJsonRpcVersionField: boolean;
  private readonly idStyle: 'number' | 'string';
  private readonly defaultTimeoutMs: number;
  private readonly onNotification?: (method: string, params: JsonObject) => void;
  private readonly onServerRequest?: (id: NativeRequestId, method: string, params: JsonObject) => void;
  private readonly onEnvelope?: (direction: 'inbound' | 'outbound', envelope: JsonObject) => void;
  private readonly onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void;

  private nextId = 1;
  private stderrTail = '';
  private closed = false;
  private exited = false;
  private exitPromiseResolve?: () => void;
  private readonly exitPromise: Promise<void>;

  constructor(options: JsonRpcTransportOptions) {
    this.includeJsonRpcVersionField = options.includeJsonRpcVersionField ?? true;
    this.idStyle = options.idStyle ?? 'number';
    this.defaultTimeoutMs = options.defaultRequestTimeoutMs ?? 120_000;
    this.onNotification = options.onNotification;
    this.onServerRequest = options.onServerRequest;
    this.onEnvelope = options.onEnvelope;
    this.onExit = options.onExit;

    const spawnFn: SpawnFunction =
      options.spawnFn ??
      ((command, args, spawnOpts) => nodeSpawn(command, args, spawnOpts) as unknown as ChildProcess);

    this.child = spawnFn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (!this.child.stdin || !this.child.stdout) {
      throw new Error(`Failed to open stdio pipes for command "${options.command}"`);
    }

    this.exitPromise = new Promise<void>((resolve) => {
      this.exitPromiseResolve = resolve;
    });

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL);
    });

    this.readline = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.readline.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleInboundLine(trimmed);
    });

    this.child.on('error', (error) => {
      this.rejectAllPending(new Error(`Transport process error (${options.command}): ${error.message}`));
    });

    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.closed = true;
      this.readline.close();
      const tail = this.stderrTail.trim();
      const suffix = tail ? ` | stderr: ${tail.slice(-500)}` : '';
      this.rejectAllPending(
        new Error(`Transport process exited (code=${String(code)}, signal=${String(signal)})${suffix}`),
      );
      this.onExit?.({ code, signal, stderrTail: tail });
      this.exitPromiseResolve?.();
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isAlive(): boolean {
    return !this.exited && this.child.exitCode === null && this.child.signalCode === null;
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
    if (this.closed || !this.child.stdin) {
      const id = this.allocateId();
      return { id, promise: Promise.reject(new Error(`Cannot send "${method}": transport is closed`)) };
    }

    const id = this.allocateId();
    const key = this.idKey(id);
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;

    const promise = new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(key);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`RPC "${method}" aborted by caller signal`));
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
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
        resolve: (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value as T);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
        ...(options?.onResultSync ? { onResultSync: (value) => options.onResultSync?.(value as T) } : {}),
        timer,
      });

      const payload: JsonObject = {
        ...(this.includeJsonRpcVersionField ? { jsonrpc: '2.0' } : {}),
        id,
        method,
        params,
      };

      try {
        // Allows callers (e.g. ACP session/prompt) to publish turn.started with the minted ID
        // BEFORE the request hits stdin so synchronous mock replies never arrive out of order.
        options?.preWrite?.(id);
        this.writeEnvelope(payload);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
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
    if (this.closed || !this.child.stdin) {
      throw new Error(`Cannot send notification "${method}": transport is closed`);
    }
    const payload: JsonObject = {
      ...(this.includeJsonRpcVersionField ? { jsonrpc: '2.0' } : {}),
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeEnvelope(payload);
  }

  /** Responds to an incoming server-initiated request preserving exact string/number ID type. */
  respondResult(id: NativeRequestId, result: JsonObject): void {
    if (this.closed || !this.child.stdin) {
      throw new Error(`Cannot respond to request ${String(id)}: transport is closed`);
    }
    const payload: JsonObject = {
      ...(this.includeJsonRpcVersionField ? { jsonrpc: '2.0' } : {}),
      id,
      result,
    };
    this.writeEnvelope(payload);
  }

  respondError(id: NativeRequestId, code: number, message: string, data?: unknown): void {
    if (this.closed || !this.child.stdin) return;
    const payload: JsonObject = {
      ...(this.includeJsonRpcVersionField ? { jsonrpc: '2.0' } : {}),
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
    this.writeEnvelope(payload);
  }

  /**
   * Attempts graceful SIGTERM -> SIGKILL shutdown and waits up to the close grace window.
   * Returns `true` ONLY when child exit has actually been observed; returns `false` if the
   * subprocess is still alive when the timeout elapses (callers must block reuse until waitForExit()).
   */
  async close(): Promise<boolean> {
    if (this.exited) return true;
    this.closed = true;
    try {
      this.child.stdin?.end();
    } catch {
      // ignore broken pipe on close
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore if already exited
    }

    const graceTimer = setTimeout(() => {
      if (!this.exited) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, CLOSE_GRACE_MS);

    try {
      await Promise.race([this.exitPromise, new Promise<void>((r) => setTimeout(r, CLOSE_GRACE_MS + 500))]);
    } finally {
      clearTimeout(graceTimer);
      if (this.exited) {
        this.readline.close();
      }
    }
    return this.exited;
  }

  private allocateId(): NativeRequestId {
    const seq = this.nextId++;
    return this.idStyle === 'string' ? `req-${seq}` : seq;
  }

  private idKey(id: NativeRequestId): string {
    return `${typeof id}:${String(id)}`;
  }

  private writeEnvelope(envelope: JsonObject): void {
    if (!this.child.stdin) throw new Error('Transport stdin is unavailable');
    this.onEnvelope?.('outbound', envelope);
    this.child.stdin.write(`${JSON.stringify(envelope)}\n`);
  }

  private handleInboundLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    this.onEnvelope?.('inbound', parsed);

    const hasMethod = typeof parsed.method === 'string';
    const hasId = isNativeRequestId(parsed.id);

    if (hasMethod && hasId) {
      // Incoming server-initiated request
      const params = isRecord(parsed.params) ? parsed.params : {};
      this.onServerRequest?.(parsed.id as NativeRequestId, parsed.method as string, params);
      return;
    }

    if (hasMethod && !hasId) {
      // Incoming notification
      const params = isRecord(parsed.params) ? parsed.params : {};
      this.onNotification?.(parsed.method as string, params);
      return;
    }

    if (!hasMethod && hasId) {
      // Response to one of our outgoing requests
      const key = this.idKey(parsed.id as NativeRequestId);
      const pending = this.pending.get(key);
      if (!pending) return;

      if (isRecord(parsed.error)) {
        const code = typeof parsed.error.code === 'number' ? parsed.error.code : -32000;
        const message = typeof parsed.error.message === 'string' ? parsed.error.message : 'Unknown RPC error';
        pending.reject(new AdapterRpcError(pending.method, code, message, parsed.error.data));
      } else {
        // Invoke synchronous wire-order hook BEFORE resolving microtask promise so
        // batched follow-up notifications see the bound response state immediately.
        pending.onResultSync?.(parsed.result);
        pending.resolve(parsed.result);
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const pending of [...this.pending.values()]) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}
