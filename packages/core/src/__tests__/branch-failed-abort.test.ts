// Review reproductions for the third-review fixes of v0.22.7.
import { describe, expect, it, vi } from 'vitest';
import type { ScriptedTurnHandler } from '@agora/adapters/testing';
import { collaborate } from '../runtime/collaborate.js';
import { completionLine } from '../runtime/turn-stream.js';
import { interruptedOwner } from '../waitgroup/waitgroup-engine.js';
import { makeGitWorkspace } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const done = (turn: Turn, text: string, taskId?: string) => turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, finalText: text + (taskId ? '\n' + completionLine(taskId) : ''), timestamp: Date.now() });
const yaml = ['projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }', '    workers:',
  ...['a', 'b', 'c'].map((w) => '      ' + w + ': { adapter: codex-app-server }')].join('\n') + '\n';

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
  return { org, store, counts, run, branchFails, releaseOwner: () => releaseOwner() };
}
const unknownEnd = async (turn: Turn) => turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
  code: 'STREAM_DROP', message: 'dropped', retriable: false, executionOutcomeUnknown: true, timestamp: Date.now() });

describe('an owner whose uncertain turn the user aborted after its required branch failed', () => {
  it.each(['branch fails after the turn ended unknown', 'branch fails while the turn runs'])('%s: not offered for resume', async (order) => {
    const s = ownerWithFailingBranch(unknownEnd);
    if (order === 'branch fails while the turn runs') { await s.branchFails(); s.releaseOwner(); }
    else {
      await vi.waitFor(() => expect(s.counts.owner).toBe(2), 8000);
      s.releaseOwner();
      await vi.waitFor(() => expect(s.store.getTask('owner')!.status).toBe('needs_reconciliation'), 5000);
      await s.branchFails();
    }
    await Promise.race([s.run, sleep(6000)]);
    const intent = s.store.listExecutionIntents({ taskId: 'owner', status: 'needs_reconciliation' })[0]!;
    s.org.reconciliationManager.reconcile('user:op', 'observe', { intentId: intent.intentId, action: 'observe', confirmedStopEvidence: 'stopped_clean' });
    s.org.reconciliationManager.reconcile('user:op', 'abort', { intentId: intent.intentId, action: 'abort', expectedWriteGeneration: intent.writeGeneration });
    // The user declared that turn failed. Like an owner that failed on its own, it is not resumed here, and the goal
    // does not offer what it would not do.
    expect(await s.org.runWave('wv')).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(interruptedOwner(s.store, 'wv')).toBeUndefined();
    expect(() => s.org.waitGroupEngine.unpauseTask('user:cli', 'resume-1', 'owner')).toThrow('仅可接续');
  });
});
