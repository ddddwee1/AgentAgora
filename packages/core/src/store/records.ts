import type {
  ActorKey, Dependency, PromotionProposal, ReviewMode, Task, TaskStatus, ToolManifest, ToolSelfTestReport, Wave,
} from '@agora/protocol';

export interface StoredTask extends Task {
  readonly delivery?: ReviewMode;
  readonly helper?: { parent: string; action: 'ask' | 'review' | 'delegate'; itemId?: string; background?: boolean };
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

export type WorktreeOperationType = 'prepare' | 'merge';
export type WorktreeOperationPhase =
  | 'prepared_intent'
  | 'executing'
  | 'verifying'
  | 'completed'
  | 'failed_clean'
  | 'unknown'
  | 'reconciled';

export interface WorktreeOperationIntentRecord {
  readonly intentId: string;
  readonly workspaceId: string;
  readonly operationType: WorktreeOperationType;
  readonly worktreeId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly targetDir: string;
  readonly writeGeneration: number;
  readonly holderAgentId: string;
  readonly originalBranch: string | null;
  readonly originalHeadSha: string | null;
  readonly approvedSha: string | null;
  readonly targetVersion: string | null;
  readonly phase: WorktreeOperationPhase;
  readonly outcomeNote: string | null;
  readonly actorKey: string | null;
  readonly commandId: string | null;
  readonly sourceTargetDir: string | null;
  readonly sourceWriteGeneration: number | null;
  readonly commandType: string | null;
  readonly payloadHash: string | null;
  readonly postMergeChecksPassed: boolean | null;
  readonly depsReceipt: string | null;
  readonly processPid: number | null;
  readonly processStopped: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type InboxDeliveryStatus = 'queued' | 'leased' | 'confirmed' | 'unknown';

export interface InboxDeliveryRecord {
  readonly messageId: string;
  readonly workspaceId: string;
  readonly recipientAgentId: string;
  readonly generation: number;
  readonly scope: string;
  readonly body: string;
  readonly status: InboxDeliveryStatus;
  readonly turnLease: string | null;
  readonly leaseAttemptId: string | null;
  readonly outcomeNote: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
