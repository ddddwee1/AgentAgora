import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { AdapterCapabilityError, IsolationRequirementError, type OpenSessionInput } from '../contract.js';
import { type JsonObject, type JsonRpcStdioTransport } from '../json-rpc-stdio.js';
import { protectedProviderPaths } from '../process-guard.js';
import { asRecord } from '../protocol-utils.js';
import { mapMcpServersToCodexConfig } from './codex-event-mapper.js';

// Start from Codex's built-ins so its own .git and workspace protections survive.
// A fresh name prevents a user or project config layer from extending these grants.
export function codexProfile(review=false) {
  const name = 'agora-' + randomUUID();
  const rules = protectedProviderPaths().map(p => JSON.stringify(p) + '="deny"');
  return { name, definition: `{extends="${review?':read-only':':workspace'}",network={enabled=${!review}},filesystem={${rules.join(',')}}}` };
}

function canonical(path: string) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function codexRoots(input: OpenSessionInput, cwd: string) {
  return [...new Set([cwd, ...input.principal.fileScope.writableRoots].map(canonical))];
}

// The native tool sandbox does not enclose MCP subprocesses. Only launch the
// explicit servers for this assignment, each stdio bridge behind its own guard.
export async function codexMcpConfig(input: OpenSessionInput, cwd: string, transport: JsonRpcStdioTransport, signal?: AbortSignal) {
  const result = await transport.request<JsonObject>('config/read', {cwd}, {signal});
  const config = asRecord(result.config);
  if (!config) throw new IsolationRequirementError('codex-app-server', 'Codex did not return its effective configuration.');
  const inherited = Object.keys(asRecord(config.mcp_servers) ?? {});
  const explicit = mapMcpServersToCodexConfig(input.mcpServers,input.autoApproveDelivery);
  if (!inherited.length) return explicit;
  return {mcp_servers: {...Object.fromEntries(inherited.map(name => [name,{enabled:false}])),
    ...asRecord(explicit?.mcp_servers)}};
}

export function confirmCodexProfile(response: JsonObject, name: string, roots: string[],review=false) {
  const active = asRecord(response.activePermissionProfile);
  const policy = asRecord(response.sandbox);
  const extra = policy?.writableRoots ?? [];
  const runtime = response.runtimeWorkspaceRoots;
  const allowed = (root: unknown) => typeof root === 'string' && isAbsolute(root) && roots.includes(canonical(root));
  if (active?.id !== name || active.extends !== (review?':read-only':':workspace') ||
      policy?.type !== (review?'readOnly':'workspaceWrite') || policy.networkAccess !== !review ||
      !Array.isArray(extra) || (review?extra.length>0:!extra.every(allowed)) ||
      !Array.isArray(runtime) || !runtime.every(allowed) || !roots.every(r => runtime.some(p => canonical(p) === r))) {
    throw new IsolationRequirementError('codex-app-server',
      'Codex 未确认 Agora 的原生权限配置和工作目录。请更新支持命名权限配置的 Codex CLI。');
  }
  if (response.approvalPolicy !== 'never')
    throw new AdapterCapabilityError('codex-app-server', 'Codex did not confirm the requested approval policy.');
}
