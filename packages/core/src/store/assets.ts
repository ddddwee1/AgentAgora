import { fields } from '../support.js';
import type { PromotionProposal, WorktreeRecord, WorktreeStatus } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import type { StoredKbPromotionProposal, StoredL1ToolCandidate, StoredToolPromotionProposal } from './records.js';
import { randomUUID } from 'node:crypto';
import { SqlStore, type Input, type Patch } from './sql-store.js';

type ReviewPatch = Readonly<Patch<PromotionProposal, 'status' | 'approvalId' | 'reviewedBy' | 'reviewNote'>>;

export abstract class AssetsStore extends SqlStore {
  createKbPromotionProposal(input: Input<StoredKbPromotionProposal,
    'entryId' | 'sourceScope' | 'snapshotHash' | 'nominatedBy' | 'markdownContent',
    'proposalId' | 'targetScope' | 'status'>): StoredKbPromotionProposal {
    const proposalId = input.proposalId ?? `kbp-${randomUUID().slice(0, 8)}`;
    const now = this.clock.now();
    this.insert('kb_promotions', {
      proposalId, entryId: input.entryId, sourceScope: input.sourceScope, targetScope: input.targetScope ?? 'global',
      ...fields(input, 'snapshotHash', 'nominatedBy', 'markdownContent'), status: input.status ?? 'pending_chief', approvalId: null,
      reviewedBy: null, reviewNote: null, createdAt: now, updatedAt: now,
    });
    this.appendEvent('kb.l2_nominated', {
      proposalId,
      ...fields(input, 'entryId', 'sourceScope', 'snapshotHash', 'nominatedBy'),
    });
    return this.getKbPromotionProposal(proposalId)!;
  }

  getKbPromotionProposal(proposalId: string): StoredKbPromotionProposal | null {
    return this.one('kb_promotions', { proposalId });
  }

  getKbPromotionByApprovalId(approvalId: string): StoredKbPromotionProposal | null {
    return this.one('kb_promotions', { approvalId });
  }

  listKbPromotionProposals(status?: PromotionProposal['status']): StoredKbPromotionProposal[] {
    return this.select('kb_promotions', status ? { status } : {}, 'created_at');
  }

  updateKbPromotionProposal(proposalId: string, patch: ReviewPatch): StoredKbPromotionProposal {
    if (!this.getKbPromotionProposal(proposalId)) throw new EntityNotFoundError('KbPromotionProposal', proposalId);
    this.patch('kb_promotions', 'proposal_id', proposalId, patch,
      ['status', 'approvalId', 'reviewedBy', 'reviewNote']);
    return this.getKbPromotionProposal(proposalId)!;
  }

  upsertL1ToolCandidate(input: Input<StoredL1ToolCandidate,
    'projectId' | 'toolName' | 'version' | 'snapshotHash' | 'snapshotDir' | 'manifest' | 'status' | 'author',
    'candidateId' | 'selfTestReport' | 'reviewedBy' | 'reviewNote'>): StoredL1ToolCandidate {
    const existing = this.getL1ToolCandidate(input.projectId, input.toolName, input.version);
    const now = this.clock.now();
    const candidateId = existing?.candidateId ?? input.candidateId ?? `l1tool-${randomUUID().slice(0, 10)}`;
    this.insert('l1_tool_candidates', { ...input, candidateId, createdAt: existing?.createdAt ?? now, updatedAt: now }, [
      'snapshotHash', 'snapshotDir', 'manifest', 'status', 'selfTestReport', 'reviewedBy', 'reviewNote', 'updatedAt',
    ]);
    return this.getL1ToolCandidate(input.projectId, input.toolName, input.version)!;
  }

  getL1ToolCandidate(projectId: string, toolName: string, version: string): StoredL1ToolCandidate | null {
    return this.one('l1_tool_candidates', { projectId, toolName, version });
  }

  listL1ToolCandidates(projectId?: string, toolName?: string): StoredL1ToolCandidate[] {
    return this.filtered('l1_tool_candidates', { projectId, toolName }, ['projectId', 'toolName'], 'created_at DESC');
  }

  createToolPromotionProposal(input: Input<StoredToolPromotionProposal,
    'toolName' | 'version' | 'sourceScope' | 'snapshotHash' | 'snapshotDir' | 'nominatedBy',
    'proposalId' | 'targetScope' | 'manifest' | 'selfTestReport' | 'status'> &
    { readonly assetType: 'tool' | 'skill' }): StoredToolPromotionProposal {
    const proposalId = input.proposalId ?? `tprop-${randomUUID().slice(0, 10)}`;
    const now = this.clock.now();
    const assetId = `${input.toolName}@${input.version}`;
    this.insert('tool_promotions', {
      proposalId, assetId, targetScope: input.targetScope ?? 'global', ...fields(input, 'assetType', 'toolName', 'version', 'sourceScope'),
      ...fields(input, 'snapshotHash', 'snapshotDir', 'manifest', 'selfTestReport'),
      nominatedBy: input.nominatedBy, status: input.status ?? 'pending_chief', approvalId: null,
      reviewedBy: null, reviewNote: null, createdAt: now, updatedAt: now,
    });
    return this.getToolPromotionProposal(proposalId)!;
  }

  getToolPromotionProposal(proposalId: string): StoredToolPromotionProposal | null {
    return this.one('tool_promotions', { proposalId });
  }

  getToolPromotionByApprovalId(approvalId: string): StoredToolPromotionProposal | null {
    return this.one('tool_promotions', { approvalId });
  }

  listToolPromotionProposals(status?: PromotionProposal['status']): StoredToolPromotionProposal[] {
    return this.select('tool_promotions', status ? { status } : {}, 'created_at');
  }

  updateToolPromotionProposal(proposalId: string, patch: ReviewPatch): StoredToolPromotionProposal {
    if (!this.getToolPromotionProposal(proposalId)) throw new EntityNotFoundError('ToolPromotionProposal', proposalId);
    this.patch('tool_promotions', 'proposal_id', proposalId, patch,
      ['status', 'approvalId', 'reviewedBy', 'reviewNote']);
    return this.getToolPromotionProposal(proposalId)!;
  }

  createWorktreeRecord(input: Input<WorktreeRecord,
    'projectId' | 'taskId' | 'agentId' | 'repoRoot' | 'worktreePath' | 'branchName' | 'baseCommitSha',
    'worktreeId' | 'headCommitSha' | 'status'>): WorktreeRecord {
    const worktreeId = input.worktreeId ?? `wt-${randomUUID().slice(0, 10)}`;
    const now = this.clock.now();
    this.insert('worktrees', {
      worktreeId, projectId: input.projectId, taskId: input.taskId, agentId: input.agentId,
      repoRoot: input.repoRoot, worktreePath: input.worktreePath, branchName: input.branchName,
      baseCommitSha: input.baseCommitSha, headCommitSha: input.headCommitSha ?? input.baseCommitSha,
      mergedIntoCommitSha: null, conflictedFiles: [], status: input.status ?? 'active', createdAt: now,
      updatedAt: now,
    });
    return this.getWorktreeRecord(worktreeId)!;
  }

  getWorktreeRecord(worktreeId: string): WorktreeRecord | null {
    return this.one('worktrees', { worktreeId });
  }

  listWorktreeRecords(filter?: {
    readonly projectId?: string;
    readonly taskId?: string;
    readonly status?: WorktreeStatus;
  }): WorktreeRecord[] {
    return this.filtered('worktrees', filter, ['projectId', 'taskId', 'status'], 'created_at');
  }

  updateWorktreeRecord(
    worktreeId: string,
    patch: {
      readonly headCommitSha?: string | null;
      readonly mergedIntoCommitSha?: string | null;
      readonly conflictedFiles?: readonly string[];
      readonly status?: WorktreeStatus;
    },
  ): WorktreeRecord {
    if (!this.getWorktreeRecord(worktreeId)) throw new EntityNotFoundError('Worktree', worktreeId);
    this.patch('worktrees', 'worktree_id', worktreeId, { ...patch, conflictedFiles: patch.conflictedFiles?.slice() },
      ['headCommitSha', 'mergedIntoCommitSha', 'conflictedFiles', 'status']);
    return this.getWorktreeRecord(worktreeId)!;
  }
}
