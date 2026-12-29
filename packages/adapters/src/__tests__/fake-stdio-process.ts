import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';
import { expect } from 'vitest';
import type { JsonObject, SpawnFunction, SpawnedProcessLike } from '../json-rpc-stdio.js';

export interface FakeServerConnection {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  readonly received: JsonObject[];
  send(message: JsonObject): void;
  endOutput(): void;
  sendStderr(text: string): void;
  exit(code?: number | null, signal?: NodeJS.Signals | null): void;
}

class FakeChildProcess extends EventEmitter implements SpawnedProcessLike {
  // Above any PID a system hands out. Closing a running turn looks up the children of this process.
  readonly pid = 2 ** 30;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  onKill?: () => void;

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    if (this.onKill) {
      this.onKill();
      return true;
    }
    this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    queueMicrotask(() => {
      this.stdout.end();
      this.stderr.end();
      this.emit('exit', null, this.signalCode);
    });
    return true;
  }

  triggerExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
  }
}

/** What an engine is told to start for a stdio MCP server: the command behind the process guard of this system. */
export const guarded = (...command: string[]) => process.platform === 'darwin'
  ? { command: '/usr/bin/sandbox-exec', args: ['-p', expect.stringContaining('/operator'), ...command] }
  : { command: expect.stringMatching(/\/bwrap$/), args: expect.arrayContaining(['--unshare-user', ...command]) };

/** What Codex answers when it grants what the request asks for: full access, or the profile of a knowledge review. */
export function threadReply(request: JsonObject, id: unknown) {
  const { permissions, approvalPolicy, runtimeWorkspaceRoots } = request.params as JsonObject;
  return {
    thread: { id }, approvalPolicy, runtimeWorkspaceRoots,
    ...(permissions
      ? { activePermissionProfile: { id: permissions, extends: ':read-only' }, sandbox: { type: 'readOnly', networkAccess: false } }
      : { activePermissionProfile: null, sandbox: { type: 'dangerFullAccess' } }),
  };
}

export function createFakeSpawn(
  onMessage: (conn: FakeServerConnection, msg: JsonObject) => void,
  /** Replaces the immediate exit on a signal. The handler has to call `conn.exit`. */
  onKill?: (conn: FakeServerConnection) => void,
  /** Requests that get the same plain answer in every test. One that has to time an answer itself leaves it out. */
  routine: Record<string, JsonObject> = { 'config/read': { config: {} }, 'thread/backgroundTerminals/clean': {} },
): { spawnFn: SpawnFunction; connections: FakeServerConnection[] } {
  const connections: FakeServerConnection[] = [];

  const spawnFn: SpawnFunction = (command, args, options) => {
    const child = new FakeChildProcess();
    const received: JsonObject[] = [];
    const conn: FakeServerConnection = {
      command,
      args,
      options,
      received,
      send: (message) => {
        child.stdout.write(`${JSON.stringify(message)}\n`);
      },
      endOutput: () => { child.stdout.end(); },
      sendStderr: (text) => {
        child.stderr.write(text);
      },
      exit: (code = 0, signal = null) => child.triggerExit(code, signal),
    };
    connections.push(conn);
    if (onKill) child.onKill = () => onKill(conn);

    const rl = createInterface({ input: child.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as JsonObject;
      received.push(msg);
      const result = routine[String(msg.method)];
      if (result) conn.send({ id: msg.id, result });
      else onMessage(conn, msg);
    });

    return child;
  };

  return { spawnFn, connections };
}
