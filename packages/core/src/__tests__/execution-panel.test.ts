import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ReconciliationManager, setExecutionIntentMetadata, inspectTask,
  carriedPrompt, checkConstraints, constraintReview, confirmLimits } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

async function interrupted(options:{paused?:boolean;input?:boolean;failed?:boolean;earlier?:boolean;unknown?:boolean}={}) {
  const env=makeSimpleEnv();
  const {store}=env.orch;
  const wave=store.createWave({goal:'保持兼容'});
  const {taskId}=store.createTask({waveId:wave.waveId,title:'修订接口',projectId:'p1',assignee:'p1/w1',
    acceptanceCriteria:'保留原协议',targetDir:join(env.dir,'p1')});
  store.setSetting('resource:'+taskId,{name:'device',access:'exclusive'});
  const {attemptId}=store.createAttempt({taskId,taskRevision:1,turnId:'first',executorAgentId:'p1/w1'});
  const intentId='intent', targetDir=join(env.dir,'p1');
  const {writeGeneration}=env.orch.lockManager.acquire({taskId,attemptId,intentId,targetDir,holderAgentId:'p1/w1'});
  store.createExecutionIntent({taskId,attemptId,intentId,targetDir,writeGeneration});
  store.updateExecutionIntent(intentId,{status:'dispatched'});
  setExecutionIntentMetadata(store,intentId,{externallyDispatched:true,resumeIntentIds:[],leaseId:null,previousTaskStatus:'ready'});
  store.updateTask(taskId,{status:options.failed?'failed':'running'});
  if (options.paused) env.orch.waitGroupEngine.pauseTask('user:cli','pause',taskId);
  if (options.input) {
    const lease=options.earlier?store.createAttempt({taskId,taskRevision:1,turnId:'earlier',executorAgentId:'p1/w1'}).attemptId:attemptId;
    const msg=await env.orch.intervene('user:cli','p1/w1','不要改表结构');
    store.leaseInboxDeliveries({recipientAgentId:'p1/w1',scopes:['project:p1'],turnLease:'first',leaseAttemptId:lease,
      generation:env.w1.generation});
    if (!options.unknown) {
      store.confirmInboxDeliveriesForAttempt(lease);
      expect(store.getInboxDelivery(msg.messageId,'p1/w1')?.status).toBe('confirmed');
    }
    if (options.earlier) store.updateAttemptStatus(lease,'succeeded');
  }
  const {orch}=await env.restart();
  const manager=orch.reconciliationManager;
  const version=()=>({intentId,expectedWriteGeneration:writeGeneration,seen:manager.inspect(intentId).seen});
  const stop=()=>manager.reconcile('user:cli','seen',{...version(),action:'observe',confirmedStopEvidence:'stopped_partial'});
  return {orch,manager,version,stop,taskId,intentId,attemptId,env};
}

it('exposes a settled task with a protected writer before paging, without changing state or sharing the directory',async()=>{
  const {orch,taskId,stop,manager,version,env}=await interrupted({failed:true,input:true});
  const seq=orch.store.getLatestWorkspaceSeq();
  const snap=orch.buildWorkspaceSnapshot('refresh');
  expect(snap.tasks.find(t=>t.taskId===taskId)).toMatchObject({status:'failed',attention:{execution:1}});
  expect(snap.executionIntents).toEqual([]);
  const web=inspectTask(orch,taskId,false);
  expect(web.recovery[0]).toMatchObject({stopEvidence:'unknown',protected:true,requiresLocal:true});
  expect(JSON.stringify(web)).not.toContain(env.dir);
  expect(JSON.stringify(web)).not.toContain('不要改表结构');
  expect(inspectTask(orch,taskId,true)).toHaveProperty('private');
  expect(orch.store.getLatestWorkspaceSeq()).toBe(seq);
  stop();
  expect(manager.reconcile('user:cli','abort',{...version(),action:'abort'})).toMatchObject({resultingTaskStatus:'failed',lockReleased:true});
});

it('preserves a user pause on retry and rejects stale same-generation evidence, but replays a receipt',async()=>{
  const {orch,taskId,manager,version,stop}=await interrupted({paused:true});
  const stale=version();
  stop();
  expect(orch.store.heldResources()).toHaveLength(0);
  expect(orch.store.listDirectoryLocks()).toHaveLength(1);
  expect(()=>manager.reconcile('user:cli','retry',{...stale,action:'retry-clean'})).toThrow(/过期/);
  const req={...version(),action:'retry-clean' as const};
  expect(manager.reconcile('user:cli','retry',req).resultingTaskStatus).toBe('paused');
  expect(manager.reconcile('user:cli','retry',req).replayed).toBe(true);
  expect(orch.store.getTask(taskId)).toMatchObject({status:'paused',prePauseStatus:'ready',revision:2});
  await expect(orch.dispatchTaskAttempt(taskId,{prompt:'blocked'})).rejects.toThrow();
  orch.waitGroupEngine.unpauseTask('user:cli','unpause',taskId);
  expect(orch.store.getTask(taskId)?.status).toBe('ready');
});

it('serializes by intent and reopens a conflict after timeout without overwriting the manual verdict',async()=>{
  const {orch,intentId}=await interrupted();
  let release!:(value:'stopped_partial')=>void;
  const hook=vi.fn(()=>new Promise<'stopped_partial'>(resolve=>{release=resolve;}));
  const manager=new ReconciliationManager(orch.store,orch.lockManager,{requestExecutionStopAsync:hook,stopTimeoutMs:25,
    onStopConfirmed:i=>orch.scheduler.releaseReconcilingSlot(i.intentId),
    onStopUncertain:i=>orch.scheduler.acquireReconcilingSlot(i.intentId)});
  const request={intentId,action:'request-stop' as const};
  const first=manager.reconcileAsync('user:cli','first',request);
  const duplicate=manager.reconcileAsync('user:cli','first',request);
  await expect(manager.reconcileAsync('user:other','second',request)).rejects.toThrow(/进行/);
  expect(()=>manager.reconcile('user:cli','confirm',{intentId,action:'observe',confirmedStopEvidence:'stopped_complete'})).toThrow(/进行/);
  await first;
  expect((await duplicate).replayed).toBe(true);
  expect(hook).toHaveBeenCalledOnce();
  expect(manager.inspect(intentId)).toMatchObject({stopEvidence:'unknown',stopping:false});
  manager.reconcile('user:cli','confirm',{intentId,action:'observe',confirmedStopEvidence:'stopped_complete'});
  const before=manager.inspect(intentId);
  expect(orch.scheduler.getReconcilingSlotCount()).toBe(0);
  release('stopped_partial');
  await vi.waitFor(()=>expect(manager.inspect(intentId).stopEvidence).toBe('unknown'));
  expect(manager.inspect(intentId).evidenceRevision).toBeGreaterThan(before.evidenceRevision);
  expect(orch.store.heldResources()).toHaveLength(1);
  expect(orch.scheduler.getReconcilingSlotCount()).toBe(1);
  expect(orch.store.listDirectoryLocks()).toHaveLength(1);
});

it('refuses a mismatched lock and rolls back the verdict',async()=>{
  const {orch,manager,stop,version,intentId}=await interrupted();
  stop();
  const lock=orch.store.listDirectoryLocks()[0]!;
  orch.store.deleteDirectoryLock(lock.targetDir,lock.writeGeneration);
  orch.store.insertDirectoryLock({...lock,intentId:'other'});
  expect(()=>manager.reconcile('user:cli','final',{...version(),action:'accept'})).toThrow(/写锁/);
  expect(orch.store.getExecutionIntent(intentId)?.status).toBe('needs_reconciliation');
  expect(orch.store.listDirectoryLocks()[0]?.intentId).toBe('other');
});

it('requires local review even for confirmed steer after accept followed by task retry',async()=>{
  const {orch,stop,version,manager,taskId}=await interrupted({input:true});
  stop();
  expect(()=>manager.reconcile('user:remote:phone','web',{...version(),action:'retry-clean'})).toThrow(/本机/);
  manager.reconcile('user:cli','take',{...version(),action:'accept'});
  const t=orch.store.updateTask(taskId,{status:'ready',bumpRevision:true});
  const {seen,items}=constraintReview(orch.store,t);
  expect(items).toHaveLength(1);
  expect(checkConstraints(orch.store,t)).toBeTruthy();
  await expect(orch.dispatchTaskAttempt(taskId,{prompt:'must block'})).rejects.toThrow();
  confirmLimits(orch.store,taskId,seen,[{id:items[0]!.id,limit:'不改表结构'}]);
  expect(checkConstraints(orch.store,t)).toBeFalsy();
  orch.store.bumpPrincipalGeneration(t.assignee);
  expect(checkConstraints(orch.store,t)).toBeTruthy();
  expect(()=>confirmLimits(orch.store,taskId,seen,[])).toThrow(/变化/);
});
it('uses an explicit resume during reconciliation without clearing the protected lock',async()=>{
  const {orch,manager,version,stop,taskId}=await interrupted({paused:true});
  const previous=version();
  orch.waitGroupEngine.unpauseTask('user:cli','resume',taskId);
  expect(manager.inspect(previous.intentId).paused).toBe(false);
  expect(orch.store.getTask(taskId)?.status).toBe('needs_reconciliation');
  expect(orch.store.listDirectoryLocks()).toHaveLength(1);
  stop();
  expect(manager.reconcile('user:cli','retry',{...version(),action:'retry-clean'}).resultingTaskStatus).toBe('ready');
});

it('reviews earlier confirmed steers after a later interruption and supports explicit removal',async()=>{
  const {orch,manager,taskId,version,stop,attemptId,env}=await interrupted({input:true,earlier:true});
  stop();
  const items=manager.inspect(version().intentId).items;
  expect(items).toHaveLength(1);
  expect(items[0]?.attemptId).not.toBe(attemptId);
  const id=items[0]!.id;
  expect(()=>manager.reconcile('user:cli','retry',{...version(),action:'retry-clean'})).toThrow(/补充/);
  manager.reconcile('user:cli','retry',{...version(),action:'retry-clean',decisions:[{id,limit:'不要改表结构'}]});
  const initial=constraintReview(orch.store,orch.store.getTask(taskId)!);
  expect(initial.needsReview).toBe(false);
  confirmLimits(orch.store,taskId,initial.seen,[{id,limit:null}]);
  expect(()=>confirmLimits(orch.store,taskId,initial.seen,[{id,limit:'旧约束'}])).toThrow(/变化/);
  const prompts:string[]=[];
  env.setTurnHandler(async ctx=>{
    prompts.push(ctx.prompt);
    ctx.emit({type:'message.final',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,text:'done',timestamp:env.clock.now()});
  });
  await orch.dispatchTaskAttempt(taskId,{prompt:'test'});
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain('不要改表结构');
});

it('keeps an undecided input with its original task even through a competing inbox requeue',async()=>{
  const {orch,manager,taskId,version,stop}=await interrupted({input:true,unknown:true});
  const item=manager.inspect(version().intentId).items[0]!;
  const requeue=()=>orch.reconcileInboxDelivery('user:cli','requeue',{
    messageId:item.messageId!,recipientAgentId:item.recipient!,action:'requeue'});
  expect(()=>requeue()).toThrow(/用户补充/);
  stop();
  manager.reconcile('user:cli','done',{...version(),action:'abort'});
  expect(()=>requeue()).toThrow(/用户补充/);
  const {seen}=constraintReview(orch.store,orch.store.getTask(taskId)!);
  confirmLimits(orch.store,taskId,seen,[{id:item.id,limit:null}]);
  expect(orch.store.getInboxDelivery(item.messageId!,item.recipient!)?.status).toBe('unknown');
  expect(orch.store.requeueInboxDelivery(item.messageId!,item.recipient!)).toBeNull();
});
it('does not trust a late stop over a newer live probe or another in-flight request',async()=>{
  const {orch,intentId}=await interrupted();
  const close:((e:'stopped_partial')=>void)[]=[];
  const manager=new ReconciliationManager(orch.store,orch.lockManager,{
    requestExecutionStopAsync:()=>new Promise(resolve=>close.push(resolve)),stopTimeoutMs:35,
    probeExecutionStopEvidence:()=>'running',
    onStopConfirmed:i=>orch.scheduler.releaseReconcilingSlot(i.intentId),
    onStopUncertain:i=>orch.scheduler.acquireReconcilingSlot(i.intentId)});
  const request={intentId,action:'request-stop' as const};
  await manager.reconcileAsync('user:cli','first',request);
  manager.reconcile('user:cli','probe',{intentId,action:'observe'});
  const second=manager.reconcileAsync('user:cli','second',request);
  close[0]!('stopped_partial');
  await new Promise(resolve=>setImmediate(resolve));
  expect(manager.inspect(intentId).stopEvidence).toBe('running');
  expect(orch.scheduler.getReconcilingSlotCount()).toBe(1);
  await second;
  expect(manager.inspect(intentId).stopEvidence).toBe('running');
  expect(orch.store.listDirectoryLocks()).toHaveLength(1);
  expect(()=>manager.reconcile('user:cli','abort',{intentId,action:'abort'})).toThrow(/running/);
});

it('binds a reviewed restriction to a single target revision',async()=>{
  const {orch,manager,taskId,version,stop}=await interrupted({input:true});
  stop();
  const item=manager.inspect(version().intentId).items[0]!;
  manager.reconcile('user:cli','retry',{...version(),action:'retry-clean',decisions:[{id:item.id,limit:'禁止改表'}]});
  expect(checkConstraints(orch.store,orch.store.getTask(taskId)!)).toBeUndefined();
  const next=orch.store.updateTask(taskId,{bumpRevision:true});
  expect(checkConstraints(orch.store,next)).toMatch(/确认/);
  await expect(orch.dispatchTaskAttempt(taskId,{prompt:'old'})).rejects.toThrow();
});
it('blocks a replaced recipient with a previously confirmed steer even without a prior retry',async()=>{
  const env=makeSimpleEnv();
  const {orch}=env;
  const {store}=orch;
  const {waveId}=store.createWave({goal:'test'});
  const task=store.createTask({waveId,title:'check',assignee:'p1/w1',projectId:'p1',acceptanceCriteria:'ok'});
  const {taskId,assignee}=task;
  const deliver=async(text:string,turnId:string)=>{
    const {attemptId}=store.createAttempt({turnId,taskId,taskRevision:1,executorAgentId:assignee});
    await orch.intervene('user:cli',assignee,text);
    store.leaseInboxDeliveries({recipientAgentId:assignee,generation:store.getPrincipal(assignee)!.generation,
      scopes:['project:p1'],turnLease:turnId,leaseAttemptId:attemptId});
    store.confirmInboxDeliveriesForAttempt(attemptId);
    store.updateAttemptStatus(attemptId,'succeeded');
  };
  await deliver('只改 A 表','one');
  expect(checkConstraints(store,task)).toBeUndefined();
  store.bumpPrincipalGeneration(assignee);
  expect(checkConstraints(store,task)).toMatch(/确认/);
  expect(orch.buildWorkspaceSnapshot('refresh').tasks.find(t=>t.taskId===taskId)?.attention?.inputs).toBe(true);
  await expect(orch.dispatchTaskAttempt(taskId,{prompt:'must wait'})).rejects.toThrow();
  const {seen,items}=constraintReview(store,task);
  confirmLimits(store,taskId,seen,[{id:items[0]!.id,limit:'只改 A 表'}]);
  env.clock.advance(100);
  await deliver('A 表也别改','two');
  const prompt=carriedPrompt(store,task,'third',true);
  expect(prompt.match(/只改 A 表/g)).toHaveLength(1);
  expect(prompt.indexOf('A 表也别改')).toBeGreaterThan(prompt.indexOf('只改 A 表'));
  expect(carriedPrompt(store,task,'fourth',false)).toBe('');
  const revise=(limit:string)=>confirmLimits(store,taskId,constraintReview(store,task).seen,[{id:items[0]!.id,limit}]);
  env.clock.advance(100);
  revise('只改 A 表');
  expect(carriedPrompt(store,task,'fresh',true)).toBe(prompt);
  env.clock.advance(100);
  revise('所有表都别改');
  const edited=carriedPrompt(store,task,'next',true);
  expect(edited).not.toContain('只改 A 表');
  expect(edited.indexOf('所有表都别改')).toBeGreaterThan(edited.indexOf('A 表也别改'));
});
