import { conflict, deny } from '../support.js';
import {
  formatAgentActorKey, isToolEligibleForAutoApprove, type AgentPrincipal, type ApprovalDecision,
} from '@agora/protocol';
import type { ApprovalHub } from '../approvals/approval-hub.js';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type {
  StoredKbPromotionProposal, StoredToolPromotionProposal, WorkspaceStateStore,
} from '../store/state-store.js';
import type { CommonsCoordinator, CommonsCrashPoint } from './commons-coordinator.js';
import { computeDirectorySnapshotHash, parseToolSnapshotDir } from './tool-snapshot.js';

export interface PromotionOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly approvalHub: ApprovalHub;
  readonly approvalTimeoutMs?: number | null;
  readonly clock?: Clock;
  readonly getCommonsCoordinator: () => CommonsCoordinator | null;
}

export interface PromotionReview {
  readonly proposalId: string;
  readonly verdict: 'approve' | 'reject';
  readonly note?: string;
  readonly crashPoint?: CommonsCrashPoint;
}

type Proposal = StoredKbPromotionProposal | StoredToolPromotionProposal;
type Patch = Parameters<WorkspaceStateStore['updateToolPromotionProposal']>[1];
interface Repository<P> {
  get(id: string): P | null;
  byApproval(id: string): P | null;
  list(status?: 'publishing'): P[];
  update(id: string, patch: Patch): P;
}

function needsSafetyReview(p: StoredToolPromotionProposal) {
  if (computeDirectorySnapshotHash(p.snapshotDir) !== p.snapshotHash)
    conflict('TOOL_SNAPSHOT_TAMPERED', `Nominated snapshot "${p.assetId}" hash changed before Chief review`);
  if (p.assetType !== 'tool') return false;
  const { manifest } = parseToolSnapshotDir(p.snapshotDir);
  if (!p.selfTestReport?.passed || p.selfTestReport.snapshotHash !== p.snapshotHash)
    conflict('TOOL_SELF_TEST_REQUIRED', `Tool "${p.assetId}" lacks a passing self-test on the pinned snapshot`);
  return !isToolEligibleForAutoApprove(manifest.permissions);
}

function summary(p: Proposal) {
  if ('entryId' in p) return `Promote knowledge entry "${p.entryId}" (${p.sourceScope}) to L2 Commons`;
  const perm = p.manifest?.permissions;
  const suffix = perm ? ` [fs=${perm.filesystem}, net=${String(perm.network)}]` : '';
  return `Promote ${p.assetType} "${p.assetId}" (${p.sourceScope})${suffix} to L2 Commons`;
}

export abstract class PromotionService<P extends Proposal> {
  protected readonly store: WorkspaceStateStore;
  protected readonly policyGate: PolicyGate;
  protected readonly clock: Clock;
  protected readonly getCommonsCoordinator: PromotionOptions['getCommonsCoordinator'];
  private readonly approvalHub: ApprovalHub;
  private readonly timeoutMs: number | null;

  protected constructor(options: PromotionOptions, private readonly kind: 'kb' | 'tool',
    private readonly requireApproval: boolean, private readonly repo: Repository<P>) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.clock = options.clock ?? SystemClock;
    this.getCommonsCoordinator = options.getCommonsCoordinator;
    this.approvalHub = options.approvalHub;
    this.timeoutMs = options.approvalTimeoutMs ?? null;
  }

  protected requireCommons() {
    const commons = this.getCommonsCoordinator();
    if (!commons) throw new AgoraCoreError('COMMONS_UNAVAILABLE', 503, 'L2 CommonsCoordinator is not attached to this workspace');
    return commons;
  }

  listPendingPromotions(caller: AgentPrincipal): P[] {
    const { role, projectId } = this.policyGate.assertPrincipalActive(caller);
    if (role === 'chief') return this.repo.list();
    if (role === 'pm' && projectId) return this.repo.list().filter(p => p.sourceScope === 'project:' + projectId);
    throw new PolicyForbiddenError(`Role "${role}" cannot list L2 ${this.kind === 'kb' ? '' : 'tool '}promotion proposals`);
  }

  private get(id: string) {
    const p = this.repo.get(id);
    if (!p) throw new EntityNotFoundError(this.kind === 'kb' ? 'KbPromotionProposal' : 'ToolPromotionProposal', id);
    return p;
  }

  private reject(p: P, reason: { reviewedBy: string; reviewNote: string | null } | { approvalId: string }) {
    const updated = this.repo.update(p.proposalId, { status: 'rejected', ...('reviewedBy' in reason ? reason : {}) });
    this.store.appendEvent(this.kind + '.l2_rejected', {
      proposalId: p.proposalId, ...('entryId' in p ? { entryId: p.entryId } : { assetId: p.assetId }),
      ...('reviewedBy' in reason ? { reviewedBy: reason.reviewedBy } : reason),
    });
    return updated;
  }

  protected projectMember(caller: AgentPrincipal, access: 'approve' | 'propose' | 'nominate', message: string) {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const { projectId, agentId, role } = verified;
    if (!projectId || (access === 'nominate' && role !== 'pm')) deny(`${message} (caller="${agentId}")`);
    if (access !== 'nominate') this.policyGate.assertCanAccessProjectL1(verified, projectId, access);
    return { verified, projectId, actorKey: formatAgentActorKey(agentId) };
  }

  protected async review(chief: AgentPrincipal, commandId: string, input: PromotionReview) {
    const { role, agentId } = this.policyGate.assertPrincipalActive(chief);
    const tool = this.kind === 'tool';
    if (role !== 'chief') deny(`Only Chief may review L2 ${tool ? 'tool ' : ''}promotions (caller="${agentId}")`);
    const { proposalId, verdict, note = null } = input;
    const review = { reviewedBy: agentId, reviewNote: note };
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey: formatAgentActorKey(agentId), commandId, commandType: this.kind + '.l2.review',
      payload: { proposalId, verdict, note },
      handler: () => {
        const p = this.get(proposalId);
        if (p.targetScope !== 'global') conflict('WRONG_SCOPE', '请使用工作区审批');
        if (p.status !== 'pending_chief') conflict('PROPOSAL_ALREADY_DECIDED',
          `${tool ? 'Tool promotion' : 'Promotion'} proposal "${proposalId}" is already in status "${p.status}"`);
        const floor = tool ? { escalatedBySafetyFloor: false } : {};
        if (verdict === 'reject') return { mode: 'rejected', proposal: this.reject(p, review), ...floor };
        const unsafe = 'snapshotDir' in p && needsSafetyReview(p);
        if (unsafe || this.requireApproval) {
          const { approvalId } = this.approvalHub.recordAssetPromotionApproval({
            assetRef: { assetType: p.assetType, assetId: p.assetId, candidateSnapshotHash: p.snapshotHash, targetScope: 'global' },
            summary: summary(p), timeoutMs: this.timeoutMs,
          });
          const proposal = this.repo.update(proposalId, { status: 'pending_human', approvalId, ...review });
          return { mode: 'pending_human', proposal, approvalId,
            ...(tool ? { escalatedBySafetyFloor: !this.requireApproval } : {}) };
        }
        // Claim before leaving the transaction so concurrent decisions fail closed.
        const proposal = this.repo.update(proposalId, { status: 'publishing', ...review });
        return { mode: 'publish_now', proposal, ...floor };
      },
    });
    const proposal = replayed ? this.get(proposalId) : result.proposal;
    if (proposal.status === 'publishing') return { replayed, ...await this.publish(proposalId, input.crashPoint) };
    return {
      replayed, proposal, ...(proposal.approvalId ? { approvalId: proposal.approvalId } : {}),
      ...(!replayed && tool && result.mode === 'pending_human'
        ? { escalatedToHumanBySafetyFloor: result.escalatedBySafetyFloor } : {}),
    };
  }

  async onAssetApprovalDecided(approvalId: string, decision: ApprovalDecision): Promise<P | null> {
    const p = this.store.transaction(() => {
      const pending = this.repo.byApproval(approvalId);
      if (!pending || pending.status === 'pending_chief' || pending.status === 'revoked') return null;
      if (pending.status !== 'pending_human') return pending;
      return decision === 'deny' ? this.reject(pending, { approvalId })
        : this.repo.update(pending.proposalId, { status: 'publishing' });
    });
    return p?.status === 'publishing' ? (await this.publish(p.proposalId)).proposal : p;
  }

  private key(p: P) {
    return `${this.store.workspaceId}:${this.kind === 'kb' ? '' : 'tool:'}${p.proposalId}:${p.snapshotHash}`;
  }

  reconcilePendingPublishesSync(): P[] {
    const pending = this.repo.list('publishing');
    if (!pending.length) return [];
    const commons = this.getCommonsCoordinator();
    const done: P[] = [];
    if (!commons) return done;
    for (const p of pending) {
      const intent = commons.findPublishIntentByIdempotencyKey(this.key(p));
      if (intent?.status === 'published') {
        done.push(this.finalize(p.proposalId, intent.snapshotHash, intent.targetPath, p.reviewedBy ?? intent.publishedBy ?? 'chief'));
      }
    }
    return done;
  }

  private finalize(proposalId: string, snapshotHash: string, path: string, publishedBy: string) {
    return this.store.transaction(() => {
      const fresh = this.get(proposalId);
      if (fresh.status === 'published') return fresh;
      const p = this.repo.update(proposalId, { status: 'published' });
      this.store.appendEvent(this.kind + '.l2_published', {
        proposalId, ...('entryId' in p ? { entryId: p.entryId, filePath: path } : {
          assetType: p.assetType, assetId: p.assetId, toolName: p.toolName, version: p.version, targetDir: path,
        }),
        ...(p.approvalId ? { approvalId: p.approvalId } : {}), snapshotHash, publishedBy,
      });
      return p;
    });
  }

  private async publish(proposalId: string, crashPoint?: CommonsCrashPoint) {
    const proposal = this.get(proposalId);
    const idempotencyKey = this.key(proposal);
    const location = (path?: string) => path ? this.kind === 'kb' ? { publishedFilePath: path } : { publishedDir: path } : {};
    if (proposal.status === 'published') {
      const intent = this.getCommonsCoordinator()?.findPublishIntentByIdempotencyKey(idempotencyKey);
      return { proposal, ...location(intent?.targetPath) };
    }
    if (proposal.status !== 'publishing') return { proposal };
    const commons = this.requireCommons();
    const publishedBy = proposal.reviewedBy ?? 'chief';
    const options = { idempotencyKey, publishedBy, sourceWorkspaceId: this.store.workspaceId,
      expectedSourceHash: proposal.snapshotHash, ...(crashPoint ? { crashPoint } : {}) };
    let result: { snapshotHash: string } & ({ filePath: string } | { targetDir: string });
    try {
      if ('entryId' in proposal) {
        result = await commons.publishKnowledgeSnapshot({ ...options, markdownContent: proposal.markdownContent,
          forceL2Metadata: { reviewedBy: publishedBy } });
      } else {
        const publish = proposal.assetType === 'skill' ? 'publishSkillSnapshot' : 'publishToolSnapshot';
        result = await commons[publish]({ ...options, sourceSnapshotDir: proposal.snapshotDir });
      }
    } catch (error) {
      const conflicts = this.kind === 'kb' ? ['KNOWLEDGE_ID_CONFLICT']
        : ['TOOL_VERSION_CONFLICT', 'SKILL_VERSION_CONFLICT', 'TOOL_VERSION_REVOKED', 'SKILL_VERSION_REVOKED'];
      if (error instanceof AgoraCoreError && conflicts.includes(error.code)) {
        this.store.transaction(() => {
          if (this.repo.get(proposalId)?.status === 'publishing') {
            this.repo.update(proposalId, { status: 'rejected', reviewNote: error.message });
          }
        });
      }
      throw error;
    }
    const path = 'filePath' in result ? result.filePath : result.targetDir;
    return { proposal: this.finalize(proposalId, result.snapshotHash, path, publishedBy), ...location(path) };
  }
}
