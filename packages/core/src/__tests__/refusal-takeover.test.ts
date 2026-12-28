// Codex refuses work with `cyber_policy`. The member goes on with the task on another engine, and the goal goes on.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AdapterCapabilityError, type OpenSessionInput } from '@agora/adapters';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import type { ProductionEngineKind, ResolvedAgoraConfig } from '@agora/protocol';
import { openWorkspace } from '../index.js';
import { startAssignment } from '../org/staffing.js';
import { collaborate } from '../runtime/collaborate.js';
import { completionLine } from '../runtime/turn-stream.js';
import { inspectTask } from '../panel.js';
import { git } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];
type Who = { agent: string; engine: ProductionEngineKind; taskId: string; nth: number };
const CODEX = 'codex-app-server', AGY = 'agy-acp', CLAUDE = 'claude-code';

const done = (turn: Turn, text: string, taskId?: string, verdict = '') => turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, timestamp: Date.now(),
  finalText: text + (taskId ? '\n' + completionLine(taskId).replace(']]', (verdict && '|' + verdict) + ']]') : '') });
const fail = (turn: Turn, code: string, extra: { nativeStatus?: string; message?: string } = {}) => turn.emit({ type: 'turn.failed',
  hostSessionId: turn.hostSessionId, turnId: turn.turnId, code, message: 'private provider text', retriable: false, timestamp: Date.now(), ...extra });
const refuse = (turn: Turn) => fail(turn, 'CODEX_CYBER_POLICY');

/** One mock for each engine, so that a test sees which engine ran a turn. */
function workspace(options: { engines?: ProductionEngineKind[]; defaults?: string; lead?: ProductionEngineKind } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-refusal-')));
  const root = join(dir, 'repo'), configFile = join(root, 'agora.config.yaml');
  mkdirSync(root);
  const lead = options.lead ?? AGY;
  writeFileSync(configFile, ['# team', 'defaults:', '  worker: { default: { adapter: codex-app-server } }', ...(options.defaults ? ['  ' + options.defaults] : []),
    'projects:', '  core:', '    rootDir: .', `    pm: { adapter: ${lead}, model: lead-model }`, '    workers:',
    '      a: { adapter: codex-app-server, model: solver, effort: max }', '      b: { adapter: codex-app-server }'].join('\n') + '\n');
  writeFileSync(join(root, 'README.md'), 'init\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const turns: Array<Who & { prompt: string }> = [];
  const sessions: Array<{ agent: string; engine: string; model?: string; effort?: string }> = [];
  const errors: unknown[] = [];
  let act: (turn: Turn, who: Who) => unknown = () => {};
  const open = () => {
    const providers = Object.fromEntries((options.engines ?? [CODEX, AGY]).map((engine) => {
      const mock = new ScriptedMockAdapter({ onTurn: async (turn) => {
        const agent = turn.hostSessionId.split(':')[1]!;
        const who = { agent, engine, taskId: org.getActiveExecutionContextForAgent(agent)?.taskId ?? '', nth: turns.filter((t) => t.agent === agent).length + 1 };
        turns.push({ ...who, prompt: turn.prompt });
        // A failed expectation inside a turn would only look like a crash of the engine.
        try { await act(turn, who); } catch (error) { errors.push(error); done(turn, 'the test failed'); }
      } });
      const start = mock.openSession.bind(mock);
      mock.openSession = (input: OpenSessionInput) => {
        sessions.push({ agent: input.hostSessionId.split(':')[1]!, engine, model: input.model, effort: input.effort });
        return start(input);
      };
      return [engine, mock];
    }));
    return openWorkspace({ workspaceId: 'ws', rootDir: root, dbPath: join(dir, 'state.sqlite'), configFile, providers });
  };
  let org = open();
  onTestFinished(async () => {
    await org.shutdown();
    rmSync(dir, { recursive: true, force: true });
    expect(errors).toEqual([]);
  });
  return {
    root, configFile, turns, sessions,
    get org() { return org; },
    get store() { return org.store; },
    /** What each turn does. A turn that ends without an event would hang, so the handler always emits one. */
    onTurn(handler: typeof act) { act = handler; },
    member: (id: string) => org.models.list().find((m) => m.agentId === id)!,
    call: (id: string, args: Record<string, unknown>) =>
      collaborate(org, org.store.getPrincipal(id)!, 'c' + Math.random(), args) as { taskIds: string[] },
    async goal(assignee = 'core/pm', wave = 'w', extra: Record<string, unknown> = {}) {
      org.store.createWave({ waveId: wave, goal: 'ship it' });
      org.store.createTask({ taskId: 'owner-' + wave, waveId: wave, projectId: 'core', title: 'ship it', assignee, acceptanceCriteria: 'ok', ...extra });
      return org.runWave(wave);
    },
    async restart() { await org.shutdown(); org = open(); },
  };
}

describe('a member whose work Codex refuses', () => {
  it('finishes the same task on Gemini Neon xhigh, and the owner learns which engine did it', async () => {
    const w = workspace();
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'core/pm') {
        if (nth === 1) { w.call(agent, { action: 'review', agent: 'core/a', required: true, text: 'review the kernel' }); return done(turn, 'asked'); }
        return done(turn, 'all good', taskId);
      }
      if (engine === CODEX) return refuse(turn);
      return done(turn, 'the review', taskId, 'passed');
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    const review = w.store.listTasks({ waveId: 'w' }).find((t) => t.assignee === 'core/a')!;
    expect(w.store.listAttempts(review.taskId).map((a) => a.status)).toEqual(['failed', 'succeeded']);
    expect(w.sessions.filter((s) => s.agent === 'core/a')).toEqual([
      { agent: 'core/a', engine: CODEX, model: 'solver', effort: 'max' },
      { agent: 'core/a', engine: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
    ]);
    // The other engine hears why it was called, and gets the task as it was given.
    const [, second] = w.turns.filter((t) => t.agent === 'core/a');
    expect(second!.prompt).toContain('review the kernel');
    expect(second!.prompt).toContain('cyber_policy');
    expect(second!.prompt).toContain('不要改写要求来绕过限制');
    // The owner is not woken for the refusal, only for the result.
    const owner = w.turns.filter((t) => t.agent === 'core/pm');
    expect(owner).toHaveLength(2);
    expect(owner[1]!.prompt).toContain('"engineSwitch":{"from":"codex-app-server/solver","to":"agy-acp/gemini-4-neon-xhigh"}');
    expect(w.turns.map((t) => t.prompt).join('')).not.toContain('private provider text');
    expect(w.org.buildWorkspaceSnapshot().tasks.find((t) => t.taskId === review.taskId)).toMatchObject({
      status: 'succeeded', engineSwitch: { from: 'codex-app-server/solver', to: 'agy-acp/gemini-4-neon-xhigh' } });
    expect(inspectTask(w.org, review.taskId, false).timeline.map((l) => l.label)).toContain('换引擎 · codex-app-server/solver → agy-acp/gemini-4-neon-xhigh');
  });

  it('stays on the other engine until the goal ends, then returns to its own', async () => {
    const w = workspace();
    let during: ReturnType<typeof w.member> | undefined;
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'core/pm') {
        if (nth < 3) { w.call(agent, { action: 'review', agent: 'core/a', required: true, text: 'review part ' + nth }); return done(turn, 'asked'); }
        return done(turn, 'all good', taskId);
      }
      if (engine === CODEX && taskId !== 'owner-next') return refuse(turn);
      // A changed configuration is applied to every member. It still names Codex for this one.
      if (taskId !== 'owner-next') w.org.models.refresh({ scope: 'claude', choice: { adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'max' } });
      during = w.member('core/a');
      return done(turn, 'the review', taskId, 'passed');
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    // The second part of the goal does not go through Codex again.
    expect(w.turns.filter((t) => t.agent === 'core/a').map((t) => t.engine)).toEqual([CODEX, AGY, AGY]);
    expect(during).toMatchObject({ engineKind: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh', standInFor: 'codex-app-server/solver' });
    const tasks = w.org.buildWorkspaceSnapshot().tasks.filter((t) => t.assignee === 'core/a');
    expect(tasks.map((t) => t.engineSwitch?.to)).toEqual(['agy-acp/gemini-4-neon-xhigh', 'agy-acp/gemini-4-neon-xhigh']);
    expect(w.member('core/a')).toMatchObject({ engineKind: CODEX, model: 'solver', effort: 'max', standInFor: undefined });
    expect(await w.goal('core/a', 'next')).toMatchObject({ status: 'succeeded' });
    expect(w.sessions.filter((s) => s.agent === 'core/a').at(-1)).toMatchObject({ engine: CODEX, model: 'solver' });
    expect(w.store.getSetting('engineSwitch:owner-next')).toBeUndefined();
  });

  it('keeps the choice that the user locked, also over a restart', async () => {
    const w = workspace();
    w.org.models.select('core/a', { adapter: CODEX, model: 'my-model', effort: 'high' });
    w.onTurn((turn) => refuse(turn));
    w.org.store.createWave({ waveId: 'w', goal: 'g' });
    w.org.store.createTask({ taskId: 't', waveId: 'w', projectId: 'core', title: 't', assignee: 'core/a', acceptanceCriteria: 'ok' });
    // The workspace closes after the refusal, before the other engine has done anything.
    await w.org.runWave('w', { maxTicks: 1 });
    expect(w.store.getTask('t')).toMatchObject({ status: 'ready' });
    await w.restart();
    w.org.models.refresh();
    expect(w.member('core/a')).toMatchObject({ engineKind: AGY, standInFor: 'codex-app-server/my-model', requestedModel: 'my-model' });
    // A team configuration is compared with the choice of the user, not with the engine that stands in.
    w.org.models.assertConfigurable('core/a', { adapter: CODEX, model: 'my-model' });
    expect(() => w.org.models.assertConfigurable('core/a', { adapter: AGY })).toThrow(/core\/a/);
    w.onTurn((turn, { taskId }) => done(turn, 'finished', taskId));
    expect(await w.org.runWave('w')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.member('core/a')).toMatchObject({ engineKind: CODEX, model: 'my-model', effort: 'high' });
    w.org.models.refresh();
    expect(w.member('core/a')).toMatchObject({ engineKind: CODEX, model: 'my-model', effort: 'high' });
  });

  it('returns to its own engine also when it was paused as the goal ended', async () => {
    const w = workspace();
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'finished', taskId));
    w.store.createWave({ waveId: 'w', goal: 'g' });
    w.store.createTask({ taskId: 't', waveId: 'w', projectId: 'core', title: 't', assignee: 'core/a', acceptanceCriteria: 'ok' });
    await w.org.runWave('w', { maxTicks: 1 });
    const active = (on: boolean) => w.org.topologyManager.setWorkerActive(w.store.getPrincipal('core/pm')!, 'active ' + on, { agentId: 'core/a', active: on });
    active(false);
    w.org.cancelWave('user:cli', 'cancel', 'w');
    // Nothing brings a paused member back.
    w.org.models.refresh();
    expect(w.store.getPrincipal('core/a')).toMatchObject({ active: false });
    active(true);
    w.org.models.refresh();
    expect(w.member('core/a')).toMatchObject({ engineKind: CODEX, model: 'solver', standInFor: undefined });
  });

  it.each([true, false])('takes over from the owner of a goal, with what it had already handed out (waiting for it: %s)', async (wait) => {
    const w = workspace({ lead: CODEX });
    w.onTurn((turn, { agent, taskId, nth }) => {
      if (agent === 'core/pm') {
        if (nth === 1) { w.call(agent, { action: 'delegate', agent: 'core/b', required: true, wait, text: 'part one' }); return refuse(turn); }
        return done(turn, turn.prompt.includes('part one is ready') ? 'summary' : 'part one is under way', taskId);
      }
      return done(turn, 'part one is ready', taskId);
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    const owner = w.turns.filter((t) => t.agent === 'core/pm');
    expect(owner.map((t) => t.engine)).toEqual(wait ? [CODEX, AGY] : [CODEX, AGY, AGY]);
    expect(owner[1]!.prompt).toContain('cyber_policy');
    // It received the part that Codex had assigned, and did not assign it again.
    expect(owner.at(-1)!.prompt).toContain('part one is ready');
    expect(w.turns.filter((t) => t.agent === 'core/b')).toHaveLength(1);
    // Its helper never saw a refusal, so it keeps its engine.
    expect(w.turns.find((t) => t.agent === 'core/b')!.engine).toBe(CODEX);
  });

  it('delivers a message again that arrived in the refused turn', async () => {
    const w = workspace();
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'finished', taskId));
    w.org.sendChannelMessage({ fromActor: 'user:cli', toAgentId: 'core/a', scopeId: 'project:core', body: 'keep the public API' });
    expect(await w.goal('core/a')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.prompt.includes('keep the public API'))).toEqual([true, true]);
  });

  it('goes on in the same private copy', async () => {
    const w = workspace();
    const seen: string[] = [];
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'core/pm') {
        if (nth === 1) { w.call(agent, { action: 'delegate', agent: 'core/a', required: true, worktree: true, text: 'change the readme' }); return done(turn, 'asked'); }
        return done(turn, 'all good', taskId);
      }
      const merged = /\[VERIFY_MERGE\] 本轮只验证合并版本 (\w+)/.exec(turn.prompt)?.[1];
      if (merged) {
        w.org.submitArtifact(w.store.getPrincipal(agent)!, 'verified', { taskId, attemptId: w.org.getActiveExecutionContextForAgent(agent)!.attemptId!,
          versionRef: merged, kind: 'git_commit', checksPassed: true, evidence: 'checked' });
        return done(turn, 'verified');
      }
      const dir = w.store.getTask(taskId)!.targetDir!;
      seen.push(dir);
      if (engine === CODEX) { writeFileSync(join(dir, 'README.md'), 'half\n'); return refuse(turn); }
      expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('half\n');
      writeFileSync(join(dir, 'README.md'), 'whole\n');
      return done(turn, 'changed', taskId, 'passed');
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    expect(new Set(seen).size).toBe(1);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(w.root);
    expect(readFileSync(join(w.root, 'README.md'), 'utf8')).toBe('whole\n');
  });

  it('starts the work itself when Codex refused only to report on it', async () => {
    const w = workspace();
    w.onTurn((turn, { engine, taskId, nth }) => {
      if (nth === 1) return done(turn, '');
      return engine === CODEX ? refuse(turn) : done(turn, 'finished', taskId);
    });
    expect(await w.goal('core/a')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, CODEX, AGY]);
    expect(w.turns[1]!.prompt).toContain('本轮仅补交一次报告');
    expect(w.turns[2]!.prompt).not.toContain('本轮仅补交一次报告');
  });

  it('follows the model that the user chose while the refused turn ran', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    w.onTurn((turn, { engine, taskId }) => {
      if (engine !== CODEX) return done(turn, 'finished', taskId);
      w.org.models.select('core/a', { adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'high' });
      return refuse(turn);
    });
    expect(await w.goal('core/a')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, CLAUDE]);
    expect(w.member('core/a')).toMatchObject({ engineKind: CLAUDE, model: 'claude-opus-5-6', standInFor: undefined });
  });

  it('takes the other engine when only the effort was changed while the refused turn ran', async () => {
    const w = workspace();
    w.onTurn((turn, { engine, taskId }) => {
      if (engine !== CODEX) return done(turn, 'finished', taskId);
      w.org.models.select('core/a', { adapter: CODEX, model: 'solver', effort: 'low' });
      return refuse(turn);
    });
    expect(await w.goal('core/a')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.member('core/a')).toMatchObject({ engineKind: CODEX, model: 'solver', effort: 'low' });
  });

  it('gives its opinion in a conversation, optional or not', async () => {
    const w = workspace();
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'chief') {
        if (nth === 1) {
          startAssignment(w.org, w.store.getPrincipal('chief')!, 'ask', { action: 'review', projectId: 'core', text: 'any defects?', required: true, members: [{ id: 'a' }] });
          startAssignment(w.org, w.store.getPrincipal('chief')!, 'ask too', { action: 'review', projectId: 'core', text: 'any ideas?', members: [{ id: 'b' }] });
        }
        return done(turn, 'summary', taskId);
      }
      return engine === CODEX ? refuse(turn) : done(turn, 'opinion of ' + agent, taskId, 'passed');
    });
    const { waveId } = await w.org.converse('chief', 'ask both', false);
    expect(await w.org.runWave(waveId!)).toMatchObject({ status: 'succeeded' });
    const summary = w.turns.filter((t) => t.agent === 'chief').at(-1)!.prompt;
    for (const text of ['opinion of core/a', 'opinion of core/b', 'engineSwitch 表示']) expect(summary).toContain(text);
    expect(['core/a', 'core/b'].map((id) => w.member(id).engineKind)).toEqual([CODEX, CODEX]);
  });

  it('does not go on when the user stops the goal', async () => {
    const w = workspace();
    w.onTurn((turn) => { w.org.cancelWave('user:cli', 'stop', 'w'); return refuse(turn); });
    expect(await w.goal('core/a')).toMatchObject({ status: 'cancelled' });
    expect(w.turns).toHaveLength(1);
    expect(w.store.listEventsAfter(0).some((e) => e.eventType === 'model.changed')).toBe(false);
  });
});

describe('refused work that the other engine cannot finish either', () => {
  /** The owner asks core/a for a review and then does `next` with each notice of a stop. */
  function review(w: ReturnType<typeof workspace>, next: (task: string, prompt: string, nth: number) => void, helper: (turn: Turn, who: Who) => unknown) {
    w.onTurn((turn, who) => {
      if (who.agent !== 'core/pm') return helper(turn, who);
      if (who.nth === 1) w.call('core/pm', { action: 'review', agent: 'core/a', required: true, text: 'review the kernel' });
      else next(w.store.listTasks({ waveId: 'w' }).find((t) => t.assignee === 'core/a')!.taskId, turn.prompt, who.nth);
      return done(turn, 'noted', who.nth > 1 && !w.store.listTasks({ waveId: 'w' }).some((t) => t.status === 'ready') ? who.taskId : undefined);
    });
  }
  const again = (taskId: string, members: Record<string, unknown>[]) => ({ action: 'review', members, required: true, text: 'review the kernel', taskIds: [taskId] });

  it('goes back to its owner, who may give it to a new member on a third engine once', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    review(w, (task, prompt, nth) => {
      if (nth > 2) return;
      expect(prompt).toContain('"refused":true');
      expect(prompt).toContain('agy-acp/gemini-4-neon-xhigh 接手');
      expect(prompt).toContain('可用 agy-acp、claude-code');
      expect(() => w.call('core/pm', again(task, [{ id: 'core/b' }]))).toThrow(/Codex 已拒绝/);
      expect(() => w.call('core/pm', again(task, [{ id: 'fresh' }]))).toThrow(/Codex 已拒绝/);
      expect(w.store.getPrincipal('core/fresh')).toBeNull();
      w.call('core/pm', again(task, [{ id: 'fresh', adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'high' }]));
      expect(() => w.call('core/pm', again(task, [{ id: 'other', adapter: CLAUDE }]))).toThrow(/不再派发/);
    }, (turn, { engine, taskId }) => engine === CODEX ? refuse(turn) :
      engine === AGY ? fail(turn, 'AGY_INCOMPLETE', { nativeStatus: 'max_tokens', message: 'AGY 未完成本轮回复（max_tokens）。' }) : done(turn, 'the review', taskId, 'passed'));
    expect(await w.goal()).toMatchObject({ status: 'succeeded', interruptions: { total: 1, covered: 1 } });
    expect(w.turns.filter((t) => t.agent !== 'core/pm').map((t) => [t.agent, t.engine]))
      .toEqual([['core/a', CODEX], ['core/a', AGY], ['core/fresh', CLAUDE]]);
  });

  it('goes back to Chief when it was asked in a conversation', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'chief') {
        if (nth === 1) startAssignment(w.org, w.store.getPrincipal('chief')!, 'ask', { action: 'review', projectId: 'core', text: 'any defects?', required: true, members: [{ id: 'a' }] });
        if (nth === 2) {
          expect(turn.prompt).toContain('"refused":true');
          const [asked] = w.store.listTasks().filter((t) => t.assignee === 'core/a');
          w.call('chief', { action: 'review', members: [{ id: 'fresh', adapter: CLAUDE }], required: true, text: 'any defects?', taskIds: [asked!.taskId] });
        }
        return done(turn, 'summary', nth === 3 ? taskId : undefined);
      }
      return engine === CODEX ? refuse(turn) : engine === AGY ? fail(turn, 'AGY_PROMPT_FAILED') : done(turn, 'none found', taskId, 'passed');
    });
    const { waveId } = await w.org.converse('chief', 'ask', false);
    expect(await w.org.runWave(waveId!)).toMatchObject({ status: 'succeeded' });
    expect(w.turns.at(-1)!.prompt).toContain('none found');
  });

  it('ends there when the other engine refuses it too', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    let told = '';
    review(w, (task, prompt) => {
      told = prompt;
      expect(() => w.call('core/pm', again(task, [{ id: 'fresh', adapter: CLAUDE }]))).toThrow(/重放/);
    }, (turn, { engine }) => engine === CODEX ? refuse(turn) : fail(turn, 'AGY_INCOMPLETE', { nativeStatus: 'refusal', message: 'AGY 未完成本轮回复（refusal）。' }));
    expect(await w.goal()).toMatchObject({ status: 'failed', interruptions: { total: 1, covered: 0 } });
    expect(told).toContain('禁止重放被拒请求');
    expect(told).not.toContain('"refused":true');
    expect(w.turns.filter((t) => t.agent !== 'core/pm').map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.org.buildWorkspaceSnapshot().tasks.find((t) => t.assignee === 'core/a')!.turnError)
      .toBe('Codex 因 cyber_policy 中止后，由 agy-acp/gemini-4-neon-xhigh 接手，本轮仍未完成。AGY 未完成本轮回复（refusal）。');
  });

  it('goes to its owner at once on a computer without the other engine', async () => {
    const w = workspace({ engines: [CODEX, CLAUDE], lead: CLAUDE });
    review(w, (task, prompt, nth) => {
      if (nth > 2) return;
      expect(prompt).toContain('本机没有备用引擎 agy-acp');
      expect(prompt).toContain('可用 claude-code');
      w.call('core/pm', again(task, [{ id: 'fresh', adapter: CLAUDE }]));
    }, (turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'the review', taskId, 'passed'));
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    expect(w.turns.filter((t) => t.agent !== 'core/pm').map((t) => t.engine)).toEqual([CODEX, CLAUDE]);
  });

  it('goes to its owner when the other engine does not start', async () => {
    const w = workspace();
    let told = '';
    review(w, (_task, prompt) => { told = prompt; }, (turn) => refuse(turn));
    const provider = w.org.getProvider(AGY), start = provider.openSession.bind(provider);
    provider.openSession = async (input) => {
      if (input.hostSessionId.endsWith('core/a')) throw new AdapterCapabilityError(AGY, 'no protocol');
      return start(input);
    };
    expect(await w.goal()).toMatchObject({ status: 'failed' });
    expect(told).toContain('备用引擎 agy-acp/gemini-4-neon-xhigh 未能启动');
    expect(w.turns.filter((t) => t.agent === 'core/pm')).toHaveLength(2);
  });

  it('waits for another model when the other engine has no quota left, and then goes on with that one', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : engine === AGY ? fail(turn, 'AGY_RESOURCE_EXHAUSTED') : done(turn, 'finished', taskId));
    expect(await w.goal('core/a')).toMatchObject({ status: 'awaiting_human', reason: 'model_selection' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.org.models.holds).toMatchObject([{ agentId: 'core/a', current: 'agy-acp/gemini-4-neon-xhigh', reason: 'quota' }]);
    w.org.models.select('core/a', { adapter: CLAUDE, model: 'claude-opus-5-6' });
    expect(await w.org.runWave('w')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY, CLAUDE]);
    // The user chose this model for the member. It is not taken back when the goal ends.
    expect(w.member('core/a')).toMatchObject({ engineKind: CLAUDE, standInFor: undefined });
  });

  it('frees a member that waited for the other engine once its goal is cancelled', async () => {
    const w = workspace();
    w.onTurn((turn, { engine }) => engine === CODEX ? refuse(turn) : fail(turn, 'AGY_RESOURCE_EXHAUSTED'));
    await w.goal('core/a');
    w.org.cancelWave('user:cli', 'stop', 'w');
    expect(w.org.models.holds).toEqual([]);
    expect(w.member('core/a')).toMatchObject({ engineKind: CODEX, model: 'solver', standInFor: undefined });
    w.onTurn((turn, { taskId }) => done(turn, 'finished', taskId));
    expect(await w.goal('core/a', 'next')).toMatchObject({ status: 'succeeded' });
  });
});

describe('the engine that takes over', () => {
  it('does nothing when it is turned off', async () => {
    const w = workspace({ defaults: 'cyberPolicy: false' });
    w.onTurn((turn) => refuse(turn));
    expect(await w.goal('core/a')).toMatchObject({ status: 'failed' });
    expect(w.turns).toHaveLength(1);
    expect(w.org.buildWorkspaceSnapshot().tasks[0]!.turnError).toBe('Codex 因内容安全策略中止本轮（cyber_policy）。已关闭自动换引擎，任务未完成。');
    expect(w.org.models.profiles().cyberPolicy).toBe(false);
  });

  it('is the configured one, and a choice of the engine alone takes its default model', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE], defaults: 'cyberPolicy: { adapter: claude-code }' });
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'finished', taskId));
    expect(await w.goal('core/a')).toMatchObject({ status: 'succeeded' });
    expect(w.sessions.at(-1)).toEqual({ agent: 'core/a', engine: CLAUDE, model: 'claude-opus-5-6', effort: 'high' });
  });

  it('is asked once when it is Codex with a different model', async () => {
    const w = workspace({ defaults: 'cyberPolicy: { adapter: codex-app-server, model: gpt-mini, effort: low }' });
    w.onTurn((turn) => refuse(turn));
    expect(await w.goal('core/a')).toMatchObject({ status: 'failed' });
    expect(w.sessions.map((s) => s.model)).toEqual(['solver', 'gpt-mini']);
    expect(w.store.getSetting('turnError:owner-w')).toContain('备用引擎同样被拒');
  });

  it('is written to the configuration file and read back, with its comments kept', () => {
    const w = workspace();
    const { models } = w.org;
    expect(models.profiles().cyberPolicy).toEqual({ adapter: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
    models.refresh({ scope: 'cyberPolicy', choice: { adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'max' } });
    expect(models.profiles().cyberPolicy).toEqual({ adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'max' });
    models.refresh({ scope: 'cyberPolicy', choice: false });
    expect(models.profiles().cyberPolicy).toBe(false);
    const yaml = readFileSync(w.configFile, 'utf8');
    expect(yaml).toMatch(/^# team/);
    expect(yaml).toMatch(/cyberPolicy: false/);
    models.refresh({ scope: 'cyberPolicy', choice: { adapter: AGY } });
    expect(models.profiles()).toMatchObject({ cyberPolicy: { adapter: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' }, worker: { adapter: CODEX } });
    expect(() => models.refresh({ scope: 'cyberPolicy', choice: { adapter: 'other' } })).toThrow();
  });

  it('has its default in a workspace saved by an earlier release', async () => {
    const w = workspace();
    const { cyberPolicy: _new, ...defaults } = w.org.config.defaults;
    w.store.setSetting('config', { ...w.org.config, defaults } as ResolvedAgoraConfig);
    w.store.setSetting('configFile', undefined);
    await w.restart();
    expect(w.org.models.profiles().cyberPolicy).toEqual({ adapter: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
  });

  it('never replaces a reviewer that a technical review asked for', async () => {
    const w = workspace();
    w.onTurn((turn) => refuse(turn));
    w.store.setSetting('kb.wave:w', {});
    expect(await w.goal('core/a')).toMatchObject({ status: 'failed' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX]);
    expect(w.store.getSetting('turnError:owner-w')).toContain('技术评审须由指定引擎完成');
  });
});
