import { createHash, randomUUID } from 'node:crypto';
import type { ApprovalRecord, Artifact, Attempt } from '@agora/protocol';
import type { ApprovalHub } from '../approvals/approval-hub.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';

export interface PlanGateVersionBinding {
  readonly artifactId: string;
  readonly revision: number;
  readonly versionRef: string;
  readonly contentHash: string;
}

export interface PlanApprovalGateRecord {
  readonly planTaskId: string;
  readonly execTaskId: string;
  readonly plannerAgentId: string;
  readonly handlerAgentId: string;
  readonly waveId: string;
  readonly projectId: string;
  readonly goal: string;
  readonly waitGroupId: string;
  readonly gateRequestId: string;
  readonly initialApprovalId: string;
  readonly usedInitialApprovalId: boolean;
  readonly activeApprovalId: string | null;
  readonly boundVersion: PlanGateVersionBinding | null;
  readonly status: 'awaiting_plan_acceptance' | 'pending_human_approval' | 'approved' | 'rejected';
}

export interface PlanGateApprovalBinding {
  readonly approvalId: string;
  readonly planTaskId: string;
  readonly execTaskId: string;
  readonly gateRequestId: string;
  readonly waitGroupId: string;
  readonly version: PlanGateVersionBinding;
  readonly invalidatedAt?: number;
  readonly invalidatedReason?: string;
}

const PLAN_KEY_PREFIX = 'planGate.byPlan:';
const REQ_KEY_PREFIX = 'planGate.byReq:';
const APR_KEY_PREFIX = 'planGate.byApproval:';

export function computePlanArtifactHash(
  taskId: string,
  revision: number,
  artifact: Pick<Artifact, 'artifactId' | 'kind' | 'versionRef' | 'evidence' | 'checksPassed'>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        taskId,
        artifactId: artifact.artifactId,
        revision,
        kind: artifact.kind,
        versionRef: artifact.versionRef,
        evidence: artifact.evidence ?? null,
        checksPassed: artifact.checksPassed,
      }),
    )
    .digest('hex');
}

export function getPlanApprovalGate(store: WorkspaceStateStore, planTaskId: string): PlanApprovalGateRecord | null {
  return store.getSetting<PlanApprovalGateRecord>(PLAN_KEY_PREFIX + planTaskId) ?? null;
}

export function getPlanGateApprovalBinding(
  store: WorkspaceStateStore,
  approvalId: string,
): PlanGateApprovalBinding | null {
  return store.getSetting<PlanGateApprovalBinding>(APR_KEY_PREFIX + approvalId) ?? null;
}

/**
 * Registers a deferred /plan-exec human approval gate without creating any approval ticket yet.
 * The ticket is activated ONLY after the plan task artifact passes independent acceptance.
 */
export function registerPlanApprovalGate(
  store: WorkspaceStateStore,
  params: {
    readonly planTaskId: string;
    readonly execTaskId: string;
    readonly plannerAgentId: string;
    readonly handlerAgentId: string;
    readonly waveId: string;
    readonly projectId: string;
    readonly goal: string;
    readonly waitGroupId: string;
    readonly gateRequestId: string;
  },
): PlanApprovalGateRecord {
  const gate: PlanApprovalGateRecord = {
    ...params,
    initialApprovalId: `apr-${randomUUID().slice(0, 8)}`,
    usedInitialApprovalId: false,
    activeApprovalId: null,
    boundVersion: null,
    status: 'awaiting_plan_acceptance',
  };
  store.setSetting(PLAN_KEY_PREFIX + gate.planTaskId, gate);
  store.setSetting(REQ_KEY_PREFIX + gate.gateRequestId, { planTaskId: gate.planTaskId });
  return gate;
}

/**
 * Activates a fixed-version human plan approval ticket ONLY after independent acceptance of `planTask`.
 * Binds the immutable tuple `(artifactId, revision, versionRef, contentHash)`.
 */
export function activatePlanApprovalGate(
  store: WorkspaceStateStore,
  approvalHub: ApprovalHub,
  planTask: StoredTask,
  artifact: Artifact,
  producingAttempt: Attempt,
): ApprovalRecord | null {
  const gate = getPlanApprovalGate(store, planTask.taskId);
  if (!gate) return null;

  const dep = store.getDependency(gate.gateRequestId);
  const wg = store.getWaitGroup(gate.waitGroupId);
  if (!dep || dep.stage !== 'requested' || !wg || wg.status !== 'collecting') {
    return null;
  }

  // If a prior active approval somehow still existed, expire it before activating the new version.
  if (gate.activeApprovalId) {
    store.decideApprovalAtomic(gate.activeApprovalId, 'expired', 'deny', null);
    const prevBinding = getPlanGateApprovalBinding(store, gate.activeApprovalId);
    if (prevBinding) {
      store.setSetting(APR_KEY_PREFIX + gate.activeApprovalId, {
        ...prevBinding,
        invalidatedAt: Date.now(),
        invalidatedReason: 'superseded_by_new_plan_acceptance',
      });
    }
  }

  const contentHash = computePlanArtifactHash(planTask.taskId, producingAttempt.taskRevision, artifact);
  const version: PlanGateVersionBinding = {
    artifactId: artifact.artifactId,
    revision: producingAttempt.taskRevision,
    versionRef: artifact.versionRef,
    contentHash,
  };
  const approvalId = !gate.usedInitialApprovalId ? gate.initialApprovalId : `apr-${randomUUID().slice(0, 8)}`;

  const approval = approvalHub.recordAssetPromotionApproval({
    approvalId,
    assetRef: {
      assetType: 'knowledge',
      assetId: 'plan-gate:' + gate.gateRequestId,
      candidateSnapshotHash: contentHash,
      targetScope: 'project:' + gate.projectId,
      artifactId: version.artifactId,
      revision: version.revision,
      versionRef: version.versionRef,
      contentHash,
    },
    summary: `Approve /plan-exec execution gate for "${gate.goal}" (wave=${gate.waveId}, planTask=${gate.planTaskId}, rev=${version.revision}, artifact=${version.artifactId}, versionRef=${version.versionRef}, hash=${contentHash.slice(0, 12)}, execTask=${gate.execTaskId})`,
  });

  const nextGate: PlanApprovalGateRecord = {
    ...gate,
    usedInitialApprovalId: true,
    activeApprovalId: approval.approvalId,
    boundVersion: version,
    status: 'pending_human_approval',
  };
  const binding: PlanGateApprovalBinding = {
    approvalId: approval.approvalId,
    planTaskId: gate.planTaskId,
    execTaskId: gate.execTaskId,
    gateRequestId: gate.gateRequestId,
    waitGroupId: gate.waitGroupId,
    version,
  };
  store.setSetting(PLAN_KEY_PREFIX + gate.planTaskId, nextGate);
  store.setSetting(APR_KEY_PREFIX + approval.approvalId, binding);
  store.appendEvent('plan_gate.activated', {
    waveId: gate.waveId,
    planTaskId: gate.planTaskId,
    execTaskId: gate.execTaskId,
    approvalId: approval.approvalId,
    gateRequestId: gate.gateRequestId,
    ...version,
  });
  return approval;
}

/**
 * Verifies that a pending `plan-gate:*` approval matches the active gate and the plan task's
 * current independently accepted immutable `(artifactId, revision, versionRef, contentHash)`.
 */
export function verifyPlanGateApproval(
  store: WorkspaceStateStore,
  approval: ApprovalRecord,
  expectedWaveId?: string,
):
  | { readonly valid: true; readonly gate: PlanApprovalGateRecord; readonly binding: PlanGateApprovalBinding }
  | { readonly valid: false; readonly reason: string } {
  if (approval.targetKind !== 'asset_promotion' || !approval.assetRef?.assetId.startsWith('plan-gate:')) {
    return { valid: false, reason: 'not a plan-gate approval' };
  }
  const reqId = approval.assetRef.assetId.slice('plan-gate:'.length);
  const binding = getPlanGateApprovalBinding(store, approval.approvalId);
  if (!binding || binding.invalidatedAt) {
    return { valid: false, reason: 'missing or invalidated plan-gate approval binding' };
  }
  const reqMap = store.getSetting<{ planTaskId: string }>(REQ_KEY_PREFIX + reqId);
  if (!reqMap || reqMap.planTaskId !== binding.planTaskId || binding.gateRequestId !== reqId) {
    return { valid: false, reason: 'plan-gate request reference mismatch' };
  }
  const gate = getPlanApprovalGate(store, binding.planTaskId);
  if (!gate || gate.activeApprovalId !== approval.approvalId || gate.gateRequestId !== reqId || !gate.boundVersion) {
    return { valid: false, reason: 'approval ticket is superseded by a newer plan gate' };
  }
  if (gate.status !== 'pending_human_approval') {
    return { valid: false, reason: `plan gate is in status "${gate.status}"` };
  }
  const dep = store.getDependency(reqId);
  if (!dep || dep.stage !== 'requested') {
    return { valid: false, reason: 'plan-gate dependency is no longer open' };
  }
  const wg = store.getWaitGroup(gate.waitGroupId);
  if (!wg || wg.status !== 'collecting') {
    return { valid: false, reason: 'plan-gate wait group is no longer collecting' };
  }
  const execTask = store.getTask(gate.execTaskId);
  if (!execTask || execTask.status !== 'waiting_dependency') {
    return { valid: false, reason: 'execution task is not awaiting plan gate' };
  }
  if (expectedWaveId !== undefined && execTask.waveId !== expectedWaveId) {
    return { valid: false, reason: 'plan gate belongs to a different wave' };
  }
  const planTask = store.getTask(gate.planTaskId);
  if (!planTask || planTask.status !== 'succeeded' || planTask.revision !== binding.version.revision) {
    return { valid: false, reason: 'plan task revision or acceptance state changed' };
  }
  const latestArtifact = store.listArtifacts(gate.planTaskId).at(-1);
  if (
    !latestArtifact ||
    latestArtifact.verdict !== 'accepted' ||
    latestArtifact.artifactId !== binding.version.artifactId ||
    latestArtifact.versionRef !== binding.version.versionRef
  ) {
    return { valid: false, reason: 'plan task latest accepted artifact does not match ticket binding' };
  }
  const expectedHash = computePlanArtifactHash(planTask.taskId, binding.version.revision, latestArtifact);
  if (
    expectedHash === planTask.taskId ||
    expectedHash !== binding.version.contentHash ||
    expectedHash !== gate.boundVersion.contentHash ||
    approval.assetRef.candidateSnapshotHash !== expectedHash ||
    approval.assetRef.artifactId !== binding.version.artifactId ||
    approval.assetRef.revision !== binding.version.revision ||
    approval.assetRef.versionRef !== binding.version.versionRef ||
    approval.assetRef.contentHash !== expectedHash
  ) {
    return { valid: false, reason: 'immutable plan version hash mismatch' };
  }
  return { valid: true, gate, binding };
}

export function recordPlanGateDecision(
  store: WorkspaceStateStore,
  approvalId: string,
  outcome: 'approved' | 'rejected',
): void {
  const binding = getPlanGateApprovalBinding(store, approvalId);
  if (!binding) return;
  const gate = getPlanApprovalGate(store, binding.planTaskId);
  if (!gate || gate.activeApprovalId !== approvalId) return;
  store.setSetting(PLAN_KEY_PREFIX + gate.planTaskId, {
    ...gate,
    status: outcome,
  });
}

/**
 * Invalidates any previously activated plan approval ticket and queued `resume_intents`
 * when a /plan-exec plan task is revised, and re-arms the execution gate for the new revision.
 */
export function invalidatePlanApprovalGateOnPlanRevision(
  store: WorkspaceStateStore,
  planTaskId: string,
  reason: string,
): boolean {
  const gate = getPlanApprovalGate(store, planTaskId);
  if (!gate || (!gate.activeApprovalId && !gate.boundVersion)) {
    return false;
  }

  return store.transaction(() => {
    const liveGate = getPlanApprovalGate(store, planTaskId);
    if (!liveGate || (!liveGate.activeApprovalId && !liveGate.boundVersion)) {
      return false;
    }

    const invalidatedApprovalId = liveGate.activeApprovalId;
    if (invalidatedApprovalId) {
      store.decideApprovalAtomic(invalidatedApprovalId, 'expired', 'deny', null);
      const prevBinding = getPlanGateApprovalBinding(store, invalidatedApprovalId);
      if (prevBinding && !prevBinding.invalidatedAt) {
        store.setSetting(APR_KEY_PREFIX + invalidatedApprovalId, {
          ...prevBinding,
          invalidatedAt: Date.now(),
          invalidatedReason: reason,
        });
      }
    }

    // Cancel all queued resume_intents for the gated execution task so stale approval cannot fire execution.
    for (const ri of store.listResumeIntents('queued')) {
      if (ri.taskId === liveGate.execTaskId) {
        store.cancelResumeIntent(ri.intentId);
      }
    }

    // Cancel previous WaitGroup and any still-open dependencies cleanly.
    const oldWg = store.getWaitGroup(liveGate.waitGroupId);
    if (oldWg && oldWg.status === 'collecting') {
      store.updateWaitGroup(oldWg.waitGroupId, { status: 'cancelled', unreachableReason: 'cancelled' });
    }
    for (const dep of store.listDependencies({ waitGroupId: liveGate.waitGroupId })) {
      if (dep.stage === 'requested' || dep.stage === 'offered') {
        store.updateDependency(dep.requestId, { stage: 'cancelled' });
      }
    }

    const execTask = store.getTask(liveGate.execTaskId);
    let nextWaitGroupId = liveGate.waitGroupId;
    let nextGateRequestId = liveGate.gateRequestId;

    // Re-arm execution task gate if execution has not yet started or settled.
    if (
      execTask &&
      !['running', 'succeeded', 'cancelled'].includes(execTask.status) &&
      store.listAttempts(execTask.taskId).length === 0
    ) {
      const updatedExec = store.updateTask(execTask.taskId, {
        status: 'waiting_dependency',
        bumpRevision: true,
      });
      const originTurnId = `preset-planexec-rev-${randomUUID().slice(0, 8)}`;
      const newWg = store.createWaitGroup({
        taskId: updatedExec.taskId,
        taskRevision: updatedExec.revision,
        originTurnId,
        originTurnEnded: true,
        quorum: { mode: 'all', threshold: 2 },
        deadlineAt: null,
      });
      store.createDependency({
        waitGroupId: newWg.waitGroupId,
        requesterTaskId: updatedExec.taskId,
        requesterAgentId: liveGate.handlerAgentId,
        handlerAgentId: liveGate.plannerAgentId,
        targetTaskId: liveGate.planTaskId,
        summary: `Await accepted plan from ${liveGate.planTaskId} before executing`,
        deadlineAt: null,
      });
      const newGateDep = store.createDependency({
        waitGroupId: newWg.waitGroupId,
        requesterTaskId: updatedExec.taskId,
        requesterAgentId: liveGate.handlerAgentId,
        handlerAgentId: liveGate.handlerAgentId,
        contractId: 'human-plan-approval',
        summary: 'Human plan approval gate for ' + liveGate.planTaskId,
        deadlineAt: null,
      });
      nextWaitGroupId = newWg.waitGroupId;
      nextGateRequestId = newGateDep.requestId;
      store.setSetting(REQ_KEY_PREFIX + nextGateRequestId, { planTaskId: liveGate.planTaskId });
    }

    const resetGate: PlanApprovalGateRecord = {
      ...liveGate,
      waitGroupId: nextWaitGroupId,
      gateRequestId: nextGateRequestId,
      usedInitialApprovalId: true,
      activeApprovalId: null,
      boundVersion: null,
      status: 'awaiting_plan_acceptance',
    };
    store.setSetting(PLAN_KEY_PREFIX + liveGate.planTaskId, resetGate);
    store.appendEvent('plan_gate.invalidated', {
      waveId: liveGate.waveId,
      planTaskId: liveGate.planTaskId,
      execTaskId: liveGate.execTaskId,
      invalidatedApprovalId,
      previousRequestId: liveGate.gateRequestId,
      nextRequestId: nextGateRequestId,
      reason,
    });
    return true;
  });
}
