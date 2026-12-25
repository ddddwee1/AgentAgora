// A quota failure while the owner's session opens, in the turn in which its required branch fails, holds no model choice open.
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

describe('an owner whose required branch fails while its session opens', () => {
  it('holds no model choice open when the session of the failing turn could not open for quota', async () => {
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let failSlow!: () => void, ownerTurns = 0, opens = 0;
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
        return done(turn, 'FINAL', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      done(turn, 'fast result', id);
    });
    const sessions = (org as unknown as { sessions: { ensureSessionOpenWithReservedSlot: (...a: unknown[]) => Promise<unknown> } }).sessions;
    const open = sessions.ensureSessionOpenWithReservedSlot.bind(sessions);
    sessions.ensureSessionOpenWithReservedSlot = async (...args: unknown[]) => {
      const principal = args[0] as { agentId: string };
      if (principal.agentId === 'core/a' && ++opens === 2) {
        // The owner's second turn: its required branch fails while the session opens, which then fails for quota.
        failSlow();
        await vi.waitFor(() => expect(store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!.status).toBe('failed'), 5000);
        throw Object.assign(new Error('rate limit exceeded (429)'), { statusCode: 429 });
      }
      return open(...args);
    };
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const summary = await Promise.race([org.runWave('wv'), sleep(8000).then(() => ({ status: 'still running', reason: '' }))]);
    expect(org.models.holds).toEqual([]);
    expect(summary).toMatchObject({ status: 'failed' });
  });
});
