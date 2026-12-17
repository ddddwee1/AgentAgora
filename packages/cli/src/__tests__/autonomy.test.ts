import { expect, it, onTestFinished } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { remoteArgs } from '../tui/remote.js';
import { commandReceipt } from '../tui/results.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ManualClock, openWorkspace, UserWorkspace } from '@agora/core';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';

type Call = (action:string, options:Record<string,unknown>) => unknown;
function fixture(onTurn:(id:string, call:Call, prompt:string) => void, projects='main: {rootDir: "."}') {
  const root = mkdtempSync(join(tmpdir(),'agora-team-'));
  writeFileSync(join(root, 'agora.config.yaml'),
    'runtime: {concurrency: {worker: 1}}\nprojects:\n  ' + projects + '\n');
  const turns: string[] = [], errors: unknown[] = [];
  const mock = new ScriptedMockAdapter({onTurn: async c => {
    const id = c.hostSessionId.split(':')[1]!;
    turns.push(id);
    const token = auth.issue(org.store.getPrincipal(id)!);
    const call: Call = (action, options) => router.callTool(token,['write','read'].includes(action)?'agora_board':'agora_collaborate',{action,...options});
    try { onTurn(id,call,c.prompt); }
    catch (e) { errors.push(e); throw e; }
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done by ' + id});
  }});
  const org = openWorkspace({workspaceId:'sample',rootDir:root,dbPath:join(root,'state.sqlite'),clock:new ManualClock(),
    providers:{'agy-acp':mock,'codex-app-server':mock}});
  const auth = new AgentTokenAuthority('local-autonomy-fixture', p => org.activeReview(p.agentId)?.session);
  const router = new RoleScopedMcpRouter(org,auth);
  onTestFinished(async () => { await org.shutdown(); rmSync(root,{force:true,recursive:true}); });
  const user = new UserWorkspace(org);
  return {org,turns,errors,run:(text:string, readOnly=false) => user.submit('user:local','run',{text,mode:'run',readOnly})};
}

it('runs a nested read-only team sequentially with one worker slot', async () => {
  const a = fixture((id, call, prompt) => {
    if (prompt.includes('acceptedResults=')) return;
    if (id === 'main/b') return;
    const agent = id === 'chief' ? 'a' : 'b';
    call('spawn',{agent});
    expect(() => call('review',{agent,fix:true,text:'edit'})).toThrow();
    call('delegate',{agent,text:'inspect'});
  });
  const result = await a.run('read only',true);
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/a','main/b','main/a','chief']);
  expect(a.org.store.listTasks().every(t=>t.readOnly)).toBe(true);
  expect(a.org.store.listPrincipals().filter(p=>p.active && p.tenure==='ephemeral')).toEqual([]);
});

it.each([false,true])('keeps advisory failure visible and honors required=%s', async required => {
  const a = fixture((id,call,prompt) => {
    if (id === 'main/expert') throw new Error('advisor unavailable');
    if (prompt.includes('advisor unavailable') || prompt.includes('failed')) return;
    if (a.turns.length > 1) throw new Error('missing advisory result');
    call('spawn',{agent:'expert'});
    call('ask',{agent:'expert',text:'review', ...(required ? {required:true,wait:false} : {})});
  });
  const result = await a.run('do the work');
  expect(a.errors).toHaveLength(1);
  expect(result).toMatchObject({status:required?'failed':'succeeded'});
  expect(a.org.store.listTasks().map(t=>t.status)).toEqual(['succeeded','failed']);
  if (!required) expect(a.turns.at(-1)).toBe('chief');
});

it('leaves model assignment to the structured choice even if a different model was mentioned', async () => {
  const a = fixture((_,call) => {
    const result=call('spawn',{members:[{id:'author',adapter:'agy-acp',model:'gemini-4-neon'}]});
    expect(JSON.stringify(result)).toContain('gemini-4-neon');
    expect(()=>call('spawn',{agent:'new',model:'gpt-6.3-astra'})).toThrow(/members/);
    expect(()=>call('ask',{text:'read',members:[
      {id:'author',adapter:'codex-app-server',model:'gpt-6.3-astra'},
    ]})).toThrow(/当前模型/);
  });
  await a.run('GPT-6.3-Astra 负责评审，其他人自选型号');
  expect(a.errors).toEqual([]);
});

it('allows the Chief to deliver directly across projects sharing one root', async () => {
  const a = fixture(()=>{},'core: {rootDir: "."}\n  web: {rootDir: "."}');
  expect(await a.run('update project docs')).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief']);
  expect(a.org.store.listTasks()[0]?.assignee).toBe('chief');
});

it('routes members across logical projects sharing one physical checkout, including scoped notes', async () => {
  const a = fixture((id,call,prompt) => {
    if (prompt.includes('acceptedResults=')) return;
    if (id === 'chief') {
      call('spawn',{members:['core/research','web/research'].map(id=>({id}))});
      call('write',{itemId:'plan',revision:0,patch:{topic:'API'}});
      call('ask',{agent:'core/research',text:'inspect',itemId:'plan',required:true});
    } else if (id === 'core/research') {
      call('message',{agent:'web/research',text:'from core'});
      call('ask',{agent:'web/research',text:'check UI',itemId:'plan',required:true});
    } else if (id === 'web/research') {
      expect(prompt).toContain('from core');
      expect(call('read',{itemId:'plan'})).toMatchObject({content:{topic:'API'}});
      expect(() => call('ask',{agent:'core/research',text:'cycle'})).toThrow();
    }
  },'core: {rootDir: "."}\n  web: {rootDir: "."}');
  await a.run('coordinate',true);
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','core/research','web/research','core/research','chief']);
});

it('keeps a failed background suggestion in the receipt without turning it into a required delivery', async () => {
  const a=fixture((id,call)=>{
    if (id !== 'chief') throw new Error('unavailable');
    call('spawn',{agent:'advisor'});
    call('review',{agent:'advisor',text:'second opinion',wait:false});
  });
  const result=await a.run('implement');
  expect(a.errors).toHaveLength(1);
  expect(result).toMatchObject({exitCode:0,status:'succeeded',deliveries:[{status:'succeeded'},{status:'failed',optional:true}]});
  expect(commandReceipt(['run'],JSON.stringify(result))).toContain('可选协作 · 失败');
});

it('does not assign a mandatory independent reviewer to implement a descendant task', async () => {
  const a=fixture((id,call,prompt)=>{
    if(id==='chief' && !prompt.includes('acceptedResults=')){
      call('spawn',{members:['author','independent'].map(id=>({id}))});
      call('delegate',{agent:'author',text:'write',reviewerWorkerId:'independent'});
    } else if (id==='main/author'){
      expect(()=>call('review',{agent:'independent',text:'fix',fix:true})).toThrow(/独立验收/);
      throw new Error('stop after testing independent reviewer guard');
    }
  });
  await a.run('deliver');
  expect(a.errors.map(e=>(e as Error).message)).toEqual(['stop after testing independent reviewer guard']);
  expect(a.org.store.listTasks().some(t=>t.assignee==='main/independent')).toBe(false);
});

it('resumes once with both a failed suggestion and a valid deliverable in a mixed wait', async () => {
  const a = fixture((id, call, prompt) => {
    if (id === 'main/opinion') throw new Error('advice unavailable');
    if (id === 'main/author') return;
    if (prompt.includes('acceptedResults=')) {
      expect(prompt).toContain('done by main/author');
      expect(prompt).toContain('"advisory":true');
      return;
    }
    call('spawn',{members:['opinion','author'].map(id=>({id}))});
    const background = (action:string, agent:string) => (call(action,{agent,text:agent,wait:false}) as {taskIds:string[]}).taskIds;
    call('wait',{taskIds:[...background('ask','opinion'),...background('delegate','author')]});
  });
  expect(await a.run('deliver')).toMatchObject({status:'succeeded'});
  expect(a.errors.map(e=>(e as Error).message)).toEqual(['advice unavailable']);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(2);
  expect(a.org.store.listDependencies().map(d=>d.stage).sort()).toEqual(['adopted','rejected']);
});

it('fails the waiting parent if a mandatory advisor fails', async () => {
  const a=fixture((id,call) => {
    if (id !== 'chief') throw new Error('required opinion unavailable');
    call('spawn',{agent:'advisor'});
    call('review',{agent:'advisor',text:'required opinion',required:true});
  });
  expect(await a.run('obtain approval')).toMatchObject({status:'failed'});
  expect(a.turns).toEqual(['chief','main/advisor']);
  expect(a.org.store.listTasks().map(t=>t.status)).toEqual(['failed','failed']);
});

it('exposes library and explicit worktree flags without permitting a remote workspace override', () => {
  const list = remoteArgs(['library','list','--scope','shared','--query','md']);
  expect(commandReceipt(list, JSON.stringify({scope:'shared',files:['skills/demo/SKILL.md'],total:1})))
    .toContain('skills/demo/SKILL.md');
  expect(remoteArgs(['run','--project','main','--worktree','goal'])).toContain('--worktree');
  expect(()=>remoteArgs(['library','list','--workspace','other'])).toThrow();
});

it('invites GPT and Gemini reviewers with one request, then resumes the Chief with both reports', async () => {
  const calls: string[] = [];
  const a = fixture((id,call,prompt) => {
    if (id !== 'chief') return;
    if (prompt.includes('acceptedResults=')) {
      expect(prompt).toContain('done by main/gpt');
      expect(prompt).toContain('done by main/gemini');
      return;
    }
    calls.push(id);
    const result = call('review',{members:[
      {id:'gpt',adapter:'codex-app-server'},{id:'gemini',adapter:'agy-acp'},
    ],text:'review proposal',required:true});
    expect(result).toMatchObject({members:[
      {agentId:'main/gpt',engineKind:'codex-app-server',model:'gpt-6.2-sol',effort:'max'},
      {agentId:'main/gemini',engineKind:'agy-acp',model:'gemini-4-neon-xhigh',effort:'xhigh'},
    ]});
  });
  const result = await a.run('design and ask two reviewers',true);
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(calls).toHaveLength(1);
  expect(a.turns).toEqual(['chief','main/gpt','main/gemini','chief']);
  expect(a.org.store.listTasks().every(t=>t.required && t.readOnly)).toBe(true);
  expect(a.org.store.listPrincipals().filter(p=>p.active && p.tenure==='ephemeral')).toHaveLength(0);
});
