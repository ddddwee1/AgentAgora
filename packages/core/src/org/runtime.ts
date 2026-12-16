import type { EngineKind, IsolationMode, McpServerSpec, PermissionMode, ResolvedAgoraConfig } from '@agora/protocol';
import { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';

import { PolicyGate } from '../policy/policy-gate.js';
import { WorkspaceStateStore } from '../store/state-store.js';

export interface AgentRuntimeBinding {
  readonly fallbacks?: import('@agora/protocol').ModelChoice[];
  readonly userSelected?: boolean;
  /** True when the active model comes from a runtime `models.select` override (persisted in SQLite only, never projected to YAML). */
  readonly runtimeOverride?: boolean;
  readonly modelInput?: ModelInput;
  readonly engineKind: EngineKind;
  readonly model?: string;
  readonly effort?: import('@agora/protocol').ReasoningEffort;
  readonly permissionMode?: PermissionMode;
  readonly isolationMode?: IsolationMode;
  readonly systemPrompt?: string;
  readonly mcpServers?: readonly McpServerSpec[];
}


export type ModelInput = Partial<Pick<AgentRuntimeBinding, 'engineKind' | 'model' | 'effort' | 'fallbacks'>>;

export interface MemberRuntime {
  readonly store: WorkspaceStateStore;
  readonly config: ResolvedAgoraConfig;
  readonly lockManager: Pick<DirectoryWriteLockManager, 'inspect'>;
  readonly policyGate: Pick<PolicyGate, 'assertPrincipalActive' | 'resolveProjectPm' | 'projectCoordinator'>;
  hasProvider(kind: EngineKind): boolean;
  isAgentBusy(agentId: string): boolean;
  installTeam(next: ResolvedAgoraConfig, replaceDefault: boolean): void;
}
