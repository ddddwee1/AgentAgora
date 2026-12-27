import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type {
  ExecutionStopEvidence, InboxReconcileAction, PersistentWorkspaceEvent, PoolStatusSnapshot, ReconcileAction,
  TransientStreamDelta, WaveRunSummary, WorkspaceSnapshot, WorktreeReconcileAction,
} from '@agora/protocol';
import { giveProof, withdrawProof } from './operator-proof.js';

export class DaemonClientError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message);
    this.name = 'DaemonClientError';
  }
}

const disconnected = () => new DaemonClientError('DISCONNECTED', 503, 'Disconnected from AgentAgora daemon');

export interface AttachStreamHandlers {
  readonly onPersistentEvent?: (event: PersistentWorkspaceEvent) => void;
  readonly onTransientDelta?: (delta: TransientStreamDelta) => void;
  readonly onCatchupRequired?: (info: { readonly fromSeq: number }) => void;
  /** The connection ended without a call to `close()`. The subscription is gone with it. */
  readonly onDisconnected?: () => void;
}

/** NDJSON client over local AgentAgora Unix Domain Socket. */
type Command = { commandId?: string; workspaceId?: string; operatorId?: string }
type WorktreeCommand = Command & { callerAgentId?: string }
export class AgoraDaemonClient {
  private socket: Socket | null = null;
  private rl: ReadlineInterface | null = null;
  private connecting: Promise<void> | null = null;
  private closes = 0;
  private nextId = 1;
  private readonly pending = new Map<number, { socket: Socket; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private streamHandlers: AttachStreamHandlers = {};

  /** `operatorId` names who acts through this client, such as `remote:Safari·iPhone`. The Daemon defaults to `cli`. */
  expectedGeneration?:string;
  constructor(private readonly socketPath: string, private readonly operatorId?: string) {}

  connect(): Promise<void> {
    if (!this.connecting && this.socket && !this.socket.destroyed) return Promise.resolve();
    return this.connecting ??= this.open().finally(() => { this.connecting = null; });
  }

  private async open(): Promise<void> {
    const { closes } = this;
    const sock = await new Promise<Socket>((resolve, reject) => {
      const sock = createConnection(this.socketPath);
      sock.once('error', reject);
      sock.once('connect', () => {
        sock.off('error', reject);
        // A controlled daemon replacement may reset an idle attach socket.
        sock.on('error', () => sock.destroy());
        resolve(sock);
      });
    });
    if (closes !== this.closes) {
      sock.destroy();
      throw disconnected();
    }
    this.socket = sock;
    this.rl = createInterface({ input: sock, crlfDelay: Infinity });
    this.rl.on('error', () => sock.destroy());
    this.rl.on('line', (line) => this.handleLine(line));
    sock.on('close', () => {
      for (const [id, p] of this.pending) {
        if (p.socket !== sock) continue;
        this.pending.delete(id);
        p.reject(disconnected());
      }
      if (closes === this.closes) this.streamHandlers.onDisconnected?.();
    });
    try {
      await this.prove();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** The daemon obeys only a process that can write next to its socket. A command inside an engine sandbox cannot. */
  private async prove(): Promise<void> {
    let challenge: string;
    try {
      ({ challenge } = await this.call<{ challenge: string }>('daemon.hello', {}));
    } catch (error) {
      if (error instanceof DaemonClientError && error.code === 'DISCONNECTED') throw error;
      return; // A daemon before 0.22.4 does not know the request and asks for no proof.
    }
    try {
      giveProof(this.socketPath, challenge);
    } catch (cause) {
      throw new DaemonClientError('OPERATOR_REQUIRED', 403,
        '当前进程不能写入 Agora 的数据目录，可能正在沙箱中运行，操作未执行。请在本机终端运行此命令。' +
        (cause instanceof Error ? ' · ' + cause.message : ''));
    }
    try {
      await this.call('daemon.prove', {});
    } finally {
      withdrawProof(this.socketPath, challenge);
    }
  }

  get connected(): boolean {
    return !!this.socket && !this.socket.destroyed;
  }

  close(): void {
    this.closes++;
    this.rl?.close();
    this.rl = null;
    this.socket?.destroy();
    this.socket = null;
  }

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.connecting || !this.socket || this.socket.destroyed) await this.connect();
    if(this.expectedGeneration && method!=='workspace.attach')
      params={...params,expectedGeneration:this.expectedGeneration};
    if (method === 'workspace.library' && this.operatorId && this.operatorId !== 'cli')
      return this.call<T>(method,{...params,operatorId:this.operatorId,remoteRead:true});
    return this.call<T>(method, this.operatorId && params.operatorId === undefined && params.actorKey === undefined
      ? { ...params, operatorId: this.operatorId } : params);
  }

  private call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const { socket } = this;
    if (!socket) return Promise.reject(disconnected());
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { socket, resolve: (v) => resolve(v as T), reject });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  getStatus(workspaceId?: string): Promise<{ workspaceId: string; daemonEpoch: number; status: PoolStatusSnapshot }> {
    return this.request('workspace.status', workspaceId ? { workspaceId } : {});
  }

  getSnapshot(workspaceId?: string, view?: 'tui'): Promise<WorkspaceSnapshot> {
    return this.request('workspace.snapshot', { workspaceId, view });
  }

  async attach(
    params: { workspaceId?: string; fromSeq?: number; includeTransientDeltas?: boolean; subscribe?: boolean; view?: 'tui' },
    handlers?: AttachStreamHandlers,
  ): Promise<{ snapshot: WorkspaceSnapshot; missedEvents: PersistentWorkspaceEvent[] }> {
    if (params.subscribe !== false) {
      this.streamHandlers = handlers ?? {};
    }
    return this.request('workspace.attach', params);
  }

  getEventsPage(params: {
    workspaceId?: string;
    afterSeq: number;
    upToSeq?: number;
    limit?: number;
  }): Promise<{ events: PersistentWorkspaceEvent[]; nextCursor: number; hasMore: boolean }> {
    return this.request('workspace.events_page', params);
  }

  /** Replay bounded event pages without replacing the live subscription. */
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

  /** Pause live delivery on gaps. Retain only the highest target sequence and retry from the last contiguous event. */
  createOrderedEventStream(options: {
    readonly workspaceId?: string;
    readonly pageSize?: number;
    readonly retryDelayMs?: number;
    readonly onEvent: (event: PersistentWorkspaceEvent) => void;
    readonly onCatchupSettled?: () => void;
    readonly onCatchupError?: (error: unknown, state: { readonly appliedSeq: number; readonly targetSeq: number }) => void;
  }): {
    initialize(snapshotSeq: number, missedEvents?: readonly PersistentWorkspaceEvent[]): void;
    /** Hold back live events until the next `initialize`, which first applies what was missed. */
    pause(): void;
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
            // Empty pages can occur when other workspaces advance the sequence.
            if (!catchupDirty && (appliedSeq >= targetSeq || res.count === 0)) catchingUp = false;
          }
          if (!closed && !catchingUp) options.onCatchupSettled?.();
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
          if (!closed && catchingUp && !failed) ensureCatchupLoop();
          if (!closed && catchingUp && failed && retryDelayMs > 0) {
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (!closed && catchingUp) ensureCatchupLoop();
            }, retryDelayMs);
            retryTimer.unref();
          }
        }
      })();
    };

    const advanceTarget = (seq: number) => {
      targetSeq = Math.max(seq, targetSeq);
      catchupDirty = true;
    };
    const live = (ev: PersistentWorkspaceEvent) => {
      if (catchingUp) advanceTarget(ev.workspaceSeq);
      else deliverStrictlyOrdered(ev);
    };
    const catchUp = (seq: number) => {
      if (closed) return;
      advanceTarget(seq);
      catchingUp = true;
      ensureCatchupLoop();
    };

    return {
      initialize: (snapshotSeq, missedEvents = []) => {
        if (closed) return;
        for (const ev of missedEvents) deliverStrictlyOrdered(ev);
        appliedSeq = Math.max(snapshotSeq, appliedSeq);
        initialized = true;
        for (const ev of preInitQueue.splice(0)) live(ev);
        if (catchingUp) ensureCatchupLoop();
      },
      pause: () => { initialized = false; },
      onLiveEvent: ev => {
        if (closed) return;
        if (!initialized) preInitQueue.push(ev);
        else if (ev.workspaceSeq > appliedSeq) live(ev);
      },
      onCatchupRequired: ({ fromSeq }) => catchUp(fromSeq),
      retryCatchup: () => {
        if (catchingUp) catchUp(targetSeq);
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

  private command(method: string, params: Command & Record<string, unknown>) {
    return this.request(method, { ...params, commandId: params.commandId ?? 'cmd-' + randomUUID() });
  }

  reconcile(params: Command & {
    intentId: string;
    action: ReconcileAction;
    expectedWriteGeneration?: number;
    seen?: string;
    decisions?: {id:string;limit:string|null}[];
    confirmedStopEvidence?: Exclude<ExecutionStopEvidence, 'running' | 'unknown'>;
    operatorId?: string;
    note?: string;
  }): Promise<unknown> {
    return this.command('reconcile.execute', params);
  }

  decideApproval(params: Command & {
    approvalId: string;
    decision: 'allow_once' | 'allow_session' | 'deny' | { optionId: string };
  }): Promise<unknown> {
    return this.command('approval.decide', params);
  }

  answerUserInput(params: Command & {
    inputId: string;
    answers: Record<string, string[]>;
  }): Promise<unknown> {
    return this.command('user_input.answer', params);
  }

  listWorktrees(params?: { workspaceId?: string; projectId?: string; taskId?: string }): Promise<unknown> {
    return this.request('worktree.list', { workspaceId: params?.workspaceId || undefined, projectId: params?.projectId || undefined, taskId: params?.taskId || undefined });
  }

  listWorktreeOperations(params?: {
    workspaceId?: string;
    worktreeId?: string;
    taskId?: string;
    phase?: string;
  }): Promise<unknown> {
    return this.request('worktree.operations', {
      workspaceId: params?.workspaceId || undefined,
      worktreeId: params?.worktreeId || undefined,
      taskId: params?.taskId || undefined,
      phase: params?.phase || undefined,
    });
  }

  reconcileWorktreeOperation(params: WorktreeCommand & {
    intentId: string;
    action: WorktreeReconcileAction;
    expectedWriteGeneration?: number;
    confirmedStopped?: boolean;
    note?: string;
  }): Promise<unknown> {
    return this.command('worktree.reconcile', params);
  }

  listInboxDeliveries(params?: {
    workspaceId?: string;
    recipientAgentId?: string;
    status?: string;
    scope?: string;
    turnLease?: string;
    generation?: number;
    staleOnly?: boolean;
  }): Promise<unknown> {
    return this.request('inbox.list', {
      workspaceId: params?.workspaceId || undefined,
      recipientAgentId: params?.recipientAgentId || undefined,
      status: params?.status || undefined,
      scope: params?.scope || undefined,
      turnLease: params?.turnLease || undefined,
      ...(params?.generation !== undefined ? { generation: params.generation } : {}),
      ...(params?.staleOnly === true ? { staleOnly: true } : {}),
    });
  }

  reconcileInboxDelivery(params: Command & {
    messageId: string;
    recipientAgentId: string;
    action: InboxReconcileAction;
    targetGeneration?: number;
    note?: string;
  }): Promise<unknown> {
    return this.command('inbox.reconcile', params);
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
      // A daemon before 0.22.4 answers a request that it cannot read with ID 0.
      const id = frame.id || [...this.pending.keys()].at(-1)!;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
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
