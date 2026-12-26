// Pruning the step records of old tasks leaves what the terminal and the web page read back: history pages, which are
// ranges of sequence numbers, and the final replies of turns.
import { ManualClock, STEP_EVENTS, WorkspaceStateStore } from '@agora/core';
import type { PersistentWorkspaceEvent } from '@agora/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { conversationPage, remoteHistory } from '../tui/history.js';

const DAY = 86_400_000;

describe('history after old step records went', () => {
  it('reads the same pages and final replies', () => {
    const clock = new ManualClock(Date.parse('2026-12-01T00:00:00.000Z'));
    const store = new WorkspaceStateStore({ workspaceId: 'history', dbPath: ':memory:', clock });
    onTestFinished(() => store.close());
    store.createWave({ waveId: 'w', goal: 'goal' });
    for (const id of ['a', 'b', 'c']) {
      store.createTask({ taskId: id, waveId: 'w', projectId: 'p', title: id, assignee: 'p/' + id, acceptanceCriteria: 'ok' });
      const attempt = store.createAttempt({ taskId: id, taskRevision: 1, executorAgentId: 'p/' + id, turnId: 'turn-' + id });
      const context = { taskId: id, attemptId: attempt.attemptId, turnId: 'turn-' + id, agentId: 'p/' + id };
      store.appendEvent('channel.message', { toActor: 'agent:p/' + id, text: 'please do ' + id, messageId: 'm-' + id });
      store.appendEvent('turn.started', context);
      for (let i = 0; i < 5; i++) store.appendEvent('turn.tool_completed', { ...context, toolCallId: 'c' + i, toolName: 'Bash', status: 'completed' });
      store.appendEvent('turn.message_final', { ...context, text: id + ': half way' });
      for (let i = 5; i < 9; i++) store.appendEvent('turn.tool_completed', { ...context, toolCallId: 'c' + i, toolName: 'Edit', status: 'completed' });
      store.appendEvent('turn.terminal', { ...context, terminalType: 'turn.completed', finalText: id + ' is done' });
      store.appendEvent('turn.started', { turnId: 'chat-' + id, agentId: 'chief' });
      store.appendEvent('turn.tool_completed', { turnId: 'chat-' + id, agentId: 'chief', toolCallId: 'c', toolName: 'Read', status: 'completed' });
      store.appendEvent('turn.terminal', { turnId: 'chat-' + id, agentId: 'chief', terminalType: 'turn.completed', finalText: 'answered ' + id });
      store.updateAttemptStatus(attempt.attemptId, 'succeeded', clock.now());
      store.updateTask(id, { status: 'succeeded' });
      clock.advance(DAY);
    }
    const all = () => store.listEventsRange(0, store.getLatestWorkspaceSeq());
    const agents = ['p/a', 'p/b', 'p/c', 'chief'];
    const finals = (events: readonly PersistentWorkspaceEvent[]) =>
      events.filter((event) => event.eventType === 'turn.message_final' || event.eventType === 'turn.terminal');
    const before = all(), latest = store.getLatestWorkspaceSeq();
    const windows: [number, number][] = [];
    for (let upTo = latest; upTo > 0; upTo -= 10) windows.push([Math.max(0, upTo - 10), upTo]);
    const within = (events: readonly PersistentWorkspaceEvent[], [after, upTo]: [number, number]) =>
      events.filter((event) => event.workspaceSeq > after && event.workspaceSeq <= upTo);

    clock.advance(30 * DAY);
    const cutoff = clock.now() - 14 * DAY;
    expect(store.pruneStepWindow(cutoff, 0, store.lastSeqBefore(cutoff), new Set())).toBe(3 * 10 + 3 * 2);
    const after = all();
    expect(after.some((event) => (STEP_EVENTS as readonly string[]).includes(event.eventType))).toBe(false);

    for (const agent of agents) {
      expect(conversationPage(agent, after)).toEqual(conversationPage(agent, before));
      expect(conversationPage(agent, before).length).toBeGreaterThan(0);
      for (const window of windows) {
        const page = store.listEventsPage(window[0], window[1], 100).events;
        expect(conversationPage(agent, page)).toEqual(conversationPage(agent, within(before, window)));
        expect(remoteHistory(agent, page, window[0])).toEqual(remoteHistory(agent, within(before, window), window[0]));
      }
    }
    expect(finals(after)).toEqual(finals(before));
  });
});
