import { planSummary, type WorkPlan } from '../runtime/work-plan.js';
import { coordinationSummary } from '../runtime/observations.js';
import { taskJobs, type Job } from '../runtime/jobs.js';
import { allocation } from '../runtime/resources.js';
import type { Resource, PoolStatusSnapshot, Task, WorkspaceSnapshot, TurnFinalOutputSummary } from '@agora/protocol';
import { SqlStore } from './sql-store.js';
import { IdentityStore } from './identity.js';
import { TasksStore } from './tasks.js';
import { DependenciesStore } from './dependencies.js';
import { ExecutionsStore } from './executions.js';
import { InteractionsStore } from './interactions.js';
import { CollaborationStore } from './collaboration.js';
import { WorkspaceStore } from './workspace.js';
import type { DeliveryFacts } from './delivery.js';
import type { StoredTask } from './records.js';
import { decorateResolutions } from '../runtime/resolution.js';

export * from './records.js';

/**
 * Records of the steps of a turn: the tools it ran, the locks and intents it took. Nothing reads them once their task is
 * long over. The conversation stays: messages, final replies, decisions and the course of
 * tasks and goals.
 */
export const STEP_EVENTS = ['turn.tool_completed', 'turn.started', 'directory_lock.acquired',
  'execution_intent.created', 'resume_intent.created', 'wait_group.updated', 'approval.answered'] as const;
export { computePayloadHash, type WorkspaceStateStoreOptions } from './sql-store.js';

// Domains contribute stateless methods only. They all run on the same connection,
// transaction stack and event queue. Keep the original prototype API for callers.
export interface WorkspaceStateStore extends
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore {}

export class WorkspaceStateStore extends SqlStore {
  // Only immutable task identities and current link slots are needed by the
  // inventory. Resolving one page never opens the full text of a report.
  resolutionClock() { return this.clock.now(); }
  scheduleResolution(taskId:string,due:number){
    this.db.prepare('INSERT OR IGNORE INTO resolution_due(workspace_id,task_id,due_at) VALUES(?,?,?)').run(this.workspaceId,taskId,due);
  }
  dueResolutions(now:number){
    return this.db.prepare('SELECT task_id,due_at FROM resolution_due WHERE workspace_id=? AND due_at<=? LIMIT 100')
      .all(this.workspaceId,now).map(r=>({taskId:String(r.task_id),due:Number(r.due_at)}));
  }
  takeResolution(taskId:string,due:number){
    return this.change('DELETE FROM resolution_due WHERE workspace_id=? AND task_id=? AND due_at=?',this.workspaceId,taskId,due);
  }
  resolutionOrder() {
    return new Map(this.db.prepare(`SELECT task_id,rowid AS n FROM tasks WHERE workspace_id=? ORDER BY rowid`)
      .all(this.workspaceId).map(r=>[String(r.task_id),Number(r.n)]));
  }
  deliveryOrder(ref:string){
    return Number(this.db.prepare('SELECT rowid AS n FROM artifacts WHERE workspace_id=? AND artifact_id=?')
      .get(this.workspaceId,ref)?.n??0);
  }
  resolutionExclusions(){
    return new Set(this.db.prepare(`SELECT t.task_id FROM tasks t JOIN workspace_settings s ON t.workspace_id=s.workspace_id
      AND (s.key='checkBinding:'||t.task_id||':'||t.revision OR s.key='followUpOnly:'||t.task_id)
      WHERE t.workspace_id=?`).all(this.workspaceId).map(r=>String(r.task_id)));
  }
  resolutionRows() {
    return this.db.prepare(`SELECT r.seq,r.source_ref,r.slot,r.payload_json,r.created_at FROM resolution_events r
      JOIN (SELECT max(seq) AS seq FROM resolution_events WHERE workspace_id=? GROUP BY source_ref,slot) last
      ON last.seq=r.seq WHERE r.workspace_id=? ORDER BY r.seq`).all(this.workspaceId,this.workspaceId);
  }
  resolutionHistory(taskId:string,before=Number.MAX_SAFE_INTEGER) {
    return this.db.prepare(`SELECT seq,source_ref,source_task,target_task,created_at,payload_json FROM resolution_events
      WHERE workspace_id=? AND (source_task=? OR target_task=?) AND seq<? ORDER BY seq DESC LIMIT 31`)
      .all(this.workspaceId,taskId,taskId,before);
  }
  releaseClaims(taskId:string,revision:number,status:string){
    if(!this.getSetting('followUpOnly:'+taskId))return;
    const rows=this.db.prepare(`SELECT source_task,source_ref,slot,payload_json FROM resolution_events
      WHERE workspace_id=? AND seq IN (SELECT max(seq) FROM resolution_events
        WHERE workspace_id=? AND target_task=? GROUP BY source_ref,slot)`)
      .all(this.workspaceId,this.workspaceId,taskId);
    for(const row of rows){
      const change=JSON.parse(String(row.payload_json));
      if(change.kind!=='claim' || (change.target.revision===revision && !['failed','cancelled','timed_out'].includes(status)))continue;
      this.recordResolution(String(row.source_task),String(row.source_ref),String(row.slot),
        {...change,kind:'release',reason:'跟进任务停止或修订变化，已释放认领'},taskId);
    }
  }
  recordResolution(taskId:string,sourceRef:string,slot:string,payload:object,target?:string) {
    const event=this.appendEvent('task.resolution',{taskId,sourceRef,target});
    this.insert('resolution_events',{seq:event.workspaceSeq,sourceRef,sourceTask:taskId,targetTask:target??null,
      slot,payload,createdAt:event.createdAt});
    return event.workspaceSeq;
  }
  /** The last event written before `time`, or 0. */
  lastSeqBefore(time: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(workspace_seq), 0) AS seq FROM events WHERE workspace_id = ? AND created_at < ?')
      .get(this.workspaceId, time) as { seq: number };
    return Number(row.seq);
  }

  /**
   * Removes the step records in `(lo, hi]` of the tasks that ended before `before`, and of the turns without a task
   * whose end `ended` holds. A turn ends after its steps: walking down from the newest window, `ended` gathers the turns
   * that ended before `before` in this window and those above it. A task has ended once its status is final and nothing
   * of it is open: no attempt that runs or waits for reconciliation, no execution intent that is unsettled. Reads only this window, and the tasks that its records name. Returns how many went.
   */
  pruneStepWindow(before: number, lo: number, hi: number, ended: Set<string>): number {
    const types = STEP_EVENTS.map((type) => "'" + type + "'").join(', ');
    const rows = this.db.prepare(`SELECT workspace_seq AS seq, event_type AS type, created_at AS at,
        json_extract(payload_json, '$.taskId') AS task, json_extract(payload_json, '$.turnId') AS turn
      FROM events WHERE workspace_id = ? AND workspace_seq > ? AND workspace_seq <= ? AND event_type IN (${types}, 'turn.terminal')`)
      .all(this.workspaceId, lo, hi) as { seq: number; type: string; at: number; task: unknown; turn: unknown }[];
    for (const row of rows) if (row.type === 'turn.terminal' && row.at < before && typeof row.turn === 'string') ended.add(row.turn);
    const steps = rows.filter((row) => row.type !== 'turn.terminal' && row.at < before);
    const named = [...new Set(steps.map((row) => row.task).filter((task): task is string => typeof task === 'string'))];
    const over = new Set(named.length ? (this.db.prepare(`SELECT t.task_id AS id FROM tasks t WHERE t.workspace_id = $ws
        AND t.task_id IN (SELECT value FROM json_each($ids))
        AND t.status IN ('succeeded', 'failed', 'cancelled', 'timed_out') AND t.updated_at < $before
        AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.workspace_id = $ws AND a.task_id = t.task_id
          AND a.status NOT IN ('succeeded', 'failed', 'cancelled'))
        AND NOT EXISTS (SELECT 1 FROM execution_intents i WHERE i.workspace_id = $ws AND i.task_id = t.task_id
          AND i.status NOT IN ('completed', 'reconciled'))`)
      .all({ ws: this.workspaceId, ids: JSON.stringify(named), before }) as { id: string }[]).map((row) => row.id) : []);
    const gone = steps.filter((row) => typeof row.task === 'string' ? over.has(row.task)
      : row.task === null && typeof row.turn === 'string' && ended.has(row.turn)).map((row) => row.seq);
    if (!gone.length) return 0;
    return Number(this.db.prepare('DELETE FROM events WHERE workspace_id = ? AND workspace_seq IN (SELECT value FROM json_each(?))')
      .run(this.workspaceId, JSON.stringify(gone)).changes);
  }

  // Only a live execution can hold a resource. Reuse the same stop evidence
  // as the scheduler, including uncertain attempts after a daemon restart.
  now() { return this.clock.now(); }
  resourcePeers?: () => Iterable<WorkspaceStateStore>;

  pendingResources() {return this.getSetting<import('../session.js').ResourceReview[]>('session.review')??[]}

  activeJobCount() {
    return Number(this.db.prepare(`SELECT count(*) count FROM workspace_settings s,json_each(s.value) job
      WHERE s.workspace_id=? AND s.key GLOB 'job:*' AND json_extract(job.value,'$.status') IN ('starting','running','stopping')`)
      .get(this.workspaceId)?.count);
  }

  heldResources() {
    const rows = this.db.prepare(`SELECT s.value, t.task_id, t.assignee, e.status
      FROM workspace_settings s JOIN tasks t ON t.workspace_id=s.workspace_id AND t.task_id=substr(s.key,length('resource:')+1)
      JOIN execution_intents e ON e.workspace_id=t.workspace_id AND e.task_id=t.task_id
      WHERE s.workspace_id=? AND s.key GLOB 'resource:*' AND
        (e.status IN ('pending_dispatch','dispatched') OR
         (e.status='needs_reconciliation' AND e.stop_evidence IN ('unknown','running')))`).all(this.workspaceId);
    return rows.flatMap(r=>{
      const claim=this.getSetting<Resource>('allocation:'+r.task_id) ?? JSON.parse(String(r.value)) as Resource;
      return (claim.names??[claim.name]).map(name=>({name,access:claim.access,taskId:String(r.task_id),
        assignee:String(r.assignee),uncertain:r.status==='needs_reconciliation'}));
    });
  }

  resourceBlocker(task:StoredTask, reserve=false) {
    const key='allocation:'+task.taskId;
    const request = this.getSetting<Resource>('resource:' + task.taskId);
    if (!request) {
      if (reserve && this.getSetting(key)) this.setSetting(key,undefined);
      return;
    }
    const {value,busy}=allocation(this,request,task.taskId);
    if (busy) return {uncertain:busy.uncertain || !!busy.unavailable,
      reason:'等待资源 '+(request.names?.join('、')??request.name)+' · '+busy.owner+(busy.uncertain?' 待核对':'')};
    if (reserve) {
      this.setSetting(key,value);
      this.appendEvent('resource.assigned',{taskId:task.taskId,waveId:task.waveId,names:value.names??[value.name]});
    }
  }

  resourceConflict(request: Resource, taskId:string) {
    return allocation(this,request,taskId).busy;
  }

  readonly activity = new Map<string,NonNullable<Task['activity']> & {summary?:string}>();
  quietPolicy:()=>{engineQuietSec?:number;toolQuietSec?:number;jobQuietSec?:number}=()=>({});
  quietAfterMs(taskId:string,jobs:Job[]=taskJobs(this,taskId)) {
    const policy=this.quietPolicy();
    if (jobs.some(j=>j.status==='running'||j.status==='starting'||j.status==='stopping'))
      return 1000*(policy.jobQuietSec??900);
    if (this.activity.get(taskId)?.tools?.count) return 1000*(policy.toolQuietSec??900);
    return 1000*(policy.engineQuietSec??120);
  }
  // Only the current revision can supply delivery evidence. A review reply
  // records participation, never approval of the parent's final version.
  deliveryFacts(tasks: StoredTask[], waveId?: string) {
    const byId = new Map(tasks.map(t => [t.taskId, t]));
    const facts = new Map<string,DeliveryFacts>();
    for (const t of tasks) facts.set(t.taskId, t.helper ? {requestedBy:byId.get(t.helper.parent)?.assignee,workKind:t.helper.action} : {});
    // Bulk-read the small current projections, never the event history or report bodies.
    for (const row of this.db.prepare(`SELECT t.task_id,s.value FROM tasks t JOIN workspace_settings s
      ON s.workspace_id=t.workspace_id AND s.key='acceptance:'||t.task_id||':'||t.revision
      WHERE t.workspace_id=? ${waveId?'AND t.wave_id=?':''}`).iterate(this.workspaceId,...(waveId?[waveId]:[]))) {
      const entry=facts.get(String(row.task_id));
      if(entry) entry.acceptance=JSON.parse(String(row.value));
    }
    const rows = this.db.prepare(`SELECT a.task_id, a.artifact_id, a.verdict, substr(a.evidence,1,180) AS summary,
        (SELECT value FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='checkReceipt:' || a.artifact_id) AS receipt,
        (SELECT value FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='assessment:' || a.attempt_id) AS assessment,
        EXISTS(SELECT 1 FROM workspace_settings WHERE workspace_id=t.workspace_id AND key='implicit:' || a.attempt_id) AS implicit
      FROM artifacts a JOIN tasks t ON a.task_id=t.task_id AND a.workspace_id=t.workspace_id
      JOIN attempts e ON e.attempt_id=a.attempt_id AND e.workspace_id=t.workspace_id AND e.task_id=t.task_id
      WHERE t.workspace_id=? AND e.task_revision=t.revision AND e.status='succeeded' AND t.status='succeeded'
        ${waveId ? 'AND t.wave_id=?' : ''} ORDER BY a.created_at,a.rowid`);
    for (const row of rows.iterate(this.workspaceId, ...(waveId ? [waveId] : []))) {
      const entry = facts.get(String(row.task_id));
      if (!entry) continue;
      entry.artifactId = String(row.artifact_id);
      if(row.receipt){
        const receipt=JSON.parse(String(row.receipt)) as NonNullable<Task['checkReceipt']>;
        const root=facts.get(receipt.rootId)?.acceptance;
        if(root && root.revision===receipt.revision)
          receipt.open=receipt.open.filter(id=>root.items.some(i=>i.findings.some(f=>f.id===id&&f.state!=='resolved')));
        entry.checkReceipt=receipt;
      }
      if(row.summary)entry.summary=String(row.summary);
      entry.assessment = row.assessment ? JSON.parse(String(row.assessment)) : undefined;
      entry.implicit=row.implicit ? true : undefined;
      entry.deliveryState = row.verdict as Task['deliveryState'];
    }
    for (const {taskId,helper,assignee} of tasks) {
      if (helper?.action !== 'review') continue;
      const parent = byId.get(helper.parent);
      const state = facts.get(taskId)?.deliveryState;
      if (!parent || parent.assignee === assignee || (helper.parentRevision ?? 1) !== parent.revision ||
          (state !== 'delivered' && state !== 'accepted')) continue;
      const reviewers = facts.get(parent.taskId)!.reviewers ??= [];
      if (!reviewers.includes(assignee)) reviewers.push(assignee);
    }
    return facts;
  }

  failedReport(taskId:string,attemptId:string) {
    const row=this.db.prepare(`SELECT json_extract(payload_json,'$.finalText') AS body FROM events
      WHERE workspace_id=? AND event_type='turn.terminal' AND json_extract(payload_json,'$.taskId')=?
        AND json_extract(payload_json,'$.attemptId')=? AND NOT json_extract(payload_json,'$.outcomeUnknown')
      ORDER BY workspace_seq DESC LIMIT 1`).get(this.workspaceId,taskId,attemptId);
    return typeof row?.body==='string'?row.body:'';
  }

  armedCaptures() {
    return this.db.prepare("SELECT key FROM workspace_settings WHERE workspace_id=? AND key GLOB 'kb.armed:*'")
      .all(this.workspaceId).map(r=>String(r.key).slice('kb.armed:'.length));
  }

  nextCapture<T>() {
    const row=this.db.prepare(`SELECT value FROM workspace_settings WHERE workspace_id=? AND key GLOB 'kb.capture:*'
      AND json_extract(value,'$.summary.state') IN ('queued','reviewing') ORDER BY rowid LIMIT 1`).get(this.workspaceId);
    return row && JSON.parse(String(row.value)) as T;
  }

  recentCaptures<T>(limit:number) {
    return this.db.prepare(`SELECT value FROM workspace_settings WHERE workspace_id=? AND key GLOB 'kb.capture:*'
      ORDER BY json_extract(value,'$.at') DESC, rowid DESC LIMIT ?`).all(this.workspaceId,limit)
      .map(r=>JSON.parse(String(r.value)) as T);
  }

  // No command handlers or Git probes on the snapshot path.
  panelFacts(tasks:StoredTask[]) {
    const pending=new Map<string,NonNullable<Task['attention']>>();
    const waiting=new Map<string,string[]>();
    const item=(id:string)=>{
      let row=pending.get(id);
      if (!row) pending.set(id,row={execution:0,other:false});
      return row;
    };
    for (const i of this.listExecutionIntents({status:'needs_reconciliation'})) item(i.taskId).execution++;
    for (const {taskId,status} of tasks) if (status==='needs_reconciliation' && !pending.has(taskId)) item(taskId).other=true;
    const rows=this.db.prepare(`SELECT DISTINCT d.requester_task_id AS id,d.target_task_id AS target
      FROM dependencies d JOIN wait_groups w USING(workspace_id,wait_group_id)
      JOIN tasks t ON t.workspace_id=w.workspace_id AND t.task_id=w.task_id AND w.task_revision=t.revision
      WHERE d.workspace_id=? AND w.status='collecting' AND d.stage='requested' AND d.target_task_id IS NOT NULL`).all(this.workspaceId);
    for (const row of rows) {
      const id=String(row.id), ids=waiting.get(id)??[];
      ids.push(String(row.target)); waiting.set(id,ids);
    }
    return {pending,waiting};
  }

  timeline(taskId:string, before:number) {
    return this.db.prepare(`SELECT workspace_seq AS seq,created_at AS at,event_type AS type,payload_json AS data
      FROM events WHERE workspace_id=? AND json_extract(payload_json,'$.taskId')=? AND workspace_seq<?
      AND event_type IN ('turn.tool_completed','reconciliation.required','task.submitted','task.engine_retry','task.helper_interrupted',
        'task.delivery','task.decision','task.checkpoint','task.job','task.stop_review','task.chief_action','task.pause_notice','task.failure_notice','task.inactive','resource.assigned','task.message',
        'reconciliation.completed','task.updated','task.source_read','model.changed','approval.answered')
      ORDER BY workspace_seq DESC LIMIT 101`).all(this.workspaceId,taskId,before)
      .map(row=>({seq:Number(row.seq),at:Number(row.at),type:String(row.type),data:JSON.parse(String(row.data)) as Record<string,unknown>}));
  }

  /** Captures a consistent point-in-time snapshot (`snapshotSeq = N`) for the catch-up of a client that attaches. */
  buildSnapshot(scheduler: PoolStatusSnapshot, residentAgentIds: readonly string[] = [],
    view?: 'tui' | 'refresh', queueReason?: (task:StoredTask)=>string|undefined,
    heldMembers?:(waveId:string)=>{running:string[];uncertain:string[];stalled?:boolean}): WorkspaceSnapshot {
    return this.readSnapshot(() => {
      const snapshotSeq = this.getLatestWorkspaceSeq();
      const outputRows = view === 'refresh' ? [] : this.db.prepare(
        "SELECT workspace_seq, event_type, payload_json, created_at FROM events " +
        "WHERE workspace_id = ? AND workspace_seq <= ? AND event_type IN ('turn.message_final', 'turn.terminal', 'wave.control_report') " +
        "ORDER BY workspace_seq DESC LIMIT 400").all(this.workspaceId, snapshotSeq);

      // Replay in order so the latest explicit message replaces preliminary progress.
      const byTurn = new Map<string, TurnFinalOutputSummary>();
      for (const row of outputRows.reverse()) {
        const p = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        const turnId = row.event_type==='wave.control_report' ? 'wave-control:'+row.workspace_seq : String(p.turnId ?? '');
        const key = turnId || 'seq:' + row.workspace_seq;
        const explicit = row.event_type === 'turn.message_final' || row.event_type==='wave.control_report';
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
      decorateResolutions(this,tasks,facts);
      const panel=this.panelFacts(tasks);
      const held = new Set(this.heldResources().map(r => r.taskId));
      const steering = new Set(this.db.prepare(`SELECT DISTINCT a.task_id AS id FROM inbox_deliveries d
        JOIN attempts a ON a.workspace_id=d.workspace_id AND a.attempt_id=d.lease_attempt_id
        WHERE d.workspace_id=? AND d.status='leased' AND d.turn_lease LIKE 'steer-pending:%'
        AND a.status='running'`).all(this.workspaceId).map(r=>String(r.id)));
      const heldGoals=new Map<string, {running:string[];uncertain:string[]}>();
      const waitingWaves=new Set(tasks.filter(t=>t.status==='waiting_dependency').map(t=>t.waveId));
      const stalls=new Map<string,boolean>();
      if (heldMembers) for (const t of tasks)
        if (t.status==='paused' && waitingWaves.has(t.waveId) && !stalls.has(t.waveId))
          stalls.set(t.waveId,!!heldMembers(t.waveId).stalled);
      const titles = new Map(this.db.prepare('SELECT wave_id,cancelled_by_user,substr(goal,1,120) AS title FROM waves WHERE workspace_id=?')
        .all(this.workspaceId).map(r=>[String(r.wave_id), {title:String(r.title),cancelled:!!r.cancelled_by_user}]));
      const meta = new Map(this.db.prepare(`SELECT key, value FROM workspace_settings
        WHERE workspace_id = ? AND (key GLOB 'checkpoint:*' OR key GLOB 'stopReview:*' OR key GLOB 'job:*' OR key GLOB 'pauseNotice:*' OR key GLOB 'usage:*' OR key GLOB 'resource:*' OR key GLOB 'allocation:*'
          OR key GLOB 'workPlan:*' OR key GLOB 'kb.capture:*' OR key GLOB 'goalControl:*' OR key GLOB 'previousDelivery:*' OR key GLOB 'planningCut:*' OR key GLOB 'files:*' OR key GLOB 'turnError:*' OR key GLOB 'startupError:*' OR key GLOB 'lastCommand:*')`).all(this.workspaceId)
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
          const coordination=coordinationSummary(this,stored,meta);
          if (coordination) task.coordination=coordination;
          const plan=meta.get('workPlan:'+task.waveId) as WorkPlan|undefined;
          if (plan) task.workPlan=planSummary(plan,plan.owner===task.taskId && ['failed','succeeded','cancelled','timed_out'].includes(task.status));
          const control=meta.get('goalControl:'+task.waveId) as Task['goalControl'];
          if (steering.has(task.taskId)) task.steerPending=true;
          if (control) {
            task.goalControl={paused:control.paused,revision:control.revision};
            if (control.paused && heldMembers && !_h && !heldGoals.has(task.waveId)) {
              const {running,uncertain}=heldMembers(task.waveId);
              heldGoals.set(task.waveId,{running,uncertain});
              Object.assign(task.goalControl,{running,uncertain});
            }
          }
          if (!_h && stalls.get(task.waveId))
            task.goalControl={paused:false,revision:control?.revision??0,stalled:true};
          if (panel.waiting.has(task.taskId)) task.waitsFor=panel.waiting.get(task.taskId);
          if (panel.pending.has(task.taskId)) task.attention=panel.pending.get(task.taskId);
          const previous=meta.get('previousDelivery:'+task.taskId) as {taskId:string}|undefined;
          if (previous) task.followUp=previous.taskId;
          if (_h) {
            task.workKind=_h.action;
            task.parentTaskId = _h.parent;
            task.followUp ??= _h.followUp;
          } else {
            const goal=titles.get(task.waveId);
            task.goalTitle=goal?.title;
            const capture=meta.get('kb.capture:'+task.waveId) as {summary:Task['capture']}|undefined;
            if(capture) task.capture=capture.summary;
            if (goal?.cancelled) task.goalIssue='cancelled';
            else if (meta.get('planningCut:'+task.waveId)) task.goalIssue='planning_interrupted';
          }
          const request = meta.get('resource:' + task.taskId) as Resource | undefined;
          if (request && (held.has(task.taskId) || !['succeeded','failed','cancelled','timed_out'].includes(task.status)))
            task.resource = {...(held.has(task.taskId) ? (meta.get('allocation:'+task.taskId) as Resource | undefined) ?? request : request), held:held.has(task.taskId)};
          if (task.status === 'ready' && queueReason) task.queueReason = queueReason(stored);
          if (task.status==='running') {
            const current = this.activity.get(task.taskId);
            if (current) {
              const {summary,...activity} = current;
              task.activity = {...activity,quietAfterMs:this.quietAfterMs(task.taskId,(meta.get('job:'+task.taskId) as Job[])??[])};
              task.summary = summary;
            }
          }
          if (task.status==='waiting_dependency') {
            const joined=new Set(this.listDependencies({requesterTaskId:task.taskId}).filter(d=>d.stage==='requested').map(d=>d.targetTaskId));
            const pending=[...new Set(tasks.filter(t=>(joined.has(t.taskId) || t.helper?.parent===task.taskId && t.helper.parentRevision===task.revision) &&
              !['cancelled','failed','timed_out','succeeded'].includes(t.status)).map(t=>t.assignee))];
            if (stored.helper?.question) task.queueReason='等待委派人解答';
            else if (pending.length) task.queueReason='等待 '+pending.join('、');
          }
          task.progress = meta.get('usage:task:' + task.taskId) as Task['progress'];
          const {artifactId: _id, ...delivery} = facts.get(task.taskId)!;
          Object.assign(task, delivery);
          if (task.status==='needs_reconciliation') task.turnError=meta.get('turnError:'+task.taskId) as Task['turnError'];
          if (task.status === 'failed') {
            task.startupError = meta.get('startupError:' + task.taskId) as Task['startupError'];
            task.turnError = meta.get('turnError:' + task.taskId) as Task['turnError'];
          }
          task.fileCount = meta.get('files:' + task.taskId) as Task['fileCount'];
          task.lastCommand=meta.get('lastCommand:'+task.taskId) as Task['lastCommand'];
          return task;
        }),
        waitGroups: view ? [] : this.listWaitGroups(),
        dependencies: view ? [] : this.listDependencies().map(({ targetTaskId: _tt, summary: _s, ...d }) => d),
        artifacts,
        userInputs: this.listUserInputs(view ? { status: 'pending' } : undefined).map(i=>
          i.status==='pending' && (meta.get('workPlan:'+i.waveId) as WorkPlan|undefined)?.mode==='unattended' &&
            !this.getSetting('reminded:'+i.inputId)?{...i,deferNotice:true}:i),
        executionIntents: view ? [] : this.listExecutionIntents(),
        messages: view ? [] : this.listChannelMessages(undefined, 500),
        messageReceipts: this.messageReceipts(),
        recentTurnOutputs,
        principals: this.listPrincipals(),
        residentAgentIds: [...residentAgentIds],
      };
    });
  }

}

for (const domain of [
  IdentityStore, TasksStore, DependenciesStore, ExecutionsStore,
  InteractionsStore, CollaborationStore, WorkspaceStore,
]) {
  for (const key of Object.getOwnPropertyNames(domain.prototype)) {
    if (key === 'constructor') continue;
    if (key in WorkspaceStateStore.prototype) throw new Error('Duplicate store method: ' + key);
    Object.defineProperty(WorkspaceStateStore.prototype, key, Object.getOwnPropertyDescriptor(domain.prototype, key)!);
  }
}
