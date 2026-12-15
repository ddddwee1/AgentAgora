import { serve } from './stdio-rpc.js';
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
  const { router, token } = params;
  const rl = serve(params.input ?? process.stdin, params.output ?? process.stdout, {
    bridge: false,
    list: () => router.listToolsForToken(token).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    call: (name, args) => router.callTool(token, name, args),
  });
  return { close: () => rl.close() };
}
