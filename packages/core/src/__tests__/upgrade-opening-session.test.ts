// An upgrade begins while a dispatch opens its engine session. The turn does not start, nothing is left held, and the
// goal goes on once the upgrade is over. A coordination turn gives its message back the same way.
import { expect, it, vi } from 'vitest';
import { makeGitWorkspace } from './reliability-fixtures.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const yaml = [
  'runtime:', '  concurrency:', '    execution: 1',
  'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
  '    pm: { adapter: codex-app-server, model: lead, effort: high }',
  '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
].join('\n') + '\n';

it('refuses a turn whose session opened during an upgrade drain, leaks nothing and resumes it after the drain', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  const mock = env.mock;
  let opening = 0;
  const open = mock.openSession.bind(mock);
  mock.openSession = async (...args: Parameters<typeof open>) => {
    opening++;
    await sleep(1000);
    return open(...args);
  };
  const turns: string[] = [];
  env.setTurnHandler(async (turn) => {
    turns.push(turn.hostSessionId);
    const marker = turn.prompt.match(/\[\[agora:done:task-[\w-]+\]\]/g)?.at(-1) ?? '';
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'report\n' + marker, timestamp: Date.now() });
  });
  const wave = store.createWave({ goal: 'analysis' });
  const task = store.createTask({ waveId: wave.waveId, projectId: 'cli', assignee: 'cli/a', title: 'read', acceptanceCriteria: 'ok', repoWrite: false });
  // A message waits in the member's inbox: the dispatch leases it.
  org.sendChannelMessage({ scopeId: 'project:cli', fromActor: 'user:test', body: 'note for the member', toAgentId: 'cli/a' });
  const run = org.runWave(wave.waveId);
  await vi.waitFor(() => expect(opening).toBe(1), { timeout: 5000, interval: 10 });
  org.beginUpgrade();
  const summary = await run;
  const live = store.getTask(task.taskId)!;
  const attempts = store.listAttempts(task.taskId);
  const intents = store.listExecutionIntents({ taskId: task.taskId });
  const report = {
    summary: summary.status, status: live.status, turns: turns.length,
    attempts: attempts.map((a) => a.status), intents: intents.map((i) => [i.status, i.stopEvidence]),
    locks: store.listDirectoryLocks().length, busy: org.upgradeBusy, resumable: org.collectUpgradeWaves(),
    leased: store.listInboxDeliveries?.({ recipientAgentId: 'cli/a' })?.map((d: { status: string }) => d.status),
  };
  expect(report.turns).toBe(0);
  expect(report.status).toBe('ready');
  expect(report.busy).toBe(false);
  expect(report.resumable).toEqual([wave.waveId]);
  // The drain is called off: the goal goes on and the member takes the message.
  org.cancelUpgrade();
  const again = await org.runWave(wave.waveId);
  expect(again.status).toBe('succeeded');
}, 30_000);

it('refuses a coordination turn whose session opened during an upgrade drain and gives its message back', async () => {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  const mock = env.mock;
  let opening = 0;
  const open = mock.openSession.bind(mock);
  mock.openSession = async (...args: Parameters<typeof open>) => {
    opening++;
    await sleep(1000);
    return open(...args);
  };
  const turns: string[] = [];
  env.setTurnHandler(async (turn) => {
    turns.push(turn.hostSessionId);
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, finalText: 'ok', timestamp: Date.now() });
  });
  org.sendChannelMessage({ scopeId: 'project:core', fromActor: 'user:test', body: 'note for the pm', toAgentId: 'core/pm' });
  const turn = org.dispatchCoordinationTurn('core/pm', { prompt: 'coordinate', scope: 'project:core' }).then(() => null, (e) => e);
  await vi.waitFor(() => expect(opening).toBe(1), { timeout: 5000, interval: 10 });
  org.beginUpgrade();
  const error = await turn;
  const report = { error: error?.code, turns: turns.length, busy: org.upgradeBusy,
    deliveries: store.listInboxDeliveries({ recipientAgentId: 'core/pm' }).map((d) => d.status) };
  expect(report).toMatchObject({ error: 'UPGRADING', turns: 0, busy: false });
  expect(report.deliveries).toEqual(['queued']);
}, 30_000);
