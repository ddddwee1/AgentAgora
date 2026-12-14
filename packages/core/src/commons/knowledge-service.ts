import type {
  AgentPrincipal,
  ApprovalDecision,
  KnowledgeDivergenceGroup,
  KnowledgeKind,
  KnowledgeSearchHit,
} from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import type { ApprovalHub } from '../approvals/approval-hub.js';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { StoredKbPromotionProposal, WorkspaceStateStore } from '../store/state-store.js';
import type { CommonsCoordinator, CommonsCrashPoint } from './commons-coordinator.js';
import { generateKnowledgeId, serializeKnowledgeMarkdown } from './knowledge-markdown.js';
import type { L1VaultEntryDocument, ProjectKnowledgeVault } from './l1-vault.js';

export interface KnowledgeServiceOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly approvalHub: ApprovalHub;
  readonly l1Vault: ProjectKnowledgeVault;
  readonly kbPromotionPolicy: 'chief-review' | 'require-approval';
  readonly approvalTimeoutMs?: number | null;
  readonly clock?: Clock;
  readonly getCommonsCoordinator: () => CommonsCoordinator | null;
}

/**
 * KnowledgeService — Role-scoped L1/L2 Shared Knowledge Base workflow (Rev 2.3 §6.1 & §7.3):
 *  - Worker: reads L2 + own L1, proposes L1 draft
 *  - PM: reads L2 + own L1, verifies/deprecates L1, nominates pinned snapshot for L2
 *  - Chief: reads L2 ONLY (never reads private project L1!), reviews PM nomination snapshots & promotes to L2
 *    (directly under `chief-review`, or via ApprovalHub `asset_promotion` under `require-approval`), and resolves `diverged` conflicts
 */
export class KnowledgeService {
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly approvalHub: ApprovalHub;
  private readonly l1Vault: ProjectKnowledgeVault;
  private readonly kbPromotionPolicy: 'chief-review' | 'require-approval';
  private readonly approvalTimeoutMs: number | null;
  private readonly clock: Clock;
  private readonly getCommonsCoordinator: () => CommonsCoordinator | null;

  constructor(options: KnowledgeServiceOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.approvalHub = options.approvalHub;
    this.l1Vault = options.l1Vault;
    this.kbPromotionPolicy = options.kbPromotionPolicy;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? null;
    this.clock = options.clock ?? SystemClock;
    this.getCommonsCoordinator = options.getCommonsCoordinator;
  }

  private requireCommons(): CommonsCoordinator {
    const commons = this.getCommonsCoordinator();
    if (!commons) {
      throw new AgoraCoreError('COMMONS_UNAVAILABLE', 503, 'L2 CommonsCoordinator is not attached to this workspace');
    }
    return commons;
  }

  search(
    caller: AgentPrincipal,
    input: {
      readonly query?: string;
      readonly scope?: string;
      readonly kind?: KnowledgeKind;
      readonly includeSuperseded?: boolean;
      readonly includeDrafts?: boolean;
      readonly limit?: number;
    } = {},
  ): KnowledgeSearchHit[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const query = input.query ?? '';
    const limit = input.limit ?? 20;
    const hits: KnowledgeSearchHit[] = [];

    const wantsSpecificProject = input.scope?.startsWith('project:');
    if (wantsSpecificProject) {
      const targetProject = input.scope!.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      return this.l1Vault.searchEntries(targetProject, query, {
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.includeDrafts !== undefined ? { includeDrafts: input.includeDrafts } : {}),
        limit,
      });
    }

    const commons = this.getCommonsCoordinator();
    if (commons && (!input.scope || input.scope === 'global' || input.scope === 'L2')) {
      hits.push(
        ...commons.searchKnowledge(query, {
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.includeSuperseded !== undefined ? { includeSuperseded: input.includeSuperseded } : {}),
          limit,
        }),
      );
    }

    if (
      (!input.scope || input.scope === 'all') &&
      verified.role !== 'chief' &&
      verified.projectId
    ) {
      hits.push(
        ...this.l1Vault.searchEntries(verified.projectId, query, {
          ...(input.kind ? { kind: input.kind } : {}),
          includeDrafts: input.includeDrafts ?? verified.role === 'pm',
          limit,
        }),
      );
    }

    return hits.slice(0, limit);
  }

  read(
    caller: AgentPrincipal,
    input: { readonly entryId: string; readonly scope?: string },
  ): (KnowledgeSearchHit & { readonly body: string; readonly markdown: string }) | null {
    const verified = this.policyGate.assertPrincipalActive(caller);

    if (input.scope?.startsWith('project:')) {
      const targetProject = input.scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      const doc = this.l1Vault.readEntry(targetProject, input.entryId);
      return doc ? this.l1DocToHit(doc) : null;
    }

    if (!input.scope && verified.role !== 'chief' && verified.projectId) {
      const localDoc = this.l1Vault.readEntry(verified.projectId, input.entryId);
      if (localDoc) return this.l1DocToHit(localDoc);
    }

    const commons = this.getCommonsCoordinator();
    if (commons) {
      return commons.readKnowledge(input.entryId);
    }
    return null;
  }

  proposeL1(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly id?: string;
      readonly title: string;
      readonly kind: KnowledgeKind;
      readonly body: string;
      readonly tags?: readonly string[];
      readonly links?: readonly string[];
      readonly supersedes?: readonly string[];
      readonly evidence?: readonly string[];
    },
  ): { readonly replayed: boolean; readonly entry: L1VaultEntryDocument } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (!verified.projectId) {
      throw new PolicyForbiddenError(`Only project PM/Worker may write to L1 project vault (caller="${verified.agentId}")`);
    }
    this.policyGate.assertCanAccessProjectL1(verified, verified.projectId, 'propose');
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'kb.l1.propose',
      payload: { projectId, ...input },
      handler: () => {
        const doc = this.l1Vault.proposeEntry({
          projectId,
          ...(input.id ? { id: input.id } : {}),
          title: input.title,
          kind: input.kind,
          body: input.body,
          tags: input.tags,
          links: input.links,
          supersedes: input.supersedes,
          evidence: input.evidence,
          author: verified.agentId,
          initialStatus: verified.role === 'pm' ? 'verified' : 'draft',
          reviewedBy: verified.role === 'pm' ? verified.agentId : null,
          now: this.clock.now(),
        });
        this.store.appendEvent('kb.l1_proposed', {
          projectId,
          entryId: doc.entry.id,
          status: doc.entry.status,
          snapshotHash: doc.snapshotHash,
          author: verified.agentId,
        });
        return doc;
      },
    });
    return { replayed, entry: result };
  }

  reviewL1(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly entryId: string; readonly verdict: 'verified' | 'deprecated' },
  ): { readonly replayed: boolean; readonly entry: L1VaultEntryDocument } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (!verified.projectId) {
      throw new PolicyForbiddenError(`Only a Project PM may review L1 entries (caller="${verified.agentId}")`);
    }
    this.policyGate.assertCanAccessProjectL1(verified, verified.projectId, 'approve');
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'kb.l1.review',
      payload: { projectId, ...input },
      handler: () => {
        const doc = this.l1Vault.reviewEntry({
          projectId,
          entryId: input.entryId,
          verdict: input.verdict,
          reviewedBy: verified.agentId,
          now: this.clock.now(),
        });
        this.store.appendEvent('kb.l1_reviewed', {
          projectId,
          entryId: doc.entry.id,
          status: doc.entry.status,
          snapshotHash: doc.snapshotHash,
          reviewedBy: verified.agentId,
        });
        return doc;
      },
    });
    return { replayed, entry: result };
  }

  nominateL2(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly entryId: string },
  ): { readonly replayed: boolean; readonly proposal: StoredKbPromotionProposal } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError(`Only a Project PM may nominate L1 entries for L2 (caller="${verified.agentId}")`);
    }
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'kb.l2.nominate',
      payload: { projectId, ...input },
      handler: () => {
        const doc = this.l1Vault.readEntry(projectId, input.entryId);
        if (!doc) throw new EntityNotFoundError('L1KnowledgeEntry', input.entryId);
        if (doc.entry.status !== 'verified') {
          throw new AgoraCoreError(
            'L1_ENTRY_NOT_VERIFIED',
            409,
            `L1 entry "${input.entryId}" must be verified by PM before L2 nomination (current status="${doc.entry.status}")`,
          );
        }
        return this.store.createKbPromotionProposal({
          entryId: doc.entry.id,
          sourceScope: `project:${projectId}`,
          snapshotHash: doc.snapshotHash,
          nominatedBy: verified.agentId,
          markdownContent: doc.markdown,
          status: 'pending_chief',
        });
      },
    });
    return { replayed, proposal: result };
  }

  listPendingPromotions(caller: AgentPrincipal): StoredKbPromotionProposal[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') {
      return this.store.listKbPromotionProposals();
    }
    if (verified.role === 'pm' && verified.projectId) {
      return this.store
        .listKbPromotionProposals()
        .filter((p) => p.sourceScope === `project:${verified.projectId}`);
    }
    throw new PolicyForbiddenError(`Role "${verified.role}" cannot list L2 promotion proposals`);
  }

  async reviewL2Promotion(
    chief: AgentPrincipal,
    commandId: string,
    input: {
      readonly proposalId: string;
      readonly verdict: 'approve' | 'reject';
      readonly note?: string;
      readonly crashPoint?: CommonsCrashPoint;
    },
  ): Promise<{
    readonly replayed: boolean;
    readonly proposal: StoredKbPromotionProposal;
    readonly approvalId?: string;
    readonly publishedFilePath?: string;
  }> {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief') {
      throw new PolicyForbiddenError(`Only Chief may review L2 promotions (caller="${verified.agentId}")`);
    }
    const actorKey = formatAgentActorKey(verified.agentId);

    const precheck = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'kb.l2.review',
      payload: { proposalId: input.proposalId, verdict: input.verdict, note: input.note ?? null },
      handler: () => {
        const proposal = this.store.getKbPromotionProposal(input.proposalId);
        if (!proposal) throw new EntityNotFoundError('KbPromotionProposal', input.proposalId);
        if (proposal.status !== 'pending_chief') {
          throw new AgoraCoreError(
            'PROPOSAL_ALREADY_DECIDED',
            409,
            `Promotion proposal "${proposal.proposalId}" is already in status "${proposal.status}"`,
          );
        }
        if (input.verdict === 'reject') {
          const updated = this.store.updateKbPromotionProposal(proposal.proposalId, {
            status: 'rejected',
            reviewedBy: verified.agentId,
            reviewNote: input.note ?? null,
          });
          this.store.appendEvent('kb.l2_rejected', {
            proposalId: updated.proposalId,
            entryId: updated.entryId,
            reviewedBy: verified.agentId,
          });
          return { mode: 'rejected' as const, proposal: updated };
        }
        if (this.kbPromotionPolicy === 'require-approval') {
          const apr = this.approvalHub.recordAssetPromotionApproval({
            assetRef: {
              assetType: 'knowledge',
              assetId: proposal.entryId,
              candidateSnapshotHash: proposal.snapshotHash,
              targetScope: 'global',
            },
            summary: `Promote knowledge entry "${proposal.entryId}" (${proposal.sourceScope}) to L2 Commons`,
            timeoutMs: this.approvalTimeoutMs,
          });
          const updated = this.store.updateKbPromotionProposal(proposal.proposalId, {
            status: 'pending_human',
            approvalId: apr.approvalId,
            reviewedBy: verified.agentId,
            reviewNote: input.note ?? null,
          });
          return { mode: 'pending_human' as const, proposal: updated, approvalId: apr.approvalId };
        }
        // Atomically claim the proposal into `publishing` BEFORE releasing the SQLite transaction
        // so concurrent approve/reject commands fail closed with 409 PROPOSAL_ALREADY_DECIDED!
        const claimed = this.store.updateKbPromotionProposal(proposal.proposalId, {
          status: 'publishing',
          reviewedBy: verified.agentId,
          reviewNote: input.note ?? null,
        });
        return { mode: 'publish_now' as const, proposal: claimed };
      },
    });

    if (precheck.replayed) {
      const latest = this.store.getKbPromotionProposal(input.proposalId)!;
      if (latest.status === 'publishing') {
        const finalized = await this.completePublishingProposal(latest.proposalId, {
          ...(input.crashPoint ? { crashPoint: input.crashPoint } : {}),
        });
        return {
          replayed: true,
          proposal: finalized.proposal,
          ...(finalized.publishedFilePath ? { publishedFilePath: finalized.publishedFilePath } : {}),
        };
      }
      return {
        replayed: true,
        proposal: latest,
        ...(latest.approvalId ? { approvalId: latest.approvalId } : {}),
      };
    }

    if (precheck.result.mode === 'rejected') {
      return { replayed: false, proposal: precheck.result.proposal };
    }
    if (precheck.result.mode === 'pending_human') {
      return {
        replayed: false,
        proposal: precheck.result.proposal,
        approvalId: precheck.result.approvalId,
      };
    }

    const finalized = await this.completePublishingProposal(precheck.result.proposal.proposalId, {
      ...(input.crashPoint ? { crashPoint: input.crashPoint } : {}),
    });
    return {
      replayed: false,
      proposal: finalized.proposal,
      ...(finalized.publishedFilePath ? { publishedFilePath: finalized.publishedFilePath } : {}),
    };
  }

  /** Completes or rejects a `pending_human` (or interrupted `publishing`) knowledge promotion when its ApprovalHub record is decided. */
  async onAssetApprovalDecided(approvalId: string, decision: ApprovalDecision): Promise<StoredKbPromotionProposal | null> {
    const claimed = this.store.transaction(() => {
      const proposal = this.store.getKbPromotionByApprovalId(approvalId);
      if (!proposal) return { action: 'none' as const, proposal: null };
      if (proposal.status === 'published' || proposal.status === 'rejected') {
        return { action: 'already_final' as const, proposal };
      }
      if (proposal.status === 'publishing') {
        return { action: 'publish' as const, proposal };
      }
      if (proposal.status !== 'pending_human') {
        return { action: 'none' as const, proposal: null };
      }
      if (decision === 'deny') {
        const updated = this.store.updateKbPromotionProposal(proposal.proposalId, { status: 'rejected' });
        this.store.appendEvent('kb.l2_rejected', {
          proposalId: updated.proposalId,
          entryId: updated.entryId,
          approvalId,
        });
        return { action: 'rejected' as const, proposal: updated };
      }
      const next = this.store.updateKbPromotionProposal(proposal.proposalId, { status: 'publishing' });
      return { action: 'publish' as const, proposal: next };
    });

    if (claimed.action === 'none') return null;
    if (claimed.action === 'already_final' || claimed.action === 'rejected') return claimed.proposal;
    const finalized = await this.completePublishingProposal(claimed.proposal.proposalId);
    return finalized.proposal;
  }

  /**
   * Synchronously reconciles any workspace `publishing` proposals whose publication was already
   * completed & recovered in CommonsCoordinator (e.g. after `after_rename_before_commit` restart).
   */
  reconcilePendingPublishesSync(): StoredKbPromotionProposal[] {
    const commons = this.getCommonsCoordinator();
    if (!commons) return [];
    const reconciled: StoredKbPromotionProposal[] = [];
    for (const proposal of this.store.listKbPromotionProposals('publishing')) {
      const key = this.buildPublishIdempotencyKey(proposal);
      const intent = commons.findPublishIntentByIdempotencyKey(key);
      if (intent?.status === 'published') {
        const finalized = this.finalizeProposalPublishedTx(proposal.proposalId, {
          snapshotHash: intent.snapshotHash,
          filePath: intent.targetPath,
          publishedBy: proposal.reviewedBy ?? intent.publishedBy ?? 'chief',
        });
        reconciled.push(finalized);
      }
    }
    return reconciled;
  }

  private buildPublishIdempotencyKey(proposal: Pick<StoredKbPromotionProposal, 'proposalId' | 'snapshotHash'>): string {
    return `${this.store.workspaceId}:${proposal.proposalId}:${proposal.snapshotHash}`;
  }

  private finalizeProposalPublishedTx(
    proposalId: string,
    evidence: { readonly snapshotHash: string; readonly filePath: string; readonly publishedBy: string },
  ): StoredKbPromotionProposal {
    return this.store.transaction(() => {
      const fresh = this.store.getKbPromotionProposal(proposalId);
      if (!fresh) throw new EntityNotFoundError('KbPromotionProposal', proposalId);
      if (fresh.status === 'published') return fresh;
      const updated = this.store.updateKbPromotionProposal(proposalId, { status: 'published' });
      this.store.appendEvent('kb.l2_published', {
        proposalId: updated.proposalId,
        entryId: updated.entryId,
        ...(updated.approvalId ? { approvalId: updated.approvalId } : {}),
        snapshotHash: evidence.snapshotHash,
        filePath: evidence.filePath,
        publishedBy: evidence.publishedBy,
      });
      return updated;
    });
  }

  /** Unified completion flow shared by `chief-review`, `require-approval`, and crash-recovery replays. */
  private async completePublishingProposal(
    proposalId: string,
    options?: { readonly crashPoint?: CommonsCrashPoint },
  ): Promise<{ readonly proposal: StoredKbPromotionProposal; readonly publishedFilePath?: string }> {
    const proposal = this.store.getKbPromotionProposal(proposalId);
    if (!proposal) throw new EntityNotFoundError('KbPromotionProposal', proposalId);
    if (proposal.status === 'published') {
      const commons = this.getCommonsCoordinator();
      const existing = commons?.findPublishIntentByIdempotencyKey(this.buildPublishIdempotencyKey(proposal));
      return {
        proposal,
        ...(existing?.targetPath ? { publishedFilePath: existing.targetPath } : {}),
      };
    }
    if (proposal.status !== 'publishing') {
      return { proposal };
    }

    const commons = this.requireCommons();
    const idempotencyKey = this.buildPublishIdempotencyKey(proposal);
    const publishedBy = proposal.reviewedBy ?? 'chief';

    let published: Awaited<ReturnType<CommonsCoordinator['publishKnowledgeSnapshot']>>;
    try {
      published = await commons.publishKnowledgeSnapshot({
        idempotencyKey,
        markdownContent: proposal.markdownContent,
        expectedSourceHash: proposal.snapshotHash,
        publishedBy,
        sourceWorkspaceId: this.store.workspaceId,
        forceL2Metadata: { reviewedBy: publishedBy },
        ...(options?.crashPoint ? { crashPoint: options.crashPoint } : {}),
      });
    } catch (error) {
      // On deterministic 409 ID conflict (R4), reject the conflicting proposal cleanly instead of leaving it stuck publishing!
      if (error instanceof AgoraCoreError && error.code === 'KNOWLEDGE_ID_CONFLICT') {
        this.store.transaction(() => {
          const fresh = this.store.getKbPromotionProposal(proposalId);
          if (fresh && fresh.status === 'publishing') {
            this.store.updateKbPromotionProposal(proposalId, {
              status: 'rejected',
              reviewNote: error.message,
            });
          }
        });
      }
      throw error;
    }

    const updated = this.finalizeProposalPublishedTx(proposalId, {
      snapshotHash: published.snapshotHash,
      filePath: published.filePath,
      publishedBy,
    });
    return {
      proposal: updated,
      publishedFilePath: published.filePath,
    };
  }

  /** Resolves an open cross-machine `diverged` conflict by publishing a new superseding L2 entry. */
  async resolveDivergence(
    chief: AgentPrincipal,
    commandId: string,
    input: {
      readonly id?: string;
      readonly title: string;
      readonly kind: KnowledgeKind;
      readonly body: string;
      readonly competingIds: readonly string[];
      readonly tags?: readonly string[];
      readonly links?: readonly string[];
      readonly evidence?: readonly string[];
    },
  ): Promise<{
    readonly entryId: string;
    readonly filePath: string;
    readonly remainingDivergences: KnowledgeDivergenceGroup[];
  }> {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief') {
      throw new PolicyForbiddenError(`Only Chief may resolve L2 knowledge divergences (caller="${verified.agentId}")`);
    }
    if (input.competingIds.length < 2) {
      throw new AgoraCoreError('INVALID_DIVERGENCE_RESOLUTION', 400, 'competingIds must include at least 2 diverged entry IDs');
    }
    const commons = this.requireCommons();
    const actorKey = formatAgentActorKey(verified.agentId);
    const now = this.clock.now();

    const reserved = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'kb.l2.resolve_divergence',
      payload: input,
      handler: () => {
        const id = input.id ?? generateKnowledgeId(input.title, now);
        const markdown = serializeKnowledgeMarkdown(
          {
            id,
            title: input.title,
            kind: input.kind,
            scope: 'global',
            status: 'verified',
            supersedes: [...input.competingIds],
            tags: [...(input.tags ?? [])],
            links: [...(input.links ?? [])],
            evidence: [...(input.evidence ?? [])],
            author: verified.agentId,
            reviewedBy: verified.agentId,
            updatedAt: new Date(now).toISOString(),
          },
          input.body,
        );
        return { id, markdown };
      },
    });

    if (reserved.replayed) {
      const existing = commons.readKnowledge(reserved.result.id);
      return {
        entryId: reserved.result.id,
        filePath: existing?.filePath ?? '',
        remainingDivergences: commons.listDivergences(),
      };
    }

    const published = await commons.publishKnowledgeSnapshot({
      markdownContent: reserved.result.markdown,
      publishedBy: verified.agentId,
      sourceWorkspaceId: this.store.workspaceId,
    });
    return {
      entryId: published.entry.id,
      filePath: published.filePath,
      remainingDivergences: commons.listDivergences(),
    };
  }

  listDivergences(caller: AgentPrincipal): KnowledgeDivergenceGroup[] {
    this.policyGate.assertPrincipalActive(caller);
    const commons = this.getCommonsCoordinator();
    return commons ? commons.listDivergences() : [];
  }

  private l1DocToHit(doc: L1VaultEntryDocument): KnowledgeSearchHit & { readonly body: string; readonly markdown: string } {
    return {
      id: doc.entry.id,
      title: doc.entry.title,
      kind: doc.entry.kind,
      scope: doc.entry.scope,
      layer: 'L1',
      status: doc.entry.status,
      effectiveStatus: doc.entry.status,
      tags: doc.entry.tags,
      links: [...doc.extractedLinks],
      backlinks: [],
      supersedes: doc.entry.supersedes,
      divergedWith: [],
      author: doc.entry.author,
      reviewedBy: doc.entry.reviewedBy ?? null,
      updatedAt: doc.entry.updatedAt,
      snippet: doc.body.slice(0, 200),
      filePath: doc.filePath,
      snapshotHash: doc.snapshotHash,
      body: doc.body,
      markdown: doc.markdown,
    };
  }
}
