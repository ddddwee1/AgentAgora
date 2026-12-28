import { command } from '../store/command.js';
import { required, invalid, deny, conflict, fields } from '../support.js';
import type { ActorKey, ResumeIntent, Task, TaskStatus, WaitGroup } from '@agora/protocol';
import { type Clock } from '../clock.js';
import { reviewMaterial } from '../runtime/review-material.js';
import { clippedReply, type StoredDependency, type StoredTask, type WorkspaceStateStore } from '../store/state-store.js';
import { findPendingMergeReacceptanceForTask } from '../worktree/reacceptance.js';
import { findUnsettledWorktreeOperationForTask, refuseDiscardedCopy } from '../worktree/worktree-manager.js';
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

// A stopped member can return a notice, never an adopted artifact. Required
// work is still checked at wave settlement, independently of waking the owner.
function failureReply(store: WorkspaceStateStore, dep: StoredDependency) {
  if (!dep.targetTaskId || !(open(dep) || dep.stage === 'rejected')) return false;
  const target = store.getTask(dep.targetTaskId);
  return !!target && target.helper?.parent === dep.requesterTaskId &&
    (!target.required || (target.status==='failed' && !!target.helper.replacement)) &&
    TERMINAL_FAILED_TASK_STATUSES.has(target.status);
}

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
    if (!child || child.waveId !== task.waveId || (child.helper?.parent !== task.taskId &&
        (child.projectId !== task.projectId || child.projectEpoch !== task.projectEpoch))) continue;
    if (child.status !== 'succeeded') {
      if (current && !child.required && child.helper?.parent === task.taskId &&
          TERMINAL_FAILED_TASK_STATUSES.has(child.status)) results.push({taskId,author:child.assignee,status:child.status,
            advisory:true,reason:store.getSetting<string>('turnError:'+taskId)});
      // Required stops are described separately, never among accepted results.
      continue;
    }
    const art = store.listArtifacts(taskId).at(-1);
    if (!art || findTargetTaskInvalidation(store, taskId)) continue;
    const material = reviewMaterial(store,child,art.attemptId);
    const engineSwitch = store.getSetting<Task['engineSwitch']>('engineSwitch:'+taskId);
    const entry = {taskId,versionRef:art.versionRef,author:child.assignee,evidenceRef:art.artifactId,
      assessment:store.getSetting('assessment:'+art.attemptId),...(material && {material}),...(engineSwitch && {engineSwitch}),
      ...(store.getSetting<boolean>('localPass:'+art.attemptId) && {localPassed:true})};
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

function invalidTarget(store: WorkspaceStateStore, rows: ReturnType<WorkspaceStateStore['targetVersions']>) {
  for (const row of rows) {
    const id = String(row.id);
    const error = (code:string, reason:string) => ({targetTaskId:id, code, message:'Target '+id+' '+reason});
    if (row.status === null) return error('TARGET_TASK_INVALID','does not exist');
    if (row.conflict || (row.unsettled && findUnsettledWorktreeOperationForTask(store,store.getTask(id)!)))
      return error('WORKTREE_OPERATION_UNKNOWN','has an unsettled worktree or merge conflict');
    if (row.integration) {
      const pending = findPendingMergeReacceptanceForTask(store, store.getTask(id)!);
      if (pending) return error('MERGE_REACCEPTANCE_REQUIRED',pending.reason);
    }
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
// the same stale-revision and worktree checks as an automatic resume.
export function visibleResults(store: WorkspaceStateStore, task: StoredTask, evidenceRef?: string, currentOnly=false) {
  const adopted = new Set(store.listDependencies({requesterTaskId:task.taskId})
    .filter(d => d.stage === 'adopted').map(d => d.targetTaskId));
  return store.readableVersions(task, evidenceRef, currentOnly).flatMap(row => {
    if (invalidTarget(store,[row]) || (evidenceRef && row.artifact !== evidenceRef)) return [];
    const taskId = String(row.id);
    const entry = {taskId, author:row.author, versionRef:row.version, evidenceRef:String(row.artifact),
      ...(row.local_passed && {localPassed:true}),
      assessment:row.assessment ? JSON.parse(String(row.assessment)) : undefined,
      checksPassed:row.checked===null ? undefined : !!row.checked, adopted:adopted.has(taskId)};
    if (!evidenceRef) return [{...entry,evidence:undefined}];
    const art = store.getArtifact(evidenceRef)!;
    const material = reviewMaterial(store,store.getTask(taskId)!,art.attemptId);
    return [{...entry, ...(material && {material}), evidence:store.readEvidence(art)}];
  });
}

export function findTargetTaskInvalidation(store: WorkspaceStateStore, targetTaskId: string) {
  return invalidTarget(store,store.targetVersions({targetTaskId}));
}

export function findResumeTargetsInvalidation(store: WorkspaceStateStore, params: TargetQuery) {
  return invalidTarget(store, store.targetVersions(params));
}

export function assertResumeTargetsValid(store: WorkspaceStateStore, params: TargetQuery) {
  const rows = store.targetVersions(params);
  const issue = invalidTarget(store,rows);
  if (issue) conflict(issue.code,issue.message);
  return JSON.stringify(rows);
}

// Only a confirmed, stopped leaf can be returned to its original owner.
// Notify the owner even if a linked follow-up stops. Never enqueue the child.
export function returnStoppedHelper(store: WorkspaceStateStore, child: StoredTask, reason?: 'missing_report'|'report_failed'|'refused') {
  const helper=child.helper;
  if (!helper || !child.required || helper.replacement || store.getSetting('autoTree:'+child.taskId) ||
      (!reason && store.getSetting('consult:'+child.taskId)) || store.getWave(child.waveId)?.cancelledByUser) return;
  const owner=store.getTask(helper.parent);
  if (!owner || owner.waveId!==child.waveId || owner.revision!==helper.parentRevision ||
      !['ready','waiting_dependency','running','paused'].includes(owner.status) ||
      store.getProject(child.projectId)?.epoch!==child.projectEpoch ||
      store.listTasks({waveId:child.waveId}).some(t=>t.helper?.parent===child.taskId) ||
      store.listUserInputs({taskId:child.taskId,status:'pending'}).length ||
      findUnsettledWorktreeOperationForTask(store,child)) return;
  store.updateTask(child.taskId,{helper:{...helper,replacement:'pending',...(reason==='missing_report' && {missingReport:true}),
    ...(reason==='refused' && {refused:true})}});
  store.appendEvent('task.helper_interrupted',{waveId:child.waveId,taskId:child.taskId,ownerTaskId:owner.taskId,
    agentId:child.assignee,owner:owner.assignee,reason});
}

export function interruptedAssignments(store:WorkspaceStateStore,owner:StoredTask) {
  const failures=store.listTasks({waveId:owner.waveId,status:'failed'});
  const pending=failures.filter(t=>t.helper?.parent===owner.taskId &&
    t.helper.parentRevision===owner.revision && t.helper.replacement==='pending');
  if (!pending.length) return [];
  const facts=store.deliveryFacts(store.listTasks({waveId:owner.waveId}),owner.waveId);
  return pending.filter(t=>!facts.get(t.taskId)?.replacedBy).map(t=>({
    taskId:t.taskId,agent:t.assignee,action:t.helper!.action,
    ...(t.helper!.missingReport && {missingReport:true}),
    ...(t.helper!.refused && {refused:true}),
    ...(failures.some(p=>p.helper?.replacement===t.taskId) && {closed:true}),
    reason:store.getSetting<string>('turnError:'+t.taskId) ?? '成员中断，未交付，按受限处理',
  }));
}

// Explicit operator recovery hands control back to the owner, never to the
// interrupted engine. Only confirmed, stopped leaf failures are eligible.
export function interruptedOwner(store: WorkspaceStateStore, waveId: string) {
  const wave = store.getWave(waveId);
  if (wave?.status!=='failed' || wave.cancelledByUser) return;
  const tasks = store.listTasks({waveId});
  const owner = tasks.find(t=>!t.helper && t.status==='failed');
  // Its own last turn finished, or ended otherwise in the turn in which a required branch failed it. An owner that
  // failed on its own is not resumed here.
  const lastTurn = owner && store.listAttempts(owner.taskId).at(-1);
  if (!owner || !store.getPrincipal(owner.assignee)?.active || !lastTurn || (lastTurn.status!=='succeeded' &&
      !(['cancelled','failed'].includes(lastTurn.status) && store.getSetting('failedWithBranch:'+owner.taskId)===lastTurn.attemptId)) ||
      tasks.some(t=>!['failed','succeeded'].includes(t.status) || store.getSetting('autoTree:'+t.taskId) ||
        store.getProject(t.projectId)?.epoch!==t.projectEpoch || store.getProject(t.projectId)?.status!=='active')) return;
  const ids = new Set(tasks.map(t=>t.taskId));
  if (store.listDirectoryLocks().some(l=>ids.has(l.taskId)) ||
      store.listExecutionIntents().some(i=>ids.has(i.taskId) && ['pending_dispatch','dispatched','needs_reconciliation'].includes(i.status)) ||
      store.listUnsettledWorktreeOperations().some(o=>o.taskId && ids.has(o.taskId)) ||
      store.listUserInputs({status:'pending'}).some(u=>u.taskId && ids.has(u.taskId)) ||
      findResumeTargetsInvalidation(store,{requesterTaskId:owner.taskId})) return;
  const failed = tasks.filter(t=>t!==owner && t.required && t.status==='failed' && !t.helper?.replacement);
  if (!failed.length || tasks.some(t=>t.helper?.replacement==='pending')) return;
  for (const t of failed) {
    const last = store.listAttempts(t.taskId).at(-1);
    const member = store.getPrincipal(t.assignee);
    if (!member || member.role!=='worker' || member.projectId!==t.projectId ||
        (member.tenure==='ephemeral' ? member.ownerWaveId!==waveId : !member.active) ||
        t.helper?.parent!==owner.taskId || t.helper.parentRevision!==owner.revision ||
        tasks.some(other=>other.helper?.parent===t.taskId) ||
        !last || last.status!=='failed' || last.taskRevision!==t.revision ||
        store.getTurnRecord(last.turnId)?.terminalStatus!=='failed' ||
        !store.listExecutionIntents({taskId:t.taskId}).some(i=>i.attemptId===last.attemptId &&
          i.status==='completed' && i.stopEvidence==='stopped_clean') ||
        !store.listDependencies({targetTaskId:t.taskId}).some(d=>d.requesterTaskId===owner.taskId &&
          d.stage==='requested' && store.getWaitGroup(d.waitGroupId)?.unreachableReason==='branch_failed')) return;
  }
  return {owner,failed};
}

// Only a caller can wait on its own children. Child creation rejects ancestor
// assignments, so waiting cannot introduce a reverse edge or a cycle.
export class WaitGroupEngine {
  constructor(private readonly store:WorkspaceStateStore,private readonly clock:Clock) {}

  join(parent:StoredTask, originTurnId:string, children:StoredTask[], separate = false) {
    const {store} = this;
    return store.transaction(()=>{
      if (!children.length) invalid('EMPTY_JOIN','请指定要等待的成员');
      const existing = separate ? undefined : store.listWaitGroups({taskId:parent.taskId,originTurnId,status:'collecting'})
        .find(g=>g.taskRevision===parent.revision);
      if (existing?.originTurnEnded) conflict('TURN_ENDED','本轮已结束');
      const seen = new Set(existing ? store.listDependencies({waitGroupId:existing.waitGroupId}).map(d=>d.targetTaskId) : []);
      const fresh = children.filter(child=>{
        if (child.helper?.parent!==parent.taskId || child.taskId===parent.taskId || child.waveId!==parent.waveId)
          deny('只能等待本任务发出的请求');
        if (seen.has(child.taskId)) return false;
        seen.add(child.taskId);
        return true;
      });
      if (!fresh.length) return existing!;
      const group = existing ? store.extendJoin(existing.waitGroupId,fresh.length) : store.createWaitGroup({
        taskId:parent.taskId,taskRevision:parent.revision,originTurnId,quorum:{mode:'all',threshold:fresh.length},
      });
      for (const child of fresh) store.createDependency({
        waitGroupId:group.waitGroupId, requesterTaskId:parent.taskId, requesterAgentId:parent.assignee,
        handlerAgentId:child.assignee, targetTaskId:child.taskId,
      });
      for (const child of fresh) if (child.status==='succeeded') this.onTargetTaskSucceeded(child.taskId);
      return group;
    });
  }

  private unjoined(parent: StoredTask) {
    const pending = this.store.listTasks({waveId:parent.waveId}).filter(t => t.required && t.helper?.background &&
      t.helper.parent === parent.taskId && t.helper.parentRevision === parent.revision);
    if (!pending.length) return [];
    const joined = new Set(this.store.listDependencies({requesterTaskId:parent.taskId}).map(d=>d.targetTaskId));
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
        if (pending.length && !subset) {
          // Keep each background call together. Other calls can advance before
          // this one finishes. Explicit waits still select their own barrier.
          const explicit = this.store.listWaitGroups({taskId:parent.taskId, originTurnId:turnId, status:'collecting'}).length > 0;
          const batches = new Map<string | undefined, StoredTask[]>();
          for (const child of pending) {
            const id = explicit ? undefined : child.helper?.batchId;
            const batch = batches.get(id);
            if (batch) batch.push(child);
            else batches.set(id, [child]);
          }
          for (const children of batches.values()) this.join(parent, turnId, children, !explicit);
        }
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
            if (deps.length === wg.quorum.threshold && deps.every(d => d.stage === 'adopted' && d.targetTaskId &&
                read?.has(this.store.listArtifacts(d.targetTaskId).at(-1)?.artifactId ?? '')) &&
                !findResumeTargetsInvalidation(this.store,{requesterTaskId:task.taskId}) &&
                !findUnsettledWorktreeOperationForTask(this.store,task)) {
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

  pauseTask(actorKey: ActorKey, commandId: string, taskId: string): { readonly replayed: boolean; readonly paused: boolean } {
    const { replayed, result } = command(this.store, actorKey, commandId, 'task.pause', { taskId }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      if (task.status === 'paused') {
        this.store.setSetting('userPaused:'+taskId,true);
        return true;
      }
      if (TERMINAL_FAILED_TASK_STATUSES.has(task.status) || task.status === 'succeeded') {
        return false;
      }
      const now = this.clock.now();
      this.store.setSetting('userPaused:'+taskId,true);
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
      if (task.status==='failed' && !task.helper && actorKey.startsWith('user:')) {
        const {store} = this;
        const recovery = interruptedOwner(store,task.waveId);
        if (!recovery || recovery.owner.taskId!==taskId)
          conflict('TASK_NOT_RESUMABLE','仅可接续因成员执行中断、已确认停止的负责人任务');
        refuseDiscardedCopy(store, taskId);
        const failures = recovery.failed.map(child=>{
          store.updateTask(child.taskId,{helper:{...child.helper!,replacement:'pending'}});
          for (const d of store.listDependencies({targetTaskId:child.taskId}))
            if (d.requesterTaskId===taskId && d.stage==='requested') store.updateDependency(d.requestId,{stage:'rejected'});
          return {taskId:child.taskId,agent:child.assignee,action:child.helper!.action,
            reason:store.getSetting<string>('turnError:'+child.taskId) ?? '引擎中断，原版本未保存具体原因，按受限处理'};
        });
        // Reactivate only this goal's retired members. Keep their original
        // bindings and rotate identities. No child is scheduled by this action.
        const assigned = new Set(store.listTasks({waveId:task.waveId}).map(t=>t.assignee));
        for (const p of store.listPrincipals()) {
          if (!assigned.has(p.agentId)) continue;
          if (p.active || p.tenure!=='ephemeral' || p.ownerWaveId!==task.waveId) continue;
          if (!p.projectId || store.getProject(p.projectId)?.epoch!==p.projectEpoch)
            conflict('PROJECT_CHANGED','原项目已改变，无法恢复临时成员');
          store.upsertPrincipal({...p,generation:p.generation+1});
        }
        store.setSetting('userPaused:'+taskId,undefined);
        store.setSetting('nextStep:'+taskId,'接续原目标，核对已经完成的工作和仍缺少的交付。');
        store.updateWave(task.waveId,{status:'running'});
        store.appendEvent('wave.status_changed',{waveId:task.waveId,previousStatus:'failed',status:'running'});
        // The user goes on: what failed the old turns, such as a reconciliation that was aborted, is settled.
        store.setSetting('branchFailed:'+taskId,undefined);
        store.updateTask(taskId,{status:'ready'});
        store.appendEvent('task.owner_resumed',{taskId,waveId:task.waveId,failures});
        return store.listWaitGroups({taskId,status:'collecting'}).map(g=>this.evaluateWaitGroup(g.waitGroupId));
      }
      // Only an explicit resume may reopen a root whose required replies arrived
      // after its last turn. Adopt existing results without rerunning their authors.
      if (task.status === 'succeeded' && !task.helper && this.store.getWave(task.waveId)?.status === 'succeeded') {
        const last = this.store.listAttempts(taskId).at(-1);
        const replies = this.unjoined(task);
        if (!last?.endedAt || last.status !== 'succeeded' || last.taskRevision !== task.revision ||
            !replies.some(t=>t.updatedAt > last.endedAt!) || replies.some(t=>findTargetTaskInvalidation(this.store,t.taskId)) ||
            this.store.getSetting('autoTree:' + taskId) || !this.store.getPrincipal(task.assignee)?.active) return [];
        refuseDiscardedCopy(this.store, taskId);
        const group = this.join(task,last.turnId,replies);
        this.store.updateTask(taskId,{status:'waiting_dependency'});
        this.store.updateWaitGroup(group.waitGroupId,{originTurnEnded:true});
        return [this.evaluateWaitGroup(group.waitGroupId)];
      }
      if (task.status==='needs_reconciliation') {
        this.store.setSetting('userPaused:'+taskId,false);
        this.store.updateTask(taskId,{pausedAt:null});
        return [];
      }
      if (task.status !== 'paused') return [];
      this.store.setSetting('userPaused:'+taskId,undefined);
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
            else if (latestAttempt.status === 'succeeded') restoredStatus = 'awaiting_review';
            else if (latestAttempt.status === 'needs_reconciliation') restoredStatus = 'needs_reconciliation';
          }
        }
      }
      // What held the copy back is settled, or it shows again on the next try. A later pause is the user's own.
      const tree = this.store.getSetting<{ issue?: string; blockedAt?: number }>('autoTree:' + taskId);
      if (tree?.issue || tree?.blockedAt) this.store.setSetting('autoTree:' + taskId, { ...tree, issue: undefined, blockedAt: undefined });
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

      if (!deps.length || deps.length!==wg.quorum.threshold)
        return {adoptedCount,waitGroup:store.updateWaitGroup(waitGroupId,{status:'unreachable',unreachableReason:'branch_failed'})};
      let answered = adoptedCount;
      for (const dep of deps) {
        if (dep.stage==='adopted') continue;
        if (failureReply(store,dep)) {
          if (open(dep)) store.updateDependency(dep.requestId,{stage:'rejected'});
          answered++;
          continue;
        }
        const target = dep.targetTaskId && store.getTask(dep.targetTaskId);
        if (open(dep) && target && !TERMINAL_FAILED_TASK_STATUSES.has(target.status)) continue;
        const waitGroup = store.updateWaitGroup(waitGroupId,{status:'unreachable',unreachableReason:'branch_failed'});
        // An owner in the middle of a turn keeps its tools until the turn ends. The dispatcher then keeps
        // its answer and settles the task as failed. Failed at once, its answer was lost.
        const attempt = store.listAttempts(task.taskId).at(-1);
        // A turn whose end is not known yet settles through reconciliation; the wave driver fails it afterwards.
        if (((task.status==='running' || (task.status==='paused' && task.prePauseStatus==='running')) && attempt?.status==='running') ||
            (task.status==='needs_reconciliation' && attempt))
          store.setSetting('branchFailed:'+task.taskId,{attemptId:attempt!.attemptId,revision:task.revision,waitGroupId});
        else if (!TERMINAL_FAILED_TASK_STATUSES.has(task.status) && !['succeeded','needs_reconciliation'].includes(task.status)) {
          // Nothing waits for its questions any more.
          for (const ui of store.listUserInputs({taskId:task.taskId,status:'pending'})) store.expireOrCancelUserInput(ui.inputId,'cancelled');
          store.updateTask(task.taskId,{status:'failed'});
        }
        store.appendEvent('wait_group.unreachable',{waitGroupId,taskId:task.taskId,reason:'branch_failed',adoptedCount});
        return {waitGroup, adoptedCount};
      }
      if (!wg.originTurnEnded || answered!==deps.length ||
          !['waiting_dependency','running','awaiting_review','ready'].includes(task.status) ||
          findUnsettledWorktreeOperationForTask(store,task) ||
          findResumeTargetsInvalidation(store,{requesterTaskId:task.taskId})) return current;
      const waitGroup = store.updateWaitGroup(waitGroupId,{status:'satisfied'});
      const {intent} = store.insertUniqueResumeIntent(fields(wg,'taskId','waitGroupId','taskRevision'));
      if (task.status !== 'ready' && task.status !== 'running') store.updateTask(task.taskId,{status:'ready'});
      return {waitGroup,adoptedCount,resumeIntent:intent};
    });
  }
}
