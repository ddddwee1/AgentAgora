import type { Resource, PoolStatusSnapshot, Task, WorkspaceSnapshot, TurnFinalOutputSummary } from '@agora/protocol';
import { nativeAllowOptions } from '@agora/protocol';
import { SqlStore } from './sql-store.js';
import { IdentityStore } from './identity.js';
import { TasksStore } from './tasks.js';
import { DependenciesStore } from './dependencies.js';
import { ExecutionsStore } from './executions.js';
import { InteractionsStore } from './interactions.js';
import { CollaborationStore } from './collaboration.js';
import { WorktreeStore } from './worktrees.js';
import { WorkspaceStore } from './workspace.js';
import { reviewMaterial } from '../runtime/review-material.js';
import type { StoredTask } from './records.js';
import type { AutomaticTree } from '../worktree/automatic-tree.js';

export * from './records.js';
export { computePayloadHash, type WorkspaceStateStoreOptions } from './sql-store.js';

// Domains contribute stateless methods only. They all run on the same connection,
// transaction stack and event queue. Keep the original prototype API for callers.
export interface WorkspaceStateStore extends
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore, WorktreeStore {}

export class WorkspaceStateStore extends SqlStore {
  // Only a live execution can hold a resource. Reuse the same stop evidence
  // as the scheduler, including uncertain attempts after a daemon restart.
  resourcePeers?: () => Iterable<WorkspaceStateStore>;

  heldResources() {
    const rows = this.db.prepare(`SELECT s.value, t.task_id, t.assignee, t.project_id, e.status
      FROM workspace_settings s JOIN tasks t ON t.workspace_id=s.workspace_id AND t.task_id=substr(s.key,length('resource:')+1)
      JOIN execution_intents e ON e.workspace_id=t.workspace_id AND e.task_id=t.task_id
      WHERE s.workspace_id=? AND s.key GLOB 'resource:*' AND
        (e.status IN ('pending_dispatch','dispatched') OR
         (e.status='needs_reconciliation' AND e.stop_evidence IN ('unknown','running')))`).all(this.workspaceId);
    return rows.map(r => ({...JSON.parse(String(r.value)) as Resource, taskId:String(r.task_id),
      assignee:String(r.assignee), projectId:String(r.project_id), uncertain:r.status==='needs_reconciliation'}));
  }

  resourceBlocker(task:StoredTask) {
    const request = this.getSetting<Resource>('resource:' + task.taskId);
    if (!request) return;
    const busy = this.resourceConflict(request,task.taskId,task.projectId);
    if (busy) return {uncertain:busy.uncertain, reason:'等待资源 '+request.name+' · '+busy.owner+(busy.uncertain?' 待核对':' 占用中')};
  }

  resourceConflict(request: Resource, taskId:string, projectId:string) {
    for (const peer of this.resourcePeers?.() ?? [this]) {
      const owner = peer.heldResources().find(r => r.name === request.name &&
        (peer !== this || r.taskId !== taskId) && (r.access === 'exclusive' || request.access === 'exclusive'));
      if (owner) return {owner: peer !== this ? '其他工作区' : owner.projectId===projectId ? owner.assignee : '其他项目',
        uncertain:owner.uncertain};
    }
  }

  readonly activity = new Map<string,NonNullable<Task['activity']> & {summary?:string}>();
  // Only the current revision can supply delivery evidence. A review reply
  // records participation, never approval of the parent's final version.
  deliveryFacts(tasks: StoredTask[], waveId?: string) {
    const byId = new Map(tasks.map(t => [t.taskId, t]));
    const facts = new Map<string, Pick<Task, 'deliveryState' | 'checksPassed' | 'requestedBy' | 'reviewers' | 'assessment' | 'replacedBy' | 'summary'> & {artifactId?: string}>();
    for (const t of tasks) facts.set(t.taskId, t.helper ? {requestedBy:byId.get(t.helper.parent)?.assignee} : {});
    const rows = this.db.prepare(`SELECT a.task_id, a.artifact_id, a.verdict, a.checks_passed, substr(a.evidence,1,180) AS summary,
        (SELECT value FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='assessment:' || a.attempt_id) AS assessment
      FROM artifacts a JOIN tasks t ON a.task_id=t.task_id AND a.workspace_id=t.workspace_id
      JOIN attempts e ON e.attempt_id=a.attempt_id AND e.workspace_id=t.workspace_id AND e.task_id=t.task_id
      WHERE t.workspace_id=? AND e.task_revision=t.revision AND t.status='succeeded'
        ${waveId ? 'AND t.wave_id=?' : ''} ORDER BY a.created_at,a.rowid`);
    for (const row of rows.iterate(this.workspaceId, ...(waveId ? [waveId] : []))) {
      const entry = facts.get(String(row.task_id));
      if (!entry) continue;
      entry.artifactId = String(row.artifact_id);
      if (row.summary) entry.summary = String(row.summary);
      entry.assessment = row.assessment ? JSON.parse(String(row.assessment)) : undefined;
      entry.deliveryState = row.verdict as Task['deliveryState'];
      entry.checksPassed = row.checks_passed == null ? undefined : !!row.checks_passed;
    }
    for (const {taskId,helper,assignee,readOnly} of tasks) {
      if (!readOnly || helper?.action !== 'review') continue;
      const parent = byId.get(helper.parent);
      const state = facts.get(taskId)?.deliveryState;
      if (!parent || parent.assignee === assignee || (helper.parentRevision ?? 1) !== parent.revision ||
          (state !== 'delivered' && state !== 'accepted')) continue;
      const reviewers = facts.get(parent.taskId)!.reviewers ??= [];
      if (!reviewers.includes(assignee)) reviewers.push(assignee);
    }
    // Only a linked, delivered result may supersede a prior assessment.
    // The original report, checks and attempt remain available in history.
    for (const task of tasks) {
      const entry=facts.get(task.taskId)!;
      const replacement=task.helper?.replacement;
      if (replacement && replacement!=='pending') {
        const later=facts.get(replacement);
        if (later?.artifactId && later.checksPassed!==false && !later.assessment?.includes('failed') &&
            this.listDependencies({targetTaskId:replacement}).some(d=>d.stage==='adopted' && d.requesterTaskId===task.helper!.parent))
          entry.replacedBy=replacement;
      }
      if (!task.helper?.followUp || !entry.artifactId || !entry.assessment?.length ||
          entry.assessment.some(a=>a!=='passed') || entry.checksPassed===false ||
          !['accepted','delivered'].includes(entry.deliveryState??'')) continue;
      const art=this.getArtifact(entry.artifactId);
      if (!art || reviewMaterial(this,task,art.attemptId)?.needsReview) continue;
      // A second failed recheck can itself be followed by a successful one.
      // Walk only the explicit chain of unchanged receipts for this assignment.
      let link=task.helper;
      while (link.followUp && link.priorArtifact) {
        const previous=byId.get(link.followUp);
        const prior=facts.get(link.followUp);
        if (!previous?.helper || prior?.artifactId!==link.priorArtifact || prior.replacedBy ||
            previous.assignee!==task.assignee || previous.waveId!==task.waveId || previous.projectId!==task.projectId ||
            (prior.checksPassed===false && entry.checksPassed!==true)) break;
        prior.replacedBy=task.taskId;
        link=previous.helper;
      }
    }
    return facts;
  }

  /** Captures a consistent point-in-time snapshot (`snapshotSeq = N`) for `agora attach` catch-up. */
  buildSnapshot(scheduler: PoolStatusSnapshot, residentAgentIds: readonly string[] = [],
    view?: 'tui' | 'refresh', queueReason?: (task:StoredTask)=>string|undefined,
    resumeOwner?: (task:StoredTask)=>boolean): WorkspaceSnapshot {
    return this.readSnapshot(() => {
      const snapshotSeq = this.getLatestWorkspaceSeq();
      const outputRows = view === 'refresh' ? [] : this.db.prepare(
        "SELECT workspace_seq, event_type, payload_json, created_at FROM events " +
        "WHERE workspace_id = ? AND workspace_seq <= ? AND event_type IN ('turn.message_final', 'turn.terminal') " +
        "ORDER BY workspace_seq DESC LIMIT 400").all(this.workspaceId, snapshotSeq);

      // Replay in order so the latest explicit message replaces preliminary progress.
      const byTurn = new Map<string, TurnFinalOutputSummary>();
      for (const row of outputRows.reverse()) {
        const p = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const turnId = String(p.turnId ?? '');
        const key = turnId || 'seq:' + row.workspace_seq;
        const explicit = row.event_type === 'turn.message_final';
        const text = String((explicit ? p.text : p.turnError ?? p.finalText) ?? '');
        if (!text || (!explicit && byTurn.has(key))) continue;
        byTurn.set(key, {
          workspaceSeq: Number(row.workspace_seq), turnId, text, createdAt: Number(row.created_at),
          taskId: typeof p.taskId === 'string' ? p.taskId : null,
          agentId: typeof p.agentId === 'string' ? p.agentId : null,
        });
      }
      const recentTurnOutputs = [...byTurn.values()]
        .sort((a, b) => a.workspaceSeq - b.workspaceSeq)
        .slice(-200);

      const artifacts = view ? [] : this.listArtifacts();
      const tasks = this.listTasks();
      const facts = this.deliveryFacts(tasks);
      const held = new Set(this.heldResources().map(r => r.taskId));
      const titles = new Map(this.db.prepare('SELECT wave_id,substr(goal,1,120) AS title FROM waves WHERE workspace_id=?')
        .all(this.workspaceId).map(r=>[String(r.wave_id), String(r.title)]));
      const meta = new Map(this.db.prepare(`SELECT key, value FROM workspace_settings
        WHERE workspace_id = ? AND (key GLOB 'autoTree:*' OR key GLOB 'usage:*' OR key GLOB 'resource:*'
          OR key GLOB 'files:*' OR key GLOB 'turnError:*' OR key GLOB 'startupError:*' OR key GLOB 'checkResult:*')`).all(this.workspaceId)
        .map(row => [String(row.key), JSON.parse(String(row.value)) as unknown]));
      return {
        workspaceId: this.workspaceId,
        daemonEpoch: this.daemonEpoch,
        snapshotSeq,
        usage: meta.get('usage:workspace') as WorkspaceSnapshot['usage'],
        capturedAt: this.clock.now(),
        scheduler,
        waves: view ? [] : this.listWaves().map(({ activeIntervalStartedAt: _a, cancelledByUser: _c, ...w }) => w),
        tasks: tasks.map((stored): Task => {
          const { prePauseStatus: _p, pausedAt: _pa, targetDir: _td, helper: _h, ...task } = stored;
          if (_h) {
            task.parentTaskId = _h.parent;
            task.followUp = _h.followUp;
          } else task.goalTitle = titles.get(task.waveId);
          const request = meta.get('resource:' + task.taskId) as Resource | undefined;
          if (request && (held.has(task.taskId) || !['succeeded','failed','cancelled','timed_out'].includes(task.status)))
            task.resource = {...request, held:held.has(task.taskId)};
          if (task.status === 'ready' && queueReason) task.queueReason = queueReason(stored);
          if (task.status==='running') {
            const current = this.activity.get(task.taskId);
            if (current) {
              const {summary,...activity} = current;
              task.activity = activity;
              task.summary = summary;
            }
          }
          if (task.status==='waiting_dependency') {
            const pending=tasks.filter(t=>t.helper?.parent===task.taskId && t.helper.parentRevision===task.revision &&
              !['cancelled','failed','timed_out','succeeded'].includes(t.status)).map(t=>t.assignee);
            if (stored.helper?.question) task.queueReason='等待委派人解答';
            else if (pending.length) task.queueReason='等待 '+pending.join('、');
          }
          task.progress = meta.get('usage:task:' + task.taskId) as Task['progress'];
          const {artifactId: _id, ...delivery} = facts.get(task.taskId)!;
          Object.assign(task, delivery);
          if (task.status === 'failed') {
            if (!stored.helper && resumeOwner?.(stored)) task.resumeOwner = true;
            task.startupError = meta.get('startupError:' + task.taskId) as Task['startupError'];
            task.turnError = meta.get('turnError:' + task.taskId) as Task['turnError'];
          }
          task.fileCount = meta.get('files:' + task.taskId) as Task['fileCount'];
          task.lastCheck = meta.get('checkResult:' + task.taskId) as Task['lastCheck'];
          const data = meta.get('autoTree:' + task.taskId) as AutomaticTree | undefined;
          if (!data || typeof data === 'string') return task;
          return { ...task, worktree: { id: data.id, issue: data.issue,
            phase: data.approved ? 'approved' : data.verify ? 'verifying' : data.prepared ? 'writing' : 'preparing' } };
        }),
        waitGroups: view ? [] : this.listWaitGroups(),
        dependencies: view ? [] : this.listDependencies().map(({ targetTaskId: _tt, summary: _s, ...d }) => d),
        artifacts,
        approvals: this.listApprovals(view ? { decisionState: 'pending' } : undefined).map(({ hostSessionId: _h, options, ...a }) =>
          ({ ...a, allowOptions: nativeAllowOptions(options) })),
        userInputs: this.listUserInputs(view ? { status: 'pending' } : undefined),
        executionIntents: view ? [] : this.listExecutionIntents(),
        messages: view ? [] : this.listChannelMessages(undefined, 500),
        recentTurnOutputs,
        principals: this.listPrincipals(),
        projects: view ? [] : this.listProjects(),
        residentAgentIds: [...residentAgentIds],
      };
    });
  }

}

for (const domain of [
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore, WorktreeStore,
]) {
  for (const key of Object.getOwnPropertyNames(domain.prototype)) {
    if (key === 'constructor') continue;
    if (key in WorkspaceStateStore.prototype) throw new Error('Duplicate store method: ' + key);
    Object.defineProperty(WorkspaceStateStore.prototype, key, Object.getOwnPropertyDescriptor(domain.prototype, key)!);
  }
}
