import type {
  ActorKey,
  AgentPrincipal,
  DependencyStage,
  ExternalDependencyRecord,
  ResumeIntent,
  TaskStatus,
  WaitGroup,
} from '@agora/protocol';
import { formatAgentActorKey } from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import {
  AgoraCoreError,
  EntityNotFoundError,
  PolicyForbiddenError,
  RevisionConflictError,
} from '../errors.js';
import { formatPmDmScope, type PolicyGate } from '../policy/policy-gate.js';
import type { StoredDependency, WorkspaceStateStore } from '../store/state-store.js';

export interface WaitGroupEvaluationResult {
  readonly waitGroup: WaitGroup;
  readonly adoptedCount: number;
  readonly reachableRemaining: number;
  readonly threshold: number;
  readonly resumeIntent?: ResumeIntent;
  readonly supersededTaskIds: readonly string[];
}

export interface InternalDependencyRequestItem {
  readonly handlerAgentId: string;
  readonly targetTaskId?: string | null;
  readonly contractId?: string | null;
  readonly versionConstraint?: string | null;
  readonly summary?: string;
}

const TERMINAL_FAILED_TASK_STATUSES = new Set<TaskStatus>([
  'failed',
  'timed_out',
  'budget_exhausted',
  'cancelled',
  'superseded_by_quorum',
]);

function satisfiesVersionConstraint(revision: number, constraint?: string | null): boolean {
  if (!constraint || !constraint.trim()) return true;
  const trimmed = constraint.trim();
  const gte = trimmed.match(/^>=\s*v?(\d+)$/i);
  if (gte) return revision >= Number(gte[1]);
  const eq = trimmed.match(/^(?:==?|v)?(\d+)$/i);
  if (eq) return revision === Number(eq[1]);
  return true;
}

/**
 * WaitGroupEngine — Implements Rev 2.2 / Rev 2.3 Rules A1, A2, and B:
 *  - Rule A1: 5 unified evaluation triggers + pause-frozen deadline clocks + UNIQUE(taskId, waitGroupId) resume_intent
 *  - Rule A2: S/R/K reachability with fixed-point true deadlock detection (no false deadlock on branch failure or OR-bypass cycles)
 *  - Rule B: Strictly separates PM2 `stage="offered"` (in pm-dm, NEVER counted by W1) from PM1 `stage="adopted"` (atomic board+contract+WaitGroup commit)
 */
export class WaitGroupEngine {
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly clock: Clock;
  private readonly maxPendingWaitGroups: number;

  constructor(params: {
    readonly store: WorkspaceStateStore;
    readonly policyGate: PolicyGate;
    readonly clock?: Clock;
    readonly maxPendingWaitGroups?: number;
  }) {
    this.store = params.store;
    this.policyGate = params.policyGate;
    this.clock = params.clock ?? SystemClock;
    this.maxPendingWaitGroups = params.maxPendingWaitGroups ?? 64;
  }

  /**
   * Worker/PM creates an internal WaitGroup + 1..N dependency requests in ONE atomic idempotent transaction.
   * Enforces max 1 active top-level blocking WaitGroup per (taskId, taskRevision, originTurnId).
   */
  requestInternalDependencies(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly taskId: string;
      readonly originTurnId: string;
      readonly quorum: WaitGroup['quorum'];
      readonly deadlineMs?: number | null;
      readonly partialPolicy?: 'fail' | 'use_partial';
      readonly items: readonly InternalDependencyRequestItem[];
    },
  ): { readonly replayed: boolean; readonly waitGroup: WaitGroup; readonly dependencies: StoredDependency[] } {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (input.items.length === 0) {
      throw new AgoraCoreError('INVALID_ARGUMENT', 400, 'WaitGroup must contain at least one dependency item');
    }
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'waitgroup.request_internal',
      payload: input,
      handler: () => {
        const task = this.store.getTask(input.taskId);
        if (!task) throw new EntityNotFoundError('Task', input.taskId);
        if (verified.role === 'worker' && task.projectId !== verified.projectId) {
          throw new PolicyForbiddenError(
            `Worker "${verified.agentId}" cannot register dependencies for task "${input.taskId}" in project "${task.projectId}"`,
          );
        }

        // Enforce maxPendingWaitGroups limit
        const openCount = this.store.listWaitGroups({ status: 'collecting' }).length;
        if (openCount >= this.maxPendingWaitGroups) {
          throw new AgoraCoreError(
            'MAX_WAIT_GROUPS_EXCEEDED',
            429,
            `Pending WaitGroup limit reached (${openCount}/${this.maxPendingWaitGroups})`,
          );
        }

        // v1 invariant: at most 1 active top-level blocking WaitGroup per (taskId, taskRevision, originTurnId)
        const existingSameTurn = this.store
          .listWaitGroups({ taskId: task.taskId, originTurnId: input.originTurnId })
          .find((wg) => wg.taskRevision === task.revision && wg.status === 'collecting');
        if (existingSameTurn) {
          throw new AgoraCoreError(
            'DUPLICATE_TURN_WAIT_GROUP',
            409,
            `Task "${task.taskId}" (rev=${task.revision}, turn=${input.originTurnId}) already has an active WaitGroup "${existingSameTurn.waitGroupId}"`,
          );
        }

        // Validate worker can only address own project's PM or same-project worker
        for (const item of input.items) {
          const handler = this.store.getPrincipal(item.handlerAgentId);
          if (!handler || !handler.active) {
            throw new PolicyForbiddenError(`Unknown or inactive handler "${item.handlerAgentId}"`);
          }
          if (verified.role === 'worker' && handler.projectId !== verified.projectId) {
            throw new PolicyForbiddenError(
              `Worker "${verified.agentId}" cannot register dependency directly with cross-project agent "${item.handlerAgentId}"`,
            );
          }
        }

        const deadlineAt =
          input.deadlineMs !== undefined && input.deadlineMs !== null ? this.clock.now() + input.deadlineMs : null;

        const waitGroup = this.store.createWaitGroup({
          taskId: task.taskId,
          taskRevision: task.revision,
          originTurnId: input.originTurnId,
          quorum: input.quorum,
          deadlineAt,
          partialPolicy: input.partialPolicy ?? 'fail',
        });

        const dependencies = input.items.map((item) =>
          this.store.createDependency({
            waitGroupId: waitGroup.waitGroupId,
            requesterTaskId: task.taskId,
            requesterAgentId: verified.agentId,
            handlerAgentId: item.handlerAgentId,
            targetTaskId: item.targetTaskId ?? null,
            contractId: item.contractId ?? null,
            versionConstraint: item.versionConstraint ?? null,
            summary: item.summary ?? null,
            deadlineAt,
          }),
        );

        return { waitGroup, dependencies };
      },
    });

    return { replayed, ...result };
  }

  /**
   * PM1 derives a sanitized cross-project dependency request (`EXT-*`) sent over `pm-dm:<pA>__<pB>`.
   * Enforces Rev 2.3 §3.4.B: NO internal taskId, Worker identity, or internal review notes may leak.
   */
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
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError('Only a project PM can create cross-project external dependency requests');
    }
    this.policyGate.assertSanitizedExternalDependencyPayload(input.summary, input.metadata);

    const dmScope = formatPmDmScope(verified.projectId, input.toProjectId);
    this.policyGate.assertCanSendMessage(verified, dmScope, input.toPmId);

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'dependency.create_external',
      payload: input,
      handler: () => {
        const deadlineAt =
          input.deadlineMs !== undefined && input.deadlineMs !== null ? this.clock.now() + input.deadlineMs : null;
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
      },
    });

    return { replayed, externalDependency: result };
  }

  /**
   * Rule B Phase 1: PM2 offers a published contract revision (`stage: "offered"`).
   * Persisted ONLY in `external_dependencies` + `pm-dm` + `task_contract_adoptions.offeredRevision`.
   * STRICTLY NEVER increments or satisfies W1's `WaitGroup`!
   */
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
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError('Only a PM can offer an external dependency reply');
    }

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'dependency.offer_external',
      payload: input,
      handler: () => {
        const ext = this.store.getExternalDependency(input.externalRequestId);
        if (!ext) throw new EntityNotFoundError('ExternalDependency', input.externalRequestId);
        if (ext.toPmId !== verified.agentId) {
          throw new PolicyForbiddenError(
            `PM "${verified.agentId}" is not the target handler "${ext.toPmId}" of "${ext.externalRequestId}"`,
          );
        }

        if (ext.contractId !== input.contractId) {
          throw new AgoraCoreError(
            'CONTRACT_MISMATCH',
            409,
            `External dependency "${ext.externalRequestId}" expects contract "${ext.contractId}", not "${input.contractId}"`,
          );
        }

        const contract = this.store.getContract(input.contractId, input.offeredRevision);
        if (!contract) {
          throw new EntityNotFoundError('Contract', `${input.contractId}@rev${input.offeredRevision}`);
        }

        // Reject re-offering any previously rejected revision (never overwrite a newer valid offer!)
        if (ext.rejectedRevisions.includes(input.offeredRevision)) {
          throw new AgoraCoreError(
            'OFFER_REVISION_REJECTED',
            409,
            `Cannot offer "${input.contractId}@rev${input.offeredRevision}": revision ${input.offeredRevision} was already rejected for "${ext.externalRequestId}"`,
          );
        }

        // If PM1 already adopted this external dependency, reject any differing stale/downgrade offer!
        if (ext.stage === 'adopted') {
          if (ext.offeredRevision !== null && ext.offeredRevision !== undefined && input.offeredRevision !== ext.offeredRevision) {
            throw new AgoraCoreError(
              'CONTRACT_REVISION_CONFLICT',
              409,
              `Cannot re-offer revision ${input.offeredRevision} for "${ext.externalRequestId}": revision ${ext.offeredRevision} is already adopted`,
            );
          }
          return ext;
        }

        // Prevent stale older re-offer from downgrading a newer active offer revision!
        if (
          ext.stage === 'offered' &&
          ext.offeredRevision !== null &&
          ext.offeredRevision !== undefined &&
          input.offeredRevision < ext.offeredRevision
        ) {
          throw new AgoraCoreError(
            'STALE_OFFER_REVISION',
            409,
            `Cannot downgrade offer for "${ext.externalRequestId}" from revision ${ext.offeredRevision} to ${input.offeredRevision}`,
          );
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
      },
    });

    return { replayed, externalDependency: result };
  }

  /**
   * Rule B Rejection: PM1 rejects an offered contract version (e.g. version mismatch).
   * Does NOT increment WaitGroup success count or overwrite adoptedContractRevision.
   */
  rejectExternalOffer(
    pm1: AgentPrincipal,
    commandId: string,
    input: { readonly externalRequestId: string; readonly reason: string },
  ): { readonly replayed: boolean; readonly externalDependency: ExternalDependencyRecord } {
    const verified = this.policyGate.assertPrincipalActive(pm1);
    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'dependency.reject_external',
      payload: input,
      handler: () => {
        const ext = this.store.getExternalDependency(input.externalRequestId);
        if (!ext) throw new EntityNotFoundError('ExternalDependency', input.externalRequestId);
        if (ext.fromPmId !== verified.agentId) {
          throw new PolicyForbiddenError(`Only requester PM "${ext.fromPmId}" can reject offer on "${ext.externalRequestId}"`);
        }
        if (ext.stage === 'adopted') {
          return ext;
        }
        const updated = this.store.updateExternalDependency(ext.externalRequestId, {
          stage: 'rejected',
          ...(ext.offeredRevision !== null && ext.offeredRevision !== undefined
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
      },
    });
    return { replayed, externalDependency: result };
  }

  /**
   * Rule B Phase 2: PM1 validates and formally adopts a contract revision (`stage: "adopted"`).
   * In ONE atomic SQLite transaction:
   *  1. Validates contract exists & satisfies versionConstraint
   *  2. Refuses stale/downgrade re-adoption (preserving already-adopted revision without double-counting)
   *  3. Writes project A board item (with optional expectedRevision check)
   *  4. Records `task_contract_adoptions.adoptedContractRevision`
   *  5. Marks internal Dependency `stage="adopted"` (counted ONCE!) & evaluates WaitGroup (Trigger ①)
   */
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
    if (verified.role !== 'pm' || !verified.projectId) {
      throw new PolicyForbiddenError('Only a PM can formally adopt an external contract into a project');
    }

    const actorKey = formatAgentActorKey(verified.agentId);
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'dependency.adopt_external',
      payload: input,
      handler: () => {
        const ext = this.store.getExternalDependency(input.externalRequestId);
        if (!ext) throw new EntityNotFoundError('ExternalDependency', input.externalRequestId);
        if (ext.fromPmId !== verified.agentId) {
          throw new PolicyForbiddenError(`Only requester PM "${ext.fromPmId}" can adopt "${ext.externalRequestId}"`);
        }

        const internalDep = this.store.getDependency(input.internalRequestId);
        if (!internalDep) throw new EntityNotFoundError('Dependency', input.internalRequestId);

        if (ext.internalRequestId && ext.internalRequestId !== internalDep.requestId) {
          throw new AgoraCoreError(
            'DEPENDENCY_MISMATCH',
            409,
            `External request "${ext.externalRequestId}" is bound to internal request "${ext.internalRequestId}", not "${internalDep.requestId}"`,
          );
        }
        if (ext.contractId !== input.contractId || (internalDep.contractId && internalDep.contractId !== input.contractId)) {
          throw new AgoraCoreError(
            'CONTRACT_MISMATCH',
            409,
            `Contract "${input.contractId}" does not match request contract "${ext.contractId}"`,
          );
        }

        const contract = this.store.getContract(input.contractId, input.adoptedRevision);
        if (!contract) {
          throw new EntityNotFoundError('Contract', `${input.contractId}@rev${input.adoptedRevision}`);
        }

        // Enforce BOTH internal and external version constraints (never skip external constraint when internal exists!)
        if (internalDep.versionConstraint && !satisfiesVersionConstraint(input.adoptedRevision, internalDep.versionConstraint)) {
          throw new AgoraCoreError(
            'CONTRACT_VERSION_MISMATCH',
            409,
            `Contract "${input.contractId}@rev${input.adoptedRevision}" does not satisfy internal constraint "${internalDep.versionConstraint}"`,
          );
        }
        if (ext.versionConstraint && !satisfiesVersionConstraint(input.adoptedRevision, ext.versionConstraint)) {
          throw new AgoraCoreError(
            'CONTRACT_VERSION_MISMATCH',
            409,
            `Contract "${input.contractId}@rev${input.adoptedRevision}" does not satisfy external constraint "${ext.versionConstraint}"`,
          );
        }

        // Anti-downgrade & duplicate-confirmation guard:
        // If already adopted, matching revision is idempotent no-op; any different/stale revision is rejected 409!
        const existingAdoption = this.store.getTaskContractAdoption(internalDep.requesterTaskId, input.contractId);
        if (
          internalDep.stage === 'adopted' &&
          existingAdoption?.adoptedContractRevision !== null &&
          existingAdoption?.adoptedContractRevision !== undefined
        ) {
          if (existingAdoption.adoptedContractRevision !== input.adoptedRevision) {
            throw new AgoraCoreError(
              'CONTRACT_REVISION_CONFLICT',
              409,
              `Cannot adopt "${input.contractId}@rev${input.adoptedRevision}": revision ${existingAdoption.adoptedContractRevision} is already adopted`,
            );
          }
          const evalRes = this.evaluateWaitGroup(internalDep.waitGroupId);
          return {
            adoptedRevision: existingAdoption.adoptedContractRevision,
            evaluation: evalRes,
          };
        }

        // Reject previously rejected revisions or non-active / superseded offers before writing anything!
        if (ext.rejectedRevisions.includes(input.adoptedRevision)) {
          throw new AgoraCoreError(
            'OFFER_REVISION_REJECTED',
            409,
            `Contract "${input.contractId}@rev${input.adoptedRevision}" was previously rejected for "${ext.externalRequestId}"`,
          );
        }
        if (ext.stage !== 'offered') {
          throw new AgoraCoreError(
            'EXTERNAL_OFFER_NOT_ACTIVE',
            409,
            `External request "${ext.externalRequestId}" has no active offer (stage="${ext.stage}")`,
          );
        }
        if (ext.offeredRevision !== input.adoptedRevision) {
          throw new AgoraCoreError(
            'STALE_OFFER_REVISION',
            409,
            `Cannot adopt revision ${input.adoptedRevision}: current offered revision for "${ext.externalRequestId}" is ${ext.offeredRevision}`,
          );
        }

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
      },
    });

    return { replayed, ...result };
  }

  /**
   * Resolves an intra-project / parallel-ask dependency directly (`adopted` | `rejected` | `cancelled` | `timed_out`)
   * and triggers WaitGroup re-evaluation (Trigger ①).
   */
  resolveInternalDependency(
    actorKey: ActorKey,
    commandId: string,
    input: {
      readonly requestId: string;
      readonly stage: 'adopted' | 'rejected' | 'cancelled' | 'timed_out';
      readonly adoptedRevision?: number;
    },
  ): { readonly replayed: boolean; readonly evaluation: WaitGroupEvaluationResult } {
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'dependency.resolve_internal',
      payload: input,
      handler: () => {
        const dep = this.store.getDependency(input.requestId);
        if (!dep) throw new EntityNotFoundError('Dependency', input.requestId);
        // Once adopted, never revert or double-count
        if (dep.stage !== 'adopted') {
          this.store.updateDependency(dep.requestId, {
            stage: input.stage,
            ...(input.adoptedRevision !== undefined ? { adoptedContractRevision: input.adoptedRevision } : {}),
          });
          if (input.stage === 'adopted' && dep.contractId && input.adoptedRevision !== undefined) {
            this.store.upsertTaskContractAdoption({
              taskId: dep.requesterTaskId,
              contractId: dep.contractId,
              adoptedContractRevision: input.adoptedRevision,
            });
          }
        }
        return this.evaluateWaitGroup(dep.waitGroupId);
      },
    });
    return { replayed, evaluation: result };
  }

  /** Trigger ②: Origin turn confirmed ended -> marks WaitGroups and transitions running task (or paused prePauseStatus) to waiting_dependency. */
  markOriginTurnEnded(turnId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const groups = this.store.listWaitGroups({ originTurnId: turnId });
      const results: WaitGroupEvaluationResult[] = [];
      for (const wg of groups) {
        this.store.updateWaitGroup(wg.waitGroupId, { originTurnEnded: true });
        const task = this.store.getTask(wg.taskId);
        if (task && wg.status === 'collecting') {
          if (task.status === 'running') {
            this.store.updateTask(task.taskId, { status: 'waiting_dependency' });
          } else if (task.status === 'paused' && task.prePauseStatus === 'running') {
            // Origin turn ended while task was paused: update prePauseStatus so unpause restores true state!
            this.store.updateTask(task.taskId, { prePauseStatus: 'waiting_dependency' });
          }
        }
        results.push(this.evaluateWaitGroup(wg.waitGroupId));
      }
      return results;
    });
  }

  /**
   * Pause semantics (Rule A1):
   *  - NEVER cancels WaitGroups or already-queued resume_intents
   *  - Freezes dependency deadline clocks (saves remaining ms, clears deadlineAt)
   */
  pauseTask(actorKey: ActorKey, commandId: string, taskId: string): { readonly replayed: boolean; readonly paused: boolean } {
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'task.pause',
      payload: { taskId },
      handler: () => {
        const task = this.store.getTask(taskId);
        if (!task) throw new EntityNotFoundError('Task', taskId);
        if (task.status === 'paused') return true;
        if (TERMINAL_FAILED_TASK_STATUSES.has(task.status) || task.status === 'succeeded') {
          return false;
        }
        const now = this.clock.now();
        this.store.updateTask(taskId, {
          status: 'paused',
          prePauseStatus: task.status,
          pausedAt: now,
        });
        for (const wg of this.store.listWaitGroups({ taskId, status: 'collecting' })) {
          if (wg.deadlineAt !== null) {
            const remaining = Math.max(0, wg.deadlineAt - now);
            this.store.updateWaitGroup(wg.waitGroupId, {
              deadlineAt: null,
              pausedRemainingMs: remaining,
            });
          }
        }
        return true;
      },
    });
    return { replayed, paused: result };
  }

  /**
   * Trigger ③: Unpause task -> restores frozen deadline clocks and immediately re-evaluates all WaitGroups!
   */
  unpauseTask(
    actorKey: ActorKey,
    commandId: string,
    taskId: string,
  ): { readonly replayed: boolean; readonly evaluations: WaitGroupEvaluationResult[] } {
    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'task.unpause',
      payload: { taskId },
      handler: () => {
        const task = this.store.getTask(taskId);
        if (!task) throw new EntityNotFoundError('Task', taskId);
        if (task.status !== 'paused') return [];
        const now = this.clock.now();
        const taskGroups = this.store.listWaitGroups({ taskId });
        let restoredStatus: TaskStatus = task.prePauseStatus ?? 'ready';
        if (restoredStatus === 'awaiting_human') {
          const blockingInputs = this.store.listUserInputs({ taskId }).filter((u) => u.isBlocking);
          const hasPendingBlocking = blockingInputs.some((u) => u.status === 'pending');
          if (!hasPendingBlocking) {
            const latestBlocking = blockingInputs.at(-1);
            const hasEndedCollecting = taskGroups.some((wg) => wg.status === 'collecting' && wg.originTurnEnded);
            if (latestBlocking?.status === 'answered') {
              restoredStatus = hasEndedCollecting ? 'waiting_dependency' : 'ready';
            } else if (latestBlocking?.status === 'expired') {
              restoredStatus = 'timed_out';
            } else if (latestBlocking?.status === 'cancelled') {
              restoredStatus = 'cancelled';
            } else {
              restoredStatus = hasEndedCollecting ? 'waiting_dependency' : 'ready';
            }
          }
        } else if (restoredStatus === 'running') {
          const hasEndedCollecting = taskGroups.some((wg) => wg.status === 'collecting' && wg.originTurnEnded);
          if (hasEndedCollecting) {
            restoredStatus = 'waiting_dependency';
          } else {
            const attempts = this.store.listAttempts(taskId);
            const hasLiveAttempt = attempts.some((a) => a.status === 'running' || a.status === 'cancelling');
            if (!hasLiveAttempt && attempts.length > 0) {
              const latestAttempt = attempts.at(-1)!;
              if (latestAttempt.status === 'failed') restoredStatus = 'failed';
              else if (latestAttempt.status === 'cancelled') restoredStatus = 'cancelled';
              else if (latestAttempt.status === 'succeeded') restoredStatus = 'awaiting_review';
              else if (latestAttempt.status === 'needs_reconciliation') restoredStatus = 'needs_reconciliation';
            }
          }
        }
        this.store.updateTask(taskId, {
          status: restoredStatus,
          prePauseStatus: null,
          pausedAt: null,
        });
        const evaluations: WaitGroupEvaluationResult[] = [];
        for (const wg of taskGroups) {
          if (wg.status === 'collecting' && wg.pausedRemainingMs !== null && wg.pausedRemainingMs !== undefined) {
            this.store.updateWaitGroup(wg.waitGroupId, {
              deadlineAt: now + wg.pausedRemainingMs,
              pausedRemainingMs: null,
            });
          }
          if (wg.status === 'collecting') {
            evaluations.push(this.evaluateWaitGroup(wg.waitGroupId));
          }
        }
        return evaluations;
      },
    });
    return { replayed, evaluations: result };
  }

  /** Trigger ④: Human block (`awaiting_human` / `needs_reconciliation`) resolved -> re-evaluates WaitGroups. */
  onHumanBlockResolved(taskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const results: WaitGroupEvaluationResult[] = [];
      for (const wg of this.store.listWaitGroups({ taskId, status: 'collecting' })) {
        results.push(this.evaluateWaitGroup(wg.waitGroupId));
      }
      return results;
    });
  }

  /** Resolves internal task-bound dependencies (`targetTaskId`) when that target task succeeds (used by presets & parallel branches). */
  onTargetTaskSucceeded(targetTaskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const results: WaitGroupEvaluationResult[] = [];
      const deps = this.store.listDependencies({ targetTaskId });
      const touchedWgs = new Set<string>();
      for (const dep of deps) {
        if (dep.stage === 'requested' || dep.stage === 'offered') {
          this.store.updateDependency(dep.requestId, { stage: 'adopted' });
          touchedWgs.add(dep.waitGroupId);
        }
      }
      for (const wgId of touchedWgs) {
        results.push(this.evaluateWaitGroup(wgId));
      }
      return results;
    });
  }

  /** Trigger ⑤: Sweeps overdue collecting WaitGroups using the SAME satisfaction & originTurnEnded gate as evaluateWaitGroup. */
  sweepDeadlines(now = this.clock.now()): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const results: WaitGroupEvaluationResult[] = [];
      const openGroups = this.store.listWaitGroups({ status: 'collecting' });
      for (const wg of openGroups) {
        if (wg.deadlineAt === null || wg.deadlineAt > now) continue;
        const task = this.store.getTask(wg.taskId);
        if (task?.status === 'paused') continue;

        const deps = this.store.listDependencies({ waitGroupId: wg.waitGroupId });
        const adoptedCount = deps.filter((d) => d.stage === 'adopted').length;

        // If replies ALREADY reached quorum before deadline, NEVER time out!
        // Clear deadline and route through unified evaluateWaitGroup (still waits for originTurnEnded!).
        if (adoptedCount >= wg.quorum.threshold) {
          this.store.updateWaitGroup(wg.waitGroupId, { deadlineAt: null });
          results.push(this.evaluateWaitGroup(wg.waitGroupId));
          continue;
        }

        // Only settle still-missing replies as timed_out, then clear deadline
        for (const dep of deps) {
          if (dep.stage === 'requested' || dep.stage === 'offered') {
            this.store.updateDependency(dep.requestId, { stage: 'timed_out' });
          }
        }
        this.store.updateWaitGroup(wg.waitGroupId, { deadlineAt: null });

        if (wg.partialPolicy === 'use_partial' && adoptedCount > 0) {
          // Partial adoption MUST still pass through unified originTurnEnded / pause / human-block checks!
          results.push(this.evaluateWaitGroup(wg.waitGroupId));
        } else {
          const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, {
            status: 'timed_out',
            unreachableReason: 'timed_out',
          });
          if (task && !TERMINAL_FAILED_TASK_STATUSES.has(task.status) && task.status !== 'succeeded') {
            this.store.updateTask(task.taskId, { status: 'timed_out' });
          }
          results.push({
            waitGroup: updatedWg,
            adoptedCount,
            reachableRemaining: 0,
            threshold: wg.quorum.threshold,
            supersededTaskIds: [],
          });
        }
      }
      return results;
    });
  }

  /** Daemon startup recovery sweep: re-queues orphaned claimed resume_intents lacking any execution_intent, re-evaluates open WaitGroups & returns all queued resume_intents. */
  recoverOnStartup(now = this.clock.now()): {
    readonly evaluations: WaitGroupEvaluationResult[];
    readonly queuedResumeIntents: ResumeIntent[];
  } {
    return this.store.transaction(() => {
      // Defensive recovery for Crash Point 1 ("已领取续跑尚无外部意图"):
      // if a resume_intent was claimed without a corresponding execution_intent, re-queue it safely!
      for (const claimed of this.store.listResumeIntents('claimed')) {
        const task = this.store.getTask(claimed.taskId);
        if (!task || task.status === 'succeeded' || task.status === 'cancelled' || task.revision !== claimed.taskRevision) {
          continue;
        }
        const taskIntents = this.store.listExecutionIntents({ taskId: claimed.taskId });
        const hasExecutionIntentAfterClaim = taskIntents.some((ei) => ei.createdAt >= claimed.createdAt);
        if (!hasExecutionIntentAfterClaim) {
          this.store.requeueResumeIntent(claimed.intentId);
        }
      }

      const deadlineResults = this.sweepDeadlines(now);
      const open = this.store.listWaitGroups({ status: 'collecting' });
      const evals = [...deadlineResults];
      for (const wg of open) {
        evals.push(this.evaluateWaitGroup(wg.waitGroupId));
      }
      return {
        evaluations: evals,
        queuedResumeIntents: this.store.listResumeIntents('queued'),
      };
    });
  }

  /**
   * Unified short-transaction WaitGroup evaluator (shared by all 5 triggers & startup sweep).
   * Uses fixed-point S/R/K reachability to distinguish satisfied, still-reachable, branch_failed, and true deadlock.
   */
  evaluateWaitGroup(waitGroupId: string): WaitGroupEvaluationResult {
    return this.store.transaction(() => {
      const wg = this.store.getWaitGroup(waitGroupId);
      if (!wg) throw new EntityNotFoundError('WaitGroup', waitGroupId);

      const deps = this.store.listDependencies({ waitGroupId });
      const adoptedCount = deps.filter((d) => d.stage === 'adopted').length;
      const threshold = wg.quorum.threshold;

      if (wg.status !== 'collecting') {
        const existingIntent = this.store.getResumeIntentByTaskAndWaitGroup(wg.taskId, wg.waitGroupId);
        return {
          waitGroup: wg,
          adoptedCount,
          reachableRemaining: 0,
          threshold,
          ...(existingIntent ? { resumeIntent: existingIntent } : {}),
          supersededTaskIds: [],
        };
      }

      const task = this.store.getTask(wg.taskId);
      if (!task || task.status === 'cancelled' || task.revision !== wg.taskRevision) {
        const cancelledWg = this.store.updateWaitGroup(wg.waitGroupId, {
          status: 'cancelled',
          unreachableReason: 'cancelled',
        });
        return {
          waitGroup: cancelledWg,
          adoptedCount,
          reachableRemaining: 0,
          threshold,
          supersededTaskIds: [],
        };
      }

      // 1. Check replies satisfied (either S >= K, OR deadline settled missing replies with partialPolicy='use_partial' and S > 0)
      const hasOpenDeps = deps.some((d) => d.stage === 'requested' || d.stage === 'offered');
      const hasTimedOutDeps = deps.some((d) => d.stage === 'timed_out');
      const quorumMet =
        adoptedCount >= threshold ||
        (wg.partialPolicy === 'use_partial' && adoptedCount > 0 && !hasOpenDeps && hasTimedOutDeps);

      if (quorumMet) {
        // Must wait for originTurnEnded AND task not paused / awaiting_human / needs_reconciliation before creating resume_intent
        if (
          !wg.originTurnEnded ||
          task.status === 'paused' ||
          task.status === 'awaiting_human' ||
          task.status === 'needs_reconciliation'
        ) {
          return {
            waitGroup: wg,
            adoptedCount,
            reachableRemaining: 0,
            threshold,
            supersededTaskIds: [],
          };
        }
        return this.satisfyWaitGroup(wg, adoptedCount, 0);
      }

      // 2. Compute fixed-point progressable task set across workspace (Rule A2)
      const progressableTasks = this.computeProgressableTasks();
      const pendingDeps = deps.filter((d) => d.stage === 'requested' || d.stage === 'offered');
      let reachableRemaining = 0;
      let cycleBlockedPending = 0;

      for (const dep of pendingDeps) {
        if (!dep.targetTaskId) {
          reachableRemaining++;
          continue;
        }
        const target = this.store.getTask(dep.targetTaskId);
        if (!target || TERMINAL_FAILED_TASK_STATUSES.has(target.status)) {
          continue;
        }
        if (progressableTasks.has(target.taskId)) {
          reachableRemaining++;
        } else {
          cycleBlockedPending++;
        }
      }

      if (adoptedCount + reachableRemaining >= threshold) {
        return {
          waitGroup: wg,
          adoptedCount,
          reachableRemaining,
          threshold,
          supersededTaskIds: [],
        };
      }

      // 3. Unreachable (S + R < K): accurately distinguish true deadlock from ordinary branch failure!
      const isTrueDeadlock = cycleBlockedPending > 0 && adoptedCount + reachableRemaining + cycleBlockedPending >= threshold;
      const reason = isTrueDeadlock ? 'deadlock' : 'branch_failed';
      const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, {
        status: 'unreachable',
        unreachableReason: reason,
      });
      if (!TERMINAL_FAILED_TASK_STATUSES.has(task.status) && task.status !== 'succeeded') {
        this.store.updateTask(task.taskId, { status: 'failed' });
      }
      this.store.appendEvent('wait_group.unreachable', {
        waitGroupId: wg.waitGroupId,
        taskId: wg.taskId,
        reason,
        adoptedCount,
        reachableRemaining,
        threshold,
      });

      return {
        waitGroup: updatedWg,
        adoptedCount,
        reachableRemaining,
        threshold,
        supersededTaskIds: [],
      };
    });
  }

  private satisfyWaitGroup(
    wg: WaitGroup,
    adoptedCount: number,
    reachableRemaining: number,
  ): WaitGroupEvaluationResult {
    const deps = this.store.listDependencies({ waitGroupId: wg.waitGroupId });
    const supersededTaskIds: string[] = [];

    // Cancel any excess un-adopted sibling branches & mark dedicated sibling tasks `superseded_by_quorum` (NOT failed!)
    for (const dep of deps) {
      if (dep.stage === 'requested' || dep.stage === 'offered') {
        this.store.updateDependency(dep.requestId, { stage: 'cancelled' });
        if (dep.targetTaskId) {
          const siblingTask = this.store.getTask(dep.targetTaskId);
          if (siblingTask && !TERMINAL_FAILED_TASK_STATUSES.has(siblingTask.status) && siblingTask.status !== 'succeeded') {
            this.store.updateTask(siblingTask.taskId, { status: 'superseded_by_quorum' });
            supersededTaskIds.push(siblingTask.taskId);
          }
        }
      }
    }

    const updatedWg = this.store.updateWaitGroup(wg.waitGroupId, { status: 'satisfied' });
    const { intent } = this.store.insertUniqueResumeIntent({
      taskId: wg.taskId,
      waitGroupId: wg.waitGroupId,
      taskRevision: wg.taskRevision,
    });
    const task = this.store.getTask(wg.taskId);
    if (task && (task.status === 'waiting_dependency' || task.status === 'running')) {
      this.store.updateTask(task.taskId, { status: 'ready' });
    }

    return {
      waitGroup: updatedWg,
      adoptedCount,
      reachableRemaining,
      threshold: wg.quorum.threshold,
      resumeIntent: intent,
      supersededTaskIds,
    };
  }

  /**
   * Fixed-point reachability algorithm (Rev 2.3 §4.2 Rule A2):
   *  - Start with all non-failed tasks NOT blocked by an active `collecting` WaitGroup.
   *  - Repeatedly add blocked tasks whose `S + R(progressable)` reaches `K`.
   *  - Any remaining blocked task with `S + R < K` cannot make progress without breaking a cycle.
   */
  private computeProgressableTasks(): Set<string> {
    const allTasks = this.store.listTasks();
    const collectingGroups = this.store.listWaitGroups({ status: 'collecting' });
    const groupsByTask = new Map<string, WaitGroup[]>();
    for (const wg of collectingGroups) {
      const list = groupsByTask.get(wg.taskId) ?? [];
      list.push(wg);
      groupsByTask.set(wg.taskId, list);
    }

    const depsByGroup = new Map<string, StoredDependency[]>();
    for (const wg of collectingGroups) {
      depsByGroup.set(wg.waitGroupId, this.store.listDependencies({ waitGroupId: wg.waitGroupId }));
    }

    const progressable = new Set<string>();
    for (const task of allTasks) {
      if (TERMINAL_FAILED_TASK_STATUSES.has(task.status)) continue;
      if (!groupsByTask.has(task.taskId)) {
        progressable.add(task.taskId);
      }
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const [taskId, groups] of groupsByTask.entries()) {
        if (progressable.has(taskId)) continue;
        const task = this.store.getTask(taskId);
        if (!task || TERMINAL_FAILED_TASK_STATUSES.has(task.status)) continue;

        const allReachable = groups.every((wg) => {
          const deps = depsByGroup.get(wg.waitGroupId) ?? [];
          let s = 0;
          let r = 0;
          for (const dep of deps) {
            if (dep.stage === 'adopted') {
              s++;
            } else if (dep.stage === 'requested' || dep.stage === 'offered') {
              if (!dep.targetTaskId) {
                r++;
              } else if (progressable.has(dep.targetTaskId)) {
                r++;
              }
            }
          }
          return s + r >= wg.quorum.threshold;
        });

        if (allReachable) {
          progressable.add(taskId);
          changed = true;
        }
      }
    }

    return progressable;
  }
}
