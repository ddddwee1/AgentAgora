import { spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { memberEnvironment } from '@agora/adapters';
import type { WorkspaceStateStore,StoredTask } from '../store/state-store.js';
import { deny, invalid } from '../support.js';
import type { ActiveTaskExecution } from './sessions.js';
import { openScratch } from './scratch.js';

export interface Job {
  id:string; taskId:string; attemptId:string; revision:number;
  status:'starting'|'running'|'stopping'|'exited'|'unknown';
  startedAt:number; at:number; log?:string; pid?:number; exitCode?:number|null;
  external?:string; receipt?:string;
}
type Live={job:Job; done:Promise<void>; finish:()=>void; timer?:NodeJS.Timeout};
const key=(taskId:string)=>'job:'+taskId;
export const taskJobs=(store:WorkspaceStateStore,id:string)=>store.getSetting<Job[]>(key(id))??[];
export const latestJob=(jobs:Job[])=>jobs.find(j=>j.status!=='exited')??jobs.at(-1);
export const currentJob=(store:WorkspaceStateStore,id:string)=>latestJob(taskJobs(store,id));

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

// Signal zero only probes existence. Never send a stop signal to a persisted PID.
export function groupAlive(pid:number) {
  if(!Number.isSafeInteger(pid) || pid<=1 || process.platform==='win32')return true;
  try {process.kill(-pid,0)}
  catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH'}
  if(process.platform!=='linux')return true;
  // Container PID 1 may never reap orphaned children. kill(-pgid,0) also
  // finds zombies. Only a fully observed group of dead processes is safe.
  const member=(id:string)=>{
    try {
      const stat=readFileSync('/proc/'+id+'/stat','utf8');
      const [state,,group]=stat.slice(stat.lastIndexOf(')')+2).split(' ');
      if (!state || !group) return 'unknown';
      if (Number(group)!==pid) return;
      return state==='Z'||state==='X' ? 'dead' : 'live';
    } catch(error) {
      if (!['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??'')) return 'unknown';
    }
  };
  const leader=member(String(pid));
  if (leader==='live'||leader==='unknown') return true;
  let found=false;
  try {
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const state=member(id);
      if (state==='live'||state==='unknown') return true;
      if (state==='dead') found=true;
    }
  } catch {return true}
  return !found;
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
      const jobs=taskJobs(store,selected.taskId);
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
      job.log=join(openScratch(store,'jobs:'+t.taskId,store.project.rootDir),job.id+'.log');
    }
    save(store,job,job.external?'running':'starting');
    const command=Array.isArray(argv)?argv.slice():[];
    store.onAfterCommit(()=>this.launch(job,command,cwd,exec));
    return {jobId:job.id,externalId,log:job.log,next:'可继续登记其他作业或结束本轮。核实外部停止后传 taskId、jobId 和 receipt 依据。'};
  }

  list() {return this.store.listTasks().flatMap(t=>taskJobs(this.store,t.taskId))}
  get busy(){return !!this.live.size}

  stopLocal(job:Job) {
    const item=this.live.get(job.id);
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
      exec.abortController.signal.removeEventListener('abort',abort);
      this.live.delete(job.id);
      finish();
    }};
    this.live.set(job.id,item);
    exec.abortController.signal.addEventListener('abort',abort,{once:true});
    if(job.external){if(exec.abortController.signal.aborted)abort();return}
    const ended=(code:number|null)=>{
      if(!this.live.has(job.id))return;
      job.exitCode=code;
      save(this.store,job,job.pid && groupAlive(job.pid)?'unknown':'exited');
      item.finish();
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

  private signal(item?:Live) {
    if(!item || item.timer || !this.live.has(item.job.id))return;
    const {job}=item;
    const unknown=()=>{save(this.store,job,'unknown');item.finish()};
    if(job.external)return unknown();
    save(this.store,job,'stopping');
    if(job.pid)try{process.kill(-job.pid,'SIGTERM')}catch{ /* await exit */ }
    item.timer=setTimeout(unknown,10000).unref();
  }
  stop(id:string) {for(const item of this.live.values())if(item.job.attemptId===id)this.signal(item)}
  shutdown(){for(const item of this.live.values())this.signal(item)}
  stillRunning(taskId:string,id:string){
    return taskJobs(this.store,taskId).some(j=>j.attemptId===id && j.status!=='exited' && !!j.pid && groupAlive(j.pid));
  }
  async wait(exec:ActiveTaskExecution,release:()=>void,ended:boolean) {
    const {store}=this;
    const items=[...this.live.values()].filter(i=>i.job.attemptId===exec.attemptId);
    if(items.length){
      exec.waitingJob=true;
      if(!ended || (items.some(i=>i.job.external) && store.getSetting<{attemptId:string}>('checkpoint:'+exec.taskId)?.attemptId===exec.attemptId)) this.stop(exec.attemptId);
      else release();
      const update=()=>{
        const at=items.reduce((last,{job})=>Math.max(last,(job.log && statSync(job.log,{throwIfNoEntry:false})?.mtimeMs)||job.at),0);
        store.activity.set(exec.taskId,{phase:'后台作业执行中',at,since:items[0]!.job.startedAt});
      };
      update();
      const timer=setInterval(update,5000).unref();
      try{await Promise.all(items.map(i=>i.done))}finally{clearInterval(timer)}
    }
    return taskJobs(store,exec.taskId).filter(j=>j.attemptId===exec.attemptId);
  }
}
