import {readFileSync, writeFileSync} from 'node:fs';
import {it, expect} from 'vitest';
import {makeGitWorkspace, makeSimpleEnv} from './reliability-fixtures.js';

it('takes defaults from installed code when capacity is omitted, respecting explicit YAML',async()=>{
  const env=makeGitWorkspace();
  const original=readFileSync(env.configFile,'utf8');
  writeFileSync(env.configFile,'runtime: {concurrency: {interaction: 1, execution: 4}, maxResidentProcesses: 10}\n'+original);
  let org=await env.restart();
  expect(org.scheduler.getLimits()).toEqual({interaction:1,execution:4});
  expect(org.scheduler.getMaxResidentProcesses()).toBe(10);
  writeFileSync(env.configFile,original);
  org=await env.restart();
  expect(org.scheduler.getLimits()).toEqual({interaction:3,execution:12});
  expect(org.scheduler.getMaxResidentProcesses()).toBe(16);
  writeFileSync(env.configFile,'runtime: {concurrency: {execution: 7}}\n'+original);
  org=await env.restart();
  expect(org.scheduler.getLimits()).toEqual({interaction:3,execution:7});
});

it('keeps an uncertain claim across restart and hides the holder in a different workspace',async()=>{
  const env=makeSimpleEnv(), peer=makeSimpleEnv();
  const {store}=env.orch;
  const {waveId}=store.createWave({goal:'review'});
  const task=store.createTask({waveId,projectId:'main',title:'hold',assignee:'w1',acceptanceCriteria:'done',repoWrite:false});
  const claim = {name:'preview',access:'exclusive'} as const;
  store.setSetting('resource:'+task.taskId,claim);
  env.setTurnHandler(async c=>c.emit({type:'turn.failed',hostSessionId:c.hostSessionId,turnId:c.turnId,
    code:'LOST',message:'lost',retriable:false,executionOutcomeUnknown:true,timestamp:env.clock.now()}));
  const {executionIntent}=await env.orch.dispatchTaskAttempt(task.taskId,{prompt:'hold'});
  expect(store.heldResources()).toMatchObject([{...claim,uncertain:true}]);
  await env.restart();
  const reopened=env.orch.store, other=peer.orch.store;
  other.resourcePeers=()=>[other,reopened];
  expect(other.resourceConflict(claim,task.taskId)).toEqual({owner:'其他工作区',uncertain:true});
  expect(other.heldResources()).toEqual([]);
  expect(reopened.resourceConflict(claim,'next')).toEqual({owner:'w1',uncertain:true});
  expect(reopened.getExecutionIntent(executionIntent.intentId)?.status).toBe('needs_reconciliation');
  await env.orch.reconciliationManager.confirmStopped('user:op','stop',task.taskId);
  expect(other.resourceConflict(claim,task.taskId)).toBeUndefined();
});

it('does not keep a named resource after a confirmed cancellation',async()=>{
  const {orch,clock}=makeSimpleEnv(async c=>c.emit({type:'turn.cancelled',hostSessionId:c.hostSessionId,
    turnId:c.turnId,timestamp:clock.now(),reason:'cancelled',cancelRequested:true,executionOutcomeUnknown:false}));
  const {store}=orch;
  const {waveId}=store.createWave({goal:'preview'});
  const t=store.createTask({waveId,projectId:'main',title:'preview',assignee:'w1',acceptanceCriteria:'done',repoWrite:false});
  store.setSetting('resource:'+t.taskId,{name:'preview',access:'shared'});
  await orch.dispatchTaskAttempt(t.taskId,{prompt:'preview'});
  expect(store.heldResources()).toEqual([]);
});
