// The Daemon stops while a dispatch opens its engine session, and the engine takes longer to start than a stop waits
// for a turn. The turn does not start, and the session is closed as soon as it opens.
import { expect, it, vi } from 'vitest';
import { makeGitWorkspace } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:', '  concurrency:', '    execution: 1',
  'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('closes a session that opens while the Daemon stops, also when the engine starts slower than the wait for turns', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  org.turnWaitOnStop = 1000;
  const mock = env.mock;
  let opening = false;
  const open = mock.openSession.bind(mock);
  // The engine takes 2.5 s to start.
  mock.openSession = async (...args: Parameters<typeof open>) => {
    opening = true;
    await sleep(2500);
    return open(...args);
  };
  const closed: string[] = [];
  const close = mock.closeSession.bind(mock);
  mock.closeSession = async (id: string) => { closed.push(id); return close(id); };
  const turns: string[] = [];
  env.setTurnHandler(async (turn) => {
    turns.push(turn.turnId);
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'report', timestamp: Date.now() });
  });
  const storeClose = org.store.close.bind(org.store);
  let storeClosed = false;
  org.store.close = () => { if (!storeClosed) { storeClosed = true; storeClose(); } };
  const wave = store.createWave({ goal: 'analysis' });
  store.createTask({ waveId: wave.waveId, projectId: 'cli', assignee: 'cli/a', title: 'read', acceptanceCriteria: 'ok', repoWrite: false });
  void org.runWave(wave.waveId).catch(() => undefined);
  await vi.waitFor(() => expect(opening).toBe(true), { timeout: 5000, interval: 10 });
  await org.shutdown();
  await sleep(500);
  const report = { turns: turns.length, closed, stillBound: [...(org as unknown as { sessions: { boundSessions: Map<string, unknown> } }).sessions.boundSessions.keys()] };
  expect(report.turns).toBe(0);
  expect(report.closed).toContain(org.workspaceId + ':cli/a');
}, 30_000);
