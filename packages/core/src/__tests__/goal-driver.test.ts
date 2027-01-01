import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { openWorkspace, UserWorkspace } from '../index.js';
import { addWorker, git } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];

// Every turn runs until the test ends it, so that no result depends on how long something takes.
function workspace(execution = 12, runtime = '') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-goal-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  writeFileSync(join(root, 'agora.config.yaml'), 'runtime: { concurrency: { interaction: 3, execution: ' + execution + ' }' + runtime + ' }\n' +
    'defaults: { worker: { default: { adapter: codex-app-server } } }\n');
  git(root, 'init', '-b', 'dev'); git(root, 'add', '.'); git(root, 'commit', '-m', 'initial');
  type End = 'done' | 'unknown' | 'ask';
  const running = new Map<string, (end: End) => void>();
  const started: string[] = [], told: string[] = [];
  const engine = new ScriptedMockAdapter({ onTurn: async (turn: Turn) => {
    const { taskId } = org.getActiveExecutionContextForAgent(turn.hostSessionId.split(':')[1]!)!;
    started.push(taskId);
    const end = await new Promise<End>((resolve) => running.set(taskId, resolve));
    running.delete(taskId);
    if (turn.isCancelled()) told.push(taskId);
    const { hostSessionId, turnId, connectionInstanceId, connectionGeneration } = turn;
    if (end === 'ask') turn.emit({ type: 'user_input.requested', hostSessionId, turnId, isBlocking: true, timestamp: Date.now(),
      ref: { connectionInstanceId, connectionGeneration, turnId, nativeRequestId: 'q' }, questions: [{ id: 'q', question: 'Which region?' }] });
    else if (end === 'unknown') turn.emit({ type: 'turn.failed', hostSessionId, turnId, code: 'CODEX_PROCESS_EXITED', message: 'gone',
      retriable: true, executionOutcomeUnknown: true, timestamp: Date.now() });
    else turn.emit({ type: 'turn.completed', hostSessionId, turnId, finalText:'ok',report:{}, timestamp: Date.now() });
  } });
  const open = () => openWorkspace({ workspaceId: 'goal', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile: join(root, 'agora.config.yaml'),
    providers: { 'codex-app-server': engine } });
  let org = open();
  const restart = async () => {
    await org.shutdown();
    return org = open();
  };
  onTestFinished(async () => {
    for (const end of running.values()) end('done');
    await org.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const member of ['a', 'b', 'c', 'd']) addWorker(org, member);
  const { store } = org;
  const task = (taskId: string, waveId: string, member: string, extra = {}) => store.createTask({
    taskId, waveId, projectId: 'main', title: taskId, assignee: member, acceptanceCriteria: 'ok', ...extra });
  const runs = (taskId: string) => vi.waitFor(() => expect([...running.keys()]).toContain(taskId), { timeout: 1500, interval: 5 });
  const end = async (taskId: string, how: End = 'done') => { await runs(taskId); running.get(taskId)!(how); };
  const status = (taskId: string) => store.getTask(taskId)!.status;
  const uncertain = () => vi.waitFor(() => expect(store.listExecutionIntents({ status: 'needs_reconciliation' })).toHaveLength(1));
  // The user confirms that the uncertain turn has stopped.
  const settle = () => {
    const { taskId } = store.listExecutionIntents({ status: 'needs_reconciliation' })[0]!;
    return org.reconciliationManager.confirmStopped('user:cli', 'confirm', taskId);
  };
  // Any change of a model makes the driver look at all tasks. Afterwards it has decided about each of them.
  const look = async () => {
    store.appendEvent('model.changed', { agentId: 'chief', reason: 'look again' });
    await new Promise((resolve) => setTimeout(resolve, 150));
  };
  return { root, engine, org, restart, store, user: new UserWorkspace(org), task, runs, end, status, running, started, told, uncertain, settle, look };
}

describe('a queued task behind a long sibling', () => {
  it.each(['slot', 'member', 'model'] as const)('starts once its %s is free', async (kind) => {
    const { org, store, task, runs, end, running } = workspace(kind === 'slot' ? 2 : 12);
    const own = { repoWrite: false };
    store.createWave({ waveId: 'mine', goal: 'mine' });
    store.createWave({ waveId: 'other', goal: 'other' });
    task('long', 'mine', 'a', { repoWrite: false });
    task('queued', 'mine', 'c', own);
    if (kind === 'model') org.models.block('c', 'mine', 'quota');
    else {
      task('holder', 'other', kind === 'member' ? 'c' : 'b', own);
      void org.runWave('other');
      await runs('holder');
    }
    const mine = org.runWave('mine');
    await runs('long');
    expect([...running.keys()]).not.toContain('queued');
    expect(org.taskPhase(store.getTask('long')!)).toEqual({ phase: 'running' });
    // What a screen shows of a running turn comes with this event.
    expect(store.listEventsAfter(0).find((e) => e.eventType === 'turn.started' && e.payload.taskId === 'long')?.payload)
      .toMatchObject({ agentId: 'a', scheduler: { execution: { active: expect.any(Number) } } });
    // A missing model is asked for separately.
    expect(org.taskPhase(store.getTask('queued')!)).toEqual({ phase: 'queued', queueReason: kind === 'model' ? undefined : expect.stringMatching(/^等待/) });
    // Each of them sends a signal. Without one the slow look comes after two seconds.
    const freed = performance.now();
    if (kind === 'model') org.models.select('c', { adapter: 'codex-app-server', model: 'next' });
    else await end('holder');
    await runs('queued');
    expect(performance.now() - freed).toBeLessThan(1000);
    expect([...running.keys()].sort()).toEqual(['long', 'queued']);
    await end('queued');
    await end('long');
    expect(await mine).toMatchObject({ status: 'succeeded' });
  });
});

it.each(['its goal', 'itself'])('tells the running turns of a cancelled goal to stop, and calls it cancelled only once they have (a turn started by %s)', async (by) => {
  const { org, user, store, task, end, runs, told } = workspace();
  store.createWave({ waveId: 'w', goal: 'g' });
  task('long', 'w', 'a', { repoWrite: false });
  const summary = () => org.waveTracker.evaluateWaveSummary('w');
  const run = by === 'itself' ? org.dispatchTaskAttempt('long', { prompt: 'go' }) : user.run('w');
  await runs('long');
  org.cancelWave('user:cli', 'cancel', 'w');
  expect(summary()).toMatchObject({ status: 'running' });
  await end('long');
  await run;
  expect(summary()).toMatchObject({ status: 'cancelled', exitCode: 130 });
  expect(told).toEqual(['long']);
});

it('stops only the task that a command names, and nothing when that command was already used for another', async () => {
  const { org, user, store, task, end, runs, told, status } = workspace();
  store.createWave({ waveId: 'w', goal: 'g' });
  for (const member of ['a', 'b']) task('of-' + member, 'w', member, { repoWrite: false });
  const run = user.run('w');
  await runs('of-a');
  await runs('of-b');
  org.cancelTask('user:cli', 'stop', 'of-a');
  expect(() => org.cancelTask('user:cli', 'stop', 'of-b')).toThrow(expect.objectContaining({ statusCode: 409 }));
  await end('of-a');
  await end('of-b');
  await run;
  expect(told).toEqual(['of-a']);
  expect([status('of-a'), status('of-b')]).toEqual(['cancelled', 'succeeded']);
});

describe('a question to the user', () => {
  it('is withdrawn when the user cancels the goal', async () => {
    const { org, user, store, task, end } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('asks', 'w', 'a', { repoWrite: false });
    const run = user.run('w');
    await end('asks', 'ask');
    expect(await run).toMatchObject({ status: 'awaiting_human', pendingHumanInputs: [expect.any(String)] });
    org.cancelWave('user:cli', 'cancel', 'w');
    expect(org.waveTracker.evaluateWaveSummary('w')).toMatchObject({ status: 'cancelled', exitCode: 130, pendingHumanInputs: [] });
    expect(store.listUserInputs()).toMatchObject([{ status: 'cancelled' }]);
  });

  it('is answered in the session that asked, or in a new one when the engine cannot resume that, which is recorded', async () => {
    const { engine, org, user, store, task, end } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('asks', 'w', 'a', { repoWrite: false });
    const open = engine.openSession.bind(engine), resumed: unknown[] = [];
    engine.openSession = async (input, signal) => {
      resumed.push(input.resumeNativeSessionId);
      if (resumed.length === 3) throw new Error('no such session');
      return open(input, signal);
    };
    for (const how of ['ask', 'ask', 'done'] as const) {
      const run = user.run('w');
      await end('asks', how);
      await run;
      if (how === 'done') break;
      expect(await org.hibernateIdleWorkers(Date.now() + 3_600_000)).toEqual(['goal:a']);
      const { inputId } = store.listUserInputs({ status: 'pending' })[0]!;
      await org.answerUserInput('user:cli', inputId, { inputId, answers: { q: ['west'] } });
    }
    expect(org.waveTracker.evaluateWaveSummary('w')).toMatchObject({ status: 'succeeded' });
    // First a new session, then the same one again, then a refusal and a new one.
    expect(resumed).toEqual([undefined, expect.any(String), resumed[1], undefined]);
    expect(store.listEventsAfter(0).map((e) => e.eventType).filter((type) => type.startsWith('session.'))).toEqual([
      'session.opened', 'session.hibernated', 'session.opened', 'session.hibernated', 'session.resume_fallback', 'session.opened']);
  });
});

it('puts an idle member to sleep by itself', async () => {
  const { user, store, task, end } = workspace(12, ', idleHibernateSec: 1');
  store.createWave({ waveId: 'w', goal: 'g' });
  task('short', 'w', 'a', { repoWrite: false });
  const run = user.run('w');
  await end('short');
  await run;
  await vi.waitFor(() => expect(store.listEventsAfter(0).find((e) => e.eventType === 'session.hibernated')?.payload)
    .toMatchObject({ hostSessionId: 'goal:a' }), { timeout: 5000 });
});

it.each(['ends without a word', 'breaks off'])('keeps the directory and the slot of a turn whose stream %s, also after a restart, until the user confirms its end', async (how) => {
  const { engine, org, restart, store, task, user, started } = workspace(1);
  store.createWave({ waveId: 'w', goal: 'g' });
  task('lost', 'w', 'a');
  task('next', 'w', 'b', { repoWrite: false });
  const start = engine.startTurn.bind(engine);
  engine.startTurn = async function* (hostSessionId, { turnId }) {
    yield { type: 'turn.started', hostSessionId, turnId, timestamp: Date.now() };
    if (how === 'breaks off') throw new Error('the pipe is gone');
  };
  expect(await user.run('w')).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation' });
  engine.startTurn = start;
  const held = (now: typeof org) => {
    expect(now.store.listDirectoryLocks()).toMatchObject([{ taskId: 'lost', status: 'reconciliation_protected' }]);
    expect(now.scheduler.canAcquireSlot('execution')).toBe(false);
  };
  held(org);
  const again = await restart();
  held(again);
  expect(await new UserWorkspace(again).run('w')).toMatchObject({ status: 'awaiting_human' });
  expect(started).toEqual([]);
  await again.reconciliationManager.confirmStopped('user:cli', 'confirm', 'lost');
  expect(again.store.listDirectoryLocks()).toEqual([]);
  expect(again.scheduler.canAcquireSlot('execution')).toBe(true);
});

describe('a goal with a task whose outcome is unknown', () => {
  it('finishes the independent tasks and then asks for the check', async () => {
    const { user, store, task, end, status, started, uncertain } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a', { repoWrite: false });
    for (const id of ['first', 'second']) task(id, 'w', 'b', { repoWrite: false });
    const run = user.run('w');
    await end('lost', 'unknown');
    await uncertain();
    await end('first');
    await end('second');
    expect(await run).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation', exitCode: 2 });
    expect(started).toEqual(['lost', 'first', 'second']);
    expect(status('lost')).toBe('needs_reconciliation');
  });

  it('starts the task again as soon as it is cleared, while a sibling still runs', async () => {
    const { user, store, task, end, runs, uncertain, settle } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a', { repoWrite: false });
    task('long', 'w', 'b', { repoWrite: false });
    const run = user.run('w');
    await end('lost', 'unknown');
    await uncertain();
    await settle();
    // The user asks to continue and joins the run that is already going.
    const again = user.run('w');
    await runs('lost');
    await runs('long');
    await end('lost');
    await end('long');
    expect(await run).toMatchObject({ status: 'succeeded' });
    expect(await again).toMatchObject({ status: 'succeeded' });
  });

  it.each(['directory', 'member'] as const)(
    'only waits for the cancelled execution to stop when reusing a member, sharing a %s', async (shared) => {
    const { org, user, store, task, end, runs, running, status, uncertain, settle, look } = workspace();
    const own = { repoWrite: shared === 'directory' };
    store.createWave({ waveId: 'w', goal: 'g' });
    task('long', 'w', 'd', { repoWrite: false });
    task('lost', 'w', 'a', own);
    const run = user.run('w') as Promise<{ status: string }>;
    await runs('long');
    await end('lost', 'unknown');
    await uncertain();
    task('next', 'w', shared === 'member' ? 'a' : 'b', own);
    org.cancelTask('user:cli', 'cancel', 'lost');
    await look();
    if (shared === 'directory') await runs('next');
    else expect([...running.keys()]).toEqual(['long']);
    const confirmed = performance.now();
    await settle();
    await runs('next');
    expect(performance.now() - confirmed).toBeLessThan(1000);
    await end('next');
    await end('long');
    expect(status('lost')).toBe('cancelled');
    expect((await run).status).toBe('failed');
  });

  it.each(['directory', 'member'] as const)(
    'goes on with the uncertain task in a new revision once the user confirms its stop, and with the next one that needs the same %s', async (shared) => {
    const { user, store, task, end, runs, running, started, uncertain, settle, look } = workspace();
    const own = { repoWrite: shared === 'directory' };
    store.createWave({ waveId: 'w', goal: 'g' });
    task('long', 'w', 'd', { repoWrite: false });
    task('lost', 'w', 'a', own);
    const run = user.run('w') as Promise<{ status: string }>;
    await runs('long');
    await end('lost', 'unknown');
    await uncertain();
    task('next', 'w', shared === 'member' ? 'a' : 'b', own);
    await look();
    if (shared === 'directory') await runs('next');
    else expect([...running.keys()]).toEqual(['long']);
    await settle();
    expect(store.getTask('lost')).toMatchObject({ status: 'ready', revision: 2 });
    await runs('lost');
    if (shared === 'member') {
      // A member runs one turn at a time.
      expect([...running.keys()].sort()).toEqual(['long', 'lost']);
      await end('lost');
    }
    await runs('next');
    if (shared === 'directory') await end('lost');
    await end('next');
    await end('long');
    expect(started.filter((id) => id === 'lost')).toHaveLength(2);
    expect((await run).status).toBe('succeeded');
  });

  it('stops for good when the user cancels it', async () => {
    const { org, user, store, task, end, started, uncertain, settle, look } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('lost', 'w', 'a', { repoWrite: false });
    task('next', 'w', 'a', { repoWrite: false });
    task('other', 'w', 'b', { repoWrite: false });
    const run = user.run('w') as Promise<{ status: string }>;
    await end('lost', 'unknown');
    await uncertain();
    org.cancelWave('user:cli', 'cancel', 'w');
    await end('other');
    expect(await run).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation' });
    // Not even a check brings it back.
    task('later', 'w', 'c', { repoWrite: false });
    await settle();
    expect(store.getTask('lost')?.status).toBe('cancelled');
    await look();
    expect(started).not.toContain('next');
    expect(started).not.toContain('later');
  });
});

it.each(['none','pause','goal pause','cancel','cancel while running','goal cancel'])(
  'holds verified interruptions for Chief and preserves previous pause and cancellation decisions (%s)',async action=>{
    const {org,store,task,runs,end,status,uncertain,started}=workspace();
    const {waveId}=store.createWave({waveId:'automatic',goal:'recover'});
    task('lost',waveId,'a',{repoWrite:false});
    const run=org.runWave(waveId);
    await runs('lost');
    if(action==='cancel while running')org.cancelTask('user:test','cancel','lost');
    await end('lost','unknown');
    await uncertain();
    await run;
    if(action==='cancel')org.cancelTask('user:test','cancel','lost');
    if(action==='goal cancel')org.cancelWave('user:test','cancel',waveId);
    if(action==='pause')org.waitGroupEngine.pauseTask('user:test','pause','lost');
    if(action==='goal pause')org.controlGoal('user:test','pause',{action:'pause',waveId});
    const [intent]=store.listExecutionIntents({status:'needs_reconciliation'});
    expect(await org.reconciliationManager.check(intent!.intentId)).toBe('stopped');
    expect(store.listExecutionIntents({status:'needs_reconciliation'})).toEqual([]);
    expect(status('lost')).toBe(action.includes('cancel')?'cancelled':'paused');
    expect(store.goalControl(waveId).paused).toBe(action==='goal pause');
    expect(!!store.getSetting('stopReview:lost')).toBe(action==='none'||action==='goal pause');
    expect(started).toEqual(['lost']);
  });

it('reports an any-wait blocked by pauses once and keeps the join for the first real answer',async()=>{
  const {org,store,task,started,end}=workspace();
  const {waveId}=store.createWave({goal:'waiting for one'});
  task('owner',waveId,'chief');
  const a=task('left',waveId,'a'), b=task('right',waveId,'b');
  const owner=store.updateTask('owner',{status:'running'});
  const group=org.waitGroupEngine.join(owner,'turn-owner',[a,b]);
  org.waitGroupEngine.markOriginTurnEnded('turn-owner');
  const reports=()=>store.listEventsAfter(0).filter(e=>e.eventType==='wave.control_report' && e.payload.taskId==='owner');
  org.waitGroupEngine.pauseTask('agent:chief','hold-left','left');
  expect(org.waveTracker.evaluateWaveSummary(waveId).status).toBe('running');
  expect(reports()).toHaveLength(0);
  org.waitGroupEngine.pauseTask('user:cli','hold-right','right');
  expect((await org.runWave(waveId)).status).toBe('paused');
  expect((await org.runWave(waveId)).status).toBe('paused');
  expect(reports()).toHaveLength(1);
  expect(reports()[0]?.payload.text).toContain('left、right');
  expect(store.getWaitGroup(group.waitGroupId)?.status).toBe('collecting');
  expect(store.listResumeIntents('queued')).toHaveLength(0);
  expect(started).toHaveLength(0);
  org.waitGroupEngine.unpauseTask('agent:chief','go','left');
  const run=org.runWave(waveId);
  await end('left');
  await end('owner');
  await run;
  expect(started).toEqual(['left','owner']);
  expect(store.getTask('right')?.status).toBe('paused');
  expect(store.getWaitGroup(group.waitGroupId)?.status).toBe('satisfied');
});

it.each(['any','required'] as const)('wakes Chief once for a stalled %s join without offering user pauses',async kind=>{
  const {makeGitWorkspace}=await import('./reliability-fixtures.js');
  const {goalStatus}=await import('../runtime/goal-control.js');
  const {chiefTask}=await import('../runtime/chief-task.js');
  const env=makeGitWorkspace(), {org}=env, {store}=org;
  const chief=store.getPrincipal('chief')!;
  const {waveId}=store.createWave({goal:'review blockers'});
  const create=(taskId:string,assignee:string)=>store.createTask({waveId,taskId,assignee,projectId:'main',title:taskId,acceptanceCriteria:'ok'});
  create('parent','chief');
  const left=create('held',addWorker(org,'left').agentId);
  const right=create('manual',addWorker(org,'right').agentId);
  const owner=store.updateTask('parent',{status:'running'});
  org.waitGroupEngine.join(owner,'turn-owner',[left,right],kind);
  org.waitGroupEngine.markOriginTurnEnded('turn-owner');
  org.waitGroupEngine.pauseTask('agent:chief','hold','held');
  org.waitGroupEngine.pauseTask('user:cli','user','manual');
  expect(goalStatus(org,waveId)[0]).toMatchObject({stalled:true,paused:false,
    pausedTasks:[{taskId:'held',pausedBy:'chief'},{taskId:'manual',pausedBy:'user'}]});
  expect(org.buildWorkspaceSnapshot('tui').tasks.find(t=>t.taskId==='parent')?.goalControl?.stalled).toBe(true);
  const prompts:string[]=[];
  let denied=false;
  env.setTurnHandler(async turn=>{
    prompts.push(turn.prompt);
    try {chiefTask(org,chief,'try-manual',{action:'resume',taskId:'manual'});} catch {denied=true}
    turn.emit({type:'turn.completed',hostSessionId:turn.hostSessionId,turnId:turn.turnId,timestamp:store.now(),finalText:'keep paused'});
  });
  org.reconciliationManager.start();
  await vi.waitFor(()=>expect(prompts).toHaveLength(1));
  org.notifyWaveWakeups();
  await new Promise(resolve=>setImmediate(resolve));
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('[STALLED]');
  expect(prompts[0]).toContain('"taskId":"held"');
  expect(prompts[0]).not.toContain('"taskId":"manual"');
  expect(denied).toBe(true);
  expect(store.listResumeIntents('queued')).toHaveLength(0);
  org.waitGroupEngine.pauseTask('user:cli','take-over','held');
  expect(goalStatus(org,waveId)[0]?.stalled).toBe(false);
});
