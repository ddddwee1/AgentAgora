import type { ActorKey, WaveControl } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask, StoredWave, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, deny, required } from '../support.js';

/** The user paused this task. The pause outlives an execution whose end is unknown, and the restart after it. */
export function userPaused(store: WorkspaceStateStore, task: StoredTask) {
  // Earlier versions also set userPaused for Chief. pausedAt alone cannot
  // distinguish that case from an operator's explicit pause.
  const held=store.getSetting<boolean>('userPaused:' + task.taskId) ??
    ((task.status==='paused'||task.status==='needs_reconciliation') && task.pausedAt != null);
  return held && store.getSetting('pausedBy:'+task.taskId)!=='agent:chief';
}

/** Both kinds of pause wind down an in-flight turn, including tool approvals. */
export function pauseRequested(store:WorkspaceStateStore,taskId:string) {
  return !!store.getSetting('userPaused:'+taskId) || store.getSetting('pausedBy:'+taskId)==='agent:chief';
}

type Host = Pick<AgoraOrchestrator, 'store' | 'liveGoalMembers' | 'clock'>;
const finished = (t:StoredTask) => ['succeeded','failed','timed_out','cancelled'].includes(t.status);
const open = (wave:StoredWave,tasks:StoredTask[]) =>
  !wave.cancelledByUser && tasks.some(t=>!finished(t));

export function pauseInfo(store:WorkspaceStateStore,t:StoredTask) {
  if (t.status!=='paused') return;
  const owner=store.getSetting<string>('pausedBy:'+t.taskId);
  const pausedBy=store.getSetting('stopReview:'+t.taskId)?'stop_review':
    owner==='agent:chief'?'chief':userPaused(store,t)?'user':owner==='engine'?'engine':'checkpoint';
  return {taskId:t.taskId,revision:t.revision,pausedBy,pausedAt:t.pausedAt??t.updatedAt};
}

// Only an idle, fully blocked join needs attention. Required joins may be
// separate groups from the same turn. No pause counts as a delivery.
export function blockedWait(store:WorkspaceStateStore,tasks:StoredTask[]) {
  const openTasks=tasks.filter(t=>!finished(t));
  if (openTasks.some(t=>t.status!=='paused' && t.status!=='waiting_dependency')) return;
  const paused=new Map(openTasks.flatMap(t=>t.status==='paused'?[[t.taskId,t] as const]:[]));
  if (!paused.size) return;
  const owners=openTasks.filter(t=>t.status==='waiting_dependency');
  if (!owners.length) return;
  const ids=new Set<string>(), groups:string[]=[];
  for (const owner of owners) {
    const waits=store.listWaitGroups({taskId:owner.taskId,status:'collecting'})
      .filter(g=>g.taskRevision===owner.revision && g.originTurnEnded);
    if (!waits.length) return;
    for (const g of waits) {
      const pending=store.listDependencies({waitGroupId:g.waitGroupId}).filter(d=>d.stage==='requested');
      if (!pending.length) return;
      for (const dep of pending) {
        if (!dep.targetTaskId || !paused.has(dep.targetTaskId)) return;
        ids.add(dep.targetTaskId);
      }
      groups.push(g.waitGroupId);
    }
  }
  const targets=[...ids].map(id=>pauseInfo(store,paused.get(id)!)!);
  return {waveId:owners[0]!.waveId,owners:owners.map(t=>t.taskId),targets,key:groups.sort().join(',')};
}
export type BlockedWait=NonNullable<ReturnType<typeof blockedWait>>;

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
    if (activity && running.has(task.assignee) && host.clock.now()-activity.at>=store.quietAfterMs(task.taskId)) quiet.add(task.assignee);
    (finished(task) ? completed : deferred).add(task.assignee);
    if (task.status==='paused') individual.add(task.taskId);
  }
  for (const i of store.listExecutionIntents({status:'needs_reconciliation'})) {
    const task = byId.get(i.taskId);
    if (task && (i.stopEvidence==='unknown'||i.stopEvidence==='running')) uncertain.add(task.assignee);
  }
  const inactive = (id:string) => !running.has(id) && !uncertain.has(id);
  const canControl = open(wave,tasks);
  const stalled=canControl && !paused && !running.size && !uncertain.size &&
    !!blockedWait(store,tasks)?.targets.some(t=>t.pausedBy!=='user');
  return {
    waveId, title:wave.goal.replace(/\s+/g,' ').slice(0,96), status:wave.status, canControl, stalled,
    pausedTasks:tasks.flatMap(t=>pauseInfo(store,t)??[]),
    paused:paused && canControl, revision, running:[...running], quiet:[...quiet], uncertain:[...uncertain],
    waiting:[...deferred].filter(inactive), ended:[...completed].filter(id=>inactive(id)&&!deferred.has(id)),
    individuallyPaused:[...individual],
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
export function describeGoal(g:Goal) {
  const state = !g.canControl ? '目标已结束' : g.stalled ? '等待分支全部暂停，需核对' : !g.paused ? '未设置目标级暂停' :
    g.running.length ? '已暂停新派发，等待当前轮次结束' : g.uncertain.length ? '已暂停新派发，正在核验执行是否停止' : '目标已暂停';
  return [
    state+' · '+g.title+' · '+g.waveId,
    '本目标仍在执行  '+(g.running.join('、')||'无'),
    g.quiet.length && '超过当前阶段的静默时限，尚无停止回执  '+g.quiet.join('、'),
    g.uncertain.length && '核验停止中  '+g.uncertain.join('、'),
    g.waiting.length && '当前未执行  '+g.waiting.join('、'),
    g.ended.length && '已结束  '+g.ended.join('、'),
    g.individuallyPaused.length && '单独暂停的任务  '+g.individuallyPaused.join('、'),
    g.canControl && g.paused && '恢复目标  /resume '+g.waveId,
  ].filter(Boolean).join('\n');
}

type Controller = Host & Pick<AgoraOrchestrator,'notifyWaveWakeups'|'continueGoal'|'waveTracker'|'signalPause'>;
export function controlGoal(host:Controller, actorKey:ActorKey, commandId:string, input:WaveControl) {
  if (!['pause','resume','status'].includes(input.action)) deny('不支持的目标操作');
  if (!actorKey.startsWith('user:') || actorKey==='user:auto') deny('仅操作人可以控制目标');
  const {store}=host;
  const {action,waveId,expected}=input;
  const handle = () => {
    const goals=goalStatus(host,waveId);
    const options=goals.filter(g=>action!=='resume'||g.paused);
    const reply=(answer:string, changed=false, selected=goals) =>
      ({status:'goal_control',answer,goals:selected,changed,exitCode:0});
    if (action==='status') return reply(goals.map(describeGoal).join('\n\n')||'当前没有未结束的目标');
    if (!waveId && options.length!==1) {
      if (!options.length) return reply(action==='pause'?'没有可暂停的目标':'没有由你暂停的目标');
      return reply('有多个目标，请指定一个。尚未改变任何目标。\n'+
        options.map(g=>g.title+'  /'+action+' '+g.waveId).join('\n'));
    }
    const goal=waveId?goals[0]!:options[0]!;
    const id=goal.waveId;
    if (expected!==undefined && goal.revision!==expected) conflict('STALE_GOAL','目标暂停状态已变化，请刷新');
    if (!goal.canControl) return reply(describeGoal(goal));
    const paused=action==='pause';
    const mode=input.mode??'finish';
    if (paused===goal.paused) {
      if(paused && mode!=='drain') {
        store.setSetting('drain:'+id,undefined);
        store.onAfterCommit(()=>host.signalPause(id,undefined,mode));
      }
      return reply(describeGoal(goal),false,[goal]);
    }
    const revision=goal.revision+1;
    store.setSetting('drain:'+id,paused && mode==='drain' || undefined);
    store.setSetting('goalControl:'+id,{paused,revision,notify:paused && !!goal.running.length});
    store.appendEvent('wave.control',{waveId:id,paused,revision,actorKey});
    host.waveTracker.evaluateWaveSummary(id);
    store.onAfterCommit(()=>{
      host.notifyWaveWakeups();
      if (paused) host.signalPause(id,undefined,input.mode??'finish');
      else host.continueGoal(id,revision);
    });
    const updated=goalStatus(host,id)[0]!;
    return reply((paused?'':'已解除目标暂停，按原有依赖和权限继续调度。\n')+describeGoal(updated),true,[updated]);
  };
  if (action==='status') return handle();
  const {result,replayed}=store.executeIdempotentCommand({actorKey,commandId,commandType:'wave.control',payload:input,handler:handle});
  return {...result,replayed};
}
