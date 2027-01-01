import { confirming } from './delivery-fixture.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { commandReceipt, goalOverview } from '../tui/results.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ManualClock, openWorkspace, UserWorkspace } from '@agora/core';
import type { AgentPrincipal } from '@agora/protocol';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';

type Call = (action:string, options:Record<string,unknown>) => unknown;
/** Permanent members, and the directory the workspace opens, if not the one the test starts in. */
type Options = { members?: readonly string[]; dir?: string };
function fixture(onTurn:(id:string, call:Call, prompt:string, cancelled:()=>boolean, steered:()=>readonly string[]) => unknown, options:Options={}, execution=1, residents=10) {
  const base = mkdtempSync(join(tmpdir(),'agora-team-'));
  for(const dir of ['front','back']) mkdirSync(join(base,dir));
  const root = options.dir && options.dir !== '.' ? join(base,options.dir) : base;
  const configFile = join(base,'agora.config.yaml');
  writeFileSync(configFile,'runtime: {maxResidentProcesses: '+residents+', concurrency: {execution: '+execution+'}}\n');
  const turns: string[] = [], errors: unknown[] = [];
  // What Chief does with the next conversation turn that a test sends: take the work on itself, or hand it to a member.
  const routes: Record<string,unknown>[] = [];
  const mock = new ScriptedMockAdapter({onTurn: confirming(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    const token = auth.issue(org.store.getPrincipal(id)!);
    if (id === 'chief' && c.prompt.startsWith('[CHAT]') && routes.length) {
      router.callTool(token,'agora_collaborate',{action:'delegate',...routes.shift()!});
      c.emit({type:'turn.completed', hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:''});
      return;
    }
    turns.push(id);
    const call: Call = (action, options) => router.callTool(token,action==='context'?'agora_context':['write','read'].includes(action)?'agora_board':'agora_collaborate',action==='context'?options:{action,...(['delegate','review'].includes(action)?{required:true}:{}),...options});
    try { await onTurn(id,call,c.prompt,c.isCancelled,()=>c.steeredInputs); }
    catch (e) { errors.push(e); throw e; }
    if (c.isCancelled()) return;
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done by ' + id});
  })});
  const org = openWorkspace({workspaceId:'sample',rootDir:root,dbPath:join(base,'state.sqlite'),configFile,clock:new ManualClock(),
    providers:{'agy-acp':mock,'codex-app-server':mock}});
  for (const agentId of options.members ?? []) {
    const dir = org.store.project.rootDir;
    const principal: AgentPrincipal = { workspaceId:'sample', agentId, role:'worker', projectId:'main', generation:1,
      allowedScopes:['project:main'], fileScope:{projectRoots:[dir], writableRoots:[dir], sharedReadOnlyDeps:[], runtimeReadOnlyDirs:[]} };
    org.registerAgent(principal, org.resolveMemberModel(principal));
  }
  const auth = new AgentTokenAuthority('local-autonomy-fixture');
  const router = new RoleScopedMcpRouter(org,auth);
  onTestFinished(async () => { await org.shutdown(); rmSync(base,{force:true,recursive:true}); });
  const user = new UserWorkspace(org);
  const send = (route:Record<string,unknown>, text:string, commandId:string) => { routes.push(route); return user.submit('user:local',commandId,{text}); };
  return {org,turns,errors,mock,user,root,auth,router,
    /** Chief takes the work on itself, as a task that may change the project. */
    run:(text:string) => send({agent:'chief',text,repoWrite:true},text,'run'),
    /** Chief hands the work to one member. */
    assign:(agent:string,text:string,commandId='assign') => send({agent,text},text,commandId)};
}

it('lets a busy Chief pause the goal on the user’s words in its turn, and leaves resuming to the user', async()=>{
  const a=fixture(async(id,call,prompt,_cancelled,steered)=>{
    if (prompt.startsWith('[CHAT]')) return;
    if (id==='chief' && a.turns.length===1) {
      await vi.waitFor(()=>expect(steered().join('\n')).toContain('等我通知后再继续'),{timeout:3000});
      call('delegate',{agent:'later',text:'do this later',required:true});
      expect(call('pause',{waveId:a.org.store.listWaves()[0]!.waveId})).toMatchObject({changed:true});
    }
  });
  const running=a.run('work');
  await vi.waitFor(()=>expect(a.turns).toEqual(['chief']));
  const waveId=a.org.store.listWaves()[0]!.waveId;
  // Words for a busy Chief reach its turn as they are. No keyword is taken for a command.
  expect(await a.user.submit('user:local','pause',{text:'@chief 请先暂停当前任务，等我通知后再继续'})).toMatchObject({agentId:'chief'});
  expect(await running).toMatchObject({status:'paused'});
  expect(a.turns).toEqual(['chief']);
  // A question is a question. Chief answers it in the conversation, and the goal stays paused.
  expect(await a.user.submit('user:local','question',{text:'我需要如何恢复目标？'})).toMatchObject({status:'turn.completed'});
  expect(a.org.store.goalControl(waveId).paused).toBe(true);
  // Nor do words resume it: only the user's own command does.
  expect(await a.user.submit('user:local','resume-words',{text:'恢复刚才暂停的目标'})).toMatchObject({status:'turn.completed'});
  expect(a.org.store.goalControl(waveId).paused).toBe(true);
  expect(a.org.controlGoal('user:local','resume',{action:'resume',waveId})).toMatchObject({changed:true});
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
    expect(() => call('review',{...task,fix:true})).toThrow(/fix/);
    for (const scope of [{repoWrite:true},{worktree:true},{scopeDir:'front'}]) expect(() => call('delegate',{...task,...scope})).toThrow();
    expect(() => call('delegate',{...task,readOnly:true})).toThrow(/readOnly/);
    call('delegate',task);
  });
  const result = await a.run('review');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/a','main/b','main/a','chief']);
  expect(a.org.store.listTasks().find(t=>t.assignee==='main/b')).toMatchObject({repoWrite:false,targetDir:null});
  expect(a.org.store.getPrincipal('main/b')?.active).toBe(true);
});

it('leaves model assignment to the structured choice even if a different model was mentioned', async () => {
  const a = fixture((id,call,prompt) => {
    if(id!=='chief' || prompt.includes('acceptedResults=')) return;
    const result=call('review',{text:'check',members:[{id:'author',adapter:'agy-acp',model:'gemini-4-neon'}]});
    expect(JSON.stringify(result)).toContain('gemini-4-neon');
    expect(()=>call('review',{text:'check',agent:'new',model:'gpt-6.3-astra'})).toThrow(/members/);
    expect(()=>call('review',{text:'read',members:[
      {id:'author',adapter:'codex-app-server',model:'gpt-6.3-astra'},
    ]})).toThrow(/当前模型/);
  });
  await a.run('GPT-6.3-Astra 负责评审，其他人自选型号');
  expect(a.errors).toEqual([]);
});

it('keeps a failed suggestion that a conversation asked for in the receipt without turning it into a required delivery', async () => {
  const a=fixture((id,call,prompt)=>{
    if (id !== 'chief') throw new Error('unavailable');
    if (prompt.startsWith('[CHAT]')) call('review',{agent:'advisor',text:'second opinion'});
  },undefined,2);
  const result=await a.user.submit('user:local','implement',{text:'implement'}) as {deliveries:unknown[]};
  expect(a.errors).toHaveLength(1);
  expect(result).toMatchObject({exitCode:0,status:'succeeded'});
  expect(result.deliveries).toEqual(expect.arrayContaining([expect.objectContaining({status:'failed',optional:true}),
    expect.objectContaining({assignee:'chief',status:'succeeded'})]));
  expect(commandReceipt(['auto'],JSON.stringify(result))).toContain('可选协作 · 失败');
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
  const seen:string[]=[];
  const a=fixture((id,call,prompt)=>{
    if (prompt.includes('acceptedResults=')) {
      if (id==='chief') seen.push(prompt);
      if (id==='main/lead') expect(prompt).toContain('done by main/peer');
      return;
    }
    if (id==='chief') {
      const {taskIds}=call('delegate',{members:[{id:'lead',text:'coordinate'},{id:'peer',text:'research'}],text:'split'}) as {taskIds:string[]};
      call('wait',{taskIds});
    } else if(id==='main/lead') {
      call('message',{agent:'chief',text:'suggest scope'});
      call('review',{agent:'peer',text:'one more question'});
    }
  });
  const result=await a.run('team');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns.filter(id=>id==='main/peer')).toHaveLength(2);
  expect(seen.filter(p=>p.includes('suggest scope'))).toHaveLength(1);
  expect(a.turns).toHaveLength(7);
});

it('takes no write lock and replays an ordinary Chief message once',async()=>{
  const locks:number[]=[];
  const a=fixture(()=>{locks.push(a.org.store.listDirectoryLocks().length)});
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
  },{members:['main/writer']},2);
  const open=vi.spyOn(a.mock,'openSession');
  const say=(id:string,extra={})=>a.user.submit('user:local',id,{text:'fix the note',...extra});
  await say('before');
  const work=a.assign('main/writer','fix the note','work');
  await vi.waitFor(()=>expect(a.org.store.listDirectoryLocks()).toHaveLength(1));
  await say('during');
  release();
  expect(await work).toMatchObject({status:'succeeded'});
  await say('after');
  expect(a.errors).toEqual([]);
  const root=realpathSync(a.root), chief=open.mock.calls.map(([o])=>o).filter(o=>o.principal.agentId==='chief');
  for (const {cwd,principal} of chief) expect([cwd,principal.fileScope.writableRoots]).toEqual([root,[root]]);
  expect(prompts.map(p=>p.includes('写入范围可能重叠'))).toEqual([false,true,false]);
  expect(prompts[1]).toContain('"agent":"main/writer"');
  expect(prompts[1]).toContain('"dir":'+JSON.stringify(root));
  expect(prompts[1]).not.toContain('一律派单');
  // Neither the conversation nor its question left a goal or a lock behind.
  expect(a.org.store.listWaves()).toHaveLength(1);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
});

it('handles a review while another member writes',async()=>{
  let release!:()=>void, question='';
  const gate=new Promise<void>(ok=>{release=ok;});
  const a=fixture((id,call,prompt)=>{
    if (id==='main/writer') return gate;
    if (id==='chief') return prompt.includes('acceptedResults=') ? undefined : call('review',{agent:'main/critic',text:'is this right?'});
    question=prompt;
    expect(a.org.store.listDirectoryLocks().map(l=>l.holderAgentId)).toEqual(['main/writer']);
  },{members:['main/writer','main/critic']},3);
  const work=a.assign('main/writer','write','work');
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

it('sends a single direct answer without a Chief follow-up',async()=>{
  const a=fixture((id,call)=>{
    if(id==='chief')call('delegate',{agent:'main/critic',text:'help',repoWrite:false});
  },{members:['main/critic']});
  const user=new UserWorkspace(a.org);
  const request=()=>user.submit('user:local','same',{text:'ask'});
  expect(await request()).toMatchObject({status:'succeeded'});
  expect(await request()).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/critic']);
  expect(a.org.store.listTasks()).toMatchObject([{assignee:'main/critic',repoWrite:false,targetDir:null}]);
});

it('closes a conversation that asked for a review with the answer, the whole request and what Chief had said',async()=>{
  const text='核对型号，再给出团队预览';
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if(a.turns.length===1)return void call('review',{agent:'probe',text:'verify model',required:true});
    for(const part of [text,'done by chief','done by main/probe'])expect(prompt).toContain(part);
  });
  const send=()=>a.user.submit('user:local','original',{text});
  expect(await send()).toMatchObject({status:'succeeded'});
  // Sent once more by a client that lost the answer: the same goal, and no further turn.
  expect(await send()).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/probe','chief']);
});

it.each(['wait','auto'])('wakes once for an explicit wait or collects each required review automatically (%s)',async mode=>{
  const received:string[]=[];
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if(prompt.includes('acceptedResults=')){
      received.push(prompt);
      return;
    }
    for(const agent of ['alice','bob'])call('review',{agent,text:'check',required:mode==='auto'});
    if (mode==='wait') expect(call('wait',{})).toMatchObject({waiting:true,mode:'any'});
  });
  expect(await a.run('check')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns.filter(id=>id!=='chief')).toEqual(['main/alice','main/bob']);
  if(mode==='wait') {
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('done by main/alice');
    expect(received[0]).toContain('waitRemaining=');
    expect(a.org.store.listWaitGroups()).toMatchObject([{status:'satisfied',quorum:{mode:'any',threshold:1}}]);
  } else {
    expect(a.turns.filter(id=>id==='chief').length).toBeGreaterThan(2);
  }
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
    expect(reply).toEqual({path:'.agora/artifacts/archive.md',bytes:Buffer.byteLength(text),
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
  },{members:['main/one']});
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
      // An ordinary reviewer reads the shared plan itself, and holds no lock on the source.
      expect(await call('read',{artifact:path})).toMatchObject({text});
      expect(a.org.store.listDirectoryLocks().some(l=>l.holderAgentId===id)).toBe(false);
      return;
    }
    if (prompt.includes('acceptedResults=')) {
      expect(await call('read',{artifact:path})).toMatchObject({text});
      await call('write',{artifact:'build-review.md',text:'## 复核\n通过'});
      return;
    }
    expect(await call('read',{artifact:'*'})).toEqual({files:[]});
    expect(await call('write',{artifact,text})).toMatchObject({path});
    expect(await call('write',{artifact,text})).toMatchObject({path});
    await expect(call('write',{artifact,text:'覆盖'})).rejects.toMatchObject({code:'DOCUMENT_EXISTS'});
    call('review',{agent:'main/critic',text:'请审阅 '+path});
  }, {members:['main/critic']});
  const result = await new UserWorkspace(a.org).submit('user:test','panel',{text:'review'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/critic','chief']);
  const root = a.org.store.getProject('main')!.rootDir;
  expect(readFileSync(join(root,path),'utf8')).toBe(text);
  expect(readFileSync(join(root,'.agora/artifacts/build-review.md'),'utf8')).toBe('## 复核\n通过');
  expect(a.org.store.listTasks().every(t=>!t.targetDir)).toBe(true);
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

it('collects mixed conversational asks and reviews once, including optional failures',async()=>{
  const a=fixture((id,call,prompt)=>{
    if(id==='main/offline') throw Error('offline');
    if(id!=='chief')return;
    if(a.turns.length===1){
      call('review',{agent:'expert',text:'advise'});
      call('review',{agent:'offline',text:'advise',required:false});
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
      call('review',{agent:'expert',text:'run probe',required:true});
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

it('keeps an unsuccessful Chief follow-up from being hidden by a successful probe',async()=>{
  const a=fixture((id,call)=>{
    if(id!=='chief')return;
    if(a.turns.length>1)throw new Error('incomplete plan');
    call('review',{agent:'probe',text:'check',required:true});
  });
  const result=await a.user.submit('user:local','finish',{text:'verify then plan'});
  expect(result).toMatchObject({status:'failed',reason:'required_failed'});
  expect(a.turns).toEqual(['chief','main/probe','chief']);
  expect(a.errors.map(String)).toEqual(['Error: incomplete plan']);
});

it('delivers a human correction only to the addressed member',async()=>{
  const a=fixture(()=>{},{members:['main/a']});
  await a.org.intervene('user:test','main/a','only for A');
  expect(a.org.store.listInboxDeliveries().map(d=>d.recipientAgentId)).toEqual(['main/a']);
});

it.each([['also while a new review is pending',true],['with nothing else pending',false]])('delivers a background batch that finished during the owner turn, %s',async(_,review)=>{
  let sent=false, received=false;
  const a=fixture(async(id,call,prompt)=>{
    if (id==='main/two') await vi.waitFor(()=>expect(sent).toBe(true));
    if (id==='main/reviewer') await vi.waitFor(()=>expect(received).toBe(true));
    if (id!=='chief')return;
    if (!prompt.includes('acceptedResults=')) {
      for (const agent of ['one','two']) call('delegate',{agent,text:'work'});
    } else if (prompt.includes('done by main/two')) {
      received=true;
    } else if (prompt.includes('done by main/one')) {
      if (review) call('review',{agent:'reviewer',text:'check first',required:true});
      sent=true;
      await vi.waitFor(()=>expect(a.org.store.listTasks().find(t=>t.assignee==='main/two')?.status).toBe('succeeded'));
    }
  },undefined,3);
  expect(await a.run('overlap follow-ups')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(received).toBe(true);
  expect(a.turns.filter(id=>id==='chief')).toHaveLength(review?4:3);
});

it('waits for each of several reviews in turn, and gets every answer once',async()=>{
  let rounds=0;
  const a=fixture((id,call,prompt)=>{
    // A member sees the tasks of its goal.
    if(id!=='chief') return expect(call('context',{view:'tasks'})).toMatchObject({tasks:expect.arrayContaining([expect.objectContaining({assignee:id})])});
    if(rounds) expect(prompt.match(/done by main\/critic/g)).toHaveLength(1);
    if(rounds===3) return;
    call('review',{agent:'critic',text:'check pass '+ ++rounds,required:true});
    expect(call('wait',{})).toMatchObject({waiting:true});
  });
  expect(await a.run('repeated reviews')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toHaveLength(7);
});

it('combines completed background batches into one owner turn',async()=>{
  const a=fixture(async(id,call,prompt)=>{
    if(id!=='chief')return;
    if(!prompt.includes('acceptedResults=')){
      for(const agent of ['one','two'])call('delegate',{agent,text:'work'});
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

it.each(['finish','wait again','required'])('runs the follow-up before the slow sibling and wakes once per wait (%s)',async mode=>{
  const prompts:string[]=[];
  let slow='',fast='',release!:()=>void;
  const gate=new Promise<void>(ok=>{release=ok;});
  const a=fixture(async (id,call,prompt)=>{
    if (id==='main/slow') return gate;
    if (id!=='chief') return;
    prompts.push(prompt);
    if (prompts.length===1) {
      const {taskIds}=call('delegate',{members:[{id:'slow'},{id:'fast'}],text:'work',required:mode==='required'}) as {taskIds:string[]};
      slow=taskIds[0]!; fast=taskIds[1]!;
      expect(()=>call('wait',{taskIds,mode:'all'})).toThrow(/any/);
      expect(call('wait',{taskIds:[slow,fast,slow],mode:'any'})).toMatchObject({waiting:true,mode:'any'});
    }else if (prompts.length===2) {
      expect(prompt).toContain('done by main/fast');
      expect(prompt).not.toContain('done by main/slow');
      expect(prompt).toContain('waitRemaining=[{"taskId":"'+slow+'"');
      call('delegate',{agent:'next',text:'use first result',required:false});
      if (mode==='wait again') expect(call('wait',{taskIds:[slow]})).toMatchObject({waiting:true});
    }else {
      expect(prompt).toContain('done by main/slow');
      expect(prompt).not.toContain('done by main/fast');
    }
  },{},4);
  const run=a.run('first result');
  try {
    await vi.waitFor(()=>expect(a.turns).toContain('main/next'),{timeout:3000});
    const {store}=a.org;
    expect(store.getTask(slow)?.status).toBe('running');
    expect(store.getTask(fast)?.status).toBe('succeeded');
    const [first]=store.listWaitGroups();
    expect(store.listDependencies({waitGroupId:first!.waitGroupId}).map(d=>[d.targetTaskId,d.stage]))
      .toEqual([[slow,'cancelled'],[fast,'adopted']]);
    const owner=()=>store.getTask(first!.taskId)!;
    await vi.waitFor(()=>expect(owner().status).toBe(mode==='finish'?'succeeded':'waiting_dependency'));
    if(mode!=='finish')expect(store.listArtifacts(first!.taskId)).toHaveLength(0);
  }finally{release();}
  expect(await run).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(prompts).toHaveLength(mode==='finish'?2:3);
  expect(a.turns.filter(id=>id==='main/slow')).toHaveLength(1);
  expect(a.org.store.listResumeIntents('claimed')).toHaveLength(prompts.length-1);
});

it('picks up an already completed result immediately and lets a second implicit wait collect only the remainder',async()=>{
  let pass=0,release!:()=>void;
  const gate=new Promise<void>(ok=>{release=ok;});
  const a=fixture(async(id,call,prompt)=>{
    if(id==='main/slow')return gate;
    if(id!=='chief')return;
    if(++pass===1) {
      const {taskIds}=call('delegate',{members:[{id:'fast'},{id:'slow'}],text:'work',required:false}) as {taskIds:string[]};
      await vi.waitFor(()=>expect(a.org.store.getTask(taskIds[0]!)?.status).toBe('succeeded'));
      expect(call('wait',{})).toMatchObject({waiting:false,results:[{taskId:taskIds[0]}],remainingTaskIds:[taskIds[1]]});
      expect(a.org.store.listWaitGroups()).toHaveLength(0);
      expect(call('wait',{})).toMatchObject({waiting:true});
    }else{
      expect(prompt).toContain('done by main/slow');
      expect(prompt).not.toContain('done by main/fast');
      expect(call('wait',{})).toMatchObject({waiting:false,results:[]});
    }
  },{},3);
  const run=a.run('already available');
  try {await vi.waitFor(()=>expect(a.org.store.listWaitGroups()[0]?.originTurnEnded).toBe(true),{timeout:3000});}
  finally{release();}
  expect(await run).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(pass).toBe(2);
});

it('continues the main branch once while a separate member waits for the user',async()=>{
  let owner=0;
  const a=fixture((id,call,prompt)=>{
    if (id==='chief') {
      owner++;
      if (owner===1) {
        const {taskIds}=call('delegate',{members:[{id:'lab'},{id:'one'},{id:'two'}],text:'probe'}) as {taskIds:string[]};
        call('wait',{taskIds:taskIds.slice(1)});
      }
      if (owner===2) {
        expect(prompt).toContain('done by main/one');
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
      call('delegate',{members:[{id:'a'},{id:'b'}],text:'probe',repoWrite:false});
    }else if(id==='main/a'){
      await vi.waitFor(()=>expect(live).toBe(true));
      const args={agent:'b',text:'adjust columns',commandId:'same-note'};
      call('message',args);
      expect(call('message',args)).toMatchObject({replayed:true});
    }else if(id==='main/b'){
      live=true;
      await vi.waitFor(()=>expect(steer).toHaveBeenCalledTimes(1));
      expect(a.org.store.listDirectoryLocks().filter(l=>l.holderAgentId!=='chief')).toEqual([]);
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
    const {taskIds}=call('review',{agent:'one',required:true,text:'review'}) as {taskIds:string[]};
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

it('allows working consultation while the owner decides how to unblock a peer',async()=>{
  const a=fixture((id,call,prompt)=>{
    if(id==='chief' && a.turns.length===1) call('delegate',{agent:'one',text:'probe'});
    if(id==='main/one' && !prompt.includes('委派人回复')) call('blocked',{text:'what next?'});
    if(id==='chief' && prompt.includes('本轮只答复协作者') && !prompt.includes('done by main/expert')){
      if (a.turns.length>5) throw new Error('consultation loop');
      call('review',{agent:'expert',text:'give advice'});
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

it('allows a live owner to answer a helper by a message without a second owner turn',async()=>{
  const action='message';
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief' && a.turns.length===1) {
      const {taskIds}=call('delegate',{agent:'a',text:'adjust'}) as {taskIds:string[]};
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

it('continues a Chief assignment across goals with only its own report, within the original write scope',async()=>{
  let original='',other='',ref='',child='',round=0;
  const a=fixture((id,call,prompt)=>{
    if(id==='chief'){
      if (prompt.startsWith('[CHAT]')) {
        const {results}=call('context',{view:'results'}) as {results:{taskId:string}[]};
        expect(results.map(r=>r.taskId)).toContain(original);
        expect(call('context',{taskId:original,limit:4})).toMatchObject({evidence:'done',evidenceRef:ref});
        expect(call('context',{evidenceRef:ref})).toMatchObject({taskId:original,adopted:false});
        expect(()=>call('context',{view:'assignment'})).toThrow();
        call('delegate',{agent:'chief',text:'finish the earlier tests'});
      } else if (!prompt.includes('acceptedResults=')) {
        if (!round) {
          original=(call('delegate',{members:[{id:'runner',adapter:'agy-acp',model:'gemini-4-neon',effort:'xhigh'}],
            scopeDir:'front',text:'original work'}) as {taskIds:string[]}).taskIds[0]!;
          other=(call('delegate',{agent:'second',text:'private to the old goal',scopeDir:'back'}) as {taskIds:string[]}).taskIds[0]!;
        } else {
          expect(call('context',{taskId:original})).toMatchObject({author:'main/runner',evidence:'done by main/runner'});
          const request={followUp:original,text:'test again',commandId:'repeat'};
          // Its author cannot review its own work. Anybody may go on with it.
          expect(()=>call('review',{...request,agent:'runner'})).toThrow(/独立/);
          expect(()=>call('delegate',{...request,scopeDir:'back'})).toThrow(/授权/);
          expect(()=>call('delegate',{...request,scopeDir:'.'})).toThrow();
          expect(()=>call('review',{agent:'critic',text:'old',reviewOf:original})).toThrow(/本目标/);
          const created=call('delegate',request) as {taskIds:string[]};
          child=created.taskIds[0]!;
          expect(created).toMatchObject({members:[{agentId:'main/runner',engineKind:'agy-acp',model:'gemini-4-neon-xhigh',effort:'xhigh'}]});
          expect(call('delegate',request)).toMatchObject({taskIds:[child],replayed:true});
        }
      }
    } else if(id==='main/runner' && round===2) {
      expect(prompt).toContain('接续历史交付');
      expect(prompt).toContain('original work');
      expect(prompt).toContain(ref);
      expect(call('context',{evidenceRef:ref})).toMatchObject({taskId:original,evidence:'done by main/runner'});
      expect(()=>call('context',{taskId:other})).toThrow(/不可读/);
      expect(()=>call('delegate',{agent:'second',followUp:other,text:'not my task'})).toThrow(/能读到/);
      expect(a.org.store.listDirectoryLocks().map(l=>l.targetDir)).toContain(realpathSync(join(a.root,'front')));
    }
  });
  expect(await a.run('prepare')).toMatchObject({status:'succeeded'});
  const {store}=a.org;
  const report=store.listArtifacts(original)[0]!;
  ref=report.artifactId;
  expect(store.deliveryModel(report.attemptId)).toMatchObject({engineKind:'agy-acp',effort:'xhigh'});
  // Unrelated work by this member must not replace the original report.
  round=1;
  expect(await a.assign('runner','unrelated','rename')).toMatchObject({status:'succeeded'});
  round=2;
  const result=await a.user.submit('user:local','continue',{text:'continue testing'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(store.getTask(child)).toMatchObject({targetDir:realpathSync(join(a.root,'front')),assignee:'main/runner'});
  expect(a.org.buildWorkspaceSnapshot('tui').tasks.find(t=>t.taskId===child)?.followUp).toBe(original);
  expect(store.listArtifacts(original)).toEqual([report]);
  expect(store.listDependencies({targetTaskId:original}).every(d=>d.requesterTaskId===store.getTask(original)!.helper!.parent)).toBe(true);
  expect(store.getPrincipal('main/impostor')).toBeNull();
  const token=a.auth.issue(store.getPrincipal('chief')!);
  expect(()=>a.router.callTool(token,'agora_context',{taskId:original})).toThrow();
});

it('continues a direct chat assignment with a fresh scratch directory and no additional write access',async()=>{
  let source='',child='',phase=0;
  const a=fixture((id,call,prompt)=>{
    if(id==='chief') {
      if (!phase) source=(call('delegate',{agent:'runner',text:'scratch',repoWrite:false}) as {taskIds:string[]}).taskIds[0]!;
      else {
        const next={agent:'runner',text:'test again',followUp:source};
        expect(call('context',{taskId:source})).toMatchObject({repoWrite:false});
        expect(()=>call('delegate',{...next,repoWrite:true})).toThrow(/写权限/);
        expect(()=>call('delegate',{...next,scopeDir:'front'})).toThrow(/临时目录/);
        child=(call('delegate',next) as {taskIds:string[]}).taskIds[0]!;
      }
    } else if(phase) {
      expect(prompt).toContain('接续历史交付');
      expect(call('context',{taskId:source})).toMatchObject({evidence:'done by main/runner'});
      expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
    }
  });
  expect(await a.user.submit('user:local','first',{text:'check'})).toMatchObject({status:'succeeded'});
  phase++;
  const continued=await a.user.submit('user:local','second',{text:'continue'});
  expect(a.errors).toEqual([]);
  expect(continued).toMatchObject({status:'succeeded'});
  expect(a.org.store.getTask(child)).toMatchObject({repoWrite:false,targetDir:null});
});

it('continues an old scratch review as an isolated experiment, without adopting the old verdict',async()=>{
  let first='',continued='',step=0;
  const a=fixture((id,call,prompt)=>{
    if (id==='chief') {
      if (prompt.startsWith('[CHAT]')) {
        call('delegate',{agent:'chief',text:'verify outstanding cases'});
      } else if (!prompt.includes('acceptedResults=')) {
        if (!step) {
          first=(call('review',{members:[{id:'lab',adapter:'agy-acp',model:'gemini-4-neon',effort:'xhigh'}],
            text:'first review',repoWrite:false}) as {taskIds:string[]}).taskIds[0]!;
        } else {
          const request={followUp:first,agent:'lab',text:'check one more case'};
          expect(()=>call('delegate',{...request,repoWrite:true})).toThrow(/写权限/);
          expect(()=>call('delegate',{...request,scopeDir:'front',repoWrite:false})).toThrow(/省略 scopeDir/);
          const receipt=call('delegate',{...request,repoWrite:false}) as {taskIds:string[]};
          expect(receipt).toMatchObject({members:[{engineKind:'agy-acp',model:'gemini-4-neon-xhigh'}]});
          continued=receipt.taskIds[0]!;
        }
      }
    } else if(step) {
      expect(call('context',{taskId:first})).toMatchObject({adopted:false});
      expect(a.org.store.listDirectoryLocks()).toEqual([]);
    }
  });
  expect(await a.run('review in scratch')).toMatchObject({status:'succeeded'});
  step++;
  const result=await a.user.submit('user:local','retest',{text:'test again'});
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.org.store.getTask(continued)).toMatchObject({repoWrite:false,targetDir:null,helper:{action:'delegate'}});
});

it('limits a Chief to direct historical deliveries and pins the exact report for its new worker',async()=>{
  let step=0,source='',grandchild='',other='',ref='',nested=false,verified=false;
  const a=fixture((id,call,prompt)=>{
    if (!step) {
      if(id==='main/lead' && !nested) {
        nested=true;
        grandchild=(call('delegate',{agent:'sub',text:'not delegated by Chief'}) as {taskIds:string[]}).taskIds[0]!;
      }
      return;
    }
    if(id==='chief') {
      expect(()=>call('context',{taskId:grandchild})).toThrow(/不可读/);
      expect(()=>call('delegate',{followUp:grandchild,text:'inspect'})).toThrow(/能读到/);
      expect(call('context',{taskId:source})).toMatchObject({author:'main/lead'});
      call('delegate',{followUp:source,text:'finish verification'});
    } else {
      expect(prompt).toContain(ref);
      expect(call('context',{taskId:source})).toMatchObject({evidenceRef:ref});
      expect(()=>call('context',{taskId:grandchild})).toThrow(/不可读/);
      expect(()=>call('context',{taskId:other})).toThrow(/不可读/);
      // Neither a stale reference nor a new artifact under the old ID can expand this grant.
      a.org.store.updateTask(source,{bumpRevision:true});
      expect(()=>call('context',{taskId:source})).toThrow(/不可读/);
      expect(()=>call('context',{evidenceRef:ref})).toThrow(/不可读/);
      verified=true;
    }
  });
  const {store}=a.org;
  expect(await a.assign('lead','lead assignment')).toMatchObject({status:'succeeded'});
  source=store.listTasks().find(t=>t.assignee==='main/lead')!.taskId;
  ref=store.listArtifacts(source)[0]!.artifactId;
  expect(await a.assign('peer','separate task','other')).toMatchObject({status:'succeeded'});
  other=store.listTasks().find(t=>t.assignee==='main/peer')!.taskId;
  step++;
  const result=await a.user.submit('user:local','repeat-lead',{text:'continue'});
  expect(a.errors).toEqual([]);
  expect(verified).toBe(true);
  expect(result).toMatchObject({status:'succeeded'});
});

it('advertises only usable report, follow-up and repository controls for each phase',async()=>{
  const fields=(id:string,name:string)=>a.router.listToolsForToken(a.auth.issue(a.org.store.getPrincipal(id)!))
    .find(t=>t.name===name)!.inputSchema.properties as Record<string,{enum?:string[]}>;
  const seen=new Set<string>();
  const a=fixture((id,call,prompt)=>{
    const ctx=fields(id,'agora_context'),work=fields(id,'agora_collaborate');
    if (prompt.startsWith('[CHAT]')) {
      seen.add('chat');
      expect(ctx.view!.enum).toContain('goals');
      expect(ctx.view!.enum).toContain('results');
      expect(ctx.view!.enum).not.toContain('assignment');
      expect(ctx).toHaveProperty('evidenceRef');
      expect(work).toHaveProperty('followUp');
      expect(work).not.toHaveProperty('reviewOf');
      call('delegate',{agent:'chief',text:'arrange a check'});
    } else {
      expect(ctx.view!.enum).toContain('assignment');
      expect(work).toHaveProperty('reviewOf');
      // Chief checks the goals in its task too, to pause one when the user asks for it in the turn.
      expect(ctx.view!.enum!.includes('goals')).toBe(id==='chief');
      expect(work.action!.enum!.includes('pause')).toBe(id==='chief');
      if(id==='chief'){
        if(seen.has('owner'))return;
        seen.add('owner');
        expect(work).toHaveProperty('scopeDir');
        call('delegate',{agent:'experiment',text:'stay isolated',repoWrite:false});
        call('review',{agent:'opinion',text:'check evidence'});
      } else {
        seen.add(id);
        expect(work).not.toHaveProperty('repoWrite');
        expect(work.scopeDir).toMatchObject({description:expect.stringContaining('仅用于 review')});
        expect(work.members).not.toHaveProperty('items.properties.repoWrite');
      }
    }
  });
  expect(fields('chief','agora_context')).not.toHaveProperty('taskId');
  expect(fields('chief','agora_collaborate')).not.toHaveProperty('followUp');
  await a.user.submit('user:local','phases',{text:'check'});
  expect(a.errors).toEqual([]);
  expect(seen).toEqual(new Set(['chat','owner','main/experiment','main/opinion']));
});

it.each(['continue','crowded','review'] as const)('links scoped follow-ups and isolates %s sessions',async mode=>{
  let previous='', count=0;
  const a=fixture((id,call,prompt)=>{
    const action=mode==='review'?'review':'delegate';
    if(id==='chief'){
      if(count===0){
        previous=(call(action,{agent:'expert',text:'first task',required:true}) as {taskIds:string[]}).taskIds[0]!;
      }else if(count===1){
        const request={agent:'expert',text:'changed lines',required:true,followUp:previous};
        if(mode==='crowded')a.org.store.setSetting('usage:task:'+previous,{engines:{test:{contextWindowSize:128,contextUsedTokens:124}}});
        expect(()=>call(action,{...request,followUp:'other'})).toThrow();
        // Its author never reviews its own work.
        if(mode!=='review') expect(()=>call('review',request)).toThrow(/独立/);
        if(mode==='review') expect(()=>call(action,{...request,fix:true})).toThrow(/fix/);
        call(action,request);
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
});

it('lets another member follow up a delivery of the goal, in a session of its own, with the earlier report',async()=>{
  let previous='',second='';
  const a=fixture((id,call,prompt)=>{
    if(id==='chief'){
      if(!previous) previous=(call('delegate',{agent:'expert',text:'first task',required:true}) as {taskIds:string[]}).taskIds[0]!;
      else if(!second) second=(call('delegate',{agent:'second',text:'carry on',required:true,followUp:previous}) as {taskIds:string[]}).taskIds[0]!;
    } else if(id==='main/second') {
      expect(prompt).toContain('上次交付');
      expect(prompt).toContain('"author":"main/expert"');
    }
  });
  const open=vi.spyOn(a.mock,'openSession');
  expect(await a.run('hand over')).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.org.store.getTask(second)?.helper).toMatchObject({followUp:previous});
  expect(a.org.store.getTask(second)?.helper?.thread).toBeUndefined();
  expect(open.mock.calls.filter(([c])=>c.principal.agentId==='main/second')).toHaveLength(1);
});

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
  // A formal reply with no explicit verdict is unverified.
  expect(goalOverview(tasks)).toMatchObject({label:'已交付 · 待验证',delivered:2,total:2,active:0,members:2});
  // Findings in the work handed out stay on that work. The goal shows what its owner delivered.
  expect(tasks[1]!.parentTaskId).toBe(tasks[0]!.taskId);
  expect(goalOverview([{...tasks[0]!,assessment:['passed']},tasks[1]!,{...tasks[1]!,taskId:'reviewed',assessment:['failed']}]))
    .toMatchObject({label:'已交付',delivered:3,total:3,exceptions:false});
});

it('resumes a writable Chief while a same-wave subdirectory writer holds its lock',async()=>{
  let releaseSlow!:()=>void;
  let markSlowStarted!:()=>void;
  const slowGate=new Promise<void>(resolve=>{releaseSlow=resolve;});
  const slowStarted=new Promise<void>(resolve=>{markSlowStarted=resolve;});
  let slowRunning=false;
  let chiefWokeWhileSlowHeldLock=false;
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief'){
      if(!prompt.includes('acceptedResults=')){
        call('delegate',{agent:'slow',scopeDir:'front',text:'slow edit'});
        call('delegate',{agent:'fast',scopeDir:'back',text:'fast edit'});
      }else if(prompt.includes('done by main/fast') && !prompt.includes('done by main/slow')){
        chiefWokeWhileSlowHeldLock=slowRunning && a.org.store.listDirectoryLocks().some(l=>l.holderAgentId==='main/slow');
        releaseSlow();
      }
    }else if(id==='main/slow'){
      slowRunning=true;
      markSlowStarted();
      await slowGate;
      slowRunning=false;
    }else if(id==='main/fast'){
      await slowStarted;
    }
  },{},4);
  const result=await a.run('parallel chief and subdir writers');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(chiefWokeWhileSlowHeldLock).toBe(true);
});

it('runs an independently linked hardware review in scratch and keeps its device until verification exits',async()=>{
  vi.stubEnv('AGORA_NPU_DEVICES','2');
  vi.stubEnv('ASCEND_RT_VISIBLE_DEVICES','2');
  onTestFinished(()=>{vi.unstubAllEnvs()});
  let source='',review='',log='',round=0;
  const a=fixture((id,call,prompt)=>{
    if(id==='chief') {
      if (++round===1) source=(call('delegate',{agent:'author',text:'implement'}) as {taskIds:string[]}).taskIds[0]!;
      else if(round===2) {
        const spec={agent:'tester',text:'verify',reviewOf:source,resource:'npu-card-2'};
        expect(()=>call('review',{...spec,agent:'author'})).toThrow(/独立/);
        expect(()=>call('review',{...spec,repoWrite:true})).toThrow(/写权限/);
        review=(call('review',spec) as {taskIds:string[]}).taskIds[0]!;
      }
    }
    if(id!=='main/tester')return;
    const {store}=a.org;
    expect(store.getTask(review)).toMatchObject({repoWrite:false,targetDir:null,helper:{action:'review',reviewOf:{taskId:source}}});
    expect(store.listDirectoryLocks()).toHaveLength(0);
    expect(store.heldResources()).toMatchObject([{name:'npu-card-2',access:'exclusive'}]);
    const menu=a.router.listToolsForToken(a.auth.issue(store.getPrincipal(id)!));
    expect(menu.map(t=>t.name)).not.toContain('agora_commit');
    expect(menu.find(t=>t.name==='agora_collaborate')?.inputSchema.properties).toMatchObject({action:{enum:expect.arrayContaining(['job'])}});
    if(log) {
      expect(prompt).toContain(log);
      expect(readFileSync(log,'utf8').trim()).not.toBe(a.root);
      return;
    }
    expect(()=>call('job',{jobAction:'external',externalId:'batch'})).toThrow();
    log=(call('job',{jobAction:'start',argv:[process.execPath,'-e','console.log(process.cwd()); setTimeout(()=>{},100)']}) as {log:string}).log;
    expect(()=>call('release',{resource:'npu-card-2'})).toThrow(/作业尚未结束/);
  });
  const result=await a.run('test with a device');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns.filter(id=>id==='main/tester')).toHaveLength(2);
  expect(a.org.store.heldResources()).toHaveLength(0);
});

it('keeps goal triage compact across waves and pages completed work on request',async()=>{
  const a=fixture((_id,call,prompt)=>{
    if (!prompt.startsWith('[CHAT]')) return;
    const goals=(args={})=>call('context',{view:'goals',...args});
    const all=goals();
    expect(JSON.stringify(all).length).toBeLessThan(6000);
    expect((all as {goals:{waveId:string}[]}).goals.find(g=>g.waveId==='wave-long')).toMatchObject({endedTaskCount:140,succeededCount:140,
      tasks:[{taskId:'parked',pausedBy:'chief',pausedAt:expect.any(Number),lastActivityAt:expect.any(Number),resources:[]}]});
    expect(goals({waveId:'wave-long',includeEnded:true,limit:2})).toMatchObject({nextOffset:2,
      goals:[{taskCount:141,tasks:[{taskId:'parked'},{taskId:'done-139'}]}]});
    expect(goals({waveId:'wave-long',offset:140,includeEnded:true})).toMatchObject({nextOffset:null,goals:[{tasks:[{taskId:'done-0'}]}]});
    expect(goals({waveId:'other'})).toMatchObject({goals:[{waveId:'other',tasks:[{taskId:'fresh'}]}]});
    expect(()=>goals({waveId:''})).toThrow();
    expect(()=>goals({limit:0})).toThrow();
    expect(()=>goals({includeEnded:'yes'})).toThrow();
  });
  const {store}=a.org;
  const add=(waveId:string,taskId:string)=>store.createTask({waveId,taskId,title:'work',assignee:'chief',projectId:'main',acceptanceCriteria:'ok'});
  store.createWave({waveId:'wave-long',goal:'long campaign'});
  for(let i=0;i<140;i++)store.updateTask(add('wave-long','done-'+i).taskId,{status:'succeeded'});
  add('wave-long','parked');
  a.org.waitGroupEngine.pauseTask('agent:chief','hold','parked');
  store.createWave({waveId:'other',goal:'another campaign'});
  add('other','fresh');
  await a.user.submit('user:local','ask',{text:'check progress'});
  if (a.errors.length) throw a.errors[0];
});

it('lets Chief retire only its own stopped, superseded helper with an exact revision',async()=>{
  const a=fixture(()=>{});
  const {store}=a.org;
  const {waveId}=store.createWave({goal:'replacement'});
  const add=(taskId:string,parent?:string)=>store.createTask({waveId,taskId,projectId:'main',title:taskId,
    acceptanceCriteria:'done',assignee:parent?'main/worker':'chief',required:false,
    ...(parent && {helper:{action:'delegate' as const,parent,parentRevision:1,background:true}})});
  add('owner');
  add('replacement','owner');
  add('old','owner');
  const chat=vi.spyOn(a.org,'inChat').mockReturnValue(true);
  const token=a.auth.issue(store.getPrincipal('chief')!);
  const call=(taskId:string,revision?:number)=>a.router.callTool(token,'agora_task',{action:'cancel',taskId,revision,commandId:'discard'});
  expect(()=>call('old',1)).toThrow();
  a.org.waitGroupEngine.pauseTask('agent:chief','hold-root','owner');
  expect(()=>call('owner',1)).toThrow();
  store.updateTask('owner',{status:'succeeded'});
  store.updateTask('replacement',{status:'succeeded'});
  a.org.waitGroupEngine.pauseTask('user:cli','hold-user','old');
  expect(()=>call('old',1)).toThrow();
  a.org.waitGroupEngine.unpauseTask('user:cli','unhold','old');
  a.org.waitGroupEngine.pauseTask('agent:chief','hold','old');
  expect(()=>call('old')).toThrow(/revision/);
  expect(()=>call('old',9)).toThrow(/revision/);
  const live=vi.spyOn(a.org,'hasLiveTask').mockReturnValue(true);
  expect(()=>call('old',1)).toThrow();
  live.mockRestore();
  store.setSetting('job:old',[{id:'outside',external:'batch',status:'unknown'}]);
  expect(()=>call('old',1)).toThrow();
  store.setSetting('job:old',[]);
  a.org.controlGoal('user:cli','pause',{waveId,action:'pause'});
  expect(()=>call('old',1)).toThrow();
  a.org.controlGoal('user:cli','resume',{waveId,action:'resume'});
  expect(call('old',1)).toMatchObject({requested:true,task:{status:'cancelled',revision:2}});
  expect(call('old',1)).toMatchObject({requested:true});
  expect(store.getTask('replacement')?.status).toBe('succeeded');
  expect(store.getWave(waveId)?.status).toBe('succeeded');
  expect(store.listEventsAfter(0).filter(e=>e.eventType==='task.chief_action' && e.payload.action==='cancel')).toHaveLength(1);
  chat.mockRestore();
});

it('exposes assigned criteria through MCP and records a negative review as a delivered opinion',async()=>{
  let step=0,candidate='';
  const a=fixture(async(id,call,prompt)=>{
    if(id==='chief'){
      if(++step===1){
        await call('plan',{text:'核对文件',criteria:[{id:'ZIP',title:'空目录',owner:'reader',method:'解压',independent:true}]});
        const task=await call('delegate',{agent:'dev',text:'制作',checkIds:['ZIP']}) as {taskIds:string[]};
        candidate=task.taskIds[0]!;
      }else if(step===2){
        expect(prompt).toContain('V1');
        await call('review',{agent:'reader',text:'独立检查',reviewOf:candidate,checkIds:['ZIP']});
      }else{
        const ctx=await call('context',{view:'assignment'});
        expect(ctx).toMatchObject({acceptance:{open:1,state:'failed'}});
        await call('report',{text:'尚未通过',assessment:['failed']});
      }
      return;
    }
    expect(await call('context',{view:'assignment'})).toMatchObject({acceptance:{items:[{id:'ZIP'}]}});
    await call('report',{text:'清单',checks:[{id:'ZIP',build:'V1',environment:'Linux',evidence:'解压后核对',
      ...(id==='dev'?{outcome:'passed'}:{outcome:'failed',findings:[{steps:'解压',expected:'空目录',actual:'缺目录'}]})}]});
  },{members:['reader','dev']});
  const result=await a.run('制作 ZIP');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded',acceptance:{state:'failed',open:1,passed:0,total:1}});
  const tasks=a.org.buildWorkspaceSnapshot().tasks;
  expect(goalOverview(tasks)?.label).toContain('验收未通过');
  expect(tasks.find(t=>t.assignee==='reader')).toMatchObject({workKind:'review',status:'succeeded',checkReceipt:{open:['F1']}});
  expect(commandReceipt(['status'],JSON.stringify(result))).toContain('缺目录');
});

it('lets only Chief inventory previous goals through MCP without creating extra tasks',async()=>{
  let count=0;
  const a=fixture(async(actor,call)=>{
    if(actor!=='chief'){
      expect(()=>call('context',{view:'unresolved'})).toThrow();
      call('report',{text:'已读',assessment:['passed']});
    }else if(!count++){
      const before=a.org.store.getLatestWorkspaceSeq();
      const page=await call('context',{view:'unresolved',limit:1}) as {entries:{sourceRef:string;seq:number}[]};
      expect(a.org.store.getLatestWorkspaceSeq()).toBe(before);
      expect(page.entries).toHaveLength(1);
      const {sourceRef,seq}=page.entries[0]!;
      call('split',{sourceRef,expectedSeq:seq,text:'核对旧版',parts:[{title:'复查',quote:'未验证',method:'实测'}]});
      const parts=await call('context',{view:'unresolved'}) as {entries:{kind:string}[]};
      expect(parts.entries[0]?.kind).toBe('part');
      call('delegate',{agent:'reader',text:'协助核对'});
    }else call('report',{text:'已拆分',assessment:['passed']});
  },{members:['reader']});
  const {store}=a.org;
  const {waveId}=store.createWave({goal:'历史报告'});
  const {taskId,revision}=store.createTask({waveId,assignee:'chief',projectId:'main',title:'检查',acceptanceCriteria:'检查'});
  const {attemptId}=store.createAttempt({taskId,taskRevision:revision,turnId:'old',executorAgentId:'chief'});
  store.updateAttemptStatus(attemptId,'succeeded');
  const artifact=store.createArtifact({taskId,attemptId,versionRef:'old',kind:'report',evidence:'尚未验证'});
  store.markArtifactDelivered(artifact.artifactId);
  store.updateTask(taskId,{status:'succeeded'});
  store.updateWave(waveId,{status:'succeeded'});
  const result=await a.run('检查旧交付');
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
});
