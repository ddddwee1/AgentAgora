import type { ActorKey, WaveControl } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, StoredWave, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, deny, required } from '../support.js';

/** The user paused this task. The pause outlives an execution whose end is unknown, and the restart after it. */
export function userPaused(store: WorkspaceStateStore, task: StoredTask) {
  return store.getSetting<boolean>('userPaused:' + task.taskId) ??
    ((task.status==='paused'||task.status==='needs_reconciliation') && task.pausedAt != null);
}

// Parse only entire operator requests. An example, a question, material from
// a task, or words in a model response must not grant cross-goal control.
export function goalDirective(text: string): WaveControl | undefined {
  const words = text.trim().replace(/^@chief\s+/i, '').replace(/[。！!]+$/, '').trim();
  const direct = /^(?:请|麻烦)?(?:先|帮我)?(暂停|恢复|继续|查看|查询)\s*(?:目标\s*)?(wave-[a-z0-9_-]+)(?:\s*的?状态)?$/i.exec(words);
  if (direct) {
    const verb = direct[1];
    if (words.endsWith('状态') && verb !== '查看' && verb !== '查询') return;
    return {action:verb==='暂停'?'pause':verb==='恢复'||verb==='继续'?'resume':'status', waveId:direct[2]};
  }
  const command=words.replace(/^(?:请|麻烦)?(?:先|帮我)?/,'');
  const pause=command.replace(/[，,。]\s*等我(?:通知|确认|回来)(?:后)?再继续$/,'')
    .replace(/[，,。]\s*我(?:要|打算|需要|先)?(?:换个?网|切换网络)$/,'');
  if (/^暂停(?:一下)?(?:(?:当前的?|这个|现在的|正在执行的|正在运行的)?(?:目标|任务|工作|执行))?$/.test(pause) ||
      /^(?:把|将)(?:当前的?|这个)(?:目标|任务)(?:先)?暂停(?:一下)?$/.test(pause))
    return {action:'pause'};
  if (/^(?:恢复|继续)(?:执行)?(?:当前的?|这个|刚才的?|之前的?|刚才暂停的|之前暂停的|暂停的|已暂停的)?(?:目标|任务|工作)$/.test(command))
    return {action:'resume'};
  if (/^(?:请)?(?:查看|查询|检查)?(?:当前)?(?:目标状态|暂停状态|目标列表|还有谁在执行)$/.test(words))
    return {action:'status'};
}

type Host = Pick<AgoraOrchestrator, 'store' | 'liveGoalMembers' | 'clock'>;
const finished = (t:StoredTask) => ['succeeded','failed','timed_out','cancelled'].includes(t.status);
const open = (wave:StoredWave,tasks:StoredTask[]) =>
  !wave.cancelledByUser && tasks.some(t=>!finished(t));

function describe(host:Host, wave:StoredWave, tasks:StoredTask[]) {
  const {store} = host;
  const {waveId} = wave;
  const {paused,revision} = store.goalControl(waveId);
  const running = new Set(host.liveGoalMembers(waveId));
  const uncertain = new Set<string>(), quiet=new Set<string>();
  const deferred = new Set<string>(), completed = new Set<string>(), individual = new Set<string>();
  const byId = new Map(tasks.map(t=>[t.taskId,t]));
  for (const task of tasks) {
    if (task.status==='running') running.add(task.assignee);
    const activity=store.activity.get(task.taskId);
    if (activity && running.has(task.assignee) && host.clock.now()-activity.at>=120_000) quiet.add(task.assignee);
    (finished(task) ? completed : deferred).add(task.assignee);
    if (task.status==='paused') individual.add(task.taskId);
  }
  for (const i of store.listExecutionIntents({status:'needs_reconciliation'})) {
    const task = byId.get(i.taskId);
    if (task && (i.stopEvidence==='unknown'||i.stopEvidence==='running')) uncertain.add(task.assignee);
  }
  const inactive = (id:string) => !running.has(id) && !uncertain.has(id);
  const canControl = open(wave,tasks);
  return {
    waveId, title:wave.goal.replace(/\s+/g,' ').slice(0,96), status:wave.status, canControl,
    paused:paused && canControl, revision, running:[...running], quiet:[...quiet], uncertain:[...uncertain],
    waiting:[...deferred].filter(inactive), ended:[...completed].filter(id=>inactive(id)&&!deferred.has(id)),
    individuallyPaused:[...individual],
    missingDeliveries:tasks.filter(t=>t.status==='awaiting_review').map(t=>t.taskId),
  };
}

export function goalStatus(host:Host, waveId?:string) {
  const {store}=host;
  return store.readSnapshot(()=>{
    if (waveId) return [describe(host,required(store.getWave(waveId),'Wave',waveId),store.listTasks({waveId}))];
    const groups=new Map<string,StoredTask[]>();
    for (const task of store.listTasks()) {
      const tasks=groups.get(task.waveId)??[];
      tasks.push(task);
      groups.set(task.waveId,tasks);
    }
    return store.listWaves().reverse().flatMap(w=>{
      const tasks=groups.get(w.waveId)??[];
      return open(w,tasks)?[describe(host,w,tasks)]:[];
    });
  });
}

type Goal = ReturnType<typeof describe>;
export function missingDeliveryActions(waveId:string, taskIds:readonly string[]) {
  return [
    '未收到有效的交付确认。请先核对已有改动。',
    ...taskIds.map(id=>'重试补交  /resume '+id),
    '取消目标  /cancel '+waveId,
  ];
}

export function describeGoal(g:Goal) {
  const missing = g.canControl && g.missingDeliveries.length > 0;
  const state = !g.canControl ? '目标已结束' : !g.paused ? (missing ? '待补交付' : '未设置目标级暂停') :
    g.running.length ? '已暂停新派发，等待当前轮次结束' : g.uncertain.length ? '已暂停新派发，有执行待确认停止' : '目标已暂停';
  return [
    state+' · '+g.title+' · '+g.waveId,
    '本目标仍在执行  '+(g.running.join('、')||'无'),
    g.quiet.length && '超过两分钟无新进展，尚无停止回执  '+g.quiet.join('、'),
    g.uncertain.length && '待确认停止  '+g.uncertain.join('、'),
    g.waiting.length && '当前未执行  '+g.waiting.join('、'),
    g.ended.length && '已结束  '+g.ended.join('、'),
    g.individuallyPaused.length && '单独暂停的任务  '+g.individuallyPaused.join('、'),
    ...(missing ? missingDeliveryActions(g.waveId,g.missingDeliveries) : []),
    g.canControl && g.paused && '恢复目标  /resume '+g.waveId,
  ].filter(Boolean).join('\n');
}

type Controller = Host & Pick<AgoraOrchestrator,'notifyWaveWakeups'|'continueGoal'|'waveTracker'|'signalPause'>;
export function controlGoal(host:Controller, actorKey:ActorKey, commandId:string, input:WaveControl, message?:string) {
  if (!['pause','resume','status'].includes(input.action)) deny('不支持的目标操作');
  if (!actorKey.startsWith('user:') || actorKey==='user:auto') deny('仅操作人可以控制目标');
  const {store}=host;
  const {action,waveId,expected}=input;
  const handle = () => {
    const goals=goalStatus(host,waveId);
    const options=goals.filter(g=>action!=='resume'||g.paused);
    const reply=(answer:string, changed=false, selected=goals) => {
      if (message) {
        store.appendChannelMessage({scopeId:'root',fromActor:actorKey,toActor:'agent:chief',body:message});
        store.appendEvent('wave.control_report',{waveId:selected.length===1?selected[0]!.waveId:waveId,agentId:'chief',text:answer});
      }
      return {status:'goal_control',answer,goals:selected,changed,recorded:!!message,exitCode:0};
    };
    if (action==='status') return reply(goals.map(describeGoal).join('\n\n')||'当前没有未结束的目标');
    if (!waveId && options.length!==1) {
      if (action==='resume' && !options.length) {
        const blocked=goals.filter(g=>g.missingDeliveries.length);
        if (blocked.length) return reply(blocked.map(describeGoal).join('\n\n'),false,blocked);
      }
      if (!options.length) return reply(action==='pause'?'没有可暂停的目标':'没有由你暂停的目标');
      return reply('有多个目标，请指定一个。尚未改变任何目标。\n'+
        options.map(g=>g.title+'  /'+action+' '+g.waveId).join('\n'));
    }
    const goal=waveId?goals[0]!:options[0]!;
    const id=goal.waveId;
    if (expected!==undefined && goal.revision!==expected) conflict('STALE_GOAL','目标暂停状态已变化，请刷新');
    if (!goal.canControl) return reply(describeGoal(goal));
    const paused=action==='pause';
    if (paused===goal.paused) {
      if (paused && input.mode==='interrupt') store.onAfterCommit(()=>host.signalPause(id,undefined,'interrupt'));
      return reply(describeGoal(goal),false,[goal]);
    }
    const revision=goal.revision+1;
    store.setSetting('goalControl:'+id,{paused,revision,notify:paused && !!goal.running.length});
    store.appendEvent('wave.control',{waveId:id,paused,revision,actorKey});
    host.waveTracker.evaluateWaveSummary(id);
    store.onAfterCommit(()=>{
      host.notifyWaveWakeups();
      if (paused) host.signalPause(id,undefined,input.mode??'finish',message);
      else host.continueGoal(id,revision);
    });
    const updated=goalStatus(host,id)[0]!;
    return reply((paused?'':'已解除目标暂停，按原有依赖和权限继续调度。\n')+describeGoal(updated),true,[updated]);
  };
  if (action==='status'&&!message) return handle();
  const {result,replayed}=store.executeIdempotentCommand({actorKey,commandId,commandType:message?'workspace.submit':'wave.control',
    payload:{...input,message},handler:handle});
  return {...result,replayed};
}
