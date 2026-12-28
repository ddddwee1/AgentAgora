import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AgyAcpAdapter, CodexAppServerAdapter } from '@agora/adapters';
import type { AgoraOrchestratorOptions } from '../orchestrator.js';
import { openWorkspace, UserWorkspace } from '../index.js';
import { allowedChecks, runCheck } from '../runtime/checks.js';
import { collaborate } from '../runtime/collaborate.js';
import { git } from './reliability-fixtures.js';
import { installAcpEngine, installEngine } from './stand-in-engine.js';

// The real adapter, scheduler and store. Only the model behind the engine process is replaced.
function workspace(options: Partial<AgoraOrchestratorOptions> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-engine-')));
  const root = join(dir, 'repo');
  mkdirSync(root);
  writeFileSync(join(root, 'agora.config.yaml'), [
    'projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }',
    '    workers:', '      a: { adapter: codex-app-server }', '      b: { adapter: codex-app-server }',
  ].join('\n') + '\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const engine = installEngine(dir);
  const org = openWorkspace({
    workspaceId: 'engine', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile: join(root, 'agora.config.yaml'),
    providers: { 'codex-app-server': new CodexAppServerAdapter({ command: engine.command }) }, ...options,
  });
  onTestFinished(async () => {
    await org.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const user = new UserWorkspace(org);
  const task = (taskId: string, waveId: string, extra = {}) => org.store.createTask({
    taskId, waveId, projectId: 'core', title: taskId, assignee: 'core/a', acceptanceCriteria: 'ok', ...extra,
  });
  const status = (taskId: string) => org.store.getTask(taskId)!.status;
  return { dir, root, engine, org, store: org.store, user, task, status };
}
type Reply = { status: string; answer?: string; deliveries?: { status: string; startupError?: string }[] };
// What a test waits for happens in other processes and on timers: on a busy machine it may take seconds.
const patience = { timeout: 15_000 };

describe('engine start', () => {
  it.each(['task', 'wave'] as const)('keeps a %s cancellation that arrives while the engine is starting', async (kind) => {
    const { engine, org, store, task, status } = workspace();
    // The engine finishes starting only once the cancellation is in, however slowly anything runs.
    engine.plan({ startGate: true });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    const run = org.runWave('w');
    await vi.waitFor(() => expect(engine.starts()).toBe(1), patience);
    expect(status('t')).toBe('running');
    if (kind === 'task') org.cancelTask('user:cli', 'cancel', 't');
    else org.cancelWave('user:cli', 'cancel', 'w');
    engine.open();
    await run;
    expect(status('t')).toBe('cancelled');
    expect(store.listAttempts('t').map((attempt) => attempt.status)).toEqual(['cancelled']);
    expect(store.listDirectoryLocks()).toEqual([]);
    await sleep(900);
    expect(engine.turns()).toEqual([]);
    expect(engine.starts()).toBe(1);
  });

  it('releases optional advice whose engine is still starting without stalling the process', async () => {
    const { engine, org, store, task, status } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    task('owner', 'w', { repoWrite: false });
    let advice = '';
    org.subscribe({ onPersistentEvent: (event) => {
      if (event.eventType !== 'turn.started' || advice) return;
      // The colleague is still starting when the owner finishes.
      engine.plan({ startMs: 1500 });
      queueMicrotask(() => {
        const reply = collaborate(org, store.getPrincipal('core/a')!, 'ask', {
          action: 'ask', agent: 'core/b', text: 'any thoughts?', required: false, wait: false,
        }) as { taskIds: string[] };
        advice = reply.taskIds[0]!;
      });
    } });
    let beats = 0;
    const heart = setInterval(() => { beats++; }, 20);
    onTestFinished(() => clearInterval(heart));
    const summary = await org.runWave('w');
    expect(status('owner')).toBe('succeeded');
    expect(status(advice)).toBe('cancelled');
    expect(summary.status).toBe('succeeded');
    expect(beats).toBeGreaterThan(5);
  });

  it('pauses between failed starts, shows the reason and stops with an actionable message', async () => {
    // Sixty times faster than the wall clock, so that a minute of pauses passes in about a second.
    const begin = Date.now();
    const { engine, org, user } = workspace({ clock: { now: () => begin + (Date.now() - begin) * 60 } });
    engine.plan({ failStart: true });
    const reasons = new Set<string>();
    const watch = setInterval(() => {
      for (const { queueReason } of org.buildWorkspaceSnapshot().tasks) if (queueReason) reasons.add(queueReason);
    }, 10);
    onTestFinished(() => clearInterval(watch));
    const reply = await user.submit('user:cli', 'go', { text: 'build it', projectId: 'core', worker: 'a' }) as Reply;
    expect(reply.status).toBe('failed');
    expect(reply.deliveries![0]!.startupError).toMatch(/Codex 连续 8 次未能启动.*agora doctor/);
    expect(engine.starts()).toBe(8);
    expect([...reasons].join()).toMatch(/Codex 未能启动，稍后自动重试（第 \d\/7 次）/);
  });

  it('continues by itself once a missing engine command is back', async () => {
    const { engine, store, user } = workspace();
    renameSync(engine.command, engine.command + '.away');
    const run = user.submit('user:cli', 'go', { text: 'build it', projectId: 'core', worker: 'a' }) as Promise<Reply>;
    await vi.waitFor(() => expect(store.listTasks()[0] && store.listAttempts(store.listTasks()[0]!.taskId).length).toBeGreaterThan(1), patience);
    renameSync(engine.command + '.away', engine.command);
    expect((await run).status).toBe('succeeded');
    expect(engine.turns()).toHaveLength(1);
  });

  it('does not count a pause of one task against a sibling that is running', async () => {
    const { dir, engine, org, store, task, status } = workspace();
    store.createWave({ waveId: 'w', goal: 'g' });
    // The sibling runs until the test lets it end. It also ends once the test folder is gone.
    const done = join(dir, 'slow-done');
    engine.plan({ run: 'while [ ! -e ' + done + ' ] && [ -d ' + dir + ' ]; do sleep 0.05; done' });
    task('slow', 'w', { assignee: 'core/b', repoWrite: false });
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
  it.each(['while idle', 'during a turn'])('lets the Chief answer again after its engine exited %s', async (when) => {
    const { engine, user } = workspace();
    let n = 0;
    const say = () => user.submit('user:cli', 'say-' + ++n, { text: 'hello ' + n }) as Promise<Reply>;
    engine.plan(when === 'while idle' ? { exitAfterTurn: true } : { crash: true });
    const first = await say();
    expect(first.status).toBe(when === 'while idle' ? 'turn.completed' : 'turn.failed');
    await sleep(100);
    engine.plan({});
    for (let again = 0; again < 2; again++) expect(await say()).toMatchObject({ status: 'turn.completed', answer: 'work done' });
    // The conversation continues in the same native thread, in one new process.
    expect(engine.opened()).toEqual(['thread/start', 'thread/resume']);
    expect(engine.starts()).toBe(2);
  });

  it.each(['task', 'wave'] as const)('ends a cancelled %s whose engine ignores the interrupt', async (kind) => {
    const { engine, org, store, task, status } = workspace({ cancelGraceMs: 200 });
    engine.plan({ hang: true });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    const run = org.runWave('w');
    await vi.waitFor(() => expect(engine.turns()).toHaveLength(1), patience);
    expect(store.listDirectoryLocks()).toHaveLength(1);
    if (kind === 'task') org.cancelTask('user:cli', 'cancel', 't');
    else org.cancelWave('user:cli', 'cancel', 'w');
    await run;
    expect(status('t')).toBe('cancelled');
    expect(store.listDirectoryLocks()).toEqual([]);
    expect(store.listExecutionIntents({ taskId: 't' })).toMatchObject([{ status: 'completed', stopEvidence: 'stopped_partial' }]);
    expect(org.isAgentBusy('core/a')).toBe(false);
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

  it('still asks for a check when an engine disappears without a cancellation', async () => {
    const { engine, org, store, task, status } = workspace();
    engine.plan({ crash: true });
    store.createWave({ waveId: 'w', goal: 'g' });
    task('t', 'w');
    await org.runWave('w');
    expect(status('t')).toBe('needs_reconciliation');
    expect(store.listDirectoryLocks()).toMatchObject([{ status: 'reconciliation_protected' }]);
  });
});

it('returns the result of a check whose script leaves a process behind, and ends that process', async () => {
  const { org, root } = workspace();
  mkdirSync(join(root, '.agora', 'checks'), { recursive: true });
  writeFileSync(join(root, '.agora', 'checks', 'smoke.sh'), 'sleep 30 &\necho "left $!"\n');
  org.store.setSetting('local.checks', allowedChecks(root, true));
  const { ok, output } = await runCheck(org.store, root, 'wave', 'smoke.sh', new AbortController().signal, true);
  expect(ok).toBe(true);
  const pid = Number(/left (\d+)/.exec(output)![1]);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/), patience);
}, 30_000);

describe('a turn that Codex does not finish', () => {
  it.each([
    ['usageLimitExceeded', "You're out of credits. Add credits to continue."],
    ['modelNotFound', 'gone'],
  ])('asks for another model after %s, whatever the message says', async (codexErrorInfo, message) => {
    const { engine, org, user } = workspace();
    engine.plan({ end: { status: 'failed', error: { codexErrorInfo, message } } });
    const reply = await user.submit('user:cli', 'go', { text: 'build it', projectId: 'core', worker: 'a' }) as Reply & { reason: string };
    expect(reply).toMatchObject({ status: 'awaiting_human', reason: 'model_selection' });
    expect(org.models.holds).toMatchObject([{ agentId: 'core/a', reason: codexErrorInfo === 'modelNotFound' ? 'unavailable' : 'quota' }]);
  });

  it.each([
    ['failed', 'contextWindowExceeded', 'The input is too large for this model. The request was invalid.', /会话内容超出模型上限/],
    ['failed', 'serverOverloaded', 'The selected model is not available at the moment (429).', /服务繁忙/],
    ['failed', 'unauthorized', 'usage limit unknown', /codex login/],
    ['budgetLimited', undefined, undefined, /执行失败/],
  ])('says what happened instead of blaming the model (%s %s)', async (status, codexErrorInfo, message, shown) => {
    const { engine, org, user } = workspace();
    engine.plan({ end: { status, ...(codexErrorInfo && { error: { codexErrorInfo, message } }) } });
    const reply = await user.submit('user:cli', 'go', { text: 'build it', projectId: 'core', worker: 'a' }) as Reply & { deliveries: { turnError?: string }[] };
    expect(reply.status).toBe('failed');
    expect(reply.deliveries[0]!.turnError).toMatch(shown);
    expect(org.models.holds).toEqual([]);
  });

  it('does not read a reason into the error output of an engine that crashed at start', async () => {
    const begin = Date.now();
    const { engine, org, user } = workspace({ clock: { now: () => begin + (Date.now() - begin) * 60 } });
    // Two starts crash, the third works: however slowly the retries come, never all eight in a row.
    engine.plan({ failStart: 'WARN codex_core::client: refreshing rate_limits snapshot\npanicked at src/main.rs: address in use\n', failStarts: 2 });
    const reply = await user.submit('user:cli', 'go', { text: 'build it', projectId: 'core', worker: 'a' }) as Reply;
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
    providers: { 'agy-acp': new AgyAcpAdapter({ command: engine.command }) } });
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
  writeFileSync(join(root, 'agora.config.yaml'), ['projects:', '  core:', '    rootDir: .', '    workers:', '      a: { adapter: codex-app-server }'].join('\n') + '\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const codex = installEngine(dir), agy = installAcpEngine(dir);
  codex.plan({ end: { status: 'failed', error: { codexErrorInfo: 'cyberPolicy', message: 'sensitive details' } } });
  agy.plan({ text: 'finished by the other engine' });
  const org = openWorkspace({ workspaceId: 'refusal', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile: join(root, 'agora.config.yaml'),
    providers: { 'codex-app-server': new CodexAppServerAdapter({ command: codex.command }), 'agy-acp': new AgyAcpAdapter({ command: agy.command }) } });
  onTestFinished(async () => { await org.shutdown(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  const reply = await new UserWorkspace(org).submit('user:cli', 'go', { text: 'check the parser', projectId: 'core', worker: 'a' });
  expect(reply).toMatchObject({ status: 'succeeded', deliveries: [{ status: 'succeeded',
    engineSwitch: { from: expect.stringContaining('codex-app-server/'), to: 'agy-acp/gemini-4-neon-xhigh' } }] });
  const [task] = org.store.listTasks();
  expect(org.store.listAttempts(task!.taskId).map((attempt) => attempt.status)).toEqual(['failed', 'succeeded']);
  expect(codex.turns()).toHaveLength(1);
  expect(org.store.listDirectoryLocks()).toEqual([]);
  expect(JSON.stringify(org.store.listEventsAfter(0))).not.toContain('sensitive details');
});

it('keeps the indentation of pasted code, also behind the name of a member', async () => {
  const { user, store } = workspace();
  const code = '    if a:\n        return b';
  for (const [i, text] of ['\n' + code + '\n', '@core/a ' + code, '@core/a\n' + code].entries())
    await user.submit('user:cli', 'c' + i, { text, ...(i === 0 && { projectId: 'core' }) });
  expect(store.listWaves().map((wave) => wave.goal)).toEqual([code, code, code]);
});
