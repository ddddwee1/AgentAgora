import { expect,it,vi } from 'vitest';
import { join } from 'node:path';
import { UserWorkspace, goalDirective, goalStatus } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

function fixture() {
  const env=makeSimpleEnv();
  const {orch}=env;
  const {store}=orch;
  const user=new UserWorkspace(orch);
  const make=(name:string)=>{
    const {waveId}=store.createWave({waveId:'wave-'+name,goal:name});
    return store.createTask({waveId,assignee:'p1/w1',projectId:'p1',title:name,acceptanceCriteria:'ok',targetDir:join(env.dir,'p1')});
  };
  return {env,orch,store,user,make};
}

it('only accepts unambiguous explicit control requests from users',async()=>{
  for (const text of ['能暂停吗？','怎么暂停当前任务','不要暂停','请解释暂停目标 wave-one','暂停后继续处理这个文件',
    '我说“暂停”时是什么意思？','@p1/w1 暂停当前任务','暂停目标 wave-one 和 wave-two','继续开发']) {
    expect(goalDirective(text)).toBeUndefined();
  }
  const {store,user,orch,make}=fixture();
  const a=make('one'),b=make('two');
  const result=await user.submit('user:cli','unclear',{text:'请暂停当前目标'});
  expect(result).toMatchObject({changed:false,answer:expect.stringMatching(/多个目标/)});
  expect(store.goalControl(a.waveId).paused).toBe(false);
  expect(store.goalControl(b.waveId).paused).toBe(false);
  await expect(user.submit('user:cli','invalid',{text:'暂停目标 wave-one',readOnly:true})).rejects.toThrow(/只读/);
  await expect(user.submit('agent:chief','forbidden',{text:'暂停目标 wave-one'})).rejects.toThrow(/操作人/);
  const stop=await user.submit('user:cli','stop',{text:'暂停目标 wave-one'});
  expect(stop).toMatchObject({changed:true,goals:[{waveId:a.waveId,paused:true,revision:1}]});
  expect(store.goalControl(b.waveId).paused).toBe(false);
  await expect(user.submit('user:cli','stop',{text:'暂停目标 wave-two'})).rejects.toThrow();
  expect(store.getTask(a.taskId)?.status).toBe('ready');
  expect((await orch.runWave(a.waveId)).status).toBe('paused');
  await expect(orch.dispatchTaskAttempt(a.taskId,{prompt:'blocked'})).rejects.toThrow(/non-runnable/);
  await expect(orch.dispatchCoordinationTurn('chief',{waveId:a.waveId,prompt:'blocked'})).rejects.toThrow(/暂停/);
  expect(store.listAttempts(a.taskId)).toEqual([]);
  expect((await orch.runWave(b.waveId)).status).toBe('succeeded');
  expect(store.listWaves()).toHaveLength(2);
});

it('does not unpause individually held tasks, and exposes conflicting or stale controls',async()=>{
  const {orch,store,make}=fixture();
  const t=make('hold');
  const {waveId,taskId}=t;
  orch.waitGroupEngine.pauseTask('user:cli','individual',taskId);
  const change=(action:'pause'|'resume',id:string,expected?:number)=>
    orch.controlGoal('user:cli',id,{action,waveId,expected});
  expect(change('pause','p',0).goals[0]).toMatchObject({individuallyPaused:[taskId],paused:true});
  expect(()=>change('resume','outdated',0)).toThrow(/变化/);
  expect(change('resume','r',1).changed).toBe(true);
  expect(change('pause','p',0)).toMatchObject({replayed:true});
  expect(store.goalControl(waveId)).toMatchObject({paused:false,revision:2});
  await orch.runWave(waveId);
  expect(store.getTask(taskId)?.status).toBe('paused');
  expect(store.listAttempts(taskId)).toHaveLength(0);
  const before=store.getLatestWorkspaceSeq();
  expect(orch.controlGoal('user:cli','s',{action:'status',waveId})).toMatchObject({changed:false});
  expect(store.getLatestWorkspaceSeq()).toBe(before);
});

it('halts a reserved turn before the provider can start without losing the original task',async()=>{
  const {env,orch,store,make}=fixture();
  const {waveId,taskId}=make('opening');
  const open=env.mock.openSession.bind(env.mock);
  const turn=vi.spyOn(env.mock,'startTurn');
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const opening=vi.spyOn(env.mock,'openSession').mockImplementationOnce(async(...args)=>{await gate;return open(...args);});
  const run=orch.runWave(waveId);
  try {
    await vi.waitFor(()=>expect(opening).toHaveBeenCalled());
    const result=orch.controlGoal('user:cli','stop',{action:'pause',waveId});
    expect(result.goals[0]?.running).toContain('p1/w1');
    expect(store.listDirectoryLocks()).toHaveLength(1);
  } finally {release();}
  expect(await run).toMatchObject({status:'paused'});
  expect(turn).not.toHaveBeenCalled();
  expect(store.listDirectoryLocks()).toHaveLength(0);
  expect(store.getTask(taskId)).toMatchObject({status:'ready',revision:1});
  orch.controlGoal('user:cli','start',{action:'resume',waveId});
  await vi.waitFor(()=>expect(store.getTask(taskId)?.status).toBe('succeeded'));
  expect(turn).toHaveBeenCalledOnce();
});

it('keeps uncertain outcomes and their directory protection visible across a goal pause',async()=>{
  const {env,orch,store,make}=fixture();
  const {waveId,taskId}=make('unknown');
  env.setTurnHandler(async c=>c.emit({type:'turn.failed',hostSessionId:c.hostSessionId,turnId:c.turnId,
    timestamp:env.clock.now(),code:'AGY_STEER_STALLED',message:'private',retriable:false,executionOutcomeUnknown:true}));
  await orch.dispatchTaskAttempt(taskId,{prompt:'unknown'});
  const result=orch.controlGoal('user:cli','pause',{action:'pause',waveId});
  expect(result.answer).toContain('停止状态待核对');
  expect(result.goals[0]).toMatchObject({uncertain:['p1/w1'],running:[]});
  expect(orch.buildWorkspaceSnapshot('refresh').tasks[0]).toMatchObject({
    turnError:expect.stringContaining('插话'),goalControl:{uncertain:['p1/w1']}});
  expect(JSON.stringify(result)).not.toContain('private');
  orch.controlGoal('user:cli','go',{action:'resume',waveId});
  expect(await orch.runWave(waveId)).toMatchObject({reason:'needs_reconciliation'});
  expect(goalStatus(orch,waveId)[0]?.uncertain).toEqual(['p1/w1']);
  expect(store.listDirectoryLocks()[0]?.status).toEqual('reconciliation_protected');
  expect(store.listAttempts(taskId)).toHaveLength(1);
});
