import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { RoleScopedMcpRouter } from './role-mcp-router.js';

/**
 * Minimal standards-compliant stdio JSON-RPC 2.0 MCP Server loop (`initialize`, `tools/list`, `tools/call`).
 * Binds every call to the session's `AGORA_AGENT_TOKEN` credential.
 */
export function startStdioMcpServer(params: {
  readonly router: RoleScopedMcpRouter;
  readonly token: string;
  readonly input?: Readable;
  readonly output?: Writable;
}): { readonly close: () => void } {
  const input = params.input ?? process.stdin;
  const output = params.output ?? process.stdout;
  const rl = createInterface({ input, crlfDelay: Infinity });

  const write = (msg: Record<string, unknown>) => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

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

      if (id === undefined) return; // Ignore notifications like notifications/initialized

      try {
        if (method === 'initialize') {
          write({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'agora-mcp-server', version: '0.1.0' },
            },
          });
          return;
        }

        if (method === 'tools/list') {
          const tools = params.router.listToolsForToken(params.token).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          }));
          write({ jsonrpc: '2.0', id, result: { tools } });
          return;
        }

        if (method === 'tools/call') {
          const name = String(reqParams.name ?? '');
          const toolArgs = (typeof reqParams.arguments === 'object' && reqParams.arguments !== null
            ? reqParams.arguments
            : {}) as Record<string, unknown>;
          const data = await params.router.callTool(params.token, name, toolArgs);
          write({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data) }],
              isError: false,
            },
          });
          return;
        }

        write({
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
        write({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: code, statusCode, message: error instanceof Error ? error.message : String(error) }),
              },
            ],
            isError: true,
          },
        });
      }
    });
  });

  return {
    close: () => rl.close(),
  };
}
