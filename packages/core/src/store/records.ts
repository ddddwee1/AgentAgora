import type {
  ActorKey, Dependency, Task, TaskStatus, Wave,
} from '@agora/protocol';

export const clippedReply = '…（完整回答见会话）';

export interface StoredTask extends Task {
  readonly helper?: {
    parent: string; parentRevision?: number; action: 'ask' | 'review' | 'delegate'; background?: boolean; batchId?: string;
    followUp?: string; contextRef?: string; priorArtifact?: string; thread?: string;
    focusDir?: string;
    // A review whose author repairs what it finds, with the write lock of any other work.
    fix?: boolean;
    reviewOf?: {taskId:string; evidenceRef:string; author:string};
    // An operator can return an interrupted assignment to its owner. The
    // original attempt stays failed, even after a new assignment delivers.
    replacement?: string;
    missingReport?: boolean;
    // Codex refused the work and no other engine finished it. A member on another engine may take it over once.
    refused?: boolean;
    coverage?: {taskId:string; artifactId:string; reason:string; sourceArtifactId?:string; sourceRevision?:number; localOnly?:boolean};
    question?: string; consulting?:string; pausedBy?: string; itemId?: string; itemRevision?: number; read?: { attemptId:string; revision:number };
  };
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
