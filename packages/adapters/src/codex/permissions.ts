import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { AdapterCapabilityError, IsolationRequirementError, type OpenSessionInput } from '../contract.js';
import { protectedProviderPaths, type JsonObject, type JsonRpcStdioTransport } from '../json-rpc-stdio.js';
import { asRecord } from '../protocol-utils.js';
import { mapMcpServersToCodexConfig } from './codex-event-mapper.js';

// Start from Codex's built-ins so its own .git and workspace protections survive.
// A fresh name prevents a user or project config layer from extending these grants.
export function codexProfile(readOnly: boolean, temporaryDirectory?:string) {
  const parent = readOnly ? ':read-only' : ':workspace';
  const name = (readOnly ? 'agora-read-' : 'agora-write-') + randomUUID();
  const rules = protectedProviderPaths().map(p => JSON.stringify(p) + '="deny"');
  if (temporaryDirectory) rules.push(JSON.stringify(temporaryDirectory)+'="write"');
  return { name, definition: `{extends="${parent}",network={enabled=true},filesystem={${rules.join(',')}}}` };
}

function canonical(path: string) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function codexRoots(input: OpenSessionInput, cwd: string) {
  const extra = input.permissionMode === 'plan' ? [] : input.principal.fileScope.writableRoots;
  return [...new Set([cwd, ...extra].map(canonical))];
}

// The native tool sandbox does not enclose MCP subprocesses. Only launch the
// explicit servers for this assignment, each stdio bridge behind its own guard.
export async function codexMcpConfig(input: OpenSessionInput, cwd: string, transport: JsonRpcStdioTransport, signal?: AbortSignal) {
  const result = await transport.request<JsonObject>('config/read', {cwd}, {signal});
  const config = asRecord(result.config);
  if (!config) throw new IsolationRequirementError('codex-app-server', 'Codex did not return its effective configuration.');
  const inherited = Object.keys(asRecord(config.mcp_servers) ?? {});
  const delivery = input.autoApproveDelivery ? input.permissionMode === 'plan' ? 'report' : 'write' : undefined;
  const explicit = mapMcpServersToCodexConfig(input.mcpServers,delivery);
  if (!inherited.length) return explicit;
  return {mcp_servers: {...Object.fromEntries(inherited.map(name => [name,{enabled:false}])),
    ...asRecord(explicit?.mcp_servers)}};
}

export function confirmCodexProfile(response: JsonObject, name: string, readOnly: boolean, roots: string[], temporaryDirectory?:string) {
  const active = asRecord(response.activePermissionProfile);
  const policy = asRecord(response.sandbox);
  const extra = policy?.writableRoots ?? [];
  const runtime = response.runtimeWorkspaceRoots;
  const allowed = (root: unknown) => typeof root === 'string' && isAbsolute(root) && roots.includes(canonical(root));
  // The legacy mirror calls a read-only profile with one writable temp path
  // workspaceWrite. The profile must still inherit :read-only, with that path only.
  const tempOnly=!!temporaryDirectory && readOnly;
  if (active?.id !== name || active.extends !== (readOnly ? ':read-only' : ':workspace') ||
      policy?.type !== (readOnly && !tempOnly ? 'readOnly' : 'workspaceWrite') || policy.networkAccess !== true ||
      !Array.isArray(extra) || (tempOnly ? (extra.length!==1 || extra[0]!==temporaryDirectory || policy.excludeSlashTmp!==true)
        : extra.some(r => readOnly || !allowed(r))) ||
      !Array.isArray(runtime) || !runtime.every(allowed) || !roots.every(r => runtime.some(p => canonical(p) === r))) {
    throw new IsolationRequirementError('codex-app-server',
      'Codex 未确认 Agora 的原生权限配置和工作目录。请更新支持命名权限配置的 Codex CLI。');
  }
  if (response.approvalPolicy !== 'never')
    throw new AdapterCapabilityError('codex-app-server', 'Codex did not confirm the requested approval policy.');
}
