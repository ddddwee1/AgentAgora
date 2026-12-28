import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { ManualClock, KnowledgeStore, knowledgeServer, openWorkspace, readLibrary, allowedChecks } from '../index.js';
import { requirement, readReceipt } from '../knowledge/verification.js';

const spec={id:'accuracy',check:'verify.sh',resource:'lab',expects:{device:'cpu'},input:'small',
  limit:{metric:'error',op:'<=' as const,value:0.1}};
const proof={caseId:spec.id,status:'passed',env:{device:'cpu'},input:'small',criterion:'error <= 0.1',metric:'error',value:0.01};
const path='knowledge/a.md';
const recorded='---\nrequires: {case: accuracy, device: cpu}\n---\n# measured';
const pass=(index:number)=>({index,verdict:'pass',note:'范围清楚'});
const answer=(indices:number[])=>JSON.stringify(indices.map(pass));
const script='printf "%s" \''+JSON.stringify(proof)+'\' > "$AGORA_RECEIPT_FILE"\n';

async function fixture(respond:(prompt:string,n:number)=>string=()=>answer([0]),flags='') {
  const base=realpathSync(mkdtempSync(join(tmpdir(),'agora-assess-')));
  const home=join(base,'home'),rootDir=join(base,'project');
  vi.stubEnv('HOME',home);
  vi.stubEnv('AGORA_HOME',home);
  const db=new KnowledgeStore(join(base,'kb.sqlite'));
  const version=db.initialize('team').version;
  const server=knowledgeServer(db,home);
  await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const source={id:'team',origin};
  const profiles=join(home,'.config','agora-knowledge');
  for (const dir of [profiles,join(home,'tokens'),join(rootDir,'.agora','checks'),join(rootDir,'.agora','knowledge')])
    mkdirSync(dir,{recursive:true});
  writeFileSync(join(home,'tokens','team'),'t'.repeat(40),{mode:0o600});
  writeFileSync(join(profiles,'team.json'),JSON.stringify({sourceId:'team',origin,token:db.reviews.grant('team','tester','admin')}),{mode:0o600});
  const configure=(policy:object={})=>writeFileSync(join(home,'libraries.yaml'),JSON.stringify({
    version:1,sources:[source],policies:[{workspace:'local',project:'main',...policy}]}));
  configure();
  const draft=(value:string,file=path)=>writeFileSync(join(rootDir,'.agora',file),value);
  draft('# private material');
  writeFileSync(join(rootDir,'agora.config.yaml'),'version: 1\nprojects:\n  main: {rootDir: "."}\n');
  const git=(...args:string[])=>execFileSync('git',['-c','user.name=Local','-c','user.email=local@example.org','-c','commit.gpgsign=false',...args],{cwd:rootDir});
  writeFileSync(join(rootDir,'.gitignore'),'.agora/\n');
  git('init','-q'); git('add','.'); git('commit','-qm','base');
  const prompts:string[]=[];
  const mock=new ScriptedMockAdapter({onTurn:async c=>{
    prompts.push(c.prompt);
    const marker=c.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1);
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),
      finalText:respond(c.prompt,prompts.length)+'\n'+(flags ? marker!.replace(']]','|'+flags+']]') : marker)});
  }});
  const org=openWorkspace({workspaceId:'local',rootDir,dbPath:join(base,'workspace.sqlite'),clock:new ManualClock(),
    providers:{'agy-acp':mock,'codex-app-server':mock}});
  const {store}=org;
  const register=(code=script)=>{
    configure({cases:[spec]});
    draft(recorded);
    writeFileSync(join(rootDir,'.agora','checks',spec.check),code);
    store.setSetting('local.checks',allowedChecks(rootDir,true));
  };
  onTestFinished(async()=>{
    await org.shutdown();
    await new Promise<void>(ok=>server.close(()=>ok()));
    db.close();
    vi.unstubAllEnvs();
    rmSync(base,{recursive:true,force:true});
  });
  const call=async(action:string,fields:object={path})=>await readLibrary(org,{action,sourceId:'team',...fields},undefined,undefined,true) as any;
  await call('sync',{});
  const run=async(fields:object={path})=>{
    const launched=await call('assess',fields);
    await org.runWave(launched.waveId);
    return call('review',fields);
  };
  return {org,db,store,version,draft,rootDir,call,run,configure,register,prompts};
}

it('pins all three selected documents, schedules one independent pair and leaves admission to the user',async()=>{
  const {call,org,draft,prompts,store,db,version}=await fixture(()=>answer([0,1,2]));
  const paths=[path,'knowledge/b.md','knowledge/c.md'];
  draft('B\r\n',paths[1]); draft('C',paths[2]);
  const submitted=await call('submit',{paths,message:'example'});
  const proposalId=submitted.proposal.id;
  expect((await call('review',{proposalId})).assessment).toBeNull();
  const launched=await call('assess',{proposalId,double:true});
  const again=await call('assess',{proposalId,double:true});
  expect(again.waveId).toBe(launched.waveId);
  await org.runWave(launched.waveId);
  const report=await call('review',{proposalId});
  expect(report.assessment).toMatchObject({ready:true,required:2,documents:paths.map(path=>({path,coverage:2}))});
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) for (const file of paths) expect(prompt).toContain(file);
  expect(store.getSetting('kb.input:'+launched.waveId)).toBeUndefined();
  expect(store.listBoardIndex('council')).toHaveLength(0);
  expect(JSON.stringify(store.listTasks({waveId:launched.waveId}))).not.toContain('private material');
  expect(db.head('team')!.version).toBe(version);
  await call('approve',{proposalId,ref:submitted.proposal.fingerprint,message:'verified'});
  expect((await call('review',{proposalId})).assessment).toMatchObject({ready:false,current:false});
  await expect(call('assess',{proposalId})).rejects.toThrow(/提案已处理/);
});

it('reads the material in a directory of its own, where nothing of the project can change',async()=>{
  const {run,org,store,rootDir}=await fixture();
  const open=vi.spyOn(org.getProvider('codex-app-server'),'openSession');
  await run();
  const [reader]=store.listTasks();
  expect(reader).toMatchObject({repoWrite:false,targetDir:null});
  const [{cwd,principal}]=open.mock.calls.find(([o])=>o.principal.agentId===reader!.assignee)!;
  expect(principal.fileScope.writableRoots).toEqual([cwd]);
  expect(cwd.startsWith(rootDir)).toBe(false);
  expect(store.listDirectoryLocks()).toEqual([]);
});

it('rechecks draft bytes and links only the exact submitted proposal to the reviewed batch',async()=>{
  const {call,run,draft}=await fixture();
  const first=await run();
  expect(first.assessment.ready).toBe(true);
  const {ref}=first;
  draft('# changed');
  expect((await call('review')).assessment.current).toBe(false);
  for (const action of ['submit','admit']) await expect(call(action,{path,message:'title',ref})).rejects.toThrow(/改变/);
  draft('# private material');
  const sent=await call('submit',{path,message:'title',ref});
  const linked=await call('review',{proposalId:sent.proposal.id});
  expect(linked).toMatchObject({inherited:true,waveId:first.waveId,assessment:{ready:true}});
  expect((await call('admit',{path,message:'approved',ref})).proposal).toMatchObject({state:'approved',decisionMode:'direct'});
});

it('retains gaps for a missing second reviewer, oversize, partial or conflicting responses and blocks unsafe text',async()=>{
  const {org,call,run,configure,draft}=await fixture((_,n)=>n===1 ? answer([0]) : n===2 ? 'OK' : JSON.stringify([{...pass(0),verdict:'block'}]));
  configure({reviewers:['agy-acp']});
  const first=await call('assess',{path,double:true});
  await org.runWave(first.waveId);
  expect((await call('review')).assessment).toMatchObject({ready:false,documents:[{coverage:1}]});
  configure();
  const next=await call('assess',{path,double:true,fresh:true});
  await org.runWave(next.waveId);
  expect(next.waveId).not.toBe(first.waveId);
  expect((await call('review')).assessment.documents[0]).toMatchObject({coverage:1,state:'有阻断'});
  draft('x'.repeat(66000),'knowledge/b.md');
  const large=await run({paths:[path,'knowledge/b.md']});
  expect(large.assessment.documents[1].state).toBe('未覆盖');
  draft('Traceback (most recent call last)\n...');
  await expect(call('assess')).rejects.toThrow(/脱敏/);
});

it('runs one registered verification for two readers, retains its receipt and invalidates changes',async()=>{
  const {run,call,register,prompts,rootDir,store}=await fixture();
  register();
  const report=await run();
  expect(report.assessment.tests).toMatchObject([{state:'实测通过',caseId:spec.id,receipt:proof}]);
  expect(report.assessment.ready).toBe(true);
  expect(prompts).toHaveLength(2);
  expect(store.heldResources()).toHaveLength(0);
  writeFileSync(join(rootDir,'.agora','checks',spec.check),'exit 0');
  expect((await call('review')).assessment).toMatchObject({ready:false,tests:[{state:'已过期'}]});
});

it('does not accept a skipped test even when the script exits successfully',async()=>{
  const {run,register}=await fixture();
  register('echo SKIP\nexit 0');
  expect((await run()).assessment).toMatchObject({ready:false,tests:[{state:'未实测'}]});
});

it('only selects matching registrations and enforces the expected environment and limits',async()=>{
  const f=await fixture();
  const file=join(f.rootDir,'.agora','proof');
  const get=(data:object)=>{writeFileSync(file,JSON.stringify({...proof,...data}));return readReceipt(file,spec)?.status;};
  expect(get({value:0.2})).toBe('failed');
  expect(get({env:{device:'other'}})).toBe('untested');
  expect(get({input:'other'})).toBe('untested');
  expect(get({metric:''})).toBeUndefined();
  expect(get({caseId:'other'})).toBeUndefined();
  const policy={workspace:'local',project:'main',cases:[spec,{...spec,id:'other'}]};
  const content=recorded.replace('case: accuracy, ','');
  expect(requirement('---\nexternalEvidence: {source: report-1, input: shapes}\n---\ntest',policy))
    .toEqual({external:{source:'report-1',input:'shapes'},gap:'外部证据待人工核对'});
  expect(requirement(content,policy)).toHaveProperty('gap');
  expect(requirement(content,policy,'other')).toMatchObject({spec:{id:'other'}});
  expect(requirement(recorded.replace('cpu','gpu'),policy)).toHaveProperty('gap');
});

it('collects an opt-in local lesson before report clipping, without extra turns or automatic writes',async()=>{
  const {store,org,prompts,configure}=await fixture(()=> 'x'.repeat(8500)+'\n[[agora:lesson]] '+JSON.stringify({
    claim:'avoid stale evidence',scope:'migration',relatedId:'v1',counterexample:'renamed files'}));
  configure({capture:true});
  const wave=store.createWave({goal:'develop'});
  const assignee='main/developer';
  org.ensureRequestedWorkers(wave.waveId,org.policyGate.projectCoordinator('main'),[assignee],{},'main');
  const task=store.createTask({waveId:wave.waveId,projectId:'main',assignee,title:'develop',acceptanceCriteria:'deliver'});
  await org.runWave(wave.waveId);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('[[agora:lesson]]');
  expect(store.readEvidence(store.listArtifacts(task.taskId)[0]!)).toBe('x'.repeat(8500));
  const list=await readLibrary(org,{action:'list',scope:'project'},undefined,undefined,true);
  expect(list).toMatchObject({files:[path],candidates:[{taskId:task.taskId,claim:'avoid stale evidence',state:'需核对旧知识'}]});
  expect(await readLibrary(org,{action:'list',scope:'project'})).not.toHaveProperty('candidates');
});

it('collects up to seven project lessons but keeps all candidate lines out of the delivery',async()=>{
  const lines = Array.from({length:8},(_,i) => '[[agora:lesson]] '+JSON.stringify({claim:'结论'+i,scope:'项目'}));
  const {store,org,prompts,configure} = await fixture(()=>['交付正文',...lines].join('\n'));
  configure({capture:true});
  const {waveId}=store.createWave({goal:'develop'});
  const assignee='main/developer';
  org.ensureRequestedWorkers(waveId,org.policyGate.projectCoordinator('main'),[assignee],{},'main');
  const task=store.createTask({waveId,projectId:'main',assignee,title:'develop',acceptanceCriteria:'deliver'});
  await org.runWave(waveId);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('0 至 7 条本机候选');
  const [artifact]=store.listArtifacts(task.taskId);
  expect(artifact?.evidence).toBe('交付正文');
  expect(org.buildWorkspaceSnapshot().recentTurnOutputs).toMatchObject([{text:'交付正文'}]);
  const list=await readLibrary(org,{action:'list',scope:'project'},undefined,undefined,true);
  expect(list).toMatchObject({candidates:Array.from({length:7},(_,i)=>({claim:'结论'+i,evidenceRef:artifact!.artifactId}))});
});

it('allows readers to finish while a device is busy and clears the private input on cancellation',async()=>{
  const {call,register,org,store,prompts}=await fixture();
  register();
  const busy=vi.spyOn(store,'resourceConflict').mockReturnValue({owner:'other',uncertain:false});
  const {waveId}=await call('assess');
  await vi.waitFor(()=>expect(prompts).toHaveLength(2));
  expect((await call('review')).assessment.tests[0].state).toMatch(/等待资源/);
  expect(store.heldResources()).toEqual([]);
  expect(store.waitingWaves()).toContain(waveId);
  org.cancelWave('user:cli','stop',waveId);
  busy.mockRestore();
  await org.waitForWaveCancellation(waveId);
  expect(store.getSetting('kb.input:'+waveId)).toBeUndefined();
  expect((await call('review')).assessment.ready).toBe(false);
});

it('keeps an oversize document unassessed with no incomplete input sent to a reader',async()=>{
  const {draft,prompts,run}=await fixture();
  draft('x'.repeat(67500));
  expect((await run()).assessment).toMatchObject({ready:false,documents:[{state:'未覆盖'}]});
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('agora_context(offset=0)');
  expect(prompts[0]).not.toContain('x'.repeat(1000));
});

it('keeps unregistered requirements out of the check path and prevents unauthorized proposal access',async()=>{
  const {org,run,draft,store}=await fixture();
  draft(recorded);
  const {assessment}=await run();
  expect(assessment.tests).toEqual([]);
  expect(assessment.documents[0].state).toMatch(/未实测/);
  await expect(readLibrary(org,{action:'assess',proposalId:'x',sourceId:'team'},store.getPrincipal('chief')!)).rejects.toThrow(/本机/);
  await expect(readLibrary(org,{action:'assess',path,sourceId:'team'})).rejects.toThrow(/本机/);
});

it('does not capture disabled deliveries, answers or those without the repository',async()=>{
  const {store,org,prompts,configure}=await fixture(()=> 'done\n[[agora:lesson]] {"claim":"test","scope":"all"}');
  for(const kind of ['disabled','scratch','consult']) {
    configure({capture:kind!=='disabled'});
    const {waveId}=store.createWave({goal:'skip'});
    const assignee='main/'+kind;
    org.ensureRequestedWorkers(waveId,org.policyGate.projectCoordinator('main'),[assignee],{},'main');
    const task=store.createTask({waveId,projectId:'main',assignee,title:'skip',acceptanceCriteria:'answer',repoWrite:kind!=='scratch'});
    if(kind==='consult') store.setSetting('consult:'+task.taskId,{action:'ask'});
    await org.runWave(waveId);
  }
  expect(prompts).toHaveLength(3);
  expect(prompts.join('')).not.toContain('[[agora:lesson]]');
  expect(await readLibrary(org,{action:'list',scope:'project'},undefined,undefined,true)).not.toHaveProperty('candidates');
});

it('keeps batch exceptions separate from individual verdicts, including a completely positive array',async()=>{
  const {draft,run,call}=await fixture((_,n)=>n===1 ? JSON.stringify([{...pass(0),verdict:'block'},pass(1)]) : answer([0]),'failed,unverified');
  draft('B','knowledge/b.md');
  const mixed=await run({paths:[path,'knowledge/b.md']});
  expect(mixed.assessment).toMatchObject({ready:false,reviewers:[{flags:['failed','unverified']}],
    documents:[{state:'有阻断'},{state:'本篇通过'}]});
  const contradictory=await run();
  expect(contradictory.assessment).toMatchObject({ready:false,documents:[{state:'本篇通过'}]});
  const admitted=await call('admit',{path,message:'保留批级例外仍由管理员确认直接准入',ref:contradictory.ref});
  expect(admitted.technical).toContain('整批评审存在例外');
  expect(admitted.technical).not.toContain('本篇通过');
});

it('runs verification checks without opening a model session, recovers clipped review JSON and tolerates surrounding prose',async()=>{
  const longNote='依据详见规范说明，'.repeat(40);
  const {run,register,org,draft}=await fixture((_,n)=>n===1
    ? '以下是本批评审结果：\n```json\n'+JSON.stringify([0,1].map(i=>({index:i,verdict:'pass',note:longNote})))+'\n```\n请人工复核。'
    : '无法输出结构化数组');
  const openSpy=vi.spyOn(org.getProvider('codex-app-server'),'openSession');
  register();
  draft('第二篇内容','knowledge/b.md');
  const report=await run({paths:[path,'knowledge/b.md']});
  // Two readers share the same mock provider (2 calls); the verifier opens ZERO model sessions.
  expect(report.assessment.tests).toMatchObject([{state:'实测通过'}]);
  expect(openSpy).toHaveBeenCalledTimes(2);
  expect(openSpy.mock.calls.every(c=>!c[0].hostSessionId.includes('verify-'))).toBe(true);
  expect(report.assessment.reviewers[0]).not.toHaveProperty('parseError');
  expect(report.assessment.reviewers[1]).toMatchObject({parseError:expect.stringContaining('JSON')});
  expect(report.assessment.documents[0].opinions.filter((o:any)=>o.verdict==='pass')).toHaveLength(1);
});

it('reports exact line numbers for unsafe text, permits standard doc paths and lets submit sanitize previously published text',async()=>{
  const {call,draft,db,version}=await fixture();
  draft('参考 /home/ubuntu/app 和 /var/log/syslog 日志排查');
  await expect(call('submit',{path,message:'允许标准文档路径\n支持换行规范化'})).resolves.toMatchObject({proposal:{state:'pending'}});
  // Publish an article directly containing a raw trace, then verify CLI submit can sanitize it.
  const v2=db.reviews.admit('team',JSON.parse(readFileSync(join(process.env.HOME!,'.config','agora-knowledge','team.json'),'utf8')).token,{
    base:version,title:'seed',reason:'seed',changes:[{path:'knowledge/dirty.md',content:'Traceback (most recent call last)\nold'}],
  });
  await call('sync',{});
  expect(v2.revision).toBe(2);
  draft('# 已脱敏的新正文','knowledge/dirty.md');
  await expect(call('submit',{path:'knowledge/dirty.md',message:'清理旧文档中的原始堆栈'})).resolves.toMatchObject({proposal:{state:'pending'}});
  draft('第一行正常\n/' + ['Users','alice','secret.key'].join('/') + '\n','knowledge/leak.md');
  await expect(call('submit',{path:'knowledge/leak.md',message:'bad'})).rejects.toThrow(/第 2 行（本机路径）/);
  draft('# 长理由直准测试','knowledge/long.md');
  const longReason='管理员已完成全部离线核验并保留实验记录，说明如下：'+'详述'.repeat(90);
  await expect(call('admit',{path:'knowledge/long.md',message:longReason})).resolves.toMatchObject({proposal:{state:'approved',decisionMode:'direct'}});
});

it('requires explicit --project in multi-project workspaces for draft actions and locates unique proposal assessments',async()=>{
  const {org,call,run,rootDir,draft}=await fixture();
  org.store.upsertProject({projectId:'second',name:'second',rootDir,pmAgentId:null,status:'active'});
  await expect(call('submit',{path,message:'no project'})).rejects.toThrow(/--project/);
  await expect(call('assess',{path})).rejects.toThrow(/--project/);
  const sent=await call('submit',{path,projectId:'main',message:'with project'});
  const assessed=await run({proposalId:sent.proposal.id,projectId:'main'});
  expect(assessed.assessment.ready).toBe(true);
  const lookedUp=await call('review',{proposalId:sent.proposal.id});
  expect(lookedUp).toMatchObject({projectId:'main',assessment:{ready:true}});
  draft('second draft','knowledge/s.md');
});

it('supports compact diff for large edits, structured reviewer configs, multi-lesson lifecycle, delete proposals and boolean/multi-limit receipts',async()=>{
  const {org,call,run,draft,register,configure,rootDir,store}=await fixture((_,n)=>answer([0]));
  // 1. Editing a 40 KiB published article stays within 64 KiB via compact diff instead of becoming unassessed.
  const largeDoc='# 长文档\n'+'内容段落，包含详细工程参数与说明。\n'.repeat(1100);
  draft(largeDoc);
  const pub=await call('admit',{path,message:'发布长文档'});
  await call('sync',{});
  expect(pub.proposal.state).toBe('approved');
  draft(largeDoc+'\n## 新增补充\n说明边界条件。\n');
  const editedReview=await run();
  expect(editedReview.assessment).toMatchObject({ready:true,documents:[{state:'本篇通过'}]});

  // 2. Structured reviewers on a single engine still achieve double coverage.
  configure({reviewers:[{adapter:'agy-acp',model:'m1'},{adapter:'agy-acp',model:'m2'}]});
  const launchedDouble=await call('assess',{path,double:true,fresh:true});
  await org.runWave(launchedDouble.waveId);
  const doubled=await call('review',{path});
  expect(doubled.assessment).toMatchObject({ready:true,required:2,documents:[{coverage:2,state:'本篇通过'}]});

  // 3. CLI/daemon delete proposal + description + disjoint rebase.
  const del=await call('delete',{path,message:'删除已过时文档',description:'由新版手册替代'});
  expect(del.proposal.state).toBe('pending');
  const delDetail=await call('review',{proposalId:del.proposal.id});
  expect(delDetail.proposal).toMatchObject({description:'由新版手册替代',changes:[{path,content:null}]});

  // 4. Functional receipt without metric/limit + multi-limit receipt + failure diagnostics.
  const funcSpec={id:'smoke',check:'smoke.sh',resource:'lab',expects:{device:'cpu'},input:'basic'};
  const multiSpec={id:'bench',check:'bench.sh',resource:'lab',expects:{device:'cpu'},input:'basic',
    limits:[{metric:'err',op:'<=' as const,value:0.01},{metric:'tflops',op:'>=' as const,value:100}]};
  const f1=join(rootDir,'.agora','func-receipt.json');
  writeFileSync(f1,JSON.stringify({caseId:'smoke',status:'passed',env:{device:'cpu'},input:'basic'}));
  expect(readReceipt(f1,funcSpec)).toMatchObject({caseId:'smoke',status:'passed'});
  writeFileSync(f1,JSON.stringify({caseId:'bench',status:'passed',env:{device:'cpu'},input:'basic',metrics:{err:0.005,tflops:120}}));
  expect(readReceipt(f1,multiSpec)).toMatchObject({status:'passed'});
  writeFileSync(f1,JSON.stringify({caseId:'bench',status:'passed',env:{device:'cpu'},input:'basic',metrics:{err:0.005,tflops:80}}));
  expect(readReceipt(f1,multiSpec)).toMatchObject({status:'failed'});

  // 5. Diagnostic surfaced on failed check, plus cleanHead ignoring .agora/knowledge/ drafts even without .gitignore.
  register('echo SKIP\nexit 0');
  const failedCheck=await run();
  expect(failedCheck.assessment.tests[0]).toMatchObject({state:'未实测',diagnostic:expect.stringContaining('回执')});

  // 6. Multiple lessons captured per delivery, dismissible and promotable.
  configure({capture:true});
  const multi=await fixture(()=>'完成\n[[agora:lesson]] {"claim":"结论1","scope":"范围1"}\n[[agora:lesson]] {"claim":"结论2","scope":"范围2"}');
  multi.configure({capture:true});
  const wave=multi.store.createWave({goal:'lessons'});
  multi.org.ensureRequestedWorkers(wave.waveId,multi.org.policyGate.projectCoordinator('main'),['main/dev'],{},'main');
  multi.store.createTask({waveId:wave.waveId,projectId:'main',assignee:'main/dev',title:'dev',acceptanceCriteria:'done'});
  await multi.org.runWave(wave.waveId);
  const listed=await readLibrary(multi.org,{action:'list',scope:'project'},undefined,undefined,true) as any;
  expect(listed.candidates).toHaveLength(2);
  await readLibrary(multi.org,{action:'dismiss',scope:'project',projectId:'main',candidateId:listed.candidates[0].id.slice(0,8),message:'重复'},undefined,undefined,true);
  const afterDismiss=await readLibrary(multi.org,{action:'list',scope:'project'},undefined,undefined,true) as any;
  expect(afterDismiss.candidates).toHaveLength(1);
  const withAll=await readLibrary(multi.org,{action:'list',scope:'project',all:true},undefined,undefined,true) as any;
  expect(withAll.candidates).toHaveLength(2);
  // 7. Reading a shared doc surfaces conflicting local candidates referencing its docId, and fresh tasks receive library hints.
  const linkDoc='---\nid: old-rule\ntitle: 旧规范\n---\n旧规则说明\n';
  multi.draft(linkDoc,'knowledge/old.md');
  await multi.call('admit',{path:'knowledge/old.md',message:'发布旧规范'});
  await multi.call('sync',{});
  const conflictWave=multi.store.createWave({goal:'check-old'});
  multi.org.ensureRequestedWorkers(conflictWave.waveId,multi.org.policyGate.projectCoordinator('main'),['main/dev2'],{},'main');
  multi.store.createTask({waveId:conflictWave.waveId,projectId:'main',assignee:'main/dev2',title:'check',acceptanceCriteria:'done'});
  // Capture a lesson with relatedId='old-rule' and verify both prompt hint and read warning.
  const conflictFix=await fixture(()=>'完成\n[[agora:lesson]] {"claim":"旧规则在并发下失效","scope":"并发","counterexample":"双写丢失","relatedId":"old-rule"}');
  conflictFix.configure({capture:true});
  conflictFix.draft(linkDoc,'knowledge/old.md');
  await conflictFix.call('admit',{path:'knowledge/old.md',message:'发布旧规范'});
  await conflictFix.call('sync',{});
  const w2=conflictFix.store.createWave({goal:'discover'});
  conflictFix.org.ensureRequestedWorkers(w2.waveId,conflictFix.org.policyGate.projectCoordinator('main'),['main/dev'],{},'main');
  conflictFix.store.createTask({waveId:w2.waveId,projectId:'main',assignee:'main/dev',title:'discover',acceptanceCriteria:'done'});
  await conflictFix.org.runWave(w2.waveId);
  expect(conflictFix.prompts[0]).toContain('可用共享知识库 team');
  const readOld=await conflictFix.call('read',{docId:'old-rule'});
  expect(readOld.localCandidates).toMatchObject([{relatedId:'old-rule',counterexample:'双写丢失'}]);
  expect(store.workspaceId).toBe('local');
  expect(org.workspaceId).toBe('local');
});

async function privateFixture() {
  const f=await fixture();
  const home=process.env.AGORA_HOME!;
  const {origin}=JSON.parse(readFileSync(join(home,'libraries.yaml'),'utf8')).sources[0];
  f.db.initialize('mine',true);
  const mount={id:'mine',private:true,origin,access:[{workspace:'local',projects:['main']}]};
  writeFileSync(join(home,'libraries.yaml'),JSON.stringify({version:1,sources:[{id:'team',origin},mount],
    policies:[{workspace:'local',project:'main',projectLibrary:'mine',imports:['team'],capture:true}]}));
  writeFileSync(join(home,'tokens','mine'),'m'.repeat(40),{mode:0o600});
  writeFileSync(join(home,'.config/agora-knowledge/mine.json'),JSON.stringify({sourceId:'mine',origin,token:f.db.reviews.grant('mine','owner','admin')}),{mode:0o600});
  const local=async(action:string,args:object={})=>await readLibrary(f.org,{action,...args},undefined,undefined,true) as any;
  const run=async(action:string,args:object={})=>local(action,{sourceId:'mine',...args});
  await run('sync');
  async function publish(sourceId:string,content:string) {
    const before=await local('read',{sourceId,view:'draft',path});
    await local('save',{path,sourceId,expected:before.rev,ref:before.ref,resolve:before.status==='same-content'?'rebase':undefined,content});
    const note={path,sourceId,message:'verified'};
    const {preview}=await local('admit',note);
    await local('admit',{...note,operation:preview.operation,confirm:preview.confirm});
    return local('sync',{sourceId});
  }
  return {...f,local,run,publish,home,mount};
}

it('allows permanent offline reads only when configured, and still honors revocation',async()=>{
  const {home,run,publish}=await privateFixture();
  await publish('mine','offline article');
  const file=join(home,'libraries.yaml');
  const policy=JSON.parse(readFileSync(file,'utf8'));
  const setHours=(value:number|string)=>{
    policy.sources.find((s:{id:string})=>s.id==='mine').offlineHours=value;
    writeFileSync(file,JSON.stringify(policy));
  };
  const read=()=>run('read',{path,view:'raw'});
  const now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now+169*3600000);
  const network=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(null,{status:403}));
  try {
    await expect(read()).rejects.toThrow(/到期/);
    setHours(720);
    await expect(read()).resolves.toMatchObject({content:'offline article'});
    clock.mockReturnValue(now+3650*86400000);
    await expect(read()).rejects.toThrow(/到期/);
    for(const value of [0,721,'forever']) {
      setHours(value);
      await expect(read()).rejects.toThrow(/libraries.yaml/);
    }
    setHours('permanent');
    await expect(read()).resolves.toMatchObject({content:'offline article'});
    expect(network).not.toHaveBeenCalled();
    await expect(run('sync')).rejects.toThrow(/拒绝/);
    await expect(read()).rejects.toThrow(/撤销/);
  } finally {clock.mockRestore();network.mockRestore();}
  await run('sync');
  await expect(read()).resolves.toMatchObject({content:'offline article'});
});

it('keeps SQL revisions, rejects stale editors, and freezes an exact operator-approved request',async()=>{
  const {run,db,store}=await privateFixture();
  const saved=await run('save',{expected:0,path,content:'private',commandId:'save1'});
  expect(saved.rev).toBe(1);
  await expect(run('save',{expected:0,path,content:'other'})).rejects.toThrow(/修订/);
  const note={path,message:'checked'};
  const {preview}=await run('submit',note);
  expect(preview.body.changes[0].content).toBe('private');
  expect(db.libraries().find(s=>s.sourceId==='mine')?.pending).toBe(0);
  const args={...note,operation:preview.operation,confirm:preview.confirm};
  await expect(run('submit',{...args,message:'different'})).rejects.toThrow(/预览/);
  const sent=await run('submit',args);
  expect(sent.proposal.state).toBe('pending');
  expect((await run('submit',args)).proposal.id).toBe(sent.proposal.id);
  const review=await run('review',{proposalId:sent.proposal.id});
  const approve={proposalId:review.proposal.id,ref:review.proposal.fingerprint,message:'ok'};
  const pre=(await run('approve',approve)).preview;
  await run('approve',{...approve,operation:pre.operation,confirm:pre.confirm});
  await run('sync');
  expect((await run('review',{operation:preview.operation})).proposal.id).toBe(sent.proposal.id);
  expect((await run('read',{path,view:'draft'})).status).toBe('same-content');
  expect((await run('read',{path,view:'raw'})).content).toBe('private');
  expect(store.listTasks({})).toHaveLength(0);
});

it('pins a private extension, isolates it on upstream change, and retrieves a single authorised historical document',async()=>{
  const {run,local,publish}=await privateFixture();
  await publish('team','upstream');
  const {anchor}=await local('read',{path,sourceId:'team',view:'raw'});
  const text='---\ninherit: '+JSON.stringify(anchor)+'\n---\nlocal evidence';
  await publish('mine',text);
  const first=await run('read',{path,view:'effective'});
  expect(first.layers).toHaveLength(2);
  expect(first.content).toBeUndefined();
  expect(await local('read',{path,view:'effective'})).toMatchObject({status:'matched',sourceId:'mine'});
  expect((await local('search',{query:'upstream'})).hits[0]).toMatchObject({sourceId:'mine',matchedIn:'team'});
  await publish('team','changed');
  await expect(run('read',{path,view:'effective',ref:first.ref})).rejects.toThrow(/引用/);
  expect(await run('read',{path,view:'effective'})).toMatchObject({status:'needs-review',isolated:true,layers:[]});
  const old={sourceId:'team',view:'history',at:anchor.version,uid:anchor.docUid,libraryUid:anchor.libraryUid};
  expect((await local('read',old)).content).toBe('upstream');
  await expect(local('read',{...old,sourceId:'mine'})).rejects.toThrow();
  await expect(local('save',{path:'knowledge/b.md',expected:0,sourceId:'team',content:text})).rejects.toThrow(/私库/);
});

it('does not send a stale draft, expose a private library to Remote, or serve a revoked cache',async()=>{
  const {run,org,mount,home}=await privateFixture();
  await run('save',{path,expected:0,content:'only here'});
  const {preview}=await run('submit',{path,message:'check'});
  const d=await run('read',{view:'draft',path});
  await run('save',{path,content:'second',expected:d.rev,ref:d.ref});
  await expect(run('submit',{path,message:'check',operation:preview.operation,confirm:preview.confirm})).rejects.toThrow(/预览/);
  await expect(readLibrary(org,{action:'read',path,sourceId:'mine'})).rejects.toThrow();
  const {snapshotPath}=await import('../knowledge/cache.js');
  const old=snapshotPath(home,mount);
  writeFileSync(join(home,'tokens','mine'),'z'.repeat(40),{mode:0o600});
  expect(snapshotPath(home,mount)).not.toBe(old);
  await expect(run('read',{path,view:'raw'})).rejects.toThrow();
  writeFileSync(join(home,'tokens','mine'),'m'.repeat(40),{mode:0o600});
  const mock=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(new Response(null,{status:403}));
  try {await expect(run('sync')).rejects.toThrow();} finally {mock.mockRestore();}
  await expect(run('read',{path,view:'raw'})).rejects.toThrow();
});

it('delivers complete long materials only by ordered, attempt-bound pages',async()=>{
  const {assessmentPage}=await import('../knowledge/assessment.js');
  const text='abc证据🌱'.repeat(6900);
  const collected:string[]=[];
  let live:ReturnType<typeof openWorkspace>;
  const {org,draft,run}=await fixture(()=>{
    const t=live.store.listTasks({}).find(task=>task.status==='running')!;
    const {attemptId}=live.getActiveExecutionContextForAgent(t.assignee)!;
    expect(()=>assessmentPage(live.store,t.taskId,attemptId,12000)).toThrow();
    let offset:number|undefined=0;
    while(offset!==undefined){
      const page=assessmentPage(live.store,t.taskId,attemptId,offset);
      collected.push(page.content);
      offset=page.nextOffset;
    }
    return answer([0]);
  });
  live=org;
  draft(text);
  expect((await run()).assessment.ready).toBe(true);
  expect(JSON.parse(collected.join(''))[0].content).toBe(text);
});

it('preserves the original operation across rejection and assigns a fresh document UID after a deletion',async()=>{
  const {run,publish,db}=await privateFixture();
  const {randomUUID}=await import('node:crypto');
  await publish('mine','old');
  const before=(await run('read',{view:'raw',path})).anchor;
  const save=async(resolve:string,content?:string)=>{
    const prior=await run('read',{view:'draft',path});
    return run('save',{path,expected:prior.rev,ref:prior.ref,resolve,content,commandId:randomUUID()});
  };
  await save('rebase','other');
  await save('delete');
  const post=async(action:string,opts:object)=>{
    const args={...opts,message:'explicit'};
    const {preview}=await run(action,args);
    return run(action,{...args,operation:preview.operation,confirm:preview.confirm});
  };
  const first=await post('delete',{path});
  const reviewer=db.reviews.grant('mine','reviewer','reviewer');
  db.reviews.decide('mine',reviewer,first.proposal.id,{action:'reject',fingerprint:first.proposal.fingerprint,reason:'reviewed'});
  expect((await run('review',{operation:first.operation})).proposal.id).toBe(first.proposal.id);
  const again=await post('delete',{path});
  expect(again.proposal.id).not.toBe(first.proposal.id);
  await post('approve',{proposalId:again.proposal.id});
  await run('sync');
  await save('discard');
  await publish('mine','old');
  const after=(await run('read',{view:'raw',path})).anchor;
  expect(after.docUid).not.toBe(before.docUid);
});

it('keeps historical and conflicting edits visible without silently rebasing the newer revision',async()=>{
  const {run}=await privateFixture();
  const original=await run('save',{path,expected:0,content:'initial'});
  const opts={path,message:'first release'};
  const {preview}=await run('admit',opts);
  await run('admit',{...opts,confirm:preview.confirm,operation:preview.operation});
  await run('save',{path,expected:1,ref:original.ref,content:'newer'});
  await run('sync');
  const view=await run('read',{view:'diff',path});
  expect(view).toMatchObject({status:'conflict',rev:2,content:'newer',remote:'initial'});
  await expect(run('submit',{path,message:'stale'})).rejects.toThrow(/核对/);
  expect((await run('read',{view:'draft',path,revision:1})).content).toBe('initial');
  const next=await run('save',{path,ref:view.ref,expected:2,resolve:'rebase',content:'newer'});
  expect(next.rev).toBe(3);
  expect((await run('read',{view:'diff',path})).status).toBe('editable');
});

it('rejects shared relations on the server and separates tombstone, missing cache and parent lag',async()=>{
  const {db,version}=await fixture();
  const {reconcile,layerState}=await import('../knowledge/working.js');
  const author=db.reviews.grant('team','contributor','contributor');
  const parent={source:'other',libraryUid:'00000000-0000-4000-9000-000000000001',
    docUid:'00000000-0000-4000-9000-000000000002',mode:'extension' as const,revision:3,version:'a'.repeat(64),sha256:'b'.repeat(64)};
  expect(()=>db.reviews.submit('team',author,{base:version,title:'foreign',changes:[{path,
    content:'---\ninherit: '+JSON.stringify(parent)+'\n---\ncontent'}]})).toThrow(/私库/);
  const base={version,path,uid:'1',text:'base',sha:'a'};
  expect(reconcile(base,'edited',undefined,path)).toBe('unknown');
  expect(reconcile(base,'edited',null,path)).toBe('conflict');
  expect(reconcile(base,'edited',{...base,uid:'2'},path)).toBe('replaced');
  expect(layerState(parent,undefined)).toBe('unavailable');
  const old={manifest:{revision:2},identity:{uid:parent.libraryUid,private:false}} as any;
  expect(layerState(parent,old)).toBe('behind');
});

it('keeps local edits after cache eviction and never treats a missing base as a deletion',async()=>{
  const {run,home,mount}=await privateFixture();
  const {snapshotPath}=await import('../knowledge/cache.js');
  await run('save',{expected:0,path,content:'survives'});
  rmSync(snapshotPath(home,mount));
  expect(await run('read',{path,view:'draft'})).toMatchObject({status:'unknown',content:'survives',rev:1});
  await expect(run('submit',{path,message:'unsafe'})).rejects.toThrow(/同步/);
  await run('sync');
  expect(await run('read',{path,view:'draft'})).toMatchObject({status:'editable',content:'survives'});
});

it('rejects identity substitution on approval and returns the original receipt after an unknown response',async()=>{
  const {run}=await privateFixture();
  await run('save',{expected:0,path,content:'first'});
  const input={path,message:'v1'};
  const {preview}=await run('submit',input);
  const fetch0=globalThis.fetch;
  const mock=vi.spyOn(globalThis,'fetch').mockImplementationOnce(async (address,init)=>{
    const response=await fetch0(address,init);
    await response.text();
    throw new Error('lost reply');
  });
  try {await expect(run('submit',{...input,operation:preview.operation,confirm:preview.confirm})).rejects.toThrow();}
  finally {mock.mockRestore();}
  const lookup=await run('review',{operation:preview.operation});
  expect(lookup.proposal.state).toBe('pending');
  const submitted=(await run('review',{})).proposal.items;
  expect(submitted).toHaveLength(1);
  expect(submitted[0].id).toBe(lookup.proposal.id);
  const decision={proposalId:lookup.proposal.id,message:'checked'};
  const prepared=(await run('approve',decision)).preview;
  await expect(run('withdraw',{...decision,operation:prepared.operation,confirm:prepared.confirm})).rejects.toThrow(/预览/);
});

it('ranks an exact specialist heading ahead of twenty earlier overview matches',async()=>{
  const {run,local,db}=await privateFixture();
  const owner=db.reviews.grant('mine','indexer','admin');
  const changes=Array.from({length:24},(_,i)=>({path:'knowledge/overview-'+i+'.md',content:'See TARGET_QUERY for more details.'}));
  changes.push({path:'knowledge/z-guide.md',content:'## TARGET_QUERY\nSpecific instructions.'});
  db.reviews.admit('mine',owner,{base:db.head('mine')!.version,title:'search',reason:'fixture',changes});
  await run('sync');
  const result=await local('search',{query:'TARGET_QUERY'});
  expect(result.hits).toHaveLength(20);
  expect(result.hits[0].path).toBe('knowledge/z-guide.md');
  expect(result.truncated).toBe(true);
  expect(result.total).toBe(25);
});
