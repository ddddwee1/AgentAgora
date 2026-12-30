import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { AdapterCapabilityError, IsolationRequirementError, type OpenSessionInput } from '../contract.js';
import { type JsonObject, type JsonRpcStdioTransport } from '../json-rpc-stdio.js';
import { protectedProviderPaths } from '../member-environment.js';
import { asRecord } from '../protocol-utils.js';
import { mapMcpServersToCodexConfig } from './codex-event-mapper.js';

/** A knowledge review reads what it is given and answers. */
export const NO_TOOLS = { web_search: 'disabled', features: { shell_tool: false } };

/**
 * Whatever tool a review has left can neither write nor reach the network. A fresh name keeps the user's and the project's
 * configuration from extending the profile.
 */
export function reviewProfile() {
  const rules = protectedProviderPaths().map(p => JSON.stringify(p) + '="deny"');
  return { name: 'agora-' + randomUUID(), definition: `{extends=":read-only",network={enabled=false},filesystem={${rules.join(',')}}}` };
}

function canonical(path: string) {
  try { return realpathSync(path); } catch { return resolve(path); }
}

// Only the servers of this assignment start, none from the user's own configuration.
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

/** Codex says which access it granted. A member gets all the user has, a review with `profile` none. */
export function confirmCodexAccess(response: JsonObject, cwd: string, profile?: string) {
  const policy = asRecord(response.sandbox);
  if (profile) {
    const active = asRecord(response.activePermissionProfile), runtime = response.runtimeWorkspaceRoots;
    if (active?.id !== profile || active.extends !== ':read-only' || policy?.type !== 'readOnly' || policy.networkAccess !== false ||
        !Array.isArray(runtime) || !runtime.every(root => typeof root === 'string' && isAbsolute(root) && canonical(root) === canonical(cwd)))
      throw new IsolationRequirementError('codex-app-server', 'Codex 未确认知识整理会话的只读权限。请更新支持命名权限配置的 Codex CLI。');
  } else if (policy?.type !== 'dangerFullAccess') {
    // As under requirements that an organization set for this computer.
    throw new AdapterCapabilityError('codex-app-server', 'Codex granted ' + String(policy?.type) + ' instead of full access.');
  }
  if (response.approvalPolicy !== 'never')
    throw new AdapterCapabilityError('codex-app-server', 'Codex did not confirm the requested approval policy.');
}
