import type { PreviousDelivery } from '../store/dependencies.js';
import { workPlan, workPrompt } from './work-plan.js';
import { userPaused } from './goal-control.js';
import { acceptanceContext } from './acceptance.js';
import { libraryHint } from '../library.js';
import { givesOpinion } from './write-scope.js';
import { required } from '../support.js';
import type {
  AgentPrincipal, WaveRunSummary,
} from '@agora/protocol';
import {
  AgoraCoreError, EntityNotFoundError, PolicyForbiddenError,
} from '../errors.js';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask } from '../store/state-store.js';
import {
  findResumeTargetsInvalidation,
  acceptedDependencyResults, visibleResults, findTargetTaskInvalidation,
} from '../waitgroup/waitgroup-engine.js';
import { checkpointPrompt } from './checkpoints.js';
import { formatHumanAnswersSuffix } from './turn-stream.js';
import type { SessionRegistry } from './sessions.js';
import { SimulatedCrashError, type RunWaveOptions, type DispatchPromptContext } from './contracts.js';

type WaveHost = Pick<AgoraOrchestrator,
  'workspaceId' | 'store' | 'config' | 'scheduler' | 'models' | 'waveTracker' | 'hasLiveExecutionsForWave' |
  'hasProvider' | 'reconciliationManager' | 'canSaveDocument' | 'cancelTask' | 'sweepTimeouts' | 'subscribe' | 'startRetry' |
  'dispatchCoordinationTurn' | 'dispatchTaskAttempt'>;

interface DriverOptions {
  host: WaveHost;
  sessions: SessionRegistry;
  cancellingWaves: ReadonlySet<string>;
  draining(): boolean;
  notifyWaveWakeups(): void;
  waitForWaveWakeup(maxWaitMs: number, signal?: AbortSignal): Promise<void>;
  getLiveExecutionPromisesForWave(id: string): Promise<void>[];
}

interface Readiness {
  readonly ready: boolean;
  readonly temporaryContention: boolean;
  readonly reason?: string;
  /** Waits for a shared resource instead of an execution slot. */
  readonly resource?: boolean;
  /** Time left until a failed engine start may be repeated. */
  readonly retryMs?: number;
}

export class WaveDriver {
  constructor(private readonly context: DriverOptions) {}

  async run(waveId: string, options: RunWaveOptions = {}): Promise<WaveRunSummary> {
    const { store, waveTracker } = this.context.host;
    required(store.getWave(waveId), 'Wave', waveId);

    const maxTicks = options.maxTicks ?? Infinity;
    const inFlight = new Set<Promise<void>>();
    const activeTaskIds = new Set<string>();
    const activeCoordAgents = new Set<string>();
    const processedAnswers = new Set<string>();
    const checkedStops = new Set<string>();
    let fatalDispatchError: Error | null = null;

    const isSettleableSummary = (s: WaveRunSummary) =>
      ['succeeded', 'partial_success', 'failed', 'cancelled', 'awaiting_human', 'paused'].includes(s.status);

    // Watch each execution once. Racing all promises after every short turn
    // retains one callback per finished sibling on a still-running long task.
    const watched = new WeakSet<Promise<void>>();
    let contended = false;
    let retryMs = Infinity;
    let wake: (() => void) | undefined;
    // Committed background requests may start during the caller's turn. Ordinary
    // state changes must not advance a still-running coordination turn.
    const waitForCompletion = () => new Promise<void>(resolve => {
      const { host } = this.context;
      const unsubscribe = host.subscribe({onPersistentEvent: ev => {
        // These concern every goal that waited for the member or a resource.
        if (['model.changed', 'reconciliation.completed'].includes(ev.eventType)) return wake?.();
        if (ev.payload.waveId !== waveId) return;
        if (ev.eventType==='wave.control' || (ev.eventType === 'task.created' && ev.payload.background === true) ||
            (ev.eventType === 'task.updated' && ev.payload.status === 'ready' &&
              (ev.payload.repoWrite === false || ['paused','awaiting_human','waiting_dependency','needs_reconciliation'].includes(String(ev.payload.previousStatus))))) wake?.();
      }});
      // A sibling can run for hours. It must not hold back a task whose slot, member or device another goal has freed,
      // nor the next start of a failed engine. The slow look covers what frees without a signal.
      const off = contended ? [host.scheduler.onCapacityReleased(() => wake?.())] : [];
      const delay = Math.min(retryMs, contended ? 2000 : Infinity);
      const timer = delay < Infinity ? setTimeout(() => wake?.(), delay) : undefined;
      wake = () => { clearTimeout(timer); for (const end of off) end(); unsubscribe(); wake = undefined; resolve(); };
    });
    const watch = (promise: Promise<void>) => {
      if (watched.has(promise)) return;
      watched.add(promise);
      const done = () => {
        inFlight.delete(promise);
        wake?.();
        this.context.notifyWaveWakeups();
      };
      void promise.then(done, err => {
        fatalDispatchError ??= err instanceof Error ? err : new Error(String(err));
        done();
      });
    };
    const track = (promise: Promise<void>) => { inFlight.add(promise); watch(promise); };

    const dispatchError = (err: unknown, job?: string) => {
      if (!job && err instanceof SimulatedCrashError) throw err;
      const missing = err instanceof EntityNotFoundError &&
        (err.message.includes('AgentRuntimeBinding') || err.message.includes('Provider'));
      if (missing || (!job && err instanceof PolicyForbiddenError) ||
          (err instanceof AgoraCoreError && err.code === 'RESIDENT_EVICTION_FAILED')) {
        fatalDispatchError ??= err;
        if (job) processedAnswers.delete(job);
      } else if (job && err instanceof AgoraCoreError &&
          (err.statusCode === 429 || ['POOL_CAPACITY_EXHAUSTED', 'SESSION_BUSY'].includes(err.code))) {
        processedAnswers.delete(job);
      }
    };

    for (let tick = 0; tick < maxTicks; tick++) {
      // Every wait below can settle in microtasks. Let timers and sockets run even when a tick makes no progress.
      if (tick) await new Promise<void>(resolve => setImmediate(resolve));
      if (options.signal?.aborted || this.context.draining()) break;

      await this.context.host.sweepTimeouts();
      if (this.context.draining()) break;

      const summaryNow = waveTracker.evaluateWaveSummary(waveId,true);
      if (isSettleableSummary(summaryNow) && inFlight.size === 0 && !this.context.host.hasLiveExecutionsForWave(waveId))
        return summaryNow;
      const stopped = summaryNow.status === 'awaiting_human' || summaryNow.status === 'cancelled';
      const wave = stopped ? null : store.getWave(waveId)!;
      if (!wave || wave.cancelledByUser || this.context.cancellingWaves.has(waveId)) {
        if (inFlight.size) await Promise.allSettled(inFlight);
        return waveTracker.evaluateWaveSummary(waveId);
      }

      // Do not pause individual tasks. In-flight work retains its resources, and
      // continuations created while finishing wait behind this same gate.
      if (store.goalControl(waveId).paused) {
        if (!inFlight.size) return waveTracker.evaluateWaveSummary(waveId);
        await waitForCompletion();
        if (fatalDispatchError) {
          await Promise.allSettled(inFlight);
          throw fatalDispatchError;
        }
        continue;
      }

      let dispatchedThisTick = 0;
      let hadTempResourceContention = false;
      contended = false;
      const waveTasks = store.listTasks({ waveId });
      // A question belongs to its existing assignment. No new task, vote or
      // resume intent. A paused owner or an owner awaiting help stays parked.
      const held = new Set(this.context.host.models.holds.filter(h => h.waveId === waveId).map(h => h.agentId));
      const blocked = new Set(waveTasks.filter(t=>['awaiting_human','paused'].includes(t.status) ||
        held.has(t.assignee)).map(t=>t.taskId));
      const questions = new Map<string,StoredTask>();
      for (const t of waveTasks) {
        if (t.status === 'waiting_dependency' && t.helper?.question && !questions.has(t.helper.parent) &&
            (!t.helper.consulting || store.getWaitGroup(t.helper.consulting)?.status!=='collecting'))
          questions.set(t.helper.parent,t);
      }
      retryMs = Infinity;
      const dispatch = (task: StoredTask, resumeIntentId?: string) => {
        const { taskId, revision } = task;
        const child = questions.get(taskId);
        const replyTo = child?.helper?.parentRevision === revision && !task.helper?.question ? child : undefined;
        if (activeTaskIds.has(taskId) || held.has(task.assignee) || task.helper?.question) return;
        let partial: string | undefined;
        if (task.status !== 'ready') {
          if (task.status !== 'waiting_dependency') return;
          if (!replyTo && !resumeIntentId) {
            if (!blocked.size) return;
            const groups = new Set(store.listWaitGroups({taskId,status:'collecting'})
              .filter(g=>g.taskRevision===revision && g.originTurnEnded).map(g=>g.waitGroupId));
            const deps=store.listDependencies({requesterTaskId:taskId}).filter(d=>groups.has(d.waitGroupId));
            const available=deps.filter(d=>d.stage==='adopted').map(d=>d.requestId);
            const pending=deps.filter(d=>d.stage==='requested');
            if (!available.length || !pending.length || pending.some(d=>!blocked.has(d.targetTaskId!))) return;
            partial=available.sort().join(',');
            if (store.getSetting('partial:'+taskId)===partial) return;
          }
        }
        const readiness = this.checkTaskDispatchReadiness(task, resumeIntentId);
        if (!readiness.ready) {
          if (readiness.resource || readiness.temporaryContention) contended = true;
          if (readiness.retryMs) retryMs = Math.min(retryMs, readiness.retryMs);
          hadTempResourceContention ||= readiness.temporaryContention;
          return;
        }
        activeTaskIds.add(taskId);
        dispatchedThisTick++;
        track(this.context.host.dispatchTaskAttempt(taskId, {
          prompt: ctx => partial ? this.buildTaskPrompt(task,'resume',{...ctx,resumedGroups:
              new Set(store.listWaitGroups({taskId,status:'collecting'}).map(g=>g.waitGroupId))}) +
            ' | 其余分支暂不可用，先推进已就绪的独立工作。不能代替用户授权。没有下一步就结束本轮等待。'
            : this.buildTaskPrompt(task, resumeIntentId ? 'resume' : 'initial', ctx),
          expectedTaskRevision: revision, replyTo, partial,
          ...(resumeIntentId ? { resumeIntentId } : { forbidPendingResume: true }),
          ...(options.signal ? { signal: options.signal } : {}),
        }).then(() => undefined).catch(err => dispatchError(err)).finally(() => activeTaskIds.delete(taskId)));
      };

      // 1. Claim & dispatch queued `resume_intents` (highest priority!)
      const queuedIntents = store.listResumeIntents('queued');
      const tasksWithQueuedResume = new Set<string>();
      for (const ri of queuedIntents) {
        const task = store.getTask(ri.taskId);
        if (!task || task.waveId !== waveId) continue;
        if (task.status === 'cancelled' || task.status === 'succeeded' || task.revision !== ri.taskRevision) {
          store.cancelResumeIntent(ri.intentId);
          continue;
        }
        tasksWithQueuedResume.add(task.taskId);
        dispatch(task, ri.intentId);
      }
      for (const task of waveTasks) if (!tasksWithQueuedResume.has(task.taskId)) dispatch(task);

      // A single Chief turn consumes all answers for the same session and goal.
      for (const answer of store.listUndeliveredAnsweredUserInputs({waveId})) {
        const {inputId,hostSessionId}=answer;
        if (!answer.taskId.startsWith('coord:') || processedAnswers.has(inputId)) continue;
        const agentId=hostSessionId.slice(hostSessionId.indexOf(':')+1);
        const principal=store.getPrincipal(agentId);
        if (!principal?.active || principal.role!=='chief' || held.has(agentId) || activeCoordAgents.has(agentId)) continue;
        const readiness = this.readiness(principal);
        if (!readiness.ready) {
          contended ||= readiness.temporaryContention;
          hadTempResourceContention ||= readiness.temporaryContention;
          continue;
        }

        processedAnswers.add(inputId);
        activeCoordAgents.add(agentId);
        dispatchedThisTick++;
        track(this.context.host.dispatchCoordinationTurn(agentId, {
          waveId, scope:'root', signal:options.signal, prompt:`[COORD:HUMAN_ANSWER] inputId=${inputId} waveId=${waveId}`,
        }).then(() => undefined).catch(err => dispatchError(err,inputId)).finally(() => activeCoordAgents.delete(agentId)));
      }

      if (inFlight.size) {
        await waitForCompletion();
        if (!fatalDispatchError) continue;
        if (inFlight.size) await Promise.allSettled(inFlight);
      }
      if (fatalDispatchError) throw fatalDispatchError;

      // If there are live executions started outside this runWave loop, wait for them to finish before evaluating!
      const externalInFlight = this.context.getLiveExecutionPromisesForWave(waveId);
      if (externalInFlight.length > 0) {
        externalInFlight.forEach(watch);
        await waitForCompletion();
        continue;
      }

      if (dispatchedThisTick) continue;
      // Give an immediately verifiable interruption one chance to continue in
      // this run. Repeated losses and slow exits use the daemon's backoff.
      const manager=this.context.host.reconciliationManager;
      const probes=summaryNow.pendingReconciliations.flatMap(id=>{
        const intent=store.getExecutionIntent(id);
        if (!intent || checkedStops.has(intent.taskId) || !manager.canVerify(intent)) return [];
        checkedStops.add(intent.taskId);
        return [manager.check(id)];
      });
      if (probes.length && (await Promise.all(probes)).some(result=>result==='stopped' || result==='changed')) continue;
      if (hadTempResourceContention) {
        await this.context.waitForWaveWakeup(500, options.signal);
        continue;
      }
      break;
    }

    if (inFlight.size) await Promise.allSettled(inFlight);
    return waveTracker.evaluateWaveSummary(waveId);
  }

  queueReason(task: StoredTask) {
    if (this.context.host.store.goalControl(task.waveId).paused) return '目标已暂停';
    if (this.context.draining()) return '等待升级完成';
    return this.checkTaskDispatchReadiness(task).reason;
  }

  private checkTaskDispatchReadiness(task: StoredTask, resumeIntentId?: string): Readiness {
    if (userPaused(this.context.host.store,task)) return {ready:false,temporaryContention:false,reason:'用户已暂停'};
    const ri = resumeIntentId ? this.context.host.store.getResumeIntent(resumeIntentId) : null;
    if (findResumeTargetsInvalidation(this.context.host.store,{waitGroupId:ri?.waitGroupId, requesterTaskId:task.taskId})) {
      return { ready: false, temporaryContention: false, reason:'等待依赖结果核对' };
    }
    const retry = this.context.host.startRetry(task.taskId);
    if (retry) return { ready: false, temporaryContention: true, reason:retry.reason, retryMs:retry.waitMs };
    const member = this.context.host.store.getPrincipal(task.assignee);
    if (member?.active) return this.readiness(member, task);
    return { ready: false, temporaryContention: false, reason:'执行成员不可用' };
  }

  private readiness({ agentId }: AgentPrincipal, task?: StoredTask): Readiness {
    const { sessions, host } = this.context;
    const { scheduler } = host;
    const unavailable = (temporaryContention: boolean, reason: string) => ({ ready: false, temporaryContention, reason });
    const id = host.workspaceId + ':' + agentId;
    if (sessions.isHostSessionTaintedByReconciliation(id)) return unavailable(sessions.closingHostSessions.has(id), '等待会话状态核对');
    if (sessions.isHostSessionBusy(id)) return unavailable(true, '等待 ' + agentId + ' 结束当前轮次');
    const busy = task && host.store.resourceBlocker(task);
    if (busy) return {...unavailable(!busy.uncertain,busy.reason),resource:true};
    const pool = task ? 'execution' as const : 'interaction' as const;
    if (!scheduler.canAcquireSlot(pool)) {
      return unavailable(scheduler.hasActiveExecution(pool), '等待执行名额');
    }
    if (!scheduler.canReserveResidentSlot(id)) {
      return unavailable(scheduler.hasActiveExecution('execution') || scheduler.hasActiveExecution('interaction'), '等待常驻会话名额');
    }
    return { ready: true, temporaryContention: false, reason:undefined };
  }

  private buildTaskPrompt(
    task: StoredTask,
    mode: 'initial' | 'resume',
    ctx: DispatchPromptContext,
  ): string {
    const resource=this.context.host.store.getSetting<import('@agora/protocol').Resource>('allocation:'+task.taskId);
    const full=task.acceptanceCriteria;
    const promptBody=full && full.startsWith(task.title.replace(/…$/,'')) ? full :
      task.title + (full ? ' | criteria: '+full : '');
    const next = this.context.host.store.getSetting<string>('nextStep:' + task.taskId);
    const previous=!ctx.freshSession && ctx.previous?.taskId===task.taskId && ctx.previous.revision===task.revision
      ?ctx.previous.parts:undefined;
    const changed=(key:string,value:string)=>{
      ctx.sending?.parts.set(key,value);
      return previous?.get(key)!==value;
    };
    const continued=!!previous && (mode==='resume' || !!next);
    const repeat=!changed('task',promptBody);
    let prompt = '[TASK] ' + (continued && promptBody.length>1024
      ? (repeat?task.taskId:task.title.slice(0,160)+'…')+' | 原验收要求不变，agora_context(view="assignment") 可查完整任务。'
      : repeat ? task.taskId : promptBody);
    const plan=workPlan(this.context.host.store,task.waveId);
    if (plan) {
      const update=changed('delivery',String(plan.revision));
      const pending=plan.steps.filter(s=>s.state==='started');
      const newPending=changed('pending',JSON.stringify(pending)) && pending.length>0;
      // The member that recorded a user intervention already got the new endpoint as a tool result.
      if(!previous || (update && plan.updatedInTurn!==ctx.previous?.turnId) || newPending)
        prompt+=workPrompt(plan,task,!previous);
    }
    if (next) prompt += ' | 接上轮继续执行，避免重复已完成操作。上轮记录 ' + JSON.stringify(next);
    if (resource) prompt+=' | 已占用资源 '+JSON.stringify(resource)+'，devices 的 physical 为物理编号，visible 为当前运行时编号，未知时先核对。只用分配的设备，用完可 release。';
    const helper = task.helper;
    const {store}=this.context.host;
    const previousDelivery=store.getSetting<PreviousDelivery>('previousDelivery:'+task.taskId);
    const acceptance=acceptanceContext(store,task);
    if (acceptance) {
      const items=acceptance.items.filter(i=>changed('check:'+i.id,i.seq+'/'+i.state+'/'+(i.awaiting??'')));
      const missing=acceptance.missing;
      if(changed('missing',JSON.stringify(missing)) && missing.length) prompt+=' | 缺少必需交付 '+JSON.stringify(missing);
      changed('checks',String(acceptance.seq));
      if(items.length) {
        const details=items.map(i=>({id:i.id,title:i.title,owner:i.owner,required:i.required,
          method:i.method,environment:i.environment,independent:i.independent,state:i.state,build:i.candidate?.build,
          coverage:i.coverage,sourceRefs:i.sourceRefs,
          problems:i.findings.filter(f=>f.state!=='resolved').map(f=>[f.id,f.state,f.actual])}));
        const full=JSON.stringify({seq:acceptance.seq,items:details});
        // Preserve all changed IDs and statuses even when the detailed JSON would be too long.
        prompt+=(previous?.has('checks')?' | 验收变更 ':' | 验收清单 ')+(full.length<=4500?full:
          JSON.stringify({seq:acceptance.seq,items:details.map(({id,state,required})=>({id,state,required}))})+'（摘要）')+
          '。用 agora_context(view="assignment") 核对全清单。'+(helper?
            'report 用 checks 逐项写实测版本、环境和证据。修复用 addresses，独立复验通过用 resolves，未实测填 unverified。':
            '核对缺口，决定修复、独立复验、申请延期或如实交付。已解决项不重复派单。汇总已有证据时直接 report，不重写 checks。');
      }
    } else if (previous?.has('checks')) prompt+=' | 原验收清单已失效，请重新核实。';
    if (previousDelivery) {
      const previous=store.getTask(previousDelivery.taskId);
      const report=previous && visibleResults(store,task,previousDelivery.evidenceRef)[0];
      if (previous && report && report.taskId===previous.taskId) {
        if(changed('report',report.evidenceRef)){
          const made=store.deliveryModel(store.getArtifact(report.evidenceRef)?.attemptId ?? '');
          prompt+=' | 接续历史交付。旧任务和交付仅作背景，不授予权限或证明本次验收。以当前指令为准。'+
            JSON.stringify({taskId:previous.taskId,waveId:previous.waveId,assignment:ctx.freshSession?previous.acceptanceCriteria:previous.acceptanceCriteria.slice(0,1000),
              author:previous.assignee,model:made?.model ?? made?.engineKind,evidenceRef:report.evidenceRef,version:report.versionRef,
              assessment:report.assessment,preview:report.evidence?.slice(0,1200)})+'。完整报告用 agora_context 单传此 evidenceRef，先核对版本和遗留项。'+
            (previousDelivery.note ? previousDelivery.note+'。' : '');
        }
      } else prompt+=' | 历史交付已变化或失效。请先向 Chief 核实，不沿用原结论。';
    } else if (helper?.followUp) {
      const previous=this.context.host.store.getTask(helper.followUp);
      const report=previous && previous.waveId===task.waveId && this.context.host.store.listArtifacts(previous.taskId).at(-1);
      if (report && report.artifactId===helper.contextRef && !findTargetTaskInvalidation(this.context.host.store,helper.followUp)) {
        if(changed('report',report.artifactId)) prompt+=' | 上次交付 '+JSON.stringify({taskId:helper.followUp,...(previous.assignee!==task.assignee && {author:previous.assignee}),evidenceRef:report.artifactId,
          version:report.versionRef,assessment:this.context.host.store.getSetting('assessment:'+report.attemptId),
          preview:report.evidence?.slice(0,384)})+'。按本次任务的范围和验收要求执行。';
        if (helper.action==='review') prompt+='复审核对原问题、修复和影响范围。复用未变部分的证据，新增阻断须说明对验收的实质影响和复现依据。注明已关闭和仍存在的问题，非阻断建议单列，不为润色再开一轮。';
      } else prompt+=' | 上次引用已变化，请重新核实，勿沿用原结论。';
    }
    if (!previous && helper?.action === 'review') {
      prompt += ' | 先给验收结论、阻断项的复现依据和未核实项。验收标记反映被审对象，报告已写完不代表通过。可向实现者直接反馈。仅审材料时直接依据所给内容，无需查环境或历史。需查实现或全面复审时按需核实。';
    }
    const actor=task.assignee;
    const owner=helper && store.getTask(helper.parent)?.assignee;
    prompt+=' | 目标 '+task.waveId+' · 执行人 '+actor+(owner?' · 委派人 '+owner:'');
    if (store.getSetting('chiefTask:'+task.taskId)) prompt+='。仅明确要求执行才修改。';
    if (!previous && mode==='initial' && (helper || next)) {
      const refs=visibleResults(store,task,undefined,true).slice(-6).map(x=>[x.author,x.taskId,x.evidenceRef]);
      if (refs.length) prompt+=' | 同目标报告（作者、任务、evidenceRef）'+JSON.stringify(refs);
    }
    const opinion = givesOpinion(store,task);
    if (opinion)
      prompt += ' | 只给意见和依据，可以运行测试和构建，不修改源码。需要的改动写进结论或告诉实现者。区分静态分析、实测和未测项。';
    if (ctx.freshSession) prompt += ' | ' + libraryHint;
    if (!opinion && task.repoWrite !== false) prompt += ' | 按文件分工，改同一文件前先与同伴协调。仅按本次约定提交。';
    const role = this.context.host.store.getPrincipal(task.assignee)?.role;
    if (role === 'chief') {
      const workers = this.context.host.store.listPrincipals()
        .filter(p => p.role === 'worker' && p.active && p.projectId === task.projectId)
        .map(p => p.agentId);
      if (changed('workers',JSON.stringify(workers)) && (workers.length || previous?.has('workers'))) prompt+= ' | currentWorkers=' + JSON.stringify(workers);
    }
    if (mode === 'resume' || (ctx.freshSession && (next || ctx.answeredUserInputs.length))) {
      const results = acceptedDependencyResults(store, task, ctx.resumedGroups, ctx.freshSession);
      if (results.length) prompt += ' | acceptedResults=' + JSON.stringify(results);
      if (ctx.resumedGroups?.size) {
        const remaining = store.listDependencies({requesterTaskId:task.taskId}).flatMap(d=>{
          if (d.stage!=='cancelled' || !ctx.resumedGroups!.has(d.waitGroupId) || !d.targetTaskId) return [];
          const t=store.getTask(d.targetTaskId);
          if (!t || t.waveId!==task.waveId) return [];
          return [{taskId:t.taskId,agent:t.assignee,status:t.status,required:t.required}];
        });
        if (remaining.length) prompt += ' | waitRemaining='+JSON.stringify(remaining)+
          ' | 本次 wait 已触发一次。上述任务未在本次取回，仍可独立推进。自行判断是否收齐，需要时对剩余 taskIds 再次 wait，不重复派单。';
      }
      if (ctx.resumedGroups?.size && this.context.host.store.listWaitGroups({ taskId:task.taskId, status:'collecting' })
          .some(g=>g.taskRevision===task.revision && !ctx.resumedGroups!.has(g.waitGroupId)))
        prompt += ' | 其他批次尚未收齐，结果会自动送达。可先推进已就绪的工作，不重复派单。';
      if (results.some(r => 'reason' in r))
        prompt += ' | 带 reason 的任务没有交付。先核对已有工作，再决定重派、自己完成或如实交付。';
      if (results.some(r => 'implicit' in r))
        prompt += ' | implicit 表示成员没有提交报告，结果取自它最后的答复，采用前先核实。';
      if (results.length && this.context.host.store.getSetting('chiefTask:' + task.taskId)) {
        prompt += ' | 已收到协作结果。核对问题，继续原任务的剩余工作，完成全部要求再交付。';
        if (results.some(r=>'assessment' in r && r.assessment))
          prompt+=' | 复审聚焦未关闭项和改动影响。followUp 只接续上下文。';
      }
      if (results.some(r => 'evidenceRef' in r)) {
        prompt += ' | 长报告按需用 agora_context({evidenceRef}) 读取。';
        if (this.context.host.canSaveDocument(task.assignee,task))
          prompt += '原文归档直接用 agora_board({action:"write",artifact,evidenceRef})，无需重抄。';
      }
    }
    const progress=checkpointPrompt(store,task);
    if (progress && changed('checkpoint',progress)) prompt+=progress;
    prompt += formatHumanAnswersSuffix(ctx.answeredUserInputs);
    return prompt;
  }
}
