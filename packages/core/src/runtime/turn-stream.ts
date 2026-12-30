import { logFailure, type Assessment, type ToolActivity } from '@agora/protocol';
import { parseReport, ReportDeltas } from '../report-protocol.js';
import { modelFailure, type Refusal } from '../org/models.js';
import { engineLabel } from '../org/runtime.js';
import { recordProgress, operation, toolLabel, failureCategory, gitStage } from './progress.js';
import type {
  AgentPrincipal, AgoraEvent, PersistentWorkspaceEvent, TransientStreamDelta, UserInputRecord,
} from '@agora/protocol';
import type { Clock } from '../clock.js';
import { TurnScheduler } from '../scheduler/turn-scheduler.js';
import { WorkspaceStateStore } from '../store/state-store.js';
import type { BoundSessionRecord } from './sessions.js';
import type { UserInputs } from './user-inputs.js';

export interface OrchestratorSubscriber {
  readonly onPersistentEvent?: (event: PersistentWorkspaceEvent) => void;
  readonly onTransientDelta?: (delta: TransientStreamDelta) => void;
}

export function formatHumanAnswersSuffix(inputs: readonly UserInputRecord[]): string {
  if (inputs.length === 0) return '';
  const payload = inputs.map((u) => ({
    inputId: u.inputId,
    questions: u.questions,
    answers: u.answers ?? {},
  }));
  return ` | human_answers: ${JSON.stringify(payload)}`;
}

interface TurnServices {
  readonly store: WorkspaceStateStore;
  readonly clock: Clock;
  readonly scheduler: TurnScheduler;
  readonly userInputs: UserInputs;
}

export { completionLine } from '../report-protocol.js';

interface Turn {
  principal: AgentPrincipal;
  bound: BoundSessionRecord;
  turnId: string;
  attemptId: string;
  waveId?: string;
  startedAt: number;
  task?: { taskId: string; pool: 'execution' | 'interaction'; review: boolean };
  waitForJob?:()=>Promise<import('./jobs.js').Job|undefined>;
  /** Whether the user asked for this turn to stop. */
  cancelRequested(): boolean;
}

export function cancelled(hostSessionId: string, turnId: string, clock: Clock): AgoraEvent {
  return { type: 'turn.cancelled', hostSessionId, turnId, reason: 'cancelled_before_dispatch',
    cancelRequested: true, executionOutcomeUnknown: false, timestamp: clock.now() };
}

// Only adapter-generated notices are safe to surface in history and on Remote.
// RPC exceptions and subprocess stderr can contain credentials or local paths.
export function turnFailure(event: AgoraEvent) {
  if (event.type !== 'turn.failed') return;
  if (event.code==='JOB_OUTCOME_UNKNOWN') return '未收到作业停止依据，请先核对本地进程组或远端作业。';
  if (event.code==='AGY_STEER_STALLED') return 'AGY 插话后长时间没有进展，结果未知。请在执行面板核对旧执行和插话送达情况。';
  if (event.code==='AGY_OUTPUT_CLOSED' || event.code==='AGY_PROCESS_EXITED') return 'AGY 连接已断开，未收到终态。请在执行面板核对。';
  if (event.executionOutcomeUnknown) return;
  if (event.code === 'CODEX_CYBER_POLICY') return 'Codex 因内容安全策略中止本轮（cyber_policy）。可为该成员换引擎后重试。';
  if (event.code === 'CODEX_CONTEXT_FULL') return 'Codex 的会话内容超出模型上限，本轮未完成。请缩小任务范围，或拆成几个任务后重新提交。';
  if (event.code === 'CODEX_BUSY') return 'Codex 服务繁忙，本轮未完成。请稍后继续。';
  if (event.code === 'CODEX_LOGIN') return 'Codex 登录已失效，本轮未完成。请在本机运行 codex login 后继续。';
  if (event.code === 'CODEX_TURN_FAILED') return 'Codex 执行失败，未获得最终交付。';
  if (event.code === 'CODEX_TURN_START_REJECTED') return 'Codex 拒绝启动本轮，未执行任务。';
  if (event.code === 'AGY_INVALID_ARGUMENT' || event.code === 'AGY_INCOMPLETE') return event.message;
  // The Claude adapter words these itself, without text from the API or the engine's error output.
  if (['CLAUDE_LOGIN', 'CLAUDE_QUOTA', 'CLAUDE_MODEL_UNAVAILABLE', 'CLAUDE_BUSY', 'CLAUDE_INCOMPLETE', 'CLAUDE_TURN_FAILED',
    'CLAUDE_TURN_START_REJECTED'].includes(event.code)) return event.message;
}

export function turnRecord(bound: BoundSessionRecord, turnId: string, workspaceId: string, startedAt: number) {
  const { connectionInstanceId, connectionGeneration, nativeSessionId } = bound.openResult;
  return { turnId, workspaceId, hostSessionId: bound.hostSessionId, connectionInstanceId,
    connectionGeneration, nativeSessionId, startedAt };
}

// Both execution pools share event handling. The caller owns the transaction
// that commits the terminal record together with its task or coordination side effects.
export async function consumeTurn(services: TurnServices, stream: AsyncIterable<AgoraEvent>, turn: Turn,
  subscribers: Set<OrchestratorSubscriber>,
  approve: (event: Extract<AgoraEvent, { type: 'approval.requested' }>, files: string[], execution: Record<string, unknown>) => Promise<void>) {
  const { store, scheduler, userInputs, clock } = services;
  const { task, turnId, principal, attemptId, bound, startedAt } = turn;
  const { agentId, role } = principal;
  const { hostSessionId, provider } = bound;
  const { workspaceId, daemonEpoch } = store;
  const record = turnRecord(bound, turnId, workspaceId, startedAt);
  const ids = task ? { taskId: task.taskId, attemptId } : {};
  const context = { ...ids, turnId, agentId };
  const execution = task ? { ...context, pool: task.pool } : context;
  let terminal: AgoraEvent | undefined;
  let lastMessage: string | undefined;
  let deltas: ReportDeltas | undefined;
  let confirmed = false;
  let usedTools = false;
  let assessment: Assessment[] | undefined;
  let localPassed = false;
  function reply(raw: string) {
    if (!task) return raw;
    const report = parseReport(raw, task.taskId, task.review);
    confirmed = report.confirmed;
    assessment = report.assessment;
    localPassed = !!report.localPassed;
    return report.text;
  }
  const tools = new Map<string,ToolActivity['running'][number] & {operation:string}>();
  let lastTool:ToolActivity['last'];
  let lastCommand:ToolActivity['last'];
  function toolActivity():ToolActivity {
    const running:ToolActivity['running']=[];
    for(const {operation:_,...item} of tools.values()){
      running.push(item);
      if(running.length===4) break;
    }
    return {count:tools.size,running,last:lastTool};
  }
  // Files of each change, by its tool call. Codex names them when the change starts, not when it asks.
  const changed = new Map<string,string[]>();
  // A background call may span many shorter calls and messages in the same turn.
  function withPendingTools(label: string, completed?: string) {
    if (!tools.size) return label;
    const remaining = tools.size === 1 ? tools.values().next().value?.operation : undefined;
    return label + ' · ' + (remaining && remaining !== completed
      ? remaining + '中' : `另有 ${tools.size} 项进行中`);
  }
  let summary: string | undefined;
  let lastMessageAt:number|undefined, completedTools=0;
  function progress(phase:string, at:number) {
    if (task) store.activity.set(task.taskId,{phase,at,since:startedAt,summary,lastMessageAt,completedTools,
      ...(tools.size || lastTool ? {tools:toolActivity()} : {})});
  }
  for await (const ev of stream) {
    if (ev.type === 'tool.started' || ev.type === 'tool.completed' || ev.type === 'tool.progress' ||
        ev.type === 'approval.requested' || ev.type === 'user_input.requested') usedTools = true;
    // A separate final message can supply a missing terminal body, but prose
    // preceding another tool call or a new message is only progress.
    if (ev.type === 'tool.started' || ev.type === 'tool.completed' || ev.type === 'message.delta') {
      lastMessage = undefined;
      if (ev.type !== 'message.delta') deltas = undefined;
      confirmed = false;
      localPassed = false;
      assessment=undefined;
    }
    if (ev.type==='tool.started' || ev.type==='tool.progress' || ev.type==='thinking.delta') {
      let changedActivity=ev.type==='tool.started';
      if (ev.type==='tool.started') tools.set(ev.toolCallId,{operation:operation(ev.toolName,ev.input),
        label:toolLabel(ev.toolName,ev.input),startedAt:ev.timestamp});
      if (ev.type==='tool.progress' && ev.outputDelta.length) {
        const tool=tools.get(ev.toolCallId);
        if(tool) {
          const oldStage=tool.stage;
          changedActivity=tool.outputAt===undefined;
          tool.outputAt=ev.timestamp;
          tool.stage=gitStage(tool.label,ev.outputDelta) ?? oldStage;
          changedActivity ||= tool.stage!==oldStage;
        }
      }
      if (ev.type==='tool.started' && ev.toolName==='file_change' && Array.isArray(ev.input) && changed.size<256)
        changed.set(ev.toolCallId,ev.input.map(c=>(c as {path?:unknown})?.path).filter((p):p is string=>typeof p==='string'));
      const phase=ev.type==='thinking.delta'?withPendingTools('思考中'):tools.get(ev.toolCallId)?.operation ?? '工具执行';
      const prior=task && store.activity.get(task.taskId);
      if (!changedActivity && prior?.phase===phase && ev.timestamp-prior.at<1000) continue;
      progress(phase,ev.timestamp);
      const delta={daemonEpoch,workspaceId,hostSessionId,turnId,phase,timestamp:ev.timestamp,
        deltaType:ev.type==='thinking.delta'?'thinking.delta' as const:'tool.progress' as const,delta:'',
        ...(ev.type!=='thinking.delta' && {toolCallId:ev.toolCallId,tools:toolActivity()})};
      for (const sub of subscribers) sub.onTransientDelta?.(delta);
    } else if (ev.type === 'message.delta') {
      const phase = withPendingTools('正在回复');
      progress(phase,ev.timestamp);
      const chunk = task ? (deltas ??= new ReportDeltas(task.taskId, task.review)).push(ev.delta) : ev.delta;
      if (!chunk) continue;
      const delta = {
        daemonEpoch, workspaceId, hostSessionId, turnId, deltaType: ev.type, timestamp: ev.timestamp,
        delta: chunk, ...(tools.size ? { phase } : {}),
      };
      for (const sub of subscribers) sub.onTransientDelta?.(task ? delta : { ...delta });
    } else if (ev.type === 'turn.started') {
      progress('执行中',ev.timestamp);
      store.upsertTurnRecord({ ...record, nativeTurnOrRpcId: ev.nativeTurnOrRpcId ?? null, terminalStatus: 'running', endedAt: null });
      store.appendEvent('turn.started', { ...execution, role, scheduler: scheduler.getStatusSnapshot(store) });
    } else if (ev.type === 'approval.requested') {
      // An engine that is gone cannot be answered. Its turn ends on its own.
      await approve(ev, approvalFiles(ev, changed), context).catch(logFailure('approval', '没能答复引擎的执行申请'));
    } else if (ev.type === 'user_input.requested') {
      if (bound.sessionProfile === 'report') {
        void provider.cancelTurn(hostSessionId, turnId).catch(logFailure('report', '终止补交时引擎没有回应'));
        continue;
      }
      userInputs.record({
        waveId: turn.waveId ?? null, taskId: task?.taskId ?? attemptId, attemptId, hostSessionId,
        nativeRef: ev.ref, isBlocking: ev.isBlocking, questions: ev.questions, timeoutMs: ev.autoResolutionMs ?? null,
      });
      // The answer goes to the next attempt.
      if (ev.isBlocking) void provider.cancelTurn(hostSessionId, turnId);
    } else if (ev.type === 'message.final') {
      deltas = undefined;
      lastMessage = reply(ev.text);
      if (lastMessage) {
        summary = lastMessage.slice(0,180);
        lastMessageAt=ev.timestamp;
        completedTools=0;
        progress(withPendingTools('已发言'),ev.timestamp);
        store.appendEvent('turn.message_final', { ...context, text: lastMessage });
      }
    } else if (ev.type === 'tool.completed') {
      const {toolCallId,exitCode}=ev;
      const status=ev.status==='ok' && exitCode!==undefined && exitCode!==0 ? 'error' : ev.status;
      const current=tools.get(toolCallId);
      const toolName=current?.operation ?? operation(ev.toolName);
      tools.delete(toolCallId);
      const diagnostic=typeof ev.output==='string' && ev.output.startsWith(ev.errorMessage??'') ?
        ev.output : ev.errorMessage ?? ev.output;
      const reason=status==='error'?failureCategory(diagnostic,exitCode,toolName):undefined;
      const durationMs=current ? Math.max(0,ev.timestamp-current.startedAt):undefined;
      const providerStatus=ev.providerStatus??ev.status;
      const label=current?.label??toolName;
      lastTool={label,status,providerStatus,exitCode,durationMs,reason,
        ...((current?.stage || gitStage(label,ev.output)) && {gitTransfer:true})};
      if (exitCode!==undefined) lastCommand=lastTool;
      const result=reason ?? (status === 'ok' ? '已返回' : status==='cancelled'?'已取消':'已结束');
      const phase = withPendingTools(toolName + ' · ' + result + (exitCode ? ' ('+exitCode+')':''), toolName);
      completedTools++;
      progress(phase,ev.timestamp);
      store.appendEvent('turn.tool_completed',{...context,toolCallId,toolName,status,providerStatus,exitCode,durationMs,
        phase,reason,completedTools,tools:toolActivity()});
    } else if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
      if ('finalText' in ev && ev.finalText?.trim()) {
        terminal = {...ev, finalText:reply(ev.finalText)};
      } else terminal = ev;
    }
  }
  const job=await turn.waitForJob?.();
  if(job) {
    usedTools=true;
    if (!job.external) confirmed=false;
    if (job.status!=='exited') terminal={type:'turn.failed',code:'JOB_OUTCOME_UNKNOWN',hostSessionId,turnId,
      message:'作业停止情况待核对',executionOutcomeUnknown:true,retriable:false,timestamp:clock.now()};
  }
  const finalEv = terminal ?? {
    type: 'turn.failed' as const, hostSessionId, turnId, code: 'STREAM_ENDED_WITHOUT_TERMINAL',
    message: (task ? 'Adapter event' : 'Coordination adapter') + ' stream ended without emitting a terminal event',
    retriable: false, executionOutcomeUnknown: true, timestamp: clock.now(),
  };
  // Closing an engine that ignored the user's cancellation is a confirmed stop. There is nothing left to reconcile.
  const stopped = finalEv.type === 'turn.cancelled' && finalEv.nativeStatus === 'process_terminated' && turn.cancelRequested();
  const outcomeUnknown = !stopped &&
    (finalEv.type === 'turn.failed' || finalEv.type === 'turn.cancelled') && finalEv.executionOutcomeUnknown === true;
  const issue = finalEv.type === 'turn.failed' && !outcomeUnknown ? modelFailure(finalEv) : undefined;
  // A delivery marker confirms receipt, not the verdict of an independent review.
  // Only an explicit negative heading can veto a positive label. Never infer a pass.
  if (confirmed && task && finalEv.type==='turn.completed') {
    const owner=store.getTask(task.taskId);
    const review=owner?.helper?.action==='review' || store.getSetting('consult:'+task.taskId);
    const first=(finalEv.finalText || lastMessage || '').trim().split('\n',1)[0]!.replace(/[*#\x60_]/g,'').trim();
    if (review && /^(?:(?:(?:评审|审查|复审|终审|验收|审核|签收)?结论|verdict)\s*[:：]\s*)?(?:FAIL(?:ED)?\b|不通过|未通过|不予通过|不予\s*PASS|拒绝通过)/i.test(first))
      assessment=[...new Set<Assessment>(['failed',...(assessment??[])])];
    // A text-only correction supplies no new proof. Never upgrade the original verdict.
    if (bound.sessionProfile==='report') {
      const original=store.getSetting<string>('reportDraft:'+task.taskId)??'';
      const negative=/(?:^|\n)\s*(?:[\s#*]*(?:结论|验收|复审|verdict)\s*[:：]?\s*)?(?:未通过|失败|不通过|FAIL(?:ED)?\b)/i.test(original);
      assessment=[...new Set<Assessment>([...(assessment??[]).filter(a=>a!=='passed'),negative?'failed':'unverified'])];
      localPassed=false;
    }
    if (assessment?.some(v=>v!=='passed')) assessment=assessment.filter(v=>v!=='passed');
  }
  function persist(refusal?: Refusal) {
    if (task) {
      store.activity.delete(task.taskId);
      if (attemptId && !outcomeUnknown && finalEv.type==='turn.completed') {
        const {engineKind,model,effort}=bound.binding;
        store.setSetting('attemptModel:'+attemptId,{engineKind,model,effort});
      }
      if (lastCommand) store.setSetting('lastCommand:'+task.taskId,lastCommand);
    }
    if (outcomeUnknown) store.markInboxLeasesUnknown(turnId,'Turn finished with executionOutcomeUnknown');
    else if (finalEv.type==='turn.completed') store.confirmInboxLeases(turnId);
    else if (issue || refusal?.switched) store.releaseInboxLeasesForTurn(turnId);
    else store.markInboxLeasesUnknown(turnId,'Turn terminated without confirmed completion ('+finalEv.type+')');

    recordProgress(store, task?.taskId, bound.binding.engineKind, clock.now() - startedAt,
      'usage' in finalEv ? finalEv.usage : undefined, bound.openResult.confirmedModel ?? bound.binding.model);
    const terminalStatus = outcomeUnknown ? 'unknown' : finalEv.type === 'turn.completed' ? 'completed'
      : finalEv.type === 'turn.cancelled' ? 'cancelled' : 'failed';
    store.upsertTurnRecord({ ...record, terminalStatus, endedAt: clock.now(),
      ...('usage' in finalEv && finalEv.usage ? { usage: finalEv.usage } : {}) });
    // The owner of the task and the user learn from this alone that a different engine was at work.
    const failure = refusal?.message ?? turnFailure(finalEv);
    const turnError = task && bound.binding.standIn && finalEv.type === 'turn.failed' && !outcomeUnknown
      ? 'Codex 因 cyber_policy 中止后，由 ' + engineLabel(bound.binding) + ' 接手，本轮仍未完成。' + (failure ?? '') : failure;
    if (finalEv.type === 'turn.failed' && finalEv.code === 'AGY_INVALID_ARGUMENT' && !outcomeUnknown) {
      // Never resume a rejected provider context, even after a daemon restart.
      store.clearSessionCheckpoint(hostSessionId, record.nativeSessionId);
    }
    if (task && turnError) store.setSetting('turnError:' + task.taskId, turnError);
    store.appendEvent('turn.terminal', { ...execution, terminalType: finalEv.type, ...(turnError && { turnError }),
      ...(lastMessage && 'finalText' in finalEv && lastMessage === finalEv.finalText ? { mirrorsMessage: true } : {}),
      finalText: 'finalText' in finalEv ? finalEv.finalText ?? '' : '', outcomeUnknown });
  }
  return { finalEv, outcomeUnknown, issue, persist, lastMessage, confirmed, assessment, localPassed, usedTools, lastTool, job };
}

/** The files that an approval would change, as far as the engine names them. */
function approvalFiles(ev: Extract<AgoraEvent, { type: 'approval.requested' }>, changed: Map<string, string[]>): string[] {
  const raw = ev.rawParams as { itemId?: unknown; fileChanges?: unknown; toolCall?: { locations?: unknown } } | undefined;
  const item = typeof raw?.itemId === 'string' ? changed.get(raw.itemId) ?? [] : [];
  const locations = Array.isArray(raw?.toolCall?.locations) ? raw.toolCall.locations.map(l => (l as { path?: unknown })?.path) : [];
  const legacy = raw?.fileChanges && typeof raw.fileChanges === 'object' ? Object.keys(raw.fileChanges) : [];
  return [...new Set([...item, ...locations, ...legacy].filter((p): p is string => typeof p === 'string' && !!p))];
}
