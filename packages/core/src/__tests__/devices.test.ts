import {expect, it, onTestFinished, vi} from 'vitest';
import {addWorker,makeGitWorkspace} from './reliability-fixtures.js';
import {allocation,requestedResource} from '../runtime/resources.js';
import {collaborate} from '../runtime/collaborate.js';
function fixture(cards='0,1,2,3,4,5,6,7'){
  vi.stubEnv('AGORA_NPU_DEVICES',cards);
  vi.stubEnv('ASCEND_RT_VISIBLE_DEVICES',cards);
  onTestFinished(()=>{vi.unstubAllEnvs()});
  const env=makeGitWorkspace();
  for(const who of ['a','b','c','d','e'])addWorker(env.org,who);
  env.org.store.createWave({waveId:'w',goal:'devices'});
  const add=(id:string,req:Record<string,unknown>)=>{
    const task=env.org.store.createTask({taskId:id,assignee:id,waveId:'w',projectId:'main',title:id,repoWrite:false,acceptanceCriteria:id});
    env.org.store.setSetting('resource:'+id,requestedResource({action:'delegate',...req}));
    return task;
  };
  return {env,org:env.org,store:env.org.store,add};
}

it('leases three disjoint pairs, preserves a single free card and hands off only after release',async()=>{
  const {env,org,store,add}=fixture('7,6,5,4,3,2,1');
  const free=new Map<string,()=>void>();
  const req={resourceType:'npu',count:2};
  for(const id of ['a','b','c'])add(id,req);
  env.setTurnHandler(async turn=>{
    const id=turn.hostSessionId.split(':')[1]!;
    await new Promise<void>(r=>free.set(id,r));
    turn.emit({type:'turn.completed',timestamp:1,hostSessionId:turn.hostSessionId,turnId:turn.turnId,finalText:'ok。',report:{}});
  });
  const run=org.runWave('w');
  try {
    await vi.waitFor(()=>expect(free.size).toBe(3));
    const devices=store.heldResources();
    expect(new Set(devices.map(d=>d.name)).size).toBe(6);
    const snap=org.buildWorkspaceSnapshot().tasks;
    expect(snap.map(t=>t.resource?.names?.length)).toEqual([2,2,2]);
    expect(snap[0]?.resource?.devices).toEqual([{physical:7,visible:0},{physical:6,visible:1}]);
    const pair=requestedResource({action:'claim',...req})!;
    expect(allocation(store,pair,'d').busy).toBeDefined();
    expect(store.resourceConflict({name:'npu:1',access:'exclusive'},'e')).toBeUndefined();
    expect(store.resourceConflict({name:'npu:6',access:'exclusive'},'e')).toBeDefined();
    free.get('a')!();
    await vi.waitFor(()=>expect(store.heldResources()).toHaveLength(4));
    expect(allocation(store,pair,'d').value?.names).toEqual(['npu-card-7','npu-card-6']);
  } finally {for(const release of free.values())release();}
  expect((await run).status).toBe('succeeded');
  expect(store.heldResources()).toEqual([]);
});

it('keeps an unknown multi-card job protected across workspaces, aliases and restart',async()=>{
  const {env,org,store,add}=fixture();
  const peer=makeGitWorkspace();
  add('a',{resources:['npu:2','npu-card-4']});
  expect(()=>requestedResource({action:'claim',resources:['npu:2','npu-card-02']})).toThrow();
  env.setTurnHandler(async t=>t.emit({type:'turn.failed',code:'LOST',message:'lost',executionOutcomeUnknown:true,
    retriable:false,timestamp:1,hostSessionId:t.hostSessionId,turnId:t.turnId}));
  await org.runWave('w');
  expect(store.heldResources()).toHaveLength(2);
  const restarted=await env.restart();
  const other=peer.org.store;
  other.resourcePeers=()=>[other,restarted.store];
  const conflict=requestedResource({action:'claim',resources:['npu-card-3','npu-card-4']})!;
  expect(other.resourceConflict(conflict,'x')).toMatchObject({owner:'其他工作区',uncertain:true});
  await restarted.reconciliationManager.confirmStopped('user:cli','resolve','a');
  expect(other.resourceConflict(conflict,'x')).toBeUndefined();
});

it('retains the declared pair for a reply without a report and for its follow-up',async()=>{
  const {env,org,store,add}=fixture();
  add('a',{});
  const seen:string[][]=[], told:string[]=[];
  let id='',next='';
  env.setTurnHandler(async t=>{
    const member=t.hostSessionId.split(':')[1]!;
    const delegate=(followUp?:string)=>collaborate(org,store.getPrincipal('a')!,'d'+(followUp??''),
      {action:'delegate',required:true,agent:'b',text:'test',repoWrite:false,...(followUp?{followUp}:{resources:['npu:1','npu:3']})}) as {taskIds:string[]};
    if(member==='a')told.push(t.prompt);
    if(member==='a'&&!id)id=delegate().taskIds[0]!;
    else if(member==='a'&&!next)next=delegate(id).taskIds[0]!;
    else if(member!=='a')seen.push(store.heldResources().map(d=>d.name));
    t.emit({type:'turn.completed',timestamp:1,hostSessionId:t.hostSessionId,turnId:t.turnId,
      finalText:member==='b'?'占用中':'ok。',report:member==='b'?undefined:{assessment:['passed']}});
  });
  const result=await org.runWave('w',{maxTicks:12});
  expect(result.status).toBe('succeeded');
  const names=['npu-card-1','npu-card-3'];
  expect(seen).toEqual([names,names]);
  // Without a report the reply still counts, for review: the owner hears so.
  expect(told[1]).toContain('"implicit":true');
  expect(org.buildWorkspaceSnapshot().tasks.find(t=>t.taskId===id)).toMatchObject({status:'succeeded',implicit:true,assessment:['unverified']});
});
