import { randomUUID } from 'node:crypto';
import type { CaptureSummary } from '@agora/protocol';
import type { AgoraOrchestrator } from '../orchestrator.js';
import { collectEvidence } from './evidence.js';
import { captureLibrary,reviewPrompt,type SavedLesson,type CaptureResult } from './capture-library.js';
import { libraryHome } from './home.js';
import { recordProgress } from '../runtime/progress.js';
import { reviewOnce } from './review.js';

type Job={
  waveId:string; key:string; identity:string; at:number; tries:number;
  summary:CaptureSummary; items:SavedLesson[]; sharing?:'off'|'ask'|'allow';
};
const empty=():CaptureSummary=>({state:'queued',created:0,updated:0,notes:0,corrections:0,
  duplicates:0,insufficient:0,sources:[],published:0,pending:0});
const terminal=['succeeded','partial_success','failed'];
const keyFor=(id:string)=>'kb.capture:'+id;

// Jobs live with the workspace. The receipt lives with its drafts, in the
// same SQLite commit. Reopening between these commits only replays the receipt.
export class KnowledgeCapture {
  private timer?:ReturnType<typeof setTimeout>;
  private running?:Promise<void>;
  private controller?:AbortController;
  private enabled=false;
  private paused=false;

  constructor(private org:AgoraOrchestrator) {}
  get busy(){return !!this.running;}

  private library(signal:AbortSignal,reading=false) {
    const {store,workspaceId}=this.org,project=store.project;
    return captureLibrary({home:libraryHome(),workspace:workspaceId,project:project.projectId,projectEpoch:project.epoch,
      signal,agent:true,operator:false,guard:()=>{
        if (store.project.epoch!==project.epoch || (!reading && (this.paused || !this.org.config.knowledge.autoCapture)))
          throw new Error('capture disabled');
      }});
  }

  // The daemon starts this only after all workspaces and upgrade checks are ready.
  start() {
    this.enabled=true;
    this.paused=false;
    for (const waveId of this.org.store.armedCaptures()) this.settle(waveId);
    this.schedule();
  }

  arm(waveId:string) {
    this.yieldToUser();
    if(!this.enabled || !this.org.config.knowledge.autoCapture) return;
    const wave=this.org.store.getWave(waveId);
    if(wave && !terminal.includes(wave.status)&&!wave.cancelledByUser)
      this.org.store.setSetting('kb.armed:'+waveId,true);
  }

  settle(waveId:string) {
    const {store,config}=this.org;
    if(!this.enabled || !store.getSetting('kb.armed:'+waveId)) return;
    const wave=store.getWave(waveId);
    if(!wave || wave.cancelledByUser || wave.status==='cancelled') {
      store.setSetting('kb.armed:'+waveId,undefined);
      return;
    }
    if(!terminal.includes(wave.status)) return;
    const job:Job={waveId,key:'',identity:'',tries:0,at:this.org.clock.now(),summary:empty(),items:[]};
    try {
      if(!config.knowledge.autoCapture) return;
      const data=collectEvidence(store,waveId,config.knowledge);
      if (!data) {
        if(!store.getSetting(keyFor(waveId)))this.finish(job,'skipped','没有可复用的已核实材料');
        return;
      }
      job.key=data.key;
      const old=store.getSetting<Job>(keyFor(waveId));
      if(old?.key===job.key) return;
      const library=this.library(new AbortController().signal);
      job.identity=library.identity;
      job.sharing=config.knowledge.autoPublish?library.sharing:'off';
      this.record(job);
      this.schedule();
    } catch {
      this.finish(job,'failed','知识库暂不可用');
    } finally {store.setSetting('kb.armed:'+waveId,undefined);}
  }

  private record(job:Job) {
    const {store}=this.org;
    store.transaction(()=>{
      store.setSetting(keyFor(job.waveId),job);
      store.appendEvent('knowledge.capture',{waveId:job.waveId,summary:job.summary});
    });
  }
  private finish(job:Job,state:CaptureSummary['state'],reason?:string) {
    job.summary.state=state;
    job.summary.reason=reason;
    this.record(job);
  }

  private schedule(ms=1500) {
    if(this.timer || !this.enabled || this.paused || this.running) return;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.runNext().catch(()=>{});},ms);
    this.timer.unref();
  }

  yieldToUser() {
    this.controller?.abort();
  }
  pause() {
    this.paused=true;
    clearTimeout(this.timer);
    this.timer=undefined;
    this.yieldToUser();
  }
  async stop() {
    this.pause();
    this.enabled=false;
    await this.running?.catch(()=>{});
  }

  async runNext(){
    if(!this.enabled || this.paused || this.running) return;
    const org=this.org, scheduler=org.scheduler;
    const job=org.store.nextCapture<Job>();
    if(!job) return;
    if(!org.config.knowledge.autoCapture){
      this.finish(job,'skipped','已关闭自动整理');
      this.schedule();
      return;
    }
    if(org.inChat('chief') || org.isAgentBusy('chief') || org.models.holds.some(m=>m.agentId==='chief') ||
        scheduler.hasActiveExecution('interaction')) {this.schedule(4000);return;}
    const leaseId=org.workspaceId+':knowledge-'+randomUUID();
    if(!scheduler.canReserveResidentSlot(leaseId) || !scheduler.tryAcquireSlot({pool:'execution',leaseId})) {
      this.schedule(4000);return;
    }
    const controller=this.controller=new AbortController();
    this.running=this.review(job,leaseId,controller.signal).catch(()=>{
      if(org.store.getSetting<Job>(keyFor(job.waveId))?.key!==job.key)return;
      if(controller.signal.aborted) this.finish(job,'queued');
      else this.finish(job,'failed','整理未完成，原交付不受影响');
    }).finally(()=>{
      scheduler.releaseSlot('execution',leaseId);
      this.controller=undefined;
      this.running=undefined;
      this.schedule();
    });
    return this.running;
  }

  private async review(job:Job,session:string,interrupt:AbortSignal) {
    const org=this.org,{store}=org;
    const signal=AbortSignal.any([interrupt,AbortSignal.timeout(120000)]);
    const options=org.config.knowledge;
    const data=collectEvidence(store,job.waveId,options);
    if(!data || data.key!==job.key) return this.finish(job,'skipped','交付已经改变');
    const library=this.library(signal);
    if(library.identity!==job.identity)return this.finish(job,'skipped','知识来源已变更');
    let result=library.receipt(job.key);
    if(!result) {
      const member=store.getPrincipal('chief');
      const binding=org.chiefBinding();
      if(!member?.active || !binding || job.tries>=2) return this.finish(job,'failed','整理轮次不可用或多次中断');
      const matches=library.related(data.sources);
      const release=await org.scheduler.reserveResidentSlot(session);
      try {
        signal.throwIfAborted();
        job.tries++;
        this.finish(job,'reviewing');
        const started=org.clock.now();
        const decisions=await reviewOnce(org.getProvider(binding.engineKind),session,member,binding,
          reviewPrompt(data.sources,matches,options.maxEntriesPerGoal),signal,
          usage=>recordProgress(store,undefined,binding.engineKind,org.clock.now()-started,usage,binding.model));
        signal.throwIfAborted();
        if(store.getSetting<Job>(keyFor(job.waveId))?.key!==job.key) return;
        if(collectEvidence(store,job.waveId,org.config.knowledge)?.key!==job.key)
          return this.finish(job,'skipped','交付已经改变');
        result=library.save(job.key,data.sources,matches,decisions,Math.min(options.maxEntriesPerGoal,org.config.knowledge.maxEntriesPerGoal));
      } finally {release();}
    }
    this.summarize(job,result);
    if(job.sharing && job.sharing!=='off' && options.autoPublish && org.config.knowledge.autoPublish) {
      for (const item of job.items) {
        // An appended draft can contain earlier local-only findings. Never
        // extend a new grant to a previous revision or an old queued job.
        if(item.action==='update'||item.counterexample||!data.sources.some(s=>s.taskId===item.taskId && !s.negative)) continue;
        if(!org.config.knowledge.autoPublish) break;
        try {item.publication=await library.publish(item,job.sharing);}
        catch {item.publication='check';}
      }
    }
    job.summary.published=job.items.filter(i=>i.publication==='published').length;
    job.summary.pending=job.items.filter(i=>i.publication==='pending'||i.publication==='check').length;
    this.finish(job,job.items.length?'saved':'skipped',job.items.length?undefined:'没有新增的可靠结论');
  }

  private summarize(job:Job,result:CaptureResult){
    job.items=result.items;
    const s=job.summary=empty();
    s.duplicates=result.duplicates;
    s.insufficient=result.insufficient;
    for(const item of job.items){
      if(item.action==='create')s.created++;
      else if(item.action==='update')s.updated++;
      else if(item.action==='note')s.notes++;
      else s.corrections++;
      if(!s.sources.includes(item.taskId))s.sources.push(item.taskId);
    }
  }

  // Local operator and Chief only. Never put these fields in a task snapshot.
  history(waveId?:string,limit=3) {
    const one=waveId&&this.org.store.getSetting<Job>(keyFor(waveId));
    const jobs=waveId?(one?[one]:[]):this.org.store.recentCaptures<Job>(limit);
    return jobs.map(job=>{
      const overview={waveId:job.waveId,at:job.at,...job.summary};
      if (job.items.length) try {
        const lib=this.library(new AbortController().signal,true);
        if(lib.identity===job.identity) return {...overview,entries:lib.details(job.items)};
      } catch { /* An unavailable or different account must not inherit these references. */ }
      return {...overview,entries:[]};
    });
  }
}
