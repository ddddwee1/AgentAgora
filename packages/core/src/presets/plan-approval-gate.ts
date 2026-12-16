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
}

const PLAN_KEY_PREFIX = 'planGate.byPlan:';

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

export function registerPlanApprovalGate(
  store: WorkspaceStateStore,
  params: Omit<PlanApprovalGateRecord, 'initialApprovalId' | 'usedInitialApprovalId' | 'activeApprovalId' | 'boundVersion'>,
): PlanApprovalGateRecord {
  const gate: PlanApprovalGateRecord = {
    ...params,
    initialApprovalId: `apr-${randomUUID().slice(0, 8)}`,
    usedInitialApprovalId: false,
    activeApprovalId: null,
    boundVersion: null,
  };
  store.setSetting(PLAN_KEY_PREFIX + gate.planTaskId, gate);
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
  };
  store.setSetting(PLAN_KEY_PREFIX + gate.planTaskId, nextGate);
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
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string } {
  const ref = approval.assetRef;
  if (approval.targetKind !== 'asset_promotion' || approval.decisionState !== 'pending' ||
      !ref?.assetId.startsWith('plan-gate:') || !ref.artifactId)
    return {valid:false, reason:'not a pending plan approval'};

  // The approval already identifies the immutable artifact. Follow that link
  // back to the plan instead of maintaining separate approval and request maps.
  const artifact = store.getArtifact(ref.artifactId);
  const gate = artifact && getPlanApprovalGate(store, artifact.taskId);
  const version = gate?.boundVersion;
  if (!gate || !version || gate.activeApprovalId !== approval.approvalId || ref.assetId !== 'plan-gate:' + gate.gateRequestId ||
      (expectedWaveId !== undefined && gate.waveId !== expectedWaveId))
    return {valid:false, reason:'plan approval has been superseded'};

  const dep = store.getDependency(gate.gateRequestId);
  const wg = store.getWaitGroup(gate.waitGroupId);
  const exec = store.getTask(gate.execTaskId);
  if (dep?.stage !== 'requested' || dep.waitGroupId !== gate.waitGroupId || wg?.status !== 'collecting' ||
      wg.taskId !== gate.execTaskId || exec?.status !== 'waiting_dependency' || exec.waveId !== gate.waveId ||
      exec.revision !== wg.taskRevision) return {valid:false, reason:'execution no longer awaits this plan'};

  const plan = store.getTask(gate.planTaskId);
  const latest = store.listArtifacts(gate.planTaskId).at(-1);
  if (plan?.status !== 'succeeded' || plan.waveId !== gate.waveId || plan.revision !== version.revision ||
      !latest || latest.verdict !== 'accepted' || latest.artifactId !== version.artifactId ||
      latest.versionRef !== version.versionRef || ref.artifactId !== version.artifactId ||
      ref.revision !== version.revision || ref.versionRef !== version.versionRef)
    return {valid:false, reason:'accepted plan version changed'};
  const hash = computePlanArtifactHash(plan.taskId, plan.revision, latest);
  if (version.contentHash !== hash || ref.candidateSnapshotHash !== hash || ref.contentHash !== hash)
    return {valid:false, reason:'immutable plan version hash mismatch'};
  return {valid:true};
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
    }

    const resetGate: PlanApprovalGateRecord = {
      ...liveGate,
      waitGroupId: nextWaitGroupId,
      gateRequestId: nextGateRequestId,
      usedInitialApprovalId: true,
      activeApprovalId: null,
      boundVersion: null,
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
