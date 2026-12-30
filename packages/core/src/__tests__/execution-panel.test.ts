// The panel of a task whose turn nobody saw end, and the one action on it: the user confirms that the turn has stopped.
import { expect, it, vi } from 'vitest';
import type { ExecutionStopEvidence } from '@agora/protocol';
import { DirectoryLockError, ReconciliationManager, inspectTask, setExecutionIntentMetadata, type TaskInspection } from '../index.js';
import { makeSimpleEnv } from './reliability-fixtures.js';

/** A turn of `w1` that had reached its engine when the Daemon stopped. After the restart its directory is protected. */
async function interrupted(options: { paused?: boolean } = {}) {
  const env = makeSimpleEnv();
  const { store } = env.orch;
  const wave = store.createWave({ goal: '保持兼容' });
  const targetDir = env.projectDir;
  const { taskId } = store.createTask({ waveId: wave.waveId, title: '修订接口', projectId: 'main', assignee: 'w1',
    acceptanceCriteria: '保留原协议', targetDir });
  store.setSetting('resource:' + taskId, { name: 'device', access: 'exclusive' });
  const { attemptId } = store.createAttempt({ taskId, taskRevision: 1, turnId: 'first', executorAgentId: 'w1' });
  const intentId = 'intent';
  const { writeGeneration } = env.orch.lockManager.acquire({ taskId, attemptId, intentId, targetDir, holderAgentId: 'w1' });
  store.createExecutionIntent({ taskId, attemptId, intentId, targetDir, writeGeneration });
  store.updateExecutionIntent(intentId, { status: 'dispatched' });
  setExecutionIntentMetadata(store, intentId, { externallyDispatched: true, resumeIntentIds: [], leaseId: null, previousTaskStatus: 'ready' });
  store.updateTask(taskId, { status: 'running' });
  if (options.paused) env.orch.waitGroupEngine.pauseTask('user:cli', 'pause', taskId);
  const { orch } = await env.restart();
  const turns: string[] = [];
  env.setTurnHandler(async (ctx) => {
    turns.push(ctx.prompt);
    ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: env.clock.now() });
  });
  const completed = () => orch.store.listEventsAfter(0).filter((e) => e.eventType === 'reconciliation.completed').map((e) => e.payload);
  return { orch, store: orch.store, waveId: wave.waveId, taskId, intentId, attemptId, targetDir, turns, completed };
}

it('shows a turn whose end nobody saw, keeps its directory, and lets the task go on in a new revision once the user confirms that it stopped', async () => {
  const { orch, store, waveId, taskId, intentId, attemptId, targetDir, turns, completed } = await interrupted();
  const panel = inspectTask(orch, taskId, true) as TaskInspection;
  expect(panel.interrupted).toMatchObject([{ intentId, attemptId }]);
  expect(panel.private.locks).toMatchObject([{ target: targetDir, status: 'reconciliation_protected' }]);
  expect(panel.private.resources).toEqual(['device']);
  expect(panel.timeline.map((l) => l.label)).toContain('执行中断，正在核验停止状态');
  expect(inspectTask(orch, taskId, false)).not.toHaveProperty('private');
  expect(store.getTask(taskId)?.status).toBe('needs_reconciliation');
  // Nobody else writes there meanwhile.
  expect(() => orch.lockManager.acquire({ taskId: 'other', attemptId: 'other', intentId: 'other', targetDir, holderAgentId: 'w2' }))
    .toThrow(DirectoryLockError);

  await expect(orch.reconciliationManager.confirmStopped('user:cli', 'confirm', taskId)).resolves.toEqual({ taskId, status: 'ready' });
  expect(store.getExecutionIntent(intentId)).toMatchObject({ status: 'reconciled', stopEvidence: 'stopped_partial' });
  expect(orch.lockManager.inspect(targetDir)).toBeNull();
  expect(store.getTask(taskId)).toMatchObject({ status: 'ready', revision: 2 });
  expect(store.getAttempt(attemptId)?.status).toBe('cancelled');
  expect(completed()).toMatchObject([{ intentId, taskId, actorKey: 'user:cli', again: true, resultingTaskStatus: 'ready' }]);
  const after = inspectTask(orch, taskId, true) as TaskInspection;
  expect(after.interrupted).toEqual([]);
  expect(after.private.locks).toEqual([]);
  expect(after.timeline.map((l) => l.label)).toContain('已确认停止，任务继续');
  // The task goes on.
  expect(await orch.runWave(waveId)).toMatchObject({ status: 'succeeded' });
  expect(turns).toHaveLength(1);
  expect(store.getTask(taskId)?.status).toBe('succeeded');
});

it('refuses while the engine still runs and keeps the directory, records nothing then, and settles once the engine has stopped', async () => {
  const { orch, store, taskId, intentId, targetDir } = await interrupted();
  const seen: Array<ExecutionStopEvidence | null> = ['running', null];
  const stop = vi.fn(async () => seen.shift() ?? null);
  const manager = new ReconciliationManager(store, orch.lockManager, { stop });
  const protectedState = () => {
    expect(store.getExecutionIntent(intentId)).toMatchObject({ status: 'needs_reconciliation', stopEvidence: 'unknown' });
    expect(orch.lockManager.inspect(targetDir)?.status).toBe('reconciliation_protected');
    expect(store.getTask(taskId)?.status).toBe('needs_reconciliation');
  };
  await expect(manager.confirmStopped('user:cli', 'confirm', taskId)).rejects.toMatchObject({ code: 'STILL_RUNNING' });
  expect(stop).toHaveBeenCalledWith(expect.objectContaining({ intentId }));
  protectedState();
  // An engine that does not answer in time, or whose stop fails, counts as running as well.
  const silent = new ReconciliationManager(store, orch.lockManager, { stop: () => new Promise(() => {}), stopTimeoutMs: 20 });
  await expect(silent.confirmStopped('user:cli', 'confirm', taskId)).rejects.toMatchObject({ code: 'STILL_RUNNING' });
  const broken = new ReconciliationManager(store, orch.lockManager, { stop: async () => { throw new Error('gone'); } });
  await expect(broken.confirmStopped('user:cli', 'confirm', taskId)).rejects.toMatchObject({ code: 'STILL_RUNNING' });
  protectedState();

  // Nothing was recorded, so the same command goes through once the engine has stopped.
  await expect(manager.confirmStopped('user:cli', 'confirm', taskId)).resolves.toEqual({ taskId, status: 'ready' });
  expect(store.getExecutionIntent(intentId)).toMatchObject({ status: 'reconciled', stopEvidence: 'stopped_partial' });
  expect(orch.lockManager.inspect(targetDir)).toBeNull();
  // Asked again with that command: the same answer, and the engine is not asked again.
  await expect(manager.confirmStopped('user:cli', 'confirm', taskId)).resolves.toEqual({ taskId, status: 'ready' });
  expect(stop).toHaveBeenCalledTimes(2);
  // Another command finds nothing left to confirm, and no task is no task.
  await expect(manager.confirmStopped('user:cli', 'again', taskId)).rejects.toMatchObject({ code: 'NOTHING_TO_CONFIRM' });
  await expect(manager.confirmStopped('user:cli', 'none', 'no-such-task')).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('keeps a task paused that the user paused, and starts no turn until the user resumes it', async () => {
  const { orch, store, waveId, taskId, targetDir, turns } = await interrupted({ paused: true });
  await expect(orch.reconciliationManager.confirmStopped('user:cli', 'confirm', taskId)).resolves.toEqual({ taskId, status: 'paused' });
  expect(store.getTask(taskId)).toMatchObject({ status: 'paused', prePauseStatus: 'ready', revision: 2 });
  expect(orch.lockManager.inspect(targetDir)).toBeNull();
  await orch.runWave(waveId, { maxTicks: 2 });
  expect(turns).toEqual([]);
  orch.waitGroupEngine.unpauseTask('user:cli', 'resume', taskId);
  expect(store.getTask(taskId)?.status).toBe('ready');
  expect(await orch.runWave(waveId)).toMatchObject({ status: 'succeeded' });
  expect(turns).toHaveLength(1);
});

it('keeps the lock if the reviewed revision changes during the web stop probe', async () => {
  const {orch, store, taskId, intentId, targetDir, completed} = await interrupted();
  const revision = store.getTask(taskId)!.revision;
  const manager = new ReconciliationManager(store, orch.lockManager, {stop: async () => {
    store.updateTask(taskId, {bumpRevision:true});
    return 'stopped_partial';
  }});
  await expect(manager.confirmStopped('user:remote:phone','web-stop',taskId,true,{revision,intentIds:[intentId]}))
    .rejects.toMatchObject({code:'STALE_CONFIRMATION'});
  expect(store.getExecutionIntent(intentId)).toMatchObject({status:'needs_reconciliation',stopEvidence:'unknown'});
  expect(orch.lockManager.inspect(targetDir)?.status).toBe('reconciliation_protected');
  expect(completed()).toEqual([]);
});

it.each(['task', 'goal'])('leaves the work of a cancelled %s cancelled, frees its directory and resource, and starts no new turn for it', async (what) => {
  const { orch, store, waveId, taskId, targetDir, turns, completed } = await interrupted();
  if (what === 'task') orch.cancelTask('user:cli', 'cancel', taskId);
  else orch.cancelWave('user:cli', 'cancel', waveId);
  // The directory stays protected until the user says that the turn has stopped.
  expect(orch.lockManager.inspect(targetDir)?.status).toBe('reconciliation_protected');
  await expect(orch.reconciliationManager.confirmStopped('user:cli', 'confirm', taskId)).resolves.toEqual({ taskId, status: 'cancelled' });
  expect(store.getTask(taskId)?.status).toBe('cancelled');
  expect(orch.lockManager.inspect(targetDir)).toBeNull();
  expect(store.heldResources().filter((r) => r.taskId === taskId)).toEqual([]);
  expect(completed()).toMatchObject([{ again: false, resultingTaskStatus: 'cancelled' }]);
  await orch.runWave(waveId, { maxTicks: 2 });
  expect(turns).toEqual([]);
});

it('shares one automatic stop probe and respects a pause made while it was running',async()=>{
  const {orch,store,taskId,intentId,completed}=await interrupted();
  let finish!:(value:ExecutionStopEvidence)=>void;
  const stop=vi.fn(()=>new Promise<ExecutionStopEvidence>(resolve=>{finish=resolve}));
  const manager=new ReconciliationManager(store,orch.lockManager,{stop});
  const first=manager.check(intentId), second=manager.check(intentId);
  orch.waitGroupEngine.pauseTask('user:cli','hold',taskId);
  finish('stopped_partial');
  expect(await Promise.all([first,second])).toEqual(['stopped','stopped']);
  expect(stop).toHaveBeenCalledOnce();
  expect(store.getTask(taskId)?.status).toBe('paused');
  expect(completed()).toMatchObject([{automatic:true,resultingTaskStatus:'paused'}]);
  expect(await manager.check(intentId)).toBe('changed');
});

it('does not turn missing, timed out, live, or external stop evidence into success',async()=>{
  const {orch,store,taskId,intentId,attemptId,turns,completed}=await interrupted();
  const check=(stop:()=>Promise<ExecutionStopEvidence|null>)=>
    new ReconciliationManager(store,orch.lockManager,{stop,stopTimeoutMs:5}).check(intentId);
  expect(await check(async()=>null)).toBe('unverified');
  expect(await check(async()=>'running')).toBe('waiting');
  expect(await check(()=>new Promise(()=>{}))).toBe('waiting');
  store.setSetting('jobWait:'+attemptId,true);
  store.setSetting('job:'+taskId,[{id:'outside',external:'remote',attemptId,taskId,status:'unknown'}]);
  expect(await check(async()=>'stopped_partial')).toBe('unverified');
  expect(store.getTask(taskId)?.status).toBe('needs_reconciliation');
  expect(store.heldResources()).toHaveLength(1);
  expect(completed()).toEqual([]);
  expect(turns).toEqual([]);
});

it('checks a persisted engine group after restart and closes the lost turn without fabricating delivery',async()=>{
  const {orch,store,taskId,intentId,turns,completed}=await interrupted();
  store.upsertTurnRecord({turnId:'first',workspaceId:orch.workspaceId,hostSessionId:'w1',nativeSessionId:'old',
    connectionGeneration:1,terminalStatus:'running',startedAt:1,endedAt:null});
  const setGroup=(processGroupId:number)=>setExecutionIntentMetadata(store,intentId,{
    externallyDispatched:true,resumeIntentIds:[],leaseId:null,previousTaskStatus:'ready',processGroupId});
  const {spawn}=await import('node:child_process');
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{detached:true,stdio:['pipe','ignore','ignore']});
  const ended=new Promise<void>(done=>child.once('exit',()=>done()));
  try {
    setGroup(child.pid!);
    expect(await orch.reconciliationManager.check(intentId)).toBe('waiting');
    expect(store.getTask(taskId)?.status).toBe('needs_reconciliation');
    expect(turns).toEqual([]);
  } finally {child.stdin.end();await ended;}
  expect(await orch.reconciliationManager.check(intentId)).toBe('stopped');
  expect(store.getTask(taskId)?.status).toBe('paused');
  expect(turns).toEqual([]);
  expect(inspectTask(orch,taskId,false).coordination?.pause).toContain('等待 Chief 决定');
  orch.waitGroupEngine.unpauseTask('user:cli','explicit-resume',taskId);
  await orch.runWave(store.getTask(taskId)!.waveId);
  expect(store.getTask(taskId)?.status).toBe('succeeded');
  expect(store.getTurnRecord('first')).toMatchObject({terminalStatus:'unknown',endedAt:expect.any(Number)});
  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain('先核对文件');
  expect(completed()).toMatchObject([{automatic:true,actorKey:null}]);
});
