// The Daemon stops while a dispatch is still opening its engine session (an engine takes a moment to start). The turn
// does not start: the task waits for the next start, nothing needs a person to reconcile it, and the session is closed.
import { expect, it, vi } from 'vitest';
import { makeGitWorkspace } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:', '  concurrency:', '    execution: 1',
  'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('starts no turn once shutdown has begun, closes the session that opened meanwhile, and leaves nothing to reconcile', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  const mock = env.mock;
  let opening = false;
  const open = mock.openSession.bind(mock);
  // The engine takes 1.5 s to start, as a real one may.
  mock.openSession = async (...args: Parameters<typeof open>) => {
    opening = true;
    await sleep(1500);
    return open(...args);
  };
  const closed: string[] = [];
  const close = mock.closeSession.bind(mock);
  mock.closeSession = async (id: string) => { closed.push(id); return close(id); };
  const turns: string[] = [];
  env.setTurnHandler(async (turn) => {
    turns.push(turn.turnId);
    await sleep(200);
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'report', timestamp: Date.now() });
  });
  // The store closes once; the fixture closes the workspace again on restart.
  const storeClose = org.store.close.bind(org.store);
  let storeClosed = false;
  org.store.close = () => { if (!storeClosed) { storeClosed = true; storeClose(); } };
  const wave = store.createWave({ goal: 'analysis' });
  const task = store.createTask({ waveId: wave.waveId, projectId: 'cli', assignee: 'cli/a', title: 'read', acceptanceCriteria: 'ok', repoWrite: false });
  void org.runWave(wave.waveId).catch(() => undefined);
  await vi.waitFor(() => expect(opening).toBe(true), { timeout: 5000, interval: 10 });
  // SIGTERM while the engine starts.
  await org.shutdown();
  await sleep(500);
  expect(turns).toEqual([]);
  expect(closed).toContain(org.workspaceId + ':cli/a');
  const again = await env.restart();
  expect(again.store.getTask(task.taskId)!.status).toBe('ready');
  expect(again.waveTracker.evaluateWaveSummary(wave.waveId).pendingReconciliations).toEqual([]);
}, 30_000);
