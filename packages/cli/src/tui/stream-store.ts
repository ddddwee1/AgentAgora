import { isDeepStrictEqual } from 'node:util';
import { continuesTurn, conversationPage, dividerIndices, type TranscriptMessage } from './history.js';
import { goalOverview } from './results.js';
import { orgTree, type OrgTreeNode } from './org-tree.js';
export type { OrgTreeNode } from './org-tree.js';
import type {
  PersistentWorkspaceEvent,
  PoolStatusSnapshot,
  TransientStreamDelta,
  WorkspaceSnapshot,
} from '@agora/protocol';
import { planPreview, rowText, transcriptRows, type TranscriptRow } from './markdown.js';

const RUNNING = '…（回复进行中，前文将在完成后显示）';
// The newest messages stay complete, however long they are. Older ones only count towards the line limit.
const KEPT_MESSAGES = 12;

interface Message extends TranscriptMessage {
  // Model output has a turnId, and gains a sequence number once finalized.
  seq?: number;
  /** Its start was cut off. The records hold all of it under the same number. */
  partial?: boolean;
}
interface Fragment extends Message {
  localOnly?:boolean;
  // A missing separator starts a message. Internal storage cuts must not add Markdown line breaks.
  join?: '' | '\n';
}

export interface DockApprovalItem {
  readonly approvalId: string;
  readonly summary: string;
  readonly targetKind: string;
  readonly allowOptions?: readonly string[];
  readonly receivedAtMs: number;
}

export interface DockUserInputItem {
  readonly inputId: string;
  readonly taskId: string;
  readonly summary: string;
  readonly receivedAtMs: number;
}

export interface TuiBackpressureMetrics {
  readonly maxPendingDeltas: number;
  readonly maxLinesPerSession: number;
  queuePeak: number;
  droppedTransientDeltas: number;
  receivedTransientDeltas: number;
  receivedPersistentEvents: number;
  priorityFlushes: number;
  coalescedFlushes: number;
}

type Activity = NonNullable<WorkspaceSnapshot['tasks'][number]['activity']>;

// Show an owner's most recently active descendant when the owner has yielded.
// Never attribute a peer's work or a different goal's counters to this chat.
export function chatProgress(state:Pick<TuiViewState,'tasks'|'activity'>, focus:string) {
  const {tasks=[],activity={}}=state;
  const own=activity[focus];
  if (own) return {...own,agentId:focus,waveId:tasks.find(t=>t.assignee===focus && t.status==='running')?.waveId};
  const waiting=tasks.filter(t=>t.assignee===focus && (t.status==='waiting_dependency' || t.status==='ready'));
  if (!waiting.length) return;
  const active=tasks.filter(t=>t.status==='running' && activity[t.assignee]);
  if (active.length) {
    const byId=new Map(tasks.map(t=>[t.taskId,t]));
    active.sort((a,b)=>activity[b.assignee]!.at-activity[a.assignee]!.at);
    for (const task of active) {
      let parent=task.parentTaskId;
      while (parent) {
        const t=byId.get(parent);
        if (!t || t.waveId!==task.waveId) break;
        if (waiting.includes(t)) return {...activity[task.assignee]!,agentId:task.assignee,waveId:task.waveId};
        parent=t.parentTaskId;
      }
    }
  }
  const queued=waiting.find(t=>t.queueReason?.startsWith('等待前置目标'));
  if (queued) return {agentId:focus,waveId:queued.waveId,phase:queued.queueReason!,at:queued.updatedAt,
    since:queued.updatedAt,waiting:true as const,lastMessageAt:undefined,completedTools:undefined};
}

export interface TuiViewState {
  readonly activeReorg?: WorkspaceSnapshot['activeReorg'];
  readonly retired?: readonly string[];
  readonly profiles?: WorkspaceSnapshot['profiles'];
  readonly models?: WorkspaceSnapshot['models'];
  readonly tasks?: WorkspaceSnapshot['tasks'];
  readonly projectIds?:string[];
  readonly goal?: ReturnType<typeof goalOverview>;
  readonly usage?: WorkspaceSnapshot['usage'];
  readonly activity?: Record<string, Activity>;
  readonly workspaceId: string;
  readonly daemonEpoch: number;
  readonly lastSeq: number;
  readonly scheduler: PoolStatusSnapshot;
  readonly orgNodes: readonly OrgTreeNode[];
  readonly focusedAgentId: string | null;
  readonly focusedIndex: number;
  readonly scrollOffset: number;
  readonly focusedLines: readonly string[];
  readonly focusedRows: readonly TranscriptRow[];
  readonly planView?: 'brief' | 'full';
  readonly totalFocusedLines: number;
  readonly pendingApprovals: readonly DockApprovalItem[];
  readonly pendingUserInputs: readonly DockUserInputItem[];
  readonly metrics: TuiBackpressureMetrics;
  readonly renderVersion: number;
  /** Set while the background service cannot be reached. Everything else on the screen is then as old as the disconnect. */
  readonly offline?: string;
}

export interface TuiStreamStoreOptions {
  /** Bounded pending transient delta queue cap (drops oldest transient delta when full; NEVER drops persistent events!). */
  readonly maxPendingDeltas?: number;
  /** Lines retained per agent session in memory. The newest messages may exceed it tenfold, so that a long reply stays whole. */
  readonly maxLinesPerSession?: number;
  /** Maximum characters kept per line in the ring buffer. */
  readonly maxCharsPerLine?: number;
  /** Coalesced transient flush interval in ms (defaults to 33ms ≈ 30 fps per Rev 2.3 §8.1). */
  readonly flushIntervalMs?: number;
}

function firstQuestion(questions: unknown): unknown {
  const first: unknown = Array.isArray(questions) ? questions[0] : null;
  return first && typeof first === 'object' && 'question' in first ? first.question : undefined;
}

function agentIdFromHostSession(hostSessionId: string): string {
  const idx = hostSessionId.indexOf(':');
  return idx >= 0 ? hostSessionId.slice(idx + 1) : hostSessionId;
}

/** Flush priority events immediately. Coalesce only transient deltas and evict the oldest on overflow. */
export class TuiStreamStore {
  private readonly maxPendingDeltas: number;
  private readonly maxLinesPerSession: number;
  private readonly maxCharsPerLine: number;
  private readonly flushIntervalMs: number;

  private snapshot: Pick<WorkspaceSnapshot, 'workspaceId' | 'daemonEpoch' | 'profiles' | 'models' | 'tasks' | 'projectIds' | 'activeReorg' | 'usage'>;
  private lastSeq: number;
  private scheduler: PoolStatusSnapshot;
  private principals: WorkspaceSnapshot['principals'] = [];
  private residentSet = new Set<string>();
  private runningAgents = new Set<string>();
  private activity = new Map<string, Activity>();
  private noteProgress(id: string, phase: string, at: number, counts?:Partial<Activity>) {
    const prior = this.activity.get(id);
    if (!counts && prior && prior.phase === phase && at - prior.at < 1000) return;
    this.activity.set(id, { ...prior, phase, at, since: prior?.since ?? at, ...counts });
    this.cachedViewState = null;
  }
  private readonly closedTurns = new Map<string, string>();
  private readonly lastFinal = new Map<string, { turnId: string; text: string }>();

  /** Bounded per-agent live line buffer (oldest lines evicted past `maxLinesPerSession`). */
  private readonly sessionLines = new Map<string, Fragment[]>();
  /** Only keep parsed blocks still present in the current member's viewport buffer. */
  private layoutCache = new Map<string, {rows: TranscriptRow[]; foldable: boolean}>();
  private expanded?: string;
  private selectedFold?: string;
  private openedPlan?: string;
  /** Bounded per-agent historical pages loaded via `workspace.events_page` (preserved while browsing history). */
  private readonly sessionHistoryLines = new Map<string, Message[]>();
  /** Up to this event the screen may lack messages of an agent. It has everything that is newer. */
  private readonly historyCursors = new Map<string, number>();
  private readonly openedAt: number;
  private get maxHistoryMessages() { return Math.max(this.maxLinesPerSession * 8, 200); }
  /** Bounded transient delta queue flushed on 33ms timer. */
  private readonly pendingDeltas: TransientStreamDelta[] = [];

  private readonly pendingApprovals = new Map<string, DockApprovalItem>();
  private readonly pendingUserInputs = new Map<string, DockUserInputItem>();
  private readonly listeners = new Set<() => void>();

  private orgNodes: OrgTreeNode[] = [];
  private focusedIndex = 0;
  private scrollOffset = 0;
  private viewportWidth = 0;
  private viewportHeight = 1;
  private renderVersion = 0;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private transientDirty = false;
  private offline?: string;
  private goal?: ReturnType<typeof goalOverview>;
  private cachedViewState: TuiViewState | null = null;

  readonly metrics: TuiBackpressureMetrics;

  constructor(initialSnapshot: WorkspaceSnapshot, options: TuiStreamStoreOptions = {}) {
    this.maxPendingDeltas = options.maxPendingDeltas ?? 256;
    this.maxLinesPerSession = options.maxLinesPerSession ?? 200;
    this.maxCharsPerLine = Math.max(1, options.maxCharsPerLine ?? 512);
    this.flushIntervalMs = options.flushIntervalMs ?? 33;

    this.metrics = {
      maxPendingDeltas: this.maxPendingDeltas,
      maxLinesPerSession: this.maxLinesPerSession,
      queuePeak: 0,
      droppedTransientDeltas: 0,
      receivedTransientDeltas: 0,
      receivedPersistentEvents: 0,
      priorityFlushes: 0,
      coalescedFlushes: 0,
    };

    this.snapshot = initialSnapshot;
    this.openedAt = this.lastSeq = initialSnapshot.snapshotSeq;
    this.scheduler = initialSnapshot.scheduler;
    this.applySnapshot(initialSnapshot, false);
  }

  start(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      this.flushTransientDeltas();
    }, this.flushIntervalMs);
    this.flushTimer.unref();
  }

  stop(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.listeners.clear();
    this.lastFinal.clear();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private syncSnapshot(snapshot: WorkspaceSnapshot, merge: boolean) {
    const { workspaceId, daemonEpoch, profiles, models, tasks, activeReorg } = snapshot;
    this.snapshot = { workspaceId, daemonEpoch, profiles, models, tasks, projectIds:snapshot.projectIds,activeReorg, usage: snapshot.usage };
    this.goal=goalOverview(tasks);
    this.lastSeq = Math.max(this.lastSeq, snapshot.snapshotSeq);
    this.scheduler = snapshot.scheduler;
    this.principals = snapshot.principals ?? (merge ? this.principals : []);
    this.residentSet = new Set(snapshot.residentAgentIds ?? []);
    for (const task of tasks) if (task.status==='running' && task.activity) {
      this.runningAgents.add(task.assignee);
      if ((this.activity.get(task.assignee)?.at ?? -1)<=task.activity.at)
        this.activity.set(task.assignee,task.activity);
    }

    this.pendingApprovals.clear();
    for (const { approvalId, summary, targetKind, allowOptions, decisionState } of snapshot.approvals) {
      if (decisionState !== 'pending') continue;
      this.pendingApprovals.set(approvalId, { approvalId, summary, targetKind, allowOptions, receivedAtMs: performance.now() });
    }
    this.pendingUserInputs.clear();
    for (const { inputId, taskId, status, isBlocking, questions } of snapshot.userInputs) {
      if (status !== 'pending' || !isBlocking) continue;
      const summary = String(firstQuestion(questions) ?? inputId);
      this.pendingUserInputs.set(inputId, { inputId, taskId, summary, receivedAtMs: performance.now() });
    }
  }

  applySnapshot(snapshot: WorkspaceSnapshot, emit = true): void {
    this.syncSnapshot(snapshot, false);
    for (const out of snapshot.recentTurnOutputs ?? []) {
      const agentId = out.agentId ?? 'system';
      if (!this.sessionLines.get(agentId)?.some(line => line.seq === out.workspaceSeq)) {
        const prefix=out.turnId.startsWith('wave-control:')?'[NOTE] ':'[FINAL ' + out.turnId + '] ';
        this.appendLines(agentId, prefix + out.text, { seq: out.workspaceSeq, turnId: out.turnId, createdAt: out.createdAt });
      }
    }

    this.rebuildOrgTree();
    if (emit) {
      this.emitPriority();
    } else {
      this.cachedViewState = null;
    }
  }

  /** Refreshes authoritative scheduler/org/approval/input snapshot without duplicating already-buffered terminal outputs. */
  mergeAuthoritativeSnapshot(snapshot: WorkspaceSnapshot): void {
    this.syncSnapshot(snapshot, true);
    this.rebuildOrgTree();
    this.emitPriority();
  }

  setOffline(message?: string): void {
    if (message === this.offline) return;
    this.offline = message;
    this.emitPriority();
  }

  /** The turns of the service that ended are over. What the new one does follows as events. */
  resetTurns(): void {
    this.pendingDeltas.length = 0;
    this.runningAgents.clear();
    this.activity.clear();
    this.closedTurns.clear();
  }

  /** Applies an authoritative `workspace.status` PoolStatusSnapshot to the top bar immediately. */
  applySchedulerStatus(status: PoolStatusSnapshot): void {
    if (isDeepStrictEqual(this.scheduler, status)) return;
    this.scheduler = status;
    this.emitPriority();
  }

  /** Priority Lane ingestion: approvals, errors, terminals, and org updates flush IMMEDIATELY! */
  ingestPersistentEvent(ev: PersistentWorkspaceEvent): void {
    this.metrics.receivedPersistentEvents++;
    this.lastSeq = Math.max(this.lastSeq, ev.workspaceSeq);

    const p = ev.payload;
    if (p.scheduler && typeof p.scheduler === 'object') {
      this.scheduler = p.scheduler as PoolStatusSnapshot;
    }

    const stamp = { seq: ev.workspaceSeq, createdAt: ev.createdAt };
    if (ev.eventType === 'wave.control_report') {
      this.appendLines('chief', '[NOTE] '+String(p.text), stamp);
      return this.emitPriority();
    }
    if (ev.eventType === 'worktree.blocked') {
      this.note('chief', '工作副本已暂停 · ' + p.taskId + ' · ' + p.worktreeId + ' · ' + p.issue, false, false, ev.createdAt);
      return;
    }
    if (ev.eventType.startsWith('upgrade.')) {
      const info = ev.eventType === 'upgrade.resuming' ? '升级后继续执行' :
        ev.eventType === 'upgrade.settled' ? '续跑结果 · ' + String(p.status) : '续跑失败 · ' + String(p.message);
      this.note('chief', info + ' · ' + String(p.waveId), false, false, ev.createdAt);
      return;
    }
    if (ev.eventType === 'model.selection_required' || ev.eventType === 'model.changed') {
      const summary = p.message ?? (String(p.from) + ' → ' + String(p.to) + ' · ' + String(p.reason));
      this.note(String(p.agentId), String(summary), false, false, ev.createdAt);
      return;
    }
    if (ev.eventType === 'channel.message' && String(p.body).startsWith('[ORG_REORG') && String(p.scopeId).startsWith('project:')) {
      for (const member of this.principals.filter(m => 'project:' + m.projectId === p.scopeId))
        this.appendLines(member.agentId, String(p.body), stamp);
      this.emitPriority();
    }
    if (ev.eventType === 'channel.message' && String(p.fromActor).startsWith('user:')) {
      this.appendLines(String(p.toActor ?? 'agent:chief').replace(/^agent:/, ''), '› ' + String(p.body), stamp);
      return this.emitPriority();
    }
    if (ev.eventType === 'org.project_created' || ev.eventType === 'org.worker_created') {
      const member = (ev.eventType === 'org.project_created' ? p.pmPrincipal : p.principal) as
        WorkspaceSnapshot['principals'][number] | undefined;
      if (member && typeof member.agentId === 'string') {
        this.upsertPrincipalRecord(member);
        this.rebuildOrgTree();
        this.emitPriority();
      }
      return;
    }

    if (ev.eventType === 'org.worker_updated') {
      const agentId = String(p.agentId ?? '');
      if (agentId) {
        this.principals = this.principals.map((pr) =>
          pr.agentId === agentId
            ? {
                ...pr,
                ...(typeof p.active === 'boolean' ? { active: p.active } : {}),
                ...(typeof p.generation === 'number' ? { generation: p.generation } : {}),
              }
            : pr,
        );
        this.rebuildOrgTree();
        this.emitPriority();
      }
      return;
    }

    if (ev.eventType === 'org.project_updated') {
      const projectId = String(p.projectId ?? '');
      if (projectId && p.status === 'archived') {
        this.principals = this.principals.map((pr) => (pr.projectId === projectId ? { ...pr, active: false } : pr));
        this.rebuildOrgTree();
        this.emitPriority();
      }
      return;
    }

    const { eventType, workspaceSeq } = ev;
    const agentId = String(p.agentId ?? '');
    if (eventType === 'approval.requested' || eventType === 'approval.decided' || eventType === 'approval.expired') {
      if (eventType === 'approval.requested') {
        const approvalId = String(p.approvalId ?? `apr-${workspaceSeq}`);
        this.pendingApprovals.set(approvalId, {
          approvalId, summary: String(p.summary ?? 'Approval required'), targetKind: String(p.targetKind ?? 'native_tool'),
          allowOptions: Array.isArray(p.allowOptions) ? p.allowOptions.map(String) : undefined, receivedAtMs: performance.now(),
        });
      } else if (String(p.approvalId ?? '')) this.pendingApprovals.delete(String(p.approvalId));
      this.scheduler = { ...this.scheduler, pendingApprovals: this.pendingApprovals.size };
      return this.emitPriority();
    }

    if (eventType === 'user_input.requested' || eventType === 'user_input.answered' || eventType === 'user_input.expired') {
      if (eventType === 'user_input.requested') {
        if (p.isBlocking === false) return;
        const inputId = String(p.inputId ?? `ui-${workspaceSeq}`);
        const question = firstQuestion(p.questions);
        const summary = typeof p.summary === 'string' && p.summary.trim() ? p.summary
          : typeof question === 'string' ? question : 'Human input required';
        this.pendingUserInputs.set(inputId, { inputId, taskId: String(p.taskId ?? ''), summary, receivedAtMs: performance.now() });
      } else if (String(p.inputId ?? '')) this.pendingUserInputs.delete(String(p.inputId));
      this.scheduler = { ...this.scheduler, pendingUserInputs: this.pendingUserInputs.size };
      return this.emitPriority();
    }

    if ((ev.eventType === 'turn.tool_completed' || ev.eventType === 'task.check_waiting') && agentId) {
      const count=typeof p.completedTools==='number' ? p.completedTools : (this.activity.get(agentId)?.completedTools??0)+1;
      this.noteProgress(agentId, String(p.phase || '工具调用'), ev.createdAt,
        ev.eventType==='turn.tool_completed' ? {completedTools:count,tools:p.tools as Activity['tools']} : undefined);
      this.notifyListeners();
      return;
    }
    if (eventType === 'turn.started' || eventType === 'session.opened') {
      if (agentId) {
        this.residentSet.add(agentId);
        this.ensureNodeForAgent(agentId);
        if (eventType === 'turn.started') {
          this.runningAgents.add(agentId);
          this.activity.delete(agentId);
          this.noteProgress(agentId, '执行中', ev.createdAt);
          this.lastFinal.delete(agentId);
          this.appendLines(agentId, `── turn.started (${String(p.turnId ?? '')}) ──`);
        }
        this.rebuildOrgTree();
      }
      return this.emitPriority();
    }

    if (ev.eventType === 'turn.message_final' || ev.eventType === 'turn.terminal') {
      const agentId = String(p.agentId ?? '');
      if (agentId) {
        this.flushTransientDeltas();
        const text = ev.eventType === 'turn.message_final' ? String(p.text ?? '') : String(p.turnError ?? p.finalText ?? '');
        const previous = this.lastFinal.get(agentId);
        const turnId = String(p.turnId ?? '');
        if (text) {
          if (ev.eventType==='turn.message_final' && this.runningAgents.has(agentId))
            this.noteProgress(agentId,'已发言',ev.createdAt,{lastMessageAt:ev.createdAt,completedTools:0});
          // The final may correct or complete a truncated stream. Replace that
          // draft only, leaving earlier Codex commentary items and user notes intact.
          const duplicate = turnId && previous?.turnId === turnId && previous.text === text;
          this.appendLines(agentId, duplicate ? '' : '[FINAL] ' + text, { ...stamp, turnId });
          this.lastFinal.set(agentId, { turnId, text });
        }
        if (ev.eventType === 'turn.terminal') {
          this.activity.delete(agentId);
          this.closedTurns.set(agentId, turnId);
          this.runningAgents.delete(agentId);
          this.appendLines(agentId, `── ${String(p.terminalType ?? 'turn.terminal')} ──`,
            { createdAt: p.terminalType === 'turn.completed' ? undefined : ev.createdAt });
          const node = this.orgNodes.find((n) => n.agentId === agentId);
          const heldForReconciliation = p.pool === 'execution' && p.outcomeUnknown === true;
          if (node && !p.scheduler && !heldForReconciliation) {
            const roleKey = p.pool === 'execution' ? 'execution' : 'interaction';
            const pool = this.scheduler[roleKey];
            this.scheduler = { ...this.scheduler, [roleKey]: { ...pool, active: Math.max(0, pool.active - 1) } };
          }
          this.rebuildOrgTree();
        }
      }
      return this.emitPriority();
    }

    if (ev.eventType === 'session.hibernated') {
      const hostSessionId = String(p.hostSessionId ?? '');
      const agentId = agentIdFromHostSession(hostSessionId);
      this.residentSet.delete(agentId);
      this.rebuildOrgTree();
      return this.emitPriority();
    }

    // Other persistent events (errors, reconciliation, org updates)
    if (ev.eventType === 'reconciliation.required') {
      if (!p.scheduler) {
        this.scheduler = { ...this.scheduler, needsReconciliation: this.scheduler.needsReconciliation + 1 };
      }
      this.emitPriority();
    } else if (ev.eventType === 'reconciliation.completed') {
      if (!p.scheduler) {
        this.scheduler = { ...this.scheduler, needsReconciliation: Math.max(0, this.scheduler.needsReconciliation - 1) };
      }
      this.emitPriority();
    }
  }

  /** Bounded Transient Lane ingestion: coalesced at 30 fps; drops oldest transient delta on overflow. */
  ingestTransientDelta(delta: TransientStreamDelta): void {
    this.metrics.receivedTransientDeltas++;
    const id=agentIdFromHostSession(delta.hostSessionId);
    if (this.closedTurns.get(id)===delta.turnId) return;
    if (delta.deltaType!=='message.delta') {
      if (delta.phase && this.runningAgents.has(id)) {
        this.noteProgress(id,delta.phase,delta.timestamp,delta.tools ? {tools:delta.tools} : undefined);
        this.notifyListeners();
      }
      return;
    }
    if (this.pendingDeltas.length >= this.maxPendingDeltas) {
      this.pendingDeltas.shift();
      this.metrics.droppedTransientDeltas++;
    }
    this.pendingDeltas.push(delta);
    this.metrics.queuePeak = Math.max(this.metrics.queuePeak, this.pendingDeltas.length);
    this.transientDirty = true;
  }

  /** Coalesces all queued transient deltas into bounded per-agent line buffers. */
  flushTransientDeltas(): boolean {
    if (!this.transientDirty || this.pendingDeltas.length === 0) return false;
    const batch = this.pendingDeltas.splice(0, this.pendingDeltas.length);
    this.transientDirty = false;

    const focusedId = this.getFocusedAgentId();
    let treeChanged = false;

    const byTurn = new Map<string, { agentId: string; chunks: string[]; createdAt: number }>();
    let focused = false;
    for (const d of batch) {
      const agentId = agentIdFromHostSession(d.hostSessionId);
      if (this.runningAgents.has(agentId) && d.timestamp>=(this.activity.get(agentId)?.at??0))
        this.noteProgress(agentId, d.phase ?? '正在回复', d.timestamp);
      const entry = byTurn.get(d.turnId) ?? { agentId, chunks: [], createdAt: d.timestamp };
      entry.chunks.push(d.delta);
      byTurn.set(d.turnId, entry);
    }

    for (const [turnId, { agentId, chunks, createdAt }] of byTurn) {
      if (!this.sessionLines.has(agentId) && !this.orgNodes.some(n => n.agentId === agentId)) {
        this.ensureNodeForAgent(agentId);
        treeChanged = true;
      }
      this.appendLines(agentId, chunks.join(''), { turnId, createdAt });
      focused ||= agentId === focusedId;
    }

    if (treeChanged) {
      this.rebuildOrgTree();
    }

    if (treeChanged || focused) {
      this.metrics.coalescedFlushes++;
      this.notifyListeners();
      return true;
    }
    return false;
  }

  /** The next page of the history ends with this event. */
  historyCursor(agentId: string): number {
    return this.historyCursors.get(agentId) ?? this.openedAt;
  }

  /**
   * Puts the messages of a page of `workspace.events_page` into their places, and shows the first of them. The screen can already
   * hold later ones: it opens with the latest answers only, and the end of an enormous reply stays when its start is removed.
   */
  prependHistoryEvents(agentId: string, events: readonly PersistentWorkspaceEvent[], afterSeq?: number, upToSeq = this.historyCursor(agentId)): number {
    // While the page was on its way, later messages can have left the screen. Then the next one starts there again.
    if (afterSeq !== undefined && this.historyCursor(agentId) === upToSeq) this.historyCursors.set(agentId, afterSeq);
    const history = [...this.sessionHistoryLines.get(agentId) ?? []], live = this.sessionLines.get(agentId) ?? [];
    const known = new Set([...history, ...live].map(({ seq, partial }) => partial ? undefined : seq));
    const missing = conversationPage(agentId, events).filter(({ seq }) => !known.has(seq));
    if (!missing.length) return 0;
    const first = live.find(({ seq }) => seq !== undefined);
    for (const { seq, text, turnId, createdAt } of missing) {
      if (first && (seq > first.seq! || (seq === first.seq && !first.partial))) {
        const shown = /^(?:› |\[ORG_REORG)/.test(text) ? text : '[FINAL' + (turnId && ' ' + turnId) + '] ' + text;
        live.splice(placeOf(seq, live), 0, ...this.fragments(shown, { seq, turnId, createdAt }));
      } else {
        const cut = history.findIndex((message) => message.seq === seq);
        history.splice(cut < 0 ? placeOf(seq, history) : cut, cut < 0 ? 0 : 1, { text: '[HIST #' + seq + '] ' + text, seq, turnId, createdAt });
      }
    }
    // Bound total history storage, keeping whole messages instead of clipping each answer to one line.
    const merged: Message[] = [];
    let remaining = this.maxHistoryMessages * this.maxCharsPerLine;
    for (const message of history) {
      if (merged.length === this.maxHistoryMessages || message.text.length > remaining) {
        merged.push(merged.length ? { text: '[NOTE] …（此处到下方内容之间的记录已从画面移除）' }
          : { ...message, text: message.text.slice(0, remaining) + '…（记录过长，已截断）' });
        break;
      }
      merged.push(message);
      remaining -= message.text.length;
    }
    if (merged.length) this.sessionHistoryLines.set(agentId, merged);
    if (this.getFocusedAgentId() === agentId && this.viewportWidth) this.getCombinedLinesForAgent(agentId, missing[0]!.seq);
    this.emitPriority();
    return missing.length;
  }

  moveFocus(delta: number): void {
    if (this.orgNodes.length === 0) return;
    this.focus(Math.max(0, Math.min(this.orgNodes.length - 1, this.focusedIndex + delta)));
  }

  selectAgent(agentId: string): void {
    this.focus(this.orgNodes.findIndex(n => n.agentId === agentId));
  }

  private focus(index: number) {
    if (index < 0 || index === this.focusedIndex) return;
    this.focusedIndex = index;
    this.openedPlan = undefined;
    this.scrollOffset = 0;
    this.emitPriority();
  }

  assessProposal?:{agent:string;command:string};
  note(agentId: string, text: string, waveReceipt = false, localOnly=false, createdAt=Date.now()): void {
    this.appendLines(agentId, (waveReceipt ? '[DONE] ' : '[NOTE] ') + text, {createdAt}, localOnly);
    this.emitPriority();
  }

  private messages(agentId: string, limit = Infinity, remote=false): Message[] {
    const all = this.sessionLines.get(agentId) ?? [];
    const lines = remote ? all.filter(line=>!line.localOnly) : all;
    const from = Math.max(0, lines.length - limit);
    const messages = assemble(lines.slice(from));
    if (from && lines[from]!.join !== undefined) {
      let start = from;
      while (start && lines[start]!.join !== undefined) start--;
      messages[0]!.text = opening(lines.slice(start, from), '…（前文较长，请打开历史查看全文）') + messages[0]!.text;
    }
    return messages;
  }

  remoteTranscript(agentId: string) {
    const messages = this.messages(agentId, 160,true);
    return {
      lines: messages.map(m => m.text),
      timestamps: messages.map(m => m.createdAt ?? null),
      dividers: dividerIndices(messages),
    };
  }

  setViewport(columns: number, rows: number): void {
    if (this.viewportWidth === columns && this.viewportHeight === rows) return;
    if (columns !== this.viewportWidth) this.layoutCache.clear();
    this.viewportWidth = Math.max(1, columns);
    this.viewportHeight = Math.max(1, rows);
    this.emitPriority();
  }

  scrollViewport(delta: number): void {
    const focused = this.getFocusedAgentId();
    const total = focused ? this.getCombinedLinesForAgent(focused).length : 0;
    const maxScroll = Math.max(0, total - this.viewportHeight);
    const next = Math.max(0, Math.min(maxScroll, this.scrollOffset + delta));
    if (next !== this.scrollOffset) {
      this.scrollOffset = next;
      this.emitPriority();
    }
  }

  togglePlans(message?:string): void {
    const agent = this.getFocusedAgentId();
    if (!agent || !this.getViewState().planView || !this.selectedFold) return;
    const target=message ?? this.selectedFold;
    this.expanded = this.expanded===target ? undefined : target;
    this.layoutCache.clear();
    this.getCombinedLinesForAgent(agent,target);
    this.emitPriority();
  }

  getFocusedAgentId(): string | null {
    return this.orgNodes[this.focusedIndex]?.agentId ?? null;
  }

  getViewState(): TuiViewState {
    if (this.cachedViewState) return this.cachedViewState;
    const focusedAgentId = this.getFocusedAgentId();
    const combined = focusedAgentId ? this.getCombinedLinesForAgent(focusedAgentId) : [];
    this.scrollOffset = Math.min(this.scrollOffset, Math.max(0, combined.length - this.viewportHeight));
    const endIdx = Math.max(0, combined.length - this.scrollOffset);
    const startIdx = Math.max(0, endIdx - this.maxLinesPerSession);
    const focusedRows = combined.slice(startIdx, endIdx);

    const { workspaceId, daemonEpoch, profiles, models, tasks, activeReorg } = this.snapshot;
    this.cachedViewState = {
      goal:this.goal,projectIds:this.snapshot.projectIds, usage: this.snapshot.usage, activity: Object.fromEntries(this.activity),
      workspaceId, daemonEpoch, profiles, models, tasks, activeReorg, lastSeq: this.lastSeq, scheduler: this.scheduler,
      orgNodes: this.orgNodes,
      retired: this.principals.filter(p => !p.active && p.role === 'worker').map(p => p.agentId),
      focusedAgentId,
      focusedIndex: this.focusedIndex,
      scrollOffset: this.scrollOffset,
      focusedLines: focusedRows.map(rowText),
      focusedRows,
      planView: focusedAgentId && this.selectedFold ? (this.expanded===this.selectedFold ? 'full' : 'brief') : undefined,
      totalFocusedLines: combined.length,
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingUserInputs: [...this.pendingUserInputs.values()],
      metrics: this.metrics,
      renderVersion: this.renderVersion,
      offline: this.offline,
    };
    return this.cachedViewState;
  }

  /** `anchor` is the number of a message or the text of a fold. It moves to the top of the screen. */
  private getCombinedLinesForAgent(agentId: string, anchor?: string | number): TranscriptRow[] {
    const history = this.sessionHistoryLines.get(agentId) ?? [];
    // Once the history holds all of a message, its end alone is not repeated.
    const live = this.messages(agentId).filter((entry) => !entry.partial || !history.some(({ seq }) => seq === entry.seq));
    const next: typeof this.layoutCache = new Map();
    const rows: TranscriptRow[] = [];
    const folds:{message:string;start:number;end:number}[]=[];
    const spans: typeof this.spans = [];
    const latest = live.at(-1)?.text.startsWith('── turn.') ? live.at(-2) : live.at(-1);
    const messages = [...history, ...live];
    const today = new Date().toDateString();
    let start: number | undefined;
    const divider = [{ text: '┄'.repeat(Math.min(48, this.viewportWidth || this.maxCharsPerLine)), dimColor: true }];
    for (const [i, entry] of messages.entries()) {
      // A blank row sets each exchange apart. A turn's events and its first reply stay with what started it, and
      // replies within one turn already have their divider.
      const previous = messages[i - 1]?.text;
      if (previous !== undefined && !entry.text.startsWith('── turn.') && !previous.startsWith('── turn.started') &&
        !continuesTurn(messages, i) && rows.length && rowText(rows.at(-1)!).trim()) rows.push([]);
      if (entry.seq !== undefined && entry.seq === anchor) start = rows.length;
      const first = rows.length;
      if (continuesTurn(messages, i)) rows.push(divider);
      const message = entry.text;
      const key = entry.createdAt == null ? message : today + ':' + entry.createdAt + '\0' + message;
      let layout = this.layoutCache.get(key) ?? next.get(key);
      if (!layout) {
        const preview = planPreview(message);
        layout = {foldable: !!preview, rows: transcriptRows(message!==this.expanded && preview ? preview : message,
          this.viewportWidth || this.maxCharsPerLine, entry.createdAt, today)};
      }
      if (layout.foldable) {
        if (layout.rows[0]) layout.rows[0].fold=message;
        folds.push({message,start:rows.length,end:rows.length+layout.rows.length});
        if (this.viewportWidth && latest === entry && message !== this.openedPlan) {
          this.openedPlan = message;
          if (!this.scrollOffset) {
            const trailing = latest === live.at(-1) ? 0 : 1;
            this.scrollOffset = Math.max(0, layout.rows.length + trailing - this.viewportHeight);
          }
        }
      }
      next.set(key, layout);
      for (const row of layout.rows) rows.push(row);
      // Blank rows at its end can differ between a running reply and its final text.
      let body = rows.length;
      while (body > first && !rowText(rows[body - 1]!).trim()) body--;
      spans.push({ seq: entry.seq, turnId: entry.turnId, start: first, end: rows.length, body });
    }
    this.spans = spans;
    start ??= folds.find(f=>f.message===anchor)?.start;
    if (start !== undefined) this.scrollOffset=Math.max(0,rows.length-start-this.viewportHeight);
    const end=Math.max(1,rows.length-this.scrollOffset);
    const visible=folds.filter(f=>f.start<end && f.end>end-this.viewportHeight);
    this.selectedFold=(visible.find(f=>f.message===this.expanded) ?? visible.at(-1) ??
      folds.reverse().find(f=>f.start<end))?.message;
    this.layoutCache = next;
    return rows;
  }

  private upsertPrincipalRecord(principal: WorkspaceSnapshot['principals'][number]): void {
    const idx = this.principals.findIndex((p) => p.agentId === principal.agentId);
    if (idx >= 0) {
      this.principals = this.principals.map((p, i) => (i === idx ? principal : p));
    } else {
      this.principals = [...this.principals, principal];
    }
  }

  private emitPriority(): void {
    this.metrics.priorityFlushes++;
    this.notifyListeners();
  }

  private notifyListeners(): void {
    this.renderVersion++;
    this.cachedViewState = null;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private ensureNodeForAgent(agentId: string): void {
    if (this.principals.some((p) => p.agentId === agentId)) return;
    const slash = agentId.indexOf('/');
    const role: 'chief' | 'pm' | 'worker' =
      agentId === 'chief' ? 'chief' : agentId.endsWith('/pm') || agentId === 'pm' ? 'pm' : 'worker';
    const projectId = role === 'chief' ? null : slash > 0 ? agentId.slice(0, slash) : 'default';
    this.principals = [
      ...this.principals,
      {
        workspaceId: this.snapshot.workspaceId,
        agentId,
        role,
        projectId,
        generation: 1,
        allowedScopes: [],
        fileScope: { projectRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [] },
        active: true,
      },
    ];
  }

  private rebuildOrgTree(): void {
    const previous = this.getFocusedAgentId();
    this.orgNodes = orgTree(this.principals, this.residentSet, this.runningAgents);
    const index = this.orgNodes.findIndex(node => node.agentId === previous);
    this.focusedIndex = previous && index >= 0 ? index : Math.min(this.focusedIndex, Math.max(0, this.orgNodes.length - 1));
  }

  private fragments(text: string, { seq, turnId, join, createdAt }: Omit<Fragment, 'text'>): Fragment[] {
    // Keep the marker and the body together when paging the transcript, even for a long wave.
    if (text.startsWith('[DONE] ')) return [{ text, seq, turnId, createdAt }];
    const lines: Fragment[] = [], limit = this.maxCharsPerLine;
    for (const line of text ? text.split('\n') : []) {
      for (let start = 0; start < Math.max(1, line.length); start += limit) {
        lines.push({ text: line.slice(start, start + limit), join, seq, turnId, createdAt });
        join = '';
      }
      join = '\n';
    }
    return lines;
  }

  /** Where each message was laid out last. */
  private spans: { seq?: number; turnId?: string; start: number; end: number; body: number }[] = [];

  /** The rows at the top of the screen and the message that holds them. */
  private readingPlace(agentId: string) {
    const rows = this.getCombinedLinesForAgent(agentId);
    const top = Math.max(0, rows.length - this.scrollOffset - this.viewportHeight);
    const span = this.spans.find(({ start, end }) => start <= top && top < end);
    return { total: rows.length, top, span, sample: rows.slice(top, top + Math.min(4, this.viewportHeight)).map(rowText) };
  }

  /**
   * Keeps the text that is read where it is. A running reply grows at its end, and loses its start when it gets very long.
   * Its final text brings the start back. So the same rows are looked for near both places where they could be now.
   */
  private keepReading(agentId: string, { total, top, span, sample }: ReturnType<TuiStreamStore['readingPlace']>): void {
    const rows = this.getCombinedLinesForAgent(agentId), now = rows.length;
    // A message with a number is the same message. A running reply continues as the final text of its turn.
    const same = span?.seq !== undefined ? this.spans.find(({ seq }) => seq === span.seq)
      : span?.turnId ? [...this.spans].reverse().find(({ turnId }) => turnId === span.turnId) : undefined;
    if (!span || !same) {
      // An incoming delta may extend an existing row or close a fence without adding a row.
      this.scrollOffset = Math.max(0, this.scrollOffset + now - total);
      return;
    }
    const fromStart = same.start + top - span.start, fromEnd = same.body - span.body + top;
    const distance = (row: number) => Math.min(Math.abs(row - fromStart), Math.abs(row - fromEnd));
    const texts = rows.slice(same.start, same.end + sample.length).map(rowText);
    let found: number | undefined;
    for (let row = same.start; row < same.end; row++)
      if (sample.every((text, i) => texts[row - same.start + i] === text) && (found === undefined || distance(row) < distance(found))) found = row;
    // Without the same text, a reply that became final has its old end, and a running one its old start.
    const next = found ?? Math.max(same.start, span.seq === undefined && same.seq !== undefined ? fromEnd : fromStart);
    this.scrollOffset = Math.max(0, now - next - this.viewportHeight);
  }

  private appendLines(agentId: string, text: string, { seq, turnId, createdAt }: Pick<Fragment, 'seq' | 'turnId' | 'createdAt'> = {}, localOnly=false): void {
    let lines = this.sessionLines.get(agentId) ?? [];
    const browsing = this.scrollOffset > 0 && this.getFocusedAgentId() === agentId;
    const place = browsing ? this.readingPlace(agentId) : undefined;
    if (turnId && seq !== undefined) {
      const settled = (part: Message) => part.turnId !== turnId || part.seq !== undefined;
      lines = lines.filter(settled);
      // A message of the user can split a running reply, and its first part can have left the screen since.
      const history = this.sessionHistoryLines.get(agentId);
      if (history?.some((part) => !settled(part))) this.sessionHistoryLines.set(agentId, history.filter(settled));
    }
    let join: Fragment['join'];
    // Complete the last physical line of a streamed message without losing its block boundaries.
    const last = lines.at(-1);
    if (turnId && seq === undefined && last?.turnId === turnId && last.seq === undefined) {
      const tail = lines.pop()!;
      text = tail.text + text;
      join = tail.join;
      // A streaming draft keeps the time of its first chunk until the final event replaces it.
      createdAt = tail.createdAt ?? createdAt;
    }
    for (const line of this.fragments(text, { seq, turnId, join, createdAt })) lines.push(localOnly ? {...line,localOnly} : line);
    this.sessionLines.set(agentId, lines);
    this.evict(agentId, lines, browsing);
    if (place) this.keepReading(agentId, place);
  }

  /** Drops whole messages from the front. A cut in the middle would hide the start of a reply from the screen and the history alike. */
  private evict(agentId: string, lines: Fragment[], browsing: boolean): void {
    const limit = this.maxLinesPerSession, most = limit * 10;
    if (lines.length <= limit) return;
    const starts = lines.flatMap((line, i) => line.join === undefined ? i : []);
    // The message that crosses the limit stays, and so do the newest ones.
    let first = starts.length - 1;
    while (first && (lines.length - starts[first]! < limit || starts.length - first < KEPT_MESSAGES)) first--;
    while (first < starts.length - 1 && lines.length - starts[first]! > most && lines.length - starts[first + 1]! >= limit) first++;
    const evicted = lines.splice(0, starts[first]);
    if (browsing || this.sessionHistoryLines.has(agentId)) this.moveToHistory(agentId, evicted);
    else this.forget(agentId, evicted);
    const latest = starts.at(-1)! - evicted.length, size = lines.length - latest;
    // Every word of a running reply lays it out again. Its start returns with the finished text.
    if (isDraft(lines[latest]!) && !browsing && size > limit) cut(lines, latest, size - limit, RUNNING);
    if (lines.length <= most) return;
    // Now the first message alone is that long. Removing a little more than necessary keeps the next lines cheap.
    const { seq } = lines[0]!;
    cut(lines, 0, lines.length - most + limit, isDraft(lines[0]!) ? RUNNING : seq === undefined ? '…（前文较长，未保留）' : '…（前文较长，按 h 查看完整记录）');
    if (seq === undefined) return;
    for (const line of lines) if (line.seq === seq) line.partial = true;
    this.forget(agentId, lines.slice(0, 1));
  }

  /** What is no longer on the screen as a whole has to come from the records. */
  private forget(agentId: string, messages: readonly Message[]): void {
    this.historyCursors.set(agentId, messages.reduce((last, { seq }) => Math.max(last, seq ?? 0), this.historyCursor(agentId)));
  }

  private moveToHistory(agentId: string, lines: readonly Fragment[]): void {
    const history = this.sessionHistoryLines.get(agentId) ?? [];
    // Unchanged, so that the text does not move under the eyes of the reader.
    for (const message of assemble(lines))
      if (message.seq === undefined || !history.some(({ seq }) => seq === message.seq)) history.push(message);
    if (history.length <= this.maxHistoryMessages && history.reduce((size, m) => size + m.text.length, 0) <= this.maxHistoryMessages * this.maxCharsPerLine) {
      this.sessionHistoryLines.set(agentId, history);
      return;
    }
    // Read the records again on request instead of leaving a gap between them and the screen.
    this.sessionHistoryLines.delete(agentId);
    this.forget(agentId, history);
  }
}

const isDraft = ({ turnId, seq }: Message) => !!turnId && seq === undefined;

/** Behind everything older. Notes and separators have no number and follow the message that they were written after. */
function placeOf(seq: number, messages: readonly Message[]): number {
  let at = messages.length;
  while (at && !(messages[at - 1]!.seq! < seq)) at--;
  return at;
}

function assemble(lines: readonly Fragment[]): Message[] {
  const messages: Message[] = [];
  for (const { text, join, turnId, seq, partial, createdAt } of lines) {
    if (join === undefined || !messages.length) messages.push({ text, turnId, seq, partial, createdAt });
    else messages[messages.length - 1]!.text += join + text;
  }
  return messages;
}

/** What replaces the removed start of a message: its marker, a note and the code block that is still open. */
function opening(removed: readonly Fragment[], note: string): string {
  const [{ text } = { text: '' }] = assemble(removed);
  const marker = /^(?:\[(?:FINAL|HIST|NOTE|DONE)[^\]]*\] |› )/.exec(text)?.[0] ?? '';
  let fence = '';
  for (const line of text.slice(marker.length).split('\n')) {
    const found = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!found) continue;
    if (!fence) fence = found;
    else if (found[0] === fence[0] && found.length >= fence.length) fence = '';
  }
  return marker + note + '\n\n' + (fence && fence + '\n');
}

function cut(lines: Fragment[], start: number, count: number, note: string): void {
  const removed = lines.splice(start, count);
  lines[start] = { ...lines[start]!, join: undefined, text: opening(removed, note) + lines[start]!.text };
}
