import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

const packageVersion: string = createRequire(import.meta.url)('../package.json').version;

type Params = Record<string, unknown>;
const object = (value: unknown) => typeof value === 'object' && value !== null ? value as Params : {};
const content = (value: unknown, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], isError,
});

export function serve(input: Readable, output: Writable, backend: {
  bridge: boolean;
  list(): unknown[] | Promise<unknown[]>;
  call(name: string, args: Params): unknown;
}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  async function handle(line: string) {
    let req: Params;
    try {
      req = object(JSON.parse(line));
    } catch {
      return;
    }
    if (req.id === undefined) return;
    const method = typeof req.method === 'string' ? req.method : '';
    const params = object(req.params);
    const send = (frame: Params) => {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...frame }) + '\n');
    };
    try {
      if (method === 'initialize') {
        const version = params.protocolVersion;
        send({ result: {
          protocolVersion: backend.bridge && typeof version === 'string' && version ? version : '2024-11-05',
          capabilities: { tools: {} },
          instructions: '只用列出的工具。协作传 agent 或 members 数组，成员可指定 id、adapter（GPT 用 codex-app-server，Gemini 用 agy-acp，Claude 用 claude-code）、model、effort。text 保留用户限制。等待时直接结束本轮，系统自动接续。',
          serverInfo: { name: backend.bridge ? 'agora-mcp-bridge' : 'agora-mcp-server', version: packageVersion },
        } });
      } else if (method === 'ping' && backend.bridge) {
        send({ result: {} });
      } else if (method === 'tools/list') {
        send({ result: { tools: await backend.list() } });
      } else if (method === 'tools/call') {
        send({ result: content(await backend.call(String(params.name ?? ''), object(params.arguments))) });
      } else {
        send({ error: { code: -32601, message: 'Unknown MCP method: ' + method } });
      }
    } catch (error) {
      const info = object(error);
      send({ result: content({
        error: 'code' in info ? String(info.code) : 'INTERNAL_ERROR',
        statusCode: 'statusCode' in info ? Number(info.statusCode) : 500,
        message: error instanceof Error ? error.message : String(error),
      }, true) });
    }
  }

  // Serialize messages so tools that mutate state retain request order.
  let queue = Promise.resolve();
  rl.on('line', line => { queue = queue.then(() => handle(line)); });
  return rl;
}
