import type {
  ActorKey, Dependency, PromotionProposal, Task, TaskStatus, ToolManifest, ToolSelfTestReport, Wave,
} from '@agora/protocol';

export interface StoredTask extends Task {
  readonly projectEpoch?: number;
  readonly prePauseStatus: TaskStatus | null;
  readonly pausedAt: number | null;
  readonly targetDir: string | null;
}

export interface StoredWave extends Wave {
  readonly activeIntervalStartedAt: number | null;
  readonly cancelledByUser: boolean;
}

export interface StoredDependency extends Dependency {
  readonly targetTaskId: string | null;
  readonly summary: string | null;
}

export interface StoredKbPromotionProposal extends PromotionProposal {
  readonly markdownContent: string;
  readonly entryId: string;
}

export interface StoredL1ToolCandidate {
  readonly candidateId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly toolName: string;
  readonly version: string;
  readonly snapshotHash: string;
  readonly snapshotDir: string;
  readonly manifest: ToolManifest;
  readonly status: 'registered' | 'test_passed' | 'test_failed' | 'verified' | 'rejected';
  readonly selfTestReport: ToolSelfTestReport | null;
  readonly author: string;
  readonly reviewedBy: string | null;
  readonly reviewNote: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredToolPromotionProposal extends PromotionProposal {
  readonly toolName: string;
  readonly version: string;
  readonly snapshotDir: string;
  readonly manifest: ToolManifest | null;
  readonly selfTestReport: ToolSelfTestReport | null;
}

export interface DirectoryLockRecord {
  readonly workspaceId: string;
  readonly targetDir: string;
  readonly writeGeneration: number;
  readonly intentId: string;
  readonly attemptId: string;
  readonly taskId: string;
  readonly holderAgentId: string;
  readonly status: 'held' | 'reconciliation_protected';
  readonly acquiredAt: number;
  readonly updatedAt: number;
}

export interface BoardItemRecord {
  readonly workspaceId: string;
  readonly scopeId: string;
  readonly itemId: string;
  readonly content: Record<string, unknown>;
  readonly revision: number;
  readonly updatedBy: ActorKey;
  readonly updatedAt: number;
}

export interface PersistedSessionCheckpoint {
  readonly workspaceId: string;
  readonly hostSessionId: string;
  readonly agentId: string;
  readonly engineKind: string;
  readonly nativeSessionId: string;
  readonly principalGeneration: number;
  readonly lastTaskId: string | null;
  readonly cwd: string | null;
  readonly updatedAt: number;
}
