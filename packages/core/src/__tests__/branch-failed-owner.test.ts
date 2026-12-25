// An owner whose required branch fails during its turn fails when that turn ends, whatever else the turn did.
import { describe, expect, it, vi } from 'vitest';
import type { ScriptedTurnHandler } from '@agora/adapters/testing';
import { collaborate } from '../runtime/collaborate.js';
import { completionLine } from '../runtime/turn-stream.js';
import { makeGitWorkspace } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const done = (turn: Turn, text: string, taskId?: string) => turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, finalText: text + (taskId ? '\n' + completionLine(taskId) : ''), timestamp: Date.now() });
const yaml = ['projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }', '    workers:',
  ...['a', 'b', 'c'].map((w) => '      ' + w + ': { adapter: codex-app-server }')].join('\n') + '\n';

describe('an owner whose required branch fails during its turn', () => {
  it('fails, though it asked the user a question in that turn', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0;
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        const me = store.getPrincipal('core/a')!;
        ownerTurns++;
        if (ownerTurns === 1) {
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        if (ownerTurns === 2) {
          await ownerHold;
          collaborate(org, me, 'q1', { action: 'blocked', text: 'Option A or B?', user: true });
          return done(turn, 'I need a decision');
        }
        return done(turn, 'FINAL ANSWER after the decision', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const first = org.runWave('wv');
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    const child = () => store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!;
    await vi.waitFor(() => expect(child().status).toBe('failed'), 5000);
    await sleep(50);
    releaseOwner();
    const s1 = await first;
    expect((s1 as { status: string }).status).toBe('failed');
    expect(store.getTask('owner')!.status).toBe('failed');
    expect(store.getSetting('branchFailed:owner') ?? null).toBeNull();
    // Its question is never put to the user, and nothing was delivered.
    expect(store.listUserInputs({ taskId: 'owner' })).toEqual([]);
    expect(store.listArtifacts('owner').filter((a) => a.verdict === 'delivered')).toEqual([]);
  });

  it('fails, though it answered a child\'s question in that turn', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0, cTurns = 0;
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        const me = store.getPrincipal('core/a')!;
        ownerTurns++;
        if (ownerTurns === 1) {
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        if (ownerTurns === 2) {
          await ownerHold;
          return done(turn, 'Use the second file');
        }
        return done(turn, 'FINAL ANSWER of the owner', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      if (++cTurns === 1) {
        collaborate(org, store.getPrincipal('core/c')!, 'qc', { action: 'blocked', text: 'Which file?' });
        return done(turn, 'question');
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const first = org.runWave('wv');
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    const child = () => store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!;
    await vi.waitFor(() => expect(child().status).toBe('failed'), 5000);
    await sleep(50);
    releaseOwner();
    const s1 = await first;
    expect(s1).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(store.getTask('owner')!.status).toBe('failed');
    // The child still got its answer and finished; the reply is no answer of the owner's own.
    expect(cTurns).toBe(2);
    expect(store.listArtifacts('owner')).toEqual([]);
  });

  it('ends the goal when the failed branch and the answered child share a group', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0, cTurns = 0;
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        const me = store.getPrincipal('core/a')!;
        ownerTurns++;
        if (ownerTurns === 1) {
          collaborate(org, me, 'd1', { action: 'delegate', members: [{ id: 'core/b' }, { id: 'core/c' }], text: 'both parts' });
          return done(turn, 'delegated');
        }
        if (ownerTurns === 2) { await ownerHold; return done(turn, 'Use the second file'); }
        return done(turn, 'FINAL ANSWER of the owner', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      if (++cTurns === 1) {
        collaborate(org, store.getPrincipal('core/c')!, 'qc', { action: 'blocked', text: 'Which file?' });
        return done(turn, 'question');
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const first = org.runWave('wv');
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    const child = () => store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!;
    await vi.waitFor(() => expect(child().status).toBe('failed'), 5000);
    await sleep(50);
    releaseOwner();
    const s1 = await Promise.race([first, sleep(8000).then(() => ({ status: 'still running after 8 s' }))]);
    // The goal ends instead of waiting for nothing.
    expect(s1).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(store.getTask('owner')!.status).toBe('failed');
  });

  it('keeps its answer, and can be resumed', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0;
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        const me = store.getPrincipal('core/a')!;
        ownerTurns++;
        if (ownerTurns === 1) {
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        if (ownerTurns === 2) { await ownerHold; return done(turn, 'FINAL ANSWER of the owner', 'owner'); }
        return done(turn, 'RESUMED ANSWER', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const first = org.runWave('wv');
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    const child = () => store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!;
    await vi.waitFor(() => expect(child().status).toBe('failed'), 5000);
    await sleep(50);
    releaseOwner();
    const s1 = await first;
    expect((s1 as { status: string }).status).toBe('failed');
    expect(store.listArtifacts('owner').map((a) => a.verdict)).toEqual(['pending']);
    // The owner can be resumed, and its next answer is delivered.
    org.waitGroupEngine.unpauseTask('user:cli', 'resume-1', 'owner');
    await org.runWave('wv');
    expect(store.getTask('owner')!.status).toBe('succeeded');
    expect(ownerTurns).toBe(3);
    expect(store.listArtifacts('owner').map((a) => a.verdict)).toEqual(['pending', 'delivered']);
  });
  it('fails when it was paused during that turn, and keeps its answer', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0;
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        const me = store.getPrincipal('core/a')!;
        ownerTurns++;
        if (ownerTurns === 1) {
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        if (ownerTurns === 2) { await ownerHold; return done(turn, 'FINAL ANSWER of the owner', 'owner'); }
        return done(turn, 'RESUMED ANSWER', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const first = org.runWave('wv');
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    const child = () => store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!;
    await vi.waitFor(() => expect(child().status).toBe('failed'), 5000);
    org.waitGroupEngine.pauseTask('user:cli', 'pause-1', 'owner');
    await sleep(50);
    releaseOwner();
    await vi.waitFor(() => expect(store.listAttempts('owner').at(-1)?.status).not.toBe('running'), 5000);
    // It stays paused, and fails when it goes on.
    expect(store.getTask('owner')).toMatchObject({ status: 'paused', prePauseStatus: 'failed' });
    expect(store.listArtifacts('owner').map((a) => a.verdict)).toEqual(['pending']);
    expect(store.getSetting<string>('turnError:owner')).toContain('负责人本轮的回答已保存');
    expect(await first).toMatchObject({ status: 'paused' });
    org.waitGroupEngine.unpauseTask('user:cli', 'unpause-1', 'owner');
    expect(store.getTask('owner')!.status).toBe('failed');
    expect(await org.runWave('wv')).toMatchObject({ status: 'failed', reason: 'required_failed' });
  });

});

// The owner's second turn waits until the required branch has failed, then ends as `second` makes it.
function ownerWithFailingBranch(second: (turn: Turn) => Promise<void>) {
  const env = makeGitWorkspace({ yaml });
  const { org } = env, { store } = org;
  let releaseOwner!: () => void, failSlow!: () => void;
  const counts = { owner: 0 };
  const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
  const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
  env.setTurnHandler(async (turn) => {
    const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
    if (who === 'core/a') {
      const me = store.getPrincipal('core/a')!;
      counts.owner++;
      if (counts.owner === 1) {
        collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
        collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
        return done(turn, 'delegated');
      }
      if (counts.owner === 2) { await ownerHold; return second(turn); }
      return done(turn, 'FINAL ANSWER of the owner, turn ' + counts.owner, 'owner');
    }
    if (who === 'core/b') {
      await slowHold;
      return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
        retriable: false, timestamp: Date.now() });
    }
    done(turn, 'fast result', id);
  });
  store.createWave({ waveId: 'wv', goal: 'g' });
  store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
  const run = org.runWave('wv');
  const branchFails = async () => {
    await vi.waitFor(() => expect(counts.owner).toBe(2), 8000);
    failSlow();
    await vi.waitFor(() => expect(store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!.status).toBe('failed'), 5000);
  };
  const turnEnds = () => vi.waitFor(() => expect(store.listAttempts('owner').at(-1)?.status).not.toBe('running'), 5000);
  return { org, store, counts, run, branchFails, turnEnds, releaseOwner: () => releaseOwner() };
}
const interrupted = async (turn: Turn) => turn.emit({ type: 'turn.cancelled', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
  reason: 'interrupted', nativeStatus: 'interrupted', timestamp: Date.now() });

describe('an owner whose required branch fails during a turn that ends early', () => {
  it('fails when the engine asked its own question in that turn, and the question no longer waits', async () => {
    const s = ownerWithFailingBranch(async (turn) => {
      turn.emit({ type: 'user_input.requested', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
        ref: { connectionInstanceId: turn.connectionInstanceId, connectionGeneration: turn.connectionGeneration, turnId: turn.turnId, nativeRequestId: 'ui-native' },
        isBlocking: true, questions: [{ id: 'q1', question: 'Option A or B?' }], timestamp: Date.now() });
      // Agora suspends the turn for the question, and the engine ends it as cancelled.
      for (let i = 0; i < 300 && !turn.isCancelled(); i++) await sleep(10);
    });
    await s.branchFails();
    s.releaseOwner();
    expect(await s.run).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(s.store.getTask('owner')!.status).toBe('failed');
    expect(s.store.listUserInputs({ taskId: 'owner', status: 'pending' })).toEqual([]);
  });

  it('fails, instead of staying stuck, when the engine interrupts that turn', async () => {
    const s = ownerWithFailingBranch(interrupted);
    await s.branchFails();
    s.releaseOwner();
    expect(await Promise.race([s.run, sleep(6000).then(() => ({ status: 'still running after 6 s' }))]))
      .toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(s.store.getTask('owner')!.status).toBe('failed');
    expect(s.store.getSetting<string>('turnError:owner')).toContain('必需的协作任务失败');
    // It can be resumed like an owner whose turn finished.
    s.org.waitGroupEngine.unpauseTask('user:cli', 'resume-1', 'owner');
    expect(s.store.getTask('owner')!.status).toBe('ready');
    await s.org.runWave('wv');
    expect(s.store.getTask('owner')!.status).toBe('succeeded');
  });

  it('fails after it is unpaused, when it was paused during the interrupted turn', async () => {
    const s = ownerWithFailingBranch(interrupted);
    await s.branchFails();
    s.org.waitGroupEngine.pauseTask('user:cli', 'pause-1', 'owner');
    await sleep(50);
    s.releaseOwner();
    await s.turnEnds();
    expect(s.store.getTask('owner')).toMatchObject({ status: 'paused', prePauseStatus: 'failed' });
    expect(await s.run).toMatchObject({ status: 'paused' });
    s.org.waitGroupEngine.unpauseTask('user:cli', 'unpause-1', 'owner');
    expect(s.store.getTask('owner')!.status).toBe('failed');
  });

  it('is cancelled, not failed, when the user stops the goal', async () => {
    const s = ownerWithFailingBranch(async (turn) => {
      for (let i = 0; i < 300 && !turn.isCancelled(); i++) await sleep(10);
      await interrupted(turn);
    });
    await s.branchFails();
    s.releaseOwner();
    await sleep(50);
    s.org.cancelWave('user:cli', 'stop-1', 'wv');
    await s.turnEnds();
    await Promise.race([s.run, sleep(6000)]);
    expect(s.store.getTask('owner')!.status).toBe('cancelled');
    expect(s.store.getSetting<string>('turnError:owner') ?? '').not.toContain('必需的协作任务失败');
    expect(s.store.getSetting('branchFailed:owner') ?? null).toBeNull();
  });
});

describe('an owner whose required branch fails while its turn is settled elsewhere', () => {
  it('fails, and its question no longer waits, when the branch fails after a turn that asked the user', async () => {
    let s!: ReturnType<typeof ownerWithFailingBranch>;
    s = ownerWithFailingBranch(async (turn) => {
      collaborate(s.org, s.store.getPrincipal('core/a')!, 'q1', { action: 'blocked', text: 'Option A or B?', user: true });
      return done(turn, 'I need a decision');
    });
    await vi.waitFor(() => expect(s.counts.owner).toBe(2), 8000);
    s.releaseOwner();
    await vi.waitFor(() => expect(s.store.getTask('owner')!.status).toBe('awaiting_human'), 5000);
    await s.branchFails();
    expect(await Promise.race([s.run, sleep(6000).then(() => ({ status: 'still running after 6 s' }))]))
      .toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(s.store.listUserInputs({ taskId: 'owner', status: 'pending' })).toEqual([]);
  });

  it('holds no model choice open when the failing turn ran out of quota', async () => {
    const s = ownerWithFailingBranch(async (turn) => turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
      code: 'CODEX_TURN_FAILED', message: 'rate limit exceeded (429)', retriable: true, timestamp: Date.now() }));
    await s.branchFails();
    s.releaseOwner();
    expect(await Promise.race([s.run, sleep(6000).then(() => ({ status: 'still running after 6 s' }))])).toMatchObject({ status: 'failed' });
    expect(s.org.models.holds).toEqual([]);
  });

  it('fails after reconciliation when the branch fails while the end of its turn is unknown', async () => {
    const s = ownerWithFailingBranch(async (turn) => turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
      code: 'STREAM_DROP', message: 'dropped', retriable: false, executionOutcomeUnknown: true, timestamp: Date.now() }));
    await vi.waitFor(() => expect(s.counts.owner).toBe(2), 8000);
    s.releaseOwner();
    await vi.waitFor(() => expect(s.store.getTask('owner')!.status).toBe('needs_reconciliation'), 5000);
    await s.branchFails();
    await Promise.race([s.run, sleep(6000)]);
    const intent = s.store.listExecutionIntents({ taskId: 'owner', status: 'needs_reconciliation' })[0]!;
    s.org.reconciliationManager.reconcile('user:op', 'observe', { intentId: intent.intentId, action: 'observe', confirmedStopEvidence: 'stopped_complete' });
    s.org.reconciliationManager.reconcile('user:op', 'accept', { intentId: intent.intentId, action: 'accept', expectedWriteGeneration: intent.writeGeneration });
    expect(await s.org.runWave('wv')).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(s.store.getTask('owner')!.status).toBe('failed');
  });
});
