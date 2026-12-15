import { parseSkillSnapshotDir } from './tool-snapshot.js';
import { sharedDescriptor, descriptor, resolveExecutable } from './tool-resolution.js';
import { command } from '../store/command.js';
import { deny, conflict, fail, invalid, fields } from '../support.js';
import { PromotionService, type PromotionOptions, type PromotionReview } from './promotion.js';
import { randomUUID } from 'node:crypto';
import type {
  AgentPrincipal, PermissionMode, SkillManifest, ToolDescriptor, ToolManifest, ToolPermissions,
  ToolRunResult, ToolSelfTestReport,
} from '@agora/protocol';
import { AgoraCoreError, EntityNotFoundError } from '../errors.js';
import type { StoredL1ToolCandidate, StoredToolPromotionProposal } from '../store/state-store.js';
import type { ProjectToolVault } from './l1-tool-vault.js';
import { executeSandboxedTool, runSandboxedToolSelfTest } from './tool-sandbox.js';
import {
  computeDirectorySnapshotHash, computeFileMapDigest, computeTextDigest,
  evaluateToolPermissionIntersection, parseToolSnapshotDir,
} from './tool-snapshot.js';

export interface ToolServiceOptions extends PromotionOptions {
  readonly l1ToolVault: ProjectToolVault;
  readonly toolPromotionPolicy: 'require-approval' | 'auto-approve';
  readonly defaultPermissionMode?: PermissionMode;
  readonly getCallerPermissionMode?: (agentId: string) => PermissionMode | undefined;
  readonly getExecutionRoot?: (agentId: string) => string | null;
}

export interface ActiveToolExecutionRecord {
  readonly executionId: string;
  readonly toolName: string;
  readonly version: string;
  readonly layer: 'L1' | 'L1.5' | 'L2';
  readonly snapshotHash: string;
  readonly callerAgentId: string;
  readonly startedAt: number;
}

/** Project-scoped registration, testing and invocation. PromotionService owns review, escalation and publication. */
export class ToolService extends PromotionService<StoredToolPromotionProposal> {
  private readonly l1ToolVault: ProjectToolVault;
  private readonly defaultPermissionMode: PermissionMode;
  private readonly getCallerPermissionMode?: (agentId: string) => PermissionMode | undefined;
  private readonly getExecutionRoot?: ToolServiceOptions['getExecutionRoot'];
  private readonly activeExecutions = new Map<string, ActiveToolExecutionRecord>();

  constructor(options: ToolServiceOptions) {
    const { store } = options;
    super(options, 'tool', options.toolPromotionPolicy === 'require-approval', {
      get: id => store.getToolPromotionProposal(id),
      byApproval: id => store.getToolPromotionByApprovalId(id),
      list: status => store.listToolPromotionProposals(status),
      update: (id, patch) => store.updateToolPromotionProposal(id, patch),
    });
    this.l1ToolVault = options.l1ToolVault;
    this.defaultPermissionMode = options.defaultPermissionMode ?? 'yolo';
    this.getCallerPermissionMode = options.getCallerPermissionMode;
    this.getExecutionRoot = options.getExecutionRoot;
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

  list(
    caller: AgentPrincipal,
    input: {
      readonly scope?: string;
      readonly name?: string;
      readonly includeUnenabled?: boolean;
    } = {},
  ): ToolDescriptor[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const local = (projectId: string) => this.store.listL1ToolCandidates(projectId, input.name)
      .filter(c => input.includeUnenabled || c.status === 'verified' || verified.role === 'pm').map(descriptor);
    const { scope } = input;
    if (scope?.startsWith('project:')) {
      const project = scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, project, 'read');
      return local(project);
    }
    const commons = this.getCommonsCoordinator();
    const all = !scope || scope === 'all';
    const out = commons && (all || scope === 'global' || scope === 'L2') ? commons.listL2Tools({
      ...(input.name ? { name: input.name } : {}), onlyEnabled: !input.includeUnenabled && verified.role === 'worker',
    }) : [];
    if (all || scope === 'workspace' || scope === 'L1.5')
      out.unshift(...this.store.workspaceAssets('tool', input.name).filter(a => a.status === 'active' || input.includeUnenabled).map(sharedDescriptor));
    if ((all || scope === 'L1') && verified.role !== 'chief' && verified.projectId) out.unshift(...local(verified.projectId));
    return out;
  }

  inspect(
    caller: AgentPrincipal,
    input: { readonly name: string; readonly version?: string; readonly scope?: string },
  ): (ToolDescriptor & { readonly selfTestReport?: ToolSelfTestReport | null }) | null {
    const verified = this.policyGate.assertPrincipalActive(caller);

    const { scope, name, version } = input;
    const local = (id: string) => {
      const candidates = this.store.listL1ToolCandidates(id, name);
      const match = version ? candidates.find(c => c.version === version) : candidates[0];
      return match ? { ...descriptor(match), selfTestReport: match.selfTestReport } : null;
    };
    if (scope?.startsWith('project:')) {
      const id = scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, id, 'read');
      return local(id);
    }
    const all = !scope || scope === 'all';
    if ((all || scope === 'L1') && verified.role !== 'chief' && verified.projectId) {
      const hit = local(verified.projectId);
      if (hit?.enabled || !all) return hit;
    }
    if (all || scope === 'workspace' || scope === 'L1.5') {
      const asset = this.store.workspaceAssets('tool', name, version)[0];
      if (asset) return { ...sharedDescriptor(asset), selfTestReport: asset.selfTestReport };
    }
    const commons = this.getCommonsCoordinator();
    if (commons && (all || scope === 'global' || scope === 'L2')) {
      const l2 = version ? commons.listL2Tools({ name }).find(t => t.version === version)
        : commons.resolveL2Tool(name) ?? commons.listL2Tools({ name })[0];
      if (l2) return l2;
    }
    return !scope && verified.role !== 'chief' && verified.projectId ? local(verified.projectId) : null;
  }

  /** Pin a candidate and run its mandatory test entry by default. */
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
    const { verified, projectId, actorKey } = this.projectMember(caller, 'propose', 'Only project PM/Worker may register L1 tools');

    const { manifest, files } = input;
    const payload = { projectId, manifest, filesDigest: computeFileMapDigest(files), runSelfTest: input.runSelfTest !== false };
    const registered = command(this.store, actorKey, commandId, 'tool.l1.register', payload, () => {
      const snapshot = this.l1ToolVault.registerToolSnapshot({
        projectId, files, manifest: { ...manifest, author: manifest.author ?? verified.agentId },
      });
      const identity = { projectId, toolName: snapshot.manifest.name, version: snapshot.manifest.version };
      const candidate = this.store.upsertL1ToolCandidate({
        ...identity, ...fields(snapshot, 'snapshotHash', 'snapshotDir', 'manifest'),
        status: 'registered', selfTestReport: null, author: verified.agentId,
      });
      this.store.appendEvent('tool.l1_registered', { ...identity, snapshotHash: candidate.snapshotHash, author: verified.agentId });
      return candidate;
    });

    if (registered.replayed) {
      const latest = this.store.getL1ToolCandidate(projectId, input.manifest.name, input.manifest.version) ?? registered.result;
      return { replayed: true, candidate: latest, selfTestReport: latest.selfTestReport };
    }

    if (input.runSelfTest === false) {
      return { replayed: false, candidate: registered.result, selfTestReport: null };
    }

    return { replayed: false, ...await this.testCandidate(registered.result, true) };
  }

  private async testCandidate(candidate: StoredL1ToolCandidate, initial: boolean) {
    const { manifest, snapshotDir, snapshotHash } = candidate;
    const report = await runSandboxedToolSelfTest({ manifest, snapshotDir, expectedSnapshotHash: snapshotHash, now: this.clock.now() });
    const status = !report.passed ? 'test_failed' : !initial && candidate.status === 'verified' ? 'verified' : 'test_passed';
    const save = () => this.store.upsertL1ToolCandidate({
      ...candidate, status, selfTestReport: report, ...(initial ? { reviewedBy: null, reviewNote: null } : {}),
    });
    const updated = initial ? this.store.transaction(() => {
      const next = save();
      this.store.appendEvent('tool.l1_self_tested', {
        ...fields(next, 'projectId', 'toolName', 'version', 'snapshotHash'), ...fields(report, 'passed', 'exitCode', 'durationMs'),
      });
      return next;
    }) : save();
    return { candidate: updated, selfTestReport: report };
  }

  async selfTestL1(
    caller: AgentPrincipal,
    input: { readonly name: string; readonly version: string },
  ): Promise<{ readonly candidate: StoredL1ToolCandidate; readonly selfTestReport: ToolSelfTestReport }> {
    const { projectId } = this.projectMember(caller, 'propose', 'Only project PM/Worker may run L1 tool self-tests');
    const candidate = this.store.getL1ToolCandidate(projectId, input.name, input.version);
    if (!candidate) throw new EntityNotFoundError('L1ToolCandidate', `${input.name}@${input.version}`);

    return this.testCandidate(candidate, false);
  }

  /** Project PM reviews an L1 tool candidate; requires passing self-test matching pinned snapshotHash for `verified`. */
  reviewL1(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly name: string; readonly version: string; readonly verdict: 'verified' | 'rejected'; readonly note?: string },
  ): { readonly replayed: boolean; readonly candidate: StoredL1ToolCandidate } {
    const { verified, projectId, actorKey } = this.projectMember(pm, 'approve', 'Only Project PM may review L1 tools');

    const { replayed, result } = command(this.store, actorKey, commandId, 'tool.l1.review', { projectId, ...input }, () => {
      const candidate = this.store.getL1ToolCandidate(projectId, input.name, input.version);
      if (!candidate) throw new EntityNotFoundError('L1ToolCandidate', `${input.name}@${input.version}`);

      if (input.verdict === 'verified') {
        const liveHash = computeDirectorySnapshotHash(candidate.snapshotDir);
        if (liveHash !== candidate.snapshotHash) conflict('TOOL_SNAPSHOT_TAMPERED',
          `L1 tool "${input.name}@${input.version}" snapshot changed on disk after registration`);
        if (!candidate.selfTestReport?.passed || candidate.selfTestReport.snapshotHash !== candidate.snapshotHash) {
          conflict('TOOL_SELF_TEST_REQUIRED',
            `L1 tool "${input.name}@${input.version}" must pass sandboxed self-test on the pinned snapshot before PM approval`);
        }
      }

      const updated = this.store.upsertL1ToolCandidate({
        ...candidate, status: input.verdict, reviewedBy: verified.agentId, reviewNote: input.note ?? null,
      });
      this.store.appendEvent('tool.l1_reviewed', {
        projectId,
        ...fields(updated, 'toolName', 'version', 'status', 'snapshotHash'),
        reviewedBy: verified.agentId,
      });
      return updated;
    });
    return { replayed, candidate: result };
  }

  /** Project PM nominates a PM-verified L1 tool snapshot for Chief final review & L2 Commons promotion. */
  nominateL2(
    pm: AgentPrincipal,
    commandId: string,
    input: { readonly name: string; readonly version: string },
  ): { readonly replayed: boolean; readonly proposal: StoredToolPromotionProposal } {
    const { verified, projectId, actorKey } = this.projectMember(pm, 'nominate', 'Only a Project PM may nominate L1 tools for L2');

    const { replayed, result } = command(this.store, actorKey, commandId, 'tool.l2.nominate',
      { projectId, ...input }, () => {
      const candidate = this.store.getL1ToolCandidate(projectId, input.name, input.version);
      if (!candidate) throw new EntityNotFoundError('L1ToolCandidate', `${input.name}@${input.version}`);
      if (candidate.status !== 'verified') conflict('L1_TOOL_NOT_VERIFIED',
        `L1 tool "${input.name}@${input.version}" must be PM-verified before L2 nomination (status="${candidate.status}")`);
      const liveHash = computeDirectorySnapshotHash(candidate.snapshotDir);
      if (liveHash !== candidate.snapshotHash)
        conflict('TOOL_SNAPSHOT_TAMPERED', 'L1 tool snapshot hash mismatch on nomination');
      const proposal = this.store.createToolPromotionProposal({
        assetType: 'tool',
        toolName: candidate.toolName,
        version: candidate.version,
        sourceScope: `project:${projectId}`,
        ...fields(candidate, 'snapshotHash', 'snapshotDir', 'manifest', 'selfTestReport'),
        nominatedBy: verified.agentId,
        status: 'pending_chief',
      });
      this.store.appendEvent('tool.l2_nominated', {
        ...fields(proposal, 'proposalId', 'toolName', 'version', 'snapshotHash'),
        nominatedBy: verified.agentId,
      });
      return proposal;
    });
    return { replayed, proposal: result };
  }

  async reviewL2Promotion(chief: AgentPrincipal, commandId: string, input: PromotionReview,
  ): Promise<{
    readonly replayed: boolean;
    readonly proposal: StoredToolPromotionProposal;
    readonly approvalId?: string;
    readonly publishedDir?: string;
    readonly escalatedToHumanBySafetyFloor?: boolean;
  }> {
    return this.review(chief, commandId, input);
  }

  /** Execute a pinned, enabled version under intersected permissions. Audit revocation during a live run. */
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

    const resolved = resolveExecutable(this.store, this.policyGate, commons, verified, input);

    const revoked = () => {
      // Publication rewrites manifest scope, so include the source digest from the approved proposal.
      const published = this.store.listToolPromotionProposals('published').some(p => p.targetScope === 'global' &&
        p.assetType === 'tool' && p.toolName === resolved.name && p.version === resolved.version && p.snapshotHash === resolved.snapshotHash);
      const global = commons?.listL2Tools({ name: resolved.name }).find(t => t.version === resolved.version && (published || t.snapshotHash === resolved.snapshotHash));
      return global?.localPolicyState === 'revoked_global' || global?.localPolicyState === 'revoked_local' ||
        this.store.workspaceAssets('tool', resolved.name, resolved.version).some(a => a.snapshotHash === resolved.snapshotHash && a.status === 'revoked');
    };
    if (revoked()) fail('TOOL_VERSION_REVOKED', 403, 'Tool snapshot revoked');

    // Re-parse manifest from pinned directory & verify against authoritative pinned hash
    // (L1: state.sqlite candidate hash; L2: `~/.agora/local-policy.json` enabled version hash!)
    const parsedSnapshot = parseToolSnapshotDir(resolved.snapshotDir);
    const pinnedPolicyHash =
      resolved.layer === 'L2'
        ? localPolicy?.tools[resolved.name]?.versions[resolved.version]?.snapshotHash
        : undefined;
    const expectedHash = pinnedPolicyHash ?? resolved.snapshotHash;
    if (parsedSnapshot.snapshotHash !== expectedHash) conflict('TOOL_SNAPSHOT_TAMPERED',
      `Tool "${resolved.name}@${resolved.version}" snapshot hash mismatch on disk (expected="${expectedHash}", actual="${parsedSnapshot.snapshotHash}")`);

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
    if (!permCheck.allowed) deny(permCheck.reason ?? 'Tool permission intersection denied');

    const executionId = `texec-${randomUUID().slice(0, 10)}`;
    const activeRec: ActiveToolExecutionRecord = {
      executionId,
      toolName: resolved.name,
      ...fields(resolved, 'version', 'layer', 'snapshotHash'),
      callerAgentId: verified.agentId,
      startedAt: this.clock.now(),
    };
    this.activeExecutions.set(executionId, activeRec);

    const mode = permCheck.effective.filesystem;
    const allowedRoots = mode === 'workspace-write' ? writableRoots : mode === 'read-only'
      ? [executionRoot ?? verified.fileScope.projectRoots[0]!, ...verified.fileScope.sharedReadOnlyDeps] : [];
    const workingDir = allowedRoots[0];

    try {
      const execRes = await executeSandboxedTool({
        manifest: parsedSnapshot.manifest,
        snapshotDir: resolved.snapshotDir, isolate: resolved.layer === 'L1.5',
        expectedSnapshotHash: resolved.snapshotHash,
        effectivePermissions: permCheck.effective,
        allowedRoots,
        ...(workingDir ? { workingDir } : {}),
        input: input.input ?? {},
        onSpawned: (pid) => input.onSpawned?.(executionId, pid),
      });

      // Check whether this pinned version was revoked while this execution was already in flight!
      const audit = {
        executionId, toolName: resolved.name, ...fields(resolved, 'version', 'layer', 'snapshotHash'),
        effectivePermissions: permCheck.effective, ...fields(execRes, 'ok', 'exitCode', 'durationMs'),
        revokedWhileInFlight: revoked(),
      };
      this.store.appendEvent('tool.executed', { ...audit, callerAgentId: verified.agentId });
      return { ...audit, output: execRes.output, stderr: execRes.stderr };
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
    const { verified, projectId, actorKey } = this.projectMember(caller, 'propose', 'Only project PM/Worker may register L1 skills');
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
    const { verified, projectId, actorKey } = this.projectMember(pm, 'nominate', 'Only a Project PM may nominate skills for L2');
    const { replayed, result } = command(this.store, actorKey, commandId, 'skill.l2.nominate',
      { projectId, ...input }, () => {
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
    });
    return { replayed, proposal: result };
  }

  loadSkill(
    caller: AgentPrincipal,
    input: { readonly name: string; readonly version?: string; readonly scope?: string },
  ): {
    readonly name: string;
    readonly version: string;
    readonly layer: 'L1' | 'L1.5' | 'L2';
    readonly snapshotHash: string;
    readonly skillMarkdown: string;
  } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    const any = !input.scope || input.scope === 'all';
    if ((any || input.scope === 'L1') && verified.projectId && input.version) {
      const entry = this.l1ToolVault.readSkillSnapshot(verified.projectId, input.name, input.version);
      if (entry) return { ...fields(entry.manifest, 'name', 'version'), layer: 'L1', snapshotHash: entry.snapshotHash, skillMarkdown: entry.skillMarkdown };
    }
    if (input.scope === 'L1') throw new EntityNotFoundError('L1Skill', input.name);
    if (any || input.scope === 'workspace' || input.scope === 'L1.5') {
      const record = this.store.workspaceAssets('skill', input.name, input.version)[0];
      if (record) {
        if (record.status !== 'active') deny('工作区技能已撤回');
        const snap = parseSkillSnapshotDir(record.snapshotDir);
        if (snap.snapshotHash !== record.snapshotHash) deny('工作区技能快照已变化');
        return { ...fields(record, 'name', 'version', 'snapshotHash'), layer: 'L1.5', skillMarkdown: snap.skillMarkdown };
      }
      if (!any) throw new EntityNotFoundError('WorkspaceSkill', input.name);
    }
    if (input.scope?.startsWith('project:')) {
      const targetProject = input.scope.slice('project:'.length);
      this.policyGate.assertCanAccessProjectL1(verified, targetProject, 'read');
      if (!input.version) invalid('SKILL_VERSION_REQUIRED', 'Explicit version is required when loading an L1 skill');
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
    if (!match.enabled)
      fail('SKILL_NOT_ENABLED_LOCALLY', 403, `Skill "${match.manifest.name}@${match.manifest.version}" is not enabled locally`);
    const pinnedSkillHash = policy?.versions[match.manifest.version]?.snapshotHash;
    if (pinnedSkillHash && match.snapshotHash !== pinnedSkillHash)
      conflict('SKILL_SNAPSHOT_TAMPERED', `Skill "${match.manifest.name}@${match.manifest.version}" snapshot hash mismatch on disk`);
    return {
      name: match.manifest.name,
      version: match.manifest.version,
      layer: 'L2',
      snapshotHash: match.snapshotHash,
      skillMarkdown: match.skillMarkdown,
    };
  }
}
