import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type { ActorKey, ConcurrencyConfig, DaemonRpcRequest } from '@agora/protocol';
import { AccountQuotaSchema, DaemonRpcRequestSchema, formatUserActorKey, ProductionEngineKindSchema, WebStopConfirmationSchema,
  type AccountQuota, type ProductionEngineKind } from '@agora/protocol';
import {
  type AgoraOrchestrator, UserWorkspace, EntityNotFoundError,
  GlobalDirectoryLockCoordinator, TurnScheduler,
} from '@agora/core';
import { AgentTokenAuthority, createStdioMcpServerSpec, RoleScopedMcpRouter } from '@agora/mcp-server';
import { hasProof, newChallenge, prepareProofs, withdrawProof } from './operator-proof.js';
import { routeWorkspace } from './workspace-routes.js';

/** A connection may operate the daemon only after it has proved that it does not run behind the process guard. */
type Peer = { operator: boolean; challenge?: string; socket:Socket; attached?:string; scopes:Map<string,string> };

export interface AgoraDaemonServerOptions {
  readonly openWorkspace?: (id: string, root: string, configFile?: string) => AgoraOrchestrator;
  readonly switchWorkspace?: (ws:AgoraOrchestrator,p:Record<string,unknown>,detach:()=>void,
    attach:(replacement:AgoraOrchestrator)=>void)=>Promise<unknown>;
  readonly onStop?: () => void;
  readonly accountQuota?: (adapter: ProductionEngineKind, refresh: boolean) => Promise<AccountQuota>;
  /** A replacement daemon serves health probes only until the supervisor commits. */
  readonly upgradeId?: string;
  readonly release?: string;
  readonly socketPath: string;
  /** Optional explicit Daemon-wide interaction and execution concurrency caps shared across all registered workspaces. */
  readonly globalConcurrency?: ConcurrencyConfig;
  /** Optional explicit Daemon-wide resident process cap shared across all registered workspaces. */
  readonly globalMaxResidentProcesses?: number;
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
  private readonly unavailable = new Map<string, string>();
  private readonly users = new Map<string, UserWorkspace>();
  private readonly mcpRouters = new Map<string, RoleScopedMcpRouter>();
  private readonly tokenAuthority: AgentTokenAuthority;
  private globalScheduler: TurnScheduler | null = null;
  private readonly globalLockCoordinator = new GlobalDirectoryLockCoordinator();
  private readonly slowClientHighWaterBytes: number;
  private readonly slowClientCatchupHighWaterBytes: number;
  private server: Server | null = null;
  private readonly activeSockets = new Set<Socket>();
  private drainId?: string;
  private staged?: string;
  private stopping = false;
  private requests = 0;
  private readonly peers=new Set<Peer>();
  private readonly switching=new Map<string,Promise<unknown>>();
  private readonly active=new Map<string,number>();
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

  getGlobalScheduler(): TurnScheduler | null {
    return this.globalScheduler;
  }

  private computeGlobalLimits(): { readonly concurrency: ConcurrencyConfig; readonly maxResidentProcesses: number } {
    let interaction = 1, execution = 1;
    let maxResident = 0;
    for (const ws of this.workspaces.values()) {
      const lim = ws.scheduler.getLimits();
      interaction = Math.max(interaction, lim.interaction);
      execution = Math.max(execution, lim.execution);
      maxResident = Math.max(maxResident, ws.scheduler.getLocalMaxResidentProcesses());
    }
    return {
      concurrency: this.options.globalConcurrency
        ? { ...this.options.globalConcurrency }
        : { interaction, execution },
      maxResidentProcesses: this.options.globalMaxResidentProcesses ?? Math.max(1, maxResident),
    };
  }

  /** A workspace that did not open stays out of the list, with its reason, until it opens again. The others keep working. */
  markUnavailable(workspaceId: string, error: unknown): void {
    this.unavailable.set(workspaceId, error instanceof Error ? error.message : String(error));
  }

  registerWorkspace(orchestrator: AgoraOrchestrator): void {
    this.workspaces.set(orchestrator.workspaceId, orchestrator);
    this.unavailable.delete(orchestrator.workspaceId);
    this.users.set(orchestrator.workspaceId, new UserWorkspace(orchestrator));
    const { concurrency, maxResidentProcesses } = this.computeGlobalLimits();
    if (!this.globalScheduler) {
      this.globalScheduler = new TurnScheduler({
        concurrency,
        maxResidentProcesses,
        clock: orchestrator.clock,
      });
    } else {
      this.globalScheduler.setLimits(concurrency);
      this.globalScheduler.setMaxResidentProcesses(maxResidentProcesses);
    }
    orchestrator.scheduler.attachGlobalScheduler(this.globalScheduler);
    orchestrator.store.resourcePeers = () => Array.from(this.workspaces.values(), ws => ws.store);
    orchestrator.lockManager.attachGlobalCoordinator(this.globalLockCoordinator);
    // The same role and principal number can exist before and after a reset.
    const authority=orchestrator.store.getSetting('reset.generation')
      ? new AgentTokenAuthority(randomBytes(32).toString('hex')) : this.tokenAuthority;
    const router = new RoleScopedMcpRouter(orchestrator, authority);
    this.mcpRouters.set(orchestrator.workspaceId, router);
    if(!this.staged && !this.drainId) {
      orchestrator.knowledge.start();
      if (this.server?.listening && !this.stopping) orchestrator.reconciliationManager.start();
    }
    if (this.options.enableRoleMcp !== false) {
      orchestrator.setDefaultMcpServersFactory((principal, engineKind) => {
        if (this.options.enableRoleMcp !== true && engineKind === 'scripted-mock') {
          return [];
        }
        const spec = createStdioMcpServerSpec({
          socketPath: this.socketPath, workspaceId: orchestrator.workspaceId,
          token: authority.issue(principal),
        });
        return [{...spec, catalogDigest: router.catalogDigest(principal)}];
      });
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
    prepareProofs(this.socketPath);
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
    // A resumed engine needs the daemon socket and its role-scoped MCP server.
    if (!this.staged && !this.drainId) for (const ws of this.workspaces.values()) ws.reconciliationManager.start();
  }

  async stop(): Promise<void> {
    this.stopping=true;
    for (const ws of this.workspaces.values()) ws.reconciliationManager.pause();
    await Promise.allSettled(this.switching.values());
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
        // Gone already. A socket file that stays is replaced at the next start.
      }
    }
  }

  private handleConnection(socket: Socket): void {
    this.activeSockets.add(socket);
    const connection = new AbortController();
    const peer: Peer = { operator: false, socket, scopes:new Map() };
    this.peers.add(peer);
    let activeAttachCleanup: (() => void) | null = null;
    const rl = createInterface({ input: socket, crlfDelay: Infinity });

    const cleanup = () => {
      connection.abort();
      if (peer.challenge) withdrawProof(this.socketPath, peer.challenge);
      rl.close();
      if (activeAttachCleanup) {
        const fn = activeAttachCleanup;
        activeAttachCleanup = null;
        fn();
      }
      this.peers.delete(peer);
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
      void this.handleLine(trimmed, peer, sendFrame, setAttachCleanup, connection.signal);
    });

    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);
  }

  private busy() {
    return this.requests > 0 || [...this.workspaces.values()].some(ws => ws.upgradeBusy);
  }

  private resume(ws: AgoraOrchestrator, waves: string[], source='upgrade') {
    for (const waveId of waves) {
      if (!ws.canResumeAfterUpgrade(waveId)) continue;
      ws.store.appendEvent(source+'.resuming', { waveId });
      void this.users.get(ws.workspaceId)!.run(waveId).then(() => {
        ws.store.appendEvent(source+'.settled', { waveId, status: ws.store.getWave(waveId)?.status });
      }, error => {
        ws.store.appendEvent(source+'.resume_failed', { waveId, message: String(error) });
      }).catch(() => {}); // A stop can close the store before the goal returns.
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
        ws.knowledge.start();
        ws.reconciliationManager.start();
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

  /** Members call with their own token. Everything else speaks for the user. */
  private admitted(peer: Peer, { method, params }: DaemonRpcRequest): boolean {
    if (peer.operator || method === 'daemon.ping' || method === 'mcp.tools_list' || method === 'mcp.tools_call') return true;
    // The upgrade worker of 0.22.3 and older cannot give a proof. It knows the ID of the candidate that it started.
    return !!this.staged && ((method === 'daemon.upgrade' && params.action === 'activate' && params.id === this.staged) ||
      (method === 'daemon.stop' && params.upgradeId === this.staged));
  }

  private async handleLine(
    line: string,
    peer: Peer,
    sendFrame: (frame: Record<string, unknown>) => void,
    setAttachCleanup: (fn: () => void) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let counted = false;
    let activeId:string|undefined;
    let reqId: string | number = 0;
    try {
      const raw = JSON.parse(line);
      // A request that cannot be read still gets its own answer. Otherwise its sender waits forever.
      if (typeof raw?.id === 'number' || typeof raw?.id === 'string') reqId = raw.id;
      const req = DaemonRpcRequestSchema.parse(raw);
      const p = req.params;

      if (req.method === 'daemon.hello') {
        peer.challenge ??= newChallenge();
        sendFrame({ id: reqId, result: { challenge: peer.challenge } });
        return;
      }
      if (req.method === 'daemon.prove' && peer.challenge) {
        peer.operator = hasProof(this.socketPath, peer.challenge);
        withdrawProof(this.socketPath, peer.challenge);
        peer.challenge = undefined;
      }
      if (!this.admitted(peer, req)) {
        throw Object.assign(new Error('此连接未通过本机验证，操作未执行。请在本机终端使用当前版本的 agora。'),
          { code: 'OPERATOR_REQUIRED', statusCode: 403 });
      }
      if (req.method === 'daemon.prove') {
        sendFrame({ id: reqId, result: { ok: true } });
        return;
      }
      if (this.stopping) throw new Error('Daemon is stopping');
      if(this.switching.size && (req.method==='daemon.upgrade'||req.method==='daemon.stop'))
        throw new Error('工作区正在切换，请稍后重试');
      if (req.method === 'daemon.upgrade') {
        sendFrame({ id: reqId, result: this.upgrade(p.action, p.id) });
        return;
      }
      if (req.method === 'daemon.ping') {
        sendFrame({
          id: reqId,
          result: { ok: true, workspaces: [...this.workspaces.keys()],
            ...(this.unavailable.size && { unavailable: Object.fromEntries(this.unavailable) }),
            ...(this.options.release && { release: this.options.release, pid: process.pid, staged: this.staged }) },
        });
        return;
      }

      const workspaceId = String(p.workspaceId ?? [...this.workspaces.keys()][0] ?? '');
      if (req.method === 'daemon.stop') {
        if (!this.options.onStop) throw new Error('Externally managed daemon');
        if ([...this.workspaces.values()].some(w => w.jobs.busy || w.store.listPrincipals().some(a => w.isAgentBusy(a.agentId)))) {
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
      // Nothing has happened yet, so the client can offer the same request again.
      const busy = (message: string) => { throw Object.assign(new Error(message), { code: 'NOT_ACCEPTED', statusCode: 503 }); };
      if (this.staged && req.method !== 'workspace.snapshot') busy('新版本正在自检，请稍后重试');
      if (this.drainId) {
        // Never start a model during drain. Only accept a user's goal control,
        // plus the connection/receipt operations needed to deliver it.
        const op=req.method==='wave.control'?p.action:undefined;
        const opening=req.method==='workspace.open' && this.workspaces.has(workspaceId);
        if (!opening && op!=='pause' && op!=='status' && !['workspace.snapshot','workspace.attach','workspace.status','workspace.events_page',
          'remote.receipt','message.status','wave.summary','wave.cancel','task.pause','task.cancel','user_input.answer','mcp.tools_call','mcp.tools_list'].includes(req.method))
          busy('正在升级，暂停接收新任务。可暂停目标、查询状态或回答问题，升级后再恢复。');
      }
      // Optional host telemetry is operator-only and never opens or locks a workspace.
      if (req.method === 'daemon.quota') {
        const adapter = ProductionEngineKindSchema.parse(p.adapter);
        const result = await this.options.accountQuota?.(adapter, p.refresh === true) ??
          { adapter, status: 'unsupported', checkedAt: Date.now(), windows: [] };
        sendFrame({ id: reqId, result: AccountQuotaSchema.parse(result) });
        return;
      }
      counted = true;
      this.requests++;
      if(this.switching.has(workspaceId)) busy('工作区正在切换，请稍后重试');
      if(req.method==='workspace.switch' || req.method==='workspace.web_reset'){
        const web=req.method==='workspace.web_reset';
        if(!this.options.switchWorkspace || !peer.operator || !p.workspaceId || p.actorKey!==undefined ||
           (!web && p.operatorId!==undefined && p.operatorId!=='cli') || p.remoteRead || this.drainId || this.staged)
          throw new Error('请在空闲工作区执行重置或恢复');
        const ws=this.getWorkspace(workspaceId);
        if(web){
          const generation=ws.store.getSetting<string>('reset.generation')??'initial';
          if(peer.attached!==workspaceId || peer.scopes.get(workspaceId)!==generation || p.expectedGeneration!==generation ||
            typeof p.operatorId!=='string' || !/^remote(?::|$)/.test(p.operatorId) ||
            typeof p.keepConfig!=='boolean' || typeof p.confirm!=='string' ||
            Object.keys(p).some(k=>!['workspaceId','operatorId','expectedGeneration','keepConfig','confirm'].includes(k)))
            throw new Error('请在当前已分享的工作区重新预览');
        }
        if(this.active.has(workspaceId)) busy('工作区仍有操作未结束');
        const change=this.options.switchWorkspace(ws,web?{kind:'reset',keepConfig:p.keepConfig,confirm:p.confirm}:p,()=>{
          this.workspaces.delete(workspaceId);
          this.users.delete(workspaceId);
          this.mcpRouters.delete(workspaceId);
          for(const other of this.peers)
            if(other!==peer && other.attached===workspaceId) other.socket.destroy();
        },fresh=>this.registerWorkspace(fresh));
        this.switching.set(workspaceId,change);
        try {sendFrame({id:reqId,result:await change});}
        catch(error){if(!this.workspaces.has(workspaceId))this.markUnavailable(workspaceId,error);throw error;}
        finally{this.switching.delete(workspaceId);}
        return;
      }
      const current=this.workspaces.get(workspaceId)?.store.getSetting<string>('reset.generation')??'initial';
      const bound=peer.scopes.get(workspaceId);
      if((bound && bound!==current) || (p.expectedGeneration!==undefined && p.expectedGeneration!==current))
        busy('工作区已重置，请重新连接');
      // Only the attached sharing terminal may submit the reviewed set. Normal
      // commands, archive reviews and device-local inspection keep their own routes.
      if (req.method === 'task.web_confirm_stopped') {
        const checked = WebStopConfirmationSchema.safeParse(p);
        if (!checked.success || !peer.operator || peer.attached !== workspaceId || bound !== current ||
            checked.data.expectedGeneration !== current) throw new Error('请在当前分享的工作区重新核对');
        activeId=workspaceId;
        this.active.set(workspaceId,(this.active.get(workspaceId)??0)+1);
        const {operatorId, commandId, taskId, revision, intentIds} = checked.data;
        const result = await this.getWorkspace(workspaceId).reconciliationManager.confirmStopped(
          formatUserActorKey(operatorId), commandId, taskId, true, {revision, intentIds});
        sendFrame({id:reqId, result});
        return;
      }
      delete p.expectedGeneration;
      peer.scopes.set(workspaceId,current);
      if(req.method==='workspace.attach' && p.subscribe!==false) peer.attached=workspaceId;
      activeId=workspaceId;
      this.active.set(workspaceId,(this.active.get(workspaceId)??0)+1);
      if (req.method === 'workspace.open') {
        if (!this.workspaces.has(workspaceId)) {
          if (!this.options.openWorkspace) throw new EntityNotFoundError('Workspace', workspaceId);
          const config = typeof p.configFile === 'string' ? p.configFile : undefined;
          try {
            this.registerWorkspace(this.options.openWorkspace(workspaceId, String(p.rootDir), config));
          } catch (error) {
            if (this.unavailable.has(workspaceId)) this.markUnavailable(workspaceId, error);
            throw error;
          }
        }
        const opened = this.getWorkspace(workspaceId);
        opened.models.refresh();
        sendFrame({ id: reqId, result: { workspaceId, rootDir: opened.store.getSetting('root'),
          models: opened.models.list() } });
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
        this.mcpRouters.get(workspaceId), sendFrame, setAttachCleanup, signal);
      sendFrame({ id: reqId, result: result instanceof Promise ? await result : result });
    } catch (error) {
      const info = typeof error === 'object' && error !== null ? error : {};
      const code = 'code' in info ? String(info.code) : 'DAEMON_ERROR';
      const statusCode = 'statusCode' in info ? Number(info.statusCode) : 500;
      const message = error instanceof Error ? error.message : String(error);
      sendFrame({ id: reqId, error: { code, statusCode, message } });
    } finally {
      if(activeId!==undefined){
        const left=(this.active.get(activeId)??1)-1;
        if(left) this.active.set(activeId,left); else this.active.delete(activeId);
      }
      if (counted) this.requests--;
    }
  }
}
