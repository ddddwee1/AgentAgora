import { workPlan } from '../runtime/work-plan.js';
import { checkpoint, resumeCheckpoint } from '../runtime/checkpoints.js';
import { userPaused } from '../runtime/goal-control.js';
import type { ReportReader } from '../store/dependencies.js';
import { command } from '../store/command.js';
import { required, invalid, deny, conflict, fields } from '../support.js';
import type { ActorKey, ResumeIntent, TaskStatus, WaitGroup } from '@agora/protocol';
import { type Clock } from '../clock.js';
import { clippedReply, type StoredDependency, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
export interface WaitGroupEvaluationResult {
  readonly waitGroup: WaitGroup;
  readonly adoptedCount: number;
  readonly resumeIntent?: ResumeIntent;
}

const open = (d: StoredDependency) => d.stage === 'requested';

const TERMINAL_FAILED_TASK_STATUSES = new Set<TaskStatus>([
  'failed',
  'timed_out',
  'cancelled',
]);

// A stopped member can return a notice, never an adopted artifact. Whoever waited for it learns why it stopped. Required
// work is still checked at wave settlement, independently of waking the owner.
function failureReply(store: WorkspaceStateStore, dep: StoredDependency) {
  if (!dep.targetTaskId || !(open(dep) || dep.stage === 'rejected')) return false;
  const target = store.getTask(dep.targetTaskId);
  return !!target && TERMINAL_FAILED_TASK_STATUSES.has(target.status);
}

/**
 * Whether `from` waits, directly or through others, for `goal`. A task waits for what it joined, and for the required
 * work it handed out, which it collects before it delivers. A wait that closes such a ring would never end.
 */
export function waitsFor(store: WorkspaceStateStore, from: StoredTask, goal: string) {
  const queue = [from.taskId], seen = new Set<string>();
  for (const id of queue) {
    if (id === goal) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const t = store.getTask(id);
    if (!t || t.status === 'succeeded' || TERMINAL_FAILED_TASK_STATUSES.has(t.status)) continue;
    for (const g of store.listWaitGroups({ taskId: id, status: 'collecting' }))
      for (const d of store.listDependencies({ waitGroupId: g.waitGroupId })) if (open(d) && d.targetTaskId) queue.push(d.targetTaskId);
    for (const c of store.listTasks({ waveId: t.waveId }))
      if (c.required && c.helper?.parent === id && c.helper.parentRevision === t.revision) queue.push(c.taskId);
  }
  return false;
}

/** Why a task ended without a delivery, as far as anyone recorded it. A failed start is always the last thing that happened. */
export const stopReason = (store: WorkspaceStateStore, taskId: string) =>
  store.getSetting<string>('startupError:'+taskId) ?? store.getSetting<string>('turnError:'+taskId) ?? '成员中断，未交付';

// Only adopted replies are injected automatically. Reading a peer report never joins its task.
export function acceptedDependencyResults(store: WorkspaceStateStore, task: StoredTask,
  resumedGroups?: ReadonlySet<string>, recover = false) {
  const targets = new Map<string, boolean>();
  for (const dep of store.listDependencies({ requesterTaskId: task.taskId })) {
    if (!dep.targetTaskId || (dep.stage !== 'adopted' && !failureReply(store, dep))) continue;
    const current = !resumedGroups || resumedGroups.has(dep.waitGroupId);
    if (current || recover) targets.set(dep.targetTaskId, current || !!targets.get(dep.targetTaskId));
  }
  const results = [];
  let remaining = 3072;
  // New results get the prompt space first. Keep previous long reports by reference.
  for (const [taskId, current] of [...targets].sort((a,b) => Number(b[1]) - Number(a[1]))) {
    const child = store.getTask(taskId);
    if (!child || child.waveId !== task.waveId) continue;
    if (child.status !== 'succeeded') {
      // The owner decides what becomes of work that stopped. The reason is all there is to hand on.
      if (current && TERMINAL_FAILED_TASK_STATUSES.has(child.status))
        results.push({taskId,author:child.assignee,status:child.status,reason:stopReason(store,taskId)});
      continue;
    }
    const art = store.listArtifacts(taskId).at(-1);
    if (!art || findTargetTaskInvalidation(store, taskId)) continue;
    const entry = {taskId,versionRef:art.versionRef,author:child.assignee,evidenceRef:art.artifactId,
      assessment:store.getSetting('assessment:'+art.attemptId),
      ...(store.getSetting<boolean>('implicit:'+art.attemptId) && {implicit:true})};
    const size = art.evidence?.length ?? 0;
    if ((!current && size > 384) || size > 1024 ||
        size > remaining || art.evidence?.includes(clippedReply)) {
      const preview = current && remaining > 0 ? art.evidence?.slice(0, Math.min(remaining, 384)) : undefined;
      remaining -= preview?.length ?? 0;
      results.push({ ...entry, ...(preview ? { preview } : {}) });
    } else {
      remaining -= size;
      results.push({ ...entry, evidence: art.evidence });
    }
  }
  return results;
}

type TargetQuery = Parameters<WorkspaceStateStore['targetVersions']>[0];

function invalidTarget(rows: ReturnType<WorkspaceStateStore['targetVersions']>) {
  for (const row of rows) {
    const id = String(row.id);
    const error = (code:string, reason:string) => ({targetTaskId:id, code, message:'Target '+id+' '+reason});
    if (row.status === null) return error('TARGET_TASK_INVALID','does not exist');
    if (row.reconciling || row.status === 'needs_reconciliation')
      return error('TARGET_TASK_RECONCILING','requires reconciliation');
    if (TERMINAL_FAILED_TASK_STATUSES.has(row.status as TaskStatus))
      return error('TARGET_TASK_INVALID','failed or was cancelled');
    if (row.status !== 'succeeded' || !row.artifact || (row.verdict!=='delivered' && row.verdict!=='accepted') ||
        row.produced !== row.revision || row.attempt !== 'succeeded')
      return error('TARGET_TASK_NOT_ACCEPTED','has no valid delivery at its current revision');
  }
  return null;
}

// The index and full-text read see exactly the same live deliveries, including
// the same stale-revision checks as an automatic resume.
export function visibleResults(store: WorkspaceStateStore, task: ReportReader, evidenceRef?: string, currentOnly=false) {
  const adopted = new Set(('taskId' in task ? store.listDependencies({requesterTaskId:task.taskId}) : [])
    .filter(d => d.stage === 'adopted').map(d => d.targetTaskId));
  return store.readableVersions(task, evidenceRef, currentOnly).flatMap(row => {
    if (invalidTarget([row]) || (evidenceRef && row.artifact !== evidenceRef)) return [];
    const taskId = String(row.id);
    const entry = {taskId, author:row.author, versionRef:row.version, evidenceRef:String(row.artifact),
      ...((!('waveId' in task) || row.wave!==task.waveId) &&
        {waveId:row.wave,repoWrite:!!row.repo_write,
          ...(row.author!==('chiefId' in task?task.chiefId:task.assignee) && {action:row.action??'delegate'})}),
      ...(row.implicit && {implicit:true}),
      assessment:row.assessment ? JSON.parse(String(row.assessment)) : undefined,
      adopted:adopted.has(taskId)};
    if (!evidenceRef) return [{...entry,evidence:undefined}];
    return [{...entry, evidence:store.readEvidence(store.getArtifact(evidenceRef)!)}];
  });
}

export function findTargetTaskInvalidation(store: WorkspaceStateStore, targetTaskId: string) {
  return invalidTarget(store.targetVersions({targetTaskId}));
}

export function findResumeTargetsInvalidation(store: WorkspaceStateStore, params: TargetQuery) {
  return invalidTarget(store.targetVersions(params));
}

export function assertResumeTargetsValid(store: WorkspaceStateStore, params: TargetQuery) {
  const rows = store.targetVersions(params);
  const issue = invalidTarget(rows);
  if (issue) conflict(issue.code,issue.message);
  return JSON.stringify(rows);
}

/**
 * A chat delegation has no waiting owner. When it stops without a delivery, Chief takes it over in a task of its
 * own, with the stopped work as its child: from then on the goal turns on what Chief makes of it.
 */
export function adoptStoppedDelegation(store: WorkspaceStateStore, child: StoredTask) {
  const id = store.getSetting<string>('delegatedBy:'+child.taskId);
  const chief = id && store.getPrincipal(id);
  const wave = store.getWave(child.waveId);
  if (child.helper || !child.required || !chief || !chief.active || chief.role !== 'chief' || !wave ||
      wave.cancelledByUser || child.assignee === chief.agentId) return;
  const owner = store.createTask({waveId:child.waveId,projectId:child.projectId,assignee:chief.agentId,
    title:wave.goal,repoWrite:child.repoWrite, targetDir:null,
    acceptanceCriteria:'直接委派的任务未交付。原目标 '+JSON.stringify(wave.goal)+'。原分工 '+JSON.stringify(child.acceptanceCriteria)+
      '。中止原因 '+JSON.stringify(stopReason(store,child.taskId))+'。先核对已有工作，再决定重派、自己完成或如实答复，勿扩大授权。'});
  store.setSetting('chiefTask:'+owner.taskId,true);
  const plan=workPlan(store,child.waveId);
  if(plan?.owner===child.taskId) store.setSetting('workPlan:'+child.waveId,{...plan,owner:owner.taskId,revision:plan.revision+1});
  store.updateTask(child.taskId,{helper:{parent:owner.taskId,parentRevision:owner.revision,action:'delegate'}});
  store.appendEvent('task.helper_interrupted',{waveId:child.waveId,taskId:child.taskId,ownerTaskId:owner.taskId,
    agentId:child.assignee,owner:owner.assignee});
}

export class WaitGroupEngine {
  constructor(private readonly store:WorkspaceStateStore,private readonly clock:Clock) {}

  // Explicit waits in a turn share one wakeup. An automatic collection is
  // separate: it enforces required work even if a previous wait returned early.
  join(parent:StoredTask, originTurnId:string, children:StoredTask[], kind:'any'|'required'='any') {
    const {store} = this;
    return store.transaction(()=>{
      if (!children.length) invalid('EMPTY_JOIN','请指定要等待的成员');
      const existing = kind==='required' ? undefined : store.listWaitGroups({taskId:parent.taskId,originTurnId,status:'collecting'})
        .find(g=>g.taskRevision===parent.revision && g.quorum.mode==='any');
      if (existing?.originTurnEnded) conflict('TURN_ENDED','本轮已结束');
      const seen = new Set(existing ? store.listDependencies({waitGroupId:existing.waitGroupId}).map(d=>d.targetTaskId) : []);
      const fresh = children.filter(child=>{
        if (child.taskId===parent.taskId || child.waveId!==parent.waveId) deny('只能等待本目标内的其他任务');
        if (seen.has(child.taskId)) return false;
        seen.add(child.taskId);
        return true;
      });
      if (!fresh.length) return existing!;
      const group = existing ?? store.createWaitGroup({
        taskId:parent.taskId,taskRevision:parent.revision,originTurnId,
        quorum:kind==='any' ? {mode:'any',threshold:1} : {mode:'all',threshold:fresh.length},
      });
      for (const child of fresh) store.createDependency({
        waitGroupId:group.waitGroupId, requesterTaskId:parent.taskId, requesterAgentId:parent.assignee,
        handlerAgentId:child.assignee, targetTaskId:child.taskId,
      });
      for (const child of fresh) if (child.status==='succeeded') this.onTargetTaskSucceeded(child.taskId);
      return group;
    });
  }

  unjoined(parent: StoredTask, requiredOnly=true) {
    const pending = this.store.listTasks({waveId:parent.waveId}).filter(t => (!requiredOnly || t.required) && t.helper?.background &&
      t.helper.parent === parent.taskId && t.helper.parentRevision === parent.revision);
    if (!pending.length) return [];
    const joined = new Set(this.store.listDependencies({requesterTaskId:parent.taskId})
      .filter(d=>d.stage!=='cancelled').map(d=>d.targetTaskId));
    return pending.filter(t => !joined.has(t.taskId));
  }

  markOriginTurnEnded(turnId: string, completedTaskId?: string, read?: ReadonlySet<string>): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      // Background controls when the caller can work, not whether it owns the result.
      // Join before settling the turn, even when a fast child has already finished.
      const parent = completedTaskId && this.store.getTask(completedTaskId);
      if (parent && (parent.status === 'running' || (parent.status === 'paused' && parent.prePauseStatus === 'running'))) {
        const pending = this.unjoined(parent);
        // An explicit subset is the current barrier. Remaining required work
        // is still joined before final delivery, not added to that subset.
        const subset=this.store.getSetting('waitSubset:'+turnId);
        if (!subset) for (const child of pending) this.join(parent,turnId,[child],'required');
        if (pending.length && subset) read=undefined; // unseen required work must still rejoin
        if (subset) this.store.setSetting('waitSubset:'+turnId,undefined);
      }
      const groups = this.store.listWaitGroups({ originTurnId: turnId });
      const results: WaitGroupEvaluationResult[] = [];
      for (const wg of groups) {
        this.store.updateWaitGroup(wg.waitGroupId, { originTurnEnded: true });
        const task = this.store.getTask(wg.taskId);
        if (task && wg.status === 'collecting') {
          // A confirmed reply may incorporate results retrieved in this very
          // turn. A list, preview or stale revision is not such a receipt.
          if (read?.size && parent && task.taskId===parent.taskId && task.status==='running') {
            const deps = this.store.listDependencies({waitGroupId:wg.waitGroupId});
            if (deps.length && (wg.quorum.mode==='any' || deps.length===wg.quorum.threshold) && deps.every(d => d.stage === 'adopted' && d.targetTaskId &&
                read?.has(this.store.listArtifacts(d.targetTaskId).at(-1)?.artifactId ?? '')) &&
                !findResumeTargetsInvalidation(this.store,{requesterTaskId:task.taskId})) {
              results.push({waitGroup:this.store.updateWaitGroup(wg.waitGroupId,{status:'satisfied'}),adoptedCount:deps.length});
              continue;
            }
          }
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

  pauseTask(actorKey: ActorKey, commandId: string, taskId: string, mode='finish'): { readonly replayed: boolean; readonly paused: boolean } {
    const { replayed, result } = command(this.store, actorKey, commandId, 'task.pause', { taskId, mode }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      if (TERMINAL_FAILED_TASK_STATUSES.has(task.status) || task.status === 'succeeded') return false;
      if (actorKey==='agent:chief' && userPaused(this.store,task)) return true;
      this.store.setSetting('stopReview:'+taskId,undefined);
      this.store.setSetting('pausedBy:'+taskId,actorKey);
      this.store.setSetting('drainTask:'+taskId,mode==='drain'||undefined);
      this.store.setSetting('userPaused:'+taskId,actorKey.startsWith('user:') || undefined);
      if (task.status === 'paused') return true;
      const now = this.clock.now();
      this.store.updateTask(taskId, {
        status: 'paused',
        prePauseStatus: task.status,
        pausedAt: now,
      });
      return true;
    });
    return { replayed, paused: result };
  }

  unpauseTask(
    actorKey: ActorKey,
    commandId: string,
    taskId: string,
  ): { readonly replayed: boolean; readonly evaluations: WaitGroupEvaluationResult[] } {
    const { replayed, result } = command(this.store, actorKey, commandId, 'task.unpause', { taskId }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      // Only an explicit resume may reopen a root whose required replies arrived
      // after its last turn. Adopt existing results without rerunning their authors.
      if (task.status === 'succeeded' && !task.helper && this.store.getWave(task.waveId)?.status === 'succeeded') {
        const last = this.store.listAttempts(taskId).at(-1);
        const replies = this.unjoined(task);
        if (!last?.endedAt || last.status !== 'succeeded' || last.taskRevision !== task.revision ||
            !replies.some(t=>t.updatedAt > last.endedAt!) || replies.some(t=>findTargetTaskInvalidation(this.store,t.taskId)) ||
            !this.store.getPrincipal(task.assignee)?.active) return [];
        const group = this.join(task,last.turnId,replies,'required');
        this.store.updateTask(taskId,{status:'waiting_dependency'});
        this.store.updateWaitGroup(group.waitGroupId,{originTurnEnded:true});
        return [this.evaluateWaitGroup(group.waitGroupId)];
      }
      if (task.status==='needs_reconciliation') {
        this.store.setSetting('userPaused:'+taskId,false);
        this.store.setSetting('pausedBy:'+taskId,undefined);
        this.store.setSetting('drainTask:'+taskId,undefined);
        this.store.updateTask(taskId,{pausedAt:null});
        return [];
      }
      if (task.status !== 'paused') return [];
      const individual=userPaused(this.store,task);
      this.store.setSetting('stopReview:'+taskId,undefined);
      this.store.setSetting('pausedBy:'+taskId,undefined);
      this.store.setSetting('drainTask:'+taskId,undefined);
      const held=checkpoint(this.store,taskId);
      this.store.setSetting('userPaused:'+taskId,undefined);
      if (actorKey!=='agent:chief' && individual && held && ['waiting','offered','declined'].includes(held.state)) {
        this.store.updateTask(taskId,{pausedAt:null});
        return [];
      }
      resumeCheckpoint(this.store,task,actorKey==='agent:chief'?'chief':'用户');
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
            if (latestAttempt.status === 'failed') {
              const hasQueuedResume = this.store
                .listResumeIntents('queued')
                .some((ri) => ri.taskId === taskId && ri.taskRevision === task.revision);
              const latestIntent = this.store
                .listExecutionIntents({ taskId })
                .find((ei) => ei.attemptId === latestAttempt.attemptId);
              const wasUndispatchedRollback =
                latestIntent?.status === 'completed' &&
                latestIntent.stopEvidence === 'stopped_clean' &&
                latestIntent.nativeSessionId === null;
              restoredStatus = hasQueuedResume || wasUndispatchedRollback ? 'ready' : 'failed';
            }
            else if (latestAttempt.status === 'cancelled') restoredStatus = 'cancelled';
            else if (latestAttempt.status === 'succeeded') restoredStatus = 'failed';
            else if (latestAttempt.status === 'needs_reconciliation') restoredStatus = 'needs_reconciliation';
          }
        }
      }
      this.store.updateTask(taskId, {
        status: restoredStatus,
        prePauseStatus: null,
        pausedAt: null,
      });
      return taskGroups.filter(g=>g.status==='collecting').map(g=>this.evaluateWaitGroup(g.waitGroupId));
    });
    return { replayed, evaluations: result };
  }


  onHumanBlockResolved(taskId: string): WaitGroupEvaluationResult[] {
    return this.store.transaction(() => {
      const touched = new Set<string>(
        this.store.listWaitGroups({ taskId, status: 'collecting' }).map((wg) => wg.waitGroupId),
      );
      for (const dep of this.store.listDependencies({ targetTaskId: taskId })) {
        const wg = this.store.getWaitGroup(dep.waitGroupId);
        if (wg?.status === 'collecting') touched.add(wg.waitGroupId);
        for (const reqWg of this.store.listWaitGroups({ taskId: dep.requesterTaskId, status: 'collecting' })) {
          touched.add(reqWg.waitGroupId);
        }
      }
      return [...touched].map((wgId) => this.evaluateWaitGroup(wgId));
    });
  }

  onTargetTaskSucceeded(targetTaskId: string) {
    const edges = this.store.listDependencies({targetTaskId});
    if (!edges.length || findTargetTaskInvalidation(this.store,targetTaskId)) return [];
    return this.store.transaction(()=>{
      for (const dep of edges) if (open(dep)) this.store.updateDependency(dep.requestId,{stage:'adopted'});
      return this.onHumanBlockResolved(targetTaskId);
    });
  }

  recoverOnStartup(): {
    readonly evaluations: WaitGroupEvaluationResult[];
    readonly queuedResumeIntents: ResumeIntent[];
  } {
    return this.store.transaction(() => {
      // Defensive recovery for Crash Point 1 ("已领取续跑尚无外部意图"):
      // if a resume_intent was claimed without a corresponding execution_intent, re-queue it safely ONLY when its WaitGroup is legally satisfied!
      for (const claimed of this.store.listResumeIntents('claimed')) {
        const task = this.store.getTask(claimed.taskId);
        if (!task || task.status === 'succeeded' || task.status === 'cancelled' || task.revision !== claimed.taskRevision) {
          continue;
        }
        const wg = this.store.getWaitGroup(claimed.waitGroupId);
        if (
          !wg ||
          wg.taskId !== claimed.taskId ||
          wg.taskRevision !== claimed.taskRevision ||
          !wg.originTurnEnded ||
          wg.status !== 'satisfied'
        ) {
          continue;
        }
        const taskIntents = this.store.listExecutionIntents({ taskId: claimed.taskId });
        const hasExecutionIntentAfterClaim = taskIntents.some((ei) => ei.createdAt >= claimed.createdAt);
        if (!hasExecutionIntentAfterClaim) {
          this.store.requeueResumeIntent(claimed.intentId);
        }
      }

      const evaluations: WaitGroupEvaluationResult[] = [];
      for (const wg of this.store.listWaitGroups({ status: 'collecting' })) {
        evaluations.push(this.evaluateWaitGroup(wg.waitGroupId));
      }
      return { evaluations, queuedResumeIntents: this.store.listResumeIntents('queued') };
    });
  }

  evaluateWaitGroup(waitGroupId: string): WaitGroupEvaluationResult {
    const {store} = this;
    return store.transaction(() => {
      const wg = required(store.getWaitGroup(waitGroupId),'WaitGroup',waitGroupId);
      const deps = store.listDependencies({waitGroupId});
      const adoptedCount = deps.filter(d=>d.stage==='adopted').length;
      const current = {waitGroup:wg, adoptedCount};
      if (wg.status !== 'collecting') return current;
      const task = store.getTask(wg.taskId);
      if (!task || task.status==='cancelled' || task.revision!==wg.taskRevision)
        return {adoptedCount, waitGroup:store.updateWaitGroup(waitGroupId,{status:'cancelled',unreachableReason:'cancelled'})};

      const any = wg.quorum.mode==='any';
      if (!deps.length || (any ? wg.quorum.threshold!==1 : deps.length!==wg.quorum.threshold))
        return {adoptedCount,waitGroup:store.updateWaitGroup(waitGroupId,{status:'unreachable',unreachableReason:'branch_failed'})};
      const pending:StoredDependency[]=[];
      let answered = adoptedCount;
      for (const dep of deps) {
        if (dep.stage==='adopted') continue;
        if (failureReply(store,dep)) {
          if (open(dep)) store.updateDependency(dep.requestId,{stage:'rejected'});
          answered++;
          continue;
        }
        const target = dep.targetTaskId && store.getTask(dep.targetTaskId);
        if (open(dep) && target && !TERMINAL_FAILED_TASK_STATUSES.has(target.status)) {
          pending.push(dep);
          continue;
        }
        const waitGroup = store.updateWaitGroup(waitGroupId,{status:'unreachable',unreachableReason:'branch_failed'});
        store.appendEvent('wait_group.unreachable',{waitGroupId,taskId:task.taskId,reason:'branch_failed',adoptedCount});
        return {waitGroup, adoptedCount};
      }
      if (!wg.originTurnEnded || answered<wg.quorum.threshold ||
          !['waiting_dependency','running','ready'].includes(task.status) ||
          findResumeTargetsInvalidation(store,{requesterTaskId:task.taskId})) return current;
      // Retire only the outstanding edges, never the tasks. A later reply can
      // be collected by a new wait but cannot mutate this wakeup's results.
      if (any) for (const dep of pending) store.updateDependency(dep.requestId,{stage:'cancelled'});
      const waitGroup = store.updateWaitGroup(waitGroupId,{status:'satisfied'});
      const {intent} = store.insertUniqueResumeIntent(fields(wg,'taskId','waitGroupId','taskRevision'));
      if (task.status !== 'ready' && task.status !== 'running') store.updateTask(task.taskId,{status:'ready'});
      return {waitGroup,adoptedCount,resumeIntent:intent};
    });
  }
}
