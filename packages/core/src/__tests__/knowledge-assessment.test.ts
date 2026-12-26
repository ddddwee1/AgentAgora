import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const list=await readLibrary(org,{action:'list',scope:'project'},undefined,undefined,true);
  expect(list).toMatchObject({files:[path],candidates:[{taskId:task.taskId,claim:'avoid stale evidence',state:'需核对旧知识'}]});
  expect(await readLibrary(org,{action:'list',scope:'project'})).not.toHaveProperty('candidates');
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
  expect(prompts).toEqual([]);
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

it('does not capture disabled, read-only or unrelated deliveries',async()=>{
  const {store,org,prompts,configure}=await fixture(()=> 'done\n[[agora:lesson]] {"claim":"test","scope":"all"}');
  for(const readOnly of [false,true]) {
    configure({capture:readOnly});
    const {waveId}=store.createWave({goal:'skip'});
    const assignee='main/w'+Number(readOnly);
    org.ensureRequestedWorkers(waveId,org.policyGate.projectCoordinator('main'),[assignee],{},'main');
    store.createTask({waveId,projectId:'main',assignee,title:'skip',acceptanceCriteria:'answer',readOnly});
    await org.runWave(waveId);
  }
  expect(prompts.join('')).not.toContain('[[agora:lesson]]');
  expect(await readLibrary(org,{action:'list',scope:'project'},undefined,undefined,true)).not.toHaveProperty('candidates');
});

it('keeps batch exceptions separate from individual verdicts, including a completely positive array',async()=>{
  const {draft,run}=await fixture((_,n)=>n===1 ? JSON.stringify([{...pass(0),verdict:'block'},pass(1)]) : answer([0]),'failed,unverified');
  draft('B','knowledge/b.md');
  const mixed=await run({paths:[path,'knowledge/b.md']});
  expect(mixed.assessment).toMatchObject({ready:false,reviewers:[{flags:['failed','unverified']}],
    documents:[{state:'有阻断'},{state:'本篇通过'}]});
  const contradictory=await run();
  expect(contradictory.assessment).toMatchObject({ready:false,documents:[{state:'本篇通过'}]});
});
