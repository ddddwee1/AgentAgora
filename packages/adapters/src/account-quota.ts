import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { AccountQuotaSchema, type AccountQuota, type ProductionEngineKind } from '@agora/protocol';
import { claudeEnvironment } from './claude/claude-event-mapper.js';
import { AdapterRpcError } from './contract.js';
import { JsonRpcStdioTransport, type JsonObject, type SpawnFunction } from './json-rpc-stdio.js';
import { providerInvocation } from './process-guard.js';
import { quotaSnapshot } from './quota-windows.js';

const run = promisify(execFile);
const unsupported = Symbol('unsupported');

async function agy(args: string[], signal: AbortSignal) {
  const cmd = providerInvocation('agy', args, { endWithGuard: true });
  const { stdout, stderr } = await run(cmd.command, cmd.args, {
    cwd: homedir(), encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' },
    signal, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
  });
  // AGY writes its help to stderr, but only stdout is a usage response.
  return args.includes('--help') ? stdout + '\n' + stderr : stdout;
}

export async function readQuota(adapter: ProductionEngineKind, signal: AbortSignal,
    options: { spawnFn?: SpawnFunction; runAgy?: typeof agy } = {}): Promise<unknown> {
  signal.throwIfAborted();
  if (adapter === 'agy-acp') {
    const execute = options.runAgy ?? agy;
    // A positional argument on an older CLI could be treated as a prompt.
    if (!/^[ \t]+usage[ \t]+\S/m.test(await execute(['--help'], signal))) throw unsupported;
    const help = await execute(['usage', '--help'], signal);
    if (!/^\s*--json\b/m.test(help)) throw unsupported;
    return JSON.parse(await execute(['usage', '--json'], signal));
  }

  const claude = adapter === 'claude-code';
  const transport = new JsonRpcStdioTransport({
    cwd: homedir(), spawnFn: options.spawnFn,
    ...(claude ? {
      command: 'claude', args: ['-p', '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
        '--await-initialize', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config', '--tools', ''],
      env: claudeEnvironment(), wire: 'claude-stream' as const,
    } : { command: 'codex', args: ['app-server'], includeJsonRpcVersionField: false }),
  });
  try {
    if (claude) {
      const { capabilities } = await transport.request<JsonObject>('initialize', {}, { signal });
      if (!Array.isArray(capabilities) || !capabilities.includes('get_usage_detached_v1')) throw unsupported;
      // The usage control also has a local transcript analysis mode. We need only the plan.
      return await transport.request('get_usage', { skip_behaviors: true }, { signal });
    }
    await transport.request('initialize', { clientInfo: { name: 'agora', version: '1.0.0' } }, { signal });
    transport.notify('initialized', {});
    return await transport.request('account/rateLimits/read', {}, { signal });
  } finally {
    await transport.close();
  }
}

function failure(error: unknown): AccountQuota['status'] {
  if (error === unsupported || (error instanceof AdapterRpcError && error.rpcCode === -32601)) return 'unsupported';
  const text = error instanceof Error ? error.message : '';
  if (/not logged in|sign in required|login required|not authenticated|unauthorized|authentication required|please log in/i.test(text))
    return 'signed_out';
  if (/unknown (?:command|option|method|request)|method not found|unrecognized (?:argument|option)|not supported/i.test(text))
    return 'unsupported';
  return 'unavailable';
}

type Read = (adapter: ProductionEngineKind, signal: AbortSignal) => Promise<unknown>;

// Instantiated once in the local daemon. No timer, file or CLI is opened until
// a client asks. Each engine has its own deadline, cache and single in-flight read.
export class QuotaMonitor {
  private cache = new Map<ProductionEngineKind, AccountQuota>();
  private pending = new Map<ProductionEngineKind, Promise<AccountQuota>>();
  private forcedAt = new Map<ProductionEngineKind, number>();
  private stop = new AbortController();

  constructor(private installed: (adapter: ProductionEngineKind) => boolean,
    private read: Read = readQuota, private timeoutMs = 10_000) {}

  close() { this.stop.abort(); }

  get = (adapter: ProductionEngineKind, refresh = false): Promise<AccountQuota> => {
    const active = this.pending.get(adapter);
    if (active) return active;
    const old = this.cache.get(adapter);
    const now = Date.now();
    const last = refresh ? this.forcedAt.get(adapter) : old?.checkedAt;
    if (old && last !== undefined && now >= last && now - last < (refresh ? 10_000 : 300_000) &&
        !old.windows.some(w => w.resetsAt && w.resetsAt > old.checkedAt && w.resetsAt <= now))
      return Promise.resolve(old);
    if (refresh) this.forcedAt.set(adapter, now);
    const request = this.check(adapter).then(snapshot => {
      this.cache.set(adapter, snapshot);
      return snapshot;
    }).finally(() => { this.pending.delete(adapter); });
    this.pending.set(adapter, request);
    return request;
  };

  private async check(adapter: ProductionEngineKind): Promise<AccountQuota> {
    const empty = (status: AccountQuota['status']): AccountQuota => ({ adapter, status, checkedAt: Date.now(), windows: [] });
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
    const signal = AbortSignal.any([timeout.signal, this.stop.signal]);
    try {
      if (!this.installed(adapter)) return empty('missing');
      const aborted = new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const raw = await Promise.race([aborted, Promise.resolve().then(() => this.read(adapter, signal))]);
      return AccountQuotaSchema.parse(quotaSnapshot(adapter, raw, Date.now()));
    } catch (error) {
      // Never cache the previous account's figures after a failure, nor forward
      // CLI output or exceptions (they sometimes contain names and login links).
      return empty(timeout.signal.aborted ? 'timeout' : failure(error));
    } finally {
      clearTimeout(timer);
    }
  }
}
