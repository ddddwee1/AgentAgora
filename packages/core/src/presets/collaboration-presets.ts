import { randomUUID } from 'node:crypto';
import {
  type AgentPrincipal,
  type CollaborationPresetKind,
  formatAgentActorKey,
  type Task,
  type WaitGroup,
  type WorktreeRecord,
} from '@agora/protocol';
import type { ApprovalHub } from '../approvals/approval-hub.js';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WaveBudgetTracker } from '../scheduler/wave-budget.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import type { WaitGroupEngine } from '../waitgroup/waitgroup-engine.js';
import type { WorktreeManager } from '../worktree/worktree-manager.js';

export interface CollaborationPresetOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly budgetTracker: WaveBudgetTracker;
  readonly waitGroupEngine: WaitGroupEngine;
  readonly approvalHub: ApprovalHub;
  readonly worktreeManager: WorktreeManager;
}

export interface ComparePresetInput {
  readonly kind: 'compare';
  readonly waveId: string;
  readonly projectId: string;
  readonly goal: string;
  readonly workerIds: readonly string[];
  readonly acceptanceCriteria?: string;
  readonly useWorktrees?: boolean;
  readonly quorumMode?: 'all' | 'any' | 'count';
  readonly quorumThreshold?: number;
}

export interface ReviewPresetInput {
  readonly kind: 'review';
  readonly waveId: string;
  readonly projectId: string;
  readonly goal: string;
  readonly authorWorkerId: string;
  readonly reviewerWorkerId: string;
  readonly acceptanceCriteria?: string;
  readonly targetDir?: string;
}

export interface PlanExecPresetInput {
  readonly kind: 'plan-exec';
  readonly waveId: string;
  readonly projectId: string;
  readonly goal: string;
  readonly plannerAgentId?: string;
  readonly executorWorkerId: string;
  readonly acceptanceCriteria?: string;
  readonly targetDir?: string;
  readonly requireHumanPlanApproval?: boolean;
}

export type CollaborationPresetInput = ComparePresetInput | ReviewPresetInput | PlanExecPresetInput;

export interface CollaborationPresetResult {
  readonly replayed: boolean;
  readonly kind: CollaborationPresetKind;
  readonly waveId: string;
  readonly projectId: string;
  readonly createdTasks: readonly Task[];
  readonly waitGroup: WaitGroup | null;
  readonly worktrees: readonly WorktreeRecord[];
  readonly approvalId?: string;
}

/**
 * In-Project Collaboration Presets (`/compare`, `/review`, `/plan-exec`, Rev 2.3 §9.1):
 * Strictly scoped to a SINGLE project (rejects any cross-project worker with 403),
 * built entirely on top of first-class Wave / Task / WaitGroup / Worktree / ApprovalHub primitives.
 */
export class CollaborationPresetService {
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly budgetTracker: WaveBudgetTracker;
  private readonly waitGroupEngine: WaitGroupEngine;
  private readonly approvalHub: ApprovalHub;
  private readonly worktreeManager: WorktreeManager;

  constructor(options: CollaborationPresetOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.budgetTracker = options.budgetTracker;
    this.waitGroupEngine = options.waitGroupEngine;
    this.approvalHub = options.approvalHub;
    this.worktreeManager = options.worktreeManager;
  }

  private assertProjectMember(agentId: string, projectId: string, requiredRole?: 'pm' | 'worker'): AgentPrincipal {
    const p = this.store.getPrincipal(agentId);
    if (!p || !p.active) {
      throw new PolicyForbiddenError(`Agent "${agentId}" is not an active principal`);
    }
    if (p.projectId !== projectId) {
      throw new PolicyForbiddenError(
        `In-project preset forbids cross-project agent "${agentId}" (project="${p.projectId}" != "${projectId}")`,
      );
    }
    if (requiredRole && p.role !== requiredRole) {
      throw new PolicyForbiddenError(`Agent "${agentId}" must have role "${requiredRole}", got "${p.role}"`);
    }
    return p;
  }

  launch(
    caller: AgentPrincipal,
    commandId: string,
    input: CollaborationPresetInput,
  ): CollaborationPresetResult {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'worker') {
      throw new PolicyForbiddenError('Only project PM or Chief may launch collaboration presets');
    }
    if (verified.role === 'pm' && verified.projectId !== input.projectId) {
      throw new PolicyForbiddenError(
        `PM "${verified.agentId}" cannot launch preset in cross-project "${input.projectId}"`,
      );
    }
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: `preset.${input.kind}`,
      payload: input,
      handler: () => {
        const wave = this.store.getWave(input.waveId);
        if (!wave) throw new EntityNotFoundError('Wave', input.waveId);
        this.budgetTracker.assertCanSpawnNewWork(wave.waveId);

        const pm = this.policyGate.resolveProjectPm(input.projectId);
        const criteria = input.acceptanceCriteria ?? `Complete /${input.kind}: ${input.goal}`;

        if (input.kind === 'compare') {
          const uniqueWorkers = [...new Set(input.workerIds)];
          if (uniqueWorkers.length < 2) {
            throw new AgoraCoreError('INVALID_COMPARE_PRESET', 400, '/compare requires at least 2 distinct project workers');
          }
          for (const wid of uniqueWorkers) {
            this.assertProjectMember(wid, input.projectId, 'worker');
          }

          // Coordinator synthesis task (waits on parallel worker candidate tasks via WaitGroup)
          const synthTask = this.store.createTask({
            waveId: wave.waveId,
            projectId: input.projectId,
            title: `[/compare] Synthesize & select best solution: ${input.goal}`,
            assignee: pm.agentId,
            acceptor: this.policyGate.validatePmTask(pm, { projectId: input.projectId }),
            acceptanceCriteria: criteria,
          });

          const workerTasks: Task[] = [];
          const worktrees: WorktreeRecord[] = [];
          for (let i = 0; i < uniqueWorkers.length; i++) {
            const wid = uniqueWorkers[i]!;
            const branchTask = this.store.createTask({
              waveId: wave.waveId,
              projectId: input.projectId,
              title: `[/compare candidate #${i + 1}] ${input.goal}`,
              assignee: wid,
              acceptor: pm.agentId,
              acceptanceCriteria: criteria,
            });
            // Competing proposals are alternatives, not independent contributions.
            this.store.setSetting('compare:' + branchTask.taskId, true);
            workerTasks.push(branchTask);
            if (input.useWorktrees) {
              const wtRes = this.worktreeManager.createWorktree(verified, `${commandId}:wt:${wid}`, {
                projectId: input.projectId,
                taskId: branchTask.taskId,
                agentId: wid,
              });
              worktrees.push(wtRes.worktree);
            }
          }

          const quorum =
            input.quorumMode === 'any'
              ? ({ mode: 'any', threshold: 1 } as const)
              : input.quorumMode === 'count'
                ? ({ mode: 'count', threshold: Math.max(1, Math.min(input.quorumThreshold ?? 2, workerTasks.length)) } as const)
                : ({ mode: 'all', threshold: workerTasks.length } as const);

          const originTurnId = `preset-compare-${randomUUID().slice(0, 8)}`;
          const wgRes = this.waitGroupEngine.requestInternalDependencies(pm, `${commandId}:wg`, {
            taskId: synthTask.taskId,
            originTurnId,
            quorum,
            items: workerTasks.map((bt) => ({
              handlerAgentId: bt.assignee,
              targetTaskId: bt.taskId,
              summary: `Candidate solution from ${bt.assignee}`,
            })),
          });
          this.store.updateTask(synthTask.taskId, { status: 'waiting_dependency' });
          this.waitGroupEngine.markOriginTurnEnded(originTurnId);

          this.store.appendEvent('preset.launched', {
            kind: 'compare',
            waveId: wave.waveId,
            projectId: input.projectId,
            taskIds: [synthTask.taskId, ...workerTasks.map((t) => t.taskId)],
            waitGroupId: wgRes.waitGroup.waitGroupId,
            worktreeIds: worktrees.map((w) => w.worktreeId),
          });

          return {
            kind: 'compare' as const,
            waveId: wave.waveId,
            projectId: input.projectId,
            createdTasks: [synthTask, ...workerTasks],
            waitGroup: this.store.getWaitGroup(wgRes.waitGroup.waitGroupId)!,
            worktrees,
          };
        }

        if (input.kind === 'review') {
          if (input.authorWorkerId === input.reviewerWorkerId) {
            throw new AgoraCoreError(
              'INVALID_REVIEW_PRESET',
              400,
              '/review requires distinct authorWorkerId and reviewerWorkerId',
            );
          }
          this.assertProjectMember(input.authorWorkerId, input.projectId, 'worker');
          this.assertProjectMember(input.reviewerWorkerId, input.projectId, 'worker');

          const authorTask = this.store.createTask({
            waveId: wave.waveId,
            projectId: input.projectId,
            title: `[/review author] ${input.goal}`,
            assignee: input.authorWorkerId,
            acceptor: pm.agentId,
            acceptanceCriteria: criteria,
            ...(input.targetDir ? { targetDir: input.targetDir } : {}),
          });

          const reviewTask = this.store.createTask({
            waveId: wave.waveId,
            projectId: input.projectId,
            title: `[/review independent review] Review ${authorTask.taskId}: ${input.goal}`,
            readOnly: true,
            assignee: input.reviewerWorkerId,
            acceptor: pm.agentId,
            acceptanceCriteria: `Independent review of ${authorTask.taskId} by ${input.reviewerWorkerId}`,
          });

          const originTurnId = `preset-review-${randomUUID().slice(0, 8)}`;
          const wgRes = this.waitGroupEngine.requestInternalDependencies(pm, `${commandId}:wg`, {
            taskId: reviewTask.taskId,
            originTurnId,
            quorum: { mode: 'all', threshold: 1 },
            items: [
              {
                handlerAgentId: input.authorWorkerId,
                targetTaskId: authorTask.taskId,
                summary: `Await author artifact from ${authorTask.taskId} before independent review`,
              },
            ],
          });
          this.store.updateTask(reviewTask.taskId, { status: 'waiting_dependency' });
          this.waitGroupEngine.markOriginTurnEnded(originTurnId);

          this.store.appendEvent('preset.launched', {
            kind: 'review',
            waveId: wave.waveId,
            projectId: input.projectId,
            taskIds: [authorTask.taskId, reviewTask.taskId],
            waitGroupId: wgRes.waitGroup.waitGroupId,
          });

          return {
            kind: 'review' as const,
            waveId: wave.waveId,
            projectId: input.projectId,
            createdTasks: [authorTask, reviewTask],
            waitGroup: this.store.getWaitGroup(wgRes.waitGroup.waitGroupId)!,
            worktrees: [] as WorktreeRecord[],
          };
        }

        // `/plan-exec`
        const plannerId = input.plannerAgentId ?? pm.agentId;
        const planner = this.assertProjectMember(plannerId, input.projectId);
        this.assertProjectMember(input.executorWorkerId, input.projectId, 'worker');

        const planTask = this.store.createTask({
          waveId: wave.waveId,
          projectId: input.projectId,
          title: `[/plan-exec plan] Design implementation plan: ${input.goal}`,
          readOnly: true,
          assignee: plannerId,
          acceptor: planner.role === 'pm'
            ? this.policyGate.validatePmTask(planner, { projectId: input.projectId })
            : pm.agentId,
          acceptanceCriteria: `Produce explicit implementation plan for: ${input.goal}`,
        });

        const execTask = this.store.createTask({
          waveId: wave.waveId,
          projectId: input.projectId,
          title: `[/plan-exec execute] Execute approved plan: ${input.goal}`,
          assignee: input.executorWorkerId,
          acceptor: pm.agentId,
          acceptanceCriteria: criteria,
          ...(input.targetDir ? { targetDir: input.targetDir } : {}),
        });

        const originTurnId = `preset-planexec-${randomUUID().slice(0, 8)}`;
        const items: Array<{ handlerAgentId: string; targetTaskId?: string | null; contractId?: string | null; summary: string }> = [
          {
            handlerAgentId: plannerId,
            targetTaskId: planTask.taskId,
            summary: `Await accepted plan from ${planTask.taskId} before executing`,
          },
        ];
        if (input.requireHumanPlanApproval) {
          items.push({
            handlerAgentId: pm.agentId,
            contractId: 'human-plan-approval',
            summary: `Human plan approval gate for ${planTask.taskId}`,
          });
        }
        const wgRes = this.waitGroupEngine.requestInternalDependencies(pm, `${commandId}:wg`, {
          taskId: execTask.taskId,
          originTurnId,
          quorum: { mode: 'all', threshold: items.length },
          items,
        });
        this.store.updateTask(execTask.taskId, { status: 'waiting_dependency' });
        this.waitGroupEngine.markOriginTurnEnded(originTurnId);

        let approvalId: string | undefined;
        if (input.requireHumanPlanApproval) {
          const gateDep = wgRes.dependencies[1]!;
          const apr = this.approvalHub.recordAssetPromotionApproval({
            assetRef: {
              assetType: 'knowledge',
              assetId: `plan-gate:${gateDep.requestId}`,
              candidateSnapshotHash: planTask.taskId,
              targetScope: `project:${input.projectId}`,
            },
            summary: `Approve /plan-exec execution gate for "${input.goal}" (wave=${wave.waveId}, planTask=${planTask.taskId}, execTask=${execTask.taskId})`,
          });
          approvalId = apr.approvalId;
        }

        this.store.appendEvent('preset.launched', {
          kind: 'plan-exec',
          waveId: wave.waveId,
          projectId: input.projectId,
          taskIds: [planTask.taskId, execTask.taskId],
          waitGroupId: wgRes.waitGroup.waitGroupId,
          ...(approvalId ? { approvalId } : {}),
        });

        return {
          kind: 'plan-exec' as const,
          waveId: wave.waveId,
          projectId: input.projectId,
          createdTasks: [planTask, execTask],
          waitGroup: this.store.getWaitGroup(wgRes.waitGroup.waitGroupId)!,
          worktrees: [] as WorktreeRecord[],
          ...(approvalId ? { approvalId } : {}),
        };
      },
    });

    return { replayed, ...result };
  }
}
