import { spawn } from 'node:child_process';
import { closeSync, openSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { memberEnvironment } from '@agora/adapters';
import type { WorkspaceStateStore,StoredTask } from '../store/state-store.js';
import { deny, invalid, conflict } from '../support.js';
import type { ActiveTaskExecution } from './sessions.js';
import { openScratch } from './scratch.js';

export interface Job {
  id:string; taskId:string; attemptId:string; revision:number;
  status:'starting'|'running'|'stopping'|'exited'|'unknown';
  startedAt:number; at:number; log?:string; pid?:number; exitCode?:number|null;
  external?:string; receipt?:string;
}
interface Live {
  job:Job; done:Promise<void>; finish:()=>void; abort:()=>void;
  deadline?:NodeJS.Timeout;
}
const key=(id:string)=>'job:'+id;
export const currentJob=(store:WorkspaceStateStore,id:string)=>store.getSetting<Job>(key(id));
// Called in the same transaction as the operator's confirmed stop.
export function confirmJobStopped(store:WorkspaceStateStore,taskId:string,attemptId:string) {
  const job=currentJob(store,taskId);
  if (!job || job.attemptId!==attemptId || job.status==='exited') return;
  store.setSetting(key(taskId),{...job,status:'exited',at:store.now(),receipt:'本机已核对停止'});
  store.appendEvent('task.job',{taskId,attemptId,status:'exited',confirmed:true});
}

function groupAlive(pid:number) {
  try {process.kill(-pid,0);return true}
  catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH'}
}

// A local job belongs to exactly one dispatched attempt. Persist the intent
// before launch and keep the attempt and its write/device leases while waiting.
export class Jobs {
  private readonly live=new Map<string,Live>();
  constructor(private readonly store:WorkspaceStateStore) {}
  private save(job:Job,state:Job['status']) {
    const {store}=this;
    job.status=state;job.at=store.now();
    store.transaction(()=>{
      store.setSetting(key(job.taskId),job);
      store.appendEvent('task.job',{taskId:job.taskId,attemptId:job.attemptId,status:state,exitCode:job.exitCode});
    });
  }

  operate(t:StoredTask,exec:ActiveTaskExecution,cwd:string,args:Record<string,unknown>) {
    const {store}=this;
    const {jobAction,argv,externalId}=args;
    const id=exec.attemptId;
    const previous=currentJob(store,t.taskId);
    if(jobAction==='status')return {job:previous};
    if(jobAction==='stop') {
      if(previous?.attemptId!==id || args.jobId!==previous.id || previous.external) deny('只能停止本轮的本地作业');
      store.onAfterCommit(()=>this.stop(id));
      return {requested:true,jobId:previous.id};
    }
    if(jobAction==='receipt'){
      if(previous?.attemptId!==id || !previous.external || previous.id!==args.jobId ||
         previous.status!=='running' || typeof args.text!=='string' || !args.text.trim()) deny('需要本轮外部作业编号和停止依据');
      this.save({...previous,receipt:args.text.slice(0,2000)},'exited');
      return {recorded:true};
    }
    if(previous?.attemptId===id)conflict('JOB_EXISTS','每轮仅启动一个后台作业，先结束本轮等待结果');
    if(jobAction!=='start' && jobAction!=='external')invalid('INVALID_JOB','请选择 start、status、stop、external 或 receipt');
    const job:Job={id:'job-'+randomUUID(),taskId:t.taskId,attemptId:id,revision:t.revision,startedAt:store.now(),at:store.now(),status:'starting'};
    if(jobAction==='external'){
      if(typeof externalId!=='string'||!externalId.trim()||externalId.length>180) invalid('INVALID_JOB','请提供外部作业编号');
      job.external=externalId;
      this.save(job,'running');
      return {jobId:job.id,externalId,next:'核对外部作业停止后用 receipt 传 jobId 和 text 依据。未核实结束时保留锁待确认。'};
    }
    if (!Array.isArray(argv)||argv.length<1||argv.length>256||argv.some(v=>typeof v!=='string'||v.includes('\0'))||
        !argv[0]?.trim()||argv.join(' ').length>64000) invalid('INVALID_JOB','请传 argv 字符串数组，首项是本地可执行程序');
    const root=openScratch(store,'jobs:'+t.taskId,store.project.rootDir);
    job.log=join(root,job.id+'.log');
    this.save(job,'starting');
    store.onAfterCommit(()=>this.launch(job,argv.slice(),cwd,exec));
    return {jobId:job.id,log:job.log,next:'作业已登记。现在结束本轮，进程退出后会带回回执。不要轮询或重复启动。'};
  }

  private launch(job:Job,argv:string[],cwd:string,exec:ActiveTaskExecution) {
    const id=job.attemptId;
    let resolve!:()=>void;
    const done=new Promise<void>(r=>{resolve=r});
    const abort=()=>this.stop(id);
    const finish=()=>{
      const item=this.live.get(id);
      if(!item)return;
      clearTimeout(item.deadline);
      this.live.delete(id);
      exec.abortController.signal.removeEventListener('abort',abort);
      resolve();
    };
    this.live.set(id,{job,done,finish,abort});
    let fd:number|undefined;
    try {
      if(exec.abortController.signal.aborted) throw Error('cancelled');
      fd=openSync(job.log!,'wx',0o600);
      const child=spawn(argv[0]!,argv.slice(1),{cwd,detached:true,env:memberEnvironment(),stdio:['ignore',fd,fd]});
      job.pid=child.pid;
      child.on('error',()=>{
        if (!this.live.has(id))return;
        job.exitCode=null;
        this.save(job,job.pid?'unknown':'exited');finish();
      });
      child.once('exit',code=>{
        if (!this.live.has(id))return;
        job.exitCode=code;
        this.save(job,job.pid && groupAlive(job.pid)?'unknown':'exited');
        finish();
      });
      child.unref();
      this.save(job,'running');
      exec.abortController.signal.addEventListener('abort',abort,{once:true});
    } catch {
      job.exitCode=null;
      this.save(job,job.pid?'unknown':'exited');finish();
    } finally{if(fd!==undefined)closeSync(fd)}
  }

  stop(id:string) {
    const item=this.live.get(id);
    if(!item || item.deadline)return;
    const {job}=item;
    this.save(job,'stopping');
    // Signal only a process group created and still owned by this Daemon.
    // A recovered PID can identify an unresolved job, never a kill target.
    if(job.pid) try{process.kill(-job.pid,'SIGTERM')}catch{ /* wait for exit */ }
    item.deadline=setTimeout(()=>{
      if(!this.live.has(id))return;
      this.save(job,'unknown');item.finish();
    },10000).unref();
  }
  shutdown() { for(const id of this.live.keys())this.stop(id); }
  stillRunning(taskId:string,attemptId:string){
    const j=currentJob(this.store,taskId);
    return j?.attemptId===attemptId && j.status!=='exited' && !!j.pid && groupAlive(j.pid);
  }
  async wait(exec:ActiveTaskExecution) {
    const item=this.live.get(exec.attemptId);
    if(item) {
      exec.waitingJob=true;
      const update=()=>{
        const old=this.store.activity.get(exec.taskId);
        const when=statSync(item.job.log!,{throwIfNoEntry:false})?.mtimeMs??item.job.at;
        this.store.activity.set(exec.taskId,{phase:'后台作业执行中',at:when,since:old?.since??item.job.startedAt});
      };
      update();
      const timer=setInterval(update,5000).unref();
      try{await item.done}finally{clearInterval(timer);exec.waitingJob=false}
    }
    const job=currentJob(this.store,exec.taskId);
    return job?.attemptId===exec.attemptId?job:undefined;
  }
}
