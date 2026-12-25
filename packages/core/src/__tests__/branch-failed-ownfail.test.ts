// An owner whose own turn failed before its required branch failed is not one that the branch failed.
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

describe('an owner that failed on its own', () => {
  it('is not offered for resume when its own turn failed before the branch failed', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let failSlow!: () => void, ownerTurns = 0;
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        const me = store.getPrincipal('core/a')!;
        if (++ownerTurns === 1) {
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        if (ownerTurns === 2) return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId,
          code: 'CODEX_CYBER_POLICY', message: 'refused by policy', retriable: false, timestamp: Date.now() });
        return done(turn, 'FINAL', 'owner');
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
    await vi.waitFor(() => expect(store.listAttempts('owner').at(-1)?.status).toBe('failed'), 8000);
    failSlow();
    const s1 = await Promise.race([run, sleep(8000).then(() => ({ status: 'still running', reason: '' }))]);
    expect(interruptedOwner(store, 'wv')).toBeUndefined();
  });
});
