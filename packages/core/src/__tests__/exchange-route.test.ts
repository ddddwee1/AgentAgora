import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace } from '../workspace.js';
import { hasExchange, hasLibrary, readLibrary } from '../library.js';
import { libraryContextHint } from '../knowledge/query.js';
import { runExchange } from '../exchange/bridge.js';

vi.mock('../exchange/bridge.js', () => ({runExchange:vi.fn()}));

function fixture() {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'exchange-route-')));
  vi.stubEnv('AGORA_HOME',join(dir,'home'));
  const config = join(dir,'home','operator','exchange.json');
  mkdirSync(join(dir,'home','operator'),{recursive:true});
  writeFileSync(config,'{}',{mode:0o600});
  vi.mocked(runExchange).mockResolvedValue({sources:[]});
  const provider=new ScriptedMockAdapter({onTurn:async()=>{}});
  const org=openWorkspace({workspaceId:'fixture',rootDir:dir,dbPath:join(dir,'workspace.sqlite'),
    providers:{'agy-acp':provider,'codex-app-server':provider}});
  onTestFinished(async()=>{
    await org.shutdown();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    rmSync(dir,{recursive:true,force:true});
  });
  const chief=org.store.getPrincipal('chief')!;
  const local=(args:Record<string,unknown>)=>readLibrary(org,args,undefined,undefined,true);
  const agent=(args:Record<string,unknown>)=>readLibrary(org,args,chief);
  return {org,local,agent,config};
}

it('switches discovery, hints and reads together, with no legacy write fallback', async()=>{
  const {org,local,config}=fixture();
  expect(hasExchange()).toBe(true);
  expect(hasLibrary()).toBe(true);
  expect(libraryContextHint(org.store,'fixture','main')).toContain('agora_library');
  expect(await local({action:'sources'})).toMatchObject({exchange:true});
  expect(await local({action:'list',scope:'project'})).toMatchObject({candidates:[]});
  for(const action of ['sync','save','submit','admit','approve','assess','withdraw'])
    await expect(local({action})).rejects.toMatchObject({statusCode:403});
  expect(runExchange).toHaveBeenCalledTimes(1);
  rmSync(config);
  await expect(local({action:'search',exchange:true,query:'scope'})).resolves.toMatchObject({hits:[],sources:[{sourceId:'local'}]});
  expect(runExchange).toHaveBeenCalledTimes(1);
});

it('never lets Remote change identity, read project material or request administrative actions',async()=>{
  const {org,local}=fixture();
  const spoof={operator:true,agent:true,exchange:true,workspaceId:'elsewhere',account:'admin',remoteRead:false};
  for(const action of ['push','feedback','withdraw','admin','pending','write','history','receipt','pull'])
    await expect(readLibrary(org,{action,...spoof})).rejects.toMatchObject({statusCode:403});
  await expect(readLibrary(org,{action:'search',query:'private',scope:'project'})).rejects.toMatchObject({statusCode:403});
  await readLibrary(org,{action:'read',docId:'one',ref:'current',...spoof});
  const [ctx,args]=vi.mocked(runExchange).mock.calls[0]!;
  expect(ctx).toMatchObject({operator:false,agent:false,workspace:'fixture',project:'main',projectEpoch:org.store.getProject('main')?.epoch});
  expect(args).toMatchObject({id:'one',ref:'current',scope:'shared'});
  expect(args).not.toHaveProperty('operator');
  await local({exchange:true,action:'admin',command:'list'});
  expect(vi.mocked(runExchange).mock.calls[1]![0]).toMatchObject({operator:true,agent:false});
});

it('a valid model token cannot authorize a confirmation or mutate from a task without the repository',async()=>{
  const {org,agent}=fixture();
  const write={action:'write',title:'test',content:'draft',expected:0,scope:'CPU only'};
  const withdraw={action:'withdraw',id:'entry',base:1};
  await expect(agent(write)).rejects.toThrow(/Chief/);
  await expect(agent(withdraw)).rejects.toThrow(/Chief/);
  const {waveId}=org.store.createWave({goal:'doc'});
  const {taskId}=org.store.createTask({waveId,projectId:'main',assignee:'chief',title:'write',acceptanceCriteria:'ok'});
  org.store.updateTask(taskId,{status:'running'});
  const execution=vi.spyOn(org,'getActiveExecutionContextForAgent')
    .mockReturnValue({waveId,taskId,turnId:'turn',attemptId:'current'});
  await agent(write);
  const [ctx,params]=vi.mocked(runExchange).mock.calls[0]!;
  expect(ctx).toMatchObject({operator:false,agent:true,project:'main'});
  expect(params).toEqual(write);
  await agent(withdraw);
  expect(vi.mocked(runExchange).mock.calls[1]![1]).toEqual(withdraw);
  for (const forbidden of [{action:'push',confirm:'x'},{action:'push',op:'x'},{action:'write',operator:true},
    {action:'push',merge:'other'},{action:'push',accept:'note'},{action:'admin'},{action:'receipt'},
    {...withdraw,agent:false},{...withdraw,confirm:'x'},{...withdraw,op:'x'},{...withdraw,command:'purge'}])
    await expect(agent(forbidden)).rejects.toMatchObject({statusCode:403});
  org.store.setSetting('org.frozen',['main']);
  await expect(agent(withdraw)).rejects.toMatchObject({statusCode:403});
  org.store.setSetting('org.frozen',[]);
  org.store.setSetting('autoTree:'+taskId,{requested:true});
  await expect(agent(withdraw)).rejects.toMatchObject({statusCode:403});
  const review=org.store.createTask({waveId,projectId:'main',assignee:'chief',title:'review',acceptanceCriteria:'ok',repoWrite:false});
  org.store.updateTask(review.taskId,{status:'running'});
  execution.mockReturnValue({waveId,taskId:review.taskId,turnId:'turn2',attemptId:'another'});
  await expect(agent(write)).rejects.toMatchObject({statusCode:403});
  await expect(agent(withdraw)).rejects.toMatchObject({statusCode:403});
  await expect(agent({action:'feedback',id:'X',vote:'tested'})).rejects.toMatchObject({statusCode:403});
  await agent({action:'search',query:'word',scope:'shared'});
  execution.mockReturnValue(null);
  expect(ctx.guard).toThrow(/改变/);
});
