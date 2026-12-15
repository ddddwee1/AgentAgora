import { command } from '../store/command.js';
import { required, deny, conflict } from '../support.js';
import type { AgentPrincipal, ExternalDependencyRecord, ResumeIntent, WaitGroup } from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import type { Clock } from '../clock.js';
import { EntityNotFoundError, RevisionConflictError } from '../errors.js';
import { formatPmDmScope, type PolicyGate } from '../policy/policy-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export interface WaitGroupEvaluationResult {
  readonly waitGroup: WaitGroup;
  readonly adoptedCount: number;
  readonly reachableRemaining: number;
  readonly threshold: number;
  readonly resumeIntent?: ResumeIntent;
  readonly supersededTaskIds: readonly string[];
}

function satisfiesVersionConstraint(revision: number, constraint?: string | null): boolean {
  if (!constraint || !constraint.trim()) return true;
  const trimmed = constraint.trim();
  const gte = trimmed.match(/^>=\s*v?(\d+)$/i);
  if (gte) return revision >= Number(gte[1]);
  const eq = trimmed.match(/^(?:==?|v)?(\d+)$/i);
  if (eq) return revision === Number(eq[1]);
  return true;
}

export abstract class ExternalDependencies {
  protected constructor(protected readonly store: WorkspaceStateStore, protected readonly policyGate: PolicyGate,
    protected readonly clock: Clock) {}

  abstract evaluateWaitGroup(waitGroupId: string): WaitGroupEvaluationResult;

  /** Only sanitized project-level metadata crosses the PM channel. Never expose the internal worker or task. */
  createExternalDependencyRequest(
    pm1: AgentPrincipal,
    commandId: string,
    input: {
      readonly internalRequestId?: string;
      readonly toProjectId: string;
      readonly toPmId: string;
      readonly contractId: string;
      readonly versionConstraint?: string | null;
      readonly summary: string;
      readonly metadata?: Record<string, unknown>;
      readonly deadlineMs?: number | null;
    },
  ): { readonly replayed: boolean; readonly externalDependency: ExternalDependencyRecord } {
    const verified = this.policyGate.assertPrincipalActive(pm1);
    if (verified.role !== 'pm' || !verified.projectId)
      deny('Only a project PM can create cross-project external dependency requests');
    this.policyGate.assertSanitizedExternalDependencyPayload(input.summary, input.metadata);

    const dmScope = formatPmDmScope(verified.projectId, input.toProjectId);
    this.policyGate.assertCanSendMessage(verified, dmScope, input.toPmId);

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'dependency.create_external', input, () => {
      const deadlineAt =
        input.deadlineMs != null ? this.clock.now() + input.deadlineMs : null;
      const ext = this.store.createExternalDependency({
        internalRequestId: input.internalRequestId ?? null,
        fromProjectId: verified.projectId!,
        toProjectId: input.toProjectId,
        fromPmId: verified.agentId,
        toPmId: input.toPmId,
        contractId: input.contractId,
        versionConstraint: input.versionConstraint ?? null,
        summary: input.summary,
        deadlineAt,
      });

      if (input.internalRequestId) {
        const internalDep = this.store.getDependency(input.internalRequestId);
        if (internalDep) {
          this.store.updateDependency(internalDep.requestId, { externalRequestId: ext.externalRequestId });
        }
      }

      this.store.appendChannelMessage({
        scopeId: dmScope,
        fromActor: actorKey,
        toActor: formatAgentActorKey(input.toPmId),
        body: `[EXT:${ext.externalRequestId}] Request contract "${input.contractId}" (${input.versionConstraint ?? 'any'}): ${input.summary}`,
        metadata: { externalRequestId: ext.externalRequestId, contractId: input.contractId, stage: 'requested' },
      });

      return ext;
    });

    return { replayed, externalDependency: result };
  }

  /** An offer is visible to the requester but cannot satisfy its internal wait group. */
  offerExternalDependency(
    pm2: AgentPrincipal,
    commandId: string,
    input: {
      readonly externalRequestId: string;
      readonly contractId: string;
      readonly offeredRevision: number;
      readonly offeredPayload?: string;
    },
  ): { readonly replayed: boolean; readonly externalDependency: ExternalDependencyRecord } {
    const verified = this.policyGate.assertPrincipalActive(pm2);
    if (verified.role !== 'pm' || !verified.projectId) deny('Only a PM can offer an external dependency reply');

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'dependency.offer_external', input, () => {
      const ext = required(this.store.getExternalDependency(input.externalRequestId), 'ExternalDependency', input.externalRequestId);
      if (ext.toPmId !== verified.agentId)
        deny(`PM "${verified.agentId}" is not the target handler "${ext.toPmId}" of "${ext.externalRequestId}"`);

      if (ext.contractId !== input.contractId) conflict('CONTRACT_MISMATCH',
        `External dependency "${ext.externalRequestId}" expects contract "${ext.contractId}", not "${input.contractId}"`);

      const contract = this.store.getContract(input.contractId, input.offeredRevision);
      if (!contract) {
        throw new EntityNotFoundError('Contract', `${input.contractId}@rev${input.offeredRevision}`);
      }

      // Reject re-offering any previously rejected revision (never overwrite a newer valid offer!)
      if (ext.rejectedRevisions.includes(input.offeredRevision)) conflict('OFFER_REVISION_REJECTED',
        `Cannot offer "${input.contractId}@rev${input.offeredRevision}": revision ${input.offeredRevision} was already rejected for "${ext.externalRequestId}"`);

      // If PM1 already adopted this external dependency, reject any differing stale/downgrade offer!
      if (ext.stage === 'adopted') {
        if (ext.offeredRevision != null && input.offeredRevision !== ext.offeredRevision) conflict('CONTRACT_REVISION_CONFLICT',
          `Cannot re-offer revision ${input.offeredRevision} for "${ext.externalRequestId}": revision ${ext.offeredRevision} is already adopted`);
        return ext;
      }

      // Prevent stale older re-offer from downgrading a newer active offer revision!
      if (
        ext.stage === 'offered' &&
        ext.offeredRevision != null &&
        input.offeredRevision < ext.offeredRevision
      ) {
        conflict('STALE_OFFER_REVISION',
          `Cannot downgrade offer for "${ext.externalRequestId}" from revision ${ext.offeredRevision} to ${input.offeredRevision}`);
      }

      const updated = this.store.updateExternalDependency(ext.externalRequestId, {
        offeredRevision: input.offeredRevision,
        offeredPayload: input.offeredPayload ?? contract.schemaPayload,
        stage: 'offered',
      });

      // Record offeredRevision for visibility ONLY — NEVER mark internal dependency adopted or evaluate WaitGroup!
      if (ext.internalRequestId) {
        const internalDep = this.store.getDependency(ext.internalRequestId);
        if (internalDep && internalDep.stage !== 'adopted') {
          this.store.updateDependency(internalDep.requestId, { offeredRevision: input.offeredRevision });
          this.store.upsertTaskContractAdoption({
            taskId: internalDep.requesterTaskId,
            contractId: input.contractId,
            offeredRevision: input.offeredRevision,
          });
        }
      }

      const dmScope = formatPmDmScope(ext.fromProjectId, ext.toProjectId);
      this.store.appendChannelMessage({
        scopeId: dmScope,
        fromActor: actorKey,
        toActor: formatAgentActorKey(ext.fromPmId),
        body: `[EXT:${ext.externalRequestId}] Offered contract "${input.contractId}@rev${input.offeredRevision}"`,
        metadata: {
          externalRequestId: ext.externalRequestId,
          contractId: input.contractId,
          offeredRevision: input.offeredRevision,
          stage: 'offered',
        },
      });

      return updated;
    });

    return { replayed, externalDependency: result };
  }

  /** Remember rejected revisions so they cannot become active again. */
  rejectExternalOffer(
    pm1: AgentPrincipal,
    commandId: string,
    input: { readonly externalRequestId: string; readonly reason: string },
  ): { readonly replayed: boolean; readonly externalDependency: ExternalDependencyRecord } {
    const verified = this.policyGate.assertPrincipalActive(pm1);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'dependency.reject_external', input, () => {
      const ext = required(this.store.getExternalDependency(input.externalRequestId), 'ExternalDependency', input.externalRequestId);
      if (ext.fromPmId !== verified.agentId)
        deny(`Only requester PM "${ext.fromPmId}" can reject offer on "${ext.externalRequestId}"`);
      if (ext.stage === 'adopted') {
        return ext;
      }
      const updated = this.store.updateExternalDependency(ext.externalRequestId, {
        stage: 'rejected',
        ...(ext.offeredRevision != null
          ? { addRejectedRevision: ext.offeredRevision }
          : {}),
      });
      const dmScope = formatPmDmScope(ext.fromProjectId, ext.toProjectId);
      this.store.appendChannelMessage({
        scopeId: dmScope,
        fromActor: actorKey,
        toActor: formatAgentActorKey(ext.toPmId),
        body: `[EXT:${ext.externalRequestId}] Rejected offered revision: ${input.reason}`,
        metadata: { externalRequestId: ext.externalRequestId, stage: 'rejected', reason: input.reason },
      });
      return updated;
    });
    return { replayed, externalDependency: result };
  }

  /** Check both version constraints and the current offer before atomically updating the board, adoption and group. */
  adoptExternalDependency(
    pm1: AgentPrincipal,
    commandId: string,
    input: {
      readonly externalRequestId: string;
      readonly internalRequestId: string;
      readonly contractId: string;
      readonly adoptedRevision: number;
      readonly boardItemId?: string;
      readonly expectedBoardRevision?: number;
    },
  ): {
    readonly replayed: boolean;
    readonly adoptedRevision: number;
    readonly evaluation: WaitGroupEvaluationResult;
  } {
    const verified = this.policyGate.assertPrincipalActive(pm1);
    if (verified.role !== 'pm' || !verified.projectId)
      deny('Only a PM can formally adopt an external contract into a project');

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'dependency.adopt_external', input, () => {
      const ext = required(this.store.getExternalDependency(input.externalRequestId), 'ExternalDependency', input.externalRequestId);
      if (ext.fromPmId !== verified.agentId)
        deny(`Only requester PM "${ext.fromPmId}" can adopt "${ext.externalRequestId}"`);

      const internalDep = required(this.store.getDependency(input.internalRequestId), 'Dependency', input.internalRequestId);

      if (ext.internalRequestId && ext.internalRequestId !== internalDep.requestId) conflict('DEPENDENCY_MISMATCH',
        `External request "${ext.externalRequestId}" is bound to internal request "${ext.internalRequestId}", not "${internalDep.requestId}"`);
      if (ext.contractId !== input.contractId || (internalDep.contractId && internalDep.contractId !== input.contractId)) {
        conflict('CONTRACT_MISMATCH', `Contract "${input.contractId}" does not match request contract "${ext.contractId}"`);
      }

      const contract = this.store.getContract(input.contractId, input.adoptedRevision);
      if (!contract) {
        throw new EntityNotFoundError('Contract', `${input.contractId}@rev${input.adoptedRevision}`);
      }

      for (const [source, constraint] of [['internal', internalDep.versionConstraint], ['external', ext.versionConstraint]] as const) {
        if (!satisfiesVersionConstraint(input.adoptedRevision, constraint)) conflict('CONTRACT_VERSION_MISMATCH',
          `Contract "${input.contractId}@rev${input.adoptedRevision}" does not satisfy ${source} constraint "${constraint}"`);
      }

      // Anti-downgrade & duplicate-confirmation guard:
      // If already adopted, matching revision is idempotent no-op; any different/stale revision is rejected 409!
      const existingAdoption = this.store.getTaskContractAdoption(internalDep.requesterTaskId, input.contractId);
      if (
        internalDep.stage === 'adopted' &&
        existingAdoption?.adoptedContractRevision != null
      ) {
        if (existingAdoption.adoptedContractRevision !== input.adoptedRevision) conflict('CONTRACT_REVISION_CONFLICT',
          `Cannot adopt "${input.contractId}@rev${input.adoptedRevision}": revision ${existingAdoption.adoptedContractRevision} is already adopted`);
        const evalRes = this.evaluateWaitGroup(internalDep.waitGroupId);
        return {
          adoptedRevision: existingAdoption.adoptedContractRevision,
          evaluation: evalRes,
        };
      }

      // Reject previously rejected revisions or non-active / superseded offers before writing anything!
      if (ext.rejectedRevisions.includes(input.adoptedRevision)) conflict('OFFER_REVISION_REJECTED',
        `Contract "${input.contractId}@rev${input.adoptedRevision}" was previously rejected for "${ext.externalRequestId}"`);
      if (ext.stage !== 'offered') conflict('EXTERNAL_OFFER_NOT_ACTIVE',
        `External request "${ext.externalRequestId}" has no active offer (stage="${ext.stage}")`);
      if (ext.offeredRevision !== input.adoptedRevision) conflict('STALE_OFFER_REVISION',
        `Cannot adopt revision ${input.adoptedRevision}: current offered revision for "${ext.externalRequestId}" is ${ext.offeredRevision}`);

      // Write into project A's isolated board
      const boardScope = `project:${verified.projectId}`;
      const boardRes = this.store.upsertBoardItem({
        scopeId: boardScope,
        itemId: input.boardItemId ?? `contract:${input.contractId}`,
        content: {
          contractId: input.contractId,
          adoptedRevision: input.adoptedRevision,
          schemaPayload: contract.schemaPayload,
          adoptedBy: verified.agentId,
        },
        ...(input.expectedBoardRevision !== undefined ? { expectedRevision: input.expectedBoardRevision } : {}),
        updatedBy: actorKey,
      });
      if (!boardRes.ok) {
        throw new RevisionConflictError(
          `board:${boardScope}:${input.boardItemId ?? `contract:${input.contractId}`}`,
          input.expectedBoardRevision!,
          boardRes.actualRevision,
        );
      }

      this.store.upsertTaskContractAdoption({
        taskId: internalDep.requesterTaskId,
        contractId: input.contractId,
        adoptedContractRevision: input.adoptedRevision,
      });

      this.store.updateExternalDependency(ext.externalRequestId, { stage: 'adopted' });
      this.store.updateDependency(internalDep.requestId, {
        stage: 'adopted',
        adoptedContractRevision: input.adoptedRevision,
      });

      this.store.appendChannelMessage({
        scopeId: boardScope,
        fromActor: actorKey,
        toActor: formatAgentActorKey(internalDep.requesterAgentId),
        body: `Adopted contract "${input.contractId}@rev${input.adoptedRevision}" for request "${internalDep.requestId}".`,
        metadata: {
          internalRequestId: internalDep.requestId,
          contractId: input.contractId,
          adoptedRevision: input.adoptedRevision,
          stage: 'adopted',
        },
      });

      const evaluation = this.evaluateWaitGroup(internalDep.waitGroupId);
      return { adoptedRevision: input.adoptedRevision, evaluation };
    });

    return { replayed, ...result };
  }

}
