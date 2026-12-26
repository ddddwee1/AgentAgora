// The step records of a turn (the tools it ran, the locks it took) fill most of the event log. Two weeks after their
// task has ended they go. The conversation stays, and so does everything of a task that is not over.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ManualClock } from '../clock.js';
import { openWorkspace } from '../index.js';
import { STEP_EVENTS, WorkspaceStateStore } from '../store/state-store.js';
import { git } from './reliability-fixtures.js';

const DAY = 86_400_000, start = Date.parse('2026-12-01T00:00:00.000Z');

function workspace() {
  const clock = new ManualClock(start);
  const store = new WorkspaceStateStore({ workspaceId: 'retention', dbPath: ':memory:', clock });
  onTestFinished(() => store.close());
  store.createWave({ waveId: 'w', goal: 'goal' });
  /** A task with one turn: its steps, a final reply, and a message to its member. */
  const task = (taskId: string, status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'running' | 'paused' = 'succeeded') => {
    store.createTask({ taskId, waveId: 'w', projectId: 'p', title: taskId, assignee: 'p/' + taskId, acceptanceCriteria: 'ok' });
    const attempt = store.createAttempt({ taskId, taskRevision: 1, executorAgentId: 'p/' + taskId, turnId: 'turn-' + taskId });
    const intent = store.createExecutionIntent({ taskId, attemptId: attempt.attemptId, targetDir: '/repo', writeGeneration: 1 });
    const context = { taskId, attemptId: attempt.attemptId, turnId: 'turn-' + taskId, agentId: 'p/' + taskId };
    store.appendEvent('channel.message', { toActor: 'agent:p/' + taskId, text: 'please do ' + taskId, messageId: 'm-' + taskId });
    store.appendEvent('turn.started', context);
    for (let i = 0; i < 3; i++) store.appendEvent('turn.tool_completed', { ...context, toolCallId: 'c' + i, toolName: 'Bash', status: 'completed' });
    store.appendEvent('directory_lock.acquired', { taskId, targetDir: '/repo' });
    store.appendEvent('turn.message_final', { ...context, text: taskId + ' is done' });
    store.appendEvent('turn.terminal', { ...context, terminalType: 'turn.completed', finalText: taskId + ' is done' });
    if (status !== 'running') {
      store.updateAttemptStatus(attempt.attemptId, status === 'succeeded' ? 'succeeded' : status === 'paused' ? 'cancelled' : 'failed', clock.now());
      store.updateExecutionIntent(intent.intentId, { status: 'completed' });
    }
    store.updateTask(taskId, { status });
    return { attempt, intent };
  };
  /** A turn of a member without a task, such as the chief answering the user. */
  const chat = (turnId: string, ended: boolean) => {
    const context = { turnId, agentId: 'chief' };
    store.appendEvent('turn.started', context);
    store.appendEvent('turn.tool_completed', { ...context, toolCallId: 'c', toolName: 'Read', status: 'completed' });
    if (ended) store.appendEvent('turn.terminal', { ...context, terminalType: 'turn.completed', finalText: 'answered' });
  };
  const all = () => store.listEventsRange(0, store.getLatestWorkspaceSeq());
  const steps = (key: string, value: string) => all()
    .filter((event) => (STEP_EVENTS as readonly string[]).includes(event.eventType) && event.payload[key] === value).length;
  const prune = (now: number) => {
    const before = now - 14 * DAY, end = store.lastSeqBefore(before), ended = new Set<string>();
    let removed = 0;
    for (let upTo = end; upTo > 0; upTo -= 4) removed += store.pruneStepWindow(before, Math.max(0, upTo - 4), upTo, ended);
    return removed;
  };
  return { clock, store, task, chat, all, steps, prune };
}

describe('step records', () => {
  it('go two weeks after their task has ended, and the conversation stays', () => {
    const { clock, store, task, chat, all, steps, prune } = workspace();
    task('old');
    task('old-failed', 'failed');
    chat('chat-old', true);
    clock.advance(10 * DAY);
    task('recent');
    clock.advance(1 * DAY);
    const before = all();
    const messages = before.filter((event) => !(STEP_EVENTS as readonly string[]).includes(event.eventType));

    // Ten days after the first tasks ended nothing goes yet.
    expect(prune(clock.now())).toBe(0);
    clock.advance(4 * DAY + 1);
    expect(prune(clock.now())).toBe(2 * 6 + 2);
    expect(steps('taskId', 'old')).toBe(0);
    expect(steps('taskId', 'old-failed')).toBe(0);
    expect(steps('turnId', 'chat-old')).toBe(0);
    expect(steps('taskId', 'recent')).toBe(6);
    // Messages, final replies, the course of tasks: all there, in order.
    expect(all().filter((event) => !(STEP_EVENTS as readonly string[]).includes(event.eventType))).toEqual(messages);
    // Pruning again finds nothing more.
    expect(prune(clock.now())).toBe(0);
    store.appendEvent('task.updated', { taskId: 'recent' });
    expect(store.getLatestWorkspaceSeq()).toBe(before.at(-1)!.workspaceSeq + 1);
  });

  it('stay for as long as anything of their task is not over', () => {
    const { clock, store, task, chat, steps, prune } = workspace();
    task('running', 'running');
    task('paused', 'paused');
    const reconciling = task('reconciling');
    store.updateAttemptStatus(reconciling.attempt.attemptId, 'needs_reconciliation');
    const unsettled = task('unsettled');
    store.updateExecutionIntent(unsettled.intent.intentId, { status: 'needs_reconciliation' });
    task('merging');
    store.createWorktreeOperationIntent({ intentId: 'op', phase: 'executing', operationType: 'merge', worktreeId: 'wt',
      taskId: 'merging', projectId: 'p', targetDir: '/repo', writeGeneration: 1, holderAgentId: 'p/merging' });
    chat('chat-open', false);
    task('done');
    clock.advance(30 * DAY);
    expect(prune(clock.now())).toBe(6);
    expect(steps('taskId', 'done')).toBe(0);
    for (const taskId of ['running', 'paused', 'reconciling', 'unsettled', 'merging']) expect(steps('taskId', taskId)).toBe(6);
    expect(steps('turnId', 'chat-open')).toBe(2);
  });

  it('wait two weeks from the last change of their task', () => {
    const { clock, store, task, steps, prune } = workspace();
    task('reopened', 'failed');
    clock.advance(20 * DAY);
    // A task that was taken up again and ended later keeps its records two weeks from then.
    store.updateTask('reopened', { status: 'succeeded' });
    clock.advance(10 * DAY);
    expect(prune(clock.now())).toBe(0);
    expect(steps('taskId', 'reopened')).toBe(6);
    clock.advance(5 * DAY);
    expect(prune(clock.now())).toBe(6);
  });
});

describe('pruning step records in a workspace', () => {
  it('goes through the whole log while nothing runs, and stops as soon as work starts', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-prune-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'agora.config.yaml'), ['projects:', '  core:', '    rootDir: .'].join('\n') + '\n');
    git(dir, 'init', '-q', '-b', 'dev');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'initial');
    const clock = new ManualClock(start), mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-prune', rootDir: dir, dbPath: join(dir, '.state.sqlite'), clock,
      configFile: join(dir, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(() => org.shutdown());
    const { store } = org;
    store.createWave({ waveId: 'w', goal: 'goal' });
    // More records than one window holds.
    for (let n = 0; n < 3; n++) {
      const taskId = 't' + n;
      store.createTask({ taskId, waveId: 'w', projectId: 'core', title: taskId, assignee: 'core/pm', acceptanceCriteria: 'ok' });
      for (let i = 0; i < 1500; i++) store.appendEvent('turn.tool_completed', { taskId, turnId: 'turn-' + taskId, toolCallId: 'c' + i });
      store.appendEvent('turn.message_final', { taskId, turnId: 'turn-' + taskId, text: 'done' });
      store.updateTask(taskId, { status: 'succeeded' });
    }
    clock.advance(15 * DAY);
    const busy = vi.spyOn(org, 'upgradeBusy', 'get').mockReturnValue(true);
    expect(await org.pruneStepRecords()).toEqual({ removed: 0, done: false });
    busy.mockRestore();
    expect(await org.pruneStepRecords()).toEqual({ removed: 4500, done: true });
    expect(store.listEventsRange(0, store.getLatestWorkspaceSeq()).filter((event) => event.eventType === 'turn.message_final')).toHaveLength(3);
  });
});
