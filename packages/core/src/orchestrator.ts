import { chatHint, summarizeWaiting, workPlan } from './runtime/work-plan.js';
import { preferences } from './org/preferences.js';
import { KnowledgeCapture } from './knowledge/capture.js';
import { remindResolutions } from './runtime/resolution.js';
import { command } from './store/command.js';
import { controlGoal, describeGoal, goalStatus, pauseRequested, userPaused, type BlockedWait } from './runtime/goal-control.js';
import { required, invalid, conflict, deny, fields } from './support.js';
import { randomUUID } from 'node:crypto';
import type { AgentSessionProvider, SteerTurnResult } from '@agora/adapters';
import type {
  ActorKey, AgentPrincipal, AgoraEvent, ChannelMessage, EngineKind, McpServerSpec, PersistentWorkspaceEvent, ResolvedAgoraConfig, WaveRunSummary, WorkspaceSnapshot,
} from '@agora/protocol';
import { KnowledgeConfigSchema, ConcurrencyConfigSchema, formatAgentActorKey, nativeAllowOptions, parseAgoraConfig } from '@agora/protocol';
import { type Clock, SystemClock } from './clock.js';
import { EntityNotFoundError, PolicyForbiddenError, StaleGenerationError } from './errors.js';
import { DirectoryWriteLockManager } from './locks/directory-write-lock.js';
import { cleanScratch } from './runtime/scratch.js';
import { canWriteTask, givesOpinion, writeRoot } from './runtime/write-scope.js';
import { queueChiefFollowUp } from './runtime/collaborate.js';
import { Jobs, currentJob } from './runtime/jobs.js';
import { Coordination } from './runtime/coordination.js';
import type { StopReview } from './runtime/stop-review.js';
import { checkpoint } from './runtime/checkpoints.js';
import { requestWrap, type PauseMode } from './runtime/pause.js';
import { openScratch } from './runtime/scratch.js';
import { allocation } from './runtime/resources.js';
import { MemberModels, resolveModel, type ModelInput } from './org/models.js';
import { PolicyGate } from './policy/policy-gate.js';
import { ReconciliationManager, RECONCILIATION_COMPLETED_EVENT } from './reconcile/reconciliation-manager.js';
import { TurnScheduler } from './scheduler/turn-scheduler.js';
import { WaveTracker } from './scheduler/wave-tracker.js';
import { type InboxDeliveryRecord, type StoredTask, WorkspaceStateStore } from './store/state-store.js';
import { WaitGroupEngine } from './waitgroup/waitgroup-engine.js';
import { ProjectGit } from './git/project-git.js';
import type { AgentRuntimeBinding } from './org/runtime.js';
import { SessionRegistry, type ActiveTaskExecution } from './runtime/sessions.js';
import type { OrchestratorSubscriber } from './runtime/turn-stream.js';
import { UserInputs } from './runtime/user-inputs.js';
import { WaveDriver } from './runtime/waves.js';
import { TurnDispatcher } from './runtime/dispatch.js';
import type { RunWaveOptions } from './runtime/contracts.js';
import { describeError, log, logFailure } from '@agora/protocol';

/** How long the step records of a task outlive it. */
export const STEP_RECORDS_KEPT_MS = 14 * 86_400_000;

/** A member that was retired still had its session. A busy one keeps it until its turn ends, and the idle sweep closes it. */
export function closeFailed(error: unknown): void {
  const busy = error instanceof Error && error.message.startsWith('成员仍在执行');
  log(busy ? 'info' : 'warn', 'session', '没能关闭已停用成员的会话 · ' + describeError(error), '没能关闭已停用成员的会话');
}

export type { AgentRuntimeBinding, OrchestratorSubscriber, RunWaveOptions };
export { SimulatedCrashError, type SimulatedCrashPoint, type DispatchPromptContext } from './runtime/contracts.js';

export interface AgoraOrchestratorOptions {
  readonly workspaceId: string;
  readonly dbPath: string;
  readonly config?: ResolvedAgoraConfig;
  readonly providers: Partial<Record<EngineKind, AgentSessionProvider>>;
  readonly clock?: Clock;
  /** How long an engine may take to honour a cancellation before its process is closed. */
  readonly cancelGraceMs?: number;
  /** Optional factory providing default role-scoped MCP servers whenever a session opens without explicit `binding.mcpServers`. */
  readonly defaultMcpServersFactory?: (principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[];
}

export class AgoraOrchestrator {
  readonly workspaceId: string;
  private effectiveConfig: ResolvedAgoraConfig;
  get config() { return this.effectiveConfig; }
  readonly clock: Clock;
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly lockManager: DirectoryWriteLockManager;
  readonly waitGroupEngine: WaitGroupEngine;
  readonly userInputs: UserInputs;
  readonly reconciliationManager: ReconciliationManager;
  readonly waveTracker: WaveTracker;
  readonly scheduler: TurnScheduler;
  readonly git: ProjectGit;
  readonly jobs:Jobs;

  private readonly providers = new Map<EngineKind, AgentSessionProvider>();
  private readonly agentBindings = new Map<string, AgentRuntimeBinding>();
  readonly knowledge = new KnowledgeCapture(this);
  readonly models = new MemberModels(this, this.agentBindings);
  private readonly coordination=new Coordination(this);
  /**
   * What members do outside their tasks: talk with the user, or read the messages that arrived while they were idle
   * (`contact`). Each in its own session, with tools and without a write lock.
   */
  private readonly conversations = new Map<string, { waveId?: string; goal: string; preferences?: import('@agora/protocol').Autonomy; actor?: ActorKey; contact?: boolean; stopReview?:StopReview; stall?:BlockedWait }>();
  private readonly dispatch: TurnDispatcher;
  private readonly sessions = new SessionRegistry(this, () => this.notifyWaveWakeups());
  private draining?: Set<string>;
  private libraryReads = new AbortController();
  private readonly activeWaveRuns = new Map<string, { promise: Promise<WaveRunSummary>; controller: AbortController }>();
  private readonly waveWakeupResolvers = new Set<() => void>();
  private readonly cancellingWaves = new Set<string>();
  private readonly cancellingTasks = new Set<string>();
  private readonly subscribers = new Set<OrchestratorSubscriber>();
  private readonly timers = new Map<'hibernate' | 'deadline' | 'prune', { timer: NodeJS.Timeout; due: number }>();
  private shuttingDown = false;
  private monitor?: ReturnType<typeof setInterval>;
  private readonly quietAttempts=new Set<string>();
  /** How long a stop waits for a turn whose engine has not let go. Tests shorten it. */
  turnWaitOnStop = 30_000;
  private booted = false;

  constructor(options: AgoraOrchestratorOptions) {
    this.workspaceId = options.workspaceId;
    this.clock = options.clock ?? SystemClock;

    this.store = new WorkspaceStateStore({
      workspaceId: options.workspaceId,
      dbPath: options.dbPath,
      clock: this.clock,
      onEventCommitted: (ev) => {
        for (const sub of this.subscribers) {
          try {
            sub.onPersistentEvent?.(ev);
          } catch (error) {
            // Isolate individual subscriber exceptions so committed events still reach all listeners & hooks.
            logFailure('events', '事件的订阅方处理失败', 'error')(error);
          }
        }
        if(ev.eventType==='task.updated' && (Number(ev.payload.revision)>1 ||
            ['failed','cancelled','timed_out'].includes(String(ev.payload.status)))) {
          this.store.releaseClaims(String(ev.payload.taskId),Number(ev.payload.revision),String(ev.payload.status));
        }
        if(ev.eventType==='task.checkpoint'){
          if(ev.payload.state==='transferred'||ev.payload.state==='resumed')
            this.waitGroupEngine.onHumanBlockResolved(String(ev.payload.taskId));
          this.notifyWaveWakeups();
        }
        if(ev.eventType==='task.updated' && (ev.payload.status==='failed'||ev.payload.status==='timed_out')) {
          const task=this.store.getTask(String(ev.payload.taskId));
          if (task && task.status===ev.payload.status && this.store.getSetting('root')) {
            const owner=task.helper && this.store.getTask(task.helper.parent);
            const to=owner?.assignee ?? this.store.getSetting<string>('delegatedBy:'+task.taskId) ?? 'chief';
            this.store.setSetting('notified:'+task.taskId,to);
            this.store.appendEvent('task.failure_notice',{taskId:task.taskId,waveId:task.waveId,to});
            if (task.assignee!=='chief') {
              const note=task.assignee+' 的任务 '+task.taskId+' 未交付。已记录异常，核对原结果后再安排后续工作。';
              this.store.appendEvent('wave.control_report',{agentId:'chief',waveId:task.waveId,text:note});
              const live=this.getActiveExecutionContextForAgent(to);
              if(live?.waveId===task.waveId && live.taskId===owner?.taskId) {
                const exec=this.sessions.activeTaskExecutions.get(live.attemptId);
                if(exec?.turnDispatched && !exec.settling)void exec.provider.steerTurn(exec.hostSessionId,exec.turnId,note)
                  .catch(logFailure('handoff','委派人未收到即时通知'));
              }
            }
          }
        }
        // Whoever waits for a task that stopped learns why, whether it was handed out or not.
        if (ev.eventType === 'task.updated' && ['failed','timed_out','cancelled'].includes(String(ev.payload.status))) {
          for (const d of this.store.listDependencies({targetTaskId:String(ev.payload.taskId)}))
            if (d.stage === 'requested') this.waitGroupEngine.evaluateWaitGroup(d.waitGroupId);
        }
        if (
          ev.eventType === 'user_input.requested' ||
          ev.eventType === 'user_input.answered' ||
          ev.eventType === 'wave.status_changed' ||
          ev.eventType === 'wait_group.created' ||
          ev.eventType === 'wait_group.updated' ||
          ev.eventType === 'task.updated' ||
          ev.eventType === 'channel.message'
        ) {
          this.scheduleNextTimeoutSweep();
          this.notifyWaveWakeups();
        }
      },
    });
    const config=options.config??this.store.getSetting<ResolvedAgoraConfig>('config')??parseAgoraConfig({});
    this.store.quietPolicy=()=>this.config.runtime;
    this.effectiveConfig = {...config, knowledge:KnowledgeConfigSchema.parse(config.knowledge??{}), runtime: {...config.runtime, concurrency:ConcurrencyConfigSchema.parse(config.runtime.concurrency)}};
    this.policyGate = new PolicyGate(this.store);
    this.lockManager = new DirectoryWriteLockManager(this.store, this.clock);
    this.lockManager.onUnlocked(() => this.notifyWaveWakeups());
    this.waitGroupEngine = new WaitGroupEngine(this.store,this.clock);
    this.userInputs = new UserInputs(this.store, this.clock);
    this.reconciliationManager = new ReconciliationManager(this.store, this.lockManager, {
      onStarted: ()=>this.notifyWaveWakeups(),
      ownsExecution: intent=>this.sessions.ownsExecution(intent),
      busy: intent => this.shuttingDown || !!this.draining || this.sessions.activeTaskExecutions.has(intent.attemptId) ||
        !!intent.hostSessionId && this.sessions.closingHostSessions.has(intent.hostSessionId),
      stop: (intent) => this.jobs.stillRunning(intent.taskId,intent.attemptId)
        ? Promise.resolve('running') : this.store.getSetting('jobWait:'+intent.attemptId)?Promise.resolve(null):this.sessions.stopExecution(intent),
      onSettled: (intent,automatic) => {
        this.scheduler.releaseReconcilingSlot(intent.intentId);
        // Whoever waits for this task looks again, and groups of an earlier revision end.
        this.waitGroupEngine.onHumanBlockResolved(intent.taskId);
        this.notifyWaveWakeups();
        if (automatic) {
          const task=this.store.getTask(intent.taskId);
          if (task && !this.store.listExecutionIntents({taskId:task.taskId,status:'needs_reconciliation'}).length) {
            const control=this.store.goalControl(task.waveId);
            if (!control.paused && !userPaused(this.store,task) && ['ready','waiting_dependency'].includes(task.status))
              this.continueGoal(task.waveId,control.revision,intent.intentId);
            else if (!this.activeWaveRuns.has(task.waveId)) this.waveTracker.evaluateWaveSummary(task.waveId);
          }
        }
      },
    });
    this.waveTracker = new WaveTracker(this.store, this.clock, {
      hasLiveWaveExecution: (waveId) => this.hasLiveExecutionsForWave(waveId),
    });
    this.scheduler = new TurnScheduler({
      workspaceId: options.workspaceId,
      concurrency: this.config.runtime.concurrency,
      maxResidentProcesses: this.config.runtime.maxResidentProcesses,
      clock: this.clock,
    });
    this.scheduler.onCapacityReleased(() => {
      this.notifyWaveWakeups();
      this.scheduleNextHibernateSweep();
    });

    this.sessions.defaultMcpServersFactory = options.defaultMcpServersFactory ?? null;
    if (options.cancelGraceMs !== undefined) this.sessions.cancelGraceMs = options.cancelGraceMs;

    this.jobs=new Jobs(this.store);
    this.git = new ProjectGit(this.store, this.lockManager);
    this.dispatch = new TurnDispatcher(this, {
      sessions: this.sessions, cancellingWaves: this.cancellingWaves, cancellingTasks: this.cancellingTasks,
      subscribers: this.subscribers,
      ensureReady: () => {
        if (!this.booted) this.boot();
        if (this.draining) conflict('UPGRADING', '升级期间暂停新轮次');
        if (this.shuttingDown) conflict('SHUTTING_DOWN', 'Daemon 正在停止，不再开始新轮次');
      },
      resolveEffectiveTargetDir: (task, member) => this.resolveEffectiveTargetDir(task, member),
      leasePendingInstructions: (params) => this.leasePendingInstructions(params),
      handleToolApproval: (...args) => this.handleToolApproval(...args),
    });

    for (const [kind, provider] of Object.entries(options.providers)) {
      if (provider) this.providers.set(kind as EngineKind, provider);
    }
  }

  setDefaultMcpServersFactory(
    factory: ((principal: AgentPrincipal, engineKind: EngineKind) => readonly McpServerSpec[]) | null,
  ): void {
    this.sessions.defaultMcpServersFactory = factory;
  }

  taskPhase(task:StoredTask) {
    if (task.status==='running') return {phase:this.store.activity.has(task.taskId)?'running':'starting'};
    if (task.status!=='ready') return {};
    return {phase:'queued',queueReason:this.waveDriver().queueReason(task)};
  }

  buildWorkspaceSnapshot(view?: 'tui' | 'refresh'): WorkspaceSnapshot {
    const residentAgentIds = this.scheduler
      .listResidentSessions()
      .filter((s) => !s.workspaceId || s.workspaceId === this.workspaceId)
      .map((s) => s.agentId);
    const scheduler = this.scheduler.getStatusSnapshot(this.store);
    const driver = this.waveDriver();
    return { generationId:this.store.getSetting<string>('reset.generation')??'initial',
      ...this.store.buildSnapshot(scheduler, residentAgentIds, view, task=>driver.queueReason(task),
      waveId=>goalStatus(this,waveId)[0]!), models: this.models.list(), profiles: this.models.profiles(), preferences:preferences(this) };
  }

  /** Hibernates idle Worker sessions past `idleHibernateSec` (or custom threshold); woken transparently on next turn/resume. */
  async hibernateIdleWorkers(now = this.clock.now(), idleThresholdMs = this.config.runtime.idleHibernateSec * 1000): Promise<string[]> {
    const hibernated = await this.scheduler.hibernateIdleWorkers(idleThresholdMs, now);
    for (const hostSessionId of hibernated) {
      this.store.appendEvent('session.hibernated', {
        hostSessionId,
        scheduler: this.scheduler.getStatusSnapshot(this.store),
      });
    }
    this.scheduleNextHibernateSweep();
    return hibernated;
  }

  /** Restores locks and settles what the last run left behind, before anything new starts and before any timer. */
  boot(): {
    readonly rebuiltLocks: number;
    readonly recoveredReconciliations: string[];
    readonly queuedResumeIntents: number;
  } {
    // Before any Git command: the repository it may run in.
    if (this.store.getSetting('root')) this.git.trustRepository();
    for (const saved of this.store.listAgentRuntimeBindings()) {
      if (!this.agentBindings.has(saved.agentId)) {
        // 0.46 lent a member another engine until its goal ended. It now keeps that engine.
        const { standIn, ...binding } = saved.binding;
        this.agentBindings.set(saved.agentId, (standIn ? { ...binding, runtimeOverride: true } : binding) as unknown as AgentRuntimeBinding);
      }
    }
    for (const hold of this.models.holds) {
      if (hold.reason === 'quota') this.scheduler.setQuotaWaiting(hold.agentId, true);
    }

    // Locks first, before anything can be scheduled.
    const rebuilt = this.lockManager.rebuildLocksFromPendingIntents();

    this.settleCommits(1000);

    // The daemon checks dispatched turns after startup. An undispatched turn can be safely queued now.
    const recoveredReconciliations: string[] = [];
    for (const intent of this.store.listExecutionIntents()) {
      if (intent.status !== 'pending_dispatch' && intent.status !== 'dispatched') continue;
      this.reconciliationManager.recover(intent);
      if (this.store.getExecutionIntent(intent.intentId)?.status === 'needs_reconciliation') recoveredReconciliations.push(intent.intentId);
    }

    // Messages that were on their way: of a finished turn, of one that never started, or of one whose end is unknown.
    for (const leased of this.store.listInboxDeliveries({ status: 'leased' })) {
      if (!leased.turnLease) continue;
      const isPendingSteer = leased.turnLease.startsWith('steer-pending:');
      const rawTurnId = isPendingSteer ? leased.turnLease.slice('steer-pending:'.length) : leased.turnLease;
      const turnRow = rawTurnId ? this.store.getTurnRecord(rawTurnId) : null;
      if (!isPendingSteer && turnRow?.terminalStatus === 'completed') {
        this.store.confirmInboxLeases(leased.turnLease, leased.recipientAgentId);
      } else if (!isPendingSteer && !turnRow && /^(coord|contact):/.test(leased.leaseAttemptId??'')) {
        this.store.releaseInboxLeasesForTurn(leased.turnLease, {
          messageId: leased.messageId,
          recipientAgentId: leased.recipientAgentId,
        });
      } else {
        this.store.markInboxLeasesUnknown(
          leased.turnLease,
          'Process restarted while inbox delivery was in-flight',
          { messageId: leased.messageId, recipientAgentId: leased.recipientAgentId },
        );
      }
    }

    // Executions that may still run keep their slots.
    for (const intent of this.store.listExecutionIntents({ status: 'needs_reconciliation' })) {
      if (!this.store.getSetting('jobWait:'+intent.attemptId) && (intent.stopEvidence === 'unknown' || intent.stopEvidence === 'running')) {
        this.scheduler.acquireReconcilingSlot(intent.intentId);
      }
    }

    this.waveTracker.recoverIntervalsOnStartup();
    this.userInputs.sweepExpired(this.clock.now());
    const { queuedResumeIntents } = this.waitGroupEngine.recoverOnStartup();

    this.booted = true;
    this.notifyWaveWakeups();
    this.store.appendEvent('daemon.booted', {
      daemonEpoch: this.store.daemonEpoch,
      rebuiltLocks: rebuilt.length,
      recoveredReconciliations,
      queuedResumeIntents: queuedResumeIntents.length,
    });

    this.scheduleNextTimeoutSweep();
    this.scheduleNextHibernateSweep();
    this.schedulePrune(10 * 60_000);
    if (this.clock===SystemClock) this.monitor=setInterval(()=>this.checkProgress(this.clock.now()),15000).unref();

    return {
      rebuiltLocks: rebuilt.length,
      recoveredReconciliations,
      queuedResumeIntents: queuedResumeIntents.length,
    };
  }

  isBooted(): boolean {
    return this.booted;
  }

  resolveMemberModel(member: AgentPrincipal, input: ModelInput = {}): AgentRuntimeBinding {
    return resolveModel(this.config, [...this.providers.keys()], member, input);
  }

  isAgentBusy(agentId: string): boolean {
    return this.sessions.isHostSessionBusy(this.workspaceId + ':' + agentId);
  }

  isModelPending(agentId: string): boolean {
    const bound = this.sessions.boundSessions.get(this.workspaceId + ':' + agentId);
    return !!bound && bound.binding !== this.agentBindings.get(agentId);
  }

  closeStaleModelSession(agentId: string): void {
    const host = this.workspaceId + ':' + agentId;
    const current = this.sessions.boundSessions.get(host);
    if (!current || !this.isModelPending(agentId) || this.isAgentBusy(agentId) ||
        this.sessions.isHostSessionTaintedByReconciliation(host)) return;
    this.sessions.closingHostSessions.add(host);
    this.store.clearSessionCheckpoint(host);
    void current.provider.closeSession(host).then(() => {
      if (this.sessions.boundSessions.get(host) === current) {
        this.sessions.boundSessions.delete(host);
        this.scheduler.unregisterResidentSession(host);
      }
    }).catch(() => {
      // Keep the resident reservation and retry a confirmed close at the next dispatch.
    }).finally(() => {
      this.sessions.closingHostSessions.delete(host);
      this.notifyWaveWakeups();
    });
  }

  registerAgent(principal: AgentPrincipal, binding: AgentRuntimeBinding): void {
    this.store.upsertPrincipal(principal, true);
    this.store.upsertAgentRuntimeBinding(principal.agentId, binding as unknown as Record<string, unknown>);
    this.store.onAfterCommit(() => this.agentBindings.set(principal.agentId, binding));
  }

  archiveMember(id:string) {
    const {store}=this, member=required(store.getPrincipal(id),'Member',id);
    if(member.role!=='worker'||!member.active||this.isAgentBusy(id)||store.listTasks().some(t=>
        (t.assignee===id && !['succeeded','cancelled','timed_out','failed'].includes(t.status)) ||
        (t.status==='paused' && checkpoint(store,t.taskId)?.recipient===id)) ||
        store.listExecutionIntents({status:'needs_reconciliation'}).some(i=>store.getTask(i.taskId)?.assignee===id))
      deny('仅可归档已完成交接的空闲 Worker');
    store.upsertPrincipal({...member,generation:member.generation+1},false);
    store.clearSessionCheckpoint(this.workspaceId+':'+id);
    store.appendEvent('org.member_archived',{agentId:id});
    store.onAfterCommit(()=>{void this.closeMember(id).catch(closeFailed)});
  }

  async closeMember(agentId: string) {
    const host = this.workspaceId + ':' + agentId;
    const { sessions } = this;
    if (this.isAgentBusy(agentId) || sessions.closingHostSessions.has(host)) throw new Error('成员仍在执行 ' + agentId);
    const bound = sessions.boundSessions.get(host);
    if (!bound) return;
    sessions.closingHostSessions.add(host);
    try {
      await bound.provider.closeSession(host);
      if (sessions.boundSessions.get(host) === bound) {
        sessions.boundSessions.delete(host);
        this.scheduler.unregisterResidentSession(host);
      }
    } finally {
      sessions.closingHostSessions.delete(host);
      this.notifyWaveWakeups();
    }
  }

  /** Saves a configuration and works with it from now on. */
  applyConfig(next: ResolvedAgoraConfig) {
    const previous = this.config;
    this.store.setSetting('config', next);
    this.effectiveConfig = next;
    this.store.onRollback(() => { this.effectiveConfig = previous; });
  }

  memberWave(agentId: string) {
    const chat = this.conversations.get(agentId)?.waveId;
    return this.getActiveExecutionContextForAgent(agentId)?.waveId ??
      (chat && this.store.getWave(chat) ? chat : undefined) ??
      [...this.sessions.activeCoordinationExecutions.values()].find(e => e.agentId === agentId)?.waveId;
  }

  /** Records a pause that the user asked for in words. Only the user's own words count, never a peer's. */
  pauseForUser(actor:ActorKey,waveId:string,commandId:string,taskIds?:string[],reason?:string) {
    if (!actor.startsWith('user:') || actor==='user:auto') deny('只有用户的明确要求能暂停目标');
    const id='user-pause:'+commandId;
    if(!taskIds) return this.controlGoal(actor,id,{action:'pause',waveId});
    return this.store.executeIdempotentCommand({actorKey:actor,commandId:id,commandType:'tasks.pause',payload:{waveId,taskIds},handler:()=>{
      for (const taskId of taskIds) {
        const task=this.store.getTask(taskId);
        if (!task || task.waveId!==waveId) deny('任务不属于指定目标');
        if(this.waitGroupEngine.pauseTask(actor,id+':'+taskId,taskId).paused)
          this.store.onAfterCommit(()=>this.signalPause(waveId,taskId,'finish',reason));
      }
      return {taskIds,goals:goalStatus(this,waveId)};
    }}).result;
  }

  /** The user whose words a member acts on right now: in a conversation, or in a message that its task turn received. */
  userAsking(agentId:string):{actor:ActorKey;text:string}|undefined {
    const chat=this.conversations.get(agentId);
    if (chat && !chat.contact) return chat.actor ? {actor:chat.actor,text:chat.goal} : undefined;
    // In a task, or while reading its messages, only words of a user that reached this very turn count.
    for (const {from,body} of this.turnMessages(agentId).reverse())
      if (from.startsWith('user:') && from!=='user:auto') return {actor:from,text:body};
  }

  /** The messages that reached a member's current turn: the turn of its task, or the one in which it reads its messages. */
  private turnMessages(agentId:string) {
    const coord=this.conversations.get(agentId)?.contact &&
      [...this.sessions.activeCoordinationExecutions.values()].find(e=>e.agentId===agentId);
    const lease=coord ? 'coord:'+coord.turnId : this.getActiveExecutionContextForAgent(agentId)?.attemptId;
    if (!lease) return [];
    return this.store.listInboxDeliveries({recipientAgentId:agentId}).flatMap(d=>{
      const message=d.leaseAttemptId===lease && (d.status==='leased' || d.status==='confirmed') && this.store.message(d.messageId);
      if (!message) return [];
      const wave=message.metadata?.sourceWave;
      return [{from:message.fromActor,body:d.body,wave:typeof wave==='string' ? wave : undefined}];
    });
  }

  /** Who asked, in a message read in this turn, for work in this goal. */
  messageAuthor(agentId:string, waveId:string) {
    return this.turnMessages(agentId).find(m=>m.wave===waveId && m.from.startsWith('agent:'))?.from.slice('agent:'.length);
  }

  /** Whether a member is in a turn, in a conversation, or in a task that waits for its job. Words for it go there. */
  hasTurn(agentId: string) {
    return this.isAgentBusy(agentId) || this.conversations.has(agentId) ||
      [...this.sessions.activeTaskExecutions.values()].some(e => e.agentId === agentId);
  }

  /** The execution of a task of this member that waits for its job. */
  waitingTask(agentId: string, taskId: unknown) {
    return typeof taskId !== 'string' ? undefined : [...this.sessions.activeTaskExecutions.values()].find(e =>
      e.taskId === taskId && e.agentId === agentId && e.waitingJob && !e.settling && !e.abortController.signal.aborted);
  }

  /** A member talking with the user, outside a task. */
  inChat(agentId: string) {
    const chat=this.conversations.get(agentId);
    return !!chat && !chat.contact;
  }

  /** What a member is doing outside a task, if anything: talking with the user, or reading its messages. */
  chatOf(agentId: string) {
    return this.conversations.get(agentId);
  }

  // A report is a create-only document, never a source checkout write.
  canSaveDocument(agentId: string, task?: StoredTask | null) {
    const principal=this.store.getPrincipal(agentId);
    if (!principal?.active) return false;
    if (!task) return this.inChat(agentId);
    return task.assignee===agentId && this.store.getTask(task.taskId)?.status==='running';
  }

  /**
   * The user talks with a member that has no turn under way. It answers in its own session, which goes on from one
   * conversation to the next. What takes longer, or changes the repository under a lock, it hands to a task.
   */
  async converse(agentId: string, goal: string, waveId = 'wave-'+randomUUID(), actor?: ActorKey) {
    this.knowledge.yieldToUser();
    if (this.conversations.has(agentId) || this.isAgentBusy(agentId)) conflict('SESSION_BUSY', agentId + ' 正忙');
    const member = required(this.store.getPrincipal(agentId), 'Member', agentId);
    const chief = member.role === 'chief';
    const writing = this.lockManager.writingHint(this.store.project.rootDir);
    const action = '讨论直接回答，仅按需查资料。用户明确要求的查询、命令和小改动在本轮直接做完。需要提交、分工或较长时间的工作，' +
      '第一步调用 agora_collaborate(action="delegate",agent=' + JSON.stringify(agentId) + ',text=完整目标及已定选择) 自己接手，' +
      (chief ? '亲自改仓时加 repoWrite:true，也可交给成员，' : '') + '随即结束本轮。' +
      writing +
      '仅保存共享文档用 agora_board。' + (chief ? '征求意见用 agora_collaborate 的 review，答复收齐后自动接回你完成原请求。' :
        '自己的任务和交付用 agora_context 查看。');
    const control=chief ? '用户自然表达暂停、收尾等待时，先用 agora_context(view="goals") 核对范围，再用 agora_collaborate(action="pause",waveId) 记录用户暂停，部分任务加 taskIds。并行通知和状态跟踪由系统负责。讨论、否定、示例和同伴建议不触发用户暂停。恢复请用户直接确认。目标不明确时简短澄清。' : '';
    // Directly requested small edits in a chat can overlap another member's work, too.
    const stopObserving=this.lockManager.observeWriter({targetDir:this.store.project.rootDir});
    const defaults=preferences(this).value;
    this.conversations.set(agentId, { goal, waveId, actor, preferences:defaults });
    let turnId: string | undefined, reply: string | undefined;
    try {
      const result = await this.dispatchCoordinationTurn(agentId, {
        scopes: member.allowedScopes, prompt: '[CHAT] ' + action + control + chatHint(defaults) + '\n当前用户消息\n' + goal,
      });
      turnId = result.turnId;
      if (result.terminalEvent.type === 'turn.completed') reply = result.terminalEvent.finalText;
      return { ...result, waveId: this.store.getWave(waveId)?.waveId };
    } finally {
      stopObserving();
      // Opinions asked for in the conversation come back to its owner, also when the turn did not end well.
      if (turnId && this.store.getWave(waveId)) this.store.transaction(() => queueChiefFollowUp(this, agentId, waveId, turnId!, reply));
      this.conversations.delete(agentId);
      this.store.setSetting('planning:' + waveId, undefined);
    }
  }

  /**
   * A member that is idle reads the messages that arrived for it, in a turn of its own: its own session and tools,
   * without a write lock. Its answer goes back to whoever wrote.
   */
  readMessages(agentId: string, signal?: AbortSignal) {
    const member = this.store.getPrincipal(agentId);
    if (!member) return Promise.resolve(undefined);
    return this.ownTurn(agentId, '[MESSAGES] 你空闲时收到了下列消息。直接答复，答复会转给发信人。需要同伴配合可用 agora_collaborate 的 message。' +
      '本轮只读，不修改仓库。需要改仓库或较长时间的工作，用 agora_collaborate(action="delegate",agent=' + JSON.stringify(agentId) +
      ',text=完整要求) 在留言所属的目标里自己接手' + (member.role === 'chief' ? '，也可以派给成员' : '') +
      '，答复里告诉发信人任务编号，随即结束本轮。', { signal, messages: true });
  }

  /**
   * A turn of a member outside a task, in its own session: the one it talks to the user in, with its tools and without a
   * write lock. It reads what arrived for it and decides what is its to decide. Its answer goes to whoever wrote to it,
   * and to `replyTo`. Nothing runs while the member is in another turn of that session.
   */
  async ownTurn(agentId: string, prompt: string,
      options: { signal?: AbortSignal; messages?: boolean; stopReview?:StopReview; stall?:BlockedWait; replyTo?: readonly { actor: ActorKey; wave?: string }[] } = {}) {
    const member = this.store.getPrincipal(agentId);
    // A task that waits for its job leaves the session free.
    if (!member?.active || this.isAgentBusy(agentId) || this.conversations.has(agentId) || this.getActiveExecutionContextForAgent(agentId)) return;
    this.conversations.set(agentId, { goal: '', contact: true, ...(options.stall && {stall:options.stall,waveId:options.stall.waveId}), ...(options.stopReview && {stopReview:options.stopReview,waveId:options.stopReview.waveId}) });
    try {
      const { turnId, terminalEvent, inbox } = await this.dispatchCoordinationTurn(agentId,
        { scopes: member.allowedScopes, contact: true, signal: options.signal, prompt });
      // Nothing to read would only wake it again and again.
      if (options.messages && !inbox?.length) throw new Error('没有可读的留言');
      const text = terminalEvent.type === 'turn.completed' ? terminalEvent.finalText.trim().slice(0, 8000) : '';
      if (text) this.store.transaction(() => {
        const answered = new Set<string>();
        const answer = (sender: ActorKey, scope: string, sourceWave?: string) => {
          if (answered.has(sender)) return;
          answered.add(sender);
          const target = sender.startsWith('agent:') ? this.store.getPrincipal(sender.slice(6)) : null;
          const wave = sourceWave && this.store.getWave(sourceWave) ? sourceWave : undefined;
          if (target?.active) this.sendChannelMessage({ caller: member, fromActor: formatAgentActorKey(agentId), toAgentId: target.agentId,
            scopeId: target.role === 'chief' ? 'root' : 'project:' + target.projectId, body: text, waveId: wave });
          else if (!target) this.store.appendChannelMessage({ scopeId: scope, fromActor: formatAgentActorKey(agentId), toActor: sender, body: text });
        };
        // Words that reached the turn while it ran, a user's among them, get the same answer.
        const read = this.store.listInboxDeliveries({ recipientAgentId: agentId })
          .filter(d => d.leaseAttemptId === 'coord:' + turnId && (d.status === 'confirmed' || d.status === 'leased'));
        for (const d of [...(inbox ?? []), ...read]) {
          const message = this.store.message(d.messageId);
          if (!message?.fromActor || answered.has(message.fromActor)) continue;
          const wave = message.metadata?.sourceWave;
          answer(message.fromActor, d.scope, typeof wave === 'string' ? wave : undefined);
          this.store.appendEvent('task.message', { agentId, messageId: d.messageId, state: 'answered' });
        }
        for (const to of options.replyTo ?? []) answer(to.actor, member.role === 'chief' ? 'root' : 'project:' + member.projectId, to.wave);
      });
      return terminalEvent;
    } finally {
      this.conversations.delete(agentId);
    }
  }

  /** The goal of whoever hands out work. A conversation gets one with its first task: talking alone never creates any. */
  delegationWave(principal: AgentPrincipal, requested?: string): string {
    const pending = this.conversations.get(principal.agentId);
    if (pending?.contact) {
      // Reading its messages, a member works for the goals they came from.
      const goals = [...new Set(this.turnMessages(principal.agentId).flatMap(m =>
        m.wave && this.store.getWave(m.wave)?.status === 'running' ? [m.wave] : []))];
      if (requested !== undefined) return goals.includes(requested) ? requested : deny('只能在所读留言的目标里派单 ' + JSON.stringify(goals));
      if (goals.length === 1) return goals[0]!;
      return deny(goals.length ? '留言来自多个目标，请用 waveId 指定 ' + JSON.stringify(goals) :
        '留言不属于进行中的目标。需要改仓库时请在答复里说明，由发信人派单');
    }
    if (!pending?.waveId) return this.memberWave(principal.agentId) ?? deny('当前没有可派单的目标');
    if (!this.store.getWave(pending.waveId)) {
      this.store.createWave({ waveId: pending.waveId, goal: pending.goal });
      this.store.setSetting('planning:' + pending.waveId, true);
      this.waveTracker.recordTurnStarted(pending.waveId);
    }
    return pending.waveId;
  }

  private canPrincipalReceiveScope(principal: AgentPrincipal, scope: string): boolean {
    return principal.allowedScopes.includes(scope);
  }

  /** Writes a message and puts it in the inbox of its recipient, who reads it in the present turn or the next one. */
  sendChannelMessage(params: {
    readonly scopeId: string;
    readonly fromActor: ActorKey;
    readonly body: string;
    readonly toAgentId: string;
    readonly expectedRecipientGeneration?: number;
    readonly caller?: AgentPrincipal;
    readonly targetTaskId?:string;
    readonly waveId?:string;
    readonly contact?:boolean;
  }): { readonly message: ChannelMessage; readonly delivery: InboxDeliveryRecord; readonly mode: 'steer' | 'queue' } {
    return this.store.transaction(() => {
      const { fromActor, scopeId, body, toAgentId } = params;
      const sender = fromActor.startsWith('agent:') ? fromActor.slice('agent:'.length) : undefined;
      if (params.caller && params.caller.agentId !== sender) deny(`Caller "${params.caller.agentId}" cannot send as "${fromActor}"`);
      const caller = sender === undefined ? undefined : params.caller ?? this.store.getPrincipal(sender) ?? deny(`Unknown sender "${sender}"`);
      const recipient = this.store.getPrincipal(toAgentId);
      if (!recipient?.active) deny(`Unknown or inactive recipient "${toAgentId}"`);
      if (params.expectedRecipientGeneration !== undefined && recipient.generation !== params.expectedRecipientGeneration)
        throw new StaleGenerationError(recipient.agentId, params.expectedRecipientGeneration, recipient.generation);
      if (caller) this.policyGate.assertCanSendMessage(caller, scopeId, recipient);
      else this.policyGate.assertCanReadChannel(recipient, scopeId);
      const owner=caller?.role==='worker' ? this.memberWave(caller.agentId) : undefined;
      const selected=params.targetTaskId ? this.store.getTask(params.targetTaskId) : undefined;
      if(params.targetTaskId && (!selected || selected.assignee!==toAgentId ||
          params.waveId && selected.waveId!==params.waveId))deny('目标与接收成员不匹配');
      const scoped=selected?.waveId??params.waveId??owner;
      if(owner && scoped!==owner)deny('同伴只能指定当前目标内的任务');
      if(scoped && !this.store.getWave(scoped))deny('找不到指定目标');
      // A member waiting for its job is still in its task: the words go there.
      const exec=this.getActiveExecutionContextForAgent(toAgentId) ??
        [...this.sessions.activeTaskExecutions.values()].find(e=>e.agentId===toAgentId && e.waitingJob);
      const live=exec && (!scoped || exec.waveId===scoped) && this.store.getTask(exec.taskId);
      // Without a goal there is no task to guess: the message waits for the member's next turn, or wakes it.
      const candidates=(!selected && !live && scoped) ?
        this.store.listTasks({waveId:scoped}).filter(t=>t.assignee===toAgentId &&
          !['failed','succeeded','timed_out','cancelled'].includes(t.status)) : [];
      if(candidates.length>1)conflict('AMBIGUOUS_TASK','请指定 taskId '+candidates.map(t=>t.taskId).join('、'));
      const target=selected || live || candidates[0];
      if(selected && ['failed','succeeded','cancelled','timed_out'].includes(selected.status))deny('任务已结束，可直接给成员留言');
      const receiver=target && [...this.sessions.activeTaskExecutions.values()].find(e=>e.taskId===target.taskId);
      const sourceWave=target?.waveId??scoped;
      // A conversation can have no goal yet. During a contact turn, only goals
      // from messages already being read there may send scoped follow-ups.
      const turn = target ? receiver : [...this.sessions.activeCoordinationExecutions.values()].find(e =>
        e.agentId === toAgentId && (!sourceWave || e.waveId === sourceWave ||
          this.conversations.get(toAgentId)?.waveId === sourceWave ||
          this.turnMessages(toAgentId).some(m => m.wave === sourceWave)));
      // An answer to a checkpoint being saved belongs to its wake-up, not to the outgoing turn.
      const saving=target && checkpoint(this.store,target.taskId);
      const queuedForWake=saving?.state==='saving' && saving.wakeBy===sender && !!sender;
      const steerTurn = !queuedForWake && turn?.turnDispatched && !turn.abortController.signal.aborted && !receiver?.settling && !receiver?.waitingJob &&
        (turn.scopes ?? recipient.allowedScopes).includes(scopeId) && (turn.principalGeneration ?? recipient.generation) === recipient.generation
        ? turn.turnId : undefined;
      const standalone=!!params.contact && !target && (!!scoped || !this.isAgentBusy(toAgentId));
      const message = this.store.appendChannelMessage({ scopeId, fromActor, toActor: formatAgentActorKey(toAgentId), body,
        metadata: { ...(steerTurn && {steerTurn}), ...(standalone && {standalone:true}), ...(sourceWave && {sourceWave}), ...(target && {targetTask:target.taskId,
          targetWave:target.waveId,targetRevision:target.revision,targetAttempt:receiver?.attemptId}) } });
      const delivery = this.store.enqueueInboxDelivery({ messageId: message.messageId, recipientAgentId: toAgentId,
        generation: recipient.generation, scope: scopeId, body });
      // MCP replies must not wait for the receiving turn (AGY may acknowledge
      // only at its end). A rollback or idempotent replay never sends a steer.
      if(caller && steerTurn) this.store.onAfterCommit(() => {
        void this.steerDelivery(this.store.instruction(delivery)).catch(logFailure('delivery','消息没能转入进行中的轮次'));
      });
      else if (standalone || (target && !steerTurn)) this.store.onAfterCommit(()=>this.notifyWaveWakeups());
      return { message, delivery, mode:steerTurn?'steer':'queue' };
    });
  }

  /** The user writes to a member that is busy: the words go into its turn under way, or wait for its next one. */
  async intervene(actor: ActorKey, agentId: string, text: string):Promise<{
    agentId:string;messageId:string;mode:'steer'|'queue';status:'pending'|'accepted'|'unknown'|'next_turn';outcomeNote?:string;answer?:string;
  }> {
    const target = this.store.getPrincipal(agentId);
    if (!target?.active || !text.trim()) invalid('INVALID_MESSAGE', 'Choose an active member and enter a message');
    const targetScope = target.projectId ? 'project:' + target.projectId : 'root';
    const body = '[human_override] ' + text;
    const {delivery,message,mode} = this.sendChannelMessage({
      scopeId: targetScope, fromActor:actor, toAgentId:agentId, body,contact:true, expectedRecipientGeneration:target.generation,
    });
    if (mode === 'queue') {
      this.store.appendEvent('inbox.steer_changed', {agentId, messageId:message.messageId});
      return {agentId,messageId:message.messageId,mode,status:message.metadata.standalone?'pending':'next_turn'};
    }
    const pending=this.steerDelivery(delivery);
    // An AGY acknowledgement may take as long as the underlying command.
    // Keep tracking it in the background, without blocking the user's receipt.
    const reply = await Promise.race([pending,new Promise<{agentId:string;messageId:string;status:'pending'}>(resolve=>{
      const timer=setTimeout(()=>resolve({agentId,messageId:delivery.messageId,status:'pending'}),350).unref();
      void pending.then(()=>clearTimeout(timer),()=>clearTimeout(timer));
    })]);
    return {...reply, mode:reply.status === 'next_turn' ? 'queue' : 'steer'};
  }

  private async steerDelivery(d: InboxDeliveryRecord): Promise<{
    agentId: string; messageId: string; status:'accepted'|'unknown'|'next_turn'; outcomeNote?:string;
  }> {
    const {recipientAgentId:agentId,messageId,scope,generation}=d;
    const recipient=this.store.getPrincipal(agentId);
    // Commit callbacks may find a new turn on the same host. Never redirect a
    // live message to that turn, even when the principal generation is unchanged.
    const meta=this.store.message(messageId)?.metadata;
    const exec=typeof meta?.targetAttempt==='string' ? this.sessions.activeTaskExecutions.get(meta.targetAttempt) :
      typeof meta?.steerTurn==='string' ? this.sessions.activeCoordinationExecutions.get(meta.steerTurn) : undefined;
    const receipt={agentId,messageId};
    const queued={...receipt,status:'next_turn' as const};
    if (!exec || exec.turnId!==meta?.steerTurn || exec.agentId!==agentId || !exec.turnDispatched ||
        exec.abortController.signal.aborted || ('settling' in exec && exec.settling) || !recipient?.active || recipient.generation!==generation ||
        (exec.principalGeneration??recipient.generation)!==generation ||
        !this.canPrincipalReceiveScope(recipient,scope) || !(exec.scopes??recipient.allowedScopes).includes(scope)) return queued;
    // A task that waits for its job has no turn to steer into. Its member hears the words in its own session once it is free.
    if ('waitingJob' in exec && exec.waitingJob) {
      this.notifyWaveWakeups();
      return queued;
    }

    const pending='steer-pending:'+exec.turnId;
    const target={messageId,recipientAgentId:agentId};
    const attemptId='attemptId' in exec && typeof exec.attemptId==='string' ? exec.attemptId : undefined;
    const update=()=>this.store.appendEvent('inbox.steer_changed',{agentId,attemptId,messageId});
    const leased=this.store.transaction(()=>{
      const lease=this.store.leaseSpecificInboxDelivery({...target,scope,generation,turnLease:pending,
        leaseAttemptId:attemptId??'coord:'+exec.turnId});
      if (lease) update();
      return lease;
    });
    if (!leased) return queued;
    let result:SteerTurnResult;
    try {
      result=await exec.provider.steerTurn(exec.hostSessionId,exec.turnId,d.body,{awaitDelivery:true});
    } catch (err) {
      result=err && typeof err==='object' && 'code' in err && err.code==='SESSION_NOT_FOUND' ? 'stale' : 'unknown';
    }
    const delivery=this.store.transaction(()=>{
      if (result==='stale'||result==='rejected') {
        this.store.releaseInboxLeasesForTurn(pending,target);
      } else {
        // Only a native receipt can bind the message to this turn. A late
        // receipt must not auto-retry a message the model may have seen.
        const row=this.store.getTurnRecord(exec.turnId);
        const current=attemptId ? this.sessions.activeTaskExecutions.get(attemptId) :
          this.sessions.activeCoordinationExecutions.get(exec.turnId);
        const live=row?.terminalStatus==='running' && current===exec && this.sessions.isHostSessionOwnedBy(exec.hostSessionId,exec.ownerToken);
        const accepted=result==='accepted';
        const nextStatus=accepted && live?'leased':accepted && row?.terminalStatus==='completed'?'confirmed':'unknown';
        const note=result==='queued'?'Live steer queued by provider without native delivery confirmation':
          !accepted?'Live steer delivery outcome unknown':!row?'Target turn record missing when late live steer receipt arrived':
          row.terminalStatus==='running'?'Target turn exited session before late live steer receipt arrived':
          'Turn ended with status "'+row.terminalStatus+'" during live steer';
        this.store.promoteInboxDeliveryLease({...target,fromTurnLease:pending,toTurnLease:accepted?exec.turnId:pending,
          nextStatus,outcomeNote:nextStatus==='unknown'?note:null});
      }
      update();
      if (attemptId) {
        this.store.appendEvent('task.message',{taskId:this.store.getAttempt(attemptId)?.taskId,attemptId,
          agentId,messageId,state:result});
      }
      return this.store.getInboxDelivery(messageId,agentId);
    });
    if (delivery?.status==='leased'||delivery?.status==='confirmed') return {...receipt,status:'accepted' as const};
    if (delivery?.status==='queued') return queued;
    return {...receipt,status:'unknown' as const,outcomeNote:delivery?.outcomeNote??'Live steer delivery outcome unknown'};
  }

  private leasePendingInstructions(params: {
    readonly principal: AgentPrincipal;
    readonly scopes: readonly string[];
    readonly turnId: string;
    readonly attemptId: string;
    readonly waveId?: string;
    readonly standalone?: boolean;
  }): InboxDeliveryRecord[] {
    const { principal, scopes, turnId, attemptId } = params;
    const allowed = scopes.filter((scope) => this.canPrincipalReceiveScope(principal, scope));
    if (!allowed.length) return [];
    return this.store.transaction(() => {
      const attempt = this.store.getAttempt(attemptId);
      return this.store.leaseInboxDeliveries({
        taskId:attempt?.taskId, taskRevision:attempt?.taskRevision,
        recipientAgentId: principal.agentId,
        generation: principal.generation,
        scopes: allowed, waveId: params.waveId,
        standalone: params.standalone,
        turnLease: turnId,
        leaseAttemptId: attemptId,
      }).map(d => this.store.instruction(d));
    });
  }

  commitCurrentTask(principal: AgentPrincipal, files: string[], message: string, options:{includeExisting?:boolean}={}) {
    const caller = this.policyGate.assertPrincipalActive(principal);
    const exec = [...this.sessions.activeTaskExecutions.values()].find(e => e.agentId === caller.agentId && !e.waitingJob && e.turnDispatched);
    const task = exec && this.store.getTask(exec.taskId);
    if (!exec?.targetDir || !exec.initialChanges || !task || exec.settling || exec.abortController.signal.aborted ||
        exec.principalGeneration !== caller.generation ||
        !canWriteTask(this.store, task, caller, exec.targetDir)) {
      throw new PolicyForbiddenError('A writable task in a Git repository is required');
    }
    const others = exec.initialChanges;
    const include=options.includeExisting===true && files.some(file=>others.has(file));
    return this.git.commitAttempt(caller.agentId,exec.attemptId,exec.targetDir,others,files,message,
      include ? exec.commitBase : undefined).then(result=>{
        // Keep the original base for delivery accounting, even after multiple local commits.
        if (exec.commitBase) exec.commitBase={...exec.commitBase,head:result.commit};
        return result;
      });
  }

  hasProvider(kind: EngineKind): boolean {
    return this.providers.has(kind);
  }

  memberBinding(id:string) {return this.agentBindings.get(id);}

  chiefBinding() { return this.agentBindings.get('chief'); }

  getProvider(kind: EngineKind): AgentSessionProvider {
    const provider = this.providers.get(kind);
    if (!provider) throw new EntityNotFoundError('Provider', kind);
    return provider;
  }

  /** Returns host-bound active execution context (taskId, attemptId, turnId) for an agent (used by MCP tools). */
  confirmedModel(agentId: string): string | undefined {
    const bound = this.sessions.boundSessions.get(this.workspaceId + ':' + agentId);
    return bound && bound.binding === this.agentBindings.get(agentId) ? bound.openResult.confirmedModel : undefined;
  }

  notifyOwner(task: StoredTask, owner: StoredTask, question: string) {
    if (this.getActiveExecutionContextForAgent(owner.assignee)?.taskId !== owner.taskId) return;
    this.sendChannelMessage({fromActor:formatAgentActorKey(task.assignee),toAgentId:owner.assignee,
      scopeId:owner.assignee==='chief'?'root':'project:'+owner.projectId,
      body:'协作求助 ' + task.taskId + '。用 message 回复我并传 taskIds=["' + task.taskId + '"]。' + question});
  }

  noteReportRead(attemptId:string, ref:string, page?: {offset:number;limit:number;total:number}) {
    const exec = this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec || exec.settling || exec.readReports?.has(ref)) return;
    if (page) {
      const {offset,limit,total}=page;
      const ranges: [number,number][]=(exec.pages ??= new Map()).get(ref) ?? [];
      ranges.push([offset,offset+limit]);
      exec.pages.set(ref,ranges);
      let end=0;
      for (const [a,b] of ranges.sort((x,y)=>x[0]-y[0])) {
        if (a>end) break;
        end=Math.max(end,b);
      }
      if (end<total) return;
      exec.pages.delete(ref);
    }
    (exec.readReports ??= new Set()).add(ref);
  }

  manageJob(attemptId:string,args:Record<string,unknown>) {
    const exec=this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec?.turnDispatched || exec.settling || exec.abortController.signal.aborted)
      deny('只能管理当前执行轮次的作业');
    const t=required(this.store.getTask(exec.taskId),'Task',exec.taskId);
    const bound=required(this.sessions.boundSessions.get(exec.hostSessionId),'Session',exec.hostSessionId);
    if (bound.sessionProfile!=='task_exec' || t.assignee!==exec.agentId || bound.principalGeneration!==exec.principalGeneration ||
        (!exec.targetDir && t.repoWrite!==false)) deny('仅执行成员能启动作业');
    if (givesOpinion(this.store,t) && (t.repoWrite!==false || exec.targetDir ||
        !['start','stop','status'].includes(String(args.jobAction)) ||
        bound.cwd!==openScratch(this.store,t.taskId,this.store.project.rootDir)))
      deny('评审只能在任务临时目录运行本地验证作业');
    return this.jobs.operate(t,exec,bound.cwd,args);
  }

  changeResource(attemptId:string, request:import('@agora/protocol').Resource, action:'claim'|'release') {
    const exec = this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec?.turnDispatched || exec.settling || exec.abortController.signal.aborted)
      throw new PolicyForbiddenError('只能协调当前执行轮次的资源');
    const {store} = this;
    // Save verified exits even if another job still blocks this change.
    const jobs=this.jobs.refresh(exec.taskId,attemptId);
    if (jobs.some(j=>j.attemptId===attemptId && j.status!=='exited')) deny('作业尚未结束，不能更换资源');
    return store.transaction(() => {
      const task = store.getTask(exec.taskId)!;
      const key = 'resource:' + task.taskId;
      const current = store.getSetting<typeof request>(key);
      if (action === 'release') {
        if (!current || JSON.stringify([current.name,current.names,current.count]) !== JSON.stringify([request.name,request.names,request.count])) return {released:false};
        store.setSetting('allocation:'+task.taskId,undefined);
        store.setSetting(key,undefined);
        store.onAfterCommit(() => this.scheduler.emitCapacityReleased());
      } else {
        if (current) {
          if (JSON.stringify(current)===JSON.stringify(request)) return {acquired:true,...(store.getSetting<typeof request>('allocation:'+task.taskId)??current)};
          throw new PolicyForbiddenError('先释放本任务已占用的资源，或用 continue 在下一轮切换');
        }
        const {busy,value} = allocation(store,request,task.taskId);
        if (busy) return {acquired:false,...busy,next:'可先做其他工作，或用 continue 传 resource、access 和下一步 text 排队，勿轮询'};
        store.setSetting('allocation:'+task.taskId,value);
        store.setSetting(key,request);
      }
      store.appendEvent('resource.changed',{waveId:task.waveId,taskId:task.taskId,action});
      return action === 'release' ? {released:true} : {acquired:true,...store.getSetting<typeof request>('allocation:'+task.taskId)!};
    });
  }

  setNextTaskStep(attemptId: string, action: 'continue' | 'blocked', text: string, user=false, resource?:import('@agora/protocol').Resource) {
    const exec = this.sessions.activeTaskExecutions.get(attemptId);
    if (!exec || exec.settling || exec.abortController.signal.aborted)
      throw new PolicyForbiddenError('本轮已结束，无法设置下一步');
    this.store.onAfterCommit(() => { exec.next = {action, text, user, resource}; });
  }

  getActiveExecutionContextForAgent(agentId: string): {
    readonly attemptId: string;
    readonly taskId: string;
    readonly waveId: string;
    readonly turnId: string;
  } | null {
    for (const exec of this.sessions.activeTaskExecutions.values()) {
      if (exec.agentId === agentId && !exec.waitingJob) {
        return fields(exec, 'attemptId', 'taskId', 'waveId', 'turnId');
      }
    }
    return null;
  }

  liveGoalMembers(waveId:string) {
    const members=this.sessions.executions(waveId).map(e=>e.agentId);
    for (const [agentId, chat] of this.conversations) if (chat.waveId===waveId) members.push(agentId);
    return members;
  }

  signalPause(waveId:string,taskId?:string,mode:PauseMode='finish',reason?:string,byChief=false) {
    for (const exec of this.sessions.activeTaskExecutions.values()) {
      if (exec.waveId===waveId && (!taskId || taskId===exec.taskId)) {
        if (mode!=='drain') this.jobs.stop(exec.attemptId);
        if(!exec.waitingJob)requestWrap(this.store,exec,mode,reason,byChief);
      }
    }
  }

  controlGoal(actor:ActorKey, commandId:string, input:import('@agora/protocol').WaveControl) {
    if (input.action==='resume' && (this.draining||this.shuttingDown)) conflict('UPGRADING','升级期间暂不能恢复目标');
    return controlGoal(this,actor,commandId,input);
  }

  // A driver still finishing a pause must exit before another can own this wave.
  // An active driver sees the changed gate when it wakes and usually continues itself.
  continueGoal(waveId:string, revision:number, settledIntentId?:string) {
    const run = () => {
      if (this.shuttingDown || this.draining) return;
      const state=this.store.goalControl(waveId);
      const wave=this.store.getWave(waveId);
      if (state.revision!==revision || state.paused || !wave || wave.cancelledByUser ||
          ['failed','succeeded','partial_success','cancelled'].includes(wave.status)) return;
      void this.runWave(waveId).catch(()=>{
        if (!this.shuttingDown) this.store.appendEvent('wave.control_report',{waveId,agentId:'chief',
          text:'目标恢复执行失败，请检查执行面板 · '+waveId});
      });
    };
    const active=this.activeWaveRuns.get(waveId);
    if (!active) run();
    else void active.promise.then(summary=>{
      if (summary.status==='paused' || (settledIntentId && summary.pendingReconciliations.includes(settledIntentId))) run();
    },()=>{});
  }

  hasLiveExecutionsForWave(waveId: string): boolean {
    return this.sessions.executions(waveId).length > 0;
  }

  hasLiveTask(taskId:string) {
    return [...this.sessions.activeTaskExecutions.values()].some(e=>e.taskId===taskId);
  }

  subscribe(sub: OrchestratorSubscriber): () => void {
    this.subscribers.add(sub);
    return () => {
      this.subscribers.delete(sub);
    };
  }

  /** Subscribe before taking the snapshot and replay only the bounded gap, so live events cannot race the handoff. */
  attach(
    fromSeq?: number,
    liveSubscriber?: OrchestratorSubscriber,
    view?: 'tui',
  ): {
    readonly snapshot: WorkspaceSnapshot;
    readonly missedEvents: PersistentWorkspaceEvent[];
    readonly unsubscribe: () => void;
  } {
    const bufferedLive: PersistentWorkspaceEvent[] = [];
    let buffering = Boolean(liveSubscriber);
    const ahead = new Set<number>();
    let floorSeq = 0;
    const forward = (ev: PersistentWorkspaceEvent) => {
      if (ev.workspaceSeq <= floorSeq || ahead.has(ev.workspaceSeq)) return;
      ahead.add(ev.workspaceSeq);
      while (ahead.delete(floorSeq + 1)) ++floorSeq;
      liveSubscriber?.onPersistentEvent?.(ev);
    };

    let unsubscribe = () => {};
    if (liveSubscriber) {
      unsubscribe = this.subscribe({
        onPersistentEvent: (ev) => {
          if (buffering) bufferedLive.push(ev);
          else forward(ev);
        },
        ...(liveSubscriber.onTransientDelta ? { onTransientDelta: liveSubscriber.onTransientDelta } : {}),
      });
    }

    const { snapshot, missedEvents } = this.store.readSnapshot(() => {
      const snap = this.buildWorkspaceSnapshot(view);
      const replayFrom = fromSeq !== undefined ? Math.min(fromSeq, snap.snapshotSeq) : snap.snapshotSeq;
      const replayed =
        fromSeq !== undefined && replayFrom < snap.snapshotSeq
          ? this.store.listEventsRange(replayFrom, snap.snapshotSeq)
          : [];
      return { snapshot: snap, missedEvents: replayed };
    });

    if (liveSubscriber) {
      floorSeq = snapshot.snapshotSeq;
      buffering = false;
      bufferedLive.forEach(forward);
    }

    return { snapshot, missedEvents, unsubscribe };
  }

  librarySignal(agentId?: string): AbortSignal {
    const signal = this.libraryReads.signal;
    if (agentId) {
      for (const turns of [this.sessions.activeTaskExecutions, this.sessions.activeCoordinationExecutions])
        for (const turn of turns.values()) if (turn.agentId === agentId)
          return AbortSignal.any([signal, turn.abortController.signal]);
    }
    return signal;
  }

  /** Freeze new turns during upgrades. Existing attempts keep their locks until they finish. */
  beginUpgrade() {
    this.knowledge.pause();
    this.reconciliationManager.pause();
    void this.coordination.stop();
    this.libraryReads.abort();
    this.draining ??= new Set(this.activeWaveRuns.keys());
    this.notifyWaveWakeups();
  }

  get upgradeBusy() {
    return this.reconciliationManager.busy || this.coordination.busy || this.knowledge.busy || this.sessions.busyHostSessionCount > 0 || this.activeWaveRuns.size > 0 || this.sessions.closingHostSessions.size > 0;
  }

  collectUpgradeWaves() {
    return [...(this.draining ?? [])].filter(id => this.canResumeAfterUpgrade(id));
  }

  cancelUpgrade() {
    const interrupted = this.collectUpgradeWaves();
    this.draining = undefined;
    this.knowledge.start();
    this.reconciliationManager.start();
    this.libraryReads = new AbortController();
    this.notifyWaveWakeups();
    return interrupted;
  }

  canResumeAfterUpgrade(waveId: string) {
    const wave = this.store.getWave(waveId);
    if (!wave || wave.cancelledByUser || wave.status !== 'running' || this.store.goalControl(waveId).paused) return false;
    if (this.models.holds.some(h => h.waveId === waveId)) return false;
    const tasks = this.store.listTasks({ waveId });
    if (tasks.some(t => ['needs_reconciliation', 'awaiting_human'].includes(t.status))) return false;
    return this.waveTracker.evaluateWaveSummary(waveId).status === 'running';
  }

  runWave(waveId: string, options: RunWaveOptions = {}): Promise<WaveRunSummary> {
    const existing = this.activeWaveRuns.get(waveId);
    if (existing) {
      return existing.promise;
    }
    this.knowledge.arm(waveId);
    // A Chief turn already in flight can hand off a new Wave during the drain.
    this.draining?.add(waveId);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const promise = this.runWaveInternal(waveId, { ...options, signal }).then(async summary => {
      if (summary.status==='awaiting_human') summarizeWaiting(this.store,waveId);
      this.knowledge.settle(waveId);
      cleanScratch(this.store, waveId);
      const hold=this.store.goalControl(waveId);
      if (hold.paused && hold.notify) {
        const goal=goalStatus(this,waveId)[0]!;
        if (!goal.running.length) this.store.transaction(()=>{
          this.store.setSetting('goalControl:'+waveId,{...hold,notify:false});
          this.store.appendEvent('wave.control_report',{waveId,agentId:'chief',text:describeGoal(goal)});
        });
      }
      return summary;
    }).finally(() => {
      if (this.activeWaveRuns.get(waveId)?.promise === promise) {
        this.activeWaveRuns.delete(waveId);
      }
    });
    this.activeWaveRuns.set(waveId, { promise, controller });
    return promise;
  }


  private async runWaveInternal(waveId: string, options: RunWaveOptions) {
    if (!this.booted) this.boot();
    return this.waveDriver().run(waveId, options);
  }

  private waveDriver() {
    return new WaveDriver({
      host: this, sessions: this.sessions,
      cancellingWaves: this.cancellingWaves, draining: () => !!this.draining || this.shuttingDown,
      notifyWaveWakeups: () => this.notifyWaveWakeups(),
      waitForWaveWakeup: (ms, signal) => this.waitForWaveWakeup(ms, signal),
      getLiveExecutionPromisesForWave: id => this.getLiveExecutionPromisesForWave(id),
    });
  }

  dispatchTaskAttempt(taskId: string, input: Parameters<TurnDispatcher['dispatchTaskAttempt']>[1]) {
    return this.dispatch.dispatchTaskAttempt(taskId, input);
  }

  startRetry(taskId: string) {
    return this.dispatch.startRetry(taskId);
  }

  dispatchCoordinationTurn(agentId: string, input: Parameters<TurnDispatcher['dispatchCoordinationTurn']>[1]) {
    return this.dispatch.dispatchCoordinationTurn(agentId, input);
  }

  /**
   * An engine may still ask, as before it changes a Git hook. Nobody waits for a person: the operation is allowed once. Where only
   * a lasting permission is on offer the answer is no, so that no rule enters the engine's own profile.
   */
  private async handleToolApproval(hostSessionId: string, execution: Record<string, unknown>,
    event: Extract<AgoraEvent, { type: 'approval.requested' }>, files: string[] = []) {
    const provider = this.sessions.boundSessions.get(hostSessionId)?.provider;
    if (!provider) return;
    const summary = approvalText(event, files);
    const answer = (decision: Parameters<AgentSessionProvider['respondApproval']>[2]) => {
      // The record comes first: it names what runs, also when the Daemon stops right after.
      this.store.appendEvent('approval.answered', { ...execution, summary, decision });
      return provider.respondApproval(hostSessionId, event.ref, decision);
    };
    const active=typeof execution.attemptId==='string' && this.sessions.activeTaskExecutions.get(execution.attemptId);
    if (active && active.pauseGeneration && (this.store.goalControl(active.waveId).paused ||
        pauseRequested(this.store,active.taskId))) {
      await answer('deny');
      return;
    }
    const [allow] = nativeAllowOptions(event.options) ?? ['allow_once'] as const;
    if (await answer(allow ?? 'deny') === 'unmatched_option' && allow) await answer('deny');
  }

  async answerUserInput(
    actorKey: ActorKey,
    commandId: string,
    input: { readonly inputId: string; readonly answers: Record<string, string[]> },
  ) {
    const res = this.userInputs.answer(actorKey, commandId, input, (attemptId) =>
      this.sessions.runningAttempts.has(attemptId) ||
      this.sessions.activeTaskExecutions.has(attemptId) ||
      this.sessions.activeCoordinationExecutions.has(attemptId.replace(/^coord:/, '')));
    if (res.action === 'trigger_single_resume') {
      this.waitGroupEngine.onHumanBlockResolved(res.record.taskId);
      this.notifyWaveWakeups();
    }
    return res;
  }

  /** Ends the questions whose time is up. */
  private checkProgress(now:number) {
    remindResolutions(this.store,now);
    for(const input of this.store.listUserInputs({status:'pending'})){
      if(input.waveId && workPlan(this.store,input.waveId)?.mode==='unattended') continue;
      if(!input.isBlocking || now-input.createdAt<15*60_000 || this.store.getSetting('reminded:'+input.inputId))continue;
      this.store.transaction(()=>{
        this.store.setSetting('reminded:'+input.inputId,true);
        this.store.appendEvent('wave.control_report',{agentId:'chief',waveId:input.waveId,
          text:input.taskId+' 已等待用户答复超过 15 分钟，仍未授权。问题 '+input.inputId});
      });
    }
    for (const id of this.quietAttempts) if (!this.sessions.activeTaskExecutions.has(id)) this.quietAttempts.delete(id);
    for(const exec of this.sessions.activeTaskExecutions.values()) {
      const {attemptId,taskId,waveId}=exec;
      const a=this.store.activity.get(taskId);
      const at=a?.at??this.store.getAttempt(attemptId)?.startedAt??now;
      const quietAfterMs=this.store.quietAfterMs(taskId);
      if(now-at<quietAfterMs) {this.quietAttempts.delete(attemptId);continue}
      if(this.quietAttempts.has(attemptId)||exec.settling) continue;
      this.quietAttempts.add(attemptId);
      const job=currentJob(this.store,taskId);
      const phase=job?.attemptId===attemptId && job.status==='running'?
        (job.external?'等待外部作业回执':'本地作业运行中，暂无新日志'):a?.tools?.count?'工具暂无新输出':a?'引擎未返回新进展':'正在启动引擎';
      this.store.appendEvent('task.inactive',{taskId,waveId,attemptId,phase,quietAfterMs});
      this.store.appendEvent('wave.control_report',{agentId:'chief',waveId,
        text:exec.agentId+' · '+taskId+' 已超过 '+quietAfterMs/1000+' 秒无进展，'+phase+'。现场仍保留。'});
    }
  }

  async sweepTimeouts(now = this.clock.now()): Promise<string[]> {
    this.checkProgress(now);
    const expired = this.userInputs.sweepExpired(now);
    if (expired.length) this.notifyWaveWakeups();
    this.scheduleNextTimeoutSweep();
    return expired;
  }

  private markCancelled(task: StoredTask, active: ActiveTaskExecution[], wholeWave: boolean) {
    const { taskId, status } = task;
    if (active.length) {
      for (const exec of active) this.store.updateAttemptStatus(exec.attemptId, 'cancelling');
    } else if (!wholeWave || !['succeeded', 'cancelled', 'needs_reconciliation'].includes(status)) {
      this.store.updateTask(taskId, { status: 'cancelled', bumpRevision: true });
    }
    for (const group of this.store.listWaitGroups({ taskId, status: 'collecting' })) {
      this.store.updateWaitGroup(group.waitGroupId, { status: 'cancelled', unreachableReason: 'cancelled' });
    }
    for (const intent of this.store.listResumeIntents('queued')) {
      if (intent.taskId === taskId) this.store.cancelResumeIntent(intent.intentId);
    }
  }

  // Cancel only after the command commits. A replay or conflicting receipt must not signal a live turn.
  cancelTask(actorKey: ActorKey, commandId: string, taskId: string): { readonly replayed: boolean; readonly cancelled: boolean } {
    const activeForTask = [...this.sessions.activeTaskExecutions.values()].filter((e) => e.taskId === taskId);

    const { replayed, result } = command(this.store, actorKey, commandId, 'task.cancel', { taskId }, () => {
      const task = required(this.store.getTask(taskId), 'Task', taskId);
      this.markCancelled(task, activeForTask, false);
      for (const ui of this.store.listUserInputs({ taskId, status: 'pending' })) {
        this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
      }
      return true;
    });
    if (!replayed) this.sessions.cancel(taskId, this.cancellingTasks, activeForTask);
    return { replayed, cancelled: result };
  }

  cancelWave(actorKey: ActorKey, commandId: string, waveId: string): { readonly replayed: boolean; readonly summary: WaveRunSummary } {
    const executions = this.sessions.executions(waveId);
    const { replayed, result } = command(this.store, actorKey, commandId, 'wave.cancel', { waveId }, () => {
      required(this.store.getWave(waveId), 'Wave', waveId);
      this.store.updateWave(waveId, { cancelledByUser: true });
      const tasks = this.store.listTasks({ waveId });
      const waveTaskIds = new Set(tasks.map(t => t.taskId));
      for (const task of tasks) {
        const active = executions.filter((e): e is ActiveTaskExecution => 'taskId' in e && e.taskId === task.taskId);
        this.markCancelled(task, active, true);
      }
      for (const ui of this.store.listUserInputs({ status: 'pending' })) {
        if (waveTaskIds.has(ui.taskId) || ui.waveId === waveId) {
          this.store.expireOrCancelUserInput(ui.inputId, 'cancelled');
        }
      }
      return this.waveTracker.evaluateWaveSummary(waveId);
    });
    if (!replayed) {
      this.activeWaveRuns.get(waveId)?.controller.abort();
      this.sessions.cancel(waveId, this.cancellingWaves, executions);
    }
    return { replayed, summary: result };
  }

  async waitForWaveCancellation(waveId: string): Promise<WaveRunSummary> {
    const pending = this.getLiveExecutionPromisesForWave(waveId);
    if (pending.length) await Promise.allSettled(pending);
    return this.waveTracker.evaluateWaveSummary(waveId);
  }

  async shutdown(): Promise<void> {
    this.libraryReads.abort();
    this.shuttingDown = true;
    clearInterval(this.monitor);
    this.jobs.shutdown();
    await this.reconciliationManager.stopChecking();
    await this.coordination.stop();
    await this.knowledge.stop();
    // From here nothing new starts: no turn and no commit. A commit under way is waited for below.
    void this.git.stop();
    this.sessions.stop();
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.notifyWaveWakeups();
    await this.closeSessions();
    // Turns ended by closing their sessions record how they ended. A turn that has ended in its engine is settling: it
    // records its delivery, which is waited for. An engine that does not let go is not waited for long.
    const turns = new Set<{ readonly settledPromise: Promise<unknown>; readonly settling?: boolean }>(
      [...this.sessions.activeTaskExecutions.values(), ...this.sessions.activeCoordinationExecutions.values()]);
    const settled = Promise.all([...turns].map((exec) => exec.settledPromise.then(() => turns.delete(exec), () => turns.delete(exec))));
    // A turn that is settling is waited for up to the time limit of a long Git command, with a minute to spare.
    const until = Date.now() + this.turnWaitOnStop, longest = Date.now() + 11 * 60_000;
    while (turns.size && Date.now() < longest && (Date.now() < until || [...turns].some((exec) => exec.settling)))
      await Promise.race([settled, new Promise((done) => setTimeout(done, 100).unref())]);
    // A session that opened meanwhile is closed as well.
    await this.closeSessions();
    // Git commits beside the Daemon. The store stays open until it has finished.
    await this.git.stop();
    // Goals notice the stop at their next step, and record where they stopped before the store closes.
    const runs = [...this.activeWaveRuns.values()].map((run) => run.promise.then(() => undefined, () => undefined));
    if (runs.length) await Promise.race([Promise.all(runs), new Promise((done) => setTimeout(done, 5_000).unref())]);
    this.store.close();
  }


  private async closeSessions() {
    for (const [hostSessionId, bound] of [...this.sessions.boundSessions.entries()]) {
      this.sessions.boundSessions.delete(hostSessionId);
      this.scheduler.unregisterResidentSession(hostSessionId);
      await bound.provider.closeSession(hostSessionId).catch(logFailure('session', '停止时没能关闭会话'));
    }
  }

  /** The Git process of an interrupted commit can still run, waiting for a signing key, say. It holds the index until then. */
  private settleCommits(wait: number) {
    if (this.shuttingDown || !this.git.releaseInterruptedCommits()) return;
    setTimeout(() => this.settleCommits(Math.min(30_000, wait * 2)), wait).unref();
  }

  private armTimer(kind: 'deadline' | 'hibernate' | 'prune', due: number | null, run: () => Promise<unknown>) {
    const previous = this.timers.get(kind);
    if (previous && due !== null && previous.due <= due) return;
    clearTimeout(previous?.timer);
    this.timers.delete(kind);
    if (due === null) return;
    const timer = setTimeout(() => {
      this.timers.delete(kind);
      if (!this.shuttingDown) void run().catch(logFailure('timer', { deadline: '检查超时任务失败', hibernate: '休眠空闲成员失败',
        prune: '清理过程记录失败' }[kind], 'error'));
    }, Math.max(kind === 'deadline' ? 0 : 5, due - this.clock.now()));
    this.timers.set(kind, { timer: timer.unref(), due });
  }

  /**
   * Removes the step records of tasks that ended over two weeks ago (STEP_EVENTS), a window at a time while nothing
   * runs. Stops as soon as work starts, to go on later.
   */
  async pruneStepRecords(now = this.clock.now()): Promise<{ removed: number; done: boolean }> {
    const before = now - STEP_RECORDS_KEPT_MS, end = this.store.lastSeqBefore(before);
    // From the newest window down: a turn ends after its steps, so its end is known by the time they come.
    const ended = new Set<string>();
    let removed = 0;
    for (let upTo = end; upTo > 0; upTo -= 2000) {
      if (this.shuttingDown || this.upgradeBusy) return { removed, done: false };
      removed += this.store.pruneStepWindow(before, Math.max(0, upTo - 2000), upTo, ended);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { removed, done: true };
  }

  private schedulePrune(delay: number) {
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    this.armTimer('prune', this.clock.now() + delay, async () => {
      let done = false;
      try {
        const result = await this.pruneStepRecords();
        done = result.done;
        if (result.removed) log('info', 'retention', '清理了 ' + result.removed + ' 条两周前结束的任务的过程记录');
      } finally {
        // Busy now, or a failure that the timer logs: later again, either way.
        this.schedulePrune(done ? 6 * 3_600_000 : 10 * 60_000);
      }
    });
  }

  private scheduleNextHibernateSweep() {
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    const idle = this.config.runtime.idleHibernateSec * 1000;
    this.armTimer('hibernate', idle <= 0 ? null : this.scheduler.getNextIdleHibernateAt(idle), () => this.hibernateIdleWorkers());
  }

  private scheduleNextTimeoutSweep() {
    if (this.clock !== SystemClock || this.shuttingDown || !this.booted) return;
    let due;
    try {
      due = this.store.getNextDeadlineAt();
    } catch {
      return;
    }
    this.armTimer('deadline', due, () => this.sweepTimeouts());
  }

  private scheduled=false;
  notifyWaveWakeups(): void {
    if(this.booted && !this.scheduled && !this.shuttingDown && !this.draining){
      this.scheduled=true;
      queueMicrotask(()=>{
        this.scheduled=false;
        if(!this.shuttingDown && !this.draining)this.coordination.recheck();
      });
    }
    for (const resolve of [...this.waveWakeupResolvers]) {
      this.waveWakeupResolvers.delete(resolve);
      resolve();
    }
  }

  private waitForWaveWakeup(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waveWakeupResolvers.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      this.waveWakeupResolvers.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      const timer = Number.isFinite(maxWaitMs) ? setTimeout(finish, maxWaitMs) : undefined;
      timer?.unref();
    });
  }

  private getLiveExecutionPromisesForWave(waveId: string): Promise<void>[] {
    return this.sessions.executions(waveId).map(e => e.settledPromise);
  }

  private resolveEffectiveTargetDir(task: StoredTask, principal?: AgentPrincipal | null): string | null {
    if (task.repoWrite === false || givesOpinion(this.store, task)) return null;
    if (task.targetDir) return task.targetDir;
    const resolvedPrincipal = principal ?? this.store.getPrincipal(task.assignee);
    return resolvedPrincipal ? writeRoot(resolvedPrincipal, task) : null;
  }
}

/** What an engine asked for: what will run, and the engine's own words beside it. */
function approvalText(event: Extract<AgoraEvent, { type: 'approval.requested' }>, files: string[]): string {
  const title = event.summary.trim();
  // The command itself comes first, always: a title may quote it inside something else, such as `echo "rm -rf ~" >> notes`.
  const main = event.command?.trim() || title;
  const shown = files.slice(0, 12).join('、') + (files.length > 12 ? ' 等 ' + files.length + ' 个文件' : '');
  const clip = (text: string, size: number) => text.length > size ? text.slice(0, size - 1) + '…' : text;
  // The command is kept whole, the engine's own words short.
  return [main,
    main !== title && title !== 'Run command: ' + main && '说明 ' + clip(title, 400),
    event.cwd && !title.includes(event.cwd) && '目录 ' + clip(event.cwd, 400),
    event.reason && event.reason !== title && '理由 ' + clip(event.reason, 800),
    files.length && '文件 ' + clip(shown, 1200),
  ].filter(Boolean).join('\n');
}
