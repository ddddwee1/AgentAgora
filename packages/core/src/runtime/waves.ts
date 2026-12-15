import { required } from '../support.js';
import type {
  AgentPrincipal, Artifact, Attempt, EngineKind, ResolvedAgoraConfig, WaveRunSummary,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import {
  AgoraCoreError, AlreadyDecidedError, BudgetExhaustedError, EntityNotFoundError, PolicyForbiddenError,
} from '../errors.js';
import { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import { MemberModels } from '../org/models.js';
import { ThreePoolScheduler } from '../scheduler/three-pool-scheduler.js';
import { WaveBudgetTracker } from '../scheduler/wave-budget.js';
import { type StoredTask, type StoredWave, WorkspaceStateStore } from '../store/state-store.js';
import { ParallelWorktrees } from '../worktree/parallel-worktrees.js';
import { formatHumanAnswersSuffix } from './turn-stream.js';
import type { SessionRegistry } from './sessions.js';
import type { AgentRuntimeBinding } from '../org/runtime.js';

import { SimulatedCrashError, taskPool, type RunWaveOptions, type DispatchPromptContext } from './contracts.js';

export interface WaveHost {
  readonly workspaceId: string;
  readonly clock: Clock;
  readonly store: WorkspaceStateStore;
  readonly config: ResolvedAgoraConfig;
  readonly parallel: Pick<ParallelWorktrees, 'advance' | 'instructions'>;
  readonly scheduler: ThreePoolScheduler;
  readonly models: Pick<MemberModels, 'block'>;
  readonly budgetTracker: WaveBudgetTracker;
  hasLiveExecutionsForWave(waveId: string): boolean;
  hasProvider(kind: EngineKind): boolean;
  isReadOnlyTask(task: StoredTask): boolean;
  sweepTimeouts(): Promise<unknown>;
  dispatchCoordinationTurn(agentId: string, input: { waveId?: string; prompt: string; signal?: AbortSignal }): Promise<unknown>;
  dispatchTaskAttempt(taskId: string, input: {
    prompt: (ctx: DispatchPromptContext) => string;
    expectedTaskRevision: number;
    resumeIntentId?: string;
    signal?: AbortSignal;
  }): Promise<unknown>;
}

export function checkArtifactReviewEligibility(store: WorkspaceStateStore,
  art: Artifact,
  task: StoredTask,
): { readonly eligible: true; readonly producingAttempt: Attempt } | { readonly eligible: false; readonly error: Error } {
  const conflict = (code: string, message: string) => ({ eligible: false as const, error: new AgoraCoreError(code, 409, message) });
  if (art.verdict !== 'pending') {
    return { eligible: false, error: new AlreadyDecidedError('Artifact', art.artifactId, art.verdict) };
  }
  const producingAttempt = store.getAttempt(art.attemptId);
  if (!producingAttempt) {
    return { eligible: false, error: new EntityNotFoundError('Attempt', art.attemptId) };
  }
  if (producingAttempt.status === 'running' || producingAttempt.status === 'cancelling') {
    return conflict('ATTEMPT_STILL_RUNNING',
      `Cannot review artifact "${art.artifactId}" while attempt "${art.attemptId}" is still "${producingAttempt.status}"`);
  }
  if (producingAttempt.status !== 'succeeded') {
    return conflict('STALE_ARTIFACT_ATTEMPT',
      `Cannot review artifact "${art.artifactId}" produced by non-succeeded attempt "${art.attemptId}" (status="${producingAttempt.status}")`);
  }
  if (producingAttempt.taskRevision !== task.revision) {
    return conflict('STALE_ARTIFACT_REVISION',
      `Cannot review artifact "${art.artifactId}" from task revision ${producingAttempt.taskRevision} (current revision is ${task.revision})`);
  }
  const latestAttempt = store.listAttempts(task.taskId).at(-1);
  if (latestAttempt && latestAttempt.attemptId !== producingAttempt.attemptId) {
    return conflict('STALE_ARTIFACT_ATTEMPT',
      `Artifact "${art.artifactId}" from superseded attempt "${art.attemptId}" cannot finalize task "${task.taskId}"`);
  }
  const taskWaitGroups = store.listWaitGroups({ taskId: task.taskId });
  const hasOpenWaitGroup = taskWaitGroups.some((wg) => wg.status === 'collecting' && wg.taskRevision === task.revision);
  const producedDuringDependencyTurn = taskWaitGroups.some((wg) => wg.originTurnId === producingAttempt.turnId);
  const hasPendingResume = store
    .listResumeIntents('queued')
    .some((ri) => ri.taskId === task.taskId && ri.taskRevision === task.revision);
  const hasPendingBlockingHuman = store
    .listUserInputs({ taskId: task.taskId, status: 'pending' })
    .some((ui) => ui.isBlocking);
  if (hasOpenWaitGroup || producedDuringDependencyTurn || hasPendingResume || hasPendingBlockingHuman) {
    return conflict('TASK_BLOCKED_ON_DEPENDENCY',
      `Cannot finalize artifact "${art.artifactId}" while task "${task.taskId}" has unresolved blocking dependencies, human inputs, or pending resume`);
  }
  if (task.status !== 'awaiting_review') {
    return conflict('TASK_NOT_AWAITING_REVIEW',
      `Cannot review artifact "${art.artifactId}" while task "${task.taskId}" is in status "${task.status}"`);
  }
  const latestArt = store.listArtifacts(task.taskId).at(-1);
  if (latestArt && latestArt.artifactId !== art.artifactId) {
    return conflict('STALE_ARTIFACT_CANDIDATE',
      `Artifact "${art.artifactId}" has been superseded by newer artifact "${latestArt.artifactId}"`);
  }
  return { eligible: true, producingAttempt };
}

interface DriverOptions {
  host: WaveHost;
  sessions: SessionRegistry;
  agentBindings: ReadonlyMap<string, AgentRuntimeBinding>;
  cancellingWaves: ReadonlySet<string>;
  draining(): boolean;
  scheduleNextTimeoutSweep(): void;
  notifyWaveWakeups(): void;
  waitForWaveWakeup(maxWaitMs: number, signal?: AbortSignal): Promise<void>;
  getLiveExecutionPromisesForWave(id: string): Promise<void>[];
  isProjectPausedOrArchived(id: string): unknown;
  resolveEffectiveTargetDir(task: StoredTask): string | null;
  lockManager: Pick<DirectoryWriteLockManager, 'inspect'>;
}

export class WaveDriver {
  constructor(private readonly context: DriverOptions) {}

  async run(waveId: string, options: RunWaveOptions = {}): Promise<WaveRunSummary> {
    const { store, budgetTracker } = this.context.host;
    required(store.getWave(waveId), 'Wave', waveId);

    const maxTicks = options.maxTicks ?? 500;
    const inFlight = new Set<Promise<void>>();
    const activeTaskIds = new Set<string>();
    const activeCoordAgents = new Set<string>();
    const processedCoordFingerprints = new Set<string>();
    let fatalDispatchError: Error | null = null;

    const isSettleableSummary = (s: WaveRunSummary) =>
      ['succeeded', 'partial_success', 'failed', 'cancelled', 'awaiting_human', 'paused'].includes(s.status);

    const track = (promise: Promise<void>) => {
      inFlight.add(promise);
      void promise.finally(() => {
        inFlight.delete(promise);
        this.context.notifyWaveWakeups();
      });
    };

    const dispatchError = (err: unknown, job?: string) => {
      if (!job && err instanceof SimulatedCrashError) throw err;
      if (err instanceof BudgetExhaustedError) return void budgetTracker.enforceBudgetExhaustion(waveId);
      const missing = err instanceof EntityNotFoundError &&
        (err.message.includes('AgentRuntimeBinding') || err.message.includes('Provider'));
      if (missing || (!job && err instanceof PolicyForbiddenError) ||
          (err instanceof AgoraCoreError && err.code === 'RESIDENT_EVICTION_FAILED')) {
        fatalDispatchError ??= err;
        if (job) processedCoordFingerprints.delete(job);
      } else if (job && err instanceof AgoraCoreError &&
          (err.statusCode === 429 || ['POOL_CAPACITY_EXHAUSTED', 'SESSION_BUSY', 'PROJECT_PAUSED'].includes(err.code))) {
        processedCoordFingerprints.delete(job);
      }
    };

    for (let tick = 0; tick < maxTicks; tick++) {
      if (options.signal?.aborted || this.context.draining()) break;

      await this.context.host.sweepTimeouts();
      if (this.context.draining()) break;
      budgetTracker.enforceBudgetExhaustion(waveId);

      const summaryNow = budgetTracker.evaluateWaveSummary(waveId);
      if (isSettleableSummary(summaryNow) && inFlight.size === 0 && !this.context.host.hasLiveExecutionsForWave(waveId)) {
        return summaryNow;
      }
      const stopped = summaryNow.status === 'awaiting_human' || summaryNow.status === 'cancelled';
      const wave = stopped ? null : store.getWave(waveId)!;
      if (!wave || wave.cancelledByUser || this.context.cancellingWaves.has(waveId)) {
        if (inFlight.size) await Promise.allSettled(inFlight);
        return budgetTracker.evaluateWaveSummary(waveId);
      }

      let dispatchedThisTick = 0;
      let hadTempResourceContention = false;
      if (store.getSetting('root') && !inFlight.size && !this.context.host.hasLiveExecutionsForWave(waveId)) {
        hadTempResourceContention = await this.context.host.parallel.advance(wave, options.signal);
        if (this.context.draining() || options.signal?.aborted || store.getWave(waveId)?.cancelledByUser) break;
      }
      const waveTasks = store.listTasks({ waveId });
      const waveTaskIds = new Set(waveTasks.map((t) => t.taskId));

      const dispatch = (task: StoredTask, resumeIntentId?: string) => {
        const { taskId, revision } = task;
        if (task.status !== 'ready' || activeTaskIds.has(taskId)) return true;
        const readiness = this.checkTaskDispatchReadiness(task, wave);
        if (!readiness.ready) {
          hadTempResourceContention ||= readiness.temporaryContention;
          return true;
        }
        if (budgetTracker.checkBudget(waveId).exhausted) {
          budgetTracker.enforceBudgetExhaustion(waveId);
          return false;
        }
        const adoptions = store.listTaskContractAdoptions(taskId);
        activeTaskIds.add(taskId);
        dispatchedThisTick++;
        track(this.context.host.dispatchTaskAttempt(taskId, {
          prompt: ctx => this.buildTaskPrompt(task, resumeIntentId ? 'resume' : 'initial', adoptions, ctx),
          expectedTaskRevision: revision, ...(resumeIntentId ? { resumeIntentId } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        }).then(() => undefined).catch(err => dispatchError(err)).finally(() => activeTaskIds.delete(taskId)));
        return true;
      };

      // 1. Claim & dispatch queued `resume_intents` (highest priority!)
      const queuedIntents = store.listResumeIntents('queued');
      const tasksWithQueuedResume = new Set<string>();
      for (const ri of queuedIntents) {
        const task = store.getTask(ri.taskId);
        if (!task || task.waveId !== waveId) continue;
        if (task.status === 'cancelled' || task.status === 'succeeded' || task.revision !== ri.taskRevision) {
          store.cancelResumeIntent(ri.intentId);
          continue;
        }
        tasksWithQueuedResume.add(task.taskId);
        if (!dispatch(task, ri.intentId)) break;
      }
      for (const task of waveTasks) {
        if (!tasksWithQueuedResume.has(task.taskId) && !dispatch(task)) break;
      }

      // 3. Dispatch pending PM/Chief coordination items (internal deps, external deps, offers, artifact reviews)
      const coordJobs = this.collectPendingCoordinationJobs(waveId, waveTasks, waveTaskIds);
      for (const job of coordJobs) {
        if (processedCoordFingerprints.has(job.fingerprint)) continue;
        if (activeCoordAgents.has(job.agentId)) continue;
        const principal = store.getPrincipal(job.agentId);
        if (!principal || !principal.active || principal.role === 'worker') continue;
        if (principal.projectId && this.context.isProjectPausedOrArchived(principal.projectId)) continue;
        const binding = this.context.agentBindings.get(job.agentId);
        if (!binding) {
          fatalDispatchError ??= new EntityNotFoundError('AgentRuntimeBinding', job.agentId);
          break;
        }
        if (!this.context.host.hasProvider(binding.engineKind) && store.getSetting('root')) {
          this.context.host.models.block(job.agentId, waveId, 'unavailable');
          break;
        }
        if (!this.context.host.hasProvider(binding.engineKind)) {
          fatalDispatchError ??= new EntityNotFoundError(
            'Provider',
            `${binding.engineKind} (required by ${principal.role} "${job.agentId}")`,
          );
          break;
        }
        const readiness = this.readiness(principal);
        if (!readiness.ready) {
          hadTempResourceContention ||= readiness.temporaryContention;
          continue;
        }
        if (budgetTracker.checkBudget(waveId).exhausted) {
          budgetTracker.enforceBudgetExhaustion(waveId);
          break;
        }

        processedCoordFingerprints.add(job.fingerprint);
        activeCoordAgents.add(job.agentId);
        dispatchedThisTick++;
        track(
          this.context.host.dispatchCoordinationTurn(job.agentId, {
            waveId,
            prompt: job.prompt,
            ...(options.signal ? { signal: options.signal } : {}),
          })
            .then(() => undefined)
            .catch(err => dispatchError(err, job.fingerprint))
            .finally(() => activeCoordAgents.delete(job.agentId)),
        );
      }

      if (inFlight.size) {
        await Promise.race(inFlight);
        if (!fatalDispatchError) continue;
        if (inFlight.size) await Promise.allSettled(inFlight);
      }
      if (fatalDispatchError) throw fatalDispatchError;

      // If there are live executions started outside this runWave loop, wait for them to finish before evaluating!
      const externalInFlight = this.context.getLiveExecutionPromisesForWave(waveId);
      if (externalInFlight.length > 0) {
        await Promise.race(externalInFlight);
        continue;
      }

      if (dispatchedThisTick) continue;
      if (hadTempResourceContention) {
        await this.context.waitForWaveWakeup(500, options.signal);
        continue;
      }
      if (this.context.host.clock !== SystemClock) break;
      const due = this.getNextWaveDeadlineAt(waveId);
      if (due === null) break;
      const waitMs = Math.max(5, Math.min(due - this.context.host.clock.now() + 20, 60_000));
      this.context.scheduleNextTimeoutSweep();
      await this.context.waitForWaveWakeup(waitMs, options.signal);
    }

    if (inFlight.size) await Promise.allSettled(inFlight);
    budgetTracker.enforceBudgetExhaustion(waveId);
    return budgetTracker.evaluateWaveSummary(waveId);
  }

  private getNextWaveDeadlineAt(waveId: string): number | null {
    const tasks = this.context.host.store.listTasks({ waveId });
    const taskMap = new Map(tasks.map((t) => [t.taskId, t]));
    let earliest: number | null = null;
    for (const wg of this.context.host.store.listWaitGroups({ status: 'collecting' })) {
      const task = taskMap.get(wg.taskId);
      if (!task || task.status === 'paused' || wg.deadlineAt === null) continue;
      if (earliest === null || wg.deadlineAt < earliest) earliest = wg.deadlineAt;
    }
    return earliest;
  }

  private checkTaskDispatchReadiness(task: StoredTask, wave: StoredWave) {
    if (!this.context.isProjectPausedOrArchived(task.projectId)) {
      const member = this.context.host.store.getPrincipal(task.assignee);
      if (member?.active) return this.readiness(member, task, wave);
    }
    return { ready: false, temporaryContention: false };
  }

  private readiness({ role, agentId }: AgentPrincipal, task?: StoredTask, wave?: StoredWave) {
    const { sessions, host, lockManager } = this.context;
    const { scheduler } = host;
    const unavailable = (temporaryContention: boolean) => ({ ready: false, temporaryContention });
    const id = host.workspaceId + ':' + agentId;
    if (sessions.isHostSessionTaintedByReconciliation(id)) return unavailable(sessions.closingHostSessions.has(id));
    if (sessions.busyHostSessions.has(id)) return unavailable(true);
    const dir = task && this.context.resolveEffectiveTargetDir(task);
    const lock = dir && lockManager.inspect(dir);
    if (lock) return unavailable(lock.status === 'held');
    const pool = task ? taskPool(role) : role;
    if (!scheduler.canAcquireSlot(pool, wave?.waveId, wave?.budget.maxParallelBranches)) {
      return unavailable(scheduler.hasActiveRoleExecution(pool));
    }
    if (!scheduler.canReserveResidentSlot(id, role)) {
      const roles = ['worker', 'pm', 'chief'] as const;
      return unavailable(roles.some(r => scheduler.hasActiveRoleExecution(r)));
    }
    return { ready: true, temporaryContention: false };
  }

  private buildTaskPrompt(
    task: ReturnType<WorkspaceStateStore['listTasks']>[number],
    mode: 'initial' | 'resume',
    adoptions: ReturnType<WorkspaceStateStore['listTaskContractAdoptions']>,
    ctx: DispatchPromptContext,
  ): string {
    const adoptedSummary = adoptions
      .filter((a) => a.adoptedContractRevision !== null)
      .map((a) => `${a.contractId}@rev${a.adoptedContractRevision}`)
      .join(', ');
    let prompt = `[TASK:${task.taskId} attemptId=${ctx.attemptId} turnId=${ctx.turnId} rev=${ctx.taskRevision} mode=${mode}] ${task.title} | criteria: ${task.acceptanceCriteria}`;
    if (this.context.host.isReadOnlyTask(task)) prompt += ' | 只读任务。不要修改文件或执行写入构建，提交分析或审核报告。';
    const focusPaths = this.context.host.config.projects[task.projectId]?.focusPaths;
    if (!this.context.host.isReadOnlyTask(task) && focusPaths?.length) {
      prompt += ' | focusPaths=' + JSON.stringify(focusPaths) +
        ' 这是主要职责，允许在本仓库内修改必要的关联包、测试和配置。交付时列出跨模块变动、相关负责人和验证结果。';
    }
    prompt += this.context.host.parallel.instructions(task);
    const prior = this.context.host.store.listArtifacts(task.taskId).at(-1);
    if (prior?.verdict === 'rejected') {
      prompt += ' | previousReview=' + JSON.stringify({ version: prior.versionRef, note: prior.verdictNote });
    }
    if (this.context.host.store.getPrincipal(task.assignee)?.role === 'pm') {
      const workers = this.context.host.store.listPrincipals()
        .filter(p => p.role === 'worker' && p.active && p.projectId === task.projectId)
        .map(p => p.agentId);
      prompt += ` | waveId=${task.waveId} projectId=${task.projectId} reviewer=${task.acceptor} | currentWorkers=${JSON.stringify(workers)}`;
    }
    if (mode === 'resume') {
      const results = this.context.host.store.listDependencies({ requesterTaskId: task.taskId }).flatMap(dep => {
        if (dep.stage !== 'adopted' || !dep.targetTaskId) return [];
        const child = this.context.host.store.getTask(dep.targetTaskId);
        if (child?.projectId !== task.projectId || child.waveId !== task.waveId) return [];
        const latest = this.context.host.store.listArtifacts(child.taskId).at(-1);
        return latest?.verdict === 'accepted' ? [{ taskId: child.taskId, versionRef: latest.versionRef, evidence: latest.evidence }] : [];
      });
      if (results.length) prompt += ` | acceptedResults=${JSON.stringify(results)}`;
    }
    if (adoptedSummary) {
      prompt += ` | adopted: ${adoptedSummary}`;
    }
    if (this.context.host.store.getSetting('root')) {
      prompt += ' | 用 agora_handoff(action="submit_artifact") 提交。evidence 字段必须包含给验收人的脱敏交付内容和核验结果，report 请把报告正文写入 evidence。等待依赖时先登记等待。';
    }
    prompt += formatHumanAnswersSuffix(ctx.answeredUserInputs);
    return prompt;
  }

  private collectPendingCoordinationJobs(
    waveId: string,
    waveTasks: ReturnType<WorkspaceStateStore['listTasks']>,
    waveTaskIds: Set<string>,
  ): Array<{ readonly agentId: string; readonly fingerprint: string; readonly prompt: string }> {
    const jobs: Array<{ agentId: string; fingerprint: string; prompt: string }> = [];

    // A. Pending artifact reviews in this wave using the SAME unified final-acceptance eligibility predicate!
    for (const art of this.context.host.store.listArtifacts()) {
      if (art.verdict !== 'pending' || !waveTaskIds.has(art.taskId)) continue;
      const task = waveTasks.find((t) => t.taskId === art.taskId);
      if (!task) continue;
      if (!checkArtifactReviewEligibility(this.context.host.store, art, task).eligible) continue;
      jobs.push({
        agentId: task.acceptor,
        fingerprint: `review:${art.artifactId}`,
        prompt: `[COORD:REVIEW_ARTIFACT] artifactId=${art.artifactId} taskId=${task.taskId} versionRef=${art.versionRef} checksPassed=${String(art.checksPassed)} kind=${art.kind} | criteria: ${task.acceptanceCriteria} | evidence=${JSON.stringify(art.evidence ?? null)}`,
      });
    }

    // B. Unresolved internal dependencies addressed to a PM without externalRequestId yet -> wake PM1
    for (const dep of this.context.host.store.listDependencies()) {
      if (!waveTaskIds.has(dep.requesterTaskId)) continue;
      if (dep.stage !== 'requested' || dep.externalRequestId || dep.targetTaskId || dep.contractId === 'human-plan-approval') {
        continue;
      }
      const wg = this.context.host.store.getWaitGroup(dep.waitGroupId);
      if (wg && wg.status !== 'collecting') continue;
      jobs.push({
        agentId: dep.handlerAgentId,
        fingerprint: `intdep:${dep.requestId}`,
        prompt: `[COORD:INTERNAL_DEP] requestId=${dep.requestId} taskId=${dep.requesterTaskId} contractId=${dep.contractId ?? ''} constraint=${dep.versionConstraint ?? ''} summary=${dep.summary ?? ''}`,
      });
    }

    // C. External dependencies -> wake PM2 on requested/rejected, wake PM1 on offered
    const succeededByProject = new Map<string, string>();
    for (const t of waveTasks) {
      if (t.status === 'succeeded') {
        const prev = succeededByProject.get(t.projectId) ?? '';
        succeededByProject.set(t.projectId, prev ? `${prev},${t.taskId}` : t.taskId);
      }
    }
    const existingTasksByProject = new Map<string, number>();
    for (const t of waveTasks) {
      existingTasksByProject.set(t.projectId, (existingTasksByProject.get(t.projectId) ?? 0) + 1);
    }

    for (const ext of this.context.host.store.listExternalDependencies()) {
      if (ext.internalRequestId) {
        const intDep = this.context.host.store.getDependency(ext.internalRequestId);
        if (intDep && !waveTaskIds.has(intDep.requesterTaskId)) continue;
      }
      if (ext.stage === 'requested' || ext.stage === 'rejected') {
        const doneHash = succeededByProject.get(ext.toProjectId) ?? '';
        const countInProj = existingTasksByProject.get(ext.toProjectId) ?? 0;
        jobs.push({
          agentId: ext.toPmId,
          fingerprint: `ext-provide:${ext.externalRequestId}:stage=${ext.stage}:rej=${ext.rejectedRevisions.join(',')}:done=${doneHash}:cnt=${countInProj}`,
          prompt: `[COORD:EXTERNAL_DEP_INBOUND] externalRequestId=${ext.externalRequestId} contractId=${ext.contractId} constraint=${ext.versionConstraint ?? ''} stage=${ext.stage} rejected=${ext.rejectedRevisions.join(',')} doneTasks=${doneHash} waveId=${waveId}`,
        });
      } else if (ext.stage === 'offered') {
        jobs.push({
          agentId: ext.fromPmId,
          fingerprint: `ext-offer:${ext.externalRequestId}:rev=${ext.offeredRevision ?? ''}`,
          prompt: `[COORD:EXTERNAL_OFFER] externalRequestId=${ext.externalRequestId} internalRequestId=${ext.internalRequestId ?? ''} contractId=${ext.contractId} offeredRevision=${ext.offeredRevision ?? ''} constraint=${ext.versionConstraint ?? ''}`,
        });
      }
    }

    // D. Undelivered answered coordination user_inputs for this wave -> wake the asking coordinator!
    for (const ui of this.context.host.store.listUndeliveredAnsweredUserInputs({ waveId })) {
      if (!ui.taskId.startsWith('coord:')) continue;
      const agentId = ui.hostSessionId.includes(':') ? ui.hostSessionId.split(':').slice(1).join(':') : '';
      if (!agentId) continue;
      jobs.push({
        agentId,
        fingerprint: `coord-answer:${ui.inputId}`,
        prompt: `[COORD:HUMAN_ANSWER] inputId=${ui.inputId} waveId=${waveId}`,
      });
    }

    return jobs;
  }

}
