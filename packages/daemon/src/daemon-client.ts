import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type {
  ExecutionStopEvidence,
  PersistentWorkspaceEvent,
  PoolStatusSnapshot,
  ReconcileAction,
  TransientStreamDelta,
  WaveRunSummary,
  WorkspaceSnapshot,
} from '@agora/protocol';

export class DaemonClientError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = 'DaemonClientError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface AttachStreamHandlers {
  readonly onPersistentEvent?: (event: PersistentWorkspaceEvent) => void;
  readonly onTransientDelta?: (delta: TransientStreamDelta) => void;
  readonly onCatchupRequired?: (info: { readonly fromSeq: number }) => void;
}

/** NDJSON client over local AgentAgora Unix Domain Socket. */
export class AgoraDaemonClient {
  private readonly socketPath: string;
  private socket: Socket | null = null;
  private rl: ReadlineInterface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private streamHandlers: AttachStreamHandlers = {};

  constructor(socketPath: string) {
    this.socketPath = socketPath;
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection(this.socketPath);
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.off('error', reject);
        // A controlled daemon replacement may reset an idle attach socket.
        sock.on('error', () => sock.destroy());
        this.socket = sock;
        this.rl = createInterface({ input: sock, crlfDelay: Infinity });
        this.rl.on('error', () => sock.destroy());
        this.rl.on('line', (line) => this.handleLine(line));
        sock.on('close', () => {
          for (const p of this.pending.values()) {
            p.reject(new DaemonClientError('DISCONNECTED', 503, 'Disconnected from AgentAgora daemon'));
          }
          this.pending.clear();
        });
        resolve();
      });
    });
  }

  close(): void {
    this.rl?.close();
    this.rl = null;
    this.socket?.destroy();
    this.socket = null;
  }

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      await this.connect();
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.socket!.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  getStatus(workspaceId?: string): Promise<{ workspaceId: string; daemonEpoch: number; status: PoolStatusSnapshot }> {
    return this.request('workspace.status', workspaceId ? { workspaceId } : {});
  }

  getSnapshot(workspaceId?: string): Promise<WorkspaceSnapshot> {
    return this.request('workspace.snapshot', workspaceId ? { workspaceId } : {});
  }

  async attach(
    params: { workspaceId?: string; fromSeq?: number; includeTransientDeltas?: boolean; subscribe?: boolean },
    handlers?: AttachStreamHandlers,
  ): Promise<{ snapshot: WorkspaceSnapshot; missedEvents: PersistentWorkspaceEvent[] }> {
    if (params.subscribe !== false) {
      this.streamHandlers = handlers ?? {};
    }
    return this.request('workspace.attach', {
      ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
      ...(params.fromSeq !== undefined ? { fromSeq: params.fromSeq } : {}),
      ...(params.includeTransientDeltas !== undefined ? { includeTransientDeltas: params.includeTransientDeltas } : {}),
      ...(params.subscribe !== undefined ? { subscribe: params.subscribe } : {}),
    });
  }

  getEventsPage(params: {
    workspaceId?: string;
    afterSeq: number;
    upToSeq?: number;
    limit?: number;
  }): Promise<{ events: PersistentWorkspaceEvent[]; nextCursor: number; hasMore: boolean }> {
    return this.request('workspace.events_page', params);
  }

  /**
   * Shared bounded paginated catch-up (Rev 2.3 §8.1 / S1):
   * Fetches missed persistent events in small pages via `workspace.events_page` over the active socket
   * WITHOUT replacing live stream handlers or building an unbounded single-frame payload!
   */
  async catchUpMissedEvents(params: {
    readonly workspaceId?: string;
    readonly fromSeq: number;
    readonly upToSeq?: number;
    readonly pageSize?: number;
    readonly onEvent: (event: PersistentWorkspaceEvent) => void;
  }): Promise<{ readonly lastSeq: number; readonly count: number }> {
    const limit = Math.max(1, Math.min(params.pageSize ?? 8, 64));
    let cursor = Math.max(0, params.fromSeq);
    let count = 0;
    while (true) {
      const page = await this.getEventsPage({
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        afterSeq: cursor,
        ...(params.upToSeq !== undefined ? { upToSeq: params.upToSeq } : {}),
        limit,
      });
      if (page.events.length === 0) break;
      for (const ev of page.events) {
        params.onEvent(ev);
        count++;
      }
      if (page.nextCursor <= cursor) break;
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    }
    return { lastSeq: cursor, count };
  }

  /**
   * Creates a strict `workspaceSeq`-ordered event stream controller shared by Ink TUI and `agora attach --follow` (T1 / S1):
   *  - During normal flow, delivers live events immediately in ascending `workspaceSeq` order.
   *  - Upon `workspace.catchup_required`, pauses direct live delivery (recording ONLY the highest seen live `targetSeq`
   *    without buffering payloads in memory), sequentially drains bounded `workspace.events_page` chunks until
   *    `appliedSeq >= targetSeq` with no new gaps, and only then resumes direct live delivery!
   *  - If a page request fails transiently (Phase 3 4th-review maintenance item), NEVER exits `catchingUp` and NEVER
   *    allows subsequent live events to advance `appliedSeq` over the gap: preserves the last contiguous `appliedSeq`,
   *    notifies `onCatchupError`, and retries automatically (or on the next `onCatchupRequired` / `retryCatchup()`).
   */
  createOrderedEventStream(options: {
    readonly workspaceId?: string;
    readonly pageSize?: number;
    readonly retryDelayMs?: number;
    readonly onEvent: (event: PersistentWorkspaceEvent) => void;
    readonly onCatchupSettled?: () => void;
    readonly onCatchupError?: (error: unknown, state: { readonly appliedSeq: number; readonly targetSeq: number }) => void;
  }): {
    initialize(snapshotSeq: number, missedEvents?: readonly PersistentWorkspaceEvent[]): void;
    onLiveEvent(event: PersistentWorkspaceEvent): void;
    onCatchupRequired(info: { readonly fromSeq: number }): void;
    retryCatchup(): void;
    getState(): { readonly appliedSeq: number; readonly targetSeq: number; readonly catchingUp: boolean; readonly hasError: boolean };
    waitIdle(): Promise<void>;
    close(): void;
  } {
    let initialized = false;
    let closed = false;
    let appliedSeq = 0;
    let catchingUp = false;
    let targetSeq = 0;
    let catchupDirty = false;
    let hasError = false;
    let activeLoop: Promise<void> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const preInitQueue: PersistentWorkspaceEvent[] = [];
    const retryDelayMs = options.retryDelayMs ?? 250;

    const clearRetryTimer = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const deliverStrictlyOrdered = (ev: PersistentWorkspaceEvent) => {
      if (closed || ev.workspaceSeq <= appliedSeq) return;
      appliedSeq = ev.workspaceSeq;
      options.onEvent(ev);
    };

    const ensureCatchupLoop = () => {
      if (closed || !initialized || activeLoop) return;
      clearRetryTimer();
      activeLoop = (async () => {
        let failed = false;
        try {
          while (!closed && catchingUp) {
            catchupDirty = false;
            const res = await this.catchUpMissedEvents({
              ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
              fromSeq: appliedSeq,
              pageSize: options.pageSize ?? 8,
              onEvent: (ev) => deliverStrictlyOrdered(ev),
            });
            if (closed) break;
            hasError = false;
            if (!catchupDirty && appliedSeq >= targetSeq) {
              catchingUp = false;
              break;
            }
            // Safety: if DB has no newer events for this workspace past `appliedSeq`, avoid spinning
            if (!catchupDirty && res.count === 0) {
              catchingUp = false;
              break;
            }
          }
          if (!closed && !catchingUp) {
            options.onCatchupSettled?.();
          }
        } catch (error) {
          // Keep `catchingUp = true` and preserve `appliedSeq` so future live events CANNOT skip over the gap!
          failed = true;
          hasError = true;
          catchupDirty = true;
          if (!closed) {
            options.onCatchupError?.(error, { appliedSeq, targetSeq });
          }
        } finally {
          activeLoop = null;
          if (!closed && catchingUp) {
            if (failed) {
              if (retryDelayMs > 0) {
                retryTimer = setTimeout(() => {
                  retryTimer = null;
                  if (!closed && catchingUp) {
                    ensureCatchupLoop();
                  }
                }, retryDelayMs);
                retryTimer.unref();
              }
            } else {
              ensureCatchupLoop();
            }
          }
        }
      })();
    };

    return {
      initialize: (snapshotSeq, missedEvents = []) => {
        if (closed) return;
        for (const ev of missedEvents) {
          deliverStrictlyOrdered(ev);
        }
        if (snapshotSeq > appliedSeq) {
          appliedSeq = snapshotSeq;
        }
        initialized = true;
        const buffered = preInitQueue.splice(0, preInitQueue.length);
        for (const ev of buffered) {
          if (catchingUp) {
            if (ev.workspaceSeq > targetSeq) targetSeq = ev.workspaceSeq;
            catchupDirty = true;
          } else {
            deliverStrictlyOrdered(ev);
          }
        }
        if (catchingUp) {
          ensureCatchupLoop();
        }
      },
      onLiveEvent: (ev) => {
        if (closed) return;
        if (!initialized) {
          preInitQueue.push(ev);
          return;
        }
        if (ev.workspaceSeq <= appliedSeq) return;
        if (catchingUp) {
          if (ev.workspaceSeq > targetSeq) targetSeq = ev.workspaceSeq;
          catchupDirty = true;
          return;
        }
        deliverStrictlyOrdered(ev);
      },
      onCatchupRequired: ({ fromSeq }) => {
        if (closed) return;
        if (fromSeq > targetSeq) targetSeq = fromSeq;
        catchingUp = true;
        catchupDirty = true;
        ensureCatchupLoop();
      },
      retryCatchup: () => {
        if (closed || !catchingUp) return;
        catchupDirty = true;
        ensureCatchupLoop();
      },
      getState: () => ({ appliedSeq, targetSeq, catchingUp, hasError }),
      waitIdle: async () => {
        while (activeLoop) {
          await activeLoop;
        }
      },
      close: () => {
        closed = true;
        catchingUp = false;
        clearRetryTimer();
        preInitQueue.length = 0;
      },
    };
  }

  getWaveSummary(waveId: string, workspaceId?: string): Promise<WaveRunSummary> {
    return this.request('wave.summary', { waveId, ...(workspaceId ? { workspaceId } : {}) });
  }

  runWave(
    waveId: string,
    workspaceId?: string,
    staffing?: { projectId: string; requestedWorkerIds: readonly string[] },
  ): Promise<WaveRunSummary> {
    return this.request('wave.run', { waveId, ...(workspaceId ? { workspaceId } : {}), ...staffing });
  }

  reconcile(params: {
    intentId: string;
    action: ReconcileAction;
    expectedWriteGeneration?: number;
    confirmedStopEvidence?: Exclude<ExecutionStopEvidence, 'running' | 'unknown'>;
    commandId?: string;
    workspaceId?: string;
    operatorId?: string;
    note?: string;
  }): Promise<unknown> {
    return this.request('reconcile.execute', {
      ...params,
      commandId: params.commandId ?? `cmd-${randomUUID()}`,
    });
  }

  decideApproval(params: {
    approvalId: string;
    decision: 'allow_once' | 'allow_session' | 'deny' | { optionId: string };
    commandId?: string;
    workspaceId?: string;
  }): Promise<unknown> {
    return this.request('approval.decide', {
      ...params,
      commandId: params.commandId ?? `cmd-${randomUUID()}`,
    });
  }

  answerUserInput(params: {
    inputId: string;
    answers: Record<string, string[]>;
    commandId?: string;
    workspaceId?: string;
  }): Promise<unknown> {
    return this.request('user_input.answer', {
      ...params,
      commandId: params.commandId ?? `cmd-${randomUUID()}`,
    });
  }

  getCommonsStatus(workspaceId?: string): Promise<unknown> {
    return this.request('commons.status', workspaceId ? { workspaceId } : {});
  }

  reindexCommons(workspaceId?: string): Promise<unknown> {
    return this.request('commons.reindex', workspaceId ? { workspaceId } : {});
  }

  syncCommons(params?: { workspaceId?: string; remote?: string; branch?: string }): Promise<unknown> {
    return this.request('commons.sync', {
      ...(params?.workspaceId ? { workspaceId: params.workspaceId } : {}),
      ...(params?.remote ? { remote: params.remote } : {}),
      ...(params?.branch ? { branch: params.branch } : {}),
    });
  }

  searchCommonsKb(query: string, workspaceId?: string): Promise<unknown> {
    return this.request('commons.kb_search', { query, ...(workspaceId ? { workspaceId } : {}) });
  }

  listCommonsTools(params?: { workspaceId?: string; name?: string; onlyEnabled?: boolean }): Promise<unknown> {
    return this.request('commons.tools_list', {
      ...(params?.workspaceId ? { workspaceId: params.workspaceId } : {}),
      ...(params?.name ? { name: params.name } : {}),
      ...(params?.onlyEnabled !== undefined ? { onlyEnabled: params.onlyEnabled } : {}),
    });
  }

  enableCommonsTool(params: { name: string; version: string; workspaceId?: string }): Promise<unknown> {
    return this.request('commons.tool_enable', params);
  }

  rollbackCommonsTool(params: { name: string; workspaceId?: string }): Promise<unknown> {
    return this.request('commons.tool_rollback', params);
  }

  revokeCommonsTool(params: {
    name: string;
    version: string;
    global?: boolean;
    reason?: string;
    remote?: string;
    branch?: string;
    workspaceId?: string;
  }): Promise<unknown> {
    return this.request('commons.tool_revoke', params);
  }

  listCommonsSkills(params?: { workspaceId?: string; name?: string; onlyEnabled?: boolean }): Promise<unknown> {
    return this.request('commons.skills_list', {
      ...(params?.workspaceId ? { workspaceId: params.workspaceId } : {}),
      ...(params?.name ? { name: params.name } : {}),
      ...(params?.onlyEnabled !== undefined ? { onlyEnabled: params.onlyEnabled } : {}),
    });
  }

  enableCommonsSkill(params: { name: string; version: string; workspaceId?: string }): Promise<unknown> {
    return this.request('commons.skill_enable', params);
  }

  revokeCommonsSkill(params: {
    name: string;
    version: string;
    global?: boolean;
    reason?: string;
    remote?: string;
    branch?: string;
    workspaceId?: string;
  }): Promise<unknown> {
    return this.request('commons.skill_revoke', params);
  }

  listWorktrees(params?: { workspaceId?: string; projectId?: string; taskId?: string }): Promise<unknown> {
    return this.request('worktree.list', {
      ...(params?.workspaceId ? { workspaceId: params.workspaceId } : {}),
      ...(params?.projectId ? { projectId: params.projectId } : {}),
      ...(params?.taskId ? { taskId: params.taskId } : {}),
    });
  }

  createWorktree(params: {
    projectId: string;
    taskId: string;
    agentId: string;
    baseRef?: string;
    callerAgentId?: string;
    workspaceId?: string;
    commandId?: string;
  }): Promise<unknown> {
    return this.request('worktree.create', {
      ...params,
      commandId: params.commandId ?? `cmd-${randomUUID()}`,
    });
  }

  mergeWorktree(params: {
    worktreeId: string;
    autoCommitMessage?: string;
    resolvedFiles?: Record<string, string>;
    postMergeChecksPassed?: boolean;
    callerAgentId?: string;
    workspaceId?: string;
    commandId?: string;
  }): Promise<unknown> {
    return this.request('worktree.merge', {
      ...params,
      commandId: params.commandId ?? `cmd-${randomUUID()}`,
    });
  }

  cleanupWorktree(params: {
    worktreeId: string;
    force?: boolean;
    callerAgentId?: string;
    workspaceId?: string;
    commandId?: string;
  }): Promise<unknown> {
    return this.request('worktree.cleanup', {
      ...params,
      commandId: params.commandId ?? `cmd-${randomUUID()}`,
    });
  }

  runPreset(params: Record<string, unknown>): Promise<unknown> {
    return this.request('preset.run', {
      ...params,
      commandId: typeof params.commandId === 'string' ? params.commandId : `cmd-${randomUUID()}`,
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (frame.notification === 'workspace.event' && frame.event) {
      this.streamHandlers.onPersistentEvent?.(frame.event as PersistentWorkspaceEvent);
      return;
    }
    if (frame.notification === 'workspace.delta' && frame.delta) {
      this.streamHandlers.onTransientDelta?.(frame.delta as TransientStreamDelta);
      return;
    }
    if (frame.notification === 'workspace.catchup_required') {
      const fromSeq = typeof frame.fromSeq === 'number' ? frame.fromSeq : 0;
      this.streamHandlers.onCatchupRequired?.({ fromSeq });
      return;
    }

    if (typeof frame.id === 'number') {
      const pending = this.pending.get(frame.id);
      if (!pending) return;
      this.pending.delete(frame.id);
      if (typeof frame.error === 'object' && frame.error !== null) {
        const err = frame.error as { code?: string; statusCode?: number; message?: string };
        pending.reject(
          new DaemonClientError(err.code ?? 'DAEMON_ERROR', err.statusCode ?? 500, err.message ?? 'Daemon RPC error'),
        );
      } else {
        pending.resolve(frame.result);
      }
    }
  }
}
