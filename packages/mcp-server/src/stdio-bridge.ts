#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { McpServerSpec } from '@agora/protocol';

/** Returns the compiled runnable JS path of this stdio MCP bridge script. */
export function getStdioMcpBridgeScriptPath(): string {
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.endsWith('.ts')) {
    const distCandidate = resolve(dirname(selfPath), '../dist/stdio-bridge.js');
    if (existsSync(distCandidate)) return distCandidate;
  }
  return selfPath;
}

/** Builds a provider-neutral stdio `McpServerSpec` connecting a real agent subprocess to the local Daemon's RoleScopedMcpRouter. */
export function createStdioMcpServerSpec(params: {
  readonly socketPath: string;
  readonly workspaceId: string;
  readonly token: string;
  readonly serverName?: string;
}): McpServerSpec {
  return {
    name: params.serverName ?? 'agora',
    transport: 'stdio',
    command: process.execPath,
    args: [getStdioMcpBridgeScriptPath()],
    env: {
      AGORA_DAEMON_SOCKET: params.socketPath,
      AGORA_WORKSPACE_ID: params.workspaceId,
      AGORA_AGENT_TOKEN: params.token,
    },
  };
}

function runBridgeProcess(): void {
  const socketPath = process.env.AGORA_DAEMON_SOCKET;
  const workspaceId = process.env.AGORA_WORKSPACE_ID;
  const token = process.env.AGORA_AGENT_TOKEN;
  if (!socketPath || !workspaceId || !token) {
    process.stderr.write('agora-mcp-bridge: missing AGORA_DAEMON_SOCKET, AGORA_WORKSPACE_ID, or AGORA_AGENT_TOKEN\n');
    process.exit(1);
  }

  let socket: Socket | null = null;
  let nextRpcId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const ensureConnected = (): Promise<Socket> => {
    if (socket && !socket.destroyed) return Promise.resolve(socket);
    return new Promise((resolve, reject) => {
      const s = createConnection(socketPath);
      s.once('error', reject);
      s.once('connect', () => {
        s.off('error', reject);
        socket = s;
        const sockRl = createInterface({ input: s, crlfDelay: Infinity });
        sockRl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            return;
          }
          if (typeof frame.id === 'number') {
            const p = pending.get(frame.id);
            if (!p) return;
            pending.delete(frame.id);
            if (typeof frame.error === 'object' && frame.error !== null) {
              const err = frame.error as { code?: string; statusCode?: number; message?: string };
              const e = Object.assign(new Error(err.message ?? 'Daemon MCP error'), {
                code: err.code ?? 'DAEMON_ERROR',
                statusCode: err.statusCode ?? 500,
              });
              p.reject(e);
            } else {
              p.resolve(frame.result);
            }
          }
        });
        s.on('close', () => {
          for (const p of pending.values()) {
            p.reject(Object.assign(new Error('Disconnected from Daemon'), { code: 'DISCONNECTED', statusCode: 503 }));
          }
          pending.clear();
          socket = null;
        });
        resolve(s);
      });
    });
  };

  const rpc = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const s = await ensureConnected();
    const id = nextRpcId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (v) => resolve(v as T), reject });
      s.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  };

  const writeStdout = (msg: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let lineQueue: Promise<void> = Promise.resolve();

  rl.on('line', (line) => {
    lineQueue = lineQueue.then(async () => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req: Record<string, unknown>;
      try {
        req = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      const id = req.id;
      const method = typeof req.method === 'string' ? req.method : '';
      const reqParams = (typeof req.params === 'object' && req.params !== null ? req.params : {}) as Record<
        string,
        unknown
      >;
      if (id === undefined) return; // Notification

      try {
        if (method === 'initialize') {
          const protocolVersion =
            typeof reqParams.protocolVersion === 'string' && reqParams.protocolVersion.length > 0
              ? reqParams.protocolVersion
              : '2024-11-05';
          writeStdout({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'agora-mcp-bridge', version: '0.1.0' },
            },
          });
          return;
        }

        if (method === 'ping') {
          writeStdout({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        if (method === 'tools/list') {
          const res = await rpc<{ tools: unknown[] }>('mcp.tools_list', { workspaceId, token });
          writeStdout({ jsonrpc: '2.0', id, result: { tools: res.tools } });
          return;
        }

        if (method === 'tools/call') {
          const name = String(reqParams.name ?? '');
          const args = (typeof reqParams.arguments === 'object' && reqParams.arguments !== null
            ? reqParams.arguments
            : {}) as Record<string, unknown>;
          const res = await rpc<{ result: unknown }>('mcp.tools_call', {
            workspaceId,
            token,
            name,
            arguments: args,
          });
          writeStdout({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(res.result) }],
              isError: false,
            },
          });
          return;
        }

        writeStdout({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown MCP method: ${method}` },
        });
      } catch (error) {
        const statusCode =
          typeof error === 'object' && error !== null && 'statusCode' in error
            ? Number((error as { statusCode: number }).statusCode)
            : 500;
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code: string }).code)
            : 'INTERNAL_ERROR';
        writeStdout({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: code,
                  statusCode,
                  message: error instanceof Error ? error.message : String(error),
                }),
              },
            ],
            isError: true,
          },
        });
      }
    });
  });

  rl.on('close', () => {
    socket?.destroy();
    process.exit(0);
  });
}

// Execute bridge loop ONLY when invoked directly as a CLI subprocess!
if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  runBridgeProcess();
}
