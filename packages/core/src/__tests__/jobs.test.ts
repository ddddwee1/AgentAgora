import {expect,it,vi} from 'vitest';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {makeGitWorkspace,addWorker} from './reliability-fixtures.js';
import {coordinationSummary} from '../runtime/observations.js';
import {currentJob,groupAlive} from '../runtime/jobs.js';
import {collaborate} from '../runtime/collaborate.js';

it.runIf(process.platform==='linux')('distinguishes an exited process awaiting reaping from a live process group',async()=>{
  const child=spawn(process.execPath,['-e','process.exit(0)'],{detached:true,stdio:'ignore'});
  const id=child.pid!;
  const reaped=new Promise<void>(resolve=>child.once('exit',()=>resolve()));
  try {
    // Stay on this tick so libuv cannot reap the child before the observation.
    const until=Date.now()+3000;
    const pause=new Int32Array(new SharedArrayBuffer(4));
    const state=()=>{
      const info=readFileSync('/proc/'+id+'/stat','utf8');
      return info.slice(info.lastIndexOf(')')+2).charAt(0);
    };
    while (state()!=='Z' && Date.now()<until) Atomics.wait(pause,0,0,5);
    expect(state()).toBe('Z');
    expect(process.kill(-id,0)).toBe(true);
    expect(groupAlive(id)).toBe(false);
  }finally{await reaped}
});

function lab(){
  const env=makeGitWorkspace();
  const {org}=env,{store}=org;
  const who=addWorker(org,'worker');
  store.createWave({waveId:'wave-job',goal:'long'});
  store.createTask({waveId:'wave-job',taskId:'task-work',assignee:'worker',projectId:'main',title:'run',acceptanceCriteria:'check'});
  store.setSetting('resource:task-work',{name:'board',access:'exclusive'});
  const run=(args:Record<string,unknown>,id='run')=>collaborate(org,who,id,{action:'job',...args}) as {jobId:string};
  return {env,org,store,run};
}

it('starts an owned command once, waits without polling a model, and resumes with its actual log',async()=>{
  const {env,store,org,run}=lab();
  let calls=0,receipt='',replayed=false;
  env.setTurnHandler(async t=>{
    if(++calls===1) {
      const args={jobAction:'start',argv:[process.execPath,'-e','console.log("measured");setTimeout(()=>{},300)']};
      const job=run(args);
      replayed=run(args).jobId===job.jobId;
      expect(()=>collaborate(org,store.getPrincipal('worker')!,'premature',{action:'checkpoint',text:'in progress'}))
        .toThrow(/自动接续/);
      expect(store.getSetting('checkpoint:task-work')).toBeUndefined();
    } else receipt=t.prompt;
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',
      finalText:calls===1?'job started':'done。',report:calls===1?undefined:{}});
  });
  const running=org.runWave('wave-job',{maxTicks:5});
  await vi.waitFor(()=>expect(currentJob(store,'task-work')?.status).toBe('running'));
  expect(store.heldResources()).toHaveLength(1);
  expect(store.listDirectoryLocks()).toHaveLength(1);
  expect((await running).status).toBe('succeeded');
  expect(calls).toBe(2);
  expect(replayed).toBe(true);
  const job=currentJob(store,'task-work')!;
  expect(job).toMatchObject({exitCode:0,status:'exited'});
  expect(readFileSync(job.log!,'utf8')).toContain('measured');
  expect(receipt).toContain(job.id);
  expect(store.heldResources()).toHaveLength(0);
});

it('pauses an hours-long command without waiting for normal completion or claiming delivery',async()=>{
  const {env,store,org,run}=lab();
  env.setTurnHandler(async t=>{
    run({jobAction:'start',argv:[process.execPath,'-e','setTimeout(()=>{},36000000)']});
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:''});
  });
  const pending=org.runWave('wave-job',{maxTicks:4});
  await vi.waitFor(()=>expect(store.activity.get('task-work')?.phase).toBe('后台作业执行中'));
  org.controlGoal('user:cli','pause',{action:'pause',waveId:'wave-job'});
  const outcome=await pending;
  expect(outcome.status).toBe('paused');
  expect(currentJob(store,'task-work')?.status).toBe('exited');
  expect(store.listAttempts('task-work')).toHaveLength(1);
  expect(store.listArtifacts()).toHaveLength(0);
  expect(store.listDirectoryLocks()).toEqual([]);
  expect(store.heldResources()).toEqual([]);
});

it('keeps the original lease when an external job has no stop receipt',async()=>{
  const {env,store,org,run}=lab();
  env.setTurnHandler(async t=>{
    run({jobAction:'external',externalId:'compute-42'});
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'ok。',report:{}});
  });
  const pending=org.runWave('wave-job');
  await vi.waitFor(()=>expect(store.activity.get('task-work')?.phase).toBe('后台作业执行中'));
  org.controlGoal('user:cli','stop',{action:'pause',waveId:'wave-job'});
  await pending;
  expect(store.getTask('task-work')?.status).toBe('needs_reconciliation');
  expect(store.listArtifacts()).toEqual([]);
  expect(store.listDirectoryLocks()[0]?.status).toBe('reconciliation_protected');
  expect(store.heldResources()[0]?.uncertain).toBe(true);
  const restored=await env.restart();
  expect(restored.store.heldResources()[0]?.uncertain).toBe(true);
});

it('processes a new user instruction during a local job and saves a recoverable checkpoint',async()=>{
  const {env,store,org,run}=lab();
  const said:string[]=[];
  env.setTurnHandler(async t=>{
    // The member hears the user in its own session, looks at its job and saves its progress there.
    if(t.prompt.startsWith('[JOB]')){
      expect(t.prompt).toContain('保存当前进度');
      const who=store.getPrincipal('worker')!;
      const {jobs}=collaborate(org,who,'look',{action:'job',jobAction:'status',taskId:'task-work'}) as {jobs:{status:string}[]};
      said.push(jobs.map(j=>j.status).join());
      expect(()=>collaborate(org,who,'accidental',{action:'checkpoint',taskId:'task-work',text:'还在运行'})).toThrow(/stopJobs/);
      expect(currentJob(store,'task-work')?.status).toBe('running');
      collaborate(org,who,'save',{action:'checkpoint',taskId:'task-work',text:'批次 4 已保存',stopJobs:true});
    } else run({jobAction:'start',argv:[process.execPath,'-e','setTimeout(()=>{},36000000)']});
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'已保存'});
  });
  const pending=org.runWave('wave-job',{maxTicks:4});
  try{
    await vi.waitFor(()=>expect(store.activity.get('task-work')?.phase).toBe('后台作业执行中'));
    await org.intervene('user:cli','worker','保存当前进度');
    await vi.waitFor(()=>expect(currentJob(store,'task-work')?.status).toBe('exited'));
  } finally {org.jobs.shutdown()}
  expect((await pending).status).toBe('paused');
  expect(store.getSetting('checkpoint:task-work')).toMatchObject({state:'waiting',text:'批次 4 已保存'});
  expect(store.listDirectoryLocks()).toEqual([]);
  expect(said).toEqual(['running']);
  // The answer reaches the user, and the words still wait for the task's next turn.
  expect(store.listChannelMessages().filter(m=>m.toActor==='user:cli').map(m=>[m.fromActor,m.body])).toEqual([['agent:worker','已保存']]);
  expect(store.listInboxDeliveries({recipientAgentId:'worker',status:'queued'}).map(d=>d.body)).toEqual(['[human_override] 保存当前进度']);
});

it('lets the member keep waiting for its job, and the task still reads the words at its next turn',async()=>{
  const {env,store,org,run}=lab();
  let started=false,next='';
  env.setTurnHandler(async t=>{
    const done=(finalText:string,report?:object)=>t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),
      type:'turn.completed',finalText,report});
    if(t.prompt.startsWith('[JOB]'))return done('作业快结束了，结束后记录');
    if(!started){started=true;run({jobAction:'start',argv:[process.execPath,'-e','setTimeout(()=>{},1500)']});return done('')}
    next=t.prompt;
    done('已记录耗时',{});
  });
  const pending=org.runWave('wave-job',{maxTicks:6});
  await vi.waitFor(()=>expect(store.activity.get('task-work')?.phase).toBe('后台作业执行中'));
  await org.intervene('user:cli','worker','顺便记录耗时');
  expect((await pending).status).toBe('succeeded');
  expect(next).toContain('顺便记录耗时');
  expect(store.listChannelMessages().filter(m=>m.toActor==='user:cli').map(m=>m.body)).toEqual(['作业快结束了，结束后记录']);
});

it('lets a member waiting for its job read a message left for it, once, in its own session',async()=>{
  const {env,store,org,run}=lab();
  store.createWave({waveId:'other',goal:'later'});
  let started=false,read=0;
  env.setTurnHandler(async t=>{
    const done=(finalText:string,report?:object)=>t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),
      type:'turn.completed',finalText,report});
    if(t.prompt.startsWith('[MESSAGES]')){read++;return done('作业跑完再看')}
    if(!started){started=true;run({jobAction:'start',argv:[process.execPath,'-e','setTimeout(()=>{},800)']});return done('')}
    done('完成',{});
  });
  const pending=org.runWave('wave-job',{maxTicks:6});
  await vi.waitFor(()=>expect(store.activity.get('task-work')?.phase).toBe('后台作业执行中'));
  org.sendChannelMessage({fromActor:'user:cli',toAgentId:'worker',scopeId:'project:main',body:'有空看看另一个目标',contact:true,waveId:'other'});
  expect((await pending).status).toBe('succeeded');
  expect(read).toBe(1);
  expect(store.listChannelMessages().filter(m=>m.toActor==='user:cli').map(m=>m.body)).toEqual(['作业跑完再看']);
});

it('retains a saved checkpoint across a lost external stop receipt and daemon restart',async()=>{
  const {env,org,run,store}=lab();
  env.setTurnHandler(async t=>{
    run({jobAction:'external',externalId:'batch-75'});
    const save=(stopJobs?:boolean)=>collaborate(org,store.getPrincipal('worker')!,'progress',
      {action:'checkpoint',text:'第 4 批已保存，待确认外部结果',stopJobs});
    expect(()=>save()).toThrow(/stopJobs/);
    expect(currentJob(store,'task-work')?.status).toBe('running');
    save(true);
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:''});
  });
  expect(await org.runWave('wave-job')).toMatchObject({reason:'needs_reconciliation'});
  const restored=await env.restart();
  expect(restored.store.heldResources()).toHaveLength(1);
  expect(await restored.reconciliationManager.confirmStopped('user:cli','verified','task-work')).toMatchObject({status:'paused'});
  expect(restored.store.getSetting('checkpoint:task-work')).toMatchObject({revision:1,state:'waiting',text:'第 4 批已保存，待确认外部结果'});
  expect(currentJob(restored.store,'task-work')).toMatchObject({status:'exited',external:'batch-75'});
  expect(restored.store.listAttempts('task-work')).toHaveLength(1);
  expect(restored.store.heldResources()).toHaveLength(0);
});

it('yields the member and model slot while several jobs retain the original lease and accept later receipts',async()=>{
  const {env,store,org,run}=lab();
  const open:string[]=[];
  let returned='';
  env.setTurnHandler(async t=>{
    const id=org.getActiveExecutionContextForAgent('worker')!.taskId;
    if(id==='task-answer'){
      for(const jobId of open)run({jobAction:'receipt',taskId:'task-work',jobId,text:'scheduler confirmed exit'},jobId);
    }else if(!open.length){
      for(const externalId of ['alpha','beta'])open.push(run({jobAction:'external',externalId},externalId).jobId);
    }else returned=t.prompt;
    t.emit({type:'turn.completed',hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),
      finalText:'ok',report:returned || id==='task-answer'?{}:undefined});
  });
  const pending=org.runWave('wave-job',{maxTicks:6});
  try{
    await vi.waitFor(()=>expect(store.activity.get('task-work')?.phase).toBe('后台作业执行中'));
    expect(org.scheduler.getStatusSnapshot(store).execution.active).toBe(0);
    expect(coordinationSummary(store,store.getTask('task-work')!)?.job).toContain('2 项未结束');
    expect(org.isAgentBusy('worker')).toBe(false);
    expect(store.listDirectoryLocks()).toHaveLength(1);
    expect(store.heldResources()).toHaveLength(1);
    store.createWave({waveId:'answer',goal:'check'});
    store.createTask({waveId:'answer',taskId:'task-answer',title:'check',acceptanceCriteria:'status',assignee:'worker',projectId:'main',repoWrite:false});
    expect((await org.runWave('answer')).status).toBe('succeeded');
  }finally{org.jobs.shutdown()}
  expect((await pending).status).toBe('succeeded');
  for(const id of open)expect(returned).toContain(id);
  expect(store.heldResources()).toHaveLength(0);
});

it('lets Chief stop only the selected local job with a live handle and a matching task revision',async()=>{
  const {env,store,org,run}=lab();
  const {chiefTask}=await import('../runtime/chief-task.js');
  const chief=store.getPrincipal('chief')!;
  const chat=vi.spyOn(org,'inChat').mockReturnValue(true);
  const call=(args:Record<string,unknown>)=>chiefTask(org,chief,'stop-test',{action:'stop_job',taskId:'task-work',revision:1,...args});
  let id='';
  env.setTurnHandler(async t=>{
    if(!id)id=run({jobAction:'start',argv:[process.execPath,'-e','console.log("private log");setTimeout(()=>{},60000)']}).jobId;
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'ok。',report:{}});
  });
  const pending=org.runWave('wave-job');
  try {
    await vi.waitFor(()=>expect(currentJob(store,'task-work')?.status).toBe('running'));
    expect(()=>call({jobId:id,revision:99})).toThrow(/revision/);
    expect(()=>call({jobId:'other'})).toThrow(/jobId/);
    await vi.waitFor(()=>expect(readFileSync(currentJob(store,'task-work')!.log!,'utf8')).toContain('private log'));
    const status=call({action:'status'});
    expect(status).toMatchObject({quietAfterMs:900000,jobs:[{jobId:id,status:'running',external:false,startedAt:expect.any(Number),
      elapsedMs:expect.any(Number),logBytes:12,lastOutputAt:expect.any(Number),aliveProcs:1}]});
    expect(JSON.stringify(status)).not.toContain('private log');
    expect(JSON.stringify(status)).not.toContain(currentJob(store,'task-work')!.log);
    expect(call({jobId:id})).toMatchObject({requested:true});
    expect(call({jobId:id})).toMatchObject({requested:true});
    await vi.waitFor(()=>expect(currentJob(store,'task-work')?.status).toBe('exited'));
    expect(store.listEventsAfter(0).filter(e=>e.eventType==='task.chief_action')).toHaveLength(1);
  }finally{
    chat.mockRestore();
    org.jobs.shutdown();
    await pending;
  }
});

it.skipIf(process.platform==='win32')('waits for the last child after a failed leader, then releases the resource in the same turn',async()=>{
  const {env,store,org,run}=lab();
  const worker=store.getPrincipal('worker')!;
  const release=()=>collaborate(org,worker,'release',{action:'release',resource:'board'});
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve});
  env.setTurnHandler(async t=>{
    run({jobAction:'start',argv:['/bin/sh','-c','sleep 0.5 & exit 1']});
    await gate;
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'done',report:{}});
  });
  const wave=org.runWave('wave-job',{maxTicks:2});
  try {
    await vi.waitFor(()=>expect(currentJob(store,'task-work')?.exitCode).toBe(1));
    expect(()=>release()).toThrow(/作业尚未结束/);
    expect(store.heldResources()).toHaveLength(1);
    run({jobAction:'start',argv:[process.execPath,'-e','process.exit(0)']},'later');
    await vi.waitFor(()=>expect(org.jobs.list().at(-1)?.exitCode).toBe(0));
    await vi.waitFor(()=>expect(store.getSetting<{status:string}[]>('job:task-work')?.[0]?.status).toBe('exited'),{timeout:3000});
    expect(run({jobAction:'status'},'check')).toMatchObject({jobs:[{status:'exited',exitCode:1},{status:'exited',exitCode:0}]});
    expect(release()).toMatchObject({released:true});
    expect(store.heldResources()).toHaveLength(0);
  } finally {
    finish();
    await wave;
  }
  expect(store.listExecutionIntents({status:'needs_reconciliation'})).toEqual([]);
});

it.skipIf(process.platform==='win32')('refreshes old unknown local jobs without lifting any other job or restarting the task',async()=>{
  const {env,store,org,run}=lab();
  const {chiefTask}=await import('../runtime/chief-task.js');
  const child=spawn(process.execPath,['-e','process.exit(1)'],{detached:true,stdio:'ignore'});
  await new Promise<void>(resolve=>child.once('exit',()=>resolve()));
  const taskId='task-work', key='job:'+taskId;
  let finish!:()=>void;
  const gate=new Promise<void>(resolve=>{finish=resolve});
  env.setTurnHandler(async t=>{
    await gate;
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'done',report:{}});
  });
  const pending=org.runWave('wave-job');
  const chat=vi.spyOn(org,'inChat').mockImplementation(agent=>agent==='chief');
  try {
    await vi.waitFor(()=>expect(org.getActiveExecutionContextForAgent('worker')).toBeTruthy());
    const {attemptId}=org.getActiveExecutionContextForAgent('worker')!;
    const job={taskId,attemptId,revision:1,pid:child.pid,exitCode:1,status:'unknown'};
    const chief=(action:string)=>chiefTask(org,store.getPrincipal('chief')!,action,{action,taskId,revision:1});
    const worker=(action:string)=>collaborate(org,store.getPrincipal('worker')!,action,{action,resource:'board'});
    for (const action of ['status','recover','worker','probe','list','stop','stop_job','release']) {
      store.setSetting(key,[{...job,id:action},{...job,id:'later',status:'exited',exitCode:0}]);
      if (action==='worker') expect(run({jobAction:'status'},'status')).toMatchObject({jobs:[{status:'exited'},{status:'exited'}]});
      else if (action==='stop') expect(run({jobAction:'stop',jobId:action},'stop-old')).toMatchObject({requested:false,status:'exited'});
      else if (action==='stop_job') expect(chiefTask(org,store.getPrincipal('chief')!,action,{action,taskId,jobId:action,revision:1}))
        .toMatchObject({requested:false,task:{jobs:[{status:'exited'},{status:'exited'}]}});
      else if (action==='probe') expect(org.jobs.stillRunning(taskId,attemptId)).toBe(false);
      else if (action==='list') expect(org.jobs.list().every(j=>j.status==='exited')).toBe(true);
      else if (action==='release') expect(worker('release')).toMatchObject({released:true});
      else chief(action);
      expect(store.getSetting(key)).toMatchObject([{id:action,status:'exited',exitCode:1,receipt:expect.stringContaining('进程组退出')},{exitCode:0}]);
    }
    expect(store.listAttempts(taskId)).toHaveLength(1);
    // A foreign attempt must not hide an unresolved job in the current attempt.
    store.setSetting(key,[{...job,id:'older',attemptId:'old',pid:undefined},
      {...job,id:'ext',external:'other-host'}, {...job,id:'missing',pid:undefined}]);
    expect(()=>worker('claim')).toThrow(/作业尚未结束/);
    expect(org.jobs.list().map(j=>j.status)).toEqual(['unknown','unknown','unknown']);
    expect(()=>run({jobAction:'stop',jobId:'missing'},'stop')).toThrow(/历史 PID/);
  } finally {
    store.setSetting(key,[]);
    chat.mockRestore();
    finish();
    await pending;
  }
});

it.skipIf(process.platform==='win32')('keeps a surviving child under daemon control while the member waits',async()=>{
  const {env,org,store,run}=lab();
  const {chiefTask}=await import('../runtime/chief-task.js');
  const chat=vi.spyOn(org,'inChat').mockReturnValue(true);
  let id='';
  env.setTurnHandler(async t=>{
    if (!id) id=run({jobAction:'start',argv:['/bin/sh','-c','sleep 10 & exit 1']}).jobId;
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'done',report:{}});
  });
  const pending=org.runWave('wave-job');
  try {
    await vi.waitFor(()=>expect(currentJob(store,'task-work')).toMatchObject({status:'running',exitCode:1}));
    expect(store.heldResources()).toHaveLength(1);
    expect(chiefTask(org,store.getPrincipal('chief')!,'stop-tail',{action:'stop_job',revision:1,taskId:'task-work',jobId:id}))
      .toMatchObject({requested:true});
    await vi.waitFor(()=>expect(currentJob(store,'task-work')).toMatchObject({status:'exited',exitCode:1}),{timeout:3000});
  } finally {
    chat.mockRestore();
    org.jobs.shutdown();
    await pending;
  }
  expect(store.listExecutionIntents({status:'needs_reconciliation'})).toEqual([]);
});

it.skipIf(process.platform==='win32')('escalates an explicit stop of a TERM-resistant local job and waits for actual exit',async()=>{
  const {env,store,org,run}=lab();
  env.setTurnHandler(async t=>{
    run({jobAction:'start',argv:[process.execPath,'-e',
      'process.on("SIGTERM",()=>{}); console.log("ready"); setTimeout(()=>{},30000)']});
    t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:''});
  });
  const wave=org.runWave('wave-job');
  try {
    const job=()=>currentJob(store,'task-work')!;
    await vi.waitFor(()=>expect(readFileSync(job().log!,'utf8')).toContain('ready'),{timeout:3000});
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    org.controlGoal('user:cli','stop',{action:'pause',waveId:'wave-job'});
    vi.advanceTimersByTime(7999);
    expect(job().status).toBe('stopping');
    expect(groupAlive(job().pid!)).toBe(true);
    expect(store.heldResources()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(job().status).toBe('stopping');
    vi.useRealTimers();
    await vi.waitFor(()=>expect(job().status).toBe('exited'),{timeout:3000});
  } finally {
    vi.useRealTimers();
    const pid=currentJob(store,'task-work')?.pid;
    if (pid && org.jobs.busy) try { process.kill(-pid,'SIGKILL'); } catch { /* already exited */ }
    await wave;
  }
  expect(store.heldResources()).toHaveLength(0);
});
