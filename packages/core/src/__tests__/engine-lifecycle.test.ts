import {reporting} from './stand-in-engine.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgyAcpAdapter, CodexAppServerAdapter } from '@agora/adapters';
import type { AgoraOrchestratorOptions } from '../orchestrator.js';
import { openWorkspace, UserWorkspace } from '../index.js';
import { addWorker, git } from './reliability-fixtures.js';
import { installAcpEngine, installEngine } from './stand-in-engine.js';

// The real adapter, scheduler and store. Only the model behind the engine process is replaced.
function workspace(options: Partial<AgoraOrchestratorOptions> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-engine-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  writeFileSync(join(root, 'agora.config.yaml'), 'defaults: { worker: { default: { adapter: codex-app-server } } }\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const engine = installEngine(dir);
  const org = openWorkspace({
    workspaceId: 'engine', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile: join(root, 'agora.config.yaml'),
    providers: { 'codex-app-server': reporting(new CodexAppServerAdapter({ command: engine.command })) }, ...options,
  });
  onTestFinished(async () => {
    await org.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const member of ['a', 'b']) addWorker(org, member);
  const user = new UserWorkspace(org);
  const task = (taskId: string, waveId: string, extra = {}) => org.store.createTask({
    taskId, waveId, projectId: 'main', title: taskId, assignee: 'a', acceptanceCriteria: 'ok', ...extra,
  });
  const status = (taskId: string) => org.store.getTask(taskId)!.status;
  /** A goal for member `a` alone, as the user follows it to its end. */
  const assign = (text: string) => {
    const { waveId } = org.store.createWave({ goal: text });
    org.store.createTask({ waveId, projectId: 'main', title: text, assignee: 'a', acceptanceCriteria: text });
    return user.run(waveId) as Promise<Reply>;
  };
  return { dir, root, engine, org, store: org.store, user, task, status, assign };
}
type Reply = { status: string; answer?: string; deliveries?: { status: string; startupError?: string }[] };
// What a test waits for happens in other processes and on timers: on a busy machine it may take seconds.
const patience = { timeout: 15_000 };

describe('engine start', () => {
  it('keeps a cancellation that arrives while the engine is starting', async () => {
    const { engine, org, store, task, status } = workspace();
    // The engine finishes starting only once the cancellation is in, however slowly anything runs.
    engine.plan({ startGate: true });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    const run = org.runWave('w');
    await vi.waitFor(() => expect(engine.starts()).toBe(1), patience);
    expect(status('t')).toBe('running');
    org.cancelWave('user:cli', 'cancel', 'w');
    engine.open();
    await run;
    expect(status('t')).toBe('cancelled');
    expect(store.listAttempts('t').map((attempt) => attempt.status)).toEqual(['cancelled']);
    expect(store.listDirectoryLocks()).toEqual([]);
    await sleep(900);
    expect(engine.turns()).toEqual([]);
    expect(engine.starts()).toBe(1);
  });

  it('pauses between failed starts, shows the reason and stops with an actionable message', async () => {
    // Sixty times faster than the wall clock, so that a minute of pauses passes in about a second.
    const begin = Date.now();
    const { engine, org, assign } = workspace({ clock: { now: () => begin + (Date.now() - begin) * 60 } });
    engine.plan({ failStart: true });
    const reasons = new Set<string>();
    const watch = setInterval(() => {
      for (const { queueReason } of org.buildWorkspaceSnapshot().tasks) if (queueReason) reasons.add(queueReason);
    }, 10);
    onTestFinished(() => clearInterval(watch));
    const reply = await assign('build it');
    expect(reply.status).toBe('failed');
    expect(reply.deliveries![0]!.startupError).toMatch(/Codex 连续 8 次未能启动.*agora doctor/);
    expect(engine.starts()).toBe(8);
    expect([...reasons].join()).toMatch(/Codex 未能启动，稍后自动重试（第 \d\/7 次）/);
  });

  it('does not count a pause of one task against a sibling that is running', async () => {
    const { dir, engine, org, store, task, status } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    // The sibling runs until the test lets it end. It also ends once the test folder is gone.
    const done = join(dir, 'slow-done');
    engine.plan({ run: 'while [ ! -e ' + done + ' ] && [ -d ' + dir + ' ]; do sleep 0.05; done' });
    task('slow', 'w', { assignee: 'b', repoWrite: false });
    const run = org.runWave('w');
    await vi.waitFor(() => expect(engine.turns()).toHaveLength(1), patience);
    engine.plan({ failStart: true });
    task('retried', 'w', { repoWrite: false });
    store.appendEvent('task.created', { taskId: 'retried', waveId: 'w', background: true });
    await vi.waitFor(() => expect(store.listAttempts('retried').length).toBeGreaterThan(1), patience);
    engine.plan({});
    await vi.waitFor(() => expect(engine.turns()).toHaveLength(2), patience);
    expect(status('slow')).toBe('running');
    writeFileSync(done, '');
    await run;
  });
});

describe('engine exit', () => {
  it('lets the Chief answer again after its engine exited, during a turn or while idle', async () => {
    const { engine, user } = workspace();
    let n = 0;
    const say = () => user.submit('user:cli', 'say-' + ++n, { text: 'hello ' + n }) as Promise<Reply>;
    engine.plan({ crash: true });
    expect((await say()).status).toBe('turn.failed');
    engine.plan({ exitAfterTurn: true });
    expect(await say()).toMatchObject({ status: 'turn.completed', answer: 'work done' });
    await sleep(100);
    engine.plan({});
    for (let again = 0; again < 2; again++) expect(await say()).toMatchObject({ status: 'turn.completed', answer: 'work done' });
    // The conversation continues in the same native thread, in one new process each time.
    expect(engine.opened()).toEqual(['thread/start', 'thread/resume', 'thread/resume']);
    expect(engine.starts()).toBe(3);
  });

  it('ends a cancelled task whose engine ignores the interrupt', async () => {
    const { engine, org, store, task, status } = workspace({ cancelGraceMs: 200 });
    engine.plan({ hang: true });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    const run = org.runWave('w');
    await vi.waitFor(() => expect(engine.turns()).toHaveLength(1), patience);
    expect(store.listDirectoryLocks()).toHaveLength(1);
    const [dispatched]=store.listExecutionIntents({status:'dispatched'});
    const group=store.getSetting<{processGroupId:number}>('executionIntentMeta:'+dispatched!.intentId)!.processGroupId;
    expect(group).toBeGreaterThan(1);
    expect(process.kill(-group,0)).toBe(true);
    org.cancelTask('user:cli', 'cancel', 't');
    await run;
    expect(status('t')).toBe('cancelled');
    expect(store.listDirectoryLocks()).toEqual([]);
    expect(store.listExecutionIntents({ taskId: 't' })).toMatchObject([{ status: 'completed', stopEvidence: 'stopped_partial' }]);
    expect(org.isAgentBusy('a')).toBe(false);
    // The member and the directory are free again.
    engine.plan({});
    store.createWave({ waveId: 'next', goal: 'g' });
    task('after', 'next');
    await org.runWave('next');
    expect(status('after')).toBe('succeeded');
  });

  it('ends the commands of a cancelled turn before it releases the directory', async () => {
    const { engine, org, store, task, status, root } = workspace({ cancelGraceMs: 200 });
    const file = (name: string) => join(root, '.git', name);
    // A commit in its hook holds index.lock. Only a commit that is asked to stop removes it.
    writeFileSync(file('hooks/pre-commit'), '#!/bin/sh\necho $$ > .git/hook-pid\nsleep 30\n', { mode: 0o755 });
    engine.plan({ hang: true, run: 'echo more >> agora.config.yaml; exec git -c user.name=t -c user.email=t@example.invalid commit -am work' });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    const run = org.runWave('w');
    const pid = await vi.waitFor(() => {
      const found = Number(readFileSync(file('hook-pid'), 'utf8'));
      expect(found).toBeGreaterThan(1);
      return found;
    }, patience);
    const running = () => { try { return process.kill(pid, 0); } catch { return false; } };
    expect(running()).toBe(true);
    let atRelease: boolean | undefined;
    org.subscribe({ onPersistentEvent: (ev) => { if (ev.eventType === 'directory_lock.released') atRelease ??= running(); } });
    org.cancelTask('user:cli', 'cancel', 't');
    await run;
    expect(status('t')).toBe('cancelled');
    expect(atRelease).toBe(false);
    expect(existsSync(file('index.lock'))).toBe(false);
  }, 30_000);

  it('verifies a crashed native engine and wakes Chief in a new process without repeating the original task', async () => {
    const { engine, org, store, task, status } = workspace();
    engine.plan({ crash: true });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    await org.runWave('w');
    expect(status('t')).toBe('needs_reconciliation');
    expect(store.listDirectoryLocks()).toMatchObject([{ status: 'reconciliation_protected' }]);
    const [lost]=store.listExecutionIntents({status:'needs_reconciliation'});
    const group=store.getSetting<{processGroupId:number}>('executionIntentMeta:'+lost!.intentId)?.processGroupId;
    expect(group).toBeGreaterThan(1);
    engine.plan({});
    org.reconciliationManager.start();
    await vi.waitFor(()=>expect(store.getSetting('stopReview:t')).toMatchObject({state:'notified'}),patience);
    expect(status('t')).toBe('paused');
    expect(store.listAttempts('t')).toHaveLength(1);
    expect(engine.turns().at(-1)).toContain('[STOP_REVIEW]');
    expect(engine.starts()).toBe(2);
    expect(store.getExecutionIntent(lost!.intentId)?.stopEvidence).toBe('stopped_partial');
    expect(store.listDirectoryLocks()).toEqual([]);
  },30_000);
});

describe('a turn that Codex does not finish', () => {
  it.each([
    ['usageLimitExceeded', "You're out of credits. Add credits to continue."],
    ['modelNotFound', 'gone'],
  ])('asks for another model after %s, whatever the message says', async (codexErrorInfo, message) => {
    const { engine, org, assign } = workspace();
    engine.plan({ end: { status: 'failed', error: { codexErrorInfo, message } } });
    const reply = await assign('build it') as Reply & { reason: string };
    expect(reply).toMatchObject({ status: 'awaiting_human', reason: 'model_selection' });
    expect(org.models.holds).toMatchObject([{ agentId: 'a', reason: codexErrorInfo === 'modelNotFound' ? 'unavailable' : 'quota' }]);
  });

  it.each([
    ['failed', 'contextWindowExceeded', 'The input is too large for this model. The request was invalid.', /会话内容超出模型上限/],
    ['failed', 'serverOverloaded', 'The selected model is not available at the moment (429).', /服务繁忙/],
    ['failed', 'unauthorized', 'usage limit unknown', /codex login/],
    ['budgetLimited', undefined, undefined, /执行失败/],
  ])('says what happened instead of blaming the model (%s %s)', async (status, codexErrorInfo, message, shown) => {
    const { engine, org, assign } = workspace();
    engine.plan({ end: { status, ...(codexErrorInfo && { error: { codexErrorInfo, message } }) } });
    const reply = await assign('build it') as Reply & { deliveries: { turnError?: string }[] };
    expect(reply.status).toBe('failed');
    expect(reply.deliveries[0]!.turnError).toMatch(shown);
    expect(org.models.holds).toEqual([]);
  });

  it('does not read a reason into the error output of an engine that crashed at start', async () => {
    const begin = Date.now();
    const { engine, org, assign } = workspace({ clock: { now: () => begin + (Date.now() - begin) * 60 } });
    // Two starts crash, the third works: however slowly the retries come, never all eight in a row.
    engine.plan({ failStart: 'WARN codex_core::client: refreshing rate_limits snapshot\npanicked at src/main.rs: address in use\n', failStarts: 2 });
    const reply = await assign('build it');
    expect(reply.status).toBe('succeeded');
    expect(engine.starts()).toBe(3);
    expect(org.models.holds).toEqual([]);
  });
});

it('keeps what AGY had written when its quota ends in the middle of a reply, and asks for another model', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-quota-')));
  vi.stubEnv('HOME', dir);
  const engine = installAcpEngine(dir);
  engine.plan({ text: ['先看一下', '构建。\n\n⚠️ Individual quota reached. Please upgrade your ', 'subscription to increase your limits. Resets in 5h34m36s.'] });
  writeFileSync(join(dir, 'agora.config.yaml'), 'chief: { adapter: agy-acp }\n');
  const org = openWorkspace({ workspaceId: 'quota', rootDir: dir, dbPath: join(dir, 'state.sqlite'), configFile: join(dir, 'agora.config.yaml'),
    providers: { 'agy-acp': reporting(new AgyAcpAdapter({ command: engine.command })) } });
  onTestFinished(async () => { await org.shutdown(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const reply = await new UserWorkspace(org).submit('user:cli', 'go', { text: 'why does it fail?' });
  expect(reply).toMatchObject({ status: 'turn.failed', exitCode: 2, modelRequests: [{ agentId: 'chief', reason: 'quota' }] });
  expect(org.models.holds).toMatchObject([{ agentId: 'chief', reason: 'quota' }]);
  const written = org.store.listEventsAfter(0).filter((event) => event.eventType === 'turn.message_final').map((event) => (event.payload as { text: string }).text);
  expect(written).toEqual(['先看一下构建。']);
});

it('hands work that Codex refuses to AGY, in the same task and with the same files', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-refusal-')));
  vi.stubEnv('HOME', dir);
  const root = join(dir, 'repo');
  mkdirSync(root);
  writeFileSync(join(root, 'agora.config.yaml'), 'defaults: { worker: { default: { adapter: codex-app-server } } }\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const codex = installEngine(dir), agy = installAcpEngine(dir);
  codex.plan({ end: { status: 'failed', error: { codexErrorInfo: 'cyberPolicy', message: 'sensitive details' } } });
  agy.plan({ text: 'finished by the other engine' });
  const org = openWorkspace({ workspaceId: 'refusal', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile: join(root, 'agora.config.yaml'),
    providers: { 'codex-app-server': reporting(new CodexAppServerAdapter({ command: codex.command })), 'agy-acp': reporting(new AgyAcpAdapter({ command: agy.command })) } });
  onTestFinished(async () => { await org.shutdown(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  addWorker(org, 'a');
  const { waveId } = org.store.createWave({ goal: 'check the parser' });
  org.store.createTask({ waveId, projectId: 'main', title: 'check the parser', assignee: 'a', acceptanceCriteria: 'check the parser' });
  const reply = await new UserWorkspace(org).run(waveId);
  expect(reply).toMatchObject({ status: 'succeeded', deliveries: [{ status: 'succeeded' }] });
  // The member keeps the engine that finished the work.
  expect(org.models.list().find((m) => m.agentId === 'a')).toMatchObject({ engineKind: 'agy-acp', model: 'gemini-4-neon-xhigh' });
  const [task] = org.store.listTasks({ waveId });
  expect(org.store.listAttempts(task!.taskId).map((attempt) => attempt.status)).toEqual(['failed', 'succeeded']);
  expect(codex.turns()).toHaveLength(1);
  expect(org.store.listDirectoryLocks()).toEqual([]);
  expect(JSON.stringify(org.store.listEventsAfter(0))).not.toContain('sensitive details');
});

it('keeps the indentation of pasted code, also behind the name of a member', async () => {
  const { user, store } = workspace();
  const code = '    if a:\n        return b';
  for (const [i, text] of ['\n' + code + '\n', '@chief ' + code, '@chief\n' + code].entries())
    await user.submit('user:cli', 'c' + i, { text });
  expect(store.listChannelMessages('root', 20).filter((m) => m.fromActor === 'user:cli').map((m) => m.body)).toEqual([code, code, code]);
});
