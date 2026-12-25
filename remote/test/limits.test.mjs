import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteSession } from '../../packages/cli/dist/tui/remote.js';
import { RemoteView } from '../../packages/cli/dist/tui/remote-state.js';

const waitFor = async (check) => {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
};

test('deciding, stopping, answering and reading go through while sixteen goals started from the page run', async () => {
  const store = {
    getViewState: () => ({ workspaceId: 'one', orgNodes: [{ agentId: 'chief' }], lastSeq: 1, tasks: [],
      pendingApprovals: [{ approvalId: 'ap-1' }], pendingUserInputs: [] }),
    remoteTranscript: () => ({ lines: [], dividers: [] }),
  };
  const receipts = new Map(), decided = [], actions = [], release = [];
  const client = {
    request: async (method, params) => {
      if (method === 'remote.receipt') {
        if (params.outcome) return receipts.set(params.requestId, params.outcome) && {};
        return receipts.has(params.requestId) ? { claimed: false, outcome: receipts.get(params.requestId) } : { claimed: true };
      }
      if (method === 'workspace.events_page' || method === 'workspace.eventsPage') return { events: [] };
      return {};
    },
    getEventsPage: async () => ({ events: [] }),
    decideApproval: async (params) => { decided.push(params); },
  };
  const host = new RemoteSession(store, client, async (args) => {
    actions.push(args);
    // A goal started from the page keeps its place until it ends.
    if (args[0] === 'auto') await new Promise((resolve) => release.push(resolve));
    return { ok: true };
  }, 'ws://127.0.0.1:9/agent');
  const sent = [];
  Object.assign(host, { socket: { readyState: 1, send: (text) => sent.push(JSON.parse(text)) } });
  host.viewers.set('page', new RemoteView('chief', true));
  const handle = (body, type = 'action') => host.handle('page', type, body);
  const result = (id) => waitFor(() => sent.find((m) => m.type === 'result' && m.body.id === id && m.body.accepted === undefined)?.body);

  const goals = Array.from({ length: 16 }, (_, i) => handle({ id: 'goal-' + i, args: ['auto', 'goal ' + i] }));
  await waitFor(() => actions.length === 16);
  void handle({ id: 'goal-16', args: ['auto', 'one more'] });
  assert.equal((await result('goal-16')).message, '请等待其他操作完成');

  void handle({ id: 'decide', approvalId: 'ap-1', decision: 'deny' });
  assert.equal((await result('decide')).ok, true);
  // A page whose session has no browser name is still recorded as Remote, not as the local terminal.
  assert.deepEqual(decided, [{ workspaceId: 'one', approvalId: 'ap-1', decision: 'deny', operatorId: 'remote' }]);
  for (const [id, line] of [['stop', 'cancel wave-1'], ['answer', 'answer input-1 yes'], ['pause', 'task pause task-1']]) {
    void handle({ id, line });
    assert.equal((await result(id)).ok, true, id);
  }
  assert.deepEqual(actions.slice(16).map((args) => args.slice(0, 2)), [['cancel', 'wave-1'], ['answer', 'input-1'], ['task', 'pause']]);
  void handle({ id: 'older', before: 1 }, 'history');
  await waitFor(() => sent.find((m) => m.type === 'history' && m.body.id === 'older'));

  release.forEach((resolve) => resolve());
  await Promise.all(goals);
  // The places are free again.
  void handle({ id: 'goal-17', args: ['auto', 'after the others'] });
  await waitFor(() => actions.some((args) => args[1] === 'after the others'));
  release.forEach((resolve) => resolve());
});
