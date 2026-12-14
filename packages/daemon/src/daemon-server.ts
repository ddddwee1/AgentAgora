import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  ActorKey,
  ApprovalDecision,
  ConcurrencyConfig,
  ExecutionStopEvidence,
  ReconcileAction,
} from '@agora/protocol';
import { DaemonRpcRequestSchema, formatUserActorKey, ModelChoiceSchema } from '@agora/protocol';
import {
  type AgoraOrchestrator,
  UserWorkspace,
  validName,
  CommonsCoordinator,
  EntityNotFoundError,
  GlobalDirectoryLockCoordinator,
  ThreePoolScheduler,
} from '@agora/core';
import { AgentTokenAuthority, createStdioMcpServerSpec, RoleScopedMcpRouter } from '@agora/mcp-server';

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

/**
 * Local AgentAgora Daemon over Unix Domain Socket (NDJSON JSON-RPC).
 * Boots all registered workspaces (rebuilding persisted directory write locks FIRST!)
 * before accepting client RPCs, enforces Daemon-wide global role & resident caps across workspaces,
 * drives `wave.run` autonomously, and supports multi-client `attach` with full paginated catch-up.
 */
export class AgoraDaemonServer {
  readonly socketPath: string;
  private readonly options: AgoraDaemonServerOptions;
  private readonly workspaces = new Map<string, AgoraOrchestrator>();
  private readonly users = new Map<string, UserWorkspace>();
  private readonly mcpRouters = new Map<string, RoleScopedMcpRouter>();
  private readonly tokenAuthority: AgentTokenAuthority;
  private globalScheduler: ThreePoolScheduler | null = null;
  private readonly globalLockCoordinator = new GlobalDirectoryLockCoordinator();
  private readonly commonsCoordinator: CommonsCoordinator | null;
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
    this.tokenAuthority = new AgentTokenAuthority(options.mcpTokenSecret ?? randomBytes(32).toString('hex'));
    this.slowClientHighWaterBytes = options.slowClientDeltaDropHighWaterBytes ?? 64 * 1024;
    this.slowClientCatchupHighWaterBytes = Math.max(
      this.slowClientHighWaterBytes * 2,
      options.slowClientPersistentCatchupHighWaterBytes ?? 256 * 1024,
    );
    if (options.commonsCoordinator) {
      this.commonsCoordinator = options.commonsCoordinator;
      this.ownsCommonsCoordinator = false;
    } else if (options.commonsDir) {
      this.commonsCoordinator = new CommonsCoordinator({ commonsDir: options.commonsDir });
      this.ownsCommonsCoordinator = true;
    } else {
      this.commonsCoordinator = null;
      this.ownsCommonsCoordinator = false;
    }
  }

  getCommonsCoordinator(): CommonsCoordinator | null {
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

  registerWorkspace(orchestrator: AgoraOrchestrator): void {
    this.workspaces.set(orchestrator.workspaceId, orchestrator);
    this.users.set(orchestrator.workspaceId, new UserWorkspace(orchestrator));
    if (!this.globalScheduler) {
      this.globalScheduler = new ThreePoolScheduler({
        concurrency: this.options.globalConcurrency ?? orchestrator.scheduler.getLimits(),
        maxResidentProcesses: this.options.globalMaxResidentProcesses ?? orchestrator.scheduler.getMaxResidentProcesses(),
        clock: orchestrator.clock,
      });
    } else if (this.options.globalMaxResidentProcesses === undefined) {
      this.globalScheduler.ensureGlobalResidentCapAtLeast(orchestrator.scheduler.getMaxResidentProcesses());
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
    if (this.commonsCoordinator) {
      orchestrator.attachCommonsCoordinator(this.commonsCoordinator);
    }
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
          this.registerWorkspace(this.options.openWorkspace(workspaceId, String(p.rootDir), typeof p.configFile === 'string' ? p.configFile : undefined));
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

      switch (req.method) {
        case 'workspace.submit': {
          ws.models.refresh();
          const result = await userWorkspace.submit(actorKey, commandId, {
            text: String(p.text ?? ''), mode: p.mode === 'chat' || p.mode === 'auto' || p.mode === 'setup' ? p.mode : 'run',
            readOnly: p.readOnly === true, dryRun: p.dryRun === true, applyPreview: p.applyPreview === true,
            projectId: typeof p.projectId === 'string' ? p.projectId : undefined,
            requestedWorkerIds: p.requestedWorkerIds as string[] | undefined,
          });
          sendFrame({ id: reqId, result });
          return;
        }
        case 'workspace.message': {
          const result = await ws.intervene(actorKey, String(p.agentId), String(p.text ?? ''));
          sendFrame({ id: reqId, result });
          return;
        }
        case 'model.default': {
          if (p.scope === undefined) {
            ws.models.refresh();
            sendFrame({ id: reqId, result: ws.models.profiles() });
          } else {
            const choice = ModelChoiceSchema.parse(p);
            const result = ws.models.refresh({ scope: p.scope, choice });
            sendFrame({ id: reqId, result });
          }
          return;
        }
        case 'model.list': {
          ws.models.refresh();
          sendFrame({ id: reqId, result: ws.models.list() });
          return;
        }
        case 'model.set': {
          const agentId = String(p.agentId);
          if (p.inherit === true) ws.models.refresh();
          const requested = p.inherit === true ? 'inherit' : typeof p.backup === 'number' ? p.backup : ModelChoiceSchema.parse(p);
          const { result } = ws.store.executeIdempotentCommand({
            actorKey, commandId, commandType: 'model.set', payload: { agentId, requested },
            handler: () => ws.models.select(agentId, requested),
          });
          sendFrame({ id: reqId, result });
          return;
        }
        case 'org.create_project':
        case 'org.update_project':
        case 'org.create_worker':
        case 'org.update_worker': {
          const projectId = validName(String(p.projectId ?? ''), 'project');
          const agentId = String(p.agentId ?? '');
          const chief = ws.store.listPrincipals().find(a => a.active && a.role === 'chief');
          if (!chief) throw new EntityNotFoundError('Chief', workspaceId);
          const org = ws.topologyManager;
          const { result } = ws.store.executeIdempotentCommand({ actorKey, commandId, commandType: req.method, payload: p,
            handler: () => {
              if (req.method === 'org.create_project') {
                if (!p.rootDir) throw new Error('Missing project directory');
                return org.createProject(chief, commandId, { projectId, rootDir: String(p.rootDir), name: String(p.name ?? projectId) });
              }
              if (req.method === 'org.update_project') {
                const status = p.status;
                if (status !== 'active' && status !== 'archived' && status !== 'paused') throw new Error('Invalid project status');
                return org.setProjectStatus(chief, commandId, { projectId, status });
              }
              const pm = ws.policyGate.resolveProjectPm(projectId);
              if (req.method === 'org.create_worker') {
                if (!agentId || /\s/.test(agentId) || ws.store.getPrincipal(agentId)) throw new Error('Choose a distinct Worker ID without spaces');
                return org.createWorker(pm, commandId, { agentId });
              }
              return org.setWorkerActive(pm, commandId, { agentId, active: p.active === true });
            },
          });
          sendFrame({ id: reqId, result });
          return;
        }
        case 'delivery.changes': {
          sendFrame({ id: reqId, result: ws.worktreeManager.changes(String(p.projectId)) });
          return;
        }
        case 'delivery.commit': {
          const result = ws.worktreeManager.commit(String(p.projectId), Array.isArray(p.files) ? p.files : [],
            String(p.message ?? ''), actorKey);
          sendFrame({ id: reqId, result });
          return;
        }
        case 'workspace.status': {
          const status = ws.scheduler.getStatusSnapshot(ws.store);
          sendFrame({ id: reqId, result: { workspaceId, daemonEpoch: ws.store.daemonEpoch, status } });
          return;
        }

        case 'workspace.snapshot': {
          const snapshot = ws.buildWorkspaceSnapshot();
          sendFrame({ id: reqId, result: snapshot });
          return;
        }

        case 'workspace.events_page': {
          const afterSeq = typeof p.afterSeq === 'number' ? p.afterSeq : 0;
          const upToSeq = typeof p.upToSeq === 'number' ? p.upToSeq : ws.store.getLatestWorkspaceSeq();
          const limit = typeof p.limit === 'number' ? p.limit : 500;
          const page = ws.store.listEventsPage(afterSeq, upToSeq, limit);
          sendFrame({ id: reqId, result: page });
          return;
        }

        case 'workspace.attach': {
          const fromSeq = typeof p.fromSeq === 'number' ? p.fromSeq : undefined;
          const includeTransientDeltas = p.includeTransientDeltas !== false;
          const subscribeLive = p.subscribe !== false;
          if (!subscribeLive) {
            const { snapshot, missedEvents } = ws.attach(fromSeq);
            sendFrame({ id: reqId, result: { snapshot, missedEvents } });
            return;
          }
          const { snapshot, missedEvents, unsubscribe } = ws.attach(fromSeq, {
            onPersistentEvent: (event) => sendFrame({ notification: 'workspace.event', event }),
            ...(includeTransientDeltas
              ? { onTransientDelta: (delta) => sendFrame({ notification: 'workspace.delta', delta }) }
              : {}),
          });
          setAttachCleanup(unsubscribe);
          sendFrame({ id: reqId, result: { snapshot, missedEvents } });
          return;
        }

        case 'wave.summary': {
          const waveId = String(p.waveId);
          sendFrame({ id: reqId, result: ws.budgetTracker.evaluateWaveSummary(waveId) });
          return;
        }

        case 'wave.run': {
          const waveId = String(p.waveId);
          if (p.requestedWorkerIds !== undefined) {
            const projectId = String(p.projectId ?? '');
            if (!projectId || !ws.store.listTasks({ waveId, projectId }).length) {
              throw new EntityNotFoundError('WaveProject', projectId);
            }
            ws.ensureRequestedWorkers(waveId, ws.policyGate.resolveProjectPm(projectId), p.requestedWorkerIds);
          }
          const summary = await userWorkspace.run(waveId);
          sendFrame({ id: reqId, result: summary });
          return;
        }

        case 'wave.cancel': {
          const waveId = String(p.waveId);
          const res = ws.cancelWave(actorKey, commandId, waveId);
          const settledSummary = p.wait === false ? res.summary : await ws.waitForWaveCancellation(waveId);
          sendFrame({ id: reqId, result: { replayed: res.replayed, summary: settledSummary } });
          return;
        }

        case 'task.retry': {
          const taskId = String(p.taskId);
          const receipt = ws.store.executeIdempotentCommand({
            actorKey, commandId, commandType: 'task.retry', payload: { taskId },
            handler: () => {
              const task = ws.store.getTask(taskId);
              if (!task || !ws.budgetTracker.evaluateWaveSummary(task.waveId).missingDeliveries?.includes(taskId)) {
                throw new Error('Only a finished attempt with a missing deliverable may be retried here');
              }
              ws.budgetTracker.assertCanSpawnNewWork(task.waveId);
              return ws.store.updateTask(taskId, { status: 'ready', bumpRevision: true });
            },
          });
          sendFrame({ id: reqId, result: receipt.result });
          return;
        }
        case 'task.pause': {
          const res = ws.waitGroupEngine.pauseTask(actorKey, commandId, String(p.taskId));
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'task.unpause': {
          const res = ws.waitGroupEngine.unpauseTask(actorKey, commandId, String(p.taskId));
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'task.cancel': {
          const res = ws.cancelTask(actorKey, commandId, String(p.taskId));
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'approval.decide': {
          const res = await ws.decideApproval(actorKey, commandId, {
            approvalId: String(p.approvalId),
            decision: p.decision as ApprovalDecision,
          });
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'user_input.answer': {
          const res = await ws.answerUserInput(actorKey, commandId, {
            inputId: String(p.inputId),
            answers: (p.answers as Record<string, string[]>) ?? {},
          });
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'reconcile.execute': {
          const confirmed =
            p.confirmedStopEvidence === 'stopped_clean' ||
            p.confirmedStopEvidence === 'stopped_partial' ||
            p.confirmedStopEvidence === 'stopped_complete'
              ? (p.confirmedStopEvidence as Exclude<ExecutionStopEvidence, 'running' | 'unknown'>)
              : undefined;
          const res = await ws.reconciliationManager.reconcileAsync(actorKey, commandId, {
            intentId: String(p.intentId),
            action: p.action as ReconcileAction,
            ...(typeof p.expectedWriteGeneration === 'number'
              ? { expectedWriteGeneration: p.expectedWriteGeneration }
              : {}),
            ...(confirmed ? { confirmedStopEvidence: confirmed } : {}),
            ...(typeof p.note === 'string' ? { note: p.note } : {}),
          });
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'runtime.hibernate_idle': {
          const thresholdMs = typeof p.idleThresholdMs === 'number' ? p.idleThresholdMs : undefined;
          const hibernated = await ws.hibernateIdleWorkers(ws.clock.now(), thresholdMs);
          sendFrame({ id: reqId, result: { hibernated } });
          return;
        }

        case 'commons.status': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          sendFrame({ id: reqId, result: commons ? commons.getStatus() : null });
          return;
        }

        case 'commons.reindex': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const rebuilt = commons.rebuildDerivedIndex();
          sendFrame({ id: reqId, result: rebuilt });
          return;
        }

        case 'commons.sync': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const synced = await commons.sync({
            ...(typeof p.remote === 'string' ? { remote: p.remote } : {}),
            ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
          });
          sendFrame({ id: reqId, result: synced });
          return;
        }

        case 'commons.kb_search': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const entries = commons.searchKnowledge(String(p.query ?? ''), {
            ...(typeof p.includeSuperseded === 'boolean' ? { includeSuperseded: p.includeSuperseded } : {}),
            ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
          });
          sendFrame({ id: reqId, result: { entries } });
          return;
        }

        case 'commons.kb_read': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const entry = commons.readKnowledge(String(p.entryId));
          sendFrame({ id: reqId, result: { entry } });
          return;
        }

        case 'commons.tools_list': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const tools = commons.listL2Tools({
            ...(typeof p.name === 'string' ? { name: p.name } : {}),
            ...(typeof p.onlyEnabled === 'boolean' ? { onlyEnabled: p.onlyEnabled } : {}),
          });
          sendFrame({ id: reqId, result: { tools, localPolicy: commons.getLocalPolicy() } });
          return;
        }

        case 'commons.tool_enable': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const policy = await commons.enableLocalTool(String(p.name), String(p.version));
          sendFrame({ id: reqId, result: { policy } });
          return;
        }

        case 'commons.tool_rollback': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const res = await commons.rollbackLocalTool(String(p.name));
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'commons.tool_revoke': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const name = String(p.name);
          const version = String(p.version);
          const reason = typeof p.reason === 'string' && p.reason ? p.reason : 'Revoked by operator';
          if (p.global === true) {
            const res = await commons.revokeGlobalTool({
              name,
              version,
              revokedBy: actorKey,
              reason,
              ...(typeof p.remote === 'string' ? { remote: p.remote } : {}),
              ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
            });
            sendFrame({ id: reqId, result: { scope: 'global', ...res } });
          } else {
            const policy = await commons.revokeLocalTool(name, version, reason);
            sendFrame({ id: reqId, result: { scope: 'local', policy } });
          }
          return;
        }

        case 'commons.skills_list': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const skills = commons.listL2Skills({
            ...(typeof p.name === 'string' ? { name: p.name } : {}),
            ...(typeof p.onlyEnabled === 'boolean' ? { onlyEnabled: p.onlyEnabled } : {}),
          });
          sendFrame({ id: reqId, result: { skills } });
          return;
        }

        case 'commons.skill_enable': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const policy = await commons.enableLocalSkill(String(p.name), String(p.version));
          sendFrame({ id: reqId, result: { policy } });
          return;
        }

        case 'commons.skill_revoke': {
          const commons = ws.getCommonsCoordinator() ?? this.commonsCoordinator;
          if (!commons) throw new EntityNotFoundError('CommonsCoordinator', 'global');
          const name = String(p.name);
          const version = String(p.version);
          const reason = typeof p.reason === 'string' && p.reason ? p.reason : 'Revoked by operator';
          if (p.global === true) {
            const res = await commons.revokeGlobalSkill({
              name,
              version,
              revokedBy: actorKey,
              reason,
              ...(typeof p.remote === 'string' ? { remote: p.remote } : {}),
              ...(typeof p.branch === 'string' ? { branch: p.branch } : {}),
            });
            sendFrame({ id: reqId, result: { scope: 'global', ...res } });
          } else {
            const policy = await commons.revokeLocalSkill(name, version, reason);
            sendFrame({ id: reqId, result: { scope: 'local', policy } });
          }
          return;
        }

        case 'worktree.list': {
          const worktrees = ws.store.listWorktreeRecords({
            ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}),
            ...(typeof p.taskId === 'string' ? { taskId: p.taskId } : {}),
          });
          sendFrame({ id: reqId, result: { worktrees } });
          return;
        }

        case 'worktree.create': {
          const callerId = typeof p.callerAgentId === 'string' ? p.callerAgentId : 'chief';
          const caller =
            ws.store.getPrincipal(callerId) ??
            ws.store.listPrincipals().find((pr) => pr.active && (pr.role === 'chief' || pr.role === 'pm'));
          if (!caller) throw new EntityNotFoundError('Principal', callerId);
          const res = ws.worktreeManager.createWorktree(caller, commandId, {
            projectId: String(p.projectId),
            taskId: String(p.taskId),
            agentId: String(p.agentId),
            ...(typeof p.baseRef === 'string' ? { baseRef: p.baseRef } : {}),
          });
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'worktree.merge': {
          const callerId = typeof p.callerAgentId === 'string' ? p.callerAgentId : 'chief';
          const caller =
            ws.store.getPrincipal(callerId) ??
            ws.store.listPrincipals().find((pr) => pr.active && (pr.role === 'chief' || pr.role === 'pm'));
          if (!caller) throw new EntityNotFoundError('Principal', callerId);
          const res = ws.worktreeManager.mergeWorktree(caller, commandId, {
            worktreeId: String(p.worktreeId),
            ...(typeof p.autoCommitMessage === 'string' ? { autoCommitMessage: p.autoCommitMessage } : {}),
            ...(typeof p.resolvedFiles === 'object' && p.resolvedFiles !== null
              ? { resolvedFiles: p.resolvedFiles as Record<string, string> }
              : {}),
            ...(typeof p.postMergeChecksPassed === 'boolean'
              ? { postMergeChecksPassed: p.postMergeChecksPassed }
              : {}),
          });
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'worktree.cleanup': {
          const callerId = typeof p.callerAgentId === 'string' ? p.callerAgentId : 'chief';
          const caller =
            ws.store.getPrincipal(callerId) ??
            ws.store.listPrincipals().find((pr) => pr.active && (pr.role === 'chief' || pr.role === 'pm'));
          if (!caller) throw new EntityNotFoundError('Principal', callerId);
          const res = ws.worktreeManager.cleanupWorktree(caller, commandId, {
            worktreeId: String(p.worktreeId),
            ...(p.force === true ? { force: true } : {}),
          });
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'preset.run': {
          const callerId = typeof p.callerAgentId === 'string' ? p.callerAgentId : 'chief';
          const caller =
            ws.store.getPrincipal(callerId) ??
            ws.store.listPrincipals().find((pr) => pr.active && (pr.role === 'chief' || pr.role === 'pm'));
          if (!caller) throw new EntityNotFoundError('Principal', callerId);
          const kind = String(p.kind ?? '').replace(/^\//, '');
          const waveId = String(p.waveId);
          const projectId = String(p.projectId);
          const goal = String(p.goal ?? '');
          let res: unknown;
          if (kind === 'compare') {
            res = ws.presetService.launch(caller, commandId, {
              kind: 'compare',
              waveId,
              projectId,
              goal,
              workerIds: Array.isArray(p.workerIds) ? p.workerIds.map(String) : [],
              ...(typeof p.acceptanceCriteria === 'string' ? { acceptanceCriteria: p.acceptanceCriteria } : {}),
              ...(typeof p.useWorktrees === 'boolean' ? { useWorktrees: p.useWorktrees } : {}),
            });
          } else if (kind === 'review') {
            res = ws.presetService.launch(caller, commandId, {
              kind: 'review',
              waveId,
              projectId,
              goal,
              authorWorkerId: String(p.authorWorkerId ?? ''),
              reviewerWorkerId: String(p.reviewerWorkerId ?? ''),
              ...(typeof p.acceptanceCriteria === 'string' ? { acceptanceCriteria: p.acceptanceCriteria } : {}),
              ...(typeof p.targetDir === 'string' ? { targetDir: p.targetDir } : {}),
            });
          } else if (kind === 'plan-exec') {
            res = ws.presetService.launch(caller, commandId, {
              kind: 'plan-exec',
              waveId,
              projectId,
              goal,
              ...(typeof p.plannerAgentId === 'string' ? { plannerAgentId: p.plannerAgentId } : {}),
              executorWorkerId: String(p.executorWorkerId ?? ''),
              ...(typeof p.acceptanceCriteria === 'string' ? { acceptanceCriteria: p.acceptanceCriteria } : {}),
              ...(typeof p.targetDir === 'string' ? { targetDir: p.targetDir } : {}),
              ...(typeof p.requireHumanPlanApproval === 'boolean'
                ? { requireHumanPlanApproval: p.requireHumanPlanApproval }
                : {}),
            });
          } else {
            throw new Error(`Unsupported preset kind "${kind}"`);
          }
          sendFrame({ id: reqId, result: res });
          return;
        }

        case 'mcp.tools_list': {
          const router = this.mcpRouters.get(workspaceId);
          if (!router) throw new EntityNotFoundError('McpRouter', workspaceId);
          const token = String(p.token ?? '');
          const tools = router.listToolsForToken(token).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          }));
          sendFrame({ id: reqId, result: { tools } });
          return;
        }

        case 'mcp.tools_call': {
          const router = this.mcpRouters.get(workspaceId);
          if (!router) throw new EntityNotFoundError('McpRouter', workspaceId);
          const token = String(p.token ?? '');
          const name = String(p.name ?? '');
          const toolArgs = (typeof p.arguments === 'object' && p.arguments !== null
            ? p.arguments
            : {}) as Record<string, unknown>;
          const result = await router.callTool(token, name, toolArgs);
          sendFrame({ id: reqId, result: { result } });
          return;
        }
      }
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code: string }).code)
          : 'DAEMON_ERROR';
      const statusCode =
        typeof error === 'object' && error !== null && 'statusCode' in error
          ? Number((error as { statusCode: number }).statusCode)
          : 500;
      sendFrame({
        id: reqId,
        error: {
          code,
          statusCode,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      if (counted) this.requests--;
    }
  }
}
