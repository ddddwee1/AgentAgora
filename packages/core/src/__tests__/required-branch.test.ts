// A required branch fails while the owner of the task is at work. The owner ends its turn undisturbed and then fails,
// whatever that turn did. Its answer is kept, though not as a delivery, and the user may let it go on.
import { describe, expect, it, vi } from 'vitest';
import type { ScriptedTurnHandler } from '@agora/adapters/testing';
import { collaborate } from '../runtime/collaborate.js';
import { completionLine } from '../runtime/turn-stream.js';
import { interruptedOwner } from '../waitgroup/waitgroup-engine.js';
import { UserWorkspace } from '../workspace.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (turn: Turn, text: string, taskId?: string) => turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, finalText: text + (taskId ? '\n' + completionLine(taskId) : ''), timestamp: Date.now() });
const fail = (turn: Turn, code: string, message: string, extra = {}) => turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, code, message, retriable: false, timestamp: Date.now(), ...extra });
const untilCancelled = async (turn: Turn) => { for (let i = 0; i < 300 && !turn.isCancelled(); i++) await sleep(10); };
const interrupted = (turn: Turn) => turn.emit({ type: 'turn.cancelled', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
  reason: 'interrupted', nativeStatus: 'interrupted', timestamp: Date.now() });
const lost = (turn: Turn) => fail(turn, 'STREAM_DROP', 'dropped', { executionOutcomeUnknown: true });

type Scene = ReturnType<typeof scene>;
/** `a` hands work to `b` and `c`. Its second turn waits for `release`, and then goes as `second` makes it. `b` fails on demand. */
function scene(second: (turn: Turn, s: Scene) => unknown, { grouped = false, held = true } = {}) {
  const env = makeGitWorkspace(), { org } = env, { store } = org;
  for (const member of ['a', 'b', 'c']) addWorker(org, member);
  let release!: () => void, failBranch!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; }), slow = new Promise<void>((resolve) => { failBranch = resolve; });
  if (!held) release();
  const turns = { a: 0, b: 0, c: 0 };
  const owner = () => store.getTask('owner')!, branch = () => store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'b')!;
  env.setTurnHandler(async (turn) => {
    const who = turn.hostSessionId.split(':')[1]! as keyof typeof turns, me = store.getPrincipal(who)!, n = ++turns[who];
    const { taskId } = org.getActiveExecutionContextForAgent(who)!;
    if (who === 'b') { await slow; return fail(turn, 'CODEX_TURN_FAILED', 'boom'); }
    if (who === 'c') {
      if (grouped && n === 1) { collaborate(org, me, 'qc', { action: 'blocked', text: 'Which file?' }); return say(turn, 'question'); }
      return say(turn, 'fast result', taskId);
    }
    if (n === 1) {
      if (grouped) collaborate(org, me, 'd', { action: 'delegate', members: [{ id: 'b' }, { id: 'c' }], text: 'both parts' });
      else for (const agent of ['b', 'c']) collaborate(org, me, 'd-' + agent, { action: 'delegate', agent, text: 'a part' });
      return say(turn, 'delegated');
    }
    if (n === 2) { await hold; await second(turn, s); return; }
    say(turn, 'FINAL ANSWER, turn ' + n, 'owner');
  });
  store.createWave({ waveId: 'wv', goal: 'g' });
  store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'main', title: 'owner', assignee: 'a', acceptanceCriteria: 'ok' });
  const run = new UserWorkspace(org).run('wv') as Promise<{ status: string; deliveries: { taskId: string; evidence?: string; turnError?: string }[] }>;
  const s = { org, store, turns, run, owner, branch, release: () => release(),
    atWork: () => vi.waitFor(() => expect(turns.a).toBe(2), 8000),
    branchFails: async () => { failBranch(); await vi.waitFor(() => expect(branch().status).toBe('failed'), 5000); },
    until: (status: string) => vi.waitFor(() => expect(owner().status).toBe(status), 5000),
    verdicts: () => store.listArtifacts('owner').map((a) => a.verdict),
    pending: () => store.listUserInputs({ taskId: 'owner', status: 'pending' }) };
  return s;
}

describe('the turn in which a required branch fails', () => {
  it('goes on with its tools, its answer is kept without counting as delivered, and the owner can go on after it', async () => {
    let tool = 'not tried';
    const s = scene((turn, { org, store }) => {
      try { collaborate(org, store.getPrincipal('a')!, 'm1', { action: 'message', agent: 'c', text: 'thanks' }); tool = 'accepted'; }
      catch (error) { tool = (error as Error).message; }
      say(turn, 'FINAL ANSWER of the owner', 'owner');
    });
    await s.atWork();
    await s.branchFails();
    await sleep(50);
    expect(s.owner().status).toBe('running');
    s.release();
    const reply = await s.run;
    expect(tool).toBe('accepted');
    expect(reply).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(reply.deliveries.find((d) => d.taskId === 'owner')).toMatchObject({ status: 'failed', evidence: expect.stringMatching(/^FINAL ANSWER of the owner/),
      turnError: '必需的协作任务失败，本任务未完成。负责人本轮的回答已保存，未计为交付' });
    expect(s.verdicts()).toEqual(['pending']);
    expect(s.store.listDirectoryLocks()).toEqual([]);
    s.org.waitGroupEngine.unpauseTask('user:cli', 'resume', 'owner');
    await s.org.runWave('wv');
    expect(s.owner().status).toBe('succeeded');
    expect(s.verdicts()).toEqual(['pending', 'delivered']);
  });

  it.each<[string, (turn: Turn, s: Scene) => unknown, ((s: Scene) => void)?, boolean?]>([
    ['asked the user a question', (turn, { org, store }) => {
      collaborate(org, store.getPrincipal('a')!, 'q1', { action: 'blocked', text: 'Option A or B?', user: true });
      say(turn, 'I need a decision');
    }],
    // Agora suspends the turn for the question, and the engine ends it as cancelled.
    ['ran into a question of the engine', async (turn) => {
      turn.emit({ type: 'user_input.requested', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
        ref: { connectionInstanceId: turn.connectionInstanceId, connectionGeneration: turn.connectionGeneration, turnId: turn.turnId, nativeRequestId: 'ui' },
        isBlocking: true, questions: [{ id: 'q1', question: 'Option A or B?' }], timestamp: Date.now() });
      await untilCancelled(turn);
    }],
    // The child still gets its answer and finishes. The goal ends instead of waiting for nothing.
    ['answered a question of the other branch, which shares a group with the failed one', (turn) => say(turn, 'Use the second file'),
      (s) => { expect(s.turns.c).toBe(2); expect(s.verdicts()).toEqual([]); }, true],
    ['was interrupted by the engine', interrupted, (s) => {
      expect(s.store.getSetting<string>('turnError:owner')).toContain('必需的协作任务失败');
      s.org.waitGroupEngine.unpauseTask('user:cli', 'resume', 'owner');
      expect(s.owner().status).toBe('ready');
    }],
    ['ran out of quota', (turn) => fail(turn, 'CODEX_TURN_FAILED', 'rate limit exceeded (429)', { retriable: true }), (s) => expect(s.org.models.holds).toEqual([])],
  ])('fails the owner although it %s', async (_, second, check, grouped) => {
    const s = scene(second, { grouped });
    await s.atWork();
    await s.branchFails();
    s.release();
    expect(await s.run).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(s.owner().status).toBe('failed');
    expect(s.pending()).toEqual([]);
    expect(s.store.getSetting('branchFailed:owner') ?? null).toBeNull();
    check?.(s);
  });

  it('leaves an owner that the user paused meanwhile paused, and fails it once it goes on', async () => {
    const s = scene((turn) => say(turn, 'FINAL ANSWER of the owner', 'owner'));
    await s.atWork();
    await s.branchFails();
    s.org.waitGroupEngine.pauseTask('user:cli', 'pause', 'owner');
    s.release();
    expect(await s.run).toMatchObject({ status: 'paused' });
    expect(s.owner()).toMatchObject({ status: 'paused', prePauseStatus: 'failed' });
    expect(s.verdicts()).toEqual(['pending']);
    s.org.waitGroupEngine.unpauseTask('user:cli', 'unpause', 'owner');
    expect(s.owner().status).toBe('failed');
    expect(await s.org.runWave('wv')).toMatchObject({ status: 'failed', reason: 'required_failed' });
  });

  it('is cancelled, not failed, when the user stops the goal', async () => {
    const s = scene(async (turn) => { await untilCancelled(turn); interrupted(turn); });
    await s.atWork();
    await s.branchFails();
    s.release();
    s.org.cancelWave('user:cli', 'stop', 'wv');
    await s.run;
    expect(s.owner().status).toBe('cancelled');
    expect(s.store.getSetting<string>('turnError:owner') ?? '').not.toContain('必需的协作任务失败');
    expect(s.store.getSetting('branchFailed:owner') ?? null).toBeNull();
  });
});

it('holds no model choice open when quota keeps the session of that turn from opening', async () => {
  const s = scene((turn) => say(turn, 'never reached'));
  const { sessions } = s.org as unknown as { sessions: { ensureSessionOpenWithReservedSlot: (...args: unknown[]) => Promise<unknown> } };
  const open = sessions.ensureSessionOpenWithReservedSlot.bind(sessions);
  let opens = 0;
  sessions.ensureSessionOpenWithReservedSlot = async (...args: unknown[]) => {
    if ((args[0] as { agentId: string }).agentId !== 'a' || ++opens !== 2) return open(...args);
    await s.branchFails();
    throw Object.assign(new Error('rate limit exceeded (429)'), { statusCode: 429 });
  };
  expect(await s.run).toMatchObject({ status: 'failed' });
  expect(s.org.models.holds).toEqual([]);
});

it('fails an owner that waits for the user when a required branch fails, and withdraws the question', async () => {
  const s = scene((turn, { org, store }) => {
    collaborate(org, store.getPrincipal('a')!, 'q1', { action: 'blocked', text: 'Option A or B?', user: true });
    say(turn, 'I need a decision');
  }, { held: false });
  await s.until('awaiting_human');
  await s.branchFails();
  expect(await s.run).toMatchObject({ status: 'failed', reason: 'required_failed' });
  expect(s.pending()).toEqual([]);
});

describe('an owner whose turn ended without a known outcome', () => {
  it('goes on in a new revision once the user confirms that it stopped, and the failed branch still counts', async () => {
    const s = scene(lost);
    await s.atWork();
    await s.branchFails();
    s.release();
    expect(await s.run).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation' });
    await s.org.reconciliationManager.confirmStopped('user:cli', 'confirm', 'owner');
    expect(s.owner()).toMatchObject({ status: 'ready', revision: 2 });
    expect(s.store.listDirectoryLocks()).toEqual([]);
    expect(await s.org.runWave('wv')).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect([s.turns.a, s.owner().status, s.branch().status]).toEqual([3, 'succeeded', 'failed']);
  });

  it('stays cancelled when the user has cancelled the goal, also when the branch failed after it', async () => {
    const s = scene(lost, { held: false });
    await s.until('needs_reconciliation');
    await s.branchFails();
    await s.run;
    s.org.cancelWave('user:cli', 'cancel', 'wv');
    // The turn may still write until the user confirms that it stopped.
    expect(s.store.listExecutionIntents({ taskId: 'owner', status: 'needs_reconciliation' })).toHaveLength(1);
    await s.org.reconciliationManager.confirmStopped('user:cli', 'confirm', 'owner');
    expect(s.store.listDirectoryLocks()).toEqual([]);
    expect(await s.org.runWave('wv')).toMatchObject({ status: 'cancelled' });
    expect(interruptedOwner(s.store, 'wv')).toBeUndefined();
    s.org.waitGroupEngine.unpauseTask('user:cli', 'resume', 'owner');
    expect([s.turns.a, s.owner().status]).toEqual([2, 'cancelled']);
  });
});

it('does not offer an owner for resume that had failed on its own before', async () => {
  const s = scene((turn) => fail(turn, 'CODEX_TURN_FAILED', 'failed on its own'), { held: false });
  await vi.waitFor(() => expect(s.store.listAttempts('owner').at(-1)?.status).toBe('failed'), 8000);
  await s.branchFails();
  await s.run;
  expect(interruptedOwner(s.store, 'wv')).toBeUndefined();
});
