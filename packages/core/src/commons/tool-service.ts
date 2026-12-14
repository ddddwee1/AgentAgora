import { randomUUID } from 'node:crypto';
import {
  type AgentPrincipal,
  type ApprovalDecision,
  formatAgentActorKey,
  isToolEligibleForAutoApprove,
  type PermissionMode,
  type SkillManifest,
  type ToolDescriptor,
  type ToolManifest,
  type ToolPermissions,
  type ToolRunResult,
  type ToolSelfTestReport,
} from '@agora/protocol';
import type { ApprovalHub } from '../approvals/approval-hub.js';
import { type Clock, SystemClock } from '../clock.js';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type {
  StoredL1ToolCandidate,
  StoredToolPromotionProposal,
  WorkspaceStateStore,
} from '../store/state-store.js';
import type { CommonsCoordinator, CommonsCrashPoint } from './commons-coordinator.js';
import type { ProjectToolVault } from './l1-tool-vault.js';
import { executeSandboxedTool, runSandboxedToolSelfTest } from './tool-sandbox.js';
import {
  computeDirectorySnapshotHash,
  computeFileMapDigest,
  computeTextDigest,
  evaluateToolPermissionIntersection,
  parseToolSnapshotDir,
} from './tool-snapshot.js';

export interface ToolServiceOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly approvalHub: ApprovalHub;
  readonly l1ToolVault: ProjectToolVault;
  readonly toolPromotionPolicy: 'require-approval' | 'auto-approve';
  readonly defaultPermissionMode?: PermissionMode;
  readonly approvalTimeoutMs?: number | null;
  readonly clock?: Clock;
  readonly getCommonsCoordinator: () => CommonsCoordinator | null;
  readonly getCallerPermissionMode?: (agentId: string) => PermissionMode | undefined;
  readonly getExecutionRoot?: (agentId: string) => string | null;
}

export interface ActiveToolExecutionRecord {
  readonly executionId: string;
  readonly toolName: string;
  readonly version: string;
  readonly layer: 'L1' | 'L2';
  readonly snapshotHash: string;
  readonly callerAgentId: string;
  readonly startedAt: number;
}

/**
 * ToolService — Role-scoped Four-Stage Shared Tool & Skill Ecosystem (Rev 2.3 §6.2 & §7.3):
 *  - Stage 1 (Sync): delegated to `CommonsCoordinator.sync()`
 *  - Stage 2 (Review & Pin): L1 immutable snapshot registration -> mandatory sandboxed self-test ->
 *    PM L1 review -> PM L2 nomination -> Chief final review -> `require-approval` (default) or
 *    safety-floored `auto-approve` (`none | read-only` + `network: false` ONLY!) -> atomic L2 publish
 *  - Stage 3 (Local Enablement & Revocation): respects `~/.agora/local-policy.json` & global tombstones;
 *    in-flight invocations on pinned snapshots finish naturally with audit trail while new calls fail closed!
 *  - Stage 4 (Sandbox Hot-Invoke): zero-restart `list | inspect | run` with `tool ∩ caller ∩ localPolicy`,
 *    JSON Schema validation, and JSON `stdin` (`shell: false`).
 */
export class ToolService {
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly approvalHub: ApprovalHub;
  private readonly l1ToolVault: ProjectToolVault;
  private readonly toolPromotionPolicy: 'require-approval' | 'auto-approve';
  private readonly defaultPermissionMode: PermissionMode;
  private readonly approvalTimeoutMs: number | null;
  private readonly clock: Clock;
  private readonly getCommonsCoordinator: () => CommonsCoordinator | null;
  private readonly getCallerPermissionMode?: (agentId: string) => PermissionMode | undefined;
  private readonly getExecutionRoot?: ToolServiceOptions['getExecutionRoot'];
  private readonly activeExecutions = new Map<string, ActiveToolExecutionRecord>();

  constructor(options: ToolServiceOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.approvalHub = options.approvalHub;
    this.l1ToolVault = options.l1ToolVault;
    this.toolPromotionPolicy = options.toolPromotionPolicy;
    this.defaultPermissionMode = options.defaultPermissionMode ?? 'yolo';
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? null;
    this.clock = options.clock ?? SystemClock;
    this.getCommonsCoordinator = options.getCommonsCoordinator;
    this.getCallerPermissionMode = options.getCallerPermissionMode;
    this.getExecutionRoot = options.getExecutionRoot;
  }

  private requireCommons(): CommonsCoordinator {
    const commons = this.getCommonsCoordinator();
    if (!commons) {
      throw new AgoraCoreError('COMMONS_UNAVAILABLE', 503, 'L2 CommonsCoordinator is not attached to this workspace');
    }
    return commons;
  }

  listActiveExecutions(): ActiveToolExecutionRecord[] {
    return [...this.activeExecutions.values()];
  }

  private deriveCallerPermissions(principal: AgentPrincipal, writableRoots: readonly string[]): ToolPermissions {
    const mode = this.getCallerPermissionMode?.(principal.agentId) ?? this.defaultPermissionMode;
    if (mode === 'plan') {
      return { filesystem: 'read-only', network: false };
    }
    const canWrite = writableRoots.length > 0;
    return {
      filesystem: canWrite ? 'workspace-write' : 'read-only',
      network: true,
    };
  }

  private l1CandidateToDescriptor(c: StoredL1ToolCandidate): ToolDescriptor {
    return {
      name: c.toolName,
      version: c.version,
      layer: 'L1',
      scope: `project:${c.projectId}`,
      summary: c.manifest.summary,
      runtime: c.manifest.runtime,
      entry: c.manifest.entry,
      testEntry: c.manifest.testEntry,
      inputSchema: c.manifest.inputSchema,
      permissions: c.manifest.permissions,
      timeoutSec: c.manifest.timeoutSec,
      author: c.author,
      snapshotHash: c.snapshotHash,
      snapshotDir: c.snapshotDir,
      status: c.status,
      localPolicyState: null,
      enabled: c.status === 'verified',
    };
  }

  list(
    caller: AgentPrincipal,
    input: {
      readonly scope?: string;
      readonly name?: string;
      readonly includeUnenabled?: boolean;
    } = {},
  ): ToolDescriptor[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const out: ToolDescriptor[] = [];

    if (input.scope?.startsWith('project:')) {
      const targetProject = input.scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      const candidates = this.store.listL1ToolCandidates(targetProject, input.name);
      return candidates
        .filter((c) => input.includeUnenabled || c.status === 'verified' || verified.role === 'pm')
        .map((c) => this.l1CandidateToDescriptor(c));
    }

    const commons = this.getCommonsCoordinator();
    if (commons && (!input.scope || input.scope === 'global' || input.scope === 'L2' || input.scope === 'all')) {
      out.push(
        ...commons.listL2Tools({
          ...(input.name ? { name: input.name } : {}),
          onlyEnabled: !input.includeUnenabled && verified.role === 'worker',
        }),
      );
    }

    if ((!input.scope || input.scope === 'all') && verified.role !== 'chief' && verified.projectId) {
      const candidates = this.store.listL1ToolCandidates(verified.projectId, input.name);
      out.push(
        ...candidates
          .filter((c) => input.includeUnenabled || c.status === 'verified' || verified.role === 'pm')
          .map((c) => this.l1CandidateToDescriptor(c)),
      );
    }

    return out;
  }

  inspect(
    caller: AgentPrincipal,
    input: { readonly name: string; readonly version?: string; readonly scope?: string },
  ): (ToolDescriptor & { readonly selfTestReport?: ToolSelfTestReport | null }) | null {
    const verified = this.policyGate.assertPrincipalActive(caller);

    if (input.scope?.startsWith('project:')) {
      const targetProject = input.scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      const candidates = this.store.listL1ToolCandidates(targetProject, input.name);
      const match = input.version ? candidates.find((c) => c.version === input.version) : candidates[0];
      return match ? { ...this.l1CandidateToDescriptor(match), selfTestReport: match.selfTestReport } : null;
    }

    const commons = this.getCommonsCoordinator();
    if (commons && (!input.scope || input.scope === 'global' || input.scope === 'L2')) {
      const l2 = input.version
        ? commons.listL2Tools({ name: input.name }).find((t) => t.version === input.version)
        : commons.resolveL2Tool(input.name) ?? commons.listL2Tools({ name: input.name })[0];
      if (l2) return l2;
    }

    if (!input.scope && verified.role !== 'chief' && verified.projectId) {
      const candidates = this.store.listL1ToolCandidates(verified.projectId, input.name);
      const match = input.version ? candidates.find((c) => c.version === input.version) : candidates[0];
      if (match) return { ...this.l1CandidateToDescriptor(match), selfTestReport: match.selfTestReport };
    }

    return null;
  }

  /**
   * Registers an immutable L1 candidate tool snapshot (code + `tool.yaml` + optional lockfile + mandatory `testEntry`)
   * and executes its sandboxed self-test by default.
   */
  async registerL1(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly manifest: Omit<ToolManifest, 'scope' | 'author' | 'snapshotHash'> & { readonly author?: string };
      readonly files: Readonly<Record<string, string | Buffer>>;
      readonly runSelfTest?: boolean;
    },
  ): Promise<{
    readonly replayed: boolean;
    readonly candidate: StoredL1ToolCandidate;
    readonly selfTestReport: ToolSelfTestReport | null;
  }> {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (!verified.projectId) {
      throw new PolicyForbiddenError(`Only project PM/Worker may register L1 tools (caller="${verified.agentId}")`);
    }
    this.policyGate.assertCanAccessProjectL1(verified, verified.projectId, 'propose');
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);

    const registered = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'tool.l1.register',
      payload: {
        projectId,
        manifest: input.manifest,
        filesDigest: computeFileMapDigest(input.files),
        runSelfTest: input.runSelfTest !== false,
      },
      handler: () => {
        const snapshot = this.l1ToolVault.registerToolSnapshot({
          projectId,
          manifest: {
            ...input.manifest,
            author: input.manifest.author ?? verified.agentId,
          },
          files: input.files,
        });
        const candidate = this.store.upsertL1ToolCandidate({
          projectId,
          toolName: snapshot.manifest.name,
          version: snapshot.manifest.version,
          snapshotHash: snapshot.snapshotHash,
          snapshotDir: snapshot.snapshotDir,
          manifest: snapshot.manifest,
          status: 'registered',
          selfTestReport: null,
          author: verified.agentId,
        });
        this.store.appendEvent('tool.l1_registered', {
          projectId,
          toolName: candidate.toolName,
          version: candidate.version,
          snapshotHash: candidate.snapshotHash,
          author: verified.agentId,
        });
        return candidate;
      },
    });

    if (registered.replayed) {
      const latest = this.store.getL1ToolCandidate(projectId, input.manifest.name, input.manifest.version) ?? registered.result;
      return { replayed: true, candidate: latest, selfTestReport: latest.selfTestReport };
    }

    if (input.runSelfTest === false) {
      return { replayed: false, candidate: registered.result, selfTestReport: null };
    }

    const report = await runSandboxedToolSelfTest({
      manifest: registered.result.manifest,
      snapshotDir: registered.result.snapshotDir,
      expectedSnapshotHash: registered.result.snapshotHash,
      now: this.clock.now(),
    });
    const updated = this.store.transaction(() => {
      const next = this.store.upsertL1ToolCandidate({
        projectId,
        toolName: registered.result.toolName,
        version: registered.result.version,
        snapshotHash: registered.result.snapshotHash,
        snapshotDir: registered.result.snapshotDir,
        manifest: registered.result.manifest,
        status: report.passed ? 'test_passed' : 'test_failed',
        selfTestReport: report,
        author: registered.result.author,
      });
      this.store.appendEvent('tool.l1_self_tested', {
        projectId,
        toolName: next.toolName,
        version: next.version,
        snapshotHash: next.snapshotHash,
        passed: report.passed,
        exitCode: report.exitCode,
        durationMs: report.durationMs,
      });
      return next;
    });

    return { replayed: false, candidate: updated, selfTestReport: report };
  }

  async selfTestL1(
    caller: AgentPrincipal,
    input: { readonly name: string; readonly version: string },
  ): Promise<{ readonly candidate: StoredL1ToolCandidate; readonly selfTestReport: ToolSelfTestReport }> {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (!verified.projectId) {
      throw new PolicyForbiddenError(`Only project PM/Worker may run L1 tool self-tests (caller="${verified.agentId}")`);
    }
    this.policyGate.assertCanAccessProjectL1(verified, verified.projectId, 'propose');
    const candidate = this.store.getL1ToolCandidate(verified.projectId, input.name, input.version);
    if (!candidate) throw new EntityNotFoundError('L1ToolCandidate', `${input.name}@${input.version}`);

    const report = await runSandboxedToolSelfTest({
      manifest: candidate.manifest,
      snapshotDir: candidate.snapshotDir,
      expectedSnapshotHash: candidate.snapshotHash,
      now: this.clock.now(),
    });
    const nextStatus =
      candidate.status === 'verified' && report.passed
        ? 'verified'
        : report.passed
          ? 'test_passed'
          : 'test_failed';
    const updated = this.store.upsertL1ToolCandidate({
      projectId: candidate.projectId,
      toolName: candidate.toolName,
      version: candidate.version,
      snapshotHash: candidate.snapshotHash,
      snapshotDir: candidate.snapshotDir,
      manifest: candidate.manifest,
      status: nextStatus,
      selfTestReport: report,
      author: candidate.author,
      reviewedBy: candidate.reviewedBy,
      reviewNote: candidate.reviewNote,
    });
    return { candidate: updated, selfTestReport: report };
  }

  /** Project PM reviews an L1 tool candidate; requires passing self-test matching pinned snapshotHash for `verified`. */
  reviewL1(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly name: string; readonly version: string; readonly verdict: 'verified' | 'rejected'; readonly note?: string },
  ): { readonly replayed: boolean; readonly candidate: StoredL1ToolCandidate } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (!verified.projectId) {
      throw new PolicyForbiddenError(`Only Project PM may review L1 tools (caller="${verified.agentId}")`);
    }
    this.policyGate.assertCanAccessProjectL1(verified, verified.projectId, 'approve');
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'tool.l1.review',
      payload: { projectId, ...input },
      handler: () => {
        const candidate = this.store.getL1ToolCandidate(projectId, input.name, input.version);
        if (!candidate) throw new EntityNotFoundError('L1ToolCandidate', `${input.name}@${input.version}`);

        if (input.verdict === 'verified') {
          const liveHash = computeDirectorySnapshotHash(candidate.snapshotDir);
          if (liveHash !== candidate.snapshotHash) {
            throw new AgoraCoreError(
              'TOOL_SNAPSHOT_TAMPERED',
              409,
              `L1 tool "${input.name}@${input.version}" snapshot changed on disk after registration`,
            );
          }
          if (!candidate.selfTestReport?.passed || candidate.selfTestReport.snapshotHash !== candidate.snapshotHash) {
            throw new AgoraCoreError(
              'TOOL_SELF_TEST_REQUIRED',
              409,
              `L1 tool "${input.name}@${input.version}" must pass sandboxed self-test on the pinned snapshot before PM approval`,
            );
          }
        }

        const updated = this.store.upsertL1ToolCandidate({
          projectId,
          toolName: candidate.toolName,
          version: candidate.version,
          snapshotHash: candidate.snapshotHash,
          snapshotDir: candidate.snapshotDir,
          manifest: candidate.manifest,
          status: input.verdict,
          selfTestReport: candidate.selfTestReport,
          author: candidate.author,
          reviewedBy: verified.agentId,
          reviewNote: input.note ?? null,
        });
        this.store.appendEvent('tool.l1_reviewed', {
          projectId,
          toolName: updated.toolName,
          version: updated.version,
          status: updated.status,
          snapshotHash: updated.snapshotHash,
          reviewedBy: verified.agentId,
        });
        return updated;
      },
    });
    return { replayed, candidate: result };
  }

  /** Project PM nominates a PM-verified L1 tool snapshot for Chief final review & L2 Commons promotion. */
  nominateL2(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly name: string; readonly version: string },
  ): { readonly replayed: boolean; readonly proposal: StoredToolPromotionProposal } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError(`Only a Project PM may nominate L1 tools for L2 (caller="${verified.agentId}")`);
    }
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'tool.l2.nominate',
      payload: { projectId, ...input },
      handler: () => {
        const candidate = this.store.getL1ToolCandidate(projectId, input.name, input.version);
        if (!candidate) throw new EntityNotFoundError('L1ToolCandidate', `${input.name}@${input.version}`);
        if (candidate.status !== 'verified') {
          throw new AgoraCoreError(
            'L1_TOOL_NOT_VERIFIED',
            409,
            `L1 tool "${input.name}@${input.version}" must be PM-verified before L2 nomination (status="${candidate.status}")`,
          );
        }
        const liveHash = computeDirectorySnapshotHash(candidate.snapshotDir);
        if (liveHash !== candidate.snapshotHash) {
          throw new AgoraCoreError('TOOL_SNAPSHOT_TAMPERED', 409, 'L1 tool snapshot hash mismatch on nomination');
        }
        const proposal = this.store.createToolPromotionProposal({
          assetType: 'tool',
          toolName: candidate.toolName,
          version: candidate.version,
          sourceScope: `project:${projectId}`,
          snapshotHash: candidate.snapshotHash,
          snapshotDir: candidate.snapshotDir,
          manifest: candidate.manifest,
          selfTestReport: candidate.selfTestReport,
          nominatedBy: verified.agentId,
          status: 'pending_chief',
        });
        this.store.appendEvent('tool.l2_nominated', {
          proposalId: proposal.proposalId,
          toolName: proposal.toolName,
          version: proposal.version,
          snapshotHash: proposal.snapshotHash,
          nominatedBy: verified.agentId,
        });
        return proposal;
      },
    });
    return { replayed, proposal: result };
  }

  listPendingPromotions(caller: AgentPrincipal): StoredToolPromotionProposal[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') {
      return this.store.listToolPromotionProposals();
    }
    if (verified.role === 'pm' && verified.projectId) {
      return this.store
        .listToolPromotionProposals()
        .filter((p) => p.sourceScope === `project:${verified.projectId}`);
    }
    throw new PolicyForbiddenError(`Role "${verified.role}" cannot list L2 tool promotion proposals`);
  }

  /**
   * Chief final review for L2 tool/skill promotion (Rev 2.3 §6.2 #2):
   *  - Default `toolPromotionPolicy === 'require-approval'` -> routes to ApprovalHub (`pending_human`).
   *  - `auto-approve` ONLY auto-publishes when `isToolEligibleForAutoApprove(permissions)` is true
   *    (`filesystem` is `'none'` or `'read-only'` AND `network === false`); ANY `workspace-write` or
   *    `network: true` tool is ALWAYS escalated to human `ApprovalHub`!
   */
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
    readonly proposal: StoredToolPromotionProposal;
    readonly approvalId?: string;
    readonly publishedDir?: string;
    readonly escalatedToHumanBySafetyFloor?: boolean;
  }> {
    const verified = this.policyGate.assertPrincipalActive(chief);
    if (verified.role !== 'chief') {
      throw new PolicyForbiddenError(`Only Chief may review L2 tool promotions (caller="${verified.agentId}")`);
    }
    const actorKey = formatAgentActorKey(verified.agentId);

    const precheck = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'tool.l2.review',
      payload: { proposalId: input.proposalId, verdict: input.verdict, note: input.note ?? null },
      handler: () => {
        const proposal = this.store.getToolPromotionProposal(input.proposalId);
        if (!proposal) throw new EntityNotFoundError('ToolPromotionProposal', input.proposalId);
        if (proposal.status !== 'pending_chief') {
          throw new AgoraCoreError(
            'PROPOSAL_ALREADY_DECIDED',
            409,
            `Tool promotion proposal "${proposal.proposalId}" is already in status "${proposal.status}"`,
          );
        }

        if (input.verdict === 'reject') {
          const updated = this.store.updateToolPromotionProposal(proposal.proposalId, {
            status: 'rejected',
            reviewedBy: verified.agentId,
            reviewNote: input.note ?? null,
          });
          this.store.appendEvent('tool.l2_rejected', {
            proposalId: updated.proposalId,
            assetId: updated.assetId,
            reviewedBy: verified.agentId,
          });
          return { mode: 'rejected' as const, proposal: updated, escalatedBySafetyFloor: false };
        }

        // Verify pinned snapshot hash on disk before approving!
        const liveHash = computeDirectorySnapshotHash(proposal.snapshotDir);
        if (liveHash !== proposal.snapshotHash) {
          throw new AgoraCoreError(
            'TOOL_SNAPSHOT_TAMPERED',
            409,
            `Nominated snapshot "${proposal.assetId}" hash changed before Chief review`,
          );
        }

        let requiresHuman = this.toolPromotionPolicy === 'require-approval';
        let escalatedBySafetyFloor = false;
        if (proposal.assetType === 'tool') {
          const parsedTool = parseToolSnapshotDir(proposal.snapshotDir);
          if (!proposal.selfTestReport?.passed || proposal.selfTestReport.snapshotHash !== proposal.snapshotHash) {
            throw new AgoraCoreError(
              'TOOL_SELF_TEST_REQUIRED',
              409,
              `Tool "${proposal.assetId}" lacks a passing self-test on the pinned snapshot`,
            );
          }
          if (!isToolEligibleForAutoApprove(parsedTool.manifest.permissions)) {
            if (!requiresHuman) {
              escalatedBySafetyFloor = true;
            }
            requiresHuman = true;
          }
        }

        if (requiresHuman) {
          const permSummary = proposal.manifest
            ? ` [fs=${proposal.manifest.permissions.filesystem}, net=${String(proposal.manifest.permissions.network)}]`
            : '';
          const apr = this.approvalHub.recordAssetPromotionApproval({
            assetRef: {
              assetType: proposal.assetType,
              assetId: proposal.assetId,
              candidateSnapshotHash: proposal.snapshotHash,
              targetScope: 'global',
            },
            summary: `Promote ${proposal.assetType} "${proposal.assetId}" (${proposal.sourceScope})${permSummary} to L2 Commons`,
            timeoutMs: this.approvalTimeoutMs,
          });
          const updated = this.store.updateToolPromotionProposal(proposal.proposalId, {
            status: 'pending_human',
            approvalId: apr.approvalId,
            reviewedBy: verified.agentId,
            reviewNote: input.note ?? null,
          });
          return {
            mode: 'pending_human' as const,
            proposal: updated,
            approvalId: apr.approvalId,
            escalatedBySafetyFloor,
          };
        }

        const claimed = this.store.updateToolPromotionProposal(proposal.proposalId, {
          status: 'publishing',
          reviewedBy: verified.agentId,
          reviewNote: input.note ?? null,
        });
        return { mode: 'publish_now' as const, proposal: claimed, escalatedBySafetyFloor: false };
      },
    });

    if (precheck.replayed) {
      const latest = this.store.getToolPromotionProposal(input.proposalId)!;
      if (latest.status === 'publishing') {
        const finalized = await this.completePublishingProposal(latest.proposalId, {
          ...(input.crashPoint ? { crashPoint: input.crashPoint } : {}),
        });
        return {
          replayed: true,
          proposal: finalized.proposal,
          ...(finalized.publishedDir ? { publishedDir: finalized.publishedDir } : {}),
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
        escalatedToHumanBySafetyFloor: precheck.result.escalatedBySafetyFloor,
      };
    }

    const finalized = await this.completePublishingProposal(precheck.result.proposal.proposalId, {
      ...(input.crashPoint ? { crashPoint: input.crashPoint } : {}),
    });
    return {
      replayed: false,
      proposal: finalized.proposal,
      ...(finalized.publishedDir ? { publishedDir: finalized.publishedDir } : {}),
    };
  }

  /** Completes or rejects a `pending_human` (or interrupted `publishing`) tool/skill promotion upon ApprovalHub decision. */
  async onAssetApprovalDecided(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<StoredToolPromotionProposal | null> {
    const claimed = this.store.transaction(() => {
      const proposal = this.store.getToolPromotionByApprovalId(approvalId);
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
        const updated = this.store.updateToolPromotionProposal(proposal.proposalId, { status: 'rejected' });
        this.store.appendEvent('tool.l2_rejected', {
          proposalId: updated.proposalId,
          assetId: updated.assetId,
          approvalId,
        });
        return { action: 'rejected' as const, proposal: updated };
      }
      const next = this.store.updateToolPromotionProposal(proposal.proposalId, { status: 'publishing' });
      return { action: 'publish' as const, proposal: next };
    });

    if (claimed.action === 'none') return null;
    if (claimed.action === 'already_final' || claimed.action === 'rejected') return claimed.proposal;
    const finalized = await this.completePublishingProposal(claimed.proposal.proposalId);
    return finalized.proposal;
  }

  reconcilePendingPublishesSync(): StoredToolPromotionProposal[] {
    const commons = this.getCommonsCoordinator();
    if (!commons) return [];
    const reconciled: StoredToolPromotionProposal[] = [];
    for (const proposal of this.store.listToolPromotionProposals('publishing')) {
      const key = this.buildPublishIdempotencyKey(proposal);
      const intent = commons.findPublishIntentByIdempotencyKey(key);
      if (intent?.status === 'published') {
        const finalized = this.finalizeProposalPublishedTx(proposal.proposalId, {
          snapshotHash: intent.snapshotHash,
          targetDir: intent.targetPath,
          publishedBy: proposal.reviewedBy ?? intent.publishedBy ?? 'chief',
        });
        reconciled.push(finalized);
      }
    }
    return reconciled;
  }

  private buildPublishIdempotencyKey(proposal: Pick<StoredToolPromotionProposal, 'proposalId' | 'snapshotHash'>): string {
    return `${this.store.workspaceId}:tool:${proposal.proposalId}:${proposal.snapshotHash}`;
  }

  private finalizeProposalPublishedTx(
    proposalId: string,
    evidence: { readonly snapshotHash: string; readonly targetDir: string; readonly publishedBy: string },
  ): StoredToolPromotionProposal {
    return this.store.transaction(() => {
      const fresh = this.store.getToolPromotionProposal(proposalId);
      if (!fresh) throw new EntityNotFoundError('ToolPromotionProposal', proposalId);
      if (fresh.status === 'published') return fresh;
      const updated = this.store.updateToolPromotionProposal(proposalId, { status: 'published' });
      this.store.appendEvent('tool.l2_published', {
        proposalId: updated.proposalId,
        assetType: updated.assetType,
        assetId: updated.assetId,
        toolName: updated.toolName,
        version: updated.version,
        ...(updated.approvalId ? { approvalId: updated.approvalId } : {}),
        snapshotHash: evidence.snapshotHash,
        targetDir: evidence.targetDir,
        publishedBy: evidence.publishedBy,
      });
      return updated;
    });
  }

  private async completePublishingProposal(
    proposalId: string,
    options?: { readonly crashPoint?: CommonsCrashPoint },
  ): Promise<{ readonly proposal: StoredToolPromotionProposal; readonly publishedDir?: string }> {
    const proposal = this.store.getToolPromotionProposal(proposalId);
    if (!proposal) throw new EntityNotFoundError('ToolPromotionProposal', proposalId);
    if (proposal.status === 'published') {
      const commons = this.getCommonsCoordinator();
      const existing = commons?.findPublishIntentByIdempotencyKey(this.buildPublishIdempotencyKey(proposal));
      return {
        proposal,
        ...(existing?.targetPath ? { publishedDir: existing.targetPath } : {}),
      };
    }
    if (proposal.status !== 'publishing') {
      return { proposal };
    }

    const commons = this.requireCommons();
    const idempotencyKey = this.buildPublishIdempotencyKey(proposal);
    const publishedBy = proposal.reviewedBy ?? 'chief';

    let targetDir: string;
    let finalHash: string;
    try {
      if (proposal.assetType === 'skill') {
        const res = await commons.publishSkillSnapshot({
          idempotencyKey,
          sourceSnapshotDir: proposal.snapshotDir,
          expectedSourceHash: proposal.snapshotHash,
          publishedBy,
          sourceWorkspaceId: this.store.workspaceId,
          ...(options?.crashPoint ? { crashPoint: options.crashPoint } : {}),
        });
        targetDir = res.targetDir;
        finalHash = res.snapshotHash;
      } else {
        const res = await commons.publishToolSnapshot({
          idempotencyKey,
          sourceSnapshotDir: proposal.snapshotDir,
          expectedSourceHash: proposal.snapshotHash,
          publishedBy,
          sourceWorkspaceId: this.store.workspaceId,
          ...(options?.crashPoint ? { crashPoint: options.crashPoint } : {}),
        });
        targetDir = res.targetDir;
        finalHash = res.snapshotHash;
      }
    } catch (error) {
      if (
        error instanceof AgoraCoreError &&
        (error.code === 'TOOL_VERSION_CONFLICT' ||
          error.code === 'SKILL_VERSION_CONFLICT' ||
          error.code === 'TOOL_VERSION_REVOKED' ||
          error.code === 'SKILL_VERSION_REVOKED')
      ) {
        this.store.transaction(() => {
          const fresh = this.store.getToolPromotionProposal(proposalId);
          if (fresh && fresh.status === 'publishing') {
            this.store.updateToolPromotionProposal(proposalId, {
              status: 'rejected',
              reviewNote: error.message,
            });
          }
        });
      }
      throw error;
    }

    const updated = this.finalizeProposalPublishedTx(proposalId, {
      snapshotHash: finalHash,
      targetDir,
      publishedBy,
    });
    return { proposal: updated, publishedDir: targetDir };
  }

  /**
   * Stage 4 Hot-Invoke (`agora_tool(action="run")`, Rev 2.3 §6.2 #4):
   *  - Resolves live L2 (enabled & non-revoked) or own-project verified L1 without any restart!
   *  - Enforces `tool ∩ caller ∩ localPolicy` permission intersection (fail-closed 403).
   *  - Validates `input` against JSON Schema, passes exclusively via JSON `stdin` (`shell: false`).
   *  - Pins immutable snapshot before launch so mid-flight revocations let in-flight runs finish cleanly
   *    with audit trail while immediately rejecting all NEW calls!
   */
  async run(
    caller: AgentPrincipal,
    input: {
      readonly name: string;
      readonly version?: string;
      readonly scope?: string;
      readonly input?: unknown;
      readonly onSpawned?: (executionId: string, pid: number | undefined) => void;
    },
  ): Promise<ToolRunResult> {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const commons = this.getCommonsCoordinator();
    const localPolicy = commons?.getLocalPolicy();

    let resolved: ToolDescriptor | null = null;

    if (input.scope?.startsWith('project:')) {
      const targetProject = input.scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      const candidates = this.store.listL1ToolCandidates(targetProject, input.name);
      const candidate = input.version
        ? candidates.find((c) => c.version === input.version)
        : candidates.find((c) => c.status === 'verified') ?? candidates[0];
      if (!candidate) {
        throw new EntityNotFoundError('L1Tool', `${input.name}${input.version ? `@${input.version}` : ''}`);
      }
      if (candidate.status !== 'verified') {
        throw new AgoraCoreError(
          'L1_TOOL_NOT_VERIFIED',
          403,
          `L1 tool "${candidate.toolName}@${candidate.version}" is "${candidate.status}" and must be PM-verified before execution`,
        );
      }
      resolved = this.l1CandidateToDescriptor(candidate);
    } else {
      // Check L2 first (global / L2 / unspecified)
      if (commons) {
        const allL2 = commons.listL2Tools({ name: input.name });
        let candidateL2: ToolDescriptor | undefined;
        if (input.version) {
          candidateL2 = allL2.find((t) => t.version === input.version);
        } else {
          const enabled = commons.resolveL2Tool(input.name);
          candidateL2 = enabled ?? allL2[0];
        }
        if (candidateL2) {
          if (
            candidateL2.localPolicyState === 'revoked_global' ||
            candidateL2.localPolicyState === 'revoked_local'
          ) {
            throw new AgoraCoreError(
              'TOOL_VERSION_REVOKED',
              403,
              `Tool "${candidateL2.name}@${candidateL2.version}" is revoked (${candidateL2.localPolicyState}) and cannot be invoked`,
            );
          }
          if (!candidateL2.enabled) {
            throw new AgoraCoreError(
              'TOOL_NOT_ENABLED_LOCALLY',
              403,
              `Tool "${candidateL2.name}@${candidateL2.version}" is "${candidateL2.localPolicyState}" in local-policy.json; enable it locally before running`,
            );
          }
          resolved = candidateL2;
        }
      }

      // Fallback to own-project verified L1 when scope was omitted and no L2 matched
      if (!resolved && !input.scope && verified.role !== 'chief' && verified.projectId) {
        const candidates = this.store.listL1ToolCandidates(verified.projectId, input.name);
        const match = input.version
          ? candidates.find((c) => c.version === input.version && c.status === 'verified')
          : candidates.find((c) => c.status === 'verified');
        if (match) {
          resolved = this.l1CandidateToDescriptor(match);
        }
      }
    }

    if (!resolved) {
      throw new EntityNotFoundError('Tool', `${input.name}${input.version ? `@${input.version}` : ''}`);
    }

    // Re-parse manifest from pinned directory & verify against authoritative pinned hash
    // (L1: state.sqlite candidate hash; L2: `~/.agora/local-policy.json` enabled version hash!)
    const parsedSnapshot = parseToolSnapshotDir(resolved.snapshotDir);
    const pinnedPolicyHash =
      resolved.layer === 'L2'
        ? localPolicy?.tools[resolved.name]?.versions[resolved.version]?.snapshotHash
        : undefined;
    const expectedHash = pinnedPolicyHash ?? resolved.snapshotHash;
    if (parsedSnapshot.snapshotHash !== expectedHash) {
      throw new AgoraCoreError(
        'TOOL_SNAPSHOT_TAMPERED',
        409,
        `Tool "${resolved.name}@${resolved.version}" snapshot hash mismatch on disk (expected="${expectedHash}", actual="${parsedSnapshot.snapshotHash}")`,
      );
    }

    let writableRoots = verified.fileScope.writableRoots;
    const executionRoot = this.getExecutionRoot?.(verified.agentId);
    if (verified.role === 'pm' || executionRoot || this.store.getSetting('root')) {
      writableRoots = writableRoots.filter((dir) => dir === executionRoot);
    }
    const callerPerms = this.deriveCallerPermissions(verified, writableRoots);
    const localCap: ToolPermissions = {
      filesystem: localPolicy?.maxFilesystemPermission ?? 'workspace-write',
      network: localPolicy?.allowNetwork ?? true,
    };
    const permCheck = evaluateToolPermissionIntersection({
      tool: parsedSnapshot.manifest.permissions,
      caller: callerPerms,
      localPolicy: localCap,
    });
    if (!permCheck.allowed) {
      throw new PolicyForbiddenError(permCheck.reason ?? 'Tool permission intersection denied');
    }

    const executionId = `texec-${randomUUID().slice(0, 10)}`;
    const activeRec: ActiveToolExecutionRecord = {
      executionId,
      toolName: resolved.name,
      version: resolved.version,
      layer: resolved.layer,
      snapshotHash: resolved.snapshotHash,
      callerAgentId: verified.agentId,
      startedAt: this.clock.now(),
    };
    this.activeExecutions.set(executionId, activeRec);

    const allowedRoots =
      permCheck.effective.filesystem === 'workspace-write'
        ? writableRoots
        : permCheck.effective.filesystem === 'read-only'
          ? [executionRoot ?? verified.fileScope.projectRoots[0]!, ...verified.fileScope.sharedReadOnlyDeps]
          : [];
    const workingDir =
      permCheck.effective.filesystem === 'workspace-write'
        ? writableRoots[0]
        : permCheck.effective.filesystem === 'read-only'
          ? executionRoot ?? verified.fileScope.projectRoots[0]
          : undefined;

    try {
      const execRes = await executeSandboxedTool({
        manifest: parsedSnapshot.manifest,
        snapshotDir: resolved.snapshotDir,
        expectedSnapshotHash: resolved.snapshotHash,
        effectivePermissions: permCheck.effective,
        allowedRoots,
        ...(workingDir ? { workingDir } : {}),
        input: input.input ?? {},
        onSpawned: (pid) => input.onSpawned?.(executionId, pid),
      });

      // Check whether this pinned version was revoked while this execution was already in flight!
      let revokedWhileInFlight = false;
      if (resolved.layer === 'L2' && commons) {
        const afterState = commons.listL2Tools({ name: resolved.name }).find((t) => t.version === resolved!.version);
        if (
          afterState &&
          (afterState.localPolicyState === 'revoked_global' || afterState.localPolicyState === 'revoked_local')
        ) {
          revokedWhileInFlight = true;
        }
      }

      const result: ToolRunResult = {
        executionId,
        ok: execRes.ok,
        toolName: resolved.name,
        version: resolved.version,
        layer: resolved.layer,
        snapshotHash: resolved.snapshotHash,
        effectivePermissions: permCheck.effective,
        exitCode: execRes.exitCode,
        output: execRes.output,
        stderr: execRes.stderr,
        durationMs: execRes.durationMs,
        revokedWhileInFlight,
      };

      this.store.appendEvent('tool.executed', {
        executionId,
        callerAgentId: verified.agentId,
        toolName: resolved.name,
        version: resolved.version,
        layer: resolved.layer,
        snapshotHash: resolved.snapshotHash,
        effectivePermissions: permCheck.effective,
        ok: execRes.ok,
        exitCode: execRes.exitCode,
        durationMs: execRes.durationMs,
        revokedWhileInFlight,
      });

      return result;
    } finally {
      this.activeExecutions.delete(executionId);
    }
  }

  // ---- Skill (`SKILL.md`) Package Lifecycle ----

  registerSkillL1(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly manifest: Omit<SkillManifest, 'scope' | 'author' | 'snapshotHash'> & { readonly author?: string };
      readonly skillMarkdown: string;
      readonly extraFiles?: Readonly<Record<string, string | Buffer>>;
    },
  ) {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (!verified.projectId) {
      throw new PolicyForbiddenError(`Only project PM/Worker may register L1 skills (caller="${verified.agentId}")`);
    }
    this.policyGate.assertCanAccessProjectL1(verified, verified.projectId, 'propose');
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);
    return this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'skill.l1.register',
      payload: {
        projectId,
        manifest: input.manifest,
        skillMarkdownDigest: computeTextDigest(input.skillMarkdown),
        extraFilesDigest: input.extraFiles ? computeFileMapDigest(input.extraFiles) : null,
      },
      handler: () =>
        this.l1ToolVault.registerSkillSnapshot({
          projectId,
          manifest: { ...input.manifest, author: input.manifest.author ?? verified.agentId },
          skillMarkdown: input.skillMarkdown,
          ...(input.extraFiles ? { extraFiles: input.extraFiles } : {}),
        }),
    });
  }

  nominateSkillL2(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly name: string; readonly version: string },
  ): { readonly replayed: boolean; readonly proposal: StoredToolPromotionProposal } {
    const verified = this.policyGate.assertPrincipalActive(pm);
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError(`Only a Project PM may nominate skills for L2 (caller="${verified.agentId}")`);
    }
    const projectId = verified.projectId;
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'skill.l2.nominate',
      payload: { projectId, ...input },
      handler: () => {
        const snap = this.l1ToolVault.readSkillSnapshot(projectId, input.name, input.version);
        if (!snap) throw new EntityNotFoundError('L1Skill', `${input.name}@${input.version}`);
        return this.store.createToolPromotionProposal({
          assetType: 'skill',
          toolName: snap.manifest.name,
          version: snap.manifest.version,
          sourceScope: `project:${projectId}`,
          snapshotHash: snap.snapshotHash,
          snapshotDir: snap.snapshotDir,
          manifest: null,
          selfTestReport: null,
          nominatedBy: verified.agentId,
          status: 'pending_chief',
        });
      },
    });
    return { replayed, proposal: result };
  }

  loadSkill(
    caller: AgentPrincipal,
    input: { readonly name: string; readonly version?: string; readonly scope?: string },
  ): {
    readonly name: string;
    readonly version: string;
    readonly layer: 'L1' | 'L2';
    readonly snapshotHash: string;
    readonly skillMarkdown: string;
  } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (input.scope?.startsWith('project:')) {
      const targetProject = input.scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      if (!input.version) {
        throw new AgoraCoreError('SKILL_VERSION_REQUIRED', 400, 'Explicit version is required when loading an L1 skill');
      }
      const snap = this.l1ToolVault.readSkillSnapshot(targetProject, input.name, input.version);
      if (!snap) throw new EntityNotFoundError('L1Skill', `${input.name}@${input.version}`);
      return {
        name: snap.manifest.name,
        version: snap.manifest.version,
        layer: 'L1',
        snapshotHash: snap.snapshotHash,
        skillMarkdown: snap.skillMarkdown,
      };
    }

    const commons = this.requireCommons();
    const all = commons.listL2Skills({ name: input.name });
    const policy = commons.getLocalPolicy().skills[input.name];
    const targetVer = input.version ?? policy?.enabledVersion ?? all[0]?.manifest.version;
    const match = targetVer ? all.find((s) => s.manifest.version === targetVer) : undefined;
    if (!match) {
      throw new EntityNotFoundError('L2Skill', `${input.name}${input.version ? `@${input.version}` : ''}`);
    }
    if (match.localPolicyState === 'revoked_global' || match.localPolicyState === 'revoked_local') {
      throw new AgoraCoreError('SKILL_VERSION_REVOKED', 403, `Skill "${match.manifest.name}@${match.manifest.version}" is revoked`);
    }
    if (!match.enabled) {
      throw new AgoraCoreError(
        'SKILL_NOT_ENABLED_LOCALLY',
        403,
        `Skill "${match.manifest.name}@${match.manifest.version}" is not enabled locally`,
      );
    }
    const pinnedSkillHash = policy?.versions[match.manifest.version]?.snapshotHash;
    if (pinnedSkillHash && match.snapshotHash !== pinnedSkillHash) {
      throw new AgoraCoreError(
        'SKILL_SNAPSHOT_TAMPERED',
        409,
        `Skill "${match.manifest.name}@${match.manifest.version}" snapshot hash mismatch on disk`,
      );
    }
    return {
      name: match.manifest.name,
      version: match.manifest.version,
      layer: 'L2',
      snapshotHash: match.snapshotHash,
      skillMarkdown: match.skillMarkdown,
    };
  }
}
