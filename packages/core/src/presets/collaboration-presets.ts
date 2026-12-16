import { command } from '../store/command.js';
import { required, deny, invalid } from '../support.js';
import { randomUUID } from 'node:crypto';
import {
  CompareQuorumSchema, type AgentPrincipal, type Artifact, type CollaborationPresetKind, formatAgentActorKey, type Task, type WaitGroup,
  type WorktreeRecord,
} from '@agora/protocol';
import type { ApprovalHub } from '../approvals/approval-hub.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WaveBudgetTracker } from '../scheduler/wave-budget.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import type { WaitGroupEngine, InternalDependencyRequestItem } from '../waitgroup/waitgroup-engine.js';
import type { WorktreeManager } from '../worktree/worktree-manager.js';
import { registerPlanApprovalGate } from './plan-approval-gate.js';

export interface CollaborationPresetOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly budgetTracker: WaveBudgetTracker;
  readonly waitGroupEngine: WaitGroupEngine;
  readonly approvalHub: ApprovalHub;
  readonly worktreeManager: WorktreeManager;
}

interface Preset {
  readonly waveId: string;
  readonly projectId: string;
  readonly goal: string;
  readonly acceptanceCriteria?: string;
}

export interface ComparePresetInput extends Preset {
  readonly kind: 'compare';
  readonly workerIds: readonly string[];
  readonly useWorktrees?: boolean;
  readonly quorumMode?: 'all' | 'any' | 'count';
  readonly quorumThreshold?: number;
}

export type ReviewPresetInput = Preset & ({ kind: 'review' } | { kind: 'peer' }) & {
  readonly authorWorkerId: string;
  readonly reviewerWorkerId: string;
  readonly targetDir?: string;
}

export interface PlanExecPresetInput extends Preset {
  readonly kind: 'plan-exec';
  readonly plannerAgentId?: string;
  readonly executorWorkerId: string;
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

/** Build each preset with project-local tasks and the same dependency, worktree and approval rules as manual work. */
export class CollaborationPresetService {
  constructor(private readonly services: CollaborationPresetOptions) {}

  // Accepting a report certifies its delivery. Its subject has a separate outcome.
  bindReviewResult(report: Artifact, verdict?: 'accepted' | 'rejected') {
    const { store } = this.services;
    const author = store.getSetting<string>('formalReview:' + report.taskId);
    if (!author) return;
    const candidate = store.listArtifacts(author).at(-1);
    if (!candidate || candidate.verdict !== 'accepted' || store.getTask(author)?.status !== 'succeeded')
      invalid('REVIEW_TARGET_CHANGED', '审核对象已变更，请重新取证');
    if (!['accepted', 'rejected'].includes(verdict ?? '') || !report.evidence?.trim() ||
        (verdict === 'accepted' && report.checksPassed === false))
      invalid('REVIEW_VERDICT_REQUIRED', '正式审核需提交原交付的 verdict 和 evidence，检查失败不得通过');
    store.setSetting('reviewResult:' + report.artifactId, { target: candidate.artifactId, verdict });
  }

  applyReviewResult(manager: AgentPrincipal, report: Artifact) {
    const { store, waitGroupEngine } = this.services;
    const id = store.getSetting<string>('formalReview:' + report.taskId);
    if (!id) return false;
    const result = store.getSetting<{target: string; verdict: 'accepted' | 'rejected'}>('reviewResult:' + report.artifactId);
    const author = required(store.getTask(id), 'Task', id);
    const candidate = store.listArtifacts(id).at(-1);
    if (!result || !candidate || candidate.artifactId !== result.target || candidate.verdict !== 'accepted' ||
        author.status !== 'succeeded') invalid('REVIEW_TARGET_CHANGED', '审核报告与当前交付版本不匹配');
    if (result.verdict === 'accepted') return false;

    const last = store.getSetting<{target: string}>('revisionFeedback:' + id);
    const prior = last && store.getArtifact(last.target);
    const repeated = prior && prior.versionRef === candidate.versionRef && prior.evidence === candidate.evidence &&
      prior.kind === candidate.kind && prior.checksPassed === candidate.checksPassed;
    store.setSetting('revisionFeedback:' + id, { target: result.target, version: candidate.versionRef, note: report.evidence });
    store.updateTask(id, { status: 'ready', bumpRevision: true });
    store.updateTask(report.taskId, { status: 'waiting_dependency', bumpRevision: true });
    const originTurnId = 'review:' + report.artifactId;
    waitGroupEngine.requestInternalDependencies(manager, originTurnId, {
      taskId: report.taskId, originTurnId, quorum: { mode: 'all', threshold: 1 },
      items: [{ targetTaskId: id, handlerAgentId: author.assignee }],
    });
    waitGroupEngine.markOriginTurnEnded(originTurnId);
    store.appendEvent('review.rework_requested', { taskId: id, waveId: author.waveId, reportId: report.artifactId, ...result });
    if (repeated) {
      waitGroupEngine.pauseTask(formatAgentActorKey(manager.agentId), 'hold:' + report.artifactId, id);
      store.setSetting('reviewHold:' + id, '相同版本与证据再次被退回，请补充方向后恢复。');
    }
    return true;
  }

  private assertProjectMember(agentId: string, projectId: string, requiredRole?: 'pm' | 'worker'): AgentPrincipal {
    const p = this.services.store.getPrincipal(agentId);
    if (!p || !p.active) deny(`Agent "${agentId}" is not an active principal`);
    if (p.projectId !== projectId)
      deny(`In-project preset forbids cross-project agent "${agentId}" (project="${p.projectId}" != "${projectId}")`);
    if (requiredRole && p.role !== requiredRole)
      deny(`Agent "${agentId}" must have role "${requiredRole}", got "${p.role}"`);
    return p;
  }

  fromRequest(caller: AgentPrincipal, commandId: string, input: Record<string, unknown>) {
    const field = (key: string) => typeof input[key] === 'string' ? input[key] : undefined;
    const kind = field('kind')?.replace(/^\//, '');
    const base = { waveId: field('waveId') ?? '', projectId: field('projectId') ?? '', goal: field('goal') ?? '',
      acceptanceCriteria: field('acceptanceCriteria') };
    if (kind === 'compare') return this.launch(caller, commandId, {
      ...base, kind, ...CompareQuorumSchema.parse(input), useWorktrees: input.useWorktrees === true,
      workerIds: Array.isArray(input.workerIds) ? input.workerIds.map(String) : [],
    });
    const targetDir = field('targetDir');
    if (kind === 'review' || kind === 'peer') return this.launch(caller, commandId, {
      ...base, kind, targetDir, authorWorkerId: field('authorWorkerId') ?? '', reviewerWorkerId: field('reviewerWorkerId') ?? '',
    });
    if (kind === 'plan-exec') return this.launch(caller, commandId, {
      ...base, kind, targetDir, plannerAgentId: field('plannerAgentId'), executorWorkerId: field('executorWorkerId') ?? '',
      requireHumanPlanApproval: input.requireHumanPlanApproval === true,
    });
    invalid('INVALID_PRESET', 'Unknown collaboration preset');
  }

  launch(
    caller: AgentPrincipal,
    commandId: string,
    input: CollaborationPresetInput,
  ): CollaborationPresetResult {
    const { store, policyGate, budgetTracker, worktreeManager, waitGroupEngine } = this.services;
    const verified = policyGate.assertPrincipalActive(caller);
    if (verified.role === 'worker') deny('Only project PM or Chief may launch collaboration presets');
    if (verified.role === 'pm' && verified.projectId !== input.projectId)
      deny(`PM "${verified.agentId}" cannot launch preset in cross-project "${input.projectId}"`);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = command(store, actorKey, commandId, `preset.${input.kind}`, input, () => {
      const wave = required(store.getWave(input.waveId), 'Wave', input.waveId);
      budgetTracker.assertCanSpawnNewWork(wave.waveId);

      const pm = policyGate.projectCoordinator(input.projectId);
      const criteria = input.acceptanceCriteria ?? `Complete /${input.kind}: ${input.goal}`;

      const { kind, projectId, goal } = input;
      const context = { kind, projectId, waveId: wave.waveId };
      const coordinatorOrWorker = (exclude: string[]) => {
        if (pm.role === 'pm') return pm;
        const worker = store.listPrincipals().find(p => p.role === 'worker' && p.active && p.projectId === projectId &&
          (!p.ownerWaveId || p.ownerWaveId === wave.waveId) && !exclude.includes(p.agentId));
        if (!worker) invalid('WORKER_REQUIRED', '无 PM 时需为计划或汇总安排一位独立 Worker');
        return worker;
      };
      const create = (assignee: string, title: string, options: {
        acceptor?: string; acceptanceCriteria?: string; targetDir?: string; readOnly?: boolean;
      } = {}) => store.createTask({
        waveId: wave.waveId, projectId, assignee, title, acceptor: pm.agentId, acceptanceCriteria: criteria, ...options,
      });
      const worktrees: WorktreeRecord[] = [];
      const launch = (tasks: Task[], waiting: Task, items: InternalDependencyRequestItem[],
        quorum: WaitGroup['quorum'] = { mode: 'all', threshold: items.length }) => {
        const originTurnId = `preset-${kind.replace('-', '')}-${randomUUID().slice(0, 8)}`;
        const { waitGroup, dependencies } = waitGroupEngine.requestInternalDependencies(pm, commandId + ':wg', {
          taskId: waiting.taskId, originTurnId, quorum, items,
        });
        store.updateTask(waiting.taskId, { status: 'waiting_dependency' });
        waitGroupEngine.markOriginTurnEnded(originTurnId);
        const gate = kind === 'plan-exec' && input.requireHumanPlanApproval;
        // Defer plan-gate approval creation until the plan artifact passes independent acceptance.
        // Reserve initialApprovalId for the first accepted revision; never bind taskId as snapshot hash!
        const registeredGate = gate ? registerPlanApprovalGate(store, {
          planTaskId: tasks[0]!.taskId,
          execTaskId: waiting.taskId,
          plannerAgentId: tasks[0]!.assignee,
          handlerAgentId: pm.agentId,
          waveId: wave.waveId,
          projectId,
          goal,
          waitGroupId: waitGroup.waitGroupId,
          gateRequestId: dependencies[1]!.requestId,
        }) : null;
        const receipt = registeredGate ? { approvalId: registeredGate.initialApprovalId } : {};
        store.appendEvent('preset.launched', {
          ...context, taskIds: tasks.map(t => t.taskId), waitGroupId: waitGroup.waitGroupId, ...receipt,
          ...(kind === 'compare' ? { worktreeIds: worktrees.map(w => w.worktreeId) } : {}),
        });
        return { ...context, createdTasks: tasks, waitGroup: store.getWaitGroup(waitGroup.waitGroupId)!, worktrees, ...receipt };
      };

      if (kind === 'compare') {
        const workers = [...new Set(input.workerIds)];
        const { quorumThreshold } = CompareQuorumSchema.parse(input);
        if (quorumThreshold && quorumThreshold > workers.length)
          invalid('INVALID_QUORUM', 'Threshold exceeds the number of distinct candidates');
        if (workers.length < 2) invalid('INVALID_COMPARE_PRESET', '/compare requires at least 2 distinct project workers');
        for (const id of workers) this.assertProjectMember(id, projectId, 'worker');
        const synthesis = create(coordinatorOrWorker(workers).agentId, '[/compare] Synthesize & select best solution: ' + goal, {
          acceptor: pm.role === 'pm' ? policyGate.validatePmTask(pm, { projectId }) : pm.agentId,
        });
        const branches = workers.map((agentId, i) => {
          const task = create(agentId, `[/compare candidate #${i + 1}] ${goal}`);
          store.setSetting('compare:' + task.taskId, true);
          if (input.useWorktrees) {
            const options = { projectId, taskId: task.taskId, agentId };
            worktrees.push(worktreeManager.createWorktree(verified, commandId + ':wt:' + agentId, options).worktree);
          }
          return task;
        });
        const count = quorumThreshold ?? workers.length;
        const quorum: WaitGroup['quorum'] = input.quorumMode === 'any' ? { mode: 'any', threshold: 1 }
          : input.quorumMode === 'count' ? { mode: 'count', threshold: count } : { mode: 'all', threshold: workers.length };
        return launch([synthesis, ...branches], synthesis, branches.map(({ assignee, taskId }) => ({
          handlerAgentId: assignee, targetTaskId: taskId, summary: 'Candidate solution from ' + assignee,
        })), quorum);
      }

      const target = input.targetDir ? { targetDir: input.targetDir } : {};
      if (kind === 'review' || kind === 'peer') {
        const { authorWorkerId, reviewerWorkerId } = input;
        if (authorWorkerId === reviewerWorkerId)
          invalid('INVALID_REVIEW_PRESET', '/review requires distinct authorWorkerId and reviewerWorkerId');
        this.assertProjectMember(authorWorkerId, projectId, 'worker');
        this.assertProjectMember(reviewerWorkerId, projectId, 'worker');
        for (const id of [authorWorkerId, reviewerWorkerId]) {
          const owner = store.getPrincipal(id)?.ownerWaveId;
          if (owner && owner !== wave.waveId) deny('Cannot reuse a temporary Worker from a different wave');
        }
        if (kind === 'peer') {
          const task = create(authorWorkerId, goal, { ...target, acceptor: reviewerWorkerId });
          store.appendEvent('preset.launched', { ...context, taskIds: [task.taskId] });
          return { ...context, createdTasks: [task], waitGroup: null, worktrees };
        }
        const author = create(authorWorkerId, '[/review author] ' + goal, target);
        const reviewer = create(reviewerWorkerId, `[/review independent review] Review ${author.taskId}: ${goal}`, {
          readOnly: true, acceptanceCriteria: `Independent review of ${author.taskId} by ${reviewerWorkerId}`,
        });
        store.setSetting('formalReview:' + reviewer.taskId, author.taskId);
        return launch([author, reviewer], reviewer, [{
          handlerAgentId: authorWorkerId, targetTaskId: author.taskId,
          summary: `Await author artifact from ${author.taskId} before independent review`,
        }]);
      }

      const plannerId = input.plannerAgentId ?? coordinatorOrWorker([input.executorWorkerId]).agentId;
      const planner = this.assertProjectMember(plannerId, projectId);
      this.assertProjectMember(input.executorWorkerId, projectId, 'worker');
      const plan = create(plannerId, '[/plan-exec plan] Design implementation plan: ' + goal, {
        readOnly: true, acceptor: planner.role === 'pm' ? policyGate.validatePmTask(planner, { projectId }) : pm.agentId,
        acceptanceCriteria: 'Produce explicit implementation plan for: ' + goal,
      });
      const execution = create(input.executorWorkerId, '[/plan-exec execute] Execute approved plan: ' + goal, target);
      const items: InternalDependencyRequestItem[] = [{
        handlerAgentId: plannerId, targetTaskId: plan.taskId, summary: `Await accepted plan from ${plan.taskId} before executing`,
      }];
      if (input.requireHumanPlanApproval) items.push({
        handlerAgentId: pm.agentId, contractId: 'human-plan-approval', summary: 'Human plan approval gate for ' + plan.taskId,
      });
      return launch([plan, execution], execution, items);
    });
    return { replayed, ...result };
  }
}
