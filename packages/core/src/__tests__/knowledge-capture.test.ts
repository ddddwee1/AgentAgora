import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {ExchangeStore,exchangeServer} from '../knowledge/index.js';
import {expect,it,vi,onTestFinished} from 'vitest';
import {mkdirSync,mkdtempSync,existsSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ScriptedMockAdapter} from '@agora/adapters/testing';
import {openWorkspace,reopenWorkspace,UserWorkspace} from '../workspace.js';
import {inspectTask} from '../panel.js';
import {readLibrary} from '../library.js';
import {collectEvidence} from '../knowledge/evidence.js';

const quote='对照运行 12 次，完整用例扫描每次耗时约 400 毫秒';
const report='在本机 CPU 上使用固定版本进行了回归测试。'+quote+'。限定相同任务集，不能推断其他机器的耗时。';
const proposal={decision:'create',source:0,title:'用例加载成本',scope:'相同版本和完整任务集',conclusion:'逐次加载都需要遍历用例目录',
  quote,limitations:'只有本机对照结果',confidence:'verified'};
function fixture(settings='{}'){
  const base=realpathSync(mkdtempSync(join(tmpdir(),'capture-case-')));
  const home=join(base,'state'),root=join(base,'project');
  mkdirSync(root);
  vi.stubEnv('AGORA_HOME',home);
  const file=join(root,'agora.config.yaml');
  writeFileSync(file,'knowledge: '+settings+'\n');
  const prompts:string[]=[];
  const responder=vi.fn(async (_prompt:string):Promise<unknown>=>[proposal]);
  let answer=report;
  const engine=new ScriptedMockAdapter({onTurn: async c=>{
    let text:string;
    if(c.hostSessionId.includes(':knowledge-')){
      prompts.push(c.prompt);
      const output=await responder(c.prompt);
      if(output==='request') {await c.waitForApproval('attempt','forbidden');return;}
      text=typeof output==='string'?output:JSON.stringify(output);
    } else if(c.prompt.startsWith('[CHAT]')) text='new reply';
    else text=answer+'\n'+c.prompt.match(/\[\[agora:done:[^\]]+\]\]/g)?.at(-1);
    c.emit({hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),type:'turn.completed',finalText:text});
  }});
  const open=vi.spyOn(engine,'openSession');
  const options={workspaceId:'demo',dbPath:join(base,'state.sqlite'),providers:{'agy-acp':engine}};
  let org=openWorkspace({...options,rootDir:root});
  org.knowledge.start();
  onTestFinished(async()=>{await org.shutdown();vi.unstubAllEnvs();rmSync(base,{force:true,recursive:true});});
  return {get org(){return org;},root,home,prompts,responder,open,file,
    async restart(){await org.shutdown();org=reopenWorkspace(options);org.knowledge.start();},
    async run(text=report){
      answer=text;
      const {waveId}=org.store.createWave({goal:'measure'});
      const {taskId}=org.store.createTask({waveId,projectId:'main',assignee:'chief',title:'measure',acceptanceCriteria:'verify'});
      org.store.setSetting('chiefTask:'+taskId,true);
      const summary=await org.runWave(waveId);
      expect(summary.status).toBe('succeeded');
      return {taskId,waveId};
    },
    async list(){return await readLibrary(org,{action:'status'},undefined,undefined,true) as {drafts:{rev:number;id:string}[]};},
  };
}

it('drains eligible results on the daemon timer and keeps past drafts visible after disabling capture',async()=>{
  const a=fixture();
  const {waveId}=await a.run();
  await vi.waitFor(()=>expect(a.org.knowledge.history(waveId)[0]?.state).toBe('saved'),{timeout:5000});
  writeFileSync(a.file,'knowledge: {autoCapture: false}\n');
  await a.restart();
  expect(a.org.knowledge.history(waveId)[0]?.entries[0]?.title).toBe(proposal.title);
  expect(a.prompts).toHaveLength(1);
});

it('settles first and performs one bounded, isolated review that is not itself a task',async()=>{
  const a=fixture();
  const {taskId,waveId}=await a.run(report+'\nssh user@10.0.0.1 private-action');
  expect(a.prompts).toEqual([]);
  expect(a.org.knowledge.history(waveId)[0]?.state).toBe('queued');
  await a.org.knowledge.runNext();
  const result=a.org.knowledge.history(waveId)[0]!;
  expect(result).toMatchObject({state:'saved',created:1,sources:[taskId],entries:[{title:proposal.title,action:'create',rev:1}]});
  expect(a.prompts).toHaveLength(1);
  expect(a.prompts[0]).not.toContain('private-action');
  expect(a.prompts[0]).not.toContain(taskId);
  const [input]=a.open.mock.calls.find(([input])=>input.knowledgeReview)!;
  expect(input.mcpServers).toEqual([]);
  expect(input.principal.fileScope.writableRoots).toEqual([]);
  expect(input.cwd).not.toEqual(a.root);
  expect(existsSync(input.cwd)).toBe(false);
  expect(a.org.store.listTasks()).toHaveLength(1);
  expect(a.org.store.listWaves()).toHaveLength(1);
  expect(a.org.store.listAttempts(taskId)).toHaveLength(1);
  expect(a.org.scheduler.hasActiveExecution('execution')).toBe(false);
  expect((await a.list()).drafts).toHaveLength(1);
  const snapshot=a.org.buildWorkspaceSnapshot('refresh');
  expect(snapshot.tasks[0]?.capture).toMatchObject({created:1,state:'saved'});
  expect(JSON.stringify(snapshot)).not.toContain(proposal.title);
  expect(JSON.stringify(inspectTask(a.org,taskId,false))).not.toContain(proposal.title);
  expect(inspectTask(a.org,taskId,true)).toHaveProperty('private.capture.entries.0.title',proposal.title);
  await a.org.runWave(waveId);
  await a.org.knowledge.runNext();
  expect(a.prompts).toHaveLength(1);
});

it('recovers a queued review and replays the atomic receipt after a crash without another inference',async()=>{
  const a=fixture();
  const {waveId}=await a.run();
  const key='kb.capture:'+waveId;
  const before=a.org.store.getSetting(key);
  await a.restart();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history(waveId)[0]).toMatchObject({created:1});
  a.org.store.setSetting(key,before);
  await a.restart();
  await a.org.knowledge.runNext();
  expect(a.prompts).toHaveLength(1);
  expect(a.org.knowledge.history(waveId)[0]).toMatchObject({created:1});
  await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history()[0]).toMatchObject({duplicates:1,created:0});
  expect((await a.list()).drafts).toHaveLength(1);
});

it('filters weak or private material and leaves the original result unchanged on invalid output',async()=>{
  const a=fixture();
  await a.run('已完成');
  await a.run('下一步计划在本机执行回归测试，再通过固定版本和不同机器对照分析每种场景下出现的误差，目前尚未实测。');
  await a.run('仅限本机 '+report);
  await a.org.knowledge.runNext();
  expect(a.prompts).toHaveLength(0);
  const first=await a.run();
  a.responder.mockResolvedValueOnce('not JSON');
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history(first.waveId)[0]?.state).toBe('failed');
  expect(a.org.store.getWave(first.waveId)?.status).toBe('succeeded');
  a.responder.mockResolvedValueOnce([{...proposal,quote:'this was never said'}, {...proposal,title:'ssh private'},
    {...proposal,confidence:'low'}, {decision:'skip',reason:'duplicate'}]);
  const last=await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history(last.waveId)[0]).toMatchObject({state:'skipped',insufficient:3,duplicates:1});
  expect((await a.list()).drafts).toEqual([]);
});

it('skips a held, cancelled, stale, or private source and honors the limit',async()=>{
  const a=fixture('{maxEntriesPerGoal: 1}');
  const {taskId,waveId}=await a.run();
  const {store,config}=a.org;
  const evidence=()=>collectEvidence(store,waveId,config.knowledge);
  expect(evidence()).toBeDefined();
  store.setSetting('goalControl:'+waveId,{paused:true,revision:1});
  expect(evidence()).toBeUndefined();
  store.setSetting('goalControl:'+waveId,undefined);
  store.setSetting('readPages:'+taskId,[{source:'private'}]);
  expect(evidence()).toBeUndefined();
  store.setSetting('readPages:'+taskId,undefined);
  store.updateWave(waveId,{cancelledByUser:true});
  expect(evidence()).toBeUndefined();
  store.updateWave(waveId,{cancelledByUser:false});
  store.updateTask(taskId,{bumpRevision:true});
  await a.org.knowledge.runNext();
  expect(a.prompts).toHaveLength(0);
  await a.run();
  a.responder.mockResolvedValueOnce([proposal,{...proposal,title:'B',conclusion:'second valid conclusion'}]);
  await a.org.knowledge.runNext();
  expect((await a.list()).drafts).toHaveLength(1);
});

it('disables capture completely and never scans previous completed goals on activation',async()=>{
  const a=fixture('{autoCapture: false}');
  await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history()).toEqual([]);
  writeFileSync(a.file,'knowledge: {autoCapture: true}\n');
  await a.restart();
  await a.org.knowledge.runNext();
  expect(a.prompts).toEqual([]);
});

it('refuses permission requests and yields to a user interaction',async()=>{
  const a=fixture();
  const one=await a.run();
  a.responder.mockResolvedValueOnce('request');
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history(one.waveId)[0]?.state).toBe('failed');
  const two=await a.run();
  let release!:()=>void;
  a.responder.mockReturnValueOnce(new Promise(resolve=>{release=()=>resolve([proposal]);}));
  const run=a.org.knowledge.runNext();
  try {
    await vi.waitFor(()=>expect(a.prompts).toHaveLength(2));
    const result=await new UserWorkspace(a.org).submit('user:local','new',{text:'what happened?'});
    expect(result).toMatchObject({answer:'new reply'});
  } finally {release();}
  await run;
  expect(a.org.knowledge.history(two.waveId)[0]?.state).toBe('queued');
  expect((await a.list()).drafts).toHaveLength(0);
});

async function service(home:string,policy:'allow'|'off'|'ask',allowBackground=false) {
  const knowledge=new ExchangeStore(':memory:');
  const server=exchangeServer(knowledge,home);
  const token=randomBytes(32).toString('base64url');
  knowledge.grant('alice','member',token);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const endpoint=server.address();
  if(!endpoint||typeof endpoint==='string')throw new Error('test server');
  const operator=join(home,'operator');
  mkdirSync(operator,{recursive:true});
  writeFileSync(join(operator,'exchange.json'),JSON.stringify({
    origin:'http://127.0.0.1:'+endpoint.port,account:'alice',token,policy,autoPublish:allowBackground,
  }),{mode:0o600});
  onTestFinished(async()=>{server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));knowledge.close();});
  return knowledge;
}

it.each([
  ['allow',false,true,0,0],['allow',true,false,0,1],['allow',true,true,1,0],
  ['ask',true,true,0,1],['off',true,true,0,0],
] as const)('honors %s, workspace enable=%s and operator opt-in=%s',async(policy,enabled,permission,published,pending)=>{
  const a=fixture('{autoPublish: '+enabled+'}');
  const kb=await service(a.home,policy,permission);
  const {waveId}=await a.run();
  await a.org.knowledge.runNext();
  const status=a.org.knowledge.history(waveId)[0]!;
  expect(status).toMatchObject({created:1,published,pending});
  expect(kb.stats().entries).toBe(published);
  expect(JSON.stringify(status)).not.toContain('confirm');
  const state=await readLibrary(a.org,{action:'status'},undefined,undefined,true) as {requests:{phase:string}[]};
  expect(state.requests).toHaveLength(pending);
  if(pending)expect(state.requests[0]?.phase).toBe('preview');
});

it('does not elevate a queued review or an older draft when automatic publishing is enabled later',async()=>{
  const a=fixture('{autoPublish: false}');
  const kb=await service(a.home,'allow',true);
  await a.run();
  writeFileSync(a.file,'knowledge: {autoPublish: true}\n');
  await a.restart();
  await a.org.knowledge.runNext();
  expect(a.org.config.knowledge.autoPublish).toBe(true);
  expect(a.org.knowledge.history()[0]).toMatchObject({created:1,published:0,pending:0});
  a.responder.mockResolvedValueOnce([{...proposal,decision:'update',target:0,conclusion:'扩大样本量后可复现实测扫描瓶颈'}]);
  await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history()[0]).toMatchObject({updated:1,published:0,pending:0});
  expect(kb.stats().entries).toBe(0);
});

it('checks new evidence against the saved draft revision and preserves human changes',async()=>{
  const a=fixture();
  await a.run();
  await a.org.knowledge.runNext();
  const entry=(await a.list()).drafts[0]!;
  const update={...proposal,decision:'update',target:0,conclusion:'扩大样本量后可复现实测扫描瓶颈'};
  a.responder.mockResolvedValueOnce([update]);
  await a.run();
  await a.org.knowledge.runNext();
  expect((await a.list()).drafts).toMatchObject([{id:entry.id,rev:2}]);
  a.responder.mockImplementationOnce(async()=>{
    await readLibrary(a.org,{action:'write',id:entry.id,expected:2,content:'保存人工编辑'},undefined,undefined,true);
    return [{...update,conclusion:'另一份新的证据不能取代人工结论'}];
  });
  await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history()[0]).toMatchObject({insufficient:1,updated:0});
  expect(await readLibrary(a.org,{action:'read',id:entry.id},undefined,undefined,true))
    .toMatchObject({content:'保存人工编辑',rev:3});
});

it('creates separate notes and corrections and never rewrites the shared article',async()=>{
  const a=fixture();
  const kb=await service(a.home,'allow');
  kb.grant('editor','admin',randomBytes(32).toString('base64url'));
  kb.seed('editor',[{id:'cost',kind:'article',title:'用例扫描',content:'固定任务集的测试方法和基准',scope:'本机 CPU',tags:[],aliases:[]}]);
  await readLibrary(a.org,{action:'pull'},undefined,undefined,true);
  a.responder.mockResolvedValueOnce([{...proposal,decision:'note',target:0},
    {...proposal,decision:'correction',title:'计时条件',target:0,conclusion:'不能直接外推到其他机器'}]);
  await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history()[0]).toMatchObject({notes:1,corrections:1});
  expect(kb.stats().entries).toBe(1);
  for(const draft of (await a.list()).drafts)
    expect(await readLibrary(a.org,{action:'read',id:draft.id},undefined,undefined,true)).toMatchObject({target:'cost'});
});

it('keeps a counterexample from an otherwise successful report local',async()=>{
  const a=fixture('{autoPublish: true}');
  const kb=await service(a.home,'allow',true);
  a.responder.mockResolvedValueOnce([{...proposal,counterexample:true}]);
  await a.run();
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history()[0]).toMatchObject({created:1,published:0,pending:0});
  expect(kb.stats().entries).toBe(0);
});

it('treats failed assessments as counterexamples, never as automatically shareable successes',async()=>{
  const a=fixture('{autoPublish: true}');
  const kb=await service(a.home,'allow',true);
  const {waveId,taskId}=await a.run();
  const store=a.org.store;
  const artifact=store.listArtifacts(taskId)[0]!;
  store.setSetting('assessment:'+artifact.attemptId,['failed']);
  store.updateWave(waveId,{status:'partial_success'});
  expect(collectEvidence(store,waveId,{...a.org.config.knowledge,includeFailures:false})).toBeUndefined();
  store.setSetting('kb.armed:'+waveId,true);
  a.org.knowledge.settle(waveId);
  a.responder.mockResolvedValueOnce([proposal,{...proposal,counterexample:true}]);
  await a.org.knowledge.runNext();
  expect(a.org.knowledge.history(waveId)[0]).toMatchObject({created:1,insufficient:1,published:0});
  expect(kb.stats().entries).toBe(0);
});

it('keeps capture queued through upgrade drain and leaves the source goal settled',async()=>{
  const a=fixture();
  const {waveId}=await a.run();
  a.org.beginUpgrade();
  await a.org.knowledge.runNext();
  expect(a.prompts).toHaveLength(0);
  expect(a.org.cancelUpgrade()).toEqual([]);
  await a.org.knowledge.runNext();
  expect(a.org.store.getWave(waveId)?.status).toBe('succeeded');
  expect(a.prompts).toHaveLength(1);
});
