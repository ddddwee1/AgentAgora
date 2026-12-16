import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { SpawnOptions } from 'node:child_process';
import type { JsonObject, SpawnFunction, SpawnedProcessLike } from '../json-rpc-stdio.js';

export interface FakeServerConnection {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  readonly received: JsonObject[];
  send(message: JsonObject): void;
  sendStderr(text: string): void;
  exit(code?: number | null, signal?: NodeJS.Signals | null): void;
}

class FakeChildProcess extends EventEmitter implements SpawnedProcessLike {
  readonly pid = 99_999;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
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

// Minimal success reply for a session with the requested sandbox and approval policy.
export function threadReply(request: JsonObject, id: unknown) {
  const params = request.params as JsonObject;
  return {
    thread: { id }, approvalPolicy: params.approvalPolicy,
    sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', writableRoots: [], networkAccess: false },
  };
}

export function createFakeSpawn(
  onMessage: (conn: FakeServerConnection, msg: JsonObject) => void,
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
      sendStderr: (text) => {
        child.stderr.write(text);
      },
      exit: (code = 0, signal = null) => child.triggerExit(code, signal),
    };
    connections.push(conn);

    const rl = createInterface({ input: child.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as JsonObject;
      received.push(msg);
      onMessage(conn, msg);
    });

    return child;
  };

  return { spawnFn, connections };
}
