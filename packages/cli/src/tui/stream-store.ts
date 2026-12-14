import type {
  PersistentWorkspaceEvent,
  PoolStatusSnapshot,
  TransientStreamDelta,
  WorkspaceSnapshot,
} from '@agora/protocol';
import { rowText, transcriptRows, type TranscriptRow } from './markdown.js';

interface Fragment {
  text: string;
  // A missing separator starts a message. Internal storage cuts must not add Markdown line breaks.
  join?: '' | '\n';
  streaming: boolean;
}

export interface OrgTreeNode {
  readonly id: string;
  readonly agentId: string;
  readonly role: 'chief' | 'pm' | 'worker';
  readonly projectId: string | null;
  readonly label: string;
  readonly depth: number;
  readonly active: boolean;
  readonly resident: boolean;
  readonly running: boolean;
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
  readonly profiles?: WorkspaceSnapshot['profiles'];
  readonly models?: WorkspaceSnapshot['models'];
  readonly tasks?: WorkspaceSnapshot['tasks'];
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

function agentIdFromHostSession(hostSessionId: string): string {
  const idx = hostSessionId.indexOf(':');
  return idx >= 0 ? hostSessionId.slice(idx + 1) : hostSessionId;
}

/**
 * Bounded two-lane stream state store for the Org-Tree Ink TUI (Rev 2.3 §8.1):
 *  - Priority Lane: keyboard navigation, approvals, user inputs, errors, and terminal outputs flush IMMEDIATELY.
 *  - Transient Lane: `message.delta`, `thinking.delta`, and `tool.progress` coalesce at ~30 fps inside a bounded
 *    ring buffer; overflow drops ONLY oldest transient deltas while guaranteeing 0 lost approvals/terminals and bounded RSS.
 */
export class TuiStreamStore {
  private readonly maxPendingDeltas: number;
  private readonly maxLinesPerSession: number;
  private readonly maxCharsPerLine: number;
  private readonly flushIntervalMs: number;

  private workspaceId: string;
  private daemonEpoch: number;
  private lastSeq: number;
  private scheduler: PoolStatusSnapshot;
  private profiles: WorkspaceSnapshot['profiles'];
  private models: WorkspaceSnapshot['models'];
  private tasks: WorkspaceSnapshot['tasks'] = [];
  private principals: WorkspaceSnapshot['principals'] = [];
  private residentSet = new Set<string>();
  private runningAgents = new Set<string>();
  private readonly lastFinal = new Map<string, { turnId: string; text: string }>();

  /** Bounded per-agent live line buffer (oldest lines evicted past `maxLinesPerSession`). */
  private readonly sessionLines = new Map<string, Fragment[]>();
  /** Only keep parsed blocks still present in the current member's viewport buffer. */
  private layoutCache = new Map<string, TranscriptRow[]>();
  /** Bounded per-agent historical pages loaded via `workspace.events_page` (preserved while browsing history). */
  private readonly sessionHistoryLines = new Map<string, string[]>();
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

    this.workspaceId = initialSnapshot.workspaceId;
    this.daemonEpoch = initialSnapshot.daemonEpoch;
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

  applySnapshot(snapshot: WorkspaceSnapshot, emit = true): void {
    this.workspaceId = snapshot.workspaceId;
    this.daemonEpoch = snapshot.daemonEpoch;
    this.lastSeq = Math.max(this.lastSeq, snapshot.snapshotSeq);
    this.scheduler = snapshot.scheduler;
    this.profiles = snapshot.profiles;
    this.models = snapshot.models;
    this.tasks = snapshot.tasks;
    this.principals = snapshot.principals ?? [];
    this.residentSet = new Set(snapshot.residentAgentIds ?? []);

    this.pendingApprovals.clear();
    for (const apr of snapshot.approvals) {
      if (apr.decisionState === 'pending') {
        this.pendingApprovals.set(apr.approvalId, {
          approvalId: apr.approvalId,
          summary: apr.summary,
          targetKind: apr.targetKind,
          allowOptions: apr.allowOptions,
          receivedAtMs: performance.now(),
        });
      }
    }

    this.pendingUserInputs.clear();
    for (const ui of snapshot.userInputs) {
      if (ui.status === 'pending' && ui.isBlocking) {
        const q = Array.isArray(ui.questions) && ui.questions[0] && typeof ui.questions[0] === 'object'
          ? String((ui.questions[0] as { question?: string }).question ?? ui.inputId)
          : ui.inputId;
        this.pendingUserInputs.set(ui.inputId, {
          inputId: ui.inputId,
          taskId: ui.taskId,
          summary: q,
          receivedAtMs: performance.now(),
        });
      }
    }

    for (const out of snapshot.recentTurnOutputs ?? []) {
      const agentId = out.agentId ?? 'system';
      this.appendLines(agentId, `[FINAL ${out.turnId}] ${out.text}`);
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
    this.workspaceId = snapshot.workspaceId;
    this.daemonEpoch = snapshot.daemonEpoch;
    this.lastSeq = Math.max(this.lastSeq, snapshot.snapshotSeq);
    this.scheduler = snapshot.scheduler;
    this.profiles = snapshot.profiles;
    this.models = snapshot.models;
    this.tasks = snapshot.tasks;
    this.principals = snapshot.principals ?? this.principals;
    this.residentSet = new Set(snapshot.residentAgentIds ?? []);

    this.pendingApprovals.clear();
    for (const apr of snapshot.approvals) {
      if (apr.decisionState === 'pending') {
        this.pendingApprovals.set(apr.approvalId, {
          approvalId: apr.approvalId,
          summary: apr.summary,
          targetKind: apr.targetKind,
          allowOptions: apr.allowOptions,
          receivedAtMs: performance.now(),
        });
      }
    }

    this.pendingUserInputs.clear();
    for (const ui of snapshot.userInputs) {
      if (ui.status === 'pending' && ui.isBlocking) {
        const q =
          Array.isArray(ui.questions) && ui.questions[0] && typeof ui.questions[0] === 'object'
            ? String((ui.questions[0] as { question?: string }).question ?? ui.inputId)
            : ui.inputId;
        this.pendingUserInputs.set(ui.inputId, {
          inputId: ui.inputId,
          taskId: ui.taskId,
          summary: q,
          receivedAtMs: performance.now(),
        });
      }
    }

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
    if (ev.workspaceSeq > this.lastSeq) {
      this.lastSeq = ev.workspaceSeq;
    }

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
    if (ev.eventType === 'channel.message' && String(p.fromActor).startsWith('user:')) {
      this.appendLines(String(p.toActor ?? 'agent:chief').replace(/^agent:/, ''), '› ' + String(p.body));
      this.emitPriority();
      return;
    }
    if (ev.eventType === 'org.project_created') {
      const pm = p.pmPrincipal as WorkspaceSnapshot['principals'][number] | undefined;
      if (pm && typeof pm.agentId === 'string') {
        this.upsertPrincipalRecord(pm);
        this.rebuildOrgTree();
        this.emitPriority();
      }
      return;
    }

    if (ev.eventType === 'org.worker_created') {
      const w = p.principal as WorkspaceSnapshot['principals'][number] | undefined;
      if (w && typeof w.agentId === 'string') {
        this.upsertPrincipalRecord(w);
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

    if (ev.eventType === 'approval.requested') {
      const approvalId = String(p.approvalId ?? `apr-${ev.workspaceSeq}`);
      this.pendingApprovals.set(approvalId, {
        approvalId,
        summary: String(p.summary ?? 'Approval required'),
        targetKind: String(p.targetKind ?? 'native_tool'),
        allowOptions: Array.isArray(p.allowOptions) ? p.allowOptions.map(String) : undefined,
        receivedAtMs: performance.now(),
      });
      this.scheduler = { ...this.scheduler, pendingApprovals: this.pendingApprovals.size };
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'approval.decided' || ev.eventType === 'approval.expired') {
      const approvalId = String(p.approvalId ?? '');
      if (approvalId) this.pendingApprovals.delete(approvalId);
      this.scheduler = { ...this.scheduler, pendingApprovals: this.pendingApprovals.size };
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'user_input.requested') {
      if (p.isBlocking === false) return;
      const inputId = String(p.inputId ?? `ui-${ev.workspaceSeq}`);
      const firstQuestion =
        Array.isArray(p.questions) &&
        p.questions[0] &&
        typeof p.questions[0] === 'object' &&
        typeof (p.questions[0] as { question?: unknown }).question === 'string'
          ? (p.questions[0] as { question: string }).question
          : null;
      const summary =
        typeof p.summary === 'string' && p.summary.trim().length > 0
          ? p.summary
          : firstQuestion ?? 'Human input required';
      this.pendingUserInputs.set(inputId, {
        inputId,
        taskId: String(p.taskId ?? ''),
        summary,
        receivedAtMs: performance.now(),
      });
      this.scheduler = { ...this.scheduler, pendingUserInputs: this.pendingUserInputs.size };
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'user_input.answered' || ev.eventType === 'user_input.expired') {
      const inputId = String(p.inputId ?? '');
      if (inputId) this.pendingUserInputs.delete(inputId);
      this.scheduler = { ...this.scheduler, pendingUserInputs: this.pendingUserInputs.size };
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'turn.started') {
      const agentId = String(p.agentId ?? '');
      if (agentId) {
        this.runningAgents.add(agentId);
        this.lastFinal.delete(agentId);
        this.residentSet.add(agentId);
        this.ensureNodeForAgent(agentId);
        this.appendLines(agentId, `── turn.started (${String(p.turnId ?? '')}) ──`);
        this.rebuildOrgTree();
      }
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'turn.message_final' || ev.eventType === 'turn.terminal') {
      const agentId = String(p.agentId ?? '');
      if (agentId) {
        this.flushTransientDeltas();
        const text = ev.eventType === 'turn.message_final' ? String(p.text ?? '') : String(p.finalText ?? '');
        const previous = this.lastFinal.get(agentId);
        const turnId = String(p.turnId ?? '');
        if (text && (!turnId || previous?.turnId !== turnId || previous.text !== text)) {
          this.appendLines(agentId, `[FINAL] ${text}`);
          if (ev.eventType === 'turn.message_final') this.lastFinal.set(agentId, { turnId, text });
        }
        if (ev.eventType === 'turn.terminal') {
          this.lastFinal.delete(agentId);
          this.runningAgents.delete(agentId);
          this.appendLines(agentId, `── ${String(p.terminalType ?? 'turn.terminal')} ──`);
          const node = this.orgNodes.find((n) => n.agentId === agentId);
          const heldForReconciliation = p.pool === 'worker' && p.outcomeUnknown === true;
          if (node && !p.scheduler && !heldForReconciliation) {
            const roleKey = p.pool === 'worker' ? 'worker' : node.role;
            this.scheduler = {
              ...this.scheduler,
              [roleKey]: {
                ...this.scheduler[roleKey],
                active: Math.max(0, this.scheduler[roleKey].active - 1),
              },
            };
          }
          this.rebuildOrgTree();
        }
      }
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'session.opened') {
      const agentId = String(p.agentId ?? '');
      if (agentId) {
        this.residentSet.add(agentId);
        this.ensureNodeForAgent(agentId);
        this.rebuildOrgTree();
      }
      this.emitPriority();
      return;
    }

    if (ev.eventType === 'session.hibernated') {
      const hostSessionId = String(p.hostSessionId ?? '');
      const agentId = agentIdFromHostSession(hostSessionId);
      this.residentSet.delete(agentId);
      this.rebuildOrgTree();
      this.emitPriority();
      return;
    }

    // Other persistent events (errors, reconciliation, org updates)
    if (ev.eventType === 'reconciliation.required') {
      this.scheduler = { ...this.scheduler, needsReconciliation: this.scheduler.needsReconciliation + 1 };
      this.emitPriority();
    }
  }

  /** Bounded Transient Lane ingestion: coalesced at 30 fps; drops oldest transient delta on overflow. */
  ingestTransientDelta(delta: TransientStreamDelta): void {
    this.metrics.receivedTransientDeltas++;
    if (this.pendingDeltas.length >= this.maxPendingDeltas) {
      this.pendingDeltas.shift();
      this.metrics.droppedTransientDeltas++;
    }
    this.pendingDeltas.push(delta);
    if (this.pendingDeltas.length > this.metrics.queuePeak) {
      this.metrics.queuePeak = this.pendingDeltas.length;
    }
    this.transientDirty = true;
  }

  /** Coalesces all queued transient deltas into bounded per-agent line buffers. */
  flushTransientDeltas(): boolean {
    if (!this.transientDirty || this.pendingDeltas.length === 0) return false;
    const batch = this.pendingDeltas.splice(0, this.pendingDeltas.length);
    this.transientDirty = false;

    const focusedId = this.getFocusedAgentId();
    let focusedTouched = false;
    let treeChanged = false;

    // Coalesce contiguous deltas per agent to minimize string churn
    const byAgent = new Map<string, string[]>();
    for (const d of batch) {
      const agentId = agentIdFromHostSession(d.hostSessionId);
      let chunks = byAgent.get(agentId);
      if (!chunks) {
        chunks = [];
        byAgent.set(agentId, chunks);
      }
      chunks.push(d.delta);
    }

    for (const [agentId, chunks] of byAgent.entries()) {
      if (!this.sessionLines.has(agentId) && !this.orgNodes.some((n) => n.agentId === agentId)) {
        this.ensureNodeForAgent(agentId);
        treeChanged = true;
      }
      this.appendLines(agentId, chunks.join(''), true);
      if (agentId === focusedId) {
        focusedTouched = true;
      }
    }

    if (treeChanged) {
      this.rebuildOrgTree();
    }

    if (focusedTouched || treeChanged) {
      this.metrics.coalescedFlushes++;
      this.renderVersion++;
      this.cachedViewState = null;
      this.notifyListeners();
      return true;
    }
    return false;
  }

  /** Prepend paginated historical events fetched via `workspace.events_page` into a dedicated bounded history page cache. */
  prependHistoryEvents(agentId: string, events: readonly PersistentWorkspaceEvent[]): void {
    let seen = this.loadedHistorySeqs.get(agentId);
    if (!seen) {
      seen = new Set<number>();
      this.loadedHistorySeqs.set(agentId, seen);
    }
    const histLines: string[] = [];
    for (const ev of events) {
      if (seen.has(ev.workspaceSeq)) continue;
      const p = ev.payload;
      if (typeof p.agentId === 'string' && p.agentId !== agentId) continue;
      if (ev.eventType === 'channel.message' && p.toActor !== 'agent:' + agentId) continue;
      seen.add(ev.workspaceSeq);
      const detail =
        typeof p.text === 'string' && p.text.length > 0
          ? p.text
          : typeof p.finalText === 'string' && p.finalText.length > 0
            ? p.finalText
            : typeof p.body === 'string' ? p.body : ev.eventType;
      const raw = `[HIST #${ev.workspaceSeq}] ${detail}`;
      histLines.push(raw.length > this.maxCharsPerLine ? raw.slice(0, this.maxCharsPerLine) : raw);
    }
    if (histLines.length === 0) return;
    const existingHistory = this.sessionHistoryLines.get(agentId) ?? [];
    const maxHistoryCache = Math.max(this.maxLinesPerSession * 8, 200);
    const merged = [...histLines, ...existingHistory].slice(0, maxHistoryCache);
    this.sessionHistoryLines.set(agentId, merged);
    if (this.getFocusedAgentId() === agentId && this.viewportWidth) {
      this.scrollOffset = Math.max(0, this.getCombinedLinesForAgent(agentId).length - this.viewportHeight);
    }
    this.emitPriority();
  }

  moveFocus(delta: number): void {
    if (this.orgNodes.length === 0) return;
    const next = Math.max(0, Math.min(this.orgNodes.length - 1, this.focusedIndex + delta));
    if (next !== this.focusedIndex) {
      this.focusedIndex = next;
      this.scrollOffset = 0;
      this.emitPriority();
    }
  }

  selectAgent(agentId: string): void {
    const idx = this.orgNodes.findIndex((n) => n.agentId === agentId);
    if (idx >= 0 && idx !== this.focusedIndex) {
      this.focusedIndex = idx;
      this.scrollOffset = 0;
      this.emitPriority();
    }
  }

  note(agentId: string, text: string): void {
    this.appendLines(agentId, '[NOTE] ' + text);
    this.emitPriority();
  }

  private messages(agentId: string, limit: number): string[] {
    const lines = this.sessionLines.get(agentId) ?? [];
    const messages: string[] = [];
    for (const part of lines.slice(-limit)) {
      if (part.join === undefined || !messages.length) messages.push(part.text);
      else messages[messages.length - 1] += part.join + part.text;
    }
    return messages;
  }

  remoteLines(agentId: string): string[] {
    return this.messages(agentId, 160);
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

    this.cachedViewState = {
      workspaceId: this.workspaceId,
      daemonEpoch: this.daemonEpoch,
      lastSeq: this.lastSeq,
      scheduler: this.scheduler,
      profiles: this.profiles,
      models: this.models,
      tasks: this.tasks,
      orgNodes: this.orgNodes,
      focusedAgentId,
      focusedIndex: this.focusedIndex,
      scrollOffset: this.scrollOffset,
      focusedLines: focusedRows.map(rowText),
      focusedRows,
      totalFocusedLines: combined.length,
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingUserInputs: [...this.pendingUserInputs.values()],
      metrics: this.metrics,
      renderVersion: this.renderVersion,
    };
    return this.cachedViewState;
  }

  private getCombinedLinesForAgent(agentId: string): TranscriptRow[] {
    const history = this.sessionHistoryLines.get(agentId) ?? [];
    const live = this.messages(agentId, this.maxLinesPerSession);
    const next = new Map<string, TranscriptRow[]>();
    const rows = [...history, ...live].flatMap(message => {
      const result = this.layoutCache.get(message) ?? next.get(message) ??
        transcriptRows(message, this.viewportWidth || this.maxCharsPerLine);
      next.set(message, result);
      return result;
    });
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
    this.renderVersion++;
    this.cachedViewState = null;
    this.notifyListeners();
  }

  private notifyListeners(): void {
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
        workspaceId: this.workspaceId,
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
    const prevFocused = this.getFocusedAgentId();
    const nodes: OrgTreeNode[] = [];

    const chiefs = this.principals.filter((p) => p.role === 'chief');
    for (const c of chiefs) {
      nodes.push({
        id: c.agentId,
        agentId: c.agentId,
        role: 'chief',
        projectId: null,
        label: `Chief (${c.agentId})`,
        depth: 0,
        active: c.active,
        resident: this.residentSet.has(c.agentId),
        running: this.runningAgents.has(c.agentId),
      });
    }

    const projectIds = [...new Set(this.principals.map((p) => p.projectId).filter((id): id is string => Boolean(id)))].sort();
    for (const projectId of projectIds) {
      const pms = this.principals.filter((p) => p.projectId === projectId && p.role === 'pm');
      const workers = this.principals.filter((p) => p.projectId === projectId && p.role === 'worker');
      for (const pm of pms) {
        nodes.push({
          id: pm.agentId,
          agentId: pm.agentId,
          role: 'pm',
          projectId,
          label: `[${projectId}] PM ${pm.agentId}`,
          depth: 1,
          active: pm.active,
          resident: this.residentSet.has(pm.agentId),
          running: this.runningAgents.has(pm.agentId),
        });
      }
      for (const w of workers) {
        nodes.push({
          id: w.agentId,
          agentId: w.agentId,
          role: 'worker',
          projectId,
          label: w.agentId,
          depth: 2,
          active: w.active,
          resident: this.residentSet.has(w.agentId),
          running: this.runningAgents.has(w.agentId),
        });
      }
    }

    this.orgNodes = nodes;
    if (prevFocused) {
      const idx = nodes.findIndex((n) => n.agentId === prevFocused);
      if (idx >= 0) {
        this.focusedIndex = idx;
      } else {
        this.focusedIndex = Math.min(this.focusedIndex, Math.max(0, nodes.length - 1));
      }
    } else if (this.focusedIndex >= nodes.length) {
      this.focusedIndex = Math.max(0, nodes.length - 1);
    }
  }

  private appendLines(agentId: string, text: string, streaming = false): void {
    const lines = this.sessionLines.get(agentId) ?? [];
    const limit = this.maxCharsPerLine;
    const browsing = this.scrollOffset > 0 && this.getFocusedAgentId() === agentId;
    const before = browsing && streaming ? this.getCombinedLinesForAgent(agentId).length : 0;
    let join: Fragment['join'];
    // Complete the last physical line of a streamed message without losing its block boundaries.
    if (streaming && lines.at(-1)?.streaming) {
      const tail = lines.pop()!;
      text = tail.text + text;
      join = tail.join;
    }
    for (const line of text.split('\n')) {
      for (let start = 0; start < Math.max(1, line.length); start += limit) {
        lines.push({ text: line.slice(start, start + limit), join, streaming });
        join = '';
      }
      join = '\n';
    }
    if (lines.length > this.maxLinesPerSession) lines.splice(0, lines.length - this.maxLinesPerSession);
    this.sessionLines.set(agentId, lines);
    if (browsing) {
      // An incoming delta may extend an existing row or close a fence without adding a row.
      const added = streaming ? this.getCombinedLinesForAgent(agentId).length - before
        : transcriptRows(text, this.viewportWidth || limit).length;
      this.scrollOffset = Math.max(0, this.scrollOffset + added);
    }
  }
}
