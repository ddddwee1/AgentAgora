import { spawn } from 'node:child_process';
import { closeSync, openSync, lstatSync } from 'node:fs';
import { workPlan } from './work-plan.js';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { memberEnvironment } from '@agora/adapters';
import type { WorkspaceStateStore,StoredTask } from '../store/state-store.js';
import { deny, invalid } from '../support.js';
import type { ActiveTaskExecution } from './sessions.js';
import { groupAlive, groupState, liveProcessCounts } from './process-group.js';
import { openScratch } from './scratch.js';
export { groupAlive } from './process-group.js';

export interface Job {
  id:string; taskId:string; attemptId:string; revision:number;
  status:'starting'|'running'|'stopping'|'exited'|'unknown';
  startedAt:number; at:number; log?:string; pid?:number; exitCode?:number|null;
  external?:string; receipt?:string;
  commandKey?:string; retry?:number;
}
type Live={job:Job; done:Promise<void>; finish:()=>void; timer?:NodeJS.Timeout; poll?:NodeJS.Timeout};
const key=(taskId:string)=>'job:'+taskId;
export const taskJobs=(store:WorkspaceStateStore,id:string)=>store.getSetting<Job[]>(key(id))??[];
export const latestJob=(jobs:Job[])=>jobs.find(j=>j.status!=='exited')??jobs.at(-1);
export const currentJob=(store:WorkspaceStateStore,id:string)=>latestJob(taskJobs(store,id));

function logInfo(job:Job) {
  try {
    const stat=job.log && lstatSync(job.log,{throwIfNoEntry:false});
    if (stat && stat.isFile()) return {logBytes:stat.size,lastOutputAt:stat.size?Math.floor(stat.mtimeMs):null};
  } catch { /* A log can disappear during cleanup. */ }
  return {logBytes:null,lastOutputAt:null};
}

export function jobDiagnostics(jobs:Job[],now:number) {
  const counts=liveProcessCounts(jobs.flatMap(j=>j.pid && !j.external && j.status!=='exited'?[j.pid]:[]));
  return jobs.map(j=>({
    jobId:j.id,attemptId:j.attemptId,external:!!j.external,status:j.status,exitCode:j.exitCode,
    startedAt:j.startedAt,elapsedMs:Math.max(0,(j.status==='exited'?j.at:now)-j.startedAt),
    ...(!j.external && j.status!=='exited' && {...logInfo(j),aliveProcs:j.pid?counts.get(j.pid)??null:null}),
  }));
}

function save(store:WorkspaceStateStore,job:Job,state:Job['status']) {
  job.status=state;
  job.at=store.now();
  store.transaction(()=>{
    const jobs=taskJobs(store,job.taskId);
    const index=jobs.findIndex(j=>j.id===job.id);
    jobs[index<0?jobs.length:index]=job;
    store.setSetting(key(job.taskId),jobs);
    store.appendEvent('task.job',{taskId:job.taskId,jobId:job.id,attemptId:job.attemptId,status:state,exitCode:job.exitCode});
  });
}
export function reconcileJobs(store:WorkspaceStateStore,taskId:string,attemptId:string,state:'unknown'|'exited',actor?:string|null) {
  const receipt=actor===null?'守护进程已核实停止':actor?.startsWith('user:remote')?'网页已核对停止':'本机已核对停止';
  for(const job of taskJobs(store,taskId))if(job.attemptId===attemptId && job.status!=='exited' && job.status!==state)
    save(store,state==='exited'?{...job,receipt}:job,state);
}

// Only this daemon's live handles can be signalled. The durable records belong
// to the task, independent of any model session or foreground turn.
export class Jobs {
  private readonly live=new Map<string,Live>();
  constructor(private readonly store:WorkspaceStateStore) {}

  operate(t:StoredTask,exec:ActiveTaskExecution,cwd:string,args:Record<string,unknown>) {
    const {store}=this;
    const {jobAction,argv,externalId,jobId}=args;
    if(jobAction==='status'||jobAction==='stop'||jobAction==='receipt'){
      const selected=typeof args.taskId==='string'?store.getTask(args.taskId):t;
      if(!selected || selected.assignee!==exec.agentId)deny('只能管理自己任务的作业');
      const jobs=this.refresh(selected.taskId);
      if(jobAction==='status')return {jobs};
      const job=jobs.find(j=>j.id===jobId);
      if(!job)deny('请指定本任务作业编号');
      if(jobAction==='receipt')return this.receipt(job,args.text);
      return this.stopLocal(job);
    }
    const job:Job={id:'job-'+randomUUID(),taskId:t.taskId,attemptId:exec.attemptId,revision:t.revision,
      startedAt:store.now(),at:store.now(),status:'starting'};
    if(jobAction==='external'){
      if(typeof externalId!=='string'||!externalId.trim()||externalId.length>180)invalid('INVALID_JOB','请提供外部作业编号');
      job.external=externalId;
    } else {
      if(jobAction!=='start'||!Array.isArray(argv)||!argv.length||argv.length>256||
          argv.some(v=>typeof v!=='string'||v.includes('\0'))||!argv[0]?.trim()||argv.join(' ').length>64000)
        invalid('INVALID_JOB','请传 argv 字符串数组，首项是本地可执行程序');
      const prefs=workPlan(store,t.waveId);
      if(prefs) {
        // Keep only the command fingerprint. A failed test followed by a fix is a new run,
        // whereas a retry of the same transient fault shares its budget across handoffs.
        const key=createHash('sha256').update(JSON.stringify(argv)).digest('hex');
        job.commandKey=key;
        if(args.retest!==undefined && (typeof args.retest!=='string' || !args.retest.trim() || args.retest.length>240 || args.retryOf!==undefined))
          invalid('INVALID_JOB','retest 需填写修复后版本或变更依据，不能与 retryOf 同用');
        const prior=taskJobs(store,t.taskId).filter(j=>j.commandKey===key).at(-1);
        if(args.retryOf!==undefined || (prior?.exitCode && !args.retest)){
          if(!prior || (args.retryOf!==undefined && prior.id!==args.retryOf) || prior.status!=='exited' || !prior.exitCode)
            deny('只可重试本任务最近明确失败且已退出的同一作业，未知结果先核对');
          job.retry=(prior.retry??0)+1;
          if(job.retry>prefs.maxRetries) deny('已用尽工作区重试次数。换用可行方案或如实报告未完成项。');
          store.appendEvent('task.decision',{waveId:t.waveId,taskId:t.taskId,agentId:t.assignee,
            text:'重试作业 '+prior.id+'，第 '+job.retry+' / '+prefs.maxRetries+' 次'});
        }
      } else if(args.retryOf!==undefined) deny('本目标没有启用工作偏好');
      job.log=join(openScratch(store,'jobs:'+t.taskId,store.project.rootDir),job.id+'.log');
    }
    save(store,job,job.external?'running':'starting');
    const command=Array.isArray(argv)?argv.slice():[];
    store.onAfterCommit(()=>this.launch(job,command,cwd,exec));
    return {jobId:job.id,externalId,log:job.log,next:'可继续登记其他作业或结束本轮。核实外部停止后传 taskId、jobId 和 receipt 依据。'};
  }

  // Recheck old unknown records as well as a group draining between two
  // observations. An unrelated task, an external ID or a missing PID proves nothing.
  refresh(taskId:string,attemptId?:string) {
    const jobs=taskJobs(this.store,taskId);
    for (const job of jobs) {
      if (job.external || !job.pid || job.status==='exited' || (attemptId && job.attemptId!==attemptId)) continue;
      const item=this.live.get(job.id);
      if (job.status!=='unknown' && item?.job.exitCode===undefined) continue;
      if (groupAlive(job.pid)) continue;
      job.receipt='守护进程已核实进程组退出';
      save(this.store,job,'exited');
      if (item) this.store.onAfterCommit(item.finish);
    }
    return jobs;
  }

  list() {return this.store.listTasks().flatMap(t=>this.refresh(t.taskId))}
  get busy(){return !!this.live.size}

  stopLocal(job:Job) {
    // A refresh just before stop can itself confirm the exit. Commit that
    // observation instead of rolling it back by rejecting a redundant stop.
    if (!job.external && job.status==='exited') return {requested:false,jobId:job.id,status:'exited'};
    const item=this.live.get(job.id);
    if (!job.external && !item && job.status==='unknown')
      deny('本地作业已失去托管，请在本机用 agora jobs 核对进程组，停止后再查状态。不能按历史 PID 发送信号');
    if(job.external || !item || item.job.attemptId!==job.attemptId || item.job.taskId!==job.taskId)
      deny('只能停止当前后台管理的本地作业');
    this.store.onAfterCommit(()=>this.signal(item));
    return {requested:true,jobId:job.id};
  }

  receipt(job:Job,text:unknown) {
    if(!job.external || !this.live.has(job.id) || typeof text!=='string'||!text.trim())deny('须提供外部作业编号和停止依据，重启后请在本机核对');
    save(this.store,{...job,receipt:text.trim().slice(0,2000)},'exited');
    this.store.onAfterCommit(()=>this.live.get(job.id)?.finish());
    return {recorded:true};
  }

  private launch(job:Job,argv:string[],cwd:string,exec:ActiveTaskExecution) {
    let finish!:()=>void;
    const done=new Promise<void>(resolve=>{finish=resolve});
    const abort=()=>this.signal(item);
    const item:Live={job,done,finish:()=>{
      clearTimeout(item.timer);
      clearTimeout(item.poll);
      exec.abortController.signal.removeEventListener('abort',abort);
      this.live.delete(job.id);
      finish();
    }};
    this.live.set(job.id,item);
    exec.abortController.signal.addEventListener('abort',abort,{once:true});
    if(job.external){if(exec.abortController.signal.aborted)abort();return}
    const ended=(code:number|null)=>{
      if(this.live.get(job.id)!==item || job.exitCode!==undefined)return;
      job.exitCode=code;
      this.checkGroup(item);
    };
    let fd:number|undefined;
    try {
      if(exec.abortController.signal.aborted)throw Error('cancelled');
      fd=openSync(job.log!,'wx',0o600);
      const child=spawn(argv[0]!,argv.slice(1),{cwd,detached:true,env:memberEnvironment(),stdio:['ignore',fd,fd]});
      job.pid=child.pid;
      child.once('error',()=>ended(null)).once('exit',ended).unref();
      save(this.store,job,'running');
    } catch {ended(null)}
    finally {if(fd!==undefined)closeSync(fd)}
  }

  // The leader's exit is not the end of a pipeline. Keep the original live
  // handle, wait promise and resource lease until the last child finishes.
  private checkGroup(item:Live, delay=50) {
    const {job}=item;
    if (this.live.get(job.id)!==item) return;
    const state=job.pid ? groupState(job.pid) : 'gone';
    if (state==='gone' || (state==='unknown' && delay>=1000)) {
      save(this.store,job,state==='gone'?'exited':'unknown');
      item.finish();
      return;
    }
    if (!item.poll) save(this.store,job,job.status);
    item.poll=setTimeout(()=>this.checkGroup(item,Math.min(1000,delay*2)),delay).unref();
  }

  private signal(item?:Live) {
    if(!item || item.timer || !this.live.has(item.job.id))return;
    const {job}=item;
    const timeout=()=>{
      if (this.live.get(job.id)!==item) return;
      save(this.store,job,!job.external && job.pid && !groupAlive(job.pid)?'exited':'unknown');
      item.finish();
    };
    if(job.external)return timeout();
    save(this.store,job,'stopping');
    const send=(signal:NodeJS.Signals)=>{
      if (!job.pid || job.pid<=1 || process.platform==='win32' || this.live.get(job.id)!==item) return;
      if (job.exitCode!==undefined && !this.ownsRemainder(job.pid)) return;
      try { process.kill(-job.pid,signal); } catch { /* Only an exit observation releases the lease. */ }
    };
    send('SIGTERM');
    // Stay within the existing ten-second stop budget. A signal by itself
    // is never evidence of exit, even when the OS accepted SIGKILL.
    item.timer=setTimeout(()=>{
      if (this.live.get(job.id)!==item) return;
      if (job.pid && groupState(job.pid)==='live') send('SIGKILL');
      item.timer=setTimeout(timeout,2000).unref();
    },8000).unref();
  }
  private ownsRemainder(pid:number) {
    // Only the continuously tracked group is eligible. A new leader at the
    // reaped child's PID means that the original identity can no longer be used.
    if (groupState(pid)!=='live') return false;
    try {process.kill(pid,0);return false}
    catch (error) {return (error as NodeJS.ErrnoException).code==='ESRCH'}
  }
  stop(id:string) {for(const item of this.live.values())if(item.job.attemptId===id)this.signal(item)}
  shutdown(){for(const item of this.live.values())this.signal(item)}
  stillRunning(taskId:string,id:string){
    return this.refresh(taskId,id).some(j=>j.attemptId===id && j.status!=='exited' && !!j.pid &&
      (j.status==='unknown' || groupAlive(j.pid)));
  }
  async wait(exec:ActiveTaskExecution,release:()=>void,ended:boolean) {
    const {store}=this;
    const items=[...this.live.values()].filter(i=>i.job.attemptId===exec.attemptId);
    if(items.length){
      exec.waitingJob=true;
      if(!ended) this.stop(exec.attemptId);
      else release();
      const update=()=>{
        const at=items.reduce((last,{job})=>Math.max(last,job.at,logInfo(job).lastOutputAt??0),0);
        store.activity.set(exec.taskId,{phase:'后台作业执行中',at,since:items[0]!.job.startedAt});
      };
      update();
      const timer=setInterval(update,5000).unref();
      try{await Promise.all(items.map(i=>i.done))}finally{clearInterval(timer)}
    }
    return this.refresh(exec.taskId,exec.attemptId).filter(j=>j.attemptId===exec.attemptId);
  }
}
