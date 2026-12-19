import { expect, it, onTestFinished, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { remoteArgs } from '../tui/remote.js';
import { commandReceipt } from '../tui/results.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ManualClock, openWorkspace, UserWorkspace } from '@agora/core';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';

type Call = (action:string, options:Record<string,unknown>) => unknown;
function fixture(onTurn:(id:string, call:Call, prompt:string, cancelled:()=>boolean) => unknown, projects='main: {rootDir: "."}', execution=1, residents=10) {
  const root = mkdtempSync(join(tmpdir(),'agora-team-'));
  for(const dir of ['front','back']) mkdirSync(join(root,dir));
  writeFileSync(join(root, 'agora.config.yaml'),
    'runtime: {maxResidentProcesses: '+residents+', concurrency: {execution: '+execution+'}}\nprojects:\n  ' + projects + '\n');
  const turns: string[] = [], errors: unknown[] = [];
  const mock = new ScriptedMockAdapter({onTurn: async c => {
    const id = c.hostSessionId.split(':')[1]!;
    turns.push(id);
    const token = auth.issue(org.store.getPrincipal(id)!);
    const call: Call = (action, options) => router.callTool(token,action==='context'?'agora_context':['write','read'].includes(action)?'agora_board':'agora_collaborate',action==='context'?options:{action,...options});
    try { await onTurn(id,call,c.prompt,c.isCancelled); }
    catch (e) { errors.push(e); throw e; }
    if (c.isCancelled()) return;
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done by ' + id});
  }});
  const org = openWorkspace({workspaceId:'sample',rootDir:root,dbPath:join(root,'state.sqlite'),clock:new ManualClock(),
    providers:{'agy-acp':mock,'codex-app-server':mock}});
  const auth = new AgentTokenAuthority('local-autonomy-fixture');
  const router = new RoleScopedMcpRouter(org,auth);
  onTestFinished(async () => { await org.shutdown(); rmSync(root,{force:true,recursive:true}); });
  const user = new UserWorkspace(org);
  return {org,turns,errors,run:(text:string, readOnly=false) => user.submit('user:local','run',{text,readOnly,chief:true})};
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
  const a=fixture(async(id,call)=>{
    if (id !== 'chief') throw new Error('unavailable');
    call('spawn',{agent:'advisor'});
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
  const result = await a.run('design and ask two reviewers',true);
  expect(a.errors).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(calls).toHaveLength(1);
  expect(a.turns).toEqual(['chief','main/gpt','main/gemini','chief']);
  expect(a.org.store.listTasks().every(t=>t.required && t.readOnly)).toBe(true);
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
    expect(()=>call('spawn',{agent:'back/temp'})).toThrow();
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
  expect(a.org.store.listTasks().filter(t=>t.projectId==='back').every(t=>t.readOnly)).toBe(true);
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
      call('spawn',{members:[{id:'lead'},{id:'peer'}]});
      call('delegate',{members:[{id:'lead',text:'coordinate'},{id:'peer',text:'research'}],text:'split'});
    } else if(id==='main/lead') {
      call('message',{agent:'chief',text:'suggest scope'});
      call('ask',{agent:'peer',text:'one more question'});
    }
  });
  const result=await a.run('team',true);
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
    if(rounds===0) call('spawn',{agent:'critic'});
    else expect(prompt.match(/done by main\/critic/g)).toHaveLength(1);
    if(rounds===32) return;
    rounds++;
    const request=call('review',{agent:'critic',text:'check pass '+rounds,required:true});
    expect(request).toMatchObject({waiting:true});
    expect(request).not.toHaveProperty('taskIds');
    expect(call('wait',{})).toMatchObject({waiting:true});
  });
  const lookups=vi.spyOn(a.org.store,'listWorktreeRecords');
  const result=await a.run('repeated reviews',true);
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

it.each(['.', 'front'])('respects required:false and sends a single direct answer in %s',async rootDir=>{
  const a=fixture((id,call)=>{
    if(id==='chief')call('ask',{agent:'main/critic',text:'help',required:false});
  },'main: {rootDir: '+rootDir+', workers: {critic: {}}}');
  const user=new UserWorkspace(a.org);
  const request=()=>user.submit('user:local','same',{text:'ask'});
  expect(await request()).toMatchObject({status:'succeeded'});
  expect(await request()).toMatchObject({status:'succeeded'});
  expect(a.errors).toEqual([]);
  expect(a.turns).toEqual(['chief','main/critic']);
  expect(a.org.store.listTasks()).toMatchObject([{required:false,readOnly:true}]);
});

it.each([false,true])('wakes once with both invites, explicit background join=%s',async background=>{
  const a=fixture((id,call,prompt)=>{
    if(id!=='chief')return;
    if(prompt.includes('acceptedResults=')){
      for(const who of ['alice','bob'])expect(prompt).toContain('done by main/'+who);
      return;
    }
    call('spawn',{members:[{id:'alice'},{id:'bob'}]});
    call('ask',{agent:'alice',text:'check',required:true});
    call('ask',{agent:'bob',text:'check',required:true,wait:!background});
    if (background) expect(call('wait',{})).toMatchObject({waiting:true});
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
      call('spawn',{agent:'advisor'});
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
    if(prompt.startsWith('[CHAT]')) call('delegate',{agent:'chief',text:'edit'});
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
      expect(prompt).toContain('保存共享报告');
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
  expect(a.org.store.listTasks().every(t=>t.readOnly)).toBe(true);
});

it('keeps project documents scoped and respects explicit read-only, links and filename boundaries', async()=>{
  const artifact='release.md', text='checked';
  const a=fixture(async (id,call,prompt)=>{
    if (id !== 'chief') {
      await expect(call('read',{artifact,projectId:'front'})).rejects.toMatchObject({code:'POLICY_FORBIDDEN'});
      expect(await call('read',{artifact:'*'})).toEqual({files:[]});
      expect(()=>call('write',{artifact,text})).toThrow(/Chief/);
    } else if (prompt.includes('本次只读')) {
      expect(()=>call('write',{artifact,text,projectId:'back'})).toThrow(/只读/);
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
  await user.submit('user:test','readonly',{text:'test',readOnly:true});
  await user.submit('user:test','back',{text:'test',projectId:'back'});
  expect(a.turns).toEqual(['chief','chief','back/pm']);
  expect(a.errors).toEqual([]);
  expect(existsSync(join(back,'artifacts'))).toBe(false);
  expect(existsSync(join(back,'.agora'))).toBe(false);
});

it('hands the only resident slot from Chief to a reviewer and back',async()=>{
  const a=fixture((id,call,prompt)=>{
    if (id==='chief' && !prompt.includes('acceptedResults=')) {
      call('spawn',{agent:'critic'});
      call('review',{agent:'critic',text:'review',required:true});
    }
  },undefined,1,1);
  expect(await a.run('review',true)).toMatchObject({status:'succeeded'});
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
  expect(a.org.store.listTasks().every(t=>t.readOnly)).toBe(true);
});

it('lets multiple direct questions return without an implicit summary',async()=>{
  const a=fixture((id,call)=>{
    if(id==='chief'&&a.turns.length===1)call('ask',{members:[{id:'main/a'},{id:'main/b'}],text:'check'});
  },'main: {rootDir: ., workers: {a: {}, b: {}}}');
  const result=await new UserWorkspace(a.org).submit('user:test','ask',{text:'ask'});
  expect(result).toMatchObject({status:'succeeded'});
  expect(a.turns).toEqual(['chief','main/a','main/b']);
  expect(a.org.store.listTasks().every(t=>!t.required)).toBe(true);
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
