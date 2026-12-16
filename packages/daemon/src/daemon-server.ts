import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type { ActorKey, ConcurrencyConfig } from '@agora/protocol';
import { DaemonRpcRequestSchema, formatUserActorKey } from '@agora/protocol';
import {
  type AgoraOrchestrator, UserWorkspace, CommonsCoordinator, EntityNotFoundError,
  GlobalDirectoryLockCoordinator, ThreePoolScheduler,
} from '@agora/core';
import { AgentTokenAuthority, createStdioMcpServerSpec, RoleScopedMcpRouter } from '@agora/mcp-server';
import { routeWorkspace } from './workspace-routes.js';

export interface AgoraDaemonServerOptions {
  readonly openWorkspace?: (id: string, root: string, configFile?: string) => AgoraOrchestrator;
  readonly onStop?: () => void;
  /** A replacement daemon serves health probes only until the supervisor commits. */
  readonly upgradeId?: string;
  readonly release?: string;
  readonly socketPath: string;
  /** Optional explicit Daemon-wide role concurrency caps shared across all registered workspaces. */
  readonly globalConcurrency?: ConcurrencyConfig;
  /** Optional explicit Daemon-wide resident process cap shared across all registered workspaces. */
  readonly globalMaxResidentProcesses?: number;
  /** Optional L2 Commons directory managed exclusively by this Daemon's CommonsCoordinator. */
  readonly commonsDir?: string;
  /** Optional pre-created CommonsCoordinator instance shared across all registered workspaces. */
  readonly commonsCoordinator?: CommonsCoordinator;
  /** Bounded per-client socket buffer threshold (bytes) above which transient deltas are dropped for slow attach clients. */
  readonly slowClientDeltaDropHighWaterBytes?: number;
  /** Bounded per-client socket buffer threshold (bytes) above which persistent events degrade to snapshot catch-up. */
  readonly slowClientPersistentCatchupHighWaterBytes?: number;
  /** Optional HMAC secret for Daemon-hosted role-scoped MCP bridge tokens (survives restart when pinned). */
  readonly mcpTokenSecret?: string;
  /** Explicitly enable/disable automatic role-scoped stdio MCP server injection (defaults to auto for real engines). */
  readonly enableRoleMcp?: boolean;
}

/** Serve workspace RPCs over a local NDJSON socket with shared role limits and bounded client queues. */
export class AgoraDaemonServer {
  readonly socketPath: string;
  private readonly options: AgoraDaemonServerOptions;
  private readonly workspaces = new Map<string, AgoraOrchestrator>();
  private readonly users = new Map<string, UserWorkspace>();
  private readonly mcpRouters = new Map<string, RoleScopedMcpRouter>();
  private readonly tokenAuthority: AgentTokenAuthority;
  private globalScheduler: ThreePoolScheduler | null = null;
  private readonly globalLockCoordinator = new GlobalDirectoryLockCoordinator();
  private commonsCoordinator: CommonsCoordinator | null;
  private readonly ownsCommonsCoordinator: boolean;
  private readonly slowClientHighWaterBytes: number;
  private readonly slowClientCatchupHighWaterBytes: number;
  private server: Server | null = null;
  private readonly activeSockets = new Set<Socket>();
  private drainId?: string;
  private staged?: string;
  private stopping = false;
  private requests = 0;
  private lease?: NodeJS.Timeout;
  private droppedTransientDeltas = 0;
  private degradedCatchupEvents = 0;
  private catchupNotificationsSent = 0;
  private peakClientWritableBytes = 0;

  constructor(options: AgoraDaemonServerOptions) {
    this.socketPath = options.socketPath;
    this.options = options;
    this.staged = options.upgradeId;
    this.tokenAuthority = new AgentTokenAuthority(options.mcpTokenSecret ?? randomBytes(32).toString('hex'),
      principal => this.workspaces.get(principal.workspaceId)?.activeReview(principal.agentId)?.session);
    this.slowClientHighWaterBytes = options.slowClientDeltaDropHighWaterBytes ?? 64 * 1024;
    this.slowClientCatchupHighWaterBytes = Math.max(
      this.slowClientHighWaterBytes * 2,
      options.slowClientPersistentCatchupHighWaterBytes ?? 256 * 1024,
    );
    if (options.commonsCoordinator) {
      this.commonsCoordinator = options.commonsCoordinator;
      this.ownsCommonsCoordinator = false;
    } else if (options.commonsDir) {
      this.commonsCoordinator = null;
      this.ownsCommonsCoordinator = true;
    } else {
      this.commonsCoordinator = null;
      this.ownsCommonsCoordinator = false;
    }
  }

  getCommonsCoordinator(): CommonsCoordinator | null {
    if (!this.commonsCoordinator && this.ownsCommonsCoordinator && this.options.commonsDir)
      this.commonsCoordinator = new CommonsCoordinator({ commonsDir: this.options.commonsDir });
    return this.commonsCoordinator;
  }

  getDroppedTransientDeltaCount(): number {
    return this.droppedTransientDeltas;
  }

  getSlowClientTelemetry(): {
    readonly droppedTransientDeltas: number;
    readonly degradedCatchupEvents: number;
    readonly catchupNotificationsSent: number;
    readonly peakClientWritableBytes: number;
  } {
    return {
      droppedTransientDeltas: this.droppedTransientDeltas,
      degradedCatchupEvents: this.degradedCatchupEvents,
      catchupNotificationsSent: this.catchupNotificationsSent,
      peakClientWritableBytes: this.peakClientWritableBytes,
    };
  }

  getGlobalScheduler(): ThreePoolScheduler | null {
    return this.globalScheduler;
  }

  private computeGlobalLimits(): { readonly concurrency: ConcurrencyConfig; readonly maxResidentProcesses: number } {
    let chief = 0;
    let pm = 0;
    let worker = 0;
    let maxResident = 0;
    for (const ws of this.workspaces.values()) {
      const lim = ws.scheduler.getLimits();
      chief = Math.max(chief, lim.chief);
      pm = Math.max(pm, lim.pm);
      worker = Math.max(worker, lim.worker);
      maxResident = Math.max(maxResident, ws.scheduler.getLocalMaxResidentProcesses());
    }
    return {
      concurrency: this.options.globalConcurrency
        ? { ...this.options.globalConcurrency }
        : { chief: Math.max(1, chief), pm: Math.max(1, pm), worker: Math.max(1, worker) },
      maxResidentProcesses: this.options.globalMaxResidentProcesses ?? Math.max(1, maxResident),
    };
  }

  registerWorkspace(orchestrator: AgoraOrchestrator): void {
    this.workspaces.set(orchestrator.workspaceId, orchestrator);
    this.users.set(orchestrator.workspaceId, new UserWorkspace(orchestrator));
    const { concurrency, maxResidentProcesses } = this.computeGlobalLimits();
    if (!this.globalScheduler) {
      this.globalScheduler = new ThreePoolScheduler({
        concurrency,
        maxResidentProcesses,
        clock: orchestrator.clock,
      });
    } else {
      this.globalScheduler.setLimits(concurrency);
      this.globalScheduler.setMaxResidentProcesses(maxResidentProcesses);
    }
    orchestrator.scheduler.attachGlobalScheduler(this.globalScheduler);
    orchestrator.lockManager.attachGlobalCoordinator(this.globalLockCoordinator);
    this.mcpRouters.set(orchestrator.workspaceId, new RoleScopedMcpRouter(orchestrator, this.tokenAuthority));
    if (this.options.enableRoleMcp !== false) {
      orchestrator.setDefaultMcpServersFactory((principal, engineKind) => {
        if (this.options.enableRoleMcp !== true && engineKind === 'scripted-mock') {
          return [];
        }
        return [
          createStdioMcpServerSpec({
            socketPath: this.socketPath,
            workspaceId: orchestrator.workspaceId,
            token: this.tokenAuthority.issue(principal),
          }),
        ];
      });
    }
    if (this.commonsCoordinator || this.ownsCommonsCoordinator)
      orchestrator.attachCommonsCoordinator(this.commonsCoordinator ?? (() => this.getCommonsCoordinator()));
  }

  getWorkspace(workspaceId: string): AgoraOrchestrator {
    const ws = this.workspaces.get(workspaceId);
    if (!ws) throw new EntityNotFoundError('Workspace', workspaceId);
    return ws;
  }

  async start(): Promise<void> {
    // Boot every registered workspace BEFORE opening socket (rebuilds write locks first!)
    for (const ws of this.workspaces.values()) {
      if (!ws.isBooted()) {
        ws.boot();
      }
    }

    mkdirSync(dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) {
      unlinkSync(this.socketPath);
    }

    this.server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => {
        this.server!.off('error', reject);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    clearTimeout(this.lease);
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }
    if (this.ownsCommonsCoordinator && this.commonsCoordinator) {
      this.commonsCoordinator.close();
    }
  }

  private handleConnection(socket: Socket): void {
    this.activeSockets.add(socket);
    let activeAttachCleanup: (() => void) | null = null;
    const rl = createInterface({ input: socket, crlfDelay: Infinity });

    const cleanup = () => {
      rl.close();
      if (activeAttachCleanup) {
        const fn = activeAttachCleanup;
        activeAttachCleanup = null;
        fn();
      }
      this.activeSockets.delete(socket);
    };

    let degradedCatchupFromSeq: number | null = null;
    let drainHooked = false;

    const sendFrame = (frame: Record<string, unknown>) => {
      if (socket.destroyed || !socket.writable || socket.writableEnded) return;
      // Bounded slow-client backpressure (Rev 2.3 §8.1):
      //  1. Drop transient deltas past `slowClientHighWaterBytes` (or while degraded)
      //  2. If persistent backlog exceeds `slowClientCatchupHighWaterBytes`, pause live per-event writes
      //     and emit ONE bounded `workspace.catchup_required` notification on socket drain!
      if (
        frame.notification === 'workspace.delta' &&
        (degradedCatchupFromSeq !== null || socket.writableLength > this.slowClientHighWaterBytes)
      ) {
        this.droppedTransientDeltas++;
        return;
      }
      if (
        frame.notification === 'workspace.event' &&
        (degradedCatchupFromSeq !== null || socket.writableLength > this.slowClientCatchupHighWaterBytes)
      ) {
        const evSeq =
          typeof frame.event === 'object' && frame.event !== null && 'workspaceSeq' in frame.event
            ? Number((frame.event as { workspaceSeq: number }).workspaceSeq)
            : 0;
        const candidateFrom = Math.max(0, evSeq - 1);
        degradedCatchupFromSeq =
          degradedCatchupFromSeq === null ? candidateFrom : Math.min(degradedCatchupFromSeq, candidateFrom);
        this.degradedCatchupEvents++;
        if (!drainHooked) {
          drainHooked = true;
          socket.once('drain', () => {
            drainHooked = false;
            if (socket.destroyed || !socket.writable || socket.writableEnded) return;
            if (degradedCatchupFromSeq !== null) {
              const fromSeq = degradedCatchupFromSeq;
              degradedCatchupFromSeq = null;
              this.catchupNotificationsSent++;
              try {
                socket.write(`${JSON.stringify({ notification: 'workspace.catchup_required', fromSeq })}\n`, (err) => {
                  if (err) cleanup();
                });
              } catch {
                cleanup();
              }
            }
          });
        }
        return;
      }
      try {
        socket.write(`${JSON.stringify(frame)}\n`, (err) => {
          if (err) cleanup();
        });
        if (socket.writableLength > this.peakClientWritableBytes) {
          this.peakClientWritableBytes = socket.writableLength;
        }
      } catch {
        cleanup();
      }
    };

    const setAttachCleanup = (fn: () => void) => {
      if (activeAttachCleanup) {
        activeAttachCleanup();
      }
      activeAttachCleanup = fn;
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.handleLine(trimmed, sendFrame, setAttachCleanup);
    });

    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);
  }

  private busy() {
    return this.requests > 0 || [...this.workspaces.values()].some(ws => ws.upgradeBusy);
  }

  private resume(ws: AgoraOrchestrator, waves: string[]) {
    for (const waveId of waves) {
      if (!ws.canResumeAfterUpgrade(waveId)) continue;
      ws.store.appendEvent('upgrade.resuming', { waveId });
      void this.users.get(ws.workspaceId)!.run(waveId).then(() => {
        ws.store.appendEvent('upgrade.settled', { waveId, status: ws.store.getWave(waveId)?.status });
      }, error => {
        ws.store.appendEvent('upgrade.resume_failed', { waveId, message: String(error) });
      });
    }
  }

  private releaseDrain() {
    clearTimeout(this.lease);
    this.drainId = undefined;
    for (const ws of this.workspaces.values()) this.resume(ws, ws.cancelUpgrade());
  }

  private upgrade(action: unknown, id: unknown) {
    if (!this.options.onStop || typeof id !== 'string' || !id) throw new Error('Expected a managed upgrade');
    if (action === 'activate' && this.staged === id) {
      const plans = [...this.workspaces.values()].map(ws => {
        const plan = ws.store.getSetting<{ id: string; waves: string[] }>('upgrade.resume');
        return { ws, waves: plan?.id === id ? plan.waves : [] };
      });
      this.staged = undefined;
      for (const { ws, waves } of plans) {
        ws.store.setSetting('upgrade.resume', undefined);
        this.resume(ws, waves);
      }
      return { resumed: plans.reduce((n, p) => n + p.waves.length, 0) };
    }
    if (this.staged || (this.drainId && this.drainId !== id)) throw new Error('Another upgrade owns this daemon');
    if (action === 'abort') {
      if (this.drainId === id) this.releaseDrain();
      return { aborted: true };
    }
    if (action !== 'drain') throw new Error('Unknown upgrade action');
    this.drainId = id;
    for (const ws of this.workspaces.values()) ws.beginUpgrade();
    clearTimeout(this.lease);
    this.lease = setTimeout(() => this.releaseDrain(), 30_000);
    this.lease.unref();
    return { ready: !this.busy(), workspaces: [...this.workspaces.keys()] };
  }

  private async handleLine(
    line: string,
    sendFrame: (frame: Record<string, unknown>) => void,
    setAttachCleanup: (fn: () => void) => void,
  ): Promise<void> {
    let counted = false;
    let reqId: string | number = 0;
    try {
      const raw = JSON.parse(line);
      const req = DaemonRpcRequestSchema.parse(raw);
      reqId = req.id;
      const p = req.params;

      if (this.stopping) throw new Error('Daemon is stopping');
      if (req.method === 'daemon.upgrade') {
        sendFrame({ id: reqId, result: this.upgrade(p.action, p.id) });
        return;
      }
      if (req.method === 'daemon.ping') {
        sendFrame({
          id: reqId,
          result: { ok: true, workspaces: [...this.workspaces.keys()], ...(this.options.release && {
            release: this.options.release, pid: process.pid, staged: this.staged,
          }) },
        });
        return;
      }

      const workspaceId = String(p.workspaceId ?? [...this.workspaces.keys()][0] ?? '');
      if (req.method === 'daemon.stop') {
        if (!this.options.onStop) throw new Error('Externally managed daemon');
        if ([...this.workspaces.values()].some(w => w.store.listPrincipals().some(a => w.isAgentBusy(a.agentId)))) {
          throw new Error('Daemon has active turns. Cancel or wait for them to finish.');
        }
        if (this.staged || this.drainId || p.upgradeId) {
          if (p.upgradeId !== (this.drainId ?? this.staged) || this.busy()) throw new Error('Upgrade not ready');
          if (this.drainId) {
            for (const ws of this.workspaces.values()) {
              ws.store.setSetting('upgrade.resume', { id: this.drainId, waves: ws.collectUpgradeWaves() });
            }
          }
        }
        this.stopping = true;
        clearTimeout(this.lease);
        sendFrame({ id: reqId, result: { stopping: true } });
        setImmediate(this.options.onStop);
        return;
      }
      if (this.staged && req.method !== 'workspace.snapshot') throw new Error('新版本正在自检，请稍后重试');
      if (this.drainId && !['workspace.snapshot','workspace.attach','workspace.status','workspace.events_page',
        'wave.summary','wave.cancel','task.cancel','approval.decide','user_input.answer','mcp.tools_call','mcp.tools_list'].includes(req.method)) {
        throw new Error('正在升级，暂停接收新任务。仍可处理当前轮次的审批。');
      }
      counted = true;
      this.requests++;
      if (req.method === 'workspace.open') {
        if (!this.workspaces.has(workspaceId)) {
          if (!this.options.openWorkspace) throw new EntityNotFoundError('Workspace', workspaceId);
          const config = typeof p.configFile === 'string' ? p.configFile : undefined;
          this.registerWorkspace(this.options.openWorkspace(workspaceId, String(p.rootDir), config));
        }
        const opened = this.getWorkspace(workspaceId);
        opened.models.refresh();
        sendFrame({ id: reqId, result: { workspaceId, rootDir: opened.store.getSetting('root'),
          projects: opened.store.listProjects(), models: opened.models.list() } });
        return;
      }
      const ws = this.getWorkspace(workspaceId);
      const userWorkspace = this.users.get(workspaceId)!;
      const actorKey: ActorKey =
        typeof p.actorKey === 'string' && /^(agent|user):/.test(p.actorKey)
          ? (p.actorKey as ActorKey)
          : formatUserActorKey(typeof p.operatorId === 'string' ? p.operatorId : 'cli');
      const commandId =
        typeof p.commandId === 'string' && p.commandId.trim().length > 0 ? p.commandId : `cmd-${randomUUID()}`;

      // Synchronous replies (especially attach) must precede notifications from the next request.
      const result = routeWorkspace(req, ws, userWorkspace, actorKey, commandId,
        req.method.startsWith('commons.') ? this.getCommonsCoordinator() : this.commonsCoordinator,
        this.mcpRouters.get(workspaceId), sendFrame, setAttachCleanup);
      sendFrame({ id: reqId, result: result instanceof Promise ? await result : result });
    } catch (error) {
      const info = typeof error === 'object' && error !== null ? error : {};
      const code = 'code' in info ? String(info.code) : 'DAEMON_ERROR';
      const statusCode = 'statusCode' in info ? Number(info.statusCode) : 500;
      const message = error instanceof Error ? error.message : String(error);
      sendFrame({ id: reqId, error: { code, statusCode, message } });
    } finally {
      if (counted) this.requests--;
    }
  }
}
