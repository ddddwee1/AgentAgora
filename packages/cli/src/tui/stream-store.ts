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

interface Fragment extends TranscriptMessage {
  // A missing separator starts a message. Internal storage cuts must not add Markdown line breaks.
  join?: '' | '\n';
  // Model output has a turnId, and gains a sequence number once finalized.
  seq?: number;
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

export interface TuiViewState {
  readonly activeReorg?: WorkspaceSnapshot['activeReorg'];
  readonly retired?: readonly string[];
  readonly profiles?: WorkspaceSnapshot['profiles'];
  readonly models?: WorkspaceSnapshot['models'];
  readonly tasks?: WorkspaceSnapshot['tasks'];
  readonly goal?: ReturnType<typeof goalOverview>;
  readonly usage?: WorkspaceSnapshot['usage'];
  readonly activity?: Record<string, { phase: string; at: number; since: number }>;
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
}

export interface TuiStreamStoreOptions {
  /** Bounded pending transient delta queue cap (drops oldest transient delta when full; NEVER drops persistent events!). */
  readonly maxPendingDeltas?: number;
  /** Bounded lines retained per agent session in memory. */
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

  private snapshot: Pick<WorkspaceSnapshot, 'workspaceId' | 'daemonEpoch' | 'profiles' | 'models' | 'tasks' | 'activeReorg' | 'usage'>;
  private lastSeq: number;
  private scheduler: PoolStatusSnapshot;
  private principals: WorkspaceSnapshot['principals'] = [];
  private residentSet = new Set<string>();
  private runningAgents = new Set<string>();
  private activity = new Map<string, { phase: string; at: number; since: number }>();
  private noteProgress(id: string, phase: string, at: number) {
    const prior = this.activity.get(id);
    if (prior && prior.phase === phase && at - prior.at < 1000) return;
    this.activity.set(id, { phase, at, since: prior?.since ?? at });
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
  private readonly sessionHistoryLines = new Map<string, TranscriptMessage[]>();
  /** Deduplication set of already-loaded historical `workspaceSeq` per agent. */
  private readonly loadedHistorySeqs = new Map<string, Set<number>>();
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
    this.lastSeq = initialSnapshot.snapshotSeq;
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
    this.snapshot = { workspaceId, daemonEpoch, profiles, models, tasks, activeReorg, usage: snapshot.usage };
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
        this.appendLines(agentId, '[FINAL ' + out.turnId + '] ' + out.text, { seq: out.workspaceSeq, turnId: out.turnId });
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

  /** Applies an authoritative `workspace.status` PoolStatusSnapshot to the top bar immediately. */
  applySchedulerStatus(status: PoolStatusSnapshot): void {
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

    if (ev.eventType === 'worktree.blocked') {
      this.note('chief', '工作副本已暂停 · ' + p.taskId + ' · ' + p.worktreeId + ' · ' + p.issue);
      return;
    }
    if (ev.eventType.startsWith('upgrade.')) {
      const info = ev.eventType === 'upgrade.resuming' ? '升级后继续执行' :
        ev.eventType === 'upgrade.settled' ? '续跑结果 · ' + String(p.status) : '续跑失败 · ' + String(p.message);
      this.note('chief', info + ' · ' + String(p.waveId));
      return;
    }
    if (ev.eventType === 'model.selection_required' || ev.eventType === 'model.changed') {
      const summary = p.message ?? (String(p.from) + ' → ' + String(p.to) + ' · ' + String(p.reason));
      this.note(String(p.agentId), String(summary));
      return;
    }
    if (ev.eventType === 'channel.message' && String(p.body).startsWith('[ORG_REORG') && String(p.scopeId).startsWith('project:')) {
      for (const member of this.principals.filter(m => 'project:' + m.projectId === p.scopeId))
        this.appendLines(member.agentId, String(p.body), { seq: ev.workspaceSeq });
      this.emitPriority();
    }
    if (ev.eventType === 'channel.message' && String(p.fromActor).startsWith('user:')) {
      this.appendLines(String(p.toActor ?? 'agent:chief').replace(/^agent:/, ''), '› ' + String(p.body), { seq: ev.workspaceSeq });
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
      this.noteProgress(agentId, String(p.phase || '工具调用'), ev.createdAt);
      this.notifyListeners();
      return;
    }
    if (eventType === 'turn.started' || eventType === 'session.opened') {
      if (agentId) {
        this.residentSet.add(agentId);
        this.ensureNodeForAgent(agentId);
        if (eventType === 'turn.started') {
          this.runningAgents.add(agentId);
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
          // The final may correct or complete a truncated stream. Replace that
          // draft only, leaving earlier Codex commentary items and user notes intact.
          const duplicate = turnId && previous?.turnId === turnId && previous.text === text;
          this.appendLines(agentId, duplicate ? '' : '[FINAL] ' + text, { seq: ev.workspaceSeq, turnId });
          this.lastFinal.set(agentId, { turnId, text });
        }
        if (ev.eventType === 'turn.terminal') {
          this.activity.delete(agentId);
          this.closedTurns.set(agentId, turnId);
          this.runningAgents.delete(agentId);
          this.appendLines(agentId, `── ${String(p.terminalType ?? 'turn.terminal')} ──`);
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
        this.noteProgress(id,delta.phase,delta.timestamp);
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

    const byTurn = new Map<string, { agentId: string; chunks: string[] }>();
    let focused = false;
    for (const d of batch) {
      const agentId = agentIdFromHostSession(d.hostSessionId);
      if (this.runningAgents.has(agentId) && d.timestamp>=(this.activity.get(agentId)?.at??0))
        this.noteProgress(agentId, d.phase ?? '正在回复', d.timestamp);
      const entry = byTurn.get(d.turnId) ?? { agentId, chunks: [] };
      entry.chunks.push(d.delta);
      byTurn.set(d.turnId, entry);
    }

    for (const [turnId, { agentId, chunks }] of byTurn) {
      if (!this.sessionLines.has(agentId) && !this.orgNodes.some(n => n.agentId === agentId)) {
        this.ensureNodeForAgent(agentId);
        treeChanged = true;
      }
      this.appendLines(agentId, chunks.join(''), { turnId });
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

  /** Prepend paginated historical events fetched via `workspace.events_page` into a dedicated bounded history page cache. */
  prependHistoryEvents(agentId: string, events: readonly PersistentWorkspaceEvent[]): void {
    const seen = this.loadedHistorySeqs.get(agentId) ?? new Set<number>();
    this.loadedHistorySeqs.set(agentId, seen);
    const histLines: TranscriptMessage[] = [];
    const live = new Set(this.sessionLines.get(agentId)?.map(line => line.seq));
    for (const { seq, text, turnId } of conversationPage(agentId, events)) {
      if (seen.has(seq) || live.has(seq)) continue;
      seen.add(seq);
      histLines.push({ text: '[HIST #' + seq + '] ' + text, turnId });
    }
    if (histLines.length === 0) return;
    const existingHistory = this.sessionHistoryLines.get(agentId) ?? [];
    const maxHistoryCache = Math.max(this.maxLinesPerSession * 8, 200);
    // Bound total history storage, keeping whole messages instead of clipping each answer to one line.
    const merged: TranscriptMessage[] = [];
    let remaining = maxHistoryCache * this.maxCharsPerLine;
    for (const message of [...histLines, ...existingHistory]) {
      if (merged.length === maxHistoryCache || message.text.length > remaining) {
        if (!merged.length) merged.push({ ...message, text: message.text.slice(0, remaining) + '…（记录过长，已截断）' });
        break;
      }
      merged.push(message);
      remaining -= message.text.length;
    }
    this.sessionHistoryLines.set(agentId, merged);
    if (this.getFocusedAgentId() === agentId && this.viewportWidth) {
      this.scrollOffset = Math.max(0, this.getCombinedLinesForAgent(agentId).length - this.viewportHeight);
    }
    this.emitPriority();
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

  note(agentId: string, text: string, waveReceipt = false): void {
    this.appendLines(agentId, (waveReceipt ? '[DONE] ' : '[NOTE] ') + text);
    this.emitPriority();
  }

  private messages(agentId: string, limit: number): TranscriptMessage[] {
    const lines = this.sessionLines.get(agentId) ?? [];
    const messages: TranscriptMessage[] = [];
    for (const part of lines.slice(-limit)) {
      if (part.join === undefined || !messages.length) messages.push({ text: part.text, turnId: part.turnId });
      else messages[messages.length - 1]!.text += part.join + part.text;
    }
    return messages;
  }

  remoteTranscript(agentId: string) {
    const messages = this.messages(agentId, 160);
    return {
      lines: messages.map(m => m.text),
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
      goal:this.goal, usage: this.snapshot.usage, activity: Object.fromEntries(this.activity),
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
    };
    return this.cachedViewState;
  }

  private getCombinedLinesForAgent(agentId: string, anchor?:string): TranscriptRow[] {
    const history = this.sessionHistoryLines.get(agentId) ?? [];
    const live = this.messages(agentId, this.maxLinesPerSession);
    const next: typeof this.layoutCache = new Map();
    const rows: TranscriptRow[] = [];
    const folds:{message:string;start:number;end:number}[]=[];
    const latest = live.at(-1)?.text.startsWith('── turn.') ? live.at(-2) : live.at(-1);
    const messages = [...history, ...live];
    const divider = [{ text: '┄'.repeat(Math.min(48, this.viewportWidth || this.maxCharsPerLine)), dimColor: true }];
    for (const [i, entry] of messages.entries()) {
      if (continuesTurn(messages, i)) rows.push(divider);
      const message = entry.text;
      let layout = this.layoutCache.get(message) ?? next.get(message);
      if (!layout) {
        const preview = planPreview(message);
        layout = {foldable: !!preview, rows: transcriptRows(message!==this.expanded && preview ? preview : message,
          this.viewportWidth || this.maxCharsPerLine)};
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
      next.set(message, layout);
      for (const row of layout.rows) rows.push(row);
    }
    const start=anchor && folds.find(f=>f.message===anchor)?.start;
    if (typeof start==='number') this.scrollOffset=Math.max(0,rows.length-start-this.viewportHeight);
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

  private appendLines(agentId: string, text: string, { seq, turnId }: Pick<Fragment, 'seq' | 'turnId'> = {}): void {
    let lines = this.sessionLines.get(agentId) ?? [];
    const limit = this.maxCharsPerLine;
    const browsing = this.scrollOffset > 0 && this.getFocusedAgentId() === agentId;
    const before = browsing ? this.getCombinedLinesForAgent(agentId).length : 0;
    if (turnId && seq !== undefined) lines = lines.filter(part => part.turnId !== turnId || part.seq !== undefined);
    let join: Fragment['join'];
    // Complete the last physical line of a streamed message without losing its block boundaries.
    const last = lines.at(-1);
    if (turnId && seq === undefined && last?.turnId === turnId && last.seq === undefined) {
      const tail = lines.pop()!;
      text = tail.text + text;
      join = tail.join;
    }
    // Keep the marker and the body together when paging the transcript, even for a long wave.
    if (text.startsWith('[DONE] ')) lines.push({text,seq,turnId});
    else for (const line of text ? text.split('\n') : []) {
      for (let start = 0; start < Math.max(1, line.length); start += limit) {
        lines.push({ text: line.slice(start, start + limit), join, seq, turnId });
        join = '';
      }
      join = '\n';
    }
    if (lines.length > this.maxLinesPerSession) lines.splice(0, lines.length - this.maxLinesPerSession);
    this.sessionLines.set(agentId, lines);
    if (browsing) {
      // An incoming delta may extend an existing row or close a fence without adding a row.
      const added = this.getCombinedLinesForAgent(agentId).length - before;
      this.scrollOffset = Math.max(0, this.scrollOffset + added);
    }
  }
}
