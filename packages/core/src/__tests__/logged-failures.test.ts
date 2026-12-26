// Failures that must not stop the work, but must not go unseen either, reach the log.
import { setLogSink } from '@agora/protocol';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { closeFailed } from '../orchestrator.js';
import { WorkspaceStateStore } from '../store/state-store.js';

function capture() {
  const lines: string[] = [];
  setLogSink((line) => lines.push(line));
  return lines;
}

afterEach(() => setLogSink(undefined));

describe('logged failures', () => {
  it('include a receiver of events that fails, while the event stays', () => {
    const lines = capture();
    const store = new WorkspaceStateStore({ workspaceId: 'log', dbPath: ':memory:', onEventCommitted: () => { throw new Error('boom'); } });
    onTestFinished(() => store.close());
    store.appendEvent('wave.created', { waveId: 'w' });
    store.transaction(() => store.appendEvent('wave.created', { waveId: 'v' }));
    store.transaction(() => store.onAfterCommit(() => { throw new Error('late'); }));
    expect(store.listEventsAfter(0).map((event) => event.payload.waveId)).toEqual(['w', 'v']);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/ ERROR \[store\] 事件的接收方处理失败 · boom$/);
    expect(lines[2]).toMatch(/ ERROR \[store\] 提交之后的步骤失败 · late$/);
  });

  it('tell a member that is still busy from a session that would not close', () => {
    const lines = capture();
    closeFailed(new Error('成员仍在执行 core/a'));
    closeFailed(new Error('socket closed'));
    expect(lines[0]).toMatch(/ INFO \[session\] 没能关闭已停用成员的会话 · 成员仍在执行 core\/a$/);
    expect(lines[1]).toMatch(/ WARN \[session\] 没能关闭已停用成员的会话 · socket closed$/);
  });
});
