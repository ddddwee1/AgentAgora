import { randomBytes, randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { saveBinding, bindingFile,principalOf } from '../remote-binding.js';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { UserWorkspace } from '../workspace.js';
import { readLibrary, readSources, reread } from '../library.js';
import { localOwner, preferenceContext, preferences, remember } from '../knowledge/preferences.js';
import { makeGitWorkspace } from './reliability-fixtures.js';

afterEach(()=>vi.unstubAllEnvs());

function setup() {
  const env=makeGitWorkspace();
  vi.stubEnv('AGORA_HOME',join(env.dir,'home'));
  vi.stubEnv('AGORA_COMMONS_DIR',join(env.dir,'empty'));
  const {store}=env.org;
  const wave=store.createWave({goal:'test'});
  store.setSetting('initiator:'+wave.waveId,localOwner());
  const task=store.createTask({waveId:wave.waveId,projectId:'core',assignee:'core/named',title:'deliver',acceptanceCriteria:'ok'});
  const list=()=>preferences(env.org.store,{action:'list',projectId:'core'});
  return {env,store,task,list};
}

it('resolves explicit project memory without creating a wave and never promotes repeated corrections on its own',async()=>{
  const {env,store,task,list}=setup();
  const ws=new UserWorkspace(env.org);
  const text='记住，以后这个项目的重要设计都要三方评审';
  await expect(ws.submit('user:cli','ambiguous',{text})).rejects.toThrow(/指定/);
  await expect(ws.submit('user:remote:phone','unknown',{text,projectId:'core'})).rejects.toThrow(/配对/);
  for (let i=0;i<2;i++) await expect(ws.submit('user:cli','save',{text,projectId:'core'})).resolves.toMatchObject({status:'remembered'});
  await expect(ws.submit('user:cli','addressed',{text:'@core/named '+text})).resolves.toMatchObject({status:'remembered'});
  expect(store.listWaves()).toHaveLength(1);
  expect(list().rows).toHaveLength(1);
  const correction='以后不要再改表结构';
  for (const id of ['first','first']) remember(store,'user:cli',id,correction,'core');
  expect(list().rows).toHaveLength(1);
  remember(store,'user:cli','second',correction,'core');
  const candidate=list().rows[1]!;
  expect(candidate.status).toBe('candidate');
  expect(preferenceContext(store,task)?.prompt).not.toContain(correction);
  const update={projectId:'core',scope:list().scope,id:candidate.id,expected:candidate.revision};
  expect(()=>preferences(store,{...update,action:'enable'})).toThrow(/确认/);
  preferences(store,{...update,action:'confirm'},'confirm');
  expect(preferenceContext(store,task)?.prompt).toContain(correction);
  expect(()=>preferences(store,{...update,action:'edit',text:'stale'})).toThrow(/变化/);
  expect(preferenceContext(store,undefined,localOwner(),'cli')?.prompt).toBeUndefined();
  expect(preferenceContext(store,task,'foreign')).toBeUndefined();
  await env.restart();
  expect(preferenceContext(env.org.store,task)?.prompt).toContain(correction);
  expect(list().rows).toHaveLength(2);
});

it('applies only active preferences for the initiator and invalidates session reuse across changes',async()=>{
  const {env,store,task,list}=setup();
  const initial=preferenceContext(store,task)?.stamp;
  const scope=list().scope;
  const req={action:'add',projectId:'core',text:'先写回归测试',scope};
  const pref=preferences(store,req,'add').rows[0]!;
  expect(()=>preferences(store,{...req,text:'different'},'add')).toThrow(/更改/);
  const change={projectId:'core',scope,id:pref.id};
  const open=vi.spyOn(env.mock,'openSession');
  await env.org.dispatchTaskAttempt(task.taskId,{prompt:'test'});
  expect(open.mock.calls[0]?.[0].systemPrompt).toContain(req.text);
  preferences(store,{...change,action:'disable',expected:1});
  expect(preferenceContext(store,task)?.prompt).toBeUndefined();
  expect(preferenceContext(store,task)?.stamp).not.toBe(initial);
  const global=preferences(store,{action:'list',global:true});
  preferences(store,{action:'add',text:'默认用中文回复',global:true,scope:global.scope});
  expect(preferenceContext(store,undefined,localOwner(),'cli')?.prompt).toContain('默认用中文回复');
  preferences(store,{...change,action:'delete',expected:2});
  expect(list().rows).toHaveLength(0);
  store.setSetting('reset.generation','next');
  expect(()=>preferences(store,req,'another')).toThrow(/变化/);
});

it('keeps only the exact page of a stable main entry as a private reference and refuses substitutions',async()=>{
  const {env,store,task}=setup();
  const {org}=env;
  const {taskId,waveId,assignee}=task;
  const {attemptId}=store.createAttempt({taskId,taskRevision:1,turnId:'turn',executorAgentId:assignee});
  const actor=store.getPrincipal(assignee)!;
  const save=(args:Record<string,unknown>)=>readLibrary(org,{projectId:'core',exchange:true,action:'write',...args},undefined,undefined,true);
  const {id}=await save({title:'test note',content:'abcdefghi',expected:0}) as {id:string};
  const {ref}=await readLibrary(org,{exchange:true,action:'read',id,projectId:'core'},undefined,undefined,true) as {ref:string};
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
it('requires a live pairing for natural-language memory, even with a valid-looking operator hash',async()=>{
  const {env,list}=setup();
  const ws=new UserWorkspace(env.org);
  const origin='https://relay.invalid';
  const binding={origin,name:'test',username:'demo',key:randomBytes(32).toString('base64url'),userId:randomUUID(),deviceId:randomUUID()};
  saveBinding(binding);
  const submit=(id:string,operator:string)=>ws.submit(('user:'+operator) as `user:${string}`,id,
    {text:'记住，设计先评审',projectId:'core',pairingOrigin:origin});
  await expect(submit('fake','remote:'+'0'.repeat(32))).rejects.toThrow(/配对/);
  expect(list().rows).toHaveLength(0);
  const owner=principalOf(binding)+':phone';
  await expect(submit('valid',owner)).resolves.toMatchObject({status:'remembered'});
  unlinkSync(bindingFile(origin));
  await expect(submit('old',owner)).rejects.toThrow(/配对/);
  expect(list().rows).toHaveLength(1);
});

it('delivers one-off requests to a busy member and never blocks corrections when the candidate list is full',async()=>{
  const {env,store,list}=setup();
  const ws=new UserWorkspace(env.org);
  vi.spyOn(env.org,'isAgentBusy').mockReturnValue(true);
  const steer=vi.spyOn(env.org,'intervene');
  const text='记住，这次不要改表结构';
  await ws.submit('user:cli','one-off',{text:'@core/named '+text});
  expect(steer).toHaveBeenCalledWith('user:cli','core/named',text);
  expect(steer).toHaveBeenCalledOnce();
  expect(list().rows).toEqual([]);
  const {scope}=list();
  for (let i=0;i<24;i++) preferences(store,{action:'add',projectId:'core',scope,text:'项目偏好 '+i});
  for (const op of ['a','b']) expect(()=>remember(store,'user:cli',op,'优先使用脚本','core')).not.toThrow();
  expect(list().rows).toHaveLength(24);
});
