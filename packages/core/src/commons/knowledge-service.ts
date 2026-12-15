import { command } from '../store/command.js';
import { deny, conflict, invalid, fields } from '../support.js';
import { PromotionService, type PromotionOptions, type PromotionReview } from './promotion.js';
import type { AgentPrincipal, KnowledgeDivergenceGroup, KnowledgeKind, KnowledgeSearchHit } from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import { EntityNotFoundError } from '../errors.js';
import type { StoredKbPromotionProposal } from '../store/state-store.js';
import { generateKnowledgeId, serializeKnowledgeMarkdown } from './knowledge-markdown.js';
import { localHit, type L1VaultEntryDocument, type ProjectKnowledgeVault } from './l1-vault.js';

type KnowledgeDraft = Pick<Parameters<ProjectKnowledgeVault['proposeEntry']>[0],
  'id' | 'title' | 'kind' | 'body' | 'tags' | 'links' | 'evidence'>;

export interface KnowledgeServiceOptions extends PromotionOptions {
  readonly l1Vault: ProjectKnowledgeVault;
  readonly kbPromotionPolicy: 'chief-review' | 'require-approval';
}

/** Workers propose L1 entries, project PMs verify and nominate them, and the Chief reviews nominated snapshots. */
export class KnowledgeService extends PromotionService<StoredKbPromotionProposal> {
  private readonly l1Vault: ProjectKnowledgeVault;

  constructor(options: KnowledgeServiceOptions) {
    const { store } = options;
    super(options, 'kb', options.kbPromotionPolicy === 'require-approval', {
      get: id => store.getKbPromotionProposal(id),
      byApproval: id => store.getKbPromotionByApprovalId(id),
      list: status => store.listKbPromotionProposals(status),
      update: (id, patch) => store.updateKbPromotionProposal(id, patch),
    });
    this.l1Vault = options.l1Vault;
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
    const { query = '', scope, kind, limit = 20, includeSuperseded, includeDrafts } = input;
    const { projectId, role } = verified;
    if (scope && !scope.startsWith('project:') && !['all','workspace','global','L1','L1.5','L2'].includes(scope))
      throw new Error('未知的知识范围');
    if (scope?.startsWith('project:')) {
      const project = scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, project, 'read');
      return this.l1Vault.searchEntries(project, query, { kind, limit, includeDrafts });
    }

    const all = !scope || scope === 'all';
    const hits: KnowledgeSearchHit[] = [];
    if ((all || scope === 'L1') && role !== 'chief' && projectId)
      hits.push(...this.l1Vault.searchEntries(projectId, query, { kind, limit, includeDrafts: includeDrafts ?? role === 'pm' }));
    if (all || scope === 'workspace' || scope === 'L1.5')
      hits.push(...this.l1Vault.searchEntries('@workspace', query, { kind, limit }).filter(h => h.status === 'verified' || includeSuperseded));
    if (all || scope === 'global' || scope === 'L2')
      hits.push(...this.getCommonsCoordinator()?.searchKnowledge(query, { kind, limit, includeSuperseded }) ?? []);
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

    if ((!input.scope || input.scope === 'all' || input.scope === 'L1') && verified.role !== 'chief' && verified.projectId) {
      const localDoc = this.l1Vault.readEntry(verified.projectId, input.entryId);
      if (localDoc) return this.l1DocToHit(localDoc);
    }

    if (input.scope === 'L1') return null;
    if (!input.scope || ['all', 'L1.5', 'workspace'].includes(input.scope)) {
      const doc = this.l1Vault.readEntry('@workspace', input.entryId);
      if (doc) return this.l1DocToHit(doc);
      if (input.scope && input.scope !== 'all') return null;
    }
    return this.getCommonsCoordinator()?.readKnowledge(input.entryId) ?? null;
  }

  proposeL1(
    caller: AgentPrincipal,
    commandId: string,
    input: KnowledgeDraft & { readonly supersedes?: readonly string[] },
  ): { readonly replayed: boolean; readonly entry: L1VaultEntryDocument } {
    const { verified, projectId, actorKey } = this.projectMember(caller, 'propose', 'Only project PM/Worker may write to L1 project vault');
    const { replayed, result } = command(this.store, actorKey, commandId, 'kb.l1.propose', { projectId, ...input }, () => {
      const doc = this.l1Vault.proposeEntry({
        projectId,
        ...(input.id ? { id: input.id } : {}),
        ...fields(input, 'title', 'kind', 'body', 'tags', 'links', 'supersedes', 'evidence'),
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
    });
    return { replayed, entry: result };
  }

  reviewL1(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly entryId: string; readonly verdict: 'verified' | 'deprecated' },
  ): { readonly replayed: boolean; readonly entry: L1VaultEntryDocument } {
    const { verified, projectId, actorKey } = this.projectMember(pm, 'approve', 'Only a Project PM may review L1 entries');
    const { replayed, result } = command(this.store, actorKey, commandId, 'kb.l1.review', { projectId, ...input }, () => {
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
    });
    return { replayed, entry: result };
  }

  nominateL2(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly entryId: string },
  ): { readonly replayed: boolean; readonly proposal: StoredKbPromotionProposal } {
    const { verified, projectId, actorKey } = this.projectMember(pm, 'nominate', 'Only a Project PM may nominate L1 entries for L2');
    const { replayed, result } = command(this.store, actorKey, commandId, 'kb.l2.nominate', { projectId, ...input }, () => {
      const doc = this.l1Vault.readEntry(projectId, input.entryId);
      if (!doc) throw new EntityNotFoundError('L1KnowledgeEntry', input.entryId);
      if (doc.entry.status !== 'verified') conflict('L1_ENTRY_NOT_VERIFIED',
        `L1 entry "${input.entryId}" must be verified by PM before L2 nomination (current status="${doc.entry.status}")`);
      return this.store.createKbPromotionProposal({
        entryId: doc.entry.id,
        sourceScope: `project:${projectId}`,
        snapshotHash: doc.snapshotHash,
        nominatedBy: verified.agentId,
        markdownContent: doc.markdown,
        status: 'pending_chief',
      });
    });
    return { replayed, proposal: result };
  }

  async reviewL2Promotion(chief: AgentPrincipal, commandId: string, input: PromotionReview,
  ): Promise<{
    readonly replayed: boolean;
    readonly proposal: StoredKbPromotionProposal;
    readonly approvalId?: string;
    readonly publishedFilePath?: string;
  }> {
    return this.review(chief, commandId, input);
  }

  /** Resolves an open cross-machine `diverged` conflict by publishing a new superseding L2 entry. */
  async resolveDivergence(
    chief: AgentPrincipal,
    commandId: string,
    input: KnowledgeDraft & { readonly competingIds: readonly string[] },
  ): Promise<{
    readonly entryId: string;
    readonly filePath: string;
    readonly remainingDivergences: KnowledgeDivergenceGroup[];
  }> {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief')
      deny(`Only Chief may resolve L2 knowledge divergences (caller="${verified.agentId}")`);
    if (input.competingIds.length < 2)
      invalid('INVALID_DIVERGENCE_RESOLUTION', 'competingIds must include at least 2 diverged entry IDs');
    const commons = this.requireCommons();
    const actorKey = formatAgentActorKey(verified.agentId);
    const now = this.clock.now();

    const reserved = command(this.store, actorKey, commandId, 'kb.l2.resolve_divergence', input, () => {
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

  private l1DocToHit(doc: L1VaultEntryDocument) {
    return { ...localHit(doc), body: doc.body, markdown: doc.markdown };
  }
}
