// The Daemon stops, or an upgrade begins, while work is under way: no turn starts any more, nothing stays held, and
// nothing is left for a person to reconcile.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { completionLine } from '../runtime/turn-stream.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';
import { slowGit } from './slow-git.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A workspace with one execution slot, whose engine takes `opens` ms to open a session, as a real one may. */
function workspace(opens = 0) {
  const env = makeGitWorkspace({ yaml: 'runtime: { concurrency: { execution: 1 } }\n' });
  const seen = { opening: 0, closed: [] as string[], turns: [] as string[] };
  const { mock, org } = env, open = mock.openSession.bind(mock), close = mock.closeSession.bind(mock);
  mock.openSession = async (...args: Parameters<typeof open>) => { seen.opening++; await sleep(opens); return open(...args); };
  mock.closeSession = async (id: string) => { seen.closed.push(id); return close(id); };
  env.setTurnHandler(async (turn) => {
    const agent = turn.hostSessionId.split(':')[1]!;
    seen.turns.push(agent);
    // A long turn that only a cancel ends.
    if (agent === 'long') { while (!turn.isCancelled()) await sleep(20); return; }
    const taskId = env.org.getActiveExecutionContextForAgent(agent)?.taskId;
    turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
      finalText: 'report' + (taskId ? '\n' + completionLine(taskId) : ''), timestamp: Date.now() });
  });
  addWorker(org, 'a');
  // The fixture stops the workspace once more at the end. The store closes once.
  const closeStore = org.store.close.bind(org.store);
  let open_ = true;
  org.store.close = () => { if (open_) { open_ = false; closeStore(); } };
  const goal = (assignee: string) => {
    const { waveId } = org.store.createWave({ goal: 'analysis of ' + assignee });
    const { taskId } = org.store.createTask({ waveId, projectId: 'main', assignee, title: 'read', acceptanceCriteria: 'ok', repoWrite: false });
    return { waveId, taskId };
  };
  return { env, org, seen, goal };
}

it('starts no turn while it waits for a commit, which goes through, and leaves nothing to reconcile', async () => {
  const { env, org, seen, goal } = workspace();
  addWorker(org, 'long');
  // One goal holds the only slot with a long turn. The task of the other waits for it.
  const first = goal('long'), second = goal('a');
  void org.runWave(first.waveId).catch(() => undefined);
  await vi.waitFor(() => expect(seen.turns).toEqual(['long']), { timeout: 5000 });
  void org.runWave(second.waveId).catch(() => undefined);
  const started = join(env.dir, 'commit-started');
  slowGit(env.root, { before: ['touch ' + JSON.stringify(started), 'sleep 1.5'] });
  writeFileSync(join(env.root, 'feature.txt'), 'from the user\n');
  const committing = org.git.commit(['feature.txt'], 'feature', 'user:cli').catch((error: unknown) => error);
  await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000, interval: 10 });
  expect(org.store.getTask(second.taskId)!.status).toBe('ready');
  await org.shutdown();
  expect(await committing).toMatchObject({ files: ['feature.txt'] });
  await sleep(300);
  expect(seen.turns).toEqual(['long']);
  const again = await env.restart();
  expect(again.store.getTask(second.taskId)!.status).toBe('ready');
  for (const { waveId } of [first, second]) expect(again.waveTracker.evaluateWaveSummary(waveId).pendingReconciliations).toEqual([]);
});

it.each([['faster', 500, 60_000], ['slower', 1000, 300]])('starts no turn whose session opens while it stops, %s than the wait for turns, and closes that session',
  async (_, opens, wait) => {
    const { env, org, seen, goal } = workspace(opens);
    org.turnWaitOnStop = wait;
    const { waveId, taskId } = goal('a');
    void org.runWave(waveId).catch(() => undefined);
    await vi.waitFor(() => expect(seen.opening).toBe(1), { timeout: 5000, interval: 10 });
    await org.shutdown();
    // The Daemon exits next: an engine still open then would be left behind.
    expect(seen.closed).toContain(org.workspaceId + ':a');
    expect(seen.turns).toEqual([]);
    const again = await env.restart();
    expect(again.store.getTask(taskId)!.status).toBe('ready');
    expect(again.waveTracker.evaluateWaveSummary(waveId).pendingReconciliations).toEqual([]);
  });

it('starts no turn whose session opens while an upgrade waits, and the goal goes on once the upgrade is called off', async () => {
  const { org, seen, goal } = workspace(300), { waveId, taskId } = goal('a');
  // A message waits in the member's inbox: the dispatch takes it.
  org.sendChannelMessage({ scopeId: 'project:main', fromActor: 'user:test', body: 'note for the member', toAgentId: 'a' });
  const run = org.runWave(waveId);
  await vi.waitFor(() => expect(seen.opening).toBe(1), { timeout: 5000, interval: 10 });
  org.beginUpgrade();
  await run;
  expect({ turns: seen.turns, status: org.store.getTask(taskId)!.status, locks: org.store.listDirectoryLocks(), busy: org.upgradeBusy,
    resumable: org.collectUpgradeWaves() }).toEqual({ turns: [], status: 'ready', locks: [], busy: false, resumable: [waveId] });
  org.cancelUpgrade();
  expect((await org.runWave(waveId)).status).toBe('succeeded');
});

it('gives the message of a coordination turn back when an upgrade begins before its session is open', async () => {
  const { org, seen } = workspace(300);
  org.sendChannelMessage({ scopeId: 'root', fromActor: 'user:test', body: 'note for Chief', toAgentId: 'chief' });
  const turn = org.dispatchCoordinationTurn('chief', { prompt: 'coordinate', scope: 'root' }).then(() => null, (error) => error);
  await vi.waitFor(() => expect(seen.opening).toBe(1), { timeout: 5000, interval: 10 });
  org.beginUpgrade();
  expect(await turn).toMatchObject({ code: 'UPGRADING' });
  expect({ turns: seen.turns, busy: org.upgradeBusy, messages: org.store.listInboxDeliveries({ recipientAgentId: 'chief' }).map((d) => d.status) })
    .toEqual({ turns: [], busy: false, messages: ['queued'] });
});
