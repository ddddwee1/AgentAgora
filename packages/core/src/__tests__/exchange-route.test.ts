import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import type { AgentPrincipal } from '@agora/protocol';
import { openWorkspace } from '../workspace.js';
import { hasExchange, readLibrary } from '../library.js';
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

it('switches discovery and reads together', async()=>{
  const {local,config}=fixture();
  expect(hasExchange()).toBe(true);
  expect(await local({action:'sources'})).toEqual({sources:[]});
  expect(runExchange).toHaveBeenCalledTimes(1);
  rmSync(config);
  expect(hasExchange()).toBe(false);
  await expect(local({action:'search',query:'scope'})).resolves.toMatchObject({hits:[],sources:[{sourceId:'local'}]});
  expect(runExchange).toHaveBeenCalledTimes(1);
});

it('never lets Remote change identity, read project material or request administrative actions',async()=>{
  const {org,local}=fixture();
  const spoof={operator:true,agent:true,exchange:true,workspaceId:'elsewhere',account:'admin',remoteRead:false};
  for(const action of ['push','feedback','withdraw','admin','pending','write','history','receipt','pull'])
    await expect(readLibrary(org,{action,...spoof})).rejects.toMatchObject({statusCode:403});
  await expect(readLibrary(org,{action:'search',query:'private',scope:'local'})).rejects.toMatchObject({statusCode:403});
  await readLibrary(org,{action:'read',id:'one',ref:'current',...spoof});
  const [ctx,args]=vi.mocked(runExchange).mock.calls[0]!;
  expect(ctx).toMatchObject({operator:false,agent:false,workspace:'fixture',project:'main',projectEpoch:org.store.getProject('main')?.epoch});
  expect(args).toEqual({action:'read',id:'one',ref:'current',scope:'shared'});
  await local({exchange:true,action:'pull'});
  expect(vi.mocked(runExchange).mock.calls[1]![0]).toMatchObject({operator:true,agent:false});
});

it('lets every member at work write and push, and none of them confirm, merge or administer',async()=>{
  const {org,agent}=fixture();
  const write={action:'write',title:'test',content:'draft',expected:0,scope:'CPU only'};
  const withdraw={action:'withdraw',id:'entry',base:1};
  // Chief also writes in the conversation with the user.
  await agent(write);
  const {waveId}=org.store.createWave({goal:'measure'});
  const worker:AgentPrincipal={...org.store.getPrincipal('chief')!,agentId:'main/w1',role:'worker',projectId:'main',allowedScopes:['project:main']};
  org.registerAgent(worker,{engineKind:'agy-acp',model:'any'});
  const member=(args:Record<string,unknown>)=>readLibrary(org,args,org.store.getPrincipal('main/w1')!);
  await expect(member(write)).rejects.toThrow(/任务/);
  const {taskId}=org.store.createTask({waveId,projectId:'main',assignee:'main/w1',title:'measure',acceptanceCriteria:'ok',repoWrite:false});
  org.store.updateTask(taskId,{status:'running'});
  const execution=vi.spyOn(org,'getActiveExecutionContextForAgent')
    .mockReturnValue({waveId,taskId,turnId:'turn',attemptId:'current'});
  vi.mocked(runExchange).mockClear();
  await member(write);
  const [ctx,params]=vi.mocked(runExchange).mock.calls[0]!;
  expect(ctx).toMatchObject({operator:false,agent:true,project:'main'});
  expect(params).toEqual(write);
  await member(withdraw);
  expect(vi.mocked(runExchange).mock.calls[1]![1]).toEqual(withdraw);
  await expect(member({...write,hardware:'ascend950'})).rejects.toMatchObject({
    code:'INVALID_LIBRARY_ARGS', statusCode:400,
    message:expect.stringMatching(/action="write" 不支持参数 hardware.*feedback.*可用参数：.*title/),
  });
  await expect(member({action:'search',query:'npu',title:'extra'})).rejects.toMatchObject({
    code:'INVALID_LIBRARY_ARGS', statusCode:400,
    message:expect.stringMatching(/action="search" 不支持参数 title.*可用参数：query、tag、scope、limit/),
  });
  vi.mocked(runExchange).mockClear();
  await member({...write,hardware:null});
  expect(vi.mocked(runExchange).mock.calls[0]![1]).toEqual(write);
  for (const forbidden of [{action:'push',confirm:'x'},{action:'push',op:'x'},{action:'write',operator:true},
    {action:'push',merge:'other'},{action:'push',accept:'note'},{action:'admin'},{action:'receipt'},
    {...withdraw,agent:false},{...withdraw,confirm:'x'},{...withdraw,op:'x'},{...withdraw,command:'purge'}])
    await expect(member(forbidden)).rejects.toMatchObject({statusCode:403});
  execution.mockReturnValue(null);
  expect(ctx.guard).toThrow(/改变/);
});
