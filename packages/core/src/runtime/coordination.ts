import type { ActorKey } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import type { StoredTask } from '../store/state-store.js';
import { checkpoint, type Checkpoint } from './checkpoints.js';
import { pendingReview, stopReview, type StopReview } from './stop-review.js';
import { currentJob } from './jobs.js';
import { blockedWait, userPaused } from './goal-control.js';
import { logFailure } from '@agora/protocol';

type Words={from:ActorKey;text:string;id:string};

// What a member decides between its turns, it decides in its own session, with its tools: whether to take a task on,
// to go on with work it saved, or to wrap up while its job runs. Its decision is an action like any other, checked
// where it is taken. The framework only says when such a turn is due: when the member is free.
export class Coordination {
  private readonly pending=new Set<Promise<unknown>>();
  private readonly controllers=new Set<AbortController>();
  private readonly turns=new Map<string,Promise<unknown>>();
  private reviewTimer?:NodeJS.Timeout;
  constructor(private readonly org:AgoraOrchestrator) {}
  get busy(){return !!this.pending.size}
  async stop(){
    clearTimeout(this.reviewTimer);
    for(const c of this.controllers)c.abort();
    await Promise.allSettled(this.pending);
  }

  // Its own session is free: an active member, no turn under way in it, and no task at work. A task that waits for its
  // job does not count. This is everything `ownTurn` asks, so that a turn found due always runs and never comes round again.
  private free(agentId:string) {
    const {org}=this;
    return !!org.store.getPrincipal(agentId)?.active && !this.turns.has(agentId) && !org.isAgentBusy(agentId) &&
      !org.chatOf(agentId) && !org.getActiveExecutionContextForAgent(agentId);
  }

  // One turn of a member's own session at a time, in the order they came.
  private own(agentId:string,turn:(signal:AbortSignal)=>Promise<unknown>) {
    const ctl=new AbortController();
    this.controllers.add(ctl);
    const work:Promise<unknown>=(this.turns.get(agentId)??Promise.resolve()).catch(()=>{})
      .then(()=>ctl.signal.aborted?undefined:turn(ctl.signal)).finally(()=>{
        this.pending.delete(work);
        this.controllers.delete(ctl);
        if(this.turns.get(agentId)===work)this.turns.delete(agentId);
        this.org.notifyWaveWakeups();
      });
    this.turns.set(agentId,work);
    this.pending.add(work);
  }

  // Re-check persisted invitations and messages for free members at boot, capacity changes, new words and resume.
  recheck() {
    const org=this.org,{store}=org;
    clearTimeout(this.reviewTimer);
    let nextReview=Infinity;
    const pausedWaves=new Set<string>();
    for (const task of store.listTasks({status:'paused'})) {
      if (!userPaused(store,task)) pausedWaves.add(task.waveId);
      const review=stopReview(store,task.taskId);
      if (review) {
        if (review.retryAt!=null && review.retryAt>store.now()) nextReview=Math.min(nextReview,review.retryAt);
        else if (org.reconciliationManager.active && this.free('chief') && pendingReview(store,review))
          this.reviewStop(task,review);
        continue;
      }
      const p=checkpoint(store,task.taskId);
      if(p?.state==='offered' && p.recipient && this.free(p.recipient) && !store.goalControl(task.waveId).paused &&
        !userPaused(store,task) && !store.getSetting('offerFailed:'+p.id))this.offer(p);
    }
    if (Number.isFinite(nextReview) && org.reconciliationManager.active)
      this.reviewTimer=setTimeout(()=>org.notifyWaveWakeups(),Math.max(1,nextReview-store.now())).unref();
    if (org.reconciliationManager.active && this.free('chief')) {
      for (const waveId of pausedWaves) if (this.checkStall(waveId)) break;
    }
    this.hear();
    // A message left for an idle member wakes it, in its own session. One it cannot read wakes nobody.
    const waiting=new Set(store.listInboxDeliveries({status:'queued'}).filter(d=>{
      const agent=store.getPrincipal(d.recipientAgentId);
      return agent?.active && agent.generation===d.generation && agent.allowedScopes.includes(d.scope) &&
        store.message(d.messageId)?.metadata?.standalone;
    }).map(d=>d.recipientAgentId));
    for(const name of waiting) {
      if(!this.free(name))continue;
      this.own(name,signal=>org.readMessages(name,signal).catch(error=>{
        if(signal.aborted)return;
        logFailure('contact',name+' 没能读取留言')(error);
        this.unread(name,error);
      }));
    }
  }

  // A separate coordination turn leaves the waiting owner and its joins
  // intact. Do not race the stop review or repeatedly spend model turns.
  private checkStall(waveId:string) {
    const {org}=this,{store}=org;
    const key='stallNotified:'+waveId;
    const pending=()=>{
      if (store.goalControl(waveId).paused || store.getWave(waveId)?.cancelledByUser ||
          store.hasLiveWaveExecution(waveId) || org.hasLiveExecutionsForWave(waveId)) return;
      const wait=blockedWait(store,store.listTasks({waveId}));
      if (!wait || wait.key===store.getSetting(key)) return;
      const targets=wait.targets.filter(t=>t.pausedBy!=='user');
      if (!targets.length || targets.some(t=>{
        const review=stopReview(store,t.taskId);
        return review && (review.state==='pending'||(review.state==='failed' && review.retryAt!==null));
      })) return;
      return {...wait,targets};
    };
    const wait=pending();
    if (!wait) return false;
    this.own('chief',async signal=>{
      const stall=pending();
      if (!stall || stall.key!==wait.key || !org.reconciliationManager.active) return;
      const prompt='[STALLED] 等待的分支均已暂停。核对进度和停止原因后，用 agora_task 的 status 或 resume 处理下列任务。'+
        '不要重复执行已有操作，不得代替用户授权。没有可安全恢复的任务时说明原因。'+
        JSON.stringify({waveId,owners:stall.owners,tasks:stall.targets});
      store.setSetting(key,stall.key);
      try {
        if (!await org.ownTurn('chief',prompt,{signal,stall})) store.setSetting(key,undefined);
      } catch {
        if (!signal.aborted) store.appendEvent('wave.control_report',{waveId,agentId:'chief',
          text:'未能通知 Chief，请核对已暂停的分支 '+stall.targets.map(t=>t.taskId).join('、')+'。'});
      }
    });
    return true;
  }

  // Persist the request until a Chief turn has had a chance to decide. An
  // unavailable Chief, a failed turn or a plain reply never restarts the task.
  private reviewStop(task:StoredTask,review:StopReview) {
    const {org}=this,{store}=org;
    this.own('chief',async signal=>{
      if (!org.reconciliationManager.active || !pendingReview(store,review)) return;
      const {taskId,waveId,revision,attemptId,intentId}=review;
      const prompt='[STOP_REVIEW] 旧执行已核实停止，交付结果未知。原任务已暂停，由你决定是否继续。'+
        JSON.stringify({taskId,waveId,revision,attemptId,member:task.assignee,assignment:task.acceptanceCriteria.slice(0,1800)})+
        '。核对已有成果、文件、Git 和外部操作，避免重复执行。用 agora_task 的 status 排障，传 taskId、revision 和 action=resume 恢复，或 action=pause 保持暂停。'+
        '本轮只做调度，不代替原任务执行。简述决定和理由。';
      let state:StopReview['state']='failed';
      try {
        const result=await org.ownTurn('chief',prompt,{signal,stopReview:review});
        if (!result) return; // Another turn took the session first.
        if (result.type==='turn.completed') state='notified';
      } catch(error) {
        if (signal.aborted) return;
        logFailure('contact','未能通知 Chief 核验结果')(error);
      }
      if (signal.aborted || !pendingReview(store,review)) return;
      // Retry a failed notification once, never an explicit decision or a
      // successful Chief turn that chose not to act. Persist across restarts.
      const retryAt=state==='failed' && review.state==='pending' ? store.now()+5000 : null;
      store.transaction(()=>{
        store.setSetting('stopReview:'+taskId,{...review,state,retryAt});
        store.appendEvent('task.stop_review',{waveId,taskId,attemptId,revision,state});
        store.appendEvent('wave.control_report',{waveId,agentId:'chief',
          text:taskId+(retryAt ? ' 未能通知 Chief，稍后再试一次。' :
            (state==='failed'?' 未能通知 Chief，继续暂停。':' 已通知 Chief，尚未恢复。')+'请核对已有成果后决定是否恢复。')});
      });
    });
  }

  // Words for a task without a turn under way, one that waits for its job or waits with its progress saved, reach its
  // member in its own session once it is free, and only once. The task reads them too, at its next turn.
  private hear() {
    const org=this.org,{store}=org;
    const byTask=new Map<string,{task:StoredTask;words:Words[]}>();
    for (const d of store.listInboxDeliveries({status:'queued'})) {
      const m=store.message(d.messageId),meta=m?.metadata;
      const task=typeof meta?.targetTask==='string' ? store.getTask(meta.targetTask) : null;
      if(!m || !task || task.assignee!==d.recipientAgentId || meta?.targetRevision!==task.revision ||
        store.getSetting<string[]>('heard:'+task.taskId)?.includes(d.messageId)) continue;
      const entry=byTask.get(task.taskId)??{task,words:[]};
      entry.words.push({from:m.fromActor,text:d.body,id:d.messageId});
      byTask.set(task.taskId,entry);
    }
    for (const {task,words} of byTask.values()) {
      const agentId=task.assignee;
      if(!agentId || !this.free(agentId) || store.goalControl(task.waveId).paused || userPaused(store,task)) continue;
      const p=checkpoint(store,task.taskId);
      const exec=org.waitingTask(agentId,task.taskId);
      // Saved progress waits for whoever it names, or for anyone in the goal. The user and Chief may always say go on.
      const may=(from:ActorKey)=>from.startsWith('user:') || (from.startsWith('agent:') &&
        (!p?.wakeBy || p.wakeBy===from.slice(6) || store.getPrincipal(from.slice(6))?.role==='chief'));
      const heard=exec ? words : task.status==='paused' && p?.state==='waiting' && !p.recipient && p.revision===task.revision ?
        words.filter(w=>may(w.from)) : [];
      if(!heard.length) continue;
      const queued=new Set(store.listInboxDeliveries({recipientAgentId:agentId,status:'queued'}).map(d=>d.messageId));
      store.setSetting('heard:'+task.taskId,[...(store.getSetting<string[]>('heard:'+task.taskId)??[]).filter(id=>queued.has(id)),
        ...heard.map(w=>w.id)]);
      const said=JSON.stringify(heard.map(w=>({from:w.from,text:w.text})));
      const reply=[...new Set(heard.map(w=>w.from))].map(actor=>({actor,wave:task.waveId}));
      if(exec) {
        const job=currentJob(store,task.taskId);
        this.own(agentId,signal=>org.ownTurn(agentId,'[JOB] 你在等任务 '+task.taskId+' 的后台作业时收到消息 '+said+
          '。可用 agora_collaborate(action="job",jobAction="status",taskId) 查看作业，jobAction="stop" 加 jobId 停止。需要收尾时用 checkpoint '+
          '加 taskId、text 和 stopJobs:true 保存进度并停止作业。继续等作业就直接答复理由，答复会转给发信人。消息也会在任务的下一轮送达。'+
          '不能替用户授权或改变其他任务。'+JSON.stringify({job:{id:job?.id,status:job?.status,startedAt:job?.startedAt},criteria:task.acceptanceCriteria}),
          {signal,replyTo:reply}).catch(logFailure('contact',agentId+' 没能处理作业期间的消息')));
      } else this.wake(p!,task,said,reply);
    }
  }

  // A waiting member decides itself whether the words are reason to go on. No word can lift a user or goal hold.
  private wake(point:Checkpoint,task:StoredTask,said:string,reply:{actor:ActorKey;wave:string}[]) {
    const {org}=this;
    this.own(point.author,signal=>org.ownTurn(point.author,'[WAKE] 你的任务 '+task.taskId+' 保存了进度，正在等待。收到消息 '+said+
      '。需要继续时用 agora_collaborate(action="resume",taskIds=['+JSON.stringify(task.taskId)+'],checkpointId='+JSON.stringify(point.id)+
      ',text=依据)，任务会在原会话里接着做，消息也会送达。否则直接答复原因，答复会转给发信人。同伴不能解除用户暂停。'+
      JSON.stringify({progress:point.text,wakeBy:point.wakeBy,criteria:task.acceptanceCriteria}),{signal,replyTo:reply})
      .catch(logFailure('contact',point.author+' 没能处理唤醒')));
  }

  // A member that cannot take a turn now does not keep trying. Whoever wrote learns that the message is still unread.
  private unread(name:string,error:unknown) {
    const {store}=this.org;
    store.transaction(()=>{
      for(const d of store.listInboxDeliveries({recipientAgentId:name,status:'queued'})){
        if(!store.message(d.messageId)?.metadata?.standalone)continue;
        const lease='contact:'+d.messageId;
        if(!store.leaseSpecificInboxDelivery({...d,turnLease:lease,leaseAttemptId:lease}))continue;
        store.markInboxLeasesUnknown(lease,'成员未能读取留言');
        store.appendEvent('wave.control_report',{agentId:'chief',text:name+' 尚未读取留言 '+d.messageId+
          (error instanceof Error && error.message ? ' · '+error.message.slice(0,200) : '')});
      }
    });
  }

  // An idle recipient looks at a transfer in its own session and takes it, or not.
  private offer(point:Checkpoint) {
    const org=this.org,{store}=org;
    const t=store.getTask(point.taskId);
    const agentId=point.recipient;
    if (!t || !agentId) return;
    const open=()=>{const p=checkpoint(store,t.taskId);return p?.id===point.id && p.state==='offered'};
    this.own(agentId,async signal=>{
      if(!open())return;
      const ev=await org.ownTurn(agentId,'[HANDOFF] '+point.author+' 请求把任务 '+t.taskId+' 移交给你。核对进度和仍需跟进的依赖，可以查代码和日志。'+
        '决定后用 agora_collaborate(action="accept" 或 "decline",taskIds=['+JSON.stringify(t.taskId)+'],checkpointId='+JSON.stringify(point.id)+
        ',text=依据)。本轮不执行原任务，接手后任务转给你继续。'+
        JSON.stringify({progress:point.text,pending:point.pending,criteria:t.acceptanceCriteria,repoWrite:t.repoWrite}),{signal})
        .catch(error=>{logFailure('contact',agentId+' 没能处理移交')(error);return null});
      // A turn that never started leaves the offer for the next check. One that ended without a decision leaves the
      // task and its progress with whoever handed it out.
      if(ev===undefined || signal.aborted || !open())return;
      store.setSetting('offerFailed:'+point.id,true);
      store.appendEvent('wave.control_report',{waveId:t.waveId,agentId:'chief',text:'任务 '+t.taskId+' 的移交未确认，原负责人和进度保留，请协调。'});
    });
  }
}
