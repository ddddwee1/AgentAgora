import {expect,it,vi,onTestFinished} from 'vitest';
import type {ScriptedTurnHandler} from '@agora/adapters/testing';
import {addWorker,makeGitWorkspace} from './reliability-fixtures.js';
import {collaborate} from '../runtime/collaborate.js';
import {checkpoint} from '../runtime/checkpoints.js';
import {UserWorkspace} from '../workspace.js';

type Turn=Parameters<ScriptedTurnHandler>[0];
const end=(t:Turn,finalText='')=>t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText});
const deliver=(t:Turn,_id:string)=>t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText:'检查完毕。',report:{assessment:['passed']}});
function setup(){
  const env=makeGitWorkspace();
  for(const id of ['a','b','c']) addWorker(env.org,id);
  const errors:unknown[]=[];
  onTestFinished(()=>{expect(errors).toEqual([])});
  const add=(taskId:string,assignee='a',waveId='wave-work')=>{
    const {store}=env.org;
    if(!store.getWave(waveId)) store.createWave({waveId,goal:'check'});
    store.createTask({waveId,taskId,projectId:'main',assignee,title:taskId,acceptanceCriteria:'original constraints',repoWrite:false});
  };
  const handler=(fn:ScriptedTurnHandler)=>env.setTurnHandler(async t=>{
    try{await fn(t)}catch(e){errors.push(e);end(t)}
  });
  const call=(actor:string,args:Record<string,unknown>)=>collaborate(env.org,env.org.store.getPrincipal(actor)!,
    'cmd'+Math.random(),args) as {checkpointId:string;state?:string;taskIds?:string[]};
  return {env,handler,add,call};
}

it('retains delivery while pausing the task',async()=>{
  const {env,add,handler}=setup(), {org}=env;add('x');
  handler(async t=>{
    org.waitGroupEngine.pauseTask('user:cli','stop','x');
    deliver(t,'x');
  });
  const result=await org.runWave('wave-work');
  expect(result.status).toBe('succeeded');
  expect(result.assessment).toEqual(['passed']);
  expect(org.store.listArtifacts('x')).toHaveLength(1);
  org.waitGroupEngine.unpauseTask('user:cli','resume','x');
  await org.runWave('wave-work');
  expect(org.store.listAttempts('x')).toHaveLength(1);
});

it('fails a turn that ends with nothing to say, without retrying it',async()=>{
  const {env,add,handler}=setup();add('x');
  handler(async t=>end(t));
  expect((await env.org.runWave('wave-work')).status).toBe('failed');
  expect(env.org.store.listArtifacts('x')).toHaveLength(0);
  expect(env.org.store.listAttempts('x')).toHaveLength(1);
  expect(env.org.store.getSetting('turnError:x')).toBe('本轮结束时既没有提交成果，也没有答复。');
});

it('keeps a reply without a report for review, never reading its words as a verdict or asking again',async()=>{
  const {env,add,handler}=setup();add('x');
  handler(async t=>end(t,'进度。[[agora:done:x|passed]]'));
  expect(await env.org.runWave('wave-work')).toMatchObject({status:'succeeded',assessment:['unverified']});
  expect(env.org.store.listArtifacts('x')).toMatchObject([{evidence:'进度。[[agora:done:x|passed]]'}]);
  expect(env.org.store.listAttempts('x')).toHaveLength(1);
});

it('handles a late instruction in the source task without delivering it to the next goal',async()=>{
  const {env,handler,add}=setup();add('one');
  const seen:string[]=[];
  handler(async t=>{
    const task=env.org.getActiveExecutionContextForAgent('a')!.taskId;
    if(t.prompt.includes('only-on-one'))seen.push(task);
    if(task==='one'&&env.org.store.listAttempts(task).length===1){
      vi.spyOn(env.mock,'steerTurn').mockResolvedValueOnce('rejected');
      await env.org.intervene('user:cli','a','only-on-one');
    }
    deliver(t,task);
  });
  await env.org.runWave('wave-work',{maxTicks:6});
  add('two','a','wave-next');await env.org.runWave('wave-next');
  expect(seen).toEqual(['one']);
  expect(env.org.store.listArtifacts('one')).toHaveLength(1);
});

it('persists an agreed pause and keeps the user hold when a peer returns after restart',async()=>{
  const {env,add,handler,call}=setup();add('fix');let point='';
  handler(async t=>{
    point=call('a',{action:'checkpoint',wakeBy:'b',text:'18/40, base v1'}).checkpointId;
    end(t);
  });
  add('verify','b');
  env.org.store.updateTask('verify',{status:'paused',prePauseStatus:'ready'});
  await env.org.runWave('wave-work');
  const org=await env.restart();
  const {store}=org;
  expect(store.getTask('fix')?.status).toBe('paused');
  expect(store.listAttempts('fix')).toHaveLength(1);
  org.waitGroupEngine.pauseTask('user:cli','hold','fix');
  org.waitGroupEngine.unpauseTask('user:cli','go','verify');
  const notes:string[]=[];
  handler(async t=>{
    if(t.hostSessionId.endsWith(':b')) {
      const decision={action:'resume',checkpointId:point,taskIds:['fix'],text:'verified v2'};
      expect(()=>call('b',{...decision,checkpointId:'stale'})).toThrow();
      call('b',decision);
      deliver(t,'verify');
    }else{notes.push(t.prompt);deliver(t,'fix')}
  });
  await org.runWave('wave-work');
  expect(store.getTask('fix')?.status).toBe('paused');
  expect(notes).toHaveLength(0);
  org.waitGroupEngine.unpauseTask('user:cli','user-go','fix');
  expect((await org.runWave('wave-work')).status).toBe('succeeded');
  expect(notes[0]).toContain('18/40');
  expect(notes[0]).toContain('verified v2');
});

it('requires the named member to accept and the outgoing turn to end before transfer',async()=>{
  const {env,add,handler,call}=setup(),{org}=env,{store}=org;
  add('move');add('assist','b');add('unrelated','c','wave-other');
  let offer='',accepted=false;
  const sequence:string[]=[];
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    const task=org.getActiveExecutionContextForAgent(agent)!.taskId;
    if(agent==='a'){
      await vi.waitFor(()=>expect(org.isAgentBusy('b')).toBe(true));
      offer=call('a',{action:'checkpoint',agent:'b',text:'half done'}).checkpointId;
      await vi.waitFor(()=>expect(accepted).toBe(true));
      expect(store.getTask('move')?.assignee).toBe('a');
      sequence.push('end');
      return end(t);
    }
    if(task==='assist'){
      await vi.waitFor(()=>expect(offer).not.toBe(''));
      expect(call('b',{action:'accept',checkpointId:offer,taskIds:['move'],text:'接手后复核'}).state).toBe('accepted');
      accepted=true;
    } else {
      sequence.push('start');
      expect(t.prompt).toContain('half done');
      expect(t.prompt).toContain('original constraints');
    }
    deliver(t,task);
  });
  const result=await org.runWave('wave-work',{maxTicks:8});
  expect(result.status).toBe('succeeded');
  expect(sequence).toEqual(['end','start']);
  expect(store.getTask('move')).toMatchObject({assignee:'b',revision:2,repoWrite:false});
  expect(checkpoint(store,'move')?.state).toBe('transferred');
});

it('steers the words of the user into the turn of a busy Chief, which pauses the goal itself',async()=>{
  const {env,handler,add,call}=setup();add('lead','chief');add('test','a');
  const {org}=env;const user=new UserWorkspace(org);
  const steered:string[]=[];
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    if(agent==='chief'){
      // Without words of the user in this turn, Chief has nothing to pause on.
      expect(()=>call('chief',{action:'pause',waveId:'wave-work'})).toThrow(/用户明确要求/);
      await vi.waitFor(()=>expect(t.steeredInputs.join('\n')).toContain('先别跑了'),{timeout:3000});
      // Only the user's own words, received in this turn, allow Chief to pause the goal.
      expect(call('chief',{action:'pause',waveId:'wave-work'})).toMatchObject({changed:true,goals:[{waveId:'wave-work',paused:true}]});
    } else await vi.waitFor(()=>expect(t.steeredInputs.join('\n')).toContain('现在收尾'),{timeout:3000});
    steered.push(...t.steeredInputs);
    end(t,'保存了进度');
  });
  const run=user.run('wave-work');
  await vi.waitFor(()=>expect(org.store.activity.size).toBe(2));
  // A peer cannot pause a goal on anybody's behalf.
  expect(()=>call('a',{action:'pause',waveId:'wave-work'})).toThrow(/用户明确要求/);
  expect(await user.submit('user:cli','request',{text:'大家收一下，先别跑了'})).toMatchObject({agentId:'chief'});
  expect(await run).toMatchObject({status:'paused'});
  expect(steered.filter(s=>s.includes('先别跑了'))).toHaveLength(1);
  expect(org.store.listTasks().every(t=>t.status==='ready')).toBe(true);
  expect(org.store.listArtifacts()).toHaveLength(0);
  expect(org.store.listEventsAfter(0).filter(e=>e.eventType==='wave.control').map(e=>e.payload.actorKey)).toEqual(['user:cli']);
});

it('accepts finished work while a goal winds down for a pause, and keeps saved progress as the end of a turn',async()=>{
  const {env,add,handler,call}=setup(),{org}=env,{store}=org;
  add('done');add('half','b','wave-half');
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    org.controlGoal('user:cli','hold-'+agent,{action:'pause',waveId:agent==='a'?'wave-work':'wave-half'});
    if(agent==='a'){
      // Finished work counts, also while the goal winds down.
      expect(call('a',{action:'report',text:'全部完成',assessment:['passed']})).toMatchObject({submitted:true});
      return end(t,'全部完成');
    }
    call('b',{action:'checkpoint',text:'做到一半'});
    // Saved progress is how this turn ends. A report after it would contradict it.
    expect(()=>call('b',{action:'report',text:'其实做完了'})).toThrow(/已保存进度/);
    end(t);
  });
  expect(await org.runWave('wave-work')).toMatchObject({status:'succeeded',assessment:['passed']});
  expect(store.listArtifacts('done')[0]?.evidence).toContain('全部完成');
  // Held by the pause of its goal, the task waits with its progress.
  expect((await org.runWave('wave-half')).status).toBe('paused');
  expect(store.getTask('half')?.status).toBe('ready');
  expect(store.getSetting('checkpoint:half')).toMatchObject({text:'做到一半'});
  expect(store.listArtifacts('half')).toEqual([]);
});

it('lets an idle peer accept a checkpoint without a writable second session',async()=>{
  const {env,add,call,handler}=setup(), {org}=env;
  add('handover');
  const actors:string[]=[];
  handler(async t=>{
    if(t.hostSessionId.includes(':coord-')){
      actors.push('decision');
      return end(t,JSON.stringify([{action:'accept',text:'核实了范围，接受'}]));
    }
    const agent=t.hostSessionId.split(':')[1]!;
    actors.push(agent);
    if(agent==='a'){
      call(agent,{action:'checkpoint',agent:'b',text:'先检查日志'});
      return end(t);
    }
    expect(t.prompt).toContain('先检查日志');
    deliver(t,'handover');
  });
  await org.runWave('wave-work');
  await vi.waitFor(()=>expect(org.store.getTask('handover')?.status).toBe('succeeded'));
  expect(actors).toEqual(['a','decision','b']);
});

it.each([false,true])('handles independent retest with a common benchmark fault and user takeover=%s',async takeover=>{
  vi.stubEnv('AGORA_NPU_DEVICES','0,1,2,3,4,5,6,7');
  onTestFinished(()=>{vi.unstubAllEnvs()});
  const {env,add,call,handler}=setup(),{org}=env;
  addWorker(org,'d');
  for(const id of ['a','b','c','d']){
    add('task-'+id,id);
    org.store.setSetting('resource:task-'+id,{name:'npu-pool-2',access:'exclusive',count:2,resourceType:'npu'});
  }
  const started=new Set<string>(); const resumed:string[]=[];
  handler(async t=>{
    if(t.hostSessionId.includes(':coord-')){
      expect(t.prompt).toContain('v2');
      return end(t,JSON.stringify([{action:'resume',text:'复核 v2 通过'}]));
    }
    const actor=t.hostSessionId.split(':')[1]!;
    const id='task-'+actor;
    if(started.has(actor)) {
      resumed.push(actor);expect(t.prompt).toContain('复核 v2 通过');return deliver(t,id);
    }
    started.add(actor);
    await vi.waitFor(()=>expect(started.size).toBe(4));
    if(actor==='a'){
      expect(org.store.heldResources()).toHaveLength(8);
      call('a',{action:'message',members:[{id:'b'},{id:'c'},{id:'d'}],text:'基线有误，停止相关测试'});
      await vi.waitFor(()=>expect(org.store.getTask('task-b')?.status).toBe('paused'));
      call('a',{action:'message',agent:'d',text:'已修复 v2'});
    } else {
      await vi.waitFor(()=>expect(t.steeredInputs.some(x=>x.includes('基线有误'))).toBe(true));
      if(actor==='b'){
        call('b',{action:'checkpoint',text:'第 18 组，等复验',wakeBy:'d'});
        return end(t,'保存断点');
      }
      if(actor==='d'){
        await vi.waitFor(()=>expect(t.steeredInputs.some(x=>x.includes('已修复 v2'))).toBe(true));
        if(takeover)org.controlGoal('user:cli','hold',{waveId:'wave-work',action:'pause'});
        call('d',{action:'message',agent:'b',text:'v2 已独立复验通过，继续第 19 组'});
      }
    }
    deliver(t,id);
  });
  await org.runWave('wave-work',{maxTicks:15});
  if(takeover){
    expect(org.store.goalControl('wave-work').paused).toBe(true);
    expect(org.store.getTask('task-b')?.status).toBe('paused');
    expect(org.store.listAttempts('task-b')).toHaveLength(1);
    expect(resumed).toEqual([]);
    expect(org.store.heldResources()).toEqual([]);
    return;
  }
  await vi.waitFor(()=>expect(org.store.getWave('wave-work')?.status).toBe('succeeded'));
  expect(resumed).toEqual(['b']);
  expect(org.store.heldResources()).toEqual([]);
});

it('drains without interrupting, then allows escalation while retaining recoverable work',async()=>{
  const {env,add,handler}=setup(),{org}=env,{store}=org;
  add('long');
  let started=false;
  handler(async t=>{
    started=true;
    await vi.waitFor(()=>expect(t.isCancelled()).toBe(true));
  });
  const running=org.runWave('wave-work',{maxTicks:4});
  await vi.waitFor(()=>expect(started).toBe(true));
  org.controlGoal('user:cli','drain',{waveId:'wave-work',action:'pause',mode:'drain'});
  expect(store.getSetting('pauseNotice:long')).toBeUndefined();
  org.controlGoal('user:cli','escalate',{waveId:'wave-work',action:'pause',mode:'interrupt'});
  expect((await running).status).toBe('paused');
  expect(store.listAttempts('long')).toHaveLength(1);
  expect(store.getTask('long')?.status).toBe('ready');
  expect(store.listArtifacts('long')).toHaveLength(0);
});

it('reports quiet execution once per interval without replaying work or releasing leases',async()=>{
  const {env,handler,add}=setup(),{org,clock}=env,{store}=org;
  add('quiet');
  store.setSetting('resource:quiet',{name:'board',access:'exclusive'});
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve});
  handler(async t=>{await gate;deliver(t,'quiet')});
  const alerts=()=>store.listEventsRange(0,store.getLatestWorkspaceSeq()).filter(e=>e.eventType==='task.inactive');
  const running=org.runWave('wave-work');
  try{
    await vi.waitFor(()=>expect(store.activity.has('quiet')).toBe(true));
    // Scripted engine events carry their own timestamp. Measure from the last event.
    clock.set(store.activity.get('quiet')!.at);
    clock.advance(119000);
    await org.sweepTimeouts();
    expect(alerts()).toHaveLength(0);
    clock.advance(2000);
    await org.sweepTimeouts();
    await org.sweepTimeouts();
    expect(alerts()).toHaveLength(1);
    expect(store.heldResources()).toHaveLength(1);
    expect(store.listAttempts('quiet')).toHaveLength(1);
  }finally{release()}
  expect((await running).status).toBe('succeeded');
  expect(store.heldResources()).toEqual([]);
});

it('reports direct and nested terminal errors to their owners without replay',async()=>{
  const {env,handler,add,call}=setup(),{org}=env,{store}=org;
  add('parent');
  let child='';
  handler(async t=>{
    if (!child && t.hostSessionId.endsWith(':a')) {
      const assigned=call('a',{action:'delegate',required:true,agent:'b',text:'检查',repoWrite:false});
      child=assigned.taskIds![0]!;
      return end(t);
    }
    t.emit({type:'turn.failed',code:'BROKEN',message:'failed',retriable:false,hostSessionId:t.hostSessionId,
      turnId:t.turnId,timestamp:env.clock.now()});
  });
  await org.runWave('wave-work',{maxTicks:6});
  const notices=store.listEventsRange(0,store.getLatestWorkspaceSeq()).filter(e=>e.eventType==='task.failure_notice');
  expect(notices.map(n=>n.payload)).toEqual(expect.arrayContaining([
    expect.objectContaining({taskId:child,to:'a'}),expect.objectContaining({taskId:'parent',to:'chief'}),
  ]));
  expect(store.listAttempts(child)).toHaveLength(1);
});

it('asks Chief to resolve mutual waits while retaining both checkpoints',async()=>{
  const {env,handler,add,call}=setup(),{org}=env,{store}=org;
  add('first');add('second','b');
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    call(agent,{action:'checkpoint',wakeBy:agent==='a'?'b':'a',text:'等待独立复验'});
    end(t);
  });
  expect((await org.runWave('wave-work')).status).toBe('paused');
  const alerts=store.listEventsRange(0,store.getLatestWorkspaceSeq()).filter(e=>
    e.eventType==='wave.control_report' && String(e.payload.text).includes('互相等待'));
  expect(alerts).toHaveLength(1);
  for(const task of ['first','second']){
    expect(checkpoint(store,task)?.state).toBe('waiting');
    expect(store.listAttempts(task)).toHaveLength(1);
  }
});

it('addresses an existing task from a new Chief conversation, and idle members answer in their own sessions',async()=>{
  const {env,handler,add,call}=setup(),{org}=env;
  add('first');
  const user=new UserWorkspace(org);
  let working=false;
  const idle:string[]=[];
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    if(agent==='b'){
      idle.push(t.prompt.slice(0,10));
      // A message from outside any goal gives no goal to work in.
      if(t.prompt.startsWith('[MESSAGES]'))
        expect(()=>call('b',{action:'delegate',agent:'b',text:'更新计划'})).toThrow(/不属于进行中的目标/);
      return end(t,t.prompt.startsWith('[MESSAGES]') ? '计划照旧' : '已确认');
    }
    if(t.prompt.startsWith('[CHAT]')){
      call('chief',{action:'message',agent:'a',taskId:'first',waveId:'wave-work',text:'核对计时'});
      // b has no turn under way: the message wakes it.
      call('chief',{action:'message',agent:'b',text:'明天的计划还照旧吗'});
      return end(t,'已转达');
    }
    working=true;
    await vi.waitFor(()=>expect(t.steeredInputs.some(x=>x.includes('核对计时'))).toBe(true));
    deliver(t,'first');
  });
  const running=org.runWave('wave-work');
  await vi.waitFor(()=>expect(working).toBe(true));
  await user.submit('user:cli','tell',{text:'通知 A'});
  expect((await running).status).toBe('succeeded');
  // The answer of b goes back to whoever wrote, and the message counts as read.
  await vi.waitFor(()=>expect(org.store.listInboxDeliveries({recipientAgentId:'chief'}).map(d=>d.body)).toContain('计划照旧'));
  expect(org.store.listInboxDeliveries({recipientAgentId:'b'})[0]?.status).toBe('confirmed');
  // The user talks with b in its own session.
  expect(await user.submit('user:cli','ask',{text:'@b 确认一下'})).toMatchObject({answer:'已确认',status:'turn.completed'});
  expect(idle.map(p=>p.split(' ')[0])).toEqual(['[MESSAGES]','[CHAT]']);
  expect(org.store.listTasks()).toHaveLength(1);
  expect(org.store.listChannelMessages('project:main').map(m=>m.body)).toEqual(expect.arrayContaining(['确认一下','已确认']));
});

it('answers the user too when its words reach Chief while Chief reads a message, and lets Chief pause on them',async()=>{
  const {env,add,handler,call}=setup(),{org}=env,{store}=org;
  add('x');
  const user=new UserWorkspace(org);
  let reading=false;
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    if(agent==='a'){
      // Chief has no task in this goal: the message wakes it.
      call('a',{action:'message',agent:'chief',text:'批次三要不要先停'});
      await vi.waitFor(()=>expect(store.goalControl('wave-work').paused).toBe(true),{timeout:3000});
      return deliver(t,'x');
    }
    expect(t.prompt).toMatch(/^\[MESSAGES\]/);
    expect(t.prompt).toContain('批次三要不要先停');
    // A peer's words alone are no reason to pause.
    expect(()=>call('chief',{action:'pause',waveId:'wave-work'})).toThrow(/用户明确要求/);
    reading=true;
    await vi.waitFor(()=>expect(t.steeredInputs.join('\n')).toContain('先暂停这个目标'),{timeout:3000});
    expect(call('chief',{action:'pause',waveId:'wave-work'})).toMatchObject({changed:true});
    end(t,'已暂停，进度保留');
  });
  const running=org.runWave('wave-work');
  await vi.waitFor(()=>expect(reading).toBe(true),{timeout:3000});
  expect(await user.submit('user:cli','stop',{text:'先暂停这个目标'})).toMatchObject({agentId:'chief'});
  await running;
  await vi.waitFor(()=>expect(store.listChannelMessages('root').some(m=>
    m.fromActor==='agent:chief' && m.toActor==='user:cli' && m.body==='已暂停，进度保留')).toBe(true));
  expect(store.listInboxDeliveries({recipientAgentId:'a'}).map(d=>d.body)).toContain('已暂停，进度保留');
  expect(store.listEventsAfter(0).filter(e=>e.eventType==='wave.control').map(e=>e.payload.actorKey)).toEqual(['user:cli']);
});

it('lets an idle member take on work a peer asks for, in the peer’s goal, without deciding that goal',async()=>{
  const {env,add,handler,call}=setup(),{org}=env,{store}=org;
  add('x');
  const turns:string[]=[];
  let taken='';
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    if(agent==='a'){
      turns.push('a');
      call('a',{action:'message',agent:'b',text:'请修一下 parser 的空行处理'});
      await vi.waitFor(()=>expect(taken).not.toBe(''),{timeout:3000});
      return deliver(t,'x');
    }
    if(t.prompt.startsWith('[MESSAGES]')){
      turns.push('b reads');
      expect(t.prompt).toContain('请修一下 parser 的空行处理');
      expect(()=>call('b',{action:'delegate',agent:'c',text:'修空行'})).toThrow(/只能自己接手/);
      expect(()=>call('b',{action:'review',agent:'c',text:'看看'})).toThrow(/读留言时不发起评审/);
      expect(()=>call('b',{action:'delegate',agent:'b',text:'修空行',waveId:'other'})).toThrow(/所读留言的目标/);
      taken=call('b',{action:'delegate',agent:'b',text:'修 parser 的空行处理，完成后告诉 a'}).taskIds![0]!;
      return end(t,'我接手了，任务 '+taken);
    }
    turns.push('b works');
    expect(t.prompt).toContain('修 parser 的空行处理');
    t.emit({type:'turn.failed',code:'BROKEN',message:'failed',retriable:false,hostSessionId:t.hostSessionId,
      turnId:t.turnId,timestamp:env.clock.now()});
  });
  const result=await org.runWave('wave-work');
  expect(turns).toEqual(['a','b reads','b works']);
  // The task belongs to the goal the message came from. It helps there, and its failure does not fail the goal.
  expect(store.getTask(taken)).toMatchObject({assignee:'b',waveId:'wave-work',required:false,status:'failed',
    title:'修 parser 的空行处理，完成后告诉 a'});
  expect(store.getSetting('delegatedBy:'+taken)).toBe('a');
  expect(store.getSetting('notified:'+taken)).toBe('a');
  expect(result.status).toBe('partial_success');
  expect(store.listInboxDeliveries({recipientAgentId:'a'}).map(d=>d.body)).toContain('我接手了，任务 '+taken);
});

it('lets the user hand work to an idle member in its conversation, which takes it on itself',async()=>{
  const {env,handler,call}=setup(),{org}=env,{store}=org;
  const user=new UserWorkspace(org);
  const turns:string[]=[];
  handler(async t=>{
    const agent=t.hostSessionId.split(':')[1]!;
    turns.push(agent+(t.prompt.startsWith('[CHAT]')?' chat':' task'));
    if(t.prompt.startsWith('[CHAT]')){
      expect(t.prompt).toContain('agent="b"');
      // A member hands out no work from a conversation: it takes it on itself, or asks Chief.
      expect(()=>call('b',{action:'delegate',agent:'c',text:'整理日志'})).toThrow(/只能自己接手/);
      expect(()=>call('b',{action:'pause',waveId:'any'})).toThrow();
      call('b',{action:'delegate',agent:'b',text:'整理日志，保留原格式'});
      return end(t,'我来处理');
    }
    expect(t.prompt).toContain('整理日志，保留原格式');
    deliver(t,'');
  });
  const result=await user.submit('user:cli','ask',{text:'@b 帮我整理一下日志'}) as {status:string;waveId:string};
  expect(result.status).toBe('succeeded');
  expect(turns).toEqual(['b chat','b task']);
  const [task]=store.listTasks({waveId:result.waveId});
  expect(task).toMatchObject({assignee:'b',status:'succeeded',required:true});
  expect(store.getSetting('chiefTask:'+task!.taskId)).toBeUndefined();
  expect(store.getWave(result.waveId)?.goal).toBe('帮我整理一下日志');
  expect(store.listChannelMessages('project:main').map(m=>m.body)).toEqual(expect.arrayContaining(['帮我整理一下日志','我来处理']));
});

it.each([false,true])('rechecks a busy recipient and passes child responsibilities, pending=%s',async pending=>{
  const {env,add,handler,call}=setup(),{org}=env,{store}=org;
  add('prior','b','other');add('transfer');
  let release!:()=>void,child='',offers=0,contacts=0;
  const gate=new Promise<void>(r=>{release=r});
  handler(async t=>{
    // The message waits until b is idle, and b reads it in its own session.
    if(t.prompt.startsWith('[MESSAGES]')){
      expect(t.prompt).toContain('核实交接范围');
      contacts++;return end(t,'已收到');
    }
    if(t.hostSessionId.includes(':coord-')){
      offers++;return end(t,JSON.stringify([{action:'accept',text:'接受剩余部分'}]));
    }
    const a=t.hostSessionId.split(':')[1]!,id=org.getActiveExecutionContextForAgent(a)!.taskId;
    if(id==='prior'){await gate;expect(t.steeredInputs).toEqual([])}
    if(a==='c' && pending)await vi.waitFor(()=>expect(store.getTask('transfer')?.assignee).toBe('b'));
    if(a==='b' && id==='transfer')expect(store.getTask(child)?.status).toBe('succeeded');
    if(a==='a'){
      if(!child){
        call('a',{action:'message',agent:'b',text:'核实交接范围'});
        child=call('a',{action:'delegate',required:true,agent:'c',repoWrite:false,text:'准备资料'}).taskIds![0]!;
      }
      if(pending || store.getTask(child)?.status==='succeeded')call('a',{action:'checkpoint',agent:'b',text:'转交后续工作'});
      return end(t);
    }
    deliver(t,id);
  });
  const first=org.runWave('other');
  await vi.waitFor(()=>expect(org.isAgentBusy('b')).toBe(true));
  const second=org.runWave('wave-work');
  try{await vi.waitFor(()=>expect(checkpoint(store,'transfer')?.state).toBe('offered'))}
  finally{release()}
  await Promise.all([first,second]);
  await vi.waitFor(()=>expect(store.getTask('transfer')).toMatchObject({assignee:'b',status:'succeeded'}));
  await vi.waitFor(()=>expect([contacts,offers]).toEqual([1,1]));
  expect(store.listAttempts(child)).toHaveLength(1);
});

it.each([true,false])('a failed assignment never fails the owner or retries the child, required=%s',async required=>{
  const {env,add,call,handler}=setup(),{org}=env,{store}=org;
  add('owner');
  let child='';
  handler(async t=>{
    if(t.hostSessionId.endsWith(':b'))return t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:env.clock.now(),
      type:'turn.failed',code:'TEST',message:'stopped',retriable:false});
    if(!child){
      child=call('a',{action:'delegate',agent:'b',text:'check',...(required&&{required})}).taskIds![0]!;
      if(required)return end(t);
    }
    call('a',{action:'report',text:'结果保留，独立检查有缺口',assessment:['passed','unverified']});
    end(t);
  });
  const result=await org.runWave('wave-work',{maxTicks:5});
  expect(store.getTask('owner')?.status).toBe('succeeded');
  expect(store.listAttempts(child)).toHaveLength(1);
  expect(store.listAttempts('owner')).toHaveLength(required?2:1);
  expect(store.listWaitGroups({taskId:'owner'})).toHaveLength(Number(required));
  expect(store.listArtifacts('owner')[0]?.evidence).toContain('有缺口');
  expect(result.assessment).not.toContain('passed');
});

it('keeps invited members across goals and restarts and archives only idle identities',async()=>{
  const {env,handler,add,call}=setup();add('creator');
  handler(async t=>{
    call('a',{action:'invite',agent:'colleague'});
    expect(()=>env.org.archiveMember('a')).toThrow();
    deliver(t,'creator');
  });
  await env.org.runWave('wave-work');
  const org=await env.restart();
  const member=org.store.getPrincipal('main/colleague')!;
  expect(member.active).toBe(true);
  add('next','main/colleague','new');
  handler(async t=>deliver(t,'next'));
  expect((await org.runWave('new')).status).toBe('succeeded');
  org.archiveMember(member.agentId);
  expect(()=>org.policyGate.assertPrincipalActive(member)).toThrow();
  expect(org.store.listArtifacts('next')).toHaveLength(1);
});
