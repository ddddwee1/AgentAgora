import { confirming } from './delivery-fixture.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { remoteArgs } from '../tui/remote.js';
import { commandReceipt, goalOverview } from '../tui/results.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore, knowledgeServer, readLibrary, ManualClock, openWorkspace, UserWorkspace, allowedChecks } from '@agora/core';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';

type Call = (action:string, options:Record<string,unknown>) => unknown;
function fixture(onTurn:(id:string, call:Call, prompt:string, cancelled:()=>boolean) => unknown, projects='main: {rootDir: "."}', execution=1, residents=10) {
  const root = mkdtempSync(join(tmpdir(),'agora-team-'));
  for(const dir of ['front','back']) mkdirSync(join(root,dir));
  writeFileSync(join(root, 'agora.config.yaml'),
    'runtime: {maxResidentProcesses: '+residents+', concurrency: {execution: '+execution+'}}\nprojects:\n  ' + projects + '\n');
  const turns: string[] = [], errors: unknown[] = [];
  const mock = new ScriptedMockAdapter({onTurn: confirming(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    turns.push(id);
    const token = auth.issue(org.store.getPrincipal(id)!);
    const call: Call = (action, options) => router.callTool(token,action==='context'?'agora_context':['write','read'].includes(action)?'agora_board':'agora_collaborate',action==='context'?options:{action,...options});
    try { await onTurn(id,call,c.prompt,c.isCancelled); }
    catch (e) { errors.push(e); throw e; }
    if (c.isCancelled()) return;
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done by ' + id});
  })});
  const org = openWorkspace({workspaceId:'sample',rootDir:root,dbPath:join(root,'state.sqlite'),clock:new ManualClock(),
    providers:{'agy-acp':mock,'codex-app-server':mock}});
  const auth = new AgentTokenAuthority('local-autonomy-fixture');
  const router = new RoleScopedMcpRouter(org,auth);
  onTestFinished(async () => { await org.shutdown(); rmSync(root,{force:true,recursive:true}); });
  const user = new UserWorkspace(org);
  return {org,turns,errors,mock,user,root,auth,router,run:(text:string) => user.submit('user:local','run',{text,chief:true})};
}

it('intercepts an explicit pause while Chief is busy and never converts a question into a command', async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const a=fixture(async(id,call,prompt)=>{
    if (prompt.startsWith('[CHAT]')) return;
    if (id==='chief' && a.turns.length===1) {
      await gate;
      call('delegate',{agent:'later',text:'do this later',required:true});
    }
  });
  const running=a.run('work');
  await vi.waitFor(()=>expect(a.turns).toEqual(['chief']));
  const waveId=a.org.store.listWaves()[0]!.waveId;
  try {
    expect(await a.user.submit('user:local','pause',{text:'@chief 请先暂停当前任务，等我通知后再继续'}))
      .toMatchObject({changed:true,goals:[{waveId,running:['chief']}]});
    expect(a.org.store.listInboxDeliveries()).toHaveLength(0);
  } finally {release();}
  expect(await running).toMatchObject({status:'paused'});
  expect(a.turns).toEqual(['chief']);
  expect(await a.user.submit('user:local','question',{text:'我需要如何恢复目标？'})).toMatchObject({status:'turn.completed'});
  expect(a.org.store.goalControl(waveId).paused).toBe(true);
  expect(await a.user.submit('user:local','resume',{text:'恢复刚才暂停的目标'})).toMatchObject({changed:true});
  await vi.waitFor(()=>expect(a.org.store.getWave(waveId)?.status).toBe('succeeded'));
  expect(a.turns.filter(t=>t==='main/later')).toHaveLength(1);
  expect(a.errors).toEqual([]);
});

it('lets Chief query a different goal in a user conversation without granting a worker cross-goal control',async()=>{
  let facts:unknown;
  const a=fixture((_id,call,prompt)=>{
    if (prompt.startsWith('[CHAT]')) facts=call('context',{view:'goals'});
  });
  const {store}=a.org;
  const {waveId}=store.createWave({goal:'ongoing review'});
  store.createTask({waveId,title:'job',assignee:'chief',projectId:'main',acceptanceCriteria:'done'});
  await a.user.submit('user:local','query',{text:'还有哪些工作？'});
  expect(facts).toMatchObject({goals:[{waveId,paused:false,waiting:['chief']}]});
  expect(()=>a.org.controlGoal('agent:chief','illegal',{action:'pause',waveId})).toThrow(/操作人/);
  const token=a.auth.issue(store.getPrincipal('chief')!);
  expect(()=>a.router.callTool(token,'agora_context',{view:'goals'})).toThrow();
  expect(store.goalControl(waveId).paused).toBe(false);
});

it('pages readable results by task, names the review focus and requires an independent reviewer', async()=>{
  let source='',ref='',count=0;
  const a=fixture((id,call,prompt)=>{
    if(id==='main/reader'){
      expect(call('context',{taskId:source})).toMatchObject({evidence:'done by main/author',evidenceRef:ref});
      expect(()=>call('context',{taskId:'unknown'})).toThrow(/不可读/);
      return;
    }
    if(id!=='chief') return;
    if(++count===1){
      expect(call('context',{view:'assignment',offset:2,limit:3})).toMatchObject({acceptanceCriteria:'dit',offset:2,total:12,nextOffset:5});
      const issued=call('delegate',{agent:'author',text:'implement',required:true}) as {taskIds:string[]};
      source=issued.taskIds[0]!;
      return;
    }
    if(count>2) return;
    const results=call('context',{view:'results',limit:1}) as {results:{evidenceRef:string}[]};
    ref=results.results[0]!.evidenceRef;
    expect(prompt).toContain(ref);
    expect(call('context',{view:'results',offset:1})).toMatchObject({offset:1,total:1,results:[]});
    expect(call('context',{taskId:source,offset:5,limit:2})).toMatchObject({evidence:'by',evidenceRef:ref,nextOffset:7});
    expect(()=>call('context',{taskId:source,evidenceRef:ref})).toThrow();
    expect(()=>call('context',{view:'results',limit:0})).toThrow();
    expect(()=>call('message',{taskIds:[source],text:'FYI'})).toThrow(/普通留言/);
    const review={agent:'reader',required:true,text:'inspect',reviewOf:source,scopeDir:'front'};
    expect(()=>call('review',{...review,scopeDir:'..'})).toThrow();
    expect(()=>call('review',{...review,agent:'author'})).toThrow(/独立/);
    expect(()=>call('review',{...review,followUp:source})).toThrow();
    expect(()=>call('review',{...review,fix:true})).toThrow();
    call('review',review);
  });
  const result=await a.run('audit source');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  const review=a.org.store.listTasks().find(t=>t.assignee==='main/reader');
  expect(review).toMatchObject({targetDir:null,acceptanceCriteria:'inspect',
    helper:{focusDir:realpathSync(join(a.root,'front')),reviewOf:{taskId:source,evidenceRef:ref,author:'main/author'}}});
});

it('lets a reviewer hand out experiments but no work in the repository, with one worker slot', async () => {
  const a = fixture((id, call, prompt) => {
    if (prompt.includes('acceptedResults=')) return;
    if (id === 'chief') return void call('review',{agent:'a',text:'inspect'});
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
    if (id === 'main/b') return;
    const task = {agent:'b',text:'try it'};
    expect(() => call('review',{...task,fix:true})).toThrow(/协作修复/);
    for (const scope of [{repoWrite:true},{worktree:true},{scopeDir:'front'}]) expect(() => call('delegate',{...task,...scope})).toThrow();
    expect(() => call('delegate',{...task,readOnly:true})).toThrow(/readOnly 已移除/);
    call('delegate',task);
  });
  const result = await a.run('review');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/a','main/b','main/a','chief']);
  expect(a.org.store.listTasks().find(t=>t.assignee==='main/b')).toMatchObject({repoWrite:false,targetDir:null});
  expect(a.org.store.listPrincipals().filter(p=>p.active && p.tenure==='ephemeral')).toEqual([]);
});

it.each([false,true])('keeps advisory failure visible and honors required=%s', async required => {
  const a = fixture((id,call,prompt) => {
    if (id === 'main/expert') throw new Error('advisor unavailable');
    if (prompt.includes('advisor unavailable') || prompt.includes('failed')) return;
    if (a.turns.length > 1) throw new Error('missing advisory result');
    call('ask',{agent:'expert',text:'review', ...(required ? {required:true,wait:false} : {})});
  });
  const result = await a.run('do the work');
  expect(a.errors).toHaveLength(1);
  expect(result).toMatchObject({status:required?'failed':'succeeded'});
  expect(a.org.store.listTasks().map(t=>t.status)).toEqual([required?'failed':'succeeded','failed']);
  if (!required) expect(a.turns.at(-1)).toBe('chief');
});

it('leaves model assignment to the structured choice even if a different model was mentioned', async () => {
  const a = fixture((id,call,prompt) => {
    if(id!=='chief' || prompt.includes('acceptedResults=')) return;
    const result=call('review',{text:'check',members:[{id:'author',adapter:'agy-acp',model:'gemini-4-neon'}]});
    expect(JSON.stringify(result)).toContain('gemini-4-neon');
    expect(()=>call('review',{text:'check',agent:'new',model:'gpt-6.3-astra'})).toThrow(/members/);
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
      call('write',{itemId:'plan',revision:0,patch:{topic:'API'}});
      call('ask',{agent:'core/research',text:'inspect',itemId:'plan',required:true});
    } else if (id === 'core/research') {
      call('ask',{agent:'web/research',text:'check UI',itemId:'plan',required:true});
      call('message',{agent:'web/research',text:'from core'});
    } else if (id === 'web/research') {
      expect(prompt).toContain('from core');
      expect(call('read',{itemId:'plan'})).toMatchObject({content:{topic:'API'}});
      expect(() => call('ask',{agent:'core/research',text:'cycle'})).toThrow();
    }
  },'core: {rootDir: "."}\n  web: {rootDir: "."}');
  await a.run('coordinate');
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','core/research','web/research','core/research','chief']);
});

it('keeps a failed background suggestion in the receipt without turning it into a required delivery', async () => {
  const a=fixture(async(id,call)=>{
    if (id !== 'chief') throw new Error('unavailable');
    call('review',{agent:'advisor',text:'second opinion',wait:false});
    await vi.waitFor(()=>expect(a.org.store.listTasks().at(-1)?.status).toBe('failed'));
  },undefined,2);
  const result=await a.run('implement');
  expect(a.errors).toHaveLength(1);
  expect(result).toMatchObject({exitCode:0,status:'succeeded',deliveries:[{status:'succeeded'},{status:'failed',optional:true}]});
  expect(commandReceipt(['auto'],JSON.stringify(result))).toContain('可选协作 · 失败');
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
    const background = (action:string, agent:string) => (call(action,{agent,text:agent,wait:false}) as {taskIds:string[]}).taskIds;
    call('wait',{taskIds:[...background('ask','opinion'),...background('delegate','author')]});
  });
  expect(await a.run('deliver')).toMatchObject({status:'succeeded'});
  expect(a.errors.map(e=>(e as Error).message)).toEqual(['advice unavailable']);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(2);
  expect(a.org.store.listDependencies().map(d=>d.stage).sort()).toEqual(['adopted','rejected']);
});

it.each([true,false])('returns a stopped required helper to the owner without replaying it, follow-up=%s',async follow=>{
  let count=0;
  const a=fixture((id,call,prompt)=>{
    if(id==='main/one' && prompt.includes('original task'))throw new Error('provider interrupted');
    if(id!=='chief')return;
    if(++count===1){
      call('delegate',{agent:'one',text:'original task',wait:false});
      call('delegate',{agent:'two',text:'other task',wait:false});
    } else if(count===2){
      expect(prompt).toContain('成员本轮中断');
      expect(prompt).toContain('main/one');
      expect(prompt).toContain('main/two');
      expect(()=>call('delegate',{agent:'one',text:'original task'})).toThrow(/重放/);
      const taskIds=[a.org.store.listTasks({status:'failed'})[0]!.taskId];
      expect(()=>call('delegate',{agent:'two',text:'different member',taskIds})).toThrow(/原成员/);
      if(follow)call('delegate',{agent:'one',text:'independent validation',taskIds});
      else call('delegate',{agent:'one',text:'unrelated result'});
    }
  });
  const result=await a.run('coordinate') as {waveId:string;resumeOwner:string};
  const {org:{store,waitGroupEngine:wg}}=a;
  const [chief,one,two]=store.listTasks();
  expect(result).toMatchObject({status:'failed',resumeOwner:chief!.taskId});
  expect(a.org.buildWorkspaceSnapshot('tui').tasks[0]!.resumeOwner).toBe(true);
  expect(one!.status).toBe('failed');
  expect(two!.status).toBe('succeeded');
  const previous=store.getPrincipal('main/one')!;
  expect(previous.active).toBe(false);
  expect(await a.user.run(result.waveId)).toMatchObject({status:'failed'});
  const n=a.turns.length;
  const intent=store.listExecutionIntents({taskId:one!.taskId})[0]!;
  store.updateExecutionIntent(intent.intentId,{stopEvidence:'unknown'});
  expect(()=>wg.unpauseTask('user:local','unsafe',result.resumeOwner)).toThrow(/确认停止/);
  store.updateExecutionIntent(intent.intentId,{stopEvidence:'stopped_clean'});
  wg.unpauseTask('user:local','resume',result.resumeOwner);
  expect(wg.unpauseTask('user:local','resume',result.resumeOwner).replayed).toBe(true);
  expect(store.getPrincipal('main/one')!.generation).toBeGreaterThan(previous.generation);
  expect(store.listTasks({status:'ready'}).map(t=>t.assignee)).toEqual(['chief']);
  const end=await a.user.run(result.waveId);
  expect(a.errors.map(e=>(e as Error).message)).toEqual(['provider interrupted']);
  expect(end).toMatchObject({status:follow?'succeeded':'failed'});
  expect(a.turns.slice(n)).toEqual(['chief','main/one','chief']);
  expect(store.getTask(one!.taskId)?.status).toBe('failed');
  expect(store.listArtifacts(one!.taskId)).toHaveLength(0);
  expect(store.listAttempts(two!.taskId)).toHaveLength(1);
  expect(store.listPrincipals().some(p=>p.active&&p.tenure==='ephemeral')).toBe(false);
});

it('fails the waiting parent if a mandatory advisor fails', async () => {
  const a=fixture((id,call) => {
    if (id !== 'chief') throw new Error('required opinion unavailable');
    call('review',{agent:'advisor',text:'required opinion',required:true});
  });
  expect(await a.run('obtain approval')).toMatchObject({status:'failed'});
  expect(a.turns).toEqual(['chief','main/advisor']);
  expect(a.org.store.listTasks().map(t=>t.status)).toEqual(['failed','failed']);
});

it.each([false,true])('offers and enforces explicit shared sync for a Chief with the repository only, repoWrite=%s',async repoWrite=>{
  const a=fixture(async(id,call,prompt)=>{
    if(prompt.includes('acceptedResults='))return;
    const token=a.auth.issue(a.org.store.getPrincipal(id)!);
    const library=a.router.listToolsForToken(token).find(t=>t.name==='agora_library')!;
    const sync=(extra={})=>a.router.callTool(token,'agora_library',{action:'sync',...extra});
    const canSync=id==='chief' && repoWrite;
    expect(JSON.stringify(library.inputSchema).includes('"sync"')).toBe(canSync);
    if (canSync) {
      await expect(sync({scope:'project'})).rejects.toThrow(/共享库/);
      await expect(sync({remote:'other'})).rejects.toThrow(/共享库/);
      await expect(sync()).rejects.toThrow(/未配置/);
    } else await expect(sync()).rejects.toThrow(/Chief/);
    if(id==='chief')call('delegate',{agent:'one',text:'check'});
  });
  const home=mkdtempSync(join(tmpdir(),'agora-books-'));
  vi.stubEnv('AGORA_HOME',home);
  onTestFinished(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
  mkdirSync(join(a.root,'.agora','knowledge'),{recursive:true});
  expect(await a.user.submit('user:local','run',{text:'check library',chief:true,repoWrite})).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
});

it('exposes library and explicit worktree flags without permitting a remote workspace override', () => {
  const list = remoteArgs(['library','list','--scope','shared','--query','md']);
  expect(commandReceipt(list, JSON.stringify({scope:'shared',files:['skills/demo/SKILL.md'],total:1})))
    .toContain('skills/demo/SKILL.md');
  expect(remoteArgs(['auto','--project','main','--worktree','goal'])).toContain('--worktree');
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
  const result = await a.run('design and ask two reviewers');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(calls).toHaveLength(1);
  expect(a.turns).toEqual(['chief','main/gpt','main/gemini','chief']);
  expect(a.org.store.listTasks().every(t=>t.required)).toBe(true);
  expect(a.org.store.listPrincipals().filter(p=>p.active && p.tenure==='ephemeral')).toHaveLength(0);
});

it('bounds cross-root questions and notes by default with just one slot', async () => {
  const a = fixture((id,call,prompt) => {
    if (id === 'back/bob') {
      expect(prompt).toContain('direct-note');
      expect(prompt).not.toContain('private-draft');
      expect(()=>call('read',{scopeId:'project:front',itemId:'plan'})).toThrow();
      expect(()=>call('ask',{agent:'front/alice',text:'cycle'})).toThrow();
      return;
    }
    expect(id).toBe('front/alice');
    if (prompt.includes('acceptedResults=')) {
      expect(prompt).toContain('done by back/bob');
      return;
    }
    call('write',{itemId:'plan',revision:0,text:'private-draft'});
    const args={agent:'back/bob',text:'describe API'};
    expect(()=>call('delegate',args)).toThrow();
    expect(()=>call('review',{...args,fix:true})).toThrow();
    expect(()=>call('ask',{agent:'back/temp',text:'cross-project request'})).toThrow();
    expect(()=>call('ask',{...args,itemId:'plan'})).toThrow();
    expect(()=>call('context',{view:'channel',scopeId:'project:back'})).toThrow();
    const roster=JSON.stringify(call('context',{view:'roster'}));
      expect(roster).toContain('back/bob');
      call('message',{agent:'back/bob',text:'direct-note'});
      call('ask',{...args,required:true});
  },'front: {rootDir: front, pm: null, workers: {alice: {}}}\n  back: {rootDir: back, pm: null, workers: {bob: {}}}');
  expect(a.org.buildWorkspaceSnapshot()).not.toHaveProperty('trust');
  const result=await new UserWorkspace(a.org).submit('user:local','cross',
    {text:'coordinate directly',projectId:'front',worker:'alice'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['front/alice','back/bob','front/alice']);
  expect(a.org.store.listTasks().filter(t=>t.projectId==='back')).toMatchObject([{targetDir:null,helper:{action:'ask'}}]);
});

it('resolves a model-only invite and returns the same member without an extra setup turn', async () => {
  const a = fixture((id,call,prompt) => {
    if(id==='chief' && !prompt.includes('acceptedResults=')) {
      const result=call('review',{members:[{model:'gpt-6.3-astra'}],text:'inspect'});
      expect(result).toMatchObject({members:[{engineKind:'codex-app-server',model:'gpt-6.3-astra'}]});
    }
  });
  const result=await a.run('review');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief',expect.stringMatching(/^main\/helper-/),'chief']);
});

it('lets a delegated coordinator reach a sibling and send a suggestion upstream', async () => {
  const a=fixture((id,call,prompt)=>{
    if (prompt.includes('acceptedResults=')) {
      if (id==='chief') expect(prompt).toContain('suggest scope');
      if (id==='main/lead') expect(prompt).toContain('done by main/peer');
      return;
    }
    if (id==='chief') {
      call('delegate',{members:[{id:'lead',text:'coordinate'},{id:'peer',text:'research'}],text:'split'});
    } else if(id==='main/lead') {
      call('message',{agent:'chief',text:'suggest scope'});
      call('ask',{agent:'peer',text:'one more question'});
    }
  });
  const result=await a.run('team');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns.filter(id=>id==='main/peer')).toHaveLength(2);
  expect(a.turns).toHaveLength(6);
});

it('releases the only execution slot and resumes exactly once across a long series of reviews', async ()=>{
  let rounds=0;
  const a=fixture((id,call,prompt)=>{
    expect(prompt).not.toMatch(/attemptId=|turnId=|waveId=/);
    if(id!=='chief') return;
    if(rounds) expect(prompt.match(/done by main\/critic/g)).toHaveLength(1);
    if(rounds===32) return;
    rounds++;
    const request=call('review',{agent:'critic',text:'check pass '+rounds,required:true});
    expect(request).toMatchObject({waiting:false});
    expect(request).toMatchObject({taskIds:[expect.any(String)]});
    expect(call('wait',{})).toMatchObject({waiting:true});
  });
  const lookups=vi.spyOn(a.org.store,'listWorktreeRecords');
  const result=await a.run('repeated reviews');
  // Listing the task receipts is linear. Checking prior results must not enumerate
  // the entire worktree history for every result on every resume.
  expect(lookups.mock.calls.length).toBeLessThan(8 * a.turns.length);
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toHaveLength(65);
  expect(a.org.store.listWaitGroups()).toHaveLength(32);
  expect(a.org.store.listWaitGroups({status:'collecting'})).toEqual([]);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
  expect(a.org.store.getPrincipal('main/critic')?.active).toBe(false);
},30000);

it.each(['.', 'front'])('takes no write lock and replays an ordinary Chief message once in %s',async rootDir=>{
  const locks:number[]=[];
  const a=fixture(()=>{locks.push(a.org.store.listDirectoryLocks().length)},'main: {rootDir: '+rootDir+'}');
  const user=new UserWorkspace(a.org);
  const request=()=>user.submit('user:local','same',{text:'discuss'});
  const reply=await request();
  expect(await request()).toEqual(reply);
  expect(locks).toEqual([0]);
  expect(a.org.store.listWaves()).toHaveLength(0);
  await expect(user.submit('user:local','same',{text:'different'})).rejects.toThrow();
});

it('works in the project during a conversation, and names the directories that a member writes in now',async()=>{
  const prompts:string[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(ok=>{release=ok;});
  const a=fixture(async(id,_call,prompt)=>{
    if (id!=='chief') return gate;
    prompts.push(prompt);
    writeFileSync(join(a.root,'note-'+prompts.length+'.md'),'small change');
  },'main: {rootDir: ., workers: {writer: {}}}',2);
  const open=vi.spyOn(a.mock,'openSession');
  const say=(id:string,extra={})=>a.user.submit('user:local',id,{text:'fix the note',...extra});
  await say('before');
  const work=say('work',{projectId:'main',worker:'writer'});
  await vi.waitFor(()=>expect(a.org.store.listDirectoryLocks()).toHaveLength(1));
  await say('during');
  release();
  expect(await work).toMatchObject({status:'succeeded'});
  await say('after');
  expect(a.errors).toEqual([]);
  const root=realpathSync(a.root), chief=open.mock.calls.map(([o])=>o).filter(o=>o.principal.agentId==='chief');
  for (const {cwd,principal} of chief) expect([cwd,principal.fileScope.writableRoots]).toEqual([root,[root]]);
  expect(prompts.map(p=>p.includes('正有成员写入'))).toEqual([false,true,false]);
  expect(prompts[1]).toContain('一律派单 '+JSON.stringify([{dir:root,agent:'main/writer'}]));
  // Neither the conversation nor its question left a goal or a lock behind.
  expect(a.org.store.listWaves()).toHaveLength(1);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
});

it.each([true,false])('answers a question from a conversation while a member writes in the same directory, without a lock of its own (wait=%s)',async wait=>{
  let release!:()=>void, question='';
  const gate=new Promise<void>(ok=>{release=ok;});
  const a=fixture((id,call,prompt)=>{
    if (id==='main/writer') return gate;
    if (id==='chief') return prompt.includes('acceptedResults=') ? undefined : call('ask',{agent:'main/critic',text:'is this right?',wait});
    question=prompt;
    expect(a.org.store.listDirectoryLocks().map(l=>l.holderAgentId)).toEqual(['main/writer']);
  },'main: {rootDir: ., workers: {writer: {}, critic: {}}}',3);
  writeFileSync(join(a.root,'package.json'),JSON.stringify({scripts:{test:'true'}}));
  a.org.store.setSetting('local.checks',allowedChecks(a.root));
  const work=a.user.submit('user:local','work',{text:'write',projectId:'main',worker:'writer'});
  await vi.waitFor(()=>expect(a.org.store.listDirectoryLocks()).toHaveLength(1));
  try {
    expect(await a.user.submit('user:local','ask',{text:'ask the critic'})).toMatchObject({status:'succeeded'});
  } finally { release(); }
  expect(await work).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  // It reads what it was given: no checks to run, no files to agree on.
  expect(question).toContain('只给意见和依据');
  expect(question).not.toMatch(/agora_check|按文件分工/);
});

it.each(['conversation','task'])('lets a review that a %s asks for run in a directory of its own',async from=>{
  const a=fixture((id,call,prompt)=>{
    if(id==='chief' && !prompt.includes('acceptedResults=')) call('review',{agent:'main/critic',text:'try the script',repoWrite:false});
  },'main: {rootDir: ., workers: {critic: {}}}');
  const open=vi.spyOn(a.mock,'openSession');
  expect(await a.user.submit('user:local','review',{text:'review',chief:from==='task'})).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  const {cwd}=open.mock.calls.map(([o])=>o).find(o=>o.principal.agentId==='main/critic')!;
  expect(cwd.startsWith(realpathSync(a.root))).toBe(false);
  expect(a.org.store.listTasks().find(t=>t.assignee==='main/critic')).toMatchObject({repoWrite:false});
});

it.each(['.', 'front'])('respects wait:false and sends a single direct answer in %s',async rootDir=>{
  const a=fixture((id,call)=>{
    if(id==='chief')call('ask',{agent:'main/critic',text:'help',required:false,wait:false});
  },'main: {rootDir: '+rootDir+', workers: {critic: {}}}');
  const user=new UserWorkspace(a.org);
  const request=()=>user.submit('user:local','same',{text:'ask'});
  expect(await request()).toMatchObject({status:'succeeded'});
  expect(await request()).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/critic']);
  expect(a.org.store.listTasks()).toMatchObject([{required:false,targetDir:null}]);
});

it.each(['sync','wait','auto'])('wakes once with both invites, background join=%s',async mode=>{
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if(prompt.includes('acceptedResults=')){
      for(const who of ['alice','bob'])expect(prompt).toContain('done by main/'+who);
      return;
    }
    call('ask',{agent:'alice',text:'check',required:true});
    call('ask',{agent:'bob',text:'check',required:true,wait:mode==='sync'});
    if (mode==='wait') expect(call('wait',{})).toMatchObject({waiting:true});
  });
  expect(await a.run('check')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/alice','main/bob','chief']);
  expect(a.org.store.listWaitGroups()).toMatchObject([{status:'satisfied',quorum:{threshold:2}}]);
});

it('stops an optional read already in flight when the parent delivers',async()=>{
  let stopped = false;
  const a=fixture(async(id,call,_prompt,cancelled)=>{
    if (id === 'chief') {
      call('review',{agent:'advisor',text:'extra feedback',wait:false});
      await vi.waitFor(()=>expect(a.turns).toContain('main/advisor'));
    } else {
      await vi.waitFor(()=>expect(cancelled()).toBe(true));
      stopped=true;
    }
  },undefined,2);
  expect(await a.run('implement')).toMatchObject({exitCode:0,status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(stopped).toBe(true);
  expect(a.org.store.listTasks().at(-1)?.status).toBe('cancelled');
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
});

it('defers the write lease until self-assignment, preserves the user text and replays the same receipt',async()=>{
  const seen:number[]=[];
  const a=fixture((_id,call,prompt)=>{
    seen.push(a.org.store.listDirectoryLocks().length);
    if(prompt.startsWith('[CHAT]')) call('delegate',{agent:'chief',text:'edit',repoWrite:true});
    else expect(prompt).toContain('Do not commit.');
  });
  const user=new UserWorkspace(a.org);
  const submit=()=>user.submit('user:local','repeat',{text:'Edit. Do not commit.'});
  const result=await submit();
  expect(result).toMatchObject({status:'succeeded'});
  expect(await submit()).toMatchObject({waveId:(result as {waveId:string}).waveId});
  expect(a.errors).toEqual([]);
  expect(seen).toEqual([0,1]);
  expect(a.org.store.listTasks().map(t=>t.assignee)).toEqual(['chief']);
});

it.each(['succeeded','failed','cancelled'])('releases the only Chief and execution slot until an older goal is %s',async status=>{
  const a = fixture((_,call,prompt)=>{
    if (prompt.includes('upstream job')) {
      if (status==='failed') throw new Error('test upstream failure');
      return;
    }
    if (prompt.includes('check actual version')) {
      expect(prompt).toContain(prior.waveId);
      expect(prompt).toContain(status);
      return;
    }
    const own=a.org.getActiveExecutionContextForAgent('chief')!.waveId;
    const later=store.createWave({goal:'later'});
    for(const id of [own,later.waveId,'not-in-workspace'])
      expect(()=>call('wait',{afterWaveId:id,text:'wrong'})).toThrow();
    expect(()=>call('wait',{afterWaveId:prior.waveId,taskIds:['x'],text:'wrong'})).toThrow();
    expect(call('wait',{afterWaveId:prior.waveId,text:'check actual version'})).toMatchObject({waiting:true});
  });
  const {store}=a.org;
  const prior=store.createWave({goal:'first goal'});
  store.createTask({waveId:prior.waveId,projectId:'main',assignee:'chief',title:'upstream job',acceptanceCriteria:'upstream job'});
  const result = a.run('dependent job');
  await vi.waitFor(()=>expect(store.listTasks().some(t=>store.getSetting('afterWave:'+t.taskId)===prior.waveId)).toBe(true));
  expect(a.turns).toEqual(['chief']);
  expect(store.listExecutionIntents().some(x=>x.status==='dispatched')).toBe(false);
  if (status==='cancelled') await a.org.cancelWave('user:local','cancel-old',prior.waveId);
  else await a.org.runWave(prior.waveId);
  expect(await result).toMatchObject({status:'succeeded'});
  expect(a.errors.length).toBe(status==='failed'?1:0);
  expect(a.turns.length).toBe(status==='cancelled'?2:3);
  expect(store.listTasks().some(t=>store.getSetting('afterWave:'+t.taskId))).toBe(false);
});

it('archives visible evidence and task files without echoing either or widening the write scope', async()=>{
  const text = '## 检查结果\n' + '记录\n'.repeat(4900);
  const a = fixture(async (id,call,prompt)=>{
    if (id !== 'chief') {
      expect(await call('write',{artifact:'opinion.md',text:'## 意见'})).toMatchObject({path:'.agora/artifacts/opinion.md'});
      return;
    }
    if (prompt.includes('acceptedResults=')) {
      const {results}=call('context',{view:'results'}) as {results:{evidenceRef:string}[]};
      const evidenceRef=results[0]!.evidenceRef;
      const args={artifact:'review.md',evidenceRef};
      const reply=await call('write',args);
      expect(reply).toMatchObject({path:'.agora/artifacts/review.md', bytes:Buffer.byteLength('done by main/one')});
      expect(await call('write',args)).toEqual(reply);
      expect(await call('read',{artifact:'review.md'})).toMatchObject({text:'done by main/one'});
      await expect(call('write',{...args,evidenceRef:'art-invisible'})).rejects.toThrow();
      await expect(call('write',{...args,text:'wrong'})).rejects.toThrow();
      return;
    }
    const file='front/report.md', artifact='archive.md';
    writeFileSync(join(a.root,file),text);
    const reply=await call('write',{file,artifact});
    expect(reply).toEqual({projectId:'main',path:'.agora/artifacts/archive.md',bytes:Buffer.byteLength(text),
      sha256:createHash('sha256').update(text).digest('hex')});
    expect(readFileSync(join(a.root,'.agora/artifacts/archive.md'),'utf8')).toBe(text);
    writeFileSync(join(a.root,file),'changed');
    await expect(call('write',{file,artifact})).rejects.toMatchObject({code:'DOCUMENT_EXISTS'});
    const versioned={file,artifact,versioned:true};
    const copy=await call('write',versioned) as {path:string};
    const suffix=createHash('sha256').update('changed').digest('hex').slice(0,12);
    expect(copy).toMatchObject({previousPath:'.agora/artifacts/archive.md',path:'.agora/artifacts/archive-'+suffix+'.md'});
    expect(await call('write',versioned)).toEqual(copy);
    expect(readFileSync(join(a.root,copy.path),'utf8')).toBe('changed');
    expect(readFileSync(join(a.root,'.agora/artifacts/archive.md'),'utf8')).toBe(text);
    symlinkSync(file,join(a.root,'sym.md'));
    linkSync(join(a.root,file),join(a.root,'hard.md'));
    writeFileSync(join(a.root,'bad.md'),Buffer.from([0xff,0]));
    writeFileSync(join(a.root,'big.md'),'a'.repeat(131073));
    for (const file of ['../report.md','sym.md','hard.md','.git/config','bad.md','big.md',join(a.root,'bad.md')])
      await expect(call('write',{file,artifact:'rejected.md'})).rejects.toThrow();
    expect(existsSync(join(a.root,'.agora/artifacts/rejected.md'))).toBe(false);
    call('review',{agent:'one',text:'check',required:true});
  },'main: {rootDir: ., workers: {one: {adapter: codex-app-server}}}');
  await a.run('save');
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/one','chief']);
});

it('shares a plan across discussion, independent review and summary without granting a source write lease',async()=>{
  const text = '# 计划\n\n- 验证编译';
  const artifact = '编译-plan.md';
  const path = '.agora/artifacts/' + artifact;
  const a = fixture(async (id,call,prompt)=>{
    if (id !== 'chief') {
      expect(prompt).toContain(path);
      expect(() => call('read',{artifact:'*'})).toThrow(/直接审阅/);
      return;
    }
    if (prompt.includes('acceptedResults=')) {
      expect(await call('read',{artifact:path})).toMatchObject({text});
      await call('write',{artifact:'build-review.md',text:'## 复核\n通过'});
      return;
    }
    expect(await call('read',{artifact:'*'})).toEqual({files:[]});
    const source = {itemId:'draft',revision:1};
    call('write',{...source,revision:0,text});
    await expect(call('write',{...source,artifact,revision:0})).rejects.toMatchObject({code:'REVISION_CONFLICT'});
    expect(await call('write',{...source,artifact})).toMatchObject({path});
    expect(await call('write',{artifact,text})).toMatchObject({path});
    await expect(call('write',{artifact,text:'覆盖'})).rejects.toMatchObject({code:'DOCUMENT_EXISTS'});
    call('review',{agent:'main/critic',text:'请审阅 '+path,itemId:source.itemId});
  }, 'main: {rootDir: ., workers: {critic: {adapter: codex-app-server}}}');
  const result = await new UserWorkspace(a.org).submit('user:test','panel',{text:'review'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/critic','chief']);
  const root = a.org.store.getProject('main')!.rootDir;
  expect(readFileSync(join(root,path),'utf8')).toBe(text);
  expect(readFileSync(join(root,'.agora/artifacts/build-review.md'),'utf8')).toBe('## 复核\n通过');
  expect(a.org.store.listTasks().every(t=>!t.targetDir)).toBe(true);
});

it('keeps project documents scoped and respects links and filename boundaries', async()=>{
  const artifact='release.md', text='checked';
  const a=fixture(async (id,call,prompt)=>{
    if (id !== 'chief') {
      await expect(call('read',{artifact,projectId:'front'})).rejects.toMatchObject({code:'POLICY_FORBIDDEN'});
      expect(await call('read',{artifact:'*'})).toEqual({files:[]});
      await expect(call('write',{artifact,text})).resolves.toMatchObject({projectId:'back'});
      await expect(call('write',{artifact,text:'replace'})).rejects.toMatchObject({code:'DOCUMENT_EXISTS'});
    } else {
      await expect(call('write',{artifact,text})).rejects.toMatchObject({code:'PROJECT_REQUIRED'});
      for (const name of ['../x.md','/tmp/out.md','bad.sh','.gitignore','*']) {
        await expect(call('write',{projectId:'front',artifact:name,text})).rejects.toMatchObject({code:'INVALID_DOCUMENT'});
      }
      await expect(call('write',{projectId:'front',artifact,text})).rejects.toMatchObject({code:'POLICY_FORBIDDEN'});
    }
  },'front: {rootDir: front}\n  back: {rootDir: back}');
  const front=a.org.store.getProject('front')!.rootDir, back=a.org.store.getProject('back')!.rootDir;
  symlinkSync(back,join(front,'.agora'));
  const user=new UserWorkspace(a.org);
  await user.submit('user:test','links',{text:'test'});
  await user.submit('user:test','back',{text:'test',projectId:'back'});
  expect(a.turns).toEqual(['chief','back/pm']);
  expect(a.errors).toEqual([]);
  expect(existsSync(join(back,'artifacts'))).toBe(false);
  expect(readFileSync(join(back,'.agora','artifacts',artifact),'utf8')).toBe(text);
});

it('hands the only resident slot from Chief to a reviewer and back',async()=>{
  const a=fixture((id,call,prompt)=>{
    if (id==='chief' && !prompt.includes('acceptedResults=')) {
      call('review',{agent:'critic',text:'review',required:true});
    }
  },undefined,1,1);
  expect(await a.run('review')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/critic','chief']);
});

it.each([false,true])('summarizes optional replies even when one reviewer failed, named=%s',async chief=>{
  let summary='';
  const a=fixture((id,call,prompt)=>{
    if(id==='main/a') throw new Error('unavailable');
    if(id!=='chief')return;
    if(prompt.includes('acceptedResults=')){summary=prompt;return;}
    call('review',{members:[{id:'main/a'},{id:'main/b'}],text:'check',required:false});
  },'main: {rootDir: ., workers: {a: {}, b: {}}}');
  const result=await new UserWorkspace(a.org).submit('user:test','panel',{text:'review',chief});
  expect(result).toMatchObject({status:'succeeded'});
  expect(summary).toContain('done by main/b');
  expect(summary).toContain('failed');
  expect(a.turns.filter(t=>t==='chief')).toHaveLength(2);
});

it.each([false,true])('joins a cross-project review once, separate calls=%s',async separate=>{
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    const members=[{id:'left/a'},{id:'right/b'}];
    if(prompt.includes('acceptedResults=')){
      for(const m of members)expect(prompt).toContain('done by '+m.id);
      return;
    }
    if(separate)for(const m of members)call('review',{agent:m.id,text:'check'});
    else call('review',{members,text:'check'});
  },'left: {rootDir: ., workers: {a: {}}}\n  right: {rootDir: ., workers: {b: {}}}');
  const result=await new UserWorkspace(a.org).submit('user:test','panel',{text:'review'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','left/a','right/b','chief']);
  expect(a.org.store.listTasks().every(t=>!t.targetDir)).toBe(true);
});

it('lets multiple direct questions opt out of the Chief follow-up',async()=>{
  const a=fixture((id,call)=>{
    if(id==='chief'&&a.turns.length===1)call('ask',{members:[{id:'main/a'},{id:'main/b'}],text:'check',wait:false});
  },'main: {rootDir: ., workers: {a: {}, b: {}}}');
  const result=await new UserWorkspace(a.org).submit('user:test','ask',{text:'ask'});
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/a','main/b']);
  expect(a.org.store.listTasks().every(t=>!t.required)).toBe(true);
});

it('resumes Chief with an existing probe and the complete request before closing a conversational wave',async()=>{
  const text='核对型号，再给出团队预览和知识沉淀计划';
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if (a.turns.length===1) {
      const args={commandId:'probe-call',text:'verify model',required:true,
        members:[{id:'astra-probe',adapter:'codex-app-server',model:'gpt-6.3-astra',effort:'max'}]};
      const first=call('ask',args);
      expect(first).toMatchObject({resumeChief:true});
      expect(call('ask',args)).toMatchObject({replayed:true,resumeChief:true});
      return;
    }
    expect(prompt).toContain(text);
    expect(prompt).toContain('done by chief');
    expect(prompt).toContain('acceptedResults=');
    expect(prompt).toContain('done by main/astra-probe');
    expect(a.org.store.listWaves()[0]?.status).toBe('running');
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
  },undefined,1,1);
  const send=()=>a.user.submit('user:local','original',{text});
  expect(await send()).toMatchObject({status:'succeeded'});
  expect(await send()).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/astra-probe','chief']);
  const tasks=a.org.store.listTasks();
  const owner=tasks.find(t=>t.assignee==='chief')!;
  expect(owner).toMatchObject({required:true,status:'succeeded',targetDir:null});
  expect(tasks.find(t=>t.assignee==='main/astra-probe')).toMatchObject({
    targetDir:null,helper:{parent:owner.taskId,action:'ask'}});
  expect(a.org.store.listWaitGroups({taskId:owner.taskId})).toHaveLength(1);
  expect(a.org.store.getPrincipal('main/astra-probe')?.active).toBe(false);
});

it('collects mixed conversational asks and reviews once, including optional failures',async()=>{
  const a=fixture((id,call,prompt)=>{
    if(id==='main/offline') throw Error('offline');
    if(id!=='chief')return;
    if(a.turns.length===1){
      call('ask',{agent:'expert',text:'advise'});
      call('ask',{agent:'offline',text:'advise',required:false});
      call('review',{agent:'critic',text:'review'});
    } else {
      expect(prompt).toContain('done by main/expert');
      expect(prompt).toContain('done by main/critic');
      expect(prompt).toContain('failed');
    }
  });
  const result=await a.user.submit('user:local','mixed',{text:'plan only'});
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.errors.map(String)).toEqual(['Error: offline']);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(2);
  expect(a.org.store.listTasks().every(t=>!t.targetDir)).toBe(true);
});

it('feeds replies into an existing Chief assignment without creating a second owner', async () => {
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief') return;
    if(a.turns.length===1){
      call('delegate',{agent:'chief',text:'use the evidence to prepare the plan'});
      call('ask',{agent:'expert',text:'run probe',required:true});
    } else {
      expect(prompt).toContain('use the evidence to prepare the plan');
      expect(prompt).toContain('done by main/expert');
    }
  });
  const result=await a.user.submit('user:local','own',{text:'verify then plan'});
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/expert','chief']);
  expect(a.org.store.listTasks()).toHaveLength(2);
});

it('keeps a failed required probe from being reported as a successful goal',async()=>{
  const a=fixture((id,call)=>{
    if(id==='main/probe')throw new Error('probe failed');
    if(a.turns.length===1) call('ask',{agent:'probe',required:true,text:'check'});
  });
  const result=await a.user.submit('user:local','required',{text:'verify first'});
  expect(result).toMatchObject({status:'failed',reason:'required_failed'});
  expect(a.errors.map(String)).toEqual(['Error: probe failed']);
  expect(a.org.store.listWaitGroups({status:'collecting'})).toHaveLength(0);
});

it('keeps an unsuccessful Chief follow-up from being hidden by a successful probe',async()=>{
  const a=fixture((id,call)=>{
    if(id!=='chief')return;
    if(a.turns.length>1)throw new Error('incomplete plan');
    call('ask',{agent:'probe',text:'check',required:true});
  });
  const result=await a.user.submit('user:local','finish',{text:'verify then plan'});
  expect(result).toMatchObject({status:'failed',reason:'required_failed'});
  expect(a.turns).toEqual(['chief','main/probe','chief']);
  expect(a.errors.map(String)).toEqual(['Error: incomplete plan']);
});

it('delivers a human correction only to the addressed member',async()=>{
  const a=fixture(()=>{},'main: {rootDir: ., workers: {a: {}}}');
  await a.org.intervene('user:test','main/a','only for A');
  expect(a.org.store.listInboxDeliveries().map(d=>d.recipientAgentId)).toEqual(['main/a']);
});

it('collects a PM and a worker from distinct roots without copying a private board or spawning a proxy',async()=>{
  const members=[{id:'left/pm'},{id:'right/b'}];
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if(prompt.includes('acceptedResults=')){
      for(const m of members) expect(prompt).toContain('done by '+m.id);
      return;
    }
    expect(()=>call('review',{members,text:'check',itemId:'private'})).toThrow();
    expect(a.org.store.listTasks()).toHaveLength(0);
    call('review',{members,text:'check',required:true});
  },'left: {rootDir: front}\n  right: {rootDir: back, workers: {b: {}}}');
  const result=await new UserWorkspace(a.org).submit('user:test','cross',{text:'check'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','left/pm','right/b','chief']);
  expect(a.org.store.listPrincipals().filter(p=>p.tenure==='ephemeral')).toEqual([]);
});

it('resumes each required background batch as a unit while a separate batch is still working',async()=>{
  let reviews=0;
  const reports:string[][]=[];
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief') {
      const received=['one','two','three','four','reviewer'].filter(agent=>prompt.includes('done by main/'+agent));
      reports.push(received);
      if (reports.length===1) {
        for(const pair of [['one','two'],['three','four']])
          expect(call('delegate',{members:pair.map(id=>({id})),text:'work'})).toMatchObject({waiting:false});
      } else if (reports.length===2) {
        expect(received).toEqual(['one','two']);
        call('review',{agent:'reviewer',text:'check first pair',required:true});
      } else if (reports.length===3) {
        expect(received).toContain('reviewer');
        reviews++;
      }
    } else if (id==='main/three' || id==='main/four') {
      await vi.waitFor(()=>expect(reviews).toBe(1),{timeout:2000});
      const owner=a.org.store.listTasks().find(t=>t.assignee==='chief')!;
      expect(a.org.store.listArtifacts(owner.taskId)).toHaveLength(0);
    }
  },undefined,4);
  const result=await a.run('review two teams independently');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(reports).toHaveLength(4);
  expect(reports[3]).toEqual(expect.arrayContaining(['three','four']));
  expect(a.org.store.listDependencies().every(d=>d.stage==='adopted')).toBe(true);
});

it('delivers a background batch that finished during the owner turn even if a new review is pending',async()=>{
  let sent=false, received=false;
  const a=fixture(async(id,call,prompt)=>{
    if (id==='main/two') await vi.waitFor(()=>expect(sent).toBe(true));
    if (id==='main/reviewer') await vi.waitFor(()=>expect(received).toBe(true));
    if (id!=='chief')return;
    if (!prompt.includes('acceptedResults=')) {
      for (const agent of ['one','two']) call('delegate',{agent,text:'work',wait:false});
    } else if (prompt.includes('done by main/two')) {
      received=true;
    } else if (prompt.includes('done by main/one')) {
      call('review',{agent:'reviewer',text:'check first',required:true});
      sent=true;
      await vi.waitFor(()=>expect(a.org.store.listTasks().find(t=>t.assignee==='main/two')?.status).toBe('succeeded'));
    }
  },undefined,3);
  expect(await a.run('overlap follow-ups')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(4);
});

it('combines completed background batches into one owner turn',async()=>{
  const a=fixture(async(id,call,prompt)=>{
    if(id!=='chief')return;
    if(!prompt.includes('acceptedResults=')){
      for(const agent of ['one','two'])call('delegate',{agent,text:'work',wait:false});
      await vi.waitFor(()=>expect(a.org.store.listTasks().filter(t=>t.status==='succeeded')).toHaveLength(2));
    }else{
      expect(prompt).toContain('done by main/one');
      expect(prompt).toContain('done by main/two');
    }
  },undefined,2);
  expect(await a.run('two ready teams')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(2);
});

it('respects an explicit wait across required background batches',async()=>{
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if(!prompt.includes('acceptedResults=')){
      for(const agent of ['one','two'])call('delegate',{agent,text:'work',wait:false});
      call('wait',{});
    }else{
      expect(prompt).toContain('done by main/one');
      expect(prompt).toContain('done by main/two');
    }
  });
  expect(await a.run('join all')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(2);
  expect(a.org.store.listWaitGroups()).toHaveLength(1);
});

it('continues the main branch once while a separate member waits for the user',async()=>{
  let owner=0;
  const a=fixture((id,call,prompt)=>{
    if (id==='chief') {
      owner++;
      if (owner===1) call('delegate',{members:[{id:'lab'},{id:'one'},{id:'two'}],text:'probe',wait:false});
      if (owner===2) {
        expect(prompt).toContain('done by main/one');
        expect(prompt).toContain('done by main/two');
        expect(prompt).not.toContain('done by main/lab');
        call('review',{agent:'peer',text:'use main results',required:true});
      }
    } else if (id==='main/lab' && !prompt.includes('human_answers')) call('blocked',{user:true,text:'which lab?'});
  });
  const result=await a.run('independent lab') as {status:string;waveId:string};
  expect(a.errors).toEqual([]);
  expect(result.status).toBe('awaiting_human');
  expect(a.turns.filter(id=>id==='main/peer')).toHaveLength(1);
  expect(a.org.store.listArtifacts(a.org.store.listTasks()[0]!.taskId)).toHaveLength(0);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
  const count=a.turns.length;
  await a.user.run(result.waveId);
  expect(a.turns).toHaveLength(count);
  const [q]=a.org.store.listUserInputs({status:'pending'});
  await a.org.answerUserInput('user:local','answer',{inputId:q!.inputId,answers:{answer:['skip lab']}});
  expect(await a.user.run(result.waveId)).toMatchObject({status:'succeeded'});
  expect(a.turns.filter(id=>id==='main/one')).toHaveLength(1);
});

it('routes an active peer note exactly once after commit and never labels it user input',async()=>{
  let live=false;
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief'&&!prompt.includes('acceptedResults=')){
      call('delegate',{members:[{id:'a'},{id:'b'}],text:'probe',wait:false,repoWrite:false});
    }else if(id==='main/a'){
      await vi.waitFor(()=>expect(live).toBe(true));
      const args={agent:'b',text:'adjust columns',commandId:'same-note'};
      call('message',args);
      expect(call('message',args)).toMatchObject({replayed:true});
    }else if(id==='main/b'){
      live=true;
      await vi.waitFor(()=>expect(steer).toHaveBeenCalledTimes(1));
      expect(a.org.store.listDirectoryLocks()).toEqual([]);
    }
  },undefined,2);
  const steer=vi.spyOn(a.mock,'steerTurn');
  const result=await a.run('peers');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  const body=steer.mock.calls[0]![2];
  expect(body).toContain('agent:main/a');
  expect(body).toContain('adjust columns');
  expect(body).not.toContain('human_override');
  expect(a.org.store.listInboxDeliveries({recipientAgentId:'main/b'})).toMatchObject([{status:'confirmed'}]);
});

it.each(['whole','paged','gap'])('only skips another summary after a complete %s read and confirmation',async mode=>{
  const a=fixture(async(id,call,prompt)=>{
    if(id!=='chief'||prompt.includes('acceptedResults='))return;
    const {taskIds}=call('review',{agent:'one',required:true,wait:false,text:'review'}) as {taskIds:string[]};
    await vi.waitFor(()=>expect(a.org.store.getTask(taskIds[0]!)?.status).toBe('succeeded'));
    const {results}=call('context',{view:'results'}) as {results:{evidenceRef:string}[]};
    const evidenceRef=results[0]!.evidenceRef;
    if(mode==='whole') expect(call('context',{evidenceRef})).toMatchObject({evidence:'done by main/one'});
    else {
      call('context',{evidenceRef,offset:5,limit:30});
      call('context',{evidenceRef,offset:0,limit:mode==='gap'?4:5});
    }
  },undefined,2);
  const result=await a.run('summarize');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/one',...(mode==='gap'?['chief']:[])]);
  expect(a.org.store.listWaitGroups()).toMatchObject([{status:'satisfied'}]);
  expect(a.org.store.listResumeIntents()).toHaveLength(mode==='gap'?1:0);
});

it('keeps a successful sibling file available until the recovered goal settles',async()=>{
  let path='', owner=0;
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief'){
      owner++;
      if(owner===1)call('delegate',{members:[{id:'build'},{id:'reviewer'}],text:'first',repoWrite:false});
      if(owner===2){
        expect(call('context',{view:'results'})).toMatchObject({builds:[{path}]});
        expect(readFileSync(path,'utf8')).toBe('report');
        const taskIds=[a.org.store.listTasks({status:'failed'})[0]!.taskId];
        call('delegate',{agent:'reviewer',text:'verify published evidence',repoWrite:false,taskIds});
      }
    } else if(id==='main/build'){
      const cwd=open.mock.calls.find(([o])=>o.principal.agentId===id)![0].cwd;
      writeFileSync(join(cwd,'report.txt'),'report');
      path=(await call('write',{file:'report.txt',versionRef:'one'}) as {path:string}).path;
    } else if(prompt.includes('first'))throw new Error('stopped');
  });
  const open=vi.spyOn(a.mock,'openSession');
  const r=await a.run('recover evidence') as {waveId:string;resumeOwner:string};
  expect(existsSync(path)).toBe(true);
  a.org.waitGroupEngine.unpauseTask('user:local','resume',r.resumeOwner);
  expect(await a.user.run(r.waveId)).toMatchObject({status:'succeeded'});
  expect(existsSync(path)).toBe(false);
  expect(a.errors.map(e=>(e as Error).message)).toEqual(['stopped']);
});

it('versioned build copy is reusable across siblings but cleaned at goal completion',async()=>{
  let path='';
  const a=fixture(async(id,call,prompt)=>{
    if (id==='chief'&&!prompt.includes('acceptedResults=')) {
      call('delegate',{members:[{id:'build'},{id:'verify'}],text:'test',repoWrite:false});
    } else if(id==='main/build'){
      const cwd=open.mock.calls.find(([o])=>o.principal.agentId===id)![0].cwd;
      expect(cwd).not.toBe(a.root);
      writeFileSync(join(cwd,'single.whl'),'built');
      symlinkSync(join(cwd,'single.whl'),join(cwd,'link.whl'));
      for (const file of ['../outside','link.whl',join(cwd,'single.whl')])
        await expect(call('write',{file,versionRef:'rev-A'})).rejects.toThrow();
      const asset=await call('write',{file:'single.whl',versionRef:'rev-A'}) as {path:string};
      path=asset.path;
      writeFileSync(join(cwd,'single.whl'),'new');
    } else if(id==='main/verify'){
      expect(call('context',{view:'results'})).toMatchObject({builds:[{path,versionRef:'rev-A',bytes:5,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)}]});
      expect(readFileSync(path,'utf8')).toBe('built');
    }
  });
  const open=vi.spyOn(a.mock,'openSession');
  const result=await a.run('build once');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(path).not.toBe('');
  expect(existsSync(path)).toBe(false);
});

it('lets a delegator pause, narrow, resume and reassign only its own unstarted task',async()=>{
  const a=fixture((id,call,prompt)=>{
    if(id==='chief' && !prompt.includes('acceptedResults=')) {
      const {taskIds}=call('delegate',{agent:'a',repoWrite:true,text:'write'}) as {taskIds:string[]};
      call('review',{agent:'b',text:'advise'});
      call('adjust',{taskIds,pause:true,scopeDir:'front',agent:'b'});
      expect(a.org.store.getTask(taskIds[0]!)).toMatchObject({assignee:'main/b',status:'paused'});
      expect(()=>call('adjust',{taskIds,scopeDir:'back'})).toThrow();
      expect(()=>call('adjust',{taskIds:[a.org.store.listTasks()[0]!.taskId],pause:true})).toThrow();
      call('adjust',{taskIds,pause:false});
    }
  });
  const result=await a.run('adjust');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/b','main/b','chief']);
});

it('allows working consultation while the owner decides how to unblock a peer',async()=>{
  const a=fixture((id,call,prompt)=>{
    if(id==='chief' && a.turns.length===1) call('delegate',{agent:'one',text:'probe'});
    if(id==='main/one' && !prompt.includes('委派人回复')) call('blocked',{text:'what next?'});
    if(id==='chief' && prompt.includes('本轮只答复协作者') && !prompt.includes('done by main/expert')){
      if (a.turns.length>5) throw new Error('consultation loop');
      call('ask',{agent:'expert',text:'give advice'});
    }
  });
  const result=await a.run('unblock');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/one','chief','main/expert','chief','main/one','chief']);
  expect(a.org.store.listUserInputs()).toHaveLength(0);
});

it('keeps an escalated decision with the one blocked helper, even with a single execution slot',async()=>{
  const a=fixture((id,call,prompt)=>{
    if (id==='chief' && a.turns.length===1) call('delegate',{members:[{id:'a'},{id:'b'}],text:'measure'});
    if (id==='main/a' && !prompt.includes('human_answers')) call('blocked',{text:'access?'});
    if (id==='chief' && prompt.includes('本轮只答复协作者')) call('blocked',{user:true,text:'user decision?'});
  });
  const result=await a.run('owners') as {status:string;waveId:string};
  expect(a.errors).toEqual([]);
  expect(result.status).toBe('awaiting_human');
  expect(a.turns).toContain('main/b');
  const [q]=a.org.store.listUserInputs({status:'pending'});
  expect(a.org.store.getTask(q!.taskId)?.assignee).toBe('main/a');
  await a.org.answerUserInput('user:local','answer',{inputId:q!.inputId,answers:{answer:['ok']}});
  expect(await a.user.run(result.waveId)).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
});

it('keeps coordination lock-free and reacquires only when the Chief requests a writing turn',async()=>{
  const leases:number[]=[];
  const a=fixture((_id,call,prompt)=>{
    leases.push(a.org.store.listDirectoryLocks().length);
    if(prompt.startsWith('[CHAT]')) call('delegate',{agent:'chief',text:'coordinate'});
    else if(!prompt.includes('write myself')) call('continue',{repoWrite:true,text:'write myself'});
  });
  const result=await a.user.submit('user:local','test',{text:'coordinate and implement'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(leases).toEqual([0,0,1]);
});

it.each(['message','reply'])('allows a live owner to answer a helper via %s without a second owner turn',async action=>{
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief' && a.turns.length===1) {
      const {taskIds}=call('delegate',{agent:'a',wait:false,text:'adjust'}) as {taskIds:string[]};
      await vi.waitFor(()=>expect(steer).toHaveBeenCalledTimes(1));
      expect(steer.mock.calls[0]![2]).toContain('which setting?');
      expect(call(action,{taskIds,text:'use blue'})).toMatchObject({answered:taskIds[0]});
      await vi.waitFor(()=>expect(a.org.store.getTask(taskIds[0]!)?.status).toBe('succeeded'));
      expect(call('wait',{taskIds})).toMatchObject({waiting:false});
    } else if(id==='main/a' && !prompt.includes('委派人回复 use blue')) {
      if(a.turns.length>2)throw new Error('lost answer');
      call('blocked',{text:'which setting?'});
    }
  },undefined,2);
  const steer=vi.spyOn(a.mock,'steerTurn');
  const r=await a.run('respond while active');
  expect(a.errors).toEqual([]);
  expect(r).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/a','main/a']);
  expect(a.org.store.listUserInputs()).toHaveLength(0);
});

it('keeps a rejected peer steer queued and refuses to deliver it to an unrelated wave',async()=>{
  let ready=false;
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief' && !prompt.includes('acceptedResults=')) {
      call('delegate',{members:[{id:'a'},{id:'b'}],text:'start'});
    } else if (id==='main/a') {
      await vi.waitFor(()=>expect(ready).toBe(true));
      call('message',{agent:'b',text:'current goal only'});
    } else if (id==='main/b') {
      ready=true;
      await vi.waitFor(()=>expect(steer).toHaveBeenCalledTimes(1));
    }
  },undefined,2);
  const steer=vi.spyOn(a.mock,'steerTurn').mockResolvedValue('rejected');
  const result=await a.run('test requeue');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  const [delivery]=a.org.store.listInboxDeliveries({recipientAgentId:'main/b'});
  expect(delivery?.status).toBe('queued');
  expect(a.org.store.leaseInboxDeliveries({recipientAgentId:'main/b',generation:delivery!.generation,
    scopes:['project:main'],waveId:'other',turnLease:'next',leaseAttemptId:'next'})).toHaveLength(0);
});

it.each(['continue','fresh','crowded','review'] as const)('links scoped follow-ups and isolates %s sessions',async mode=>{
  let previous='', count=0;
  const a=fixture((id,call,prompt)=>{
    const action=mode==='review'?'review':'delegate';
    if(id==='chief'){
      if(count===0){
        previous=(call(action,{agent:'expert',text:'first task',required:true}) as {taskIds:string[]}).taskIds[0]!;
      }else if(count===1){
        const request={agent:'expert',text:'changed lines',required:true,followUp:previous};
        if(mode==='crowded')a.org.store.setSetting('usage:task:'+previous,{engines:{test:{contextWindowSize:128,contextUsedTokens:124}}});
        expect(()=>call(action,{...request,agent:'unrelated'})).toThrow();
        expect(()=>call(action,{...request,followUp:'other'})).toThrow();
        if(mode==='review') expect(()=>call(action,{...request,fix:true})).toThrow(/followUp/);
        call(action,{...request,fresh:mode==='fresh'});
      }
    }else {
      count++;
      if(count===2){
        expect(prompt).toContain('changed lines');
        expect(prompt).toContain('上次交付');
        if(mode==='review')expect(prompt).toContain('修复和影响范围');
      }
    }
  });
  const open=vi.spyOn(a.mock,'openSession');
  const result=await a.run('follow up');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  const sessions=open.mock.calls.filter(([c])=>c.principal.agentId==='main/expert');
  expect(sessions).toHaveLength(mode==='continue'?1:2);
  expect(count).toBe(2);
  expect(a.org.store.getPrincipal('main/unrelated')).toBeNull();
});

it('starts a default assignment during the caller turn, then sends only the reports it requested',async()=>{
  let started=false;
  const a=fixture(async(id,call,prompt)=>{
    if(id!=='chief'){started=true;return;}
    if(prompt.includes('acceptedResults='))return;
    expect(call('delegate',{agent:'worker',text:'compile'})).toMatchObject({waiting:false});
    await vi.waitFor(()=>expect(started).toBe(true));
  },undefined,2);
  expect(await a.run('parallel')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/worker','chief']);
});

it('keeps the lease but frees a single model slot until a background check exits',async()=>{
  let resumed=0;
  const a=fixture(async(id,call,prompt)=>{
    const root=a.root;
    if(id==='chief' && !prompt.includes('acceptedResults=')){
      call('delegate',{members:[{id:'builder'},{id:'peer',repoWrite:false}],text:'collaborate'});
    } else if(id==='main/builder') {
      if(prompt.includes('后台检查')){
        expect(prompt).toContain('通过');
        resumed++;
        return;
      }
      const token=a.auth.issue(a.org.store.getPrincipal(id)!);
      expect(await a.router.callTool(token,'agora_check',{name:'test',background:true})).toMatchObject({background:true});
    } else if(id==='main/peer'){
      expect(a.org.store.listDirectoryLocks().map(l=>l.holderAgentId)).toContain('main/builder');
      expect(a.org.buildWorkspaceSnapshot().tasks.find(t=>t.assignee==='main/builder')?.activity?.phase).toContain('后台检查');
      writeFileSync(join(root,'go'),'ready');
    }
  });
  writeFileSync(join(a.root,'package.json'),JSON.stringify({scripts:{test:
    "node -e \"let n=0;setInterval(()=>{if(require('fs').existsSync('go'))process.exit(0); if(++n>80)process.exit(2)},30)\""}}));
  a.org.store.setSetting('local.checks',allowedChecks(a.root));
  expect(await a.run('build while busy')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns.filter(id=>id!=='chief')).toEqual(['main/builder','main/peer','main/builder']);
  expect(resumed).toBe(1);
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
},10000);

it('reads long shared documents in bounded pages without truncating the file', async()=>{
  const a=fixture(async(id,call)=>{
    const artifact='notes.md', text='字'.repeat(9012);
    await call('write',{artifact,text});
    const first=await call('read',{artifact}) as {text:string;nextOffset:number};
    expect(first.text.length).toBe(6000);
    const second=await call('read',{artifact,offset:first.nextOffset}) as {text:string};
    expect(first.text+second.text).toBe(text);
    await expect(call('read',{artifact,offset:-1})).rejects.toThrow(/区间/);
  });
  await a.run('inspect docs');
  expect(a.errors).toEqual([]);
});

it('keeps the full assignment on demand when continuing a long request',async()=>{
  const goal='Implement the change. '+'long requirement '.repeat(96)+'preserve this final clause';
  const a=fixture(async(id,call,prompt)=>{
    if(id!=='chief')return;
    if(a.turns.length===1){
      expect(prompt).toContain('preserve this final clause');
      call('delegate',{agent:'reader',text:'inspect'});
    }else{
      expect(prompt).toContain('view="assignment"');
      expect(prompt).not.toContain('preserve this final clause');
      expect(await call('context',{view:'assignment'})).toMatchObject({acceptanceCriteria:goal});
    }
  });
  expect(await a.run(goal)).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  const tasks=a.org.buildWorkspaceSnapshot().tasks;
  expect(goalOverview(tasks)).toMatchObject({label:'已交付',delivered:2,total:2,active:0,members:2});
  expect(goalOverview([...tasks,{...tasks[1]!,taskId:'superseded',assessment:['failed'],replacedBy:tasks[1]!.taskId}]))
    .toMatchObject({label:'已交付',delivered:2,total:2});
});

function registerCheck(a:ReturnType<typeof fixture>,shell:string) {
  const dir=join(a.root,'.agora','checks');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'local.sh'),shell);
  a.org.store.setSetting('local.checks',allowedChecks(a.org.store.getSetting<string>('root')!,true));
}

it.each([true,false])('collects a failed check once, and reads private log pages after yielding=%s',async yieldTurn=>{
  const a=fixture(async(id,call,prompt)=>{
    const token=a.auth.issue(a.org.store.getPrincipal(id)!);
    const check=(opts:Record<string,unknown>)=>a.router.callTool(token,'agora_check',{name:'local.sh',...opts});
    if(a.turns.length===1){
      await expect(check({background:true})).resolves.toMatchObject({background:true});
      await expect(check({background:true})).rejects.toThrow();
      if(yieldTurn)return;
      await expect(check({})).resolves.toMatchObject({ok:false});
    }else expect(prompt).toContain('后台检查 local.sh 未通过');
    await expect(check({offset:-1})).rejects.toThrow();
    await expect(check({offset:0,background:true})).rejects.toThrow();
    await expect(check({offset:0,limit:5})).resolves.toMatchObject({output:'start',nextOffset:5});
    await expect(check({offset:5})).resolves.toMatchObject({output:expect.stringContaining('private-output')});
    expect(JSON.stringify(a.org.buildWorkspaceSnapshot())).not.toContain('private-output');
  });
  registerCheck(a,"echo run >> executed; echo 'start private-output'; exit 1");
  expect(await a.run('do not lose a failed check')).toMatchObject({status:'failed'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toHaveLength(yieldTurn?2:1);
  expect(readFileSync(join(a.root,'executed'),'utf8')).toBe('run\n');
});

it('cancels the background check process and releases its lease without waking the model',async()=>{
  const a=fixture(async id=>{
    const token=a.auth.issue(a.org.store.getPrincipal(id)!);
    await a.router.callTool(token,'agora_check',{name:'local.sh',background:true});
  });
  registerCheck(a,'echo $$ > child.pid; exec sleep 8');
  const run=a.run('cancel long check');
  await vi.waitFor(()=>expect(existsSync(join(a.root,'child.pid'))).toBe(true));
  const pid=Number(readFileSync(join(a.root,'child.pid'),'utf8'));
  const {waveId}=a.org.store.listTasks()[0]!;
  expect(a.org.store.listDirectoryLocks()).toHaveLength(1);
  a.org.cancelWave('user:local','cancel',waveId);
  await a.org.waitForWaveCancellation(waveId);
  expect(await run).toMatchObject({status:'cancelled'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief']);
  expect(()=>process.kill(pid,0)).toThrow();
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
});

it('keeps the Chief local even if an old contributor profile exists',async()=>{
  const home=mkdtempSync(join(tmpdir(),'agora-contributor-'));
  vi.stubEnv('AGORA_HOME',home);
  const store=new KnowledgeStore(':memory:');
  store.initialize('general');
  const author=store.reviews.grant('general','chief-local','contributor');
  const admin=store.reviews.grant('general','owner','admin');
  const server=knowledgeServer(store,home);
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  onTestFinished(async()=>{
    await new Promise<void>(ok=>server.close(()=>ok()));
    store.close();
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  });
  const address=server.address();
  if(!address || typeof address==='string') throw new Error('missing address');
  const origin='http://127.0.0.1:'+address.port;
  writeFileSync(join(home,'libraries.yaml'),JSON.stringify({version:1,sources:[{id:'general',origin}]}));
  for(const folder of ['tokens','contributors']) mkdirSync(join(home,folder));
  writeFileSync(join(home,'tokens','general'), 'a'.repeat(40),{mode:0o600});
  writeFileSync(join(home,'contributors','general.json'), JSON.stringify({
    sourceId:'general',role:'contributor',origin,token:author,
  }),{mode:0o600});
  const a=fixture(async(id,_call,prompt)=>{
    if(prompt.includes('acceptedResults='))return;
    const token=a.auth.issue(a.org.store.getPrincipal(id)!);
    const lib=a.router.listToolsForToken(token).find(t=>t.name==='agora_library');
    expect(JSON.stringify(lib?.inputSchema)).not.toContain('"submit"');
    expect(JSON.stringify(lib?.inputSchema)).toContain('"save"');
    const send=(action:string)=>a.router.callTool(token,'agora_library',{action,sourceId:'general',path:'knowledge/guide.md'});
    await expect(send('submit')).rejects.toThrow(/操作人/);
    for (const action of ['admit','approve','review','reject']) await expect(send(action)).rejects.toThrow(/操作人/);
  });
  await readLibrary(a.org,{action:'sync',sourceId:'general'},undefined,undefined,true);
  mkdirSync(join(a.root,'.agora','knowledge'),{recursive:true});
  writeFileSync(join(a.root,'.agora','knowledge','guide.md'),'候选正文');
  const result=await a.run('提交知识审核');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(store.reviews.list('general',admin).items).toEqual([]);
  expect(store.head('general')?.articles).toHaveLength(0);
});
