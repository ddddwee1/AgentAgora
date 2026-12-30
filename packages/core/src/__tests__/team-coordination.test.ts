import {expect,it,vi,onTestFinished} from 'vitest';
import type {ScriptedTurnHandler} from '@agora/adapters/testing';
import {addWorker,makeGitWorkspace} from './reliability-fixtures.js';
import {collaborate} from '../runtime/collaborate.js';
import {checkpoint} from '../runtime/checkpoints.js';
import {completionLine} from '../report-protocol.js';
import {UserWorkspace} from '../workspace.js';

type Turn=Parameters<ScriptedTurnHandler>[0];
const end=(t:Turn,finalText='')=>t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',finalText});
const deliver=(t:Turn,id:string)=>end(t,'检查完毕。'+completionLine(id).replace(']]','|passed]]'));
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

it.each([false,true])('retains valid delivery even when a task is paused during the turn, correction=%s',async correction=>{
  const {env,add,handler}=setup(), {org}=env;add('x');
  handler(async t=>{
    if(correction && !t.prompt.includes('仅补交')) return end(t,'评审结论未确认');
    org.waitGroupEngine.pauseTask('user:cli','stop','x');
    deliver(t,'x');
  });
  const result=await org.runWave('wave-work');
  expect(result.status).toBe('succeeded');
  expect(result.assessment).toEqual(correction?['unverified']:['passed']);
  expect(org.store.listArtifacts('x')).toHaveLength(1);
  org.waitGroupEngine.unpauseTask('user:cli','resume','x');
  await org.runWave('wave-work');
  expect(org.store.listAttempts('x')).toHaveLength(correction?2:1);
});

it.each(['','结论：未通过，设备占用'])('never promotes an empty or negative answer to a pass (%s)',async original=>{
  const {env,add,handler}=setup();add('x');
  handler(async t=>t.prompt.includes('仅补交')?deliver(t,'x'):end(t,original));
  const result=await env.org.runWave('wave-work');
  if(!original)expect(result.status).toBe('failed');
  else expect(result.assessment).toContain('failed');
  expect(result.assessment??[]).not.toContain('passed');
});

it('handles a late instruction in the source task without delivering it to the next goal',async()=>{
  const {env,handler,add}=setup();add('one');
  const seen:string[]=[];
  handler(async t=>{
    const task=env.org.getActiveExecutionContextForAgent('a')!.taskId;
    if(t.prompt.includes('only-on-one'))seen.push(task);
    if(task==='one'&&env.org.store.listAttempts(task).length===1)return end(t,'draft');
    if(t.prompt.includes('本轮仅补交'))await env.org.intervene('user:cli','a','only-on-one');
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

it('acknowledges ordinary chat and lets a busy Chief pause the wave through a separate text-only turn',async()=>{
  const {env,handler,add}=setup();add('lead','chief');add('test','a');
  const {org}=env;const user=new UserWorkspace(org);
  let release!:()=>void;const gate=new Promise<void>(r=>{release=r});
  const steered:string[]=[];
  const open=vi.spyOn(env.mock,'openSession');
  handler(async t=>{
    if(t.hostSessionId.includes(':coord-'))return end(t,JSON.stringify([{action:'pause',waveId:'wave-work'}]));
    await gate;
    steered.push(...t.steeredInputs);
    end(t,'保存了进度');
  });
  const run=user.run('wave-work');
  try {
    await vi.waitFor(()=>expect(org.store.activity.size).toBe(2));
    const status=await user.submit('user:cli','request',{text:'大家收一下，先别跑了'});
    expect(status).toMatchObject({status:'coordinating'});
    await vi.waitFor(()=>expect(org.store.goalControl('wave-work').paused).toBe(true));
    expect(open.mock.calls.find(([s])=>s.hostSessionId.includes(':coord-'))?.[0]).toMatchObject({knowledgeReview:true,mcpServers:[]});
  } finally {release()}
  expect(await run).toMatchObject({status:'paused'});
  expect(steered.filter(s=>s.includes('现在收尾'))).toHaveLength(2);
  expect(org.store.listTasks().every(t=>t.status==='ready')).toBe(true);
  expect(org.store.listArtifacts()).toHaveLength(0);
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
      const assigned=call('a',{action:'delegate',agent:'b',text:'检查',repoWrite:false});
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
