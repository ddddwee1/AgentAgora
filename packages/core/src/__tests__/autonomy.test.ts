import {expect,it,vi,onTestFinished} from 'vitest';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ScriptedTurnHandler} from '@agora/adapters/testing';
import {AutonomySchema,WorkspaceSnapshotSchema} from '@agora/protocol';
import {addWorker,makeGitWorkspace,git} from './reliability-fixtures.js';
import {collaborate,UserWorkspace,preferences,savePreferences,deliveryContext} from '../index.js';
import {beginPlan,workPlan} from '../runtime/work-plan.js';
import {taskJobs} from '../runtime/jobs.js';
import {checkpoint} from '../runtime/checkpoints.js';

const config='autonomy: {mode: unattended, maxRetries: 1, delivery: {stopAfter: push, remote: origin, branch: main}}\n';
type Turn=Parameters<ScriptedTurnHandler>[0];
function end(t:Turn,report=false) {
  t.emit({hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:Date.now(),type:'turn.completed',
    finalText:report?'已完成':'',...(report&&{report:{}})});
}
function fixture(yaml=config){
  const env=makeGitWorkspace({yaml});
  const errors:unknown[]=[];
  onTestFinished(()=>{expect(errors).toEqual([])});
  const call=(actor:string,action:string,args:Record<string,unknown>={})=>{
    const {org}=env;
    return collaborate(org,org.store.getPrincipal(actor)!,randomUUID(),{action,...args});
  };
  const add=(taskId='main',assignee='chief',waveId='wave-test')=>{
    const {org}=env,{store}=org;
    if(!store.getWave(waveId)) store.createWave({waveId,goal:'修复'});
    const t=store.createTask({taskId,waveId,assignee,title:'修复',acceptanceCriteria:'修复并验收',projectId:'main',
      targetDir:assignee==='chief'?env.root:null});
    if(assignee==='chief')store.setSetting('chiefTask:'+taskId,true);
    beginPlan(store,t,preferences(org).value,{stopAfter:'default'});
    return t;
  };
  const handler=(fn:ScriptedTurnHandler)=>env.setTurnHandler(async t=>{
    try{await fn(t)}catch(err){errors.push(err);end(t,true)}
  });
  return {env,add,handler,call};
}

it('reads, edits and clears only the optional settings, including malformed preferences and YAML aliases',async()=>{
  const {env,add}=fixture('# keep\nname: &v {mode: autonomous}\nautonomy: *v\nother: *v\n');
  expect(preferences(env.org).value?.delivery.stopAfter).toBe('verify');
  savePreferences(env.org,{delivery:{stopAfter:'commit'}});
  expect(readFileSync(env.configFile,'utf8')).toMatch(/# keep[\s\S]*other: \*v/);
  const task=add();
  savePreferences(env.org,null);
  expect(preferences(env.org).value).toBeUndefined();
  writeFileSync(env.configFile,'autonomy: {delivery: {remote: origin}}');
  const org=await env.restart();
  expect(preferences(org)).toMatchObject({error:expect.stringContaining('delivery')});
  expect(workPlan(org.store,task.waveId)?.delivery.stopAfter).toBe('commit');
  const snap=WorkspaceSnapshotSchema.parse(org.buildWorkspaceSnapshot());
  expect(snap.tasks[0]?.workPlan).toContain('本地提交');
  expect(snap.preferences?.value).toBeUndefined();
  expect(()=>savePreferences(org,{mode:'automatic'})).toThrow();
  expect(()=>AutonomySchema.parse({delivery:{remote:'origin',branch:'--all'}})).toThrow();
});

it('freezes delivery at assignment, accepts a user exception, restores it and keeps future defaults separate',async()=>{
  const {env,call,handler}=fixture();
  let step=0;
  handler(async t=>{
    if(step===0) {
      expect(t.prompt).toContain('origin/main');
      call('chief','delegate',{agent:'chief',repoWrite:true,text:'修复',stopAfter:'default'});
    } else if(step===1) call('chief','delivery',{waveId:'wave-change',stopAfter:'commit',text:'先不要推送'});
    else if(step===2){
      expect(t.prompt).toContain('先不要推送');
      expect(t.prompt).not.toContain('origin/main');
      expect(()=>call('chief','delivery',{step:'push',state:'started',text:'candidate',revision:2})).toThrow(/终点/);
      expect(()=>call('chief','delivery',{step:'commit',state:'done',text:'stale',revision:1})).toThrow(/更新/);
    } else call('chief','delegate',{agent:'chief',text:'新修复',repoWrite:true,stopAfter:'default'});
    step++;
    end(t,step===3);
  });
  await env.org.converse('chief','修好','wave-change','user:cli');
  await env.org.converse('chief','先不要推送','wave-instruction','user:cli');
  expect(workPlan(env.org.store,'wave-change')?.delivery.stopAfter).toBe('commit');
  const next=await env.restart();
  await next.runWave('wave-change',{maxTicks:3});
  await next.converse('chief','修好下一项','wave-future','user:cli');
  expect(workPlan(next.store,'wave-future')?.delivery.stopAfter).toBe('push');
  expect(step).toBe(4);
});

it('sends unchanged checks, work preferences and worker names once across ten task turns; sends only the new check',async()=>{
  const {env,add,call,handler}=fixture();
  const {org}=env;
  addWorker(org,'qa');
  add();
  const checks=Array.from({length:10},(_,i)=>({id:'C'+i,title:'条件'+i,method:'验证',owner:'qa'}));
  const prompts:string[]=[];
  handler(async t=>{
    prompts.push(t.prompt);
    const n=prompts.length;
    if(n===1)call('chief','plan',{text:'验收',criteria:checks});
    if(n===10)call('chief','plan',{text:'补充',criteria:[...checks,{id:'extra',title:'新条件',owner:'qa',method:'核对'}],expectedSeq:1});
    if(n<=10)call('chief','continue',{text:'继续 '+n});
    end(t,n>10);
  });
  await org.runWave('wave-test',{maxTicks:18});
  expect(prompts).toHaveLength(11);
  for(const word of ['origin/main','currentWorkers=','条件0','验收清单'])expect(prompts.filter(p=>p.includes(word)),word).toHaveLength(1);
  expect(prompts.at(-1)).toContain('新条件');
  expect(prompts.at(-1)).not.toContain('条件0');
});

it('keeps independent branches moving and emits a single unattended question summary',async()=>{
  const {env,add,handler,call}=fixture();
  addWorker(env.org,'a');
  addWorker(env.org,'b');
  add('one','a'); add('two','b');
  handler(async t=>{
    if(t.hostSessionId.endsWith(':a')) {
      call('a','blocked',{user:true,text:'请选择业务口径'});end(t);
    }else end(t,true);
  });
  const {org}=env;
  const summary=await org.runWave('wave-test',{maxTicks:8});
  expect(summary).toMatchObject({status:'awaiting_human',exitCode:2});
  expect(org.store.getTask('two')?.status).toBe('succeeded');
  expect(org.store.listEventsAfter(0).find(e=>e.eventType==='user_input.requested')?.payload.deferNotice).toBe(true);
  expect(org.buildWorkspaceSnapshot().userInputs[0]?.deferNotice).toBeUndefined();
  await org.runWave('wave-test',{maxTicks:2});
  expect(org.store.listEventsAfter(0).filter(e=>e.eventType==='wave.control_report' && String(e.payload.text).includes('请选择业务口径'))).toHaveLength(1);
});

it('routes technical help directly to Chief and wakes the original worker even when the answer arrives before parking',async()=>{
  const {env,add,call,handler}=fixture();
  const {org}=env;
  addWorker(org,'a');add('root','a');
  let asked=false,answered=0;
  handler(async t=>{
    if(t.hostSessionId.endsWith(':chief')){
      expect(t.prompt).toContain('选择兼容方案');
      call('chief','message',{agent:'a',taskId:'root',text:'兼容旧接口'});
      answered++;
    }else if(!asked){
      asked=true;
      call('a','blocked',{text:'选择兼容方案'});
      await vi.waitFor(()=>expect(answered).toBe(1),{timeout:2500});
    }else if(t.prompt.startsWith('[WAKE]')){
      call('a','resume',{taskIds:['root'],checkpointId:checkpoint(org.store,'root')?.id,text:'已答复'});
    }else {end(t,true);return}
    end(t);
  });
  await org.runWave('wave-test',{maxTicks:10});
  await vi.waitFor(()=>expect(org.store.getTask('root')?.status).toBe('succeeded'),{timeout:4000});
  expect(answered).toBe(1);
  expect(org.store.listUserInputs({status:'pending'})).toEqual([]);
});

it('runs local delivery once, keeps unrelated edits out and reconciles a lost push receipt after restart',async()=>{
  const {env,handler,add,call}=fixture();
  const task=add(),bare=join(env.dir,'origin.git');
  git(env.root,'init','--bare',bare);
  git(env.root,'remote','add','origin',bare);
  git(env.root,'config','user.name','Agora Test');
  git(env.root,'config','user.email','test@example.invalid');
  writeFileSync(join(env.root,'README.md'),'already modified');
  let phase=0,head='';
  handler(async t=>{
    const {org}=env;
    const record=(step:string,state:string,text:string)=>call('chief','delivery',{step,state,text,revision:1});
    if(!phase++){
      writeFileSync(join(env.root,'change.txt'),'working');
      expect(readFileSync(join(env.root,'change.txt'),'utf8')).toBe('working');
      expect(()=>record('push','started','not verified')).toThrow(/成功回执/);
      record('verify','done','read back');
      const result=await org.commitCurrentTask(org.store.getPrincipal('chief')!,['change.txt'],'fix');
      head=result.commit;
      record('commit','done',head);
      record('push','started',head);
      git(env.root,'push','origin',head+':refs/heads/main');
      call('chief','checkpoint',{text:'推送后连接中断'});
      end(t);
    } else {
      expect(t.prompt).toContain('先核对未决操作');
      expect(()=>record('push','started',head)).toThrow(/重复/);
      expect(git(env.root,'ls-remote','origin','refs/heads/main')).toContain(head);
      record('push','done',head);
      expect(()=>record('deploy','started',head)).toThrow(/终点/);
      end(t,true);
    }
  });
  await env.org.runWave(task.waveId,{maxTicks:4});
  const org=await env.restart();
  const ctx=deliveryContext(org.store,task);
  expect(ctx?.steps?.at(-1)).toMatchObject({state:'started',step:'push'});
  org.waitGroupEngine.unpauseTask('user:cli','resume',task.taskId);
  await org.runWave(task.waveId,{maxTicks:4});
  expect(workPlan(org.store,task.waveId)?.steps.at(-1)).toMatchObject({state:'done',step:'push',text:head});
  expect(git(env.root,'status','--porcelain')).toBe('M README.md');
  expect(git(bare,'rev-list','--count','main')).toBe('2');
  expect(org.store.listUserInputs({status:'pending'})).toHaveLength(0);
});

it('counts only retries of a known failed local job, never an unknown outcome or the same attempt twice',async()=>{
  const {env,handler,add,call}=fixture();
  const task=add();
  let n=0;
  const argv=[process.execPath,'-e','process.exit(4)'];
  handler(async t=>{
    n++;
    const run=(retryOf?:string)=>call('chief','job',{jobAction:'start',argv,retryOf});
    const last=taskJobs(env.org.store,task.taskId).at(-1);
    if(n===1) {
      expect(()=>run('unknown')).toThrow(/已退出/);
      run();
    } else if(n===2){
      expect(last?.exitCode).toBe(4);
      run(last!.id);
    } else {
      expect(()=>run(last!.id)).toThrow(/重试次数/);
      expect(()=>run()).toThrow(/重试次数/);
    }
    end(t,n===3);
  });
  await env.org.runWave(task.waveId,{maxTicks:8});
  expect(n).toBe(3);
  expect(taskJobs(env.org.store,task.taskId).map(j=>j.retry??0)).toEqual([0,1]);
});

it('keeps old workspaces, direct questions and read-only requests free of automatic Git actions',async()=>{
  const {env,handler}=fixture('');
  const {org}=env;
  const user=new UserWorkspace(org);
  const prompts:string[]=[];
  handler(async t=>{prompts.push(t.prompt);end(t,true)});
  await user.submit('user:cli','initial',{text:'看看原因'});
  expect(prompts[0]).not.toContain('stopAfter');
  savePreferences(org,{delivery:{stopAfter:'push'}});
  await user.submit('user:cli','dry',{text:'看下报告',repoWrite:false});
  expect(org.store.listWaves()).toHaveLength(1);
  expect(workPlan(org.store,org.store.listWaves()[0]!.waveId)).toBeUndefined();
  expect(prompts.at(-1)).not.toContain('推送至');
});

it('applies a live exception without echoing it on the next turn or changing the file',async()=>{
  const {env,add,handler,call}=fixture();
  const {org}=env;
  const task=add();
  let turns=0;
  handler(async t=>{
    if(++turns===1){
      await org.intervene('user:cli','chief','这次先别推送');
      expect(t.steeredInputs.join('')).toContain('先别推送');
      expect(call('chief','delivery',{stopAfter:'commit',text:'这次先别推送'})).toMatchObject({revision:2});
      call('chief','continue',{text:'核实测试结果'});
      end(t);
    } else {
      expect(t.prompt).not.toContain('先别推送');
      expect(t.prompt).not.toContain('origin/main');
      expect(deliveryContext(org.store,task)?.delivery?.stopAfter).toBe('commit');
      end(t,true);
    }
  });
  await org.runWave(task.waveId,{maxTicks:5});
  expect(turns).toBe(2);
  expect(readFileSync(env.configFile,'utf8')).toBe(config);
});

it('never sends a delayed decision to a cancelled work item or changes a different task',async()=>{
  const {env,add,handler,call}=fixture();
  addWorker(env.org,'a');
  const task=add('cancelled','a');
  env.org.store.updateTask(task.taskId,{status:'cancelled'});
  handler(async t=>{
    expect(()=>call('chief','message',{agent:'a',taskId:task.taskId,text:'旧答复'})).toThrow(/已结束/);
    expect(()=>call('chief','delivery',{waveId:task.waveId,stopAfter:'deploy',text:'旧要求'})).toThrow(/已结束/);
    end(t);
  });
  await env.org.converse('chief','核对旧任务','wave-other','user:cli');
  expect(workPlan(env.org.store,task.waveId)?.delivery.stopAfter).toBe('push');
  expect(env.org.store.listInboxDeliveries({recipientAgentId:'a'})).toHaveLength(0);
});
