import { expect, it, vi } from 'vitest';
import type { ScriptedTurnHandler } from '@agora/adapters/testing';
import { inspectTask } from '../panel.js';
import { completionLine } from '../report-protocol.js';
import { collaborate } from '../runtime/collaborate.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];
const ids = ({hostSessionId, turnId}: Turn) => ({hostSessionId, turnId, timestamp: Date.now()});
const done = (turn: Turn, finalText: string) => turn.emit({...ids(turn),type:'turn.completed',finalText});
const busy = (turn: Turn, unknown=false) => turn.emit({...ids(turn),type:'turn.failed',
  code:'CLAUDE_BUSY',message:'busy',retriable:true,executionOutcomeUnknown:unknown});

function setup() {
  const env = makeGitWorkspace();
  for (const member of ['lead','original','backup']) addWorker(env.org,member);
  const {store} = env.org;
  store.createWave({waveId:'w',goal:'verify'});
  store.createTask({waveId:'w',taskId:'task-root',projectId:'main',assignee:'lead',title:'verify',acceptanceCriteria:'verify'});
  return env;
}

it('keeps one report request across a restart without reopening the project or reclaiming a device',async()=>{
  const env=setup();
  env.org.store.setSetting('resource:task-root',{name:'board',access:'exclusive'});
  env.setTurnHandler(async turn=>done(turn,'本地检查完成，设备验证未执行。'));
  await env.org.dispatchTaskAttempt('task-root',{prompt:'verify'});
  expect(env.org.store.getTask('task-root')?.status).toBe('ready');
  const original=env.org.store.getSessionCheckpoint('ws-m2:lead');
  const org=await env.restart();
  const open=vi.spyOn(env.mock,'openSession');
  const prompts:string[]=[];
  env.setTurnHandler(async turn=>{
    prompts.push(turn.prompt);
    done(turn,'仍然没有确认');
  });
  expect(await org.runWave('w')).toMatchObject({status:'failed',reason:'required_failed'});
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('本地检查完成，设备验证未执行。');
  expect(open.mock.calls[0]![0]).toMatchObject({knowledgeReview:true,mcpServers:[]});
  expect(org.store.getSessionCheckpoint('ws-m2:lead')).toEqual(original);
  expect(org.store.getSetting('resource:task-root')).toBeUndefined();
  expect(org.store.listArtifacts()).toEqual([]);
  expect(org.store.listExecutionIntents().map(i=>i.targetDir)).toEqual([env.root,null]);
  expect(inspectTask(org,'task-root',false).timeline.filter(e=>e.label.includes('自动补报'))).toHaveLength(1);
});

it('denies a request for tools during a correction and rejects the unsupported delivery',async()=>{
  const env=setup();
  let decision:unknown;
  env.setTurnHandler(async turn=>{
    if (!turn.prompt.includes('本轮仅补交一次报告')) return done(turn,'已修改，等待确认');
    decision=await turn.waitForApproval('x','write');
    done(turn,'不可信的报告。'+completionLine('task-root'));
  });
  expect(await env.org.runWave('w')).toMatchObject({status:'failed'});
  expect(decision).toBe('deny');
  expect(env.org.store.listArtifacts()).toEqual([]);
  expect(env.org.store.listAttempts('task-root')).toHaveLength(2);
});

it('never restarts original work after confirming a lost report has stopped',async()=>{
  const env=setup();
  env.setTurnHandler(async turn=>{
    if (turn.prompt.includes('本轮仅补交一次报告')) busy(turn,true);
    else done(turn,'文件已写入');
  });
  expect(await env.org.runWave('w')).toMatchObject({reason:'needs_reconciliation'});
  expect(env.org.store.listExecutionIntents({status:'needs_reconciliation'})).toHaveLength(1);
  const org=await env.restart();
  await org.reconciliationManager.confirmStopped('user:cli','confirmed','task-root');
  expect(await org.runWave('w')).toMatchObject({status:'failed',reason:'required_failed'});
  expect(org.store.getTask('task-root')).toMatchObject({revision:1,status:'failed'});
  expect(org.store.listAttempts('task-root')).toHaveLength(2);
  expect(org.store.listExecutionIntents({status:'needs_reconciliation'})).toEqual([]);
});

it.each(['success','exhausted','tool','unknown'] as const)('bounds transient retries and never replays a possible side effect (%s)',async mode=>{
  const env=setup();
  let n=0;
  env.setTurnHandler(async turn=>{
    n++;
    if (mode==='success' && n===2) return done(turn,'确认。'+completionLine('task-root'));
    if (mode==='tool') turn.emit({...ids(turn),type:'tool.completed',source:'native',toolName:'check',toolCallId:'x',status:'ok'});
    if (n>2) return done(turn,'unexpected third attempt');
    busy(turn,mode==='unknown');
  });
  const summary=await env.org.runWave('w');
  expect(summary.status).toBe(mode==='unknown'?'awaiting_human':mode==='success'?'succeeded':'failed');
  expect(n).toBe(mode==='tool'||mode==='unknown'?1:2);
  expect(env.org.store.listDirectoryLocks()).toHaveLength(mode==='unknown'?1:0);
  if (mode==='unknown') expect(summary.reason).toBe('needs_reconciliation');
  expect(env.org.store.listArtifacts()).toHaveLength(mode==='success'?1:0);
});

it.each(['unconfirmed','engine','startup','reassigned','twice'] as const)('returns missing required evidence to its owner and permits only one linked replacement (%s)',async mode=>{
  const env=setup();
  const {org}=env, {store}=org;
  const member=store.getPrincipal('lead')!;
  const prompts:string[]=[];
  const errors:unknown[]=[];
  let missing='', replacement='';
  const assign=(agent:string,taskId?:string)=>(collaborate(org,member,'give-'+agent+taskId,
    {action:'review',agent,text:'verify the fix',...(taskId && {taskIds:[taskId]})}) as {taskIds:string[]}).taskIds[0]!;
  const open=env.mock.openSession.bind(env.mock);
  vi.spyOn(env.mock,'openSession').mockImplementation(async (input,signal)=>{
    if (mode==='startup' && input.knowledgeReview) throw new Error('quota exhausted (429)');
    return open(input,signal);
  });
  env.setTurnHandler(async turn=>{
    const agent=turn.hostSessionId.split(':')[1]!;
    const {taskId}=org.getActiveExecutionContextForAgent(agent)!;
    const report=turn.prompt.includes('本轮仅补交一次报告');
    try {
      if (agent==='lead') {
        prompts.push(turn.prompt);
        if (prompts.length===1) { missing=assign('original'); return done(turn,'delegated'); }
        if (prompts.length===2 && (mode==='reassigned'||mode==='twice')) {
          replacement=assign('backup',missing);
          return done(turn,'asked a replacement');
        }
        if (mode==='twice') expect(()=>assign('original',replacement)).toThrow(/不再派发/);
        return done(turn,'总结\n'+completionLine(taskId));
      }
      if (agent==='backup' && mode==='reassigned') return done(turn,'独立复核通过。'+completionLine(taskId).replace(']]','|passed]]'));
      if (report && mode==='engine') return busy(turn);
      return done(turn,report?'设备仍被占用，不能完成复核':'设备被占用');
    } catch (error) { errors.push(error); done(turn,'fixture failed'); }
  });
  const summary=await org.runWave('w');
  expect(errors).toEqual([]);
  expect(summary.status).toBe(mode==='reassigned'?'succeeded':'failed');
  expect(prompts).toHaveLength(replacement?3:2);
  expect(prompts[1]).toContain(missing);
  expect(prompts[1]).toContain('设备');
  expect(prompts[1]).not.toContain('quota exhausted');
  expect(store.getTask(missing)).toMatchObject({status:'failed',helper:{missingReport:true,replacement:replacement||'pending'}});
  expect(store.listDependencies({targetTaskId:missing})[0]?.stage).toBe('rejected');
  expect(store.listWaitGroups({status:'collecting'})).toEqual([]);
  expect(store.listAttempts(missing)).toHaveLength(2);
  expect(store.listArtifacts(missing)).toEqual([]);
  expect(org.models.holds).toEqual([]);
  expect(store.listDirectoryLocks()).toEqual([]);
  if (mode==='twice') expect(prompts[2]).toContain('"closed":true');
});
