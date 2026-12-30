// What a member read of the notes stays a private reference of its task, and words for a busy member reach it at once.
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { UserWorkspace } from '../workspace.js';
import { readLibrary, readSources, reread } from '../library.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

afterEach(()=>vi.unstubAllEnvs());

function setup() {
  const env=makeGitWorkspace();
  vi.stubEnv('AGORA_HOME',join(env.dir,'home'));
  const {store}=env.org;
  addWorker(env.org,'named');
  const wave=store.createWave({goal:'test'});
  const task=store.createTask({waveId:wave.waveId,projectId:'main',assignee:'named',title:'deliver',acceptanceCriteria:'ok'});
  return {env,store,task};
}

it('keeps only the exact page of a stable main entry as a private reference and refuses substitutions',async()=>{
  const {env,store,task}=setup();
  const {org}=env;
  const {taskId,waveId,assignee}=task;
  const {attemptId}=store.createAttempt({taskId,taskRevision:1,turnId:'turn',executorAgentId:assignee});
  const actor=store.getPrincipal(assignee)!;
  const save=(args:Record<string,unknown>)=>readLibrary(org,{action:'write',...args},undefined,undefined,true);
  const {id}=await save({title:'test note',content:'abcdefghi',expected:0}) as {id:string};
  const {ref}=await readLibrary(org,{action:'read',id},undefined,undefined,true) as {ref:string};
  const read=()=>readLibrary(org,{action:'read',id,offset:2,limit:4,ref},actor);
  await expect(read()).rejects.toThrow(/当前任务/);
  expect(readSources(org,taskId)).toEqual([]);
  vi.spyOn(org,'getActiveExecutionContextForAgent').mockReturnValue({attemptId,taskId,waveId,turnId:'turn'});
  const result=await read() as {ref:string;content:string};
  await read();
  const pages=readSources(org,taskId);
  expect(pages).toHaveLength(1);
  const page=pages[0]!;
  expect(page).toMatchObject({attemptId,revision:1,ref:result.ref,offset:2,size:4});
  expect(JSON.stringify(store.getSetting('readPages:'+taskId))).not.toContain(result.content);
  await expect(reread(org,taskId,page.key)).resolves.toMatchObject({content:result.content,ref:result.ref});
  await save({id,expected:1,content:'different'});
  await expect(reread(org,taskId,page.key)).rejects.toThrow();
});
it('delivers an addressed request to a busy member at once',async()=>{
  const {env}=setup();
  const ws=new UserWorkspace(env.org);
  vi.spyOn(env.org,'isAgentBusy').mockReturnValue(true);
  const steer=vi.spyOn(env.org,'intervene').mockResolvedValue({status:'accepted'} as never);
  const text='这次不要改表结构';
  await ws.submit('user:cli','one-off',{text:'@named '+text});
  expect(steer).toHaveBeenCalledWith('user:cli','named',text);
  expect(steer).toHaveBeenCalledOnce();
  expect(env.org.store.listWaves()).toHaveLength(1);
});

it('talks with an idle member in its own session, also while it has a task queued',async()=>{
  const {env}=setup();
  const ws=new UserWorkspace(env.org);
  const prompts:string[]=[];
  env.setTurnHandler(async t=>{
    prompts.push(t.hostSessionId+' '+t.prompt);
    t.emit({type:'turn.completed',hostSessionId:t.hostSessionId,turnId:t.turnId,timestamp:1,finalText:'日志里没有错误'});
  });
  await expect(ws.submit('user:cli','idle',{text:'@named 看看日志'})).resolves.toMatchObject({answer:'日志里没有错误',status:'turn.completed'});
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatch(/^\S+:named \[CHAT\] /);
  expect(prompts[0]).toContain('看看日志');
  // Talking creates no goal. The queued task waits for its own turn.
  expect(env.org.store.listWaves()).toHaveLength(1);
  expect(env.org.store.listChannelMessages('project:main').map(m=>m.body)).toEqual(['看看日志','日志里没有错误']);
});
