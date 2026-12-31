import {logFailure} from '@agora/protocol';
import type {WorkspaceStateStore} from '../store/state-store.js';
import type {ActiveTaskExecution} from './sessions.js';
import {checkpoint} from './checkpoints.js';
import {pauseRequested} from './goal-control.js';

export type PauseMode='finish'|'drain'|'interrupt';
export interface PauseNotice {
  attemptId:string; at:number;
  state:'sent'|'accepted'|'queued'|'unknown'|'overdue'|'interrupting'|'checking'|'saved';
}

// Signals never queue behind another engine's acknowledgement. A stale timer
// may neither interrupt a later execution nor lift any other pause.
export function requestWrap(store:WorkspaceStateStore,exec:ActiveTaskExecution,mode:PauseMode,reason?:string,byChief=false) {
  if (mode==='drain' || !exec.turnDispatched || exec.settling) return;
  const {taskId,attemptId,waveId,provider,hostSessionId,turnId}=exec;
  const key='pauseNotice:'+taskId;
  const live=()=>!finished && !exec.settling && !exec.abortController.signal.aborted &&
    (store.goalControl(waveId).paused || pauseRequested(store,taskId));
  let finished=false,expired=false;
  const at=store.now();
  const generation=(exec.pauseGeneration??0)+1;
  exec.pauseGeneration=generation;
  const current=()=>exec.pauseGeneration===generation && live();
  const mark=(state:PauseNotice['state'])=>{
    if (!current()) return;
    store.transaction(()=>{
      store.setSetting(key,{attemptId,at,state} satisfies PauseNotice);
      store.appendEvent('task.pause_notice',{taskId,waveId,attemptId,state});
    });
  };
  const timers:NodeJS.Timeout[]=[];
  const later=(ms:number,fn:()=>void)=>timers.push(setTimeout(()=>{
    if (current()) fn();
  },ms).unref());
  void exec.settledPromise.then(()=>{finished=true;for(const t of timers)clearTimeout(t)});
  const interrupt=()=>{
    if (!current()) return;
    exec.pauseInterrupted=true;
    mark('interrupting');
    void provider.cancelTurn(hostSessionId,turnId).catch(logFailure('pause','引擎没有确认中断'));
    later(10000,()=>mark('checking'));
  };
  if(mode==='interrupt') return interrupt();
  mark('sent');
  const text=(byChief?'[Agora Chief 暂停]':'[Agora 用户暂停]')+' 现在收尾，优先于原验收。不要启动下一批或新增派单。安全保存当前结果，用 agora_collaborate 的 checkpoint 简述进度、外部作业、未完成项和恢复位置，随后立即结束本轮等待指示。'+
    (reason?'用户说明 '+JSON.stringify(reason.slice(0,1500)):'');
  later(15000,()=>{
    expired=true;
    const saved=checkpoint(store,taskId)?.attemptId===attemptId;
    mark(saved?'saved':'overdue');
    if (!saved) store.appendEvent('wave.control_report',{agentId:'chief',waveId,
      text:exec.agentId+' 仍未确认收尾，旧执行未结束。请查看当前操作，必要时用 /pause '+taskId+' --interrupt 请求中断。'});
  });
  void provider.steerTurn(hostSessionId,turnId,text,{awaitDelivery:true}).then(outcome=>{
    if (!expired && current() && !exec.pauseInterrupted) mark(outcome==='accepted'||outcome==='queued'?outcome:'unknown');
  }).catch(()=>{if(!expired)mark('unknown')});
}
