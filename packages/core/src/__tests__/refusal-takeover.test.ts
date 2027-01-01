// Codex refuses work with `cyber_policy`. The member goes on with the task on another engine and keeps it, and the goal goes on.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { AdapterCapabilityError, type OpenSessionInput } from '@agora/adapters';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import type { ProductionEngineKind, ResolvedAgoraConfig } from '@agora/protocol';
import { openWorkspace } from '../index.js';
import { startAssignment } from '../org/staffing.js';
import { collaborate } from '../runtime/collaborate.js';
import { inspectTask } from '../panel.js';
import { addWorker, git } from './reliability-fixtures.js';

type Turn = Parameters<ScriptedTurnHandler>[0];
type Who = { agent: string; engine: ProductionEngineKind; taskId: string; nth: number };
const CODEX = 'codex-app-server', AGY = 'agy-acp', CLAUDE = 'claude-code';

const done = (turn: Turn, text: string, taskId?: string, verdict = '') => turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, timestamp: Date.now(),
  finalText:text,report:taskId?{assessment:verdict?[verdict as 'passed'|'failed']:undefined}:undefined });
const fail = (turn: Turn, code: string, extra: { nativeStatus?: string; message?: string } = {}) => turn.emit({ type: 'turn.failed',
  hostSessionId: turn.hostSessionId, turnId: turn.turnId, code, message: 'private provider text', retriable: false, timestamp: Date.now(), ...extra });
const refuse = (turn: Turn) => fail(turn, 'CODEX_CYBER_POLICY');

/** One mock for each engine, so that a test sees which engine ran a turn. */
function workspace(options: { engines?: ProductionEngineKind[]; defaults?: string; lead?: ProductionEngineKind } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-refusal-')));
  const root = join(dir, 'repo'), configFile = join(root, 'agora.config.yaml');
  mkdirSync(root);
  const lead = options.lead ?? AGY;
  writeFileSync(configFile, ['# team', 'defaults:', '  worker: { default: { adapter: codex-app-server } }', ...(options.defaults ? ['  ' + options.defaults] : [])]
    .join('\n') + '\n');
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
  // The owner of a goal, and two members with models of their own, as Chief would name them.
  addWorker(org, 'lead', { engineKind: lead, model: 'lead-model' });
  addWorker(org, 'a', { engineKind: CODEX, model: 'solver', effort: 'max' });
  addWorker(org, 'b', { engineKind: CODEX });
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
      collaborate(org, org.store.getPrincipal(id)!, 'c' + Math.random(), {required:true,...args}) as { taskIds: string[] },
    async goal(assignee = 'lead', wave = 'w', extra: Record<string, unknown> = {}) {
      org.store.createWave({ waveId: wave, goal: 'ship it' });
      org.store.createTask({ taskId: 'owner-' + wave, waveId: wave, projectId: 'main', title: 'ship it', assignee, acceptanceCriteria: 'ok', ...extra });
      return org.runWave(wave);
    },
    async restart() { await org.shutdown(); org = open(); },
  };
}

describe('a member whose work Codex refuses', () => {
  it('finishes the same task on Gemini Neon xhigh, and keeps that engine', async () => {
    const w = workspace();
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'lead') {
        if (nth === 1) { w.call(agent, { action: 'review', agent: 'a', text: 'review the kernel' }); return done(turn, 'asked'); }
        return done(turn, 'all good', taskId);
      }
      if (engine === CODEX) return refuse(turn);
      return done(turn, 'the review', taskId, 'passed');
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    const review = w.store.listTasks({ waveId: 'w' }).find((t) => t.assignee === 'a')!;
    expect(w.store.listAttempts(review.taskId).map((a) => a.status)).toEqual(['failed', 'succeeded']);
    expect(w.sessions.filter((s) => s.agent === 'a')).toEqual([
      { agent: 'a', engine: CODEX, model: 'solver', effort: 'max' },
      { agent: 'a', engine: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' },
    ]);
    // The other engine hears why it was called, and gets the task as it was given.
    const [, second] = w.turns.filter((t) => t.agent === 'a');
    expect(second!.prompt).toContain('review the kernel');
    expect(second!.prompt).toContain('cyber_policy');
    expect(second!.prompt).toContain('不要改写要求来绕过限制');
    // The owner is not woken for the refusal, only for the result.
    expect(w.turns.filter((t) => t.agent === 'lead')).toHaveLength(2);
    expect(w.turns.map((t) => t.prompt).join('')).not.toContain('private provider text');
    expect(w.org.buildWorkspaceSnapshot().tasks.find((t) => t.taskId === review.taskId)).toMatchObject({ status: 'succeeded' });
    expect(inspectTask(w.org, review.taskId, false).timeline.map((l) => l.label)).toContain('换引擎 · codex-app-server/solver → agy-acp/gemini-4-neon-xhigh');
    expect(w.member('a')).toMatchObject({ engineKind: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
  });

  it('stays on the other engine for later work, also when the configuration changes', async () => {
    const w = workspace();
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'lead') {
        if (nth < 3) { w.call(agent, { action: 'review', agent: 'a', text: 'review part ' + nth }); return done(turn, 'asked'); }
        return done(turn, 'all good', taskId);
      }
      if (engine === CODEX) return refuse(turn);
      // A changed configuration is applied to every member. It still names Codex for this one.
      if (taskId !== 'owner-next') w.org.models.refresh({ scope: 'claude', choice: { adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'max' } });
      return done(turn, 'the review', taskId, 'passed');
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    // The second part of the goal does not go through Codex again.
    expect(w.turns.filter((t) => t.agent === 'a').map((t) => t.engine)).toEqual([CODEX, AGY, AGY]);
    expect(w.member('a')).toMatchObject({ engineKind: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' });
    // Nor does a goal after it.
    expect(await w.goal('a', 'next')).toMatchObject({ status: 'succeeded' });
    expect(w.sessions.filter((s) => s.agent === 'a').at(-1)).toMatchObject({ engine: AGY, model: 'gemini-4-neon-xhigh' });
  });

  it('keeps the other engine over a restart, until the user chooses a model again', async () => {
    const w = workspace();
    w.org.models.select('a', { adapter: CODEX, model: 'my-model', effort: 'low' });
    w.onTurn((turn) => {
      // The same model once more: the other engine takes over all the same.
      w.org.models.select('a', { adapter: CODEX, model: 'my-model', effort: 'high' });
      return refuse(turn);
    });
    w.org.store.createWave({ waveId: 'w', goal: 'g' });
    w.org.store.createTask({ taskId: 't', waveId: 'w', projectId: 'main', title: 't', assignee: 'a', acceptanceCriteria: 'ok' });
    // The workspace closes after the refusal, before the other engine has done anything.
    await w.org.runWave('w', { maxTicks: 1 });
    expect(w.store.getTask('t')).toMatchObject({ status: 'ready' });
    await w.restart();
    w.org.models.refresh();
    expect(w.member('a')).toMatchObject({ engineKind: AGY, model: 'gemini-4-neon-xhigh' });
    w.onTurn((turn, { taskId }) => done(turn, 'finished', taskId));
    expect(await w.org.runWave('w')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.member('a')).toMatchObject({ engineKind: AGY });
    w.org.models.select('a', { adapter: CODEX, model: 'my-model', effort: 'high' });
    w.org.models.refresh();
    expect(w.member('a')).toMatchObject({ engineKind: CODEX, model: 'my-model', effort: 'high' });
  });

  it('takes over from the owner of a goal, with what it had already handed out', async () => {
    const w = workspace({ lead: CODEX });
    w.onTurn((turn, { agent, taskId, nth }) => {
      if (agent === 'lead') {
        if (nth === 1) { w.call(agent, { action: 'delegate', agent: 'b', text: 'part one' }); return refuse(turn); }
        return done(turn, turn.prompt.includes('part one is ready') ? 'summary' : 'part one is under way', taskId);
      }
      return done(turn, 'part one is ready', taskId);
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    const owner = w.turns.filter((t) => t.agent === 'lead');
    // What it handed out runs in the background: the owner hears that it is under way, and then its result.
    expect(owner.map((t) => t.engine)).toEqual([CODEX, AGY, AGY]);
    expect(owner[1]!.prompt).toContain('cyber_policy');
    // It received the part that Codex had assigned, and did not assign it again.
    expect(owner.at(-1)!.prompt).toContain('part one is ready');
    expect(w.turns.filter((t) => t.agent === 'b')).toHaveLength(1);
    // Its helper never saw a refusal, so it keeps its engine.
    expect(w.turns.find((t) => t.agent === 'b')!.engine).toBe(CODEX);
  });

  it('delivers a message again that arrived in the refused turn', async () => {
    const w = workspace();
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'finished', taskId));
    w.org.sendChannelMessage({ fromActor: 'user:cli', toAgentId: 'a', scopeId: 'project:main', body: 'keep the public API' });
    expect(await w.goal('a')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.prompt.includes('keep the public API'))).toEqual([true, true]);
  });

  it('goes on in the same directory, with what the refused turn left there', async () => {
    const w = workspace();
    const seen: string[] = [];
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'lead') {
        if (nth === 1) { w.call(agent, { action: 'delegate', agent: 'a', text: 'change the readme' }); return done(turn, 'asked'); }
        return done(turn, 'all good', taskId);
      }
      const dir = w.store.getTask(taskId)!.targetDir ?? w.root;
      seen.push(dir);
      if (engine === CODEX) { writeFileSync(join(dir, 'README.md'), 'half\n'); return refuse(turn); }
      expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('half\n');
      writeFileSync(join(dir, 'README.md'), 'whole\n');
      return done(turn, 'changed', taskId, 'passed');
    });
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    expect(seen).toEqual([w.root, w.root]);
    expect(readFileSync(join(w.root, 'README.md'), 'utf8')).toBe('whole\n');
  });

  it('follows the model that the user chose while the refused turn ran', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    w.onTurn((turn, { engine, taskId }) => {
      if (engine !== CODEX) return done(turn, 'finished', taskId);
      w.org.models.select('a', { adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'high' });
      return refuse(turn);
    });
    expect(await w.goal('a')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, CLAUDE]);
    expect(w.member('a')).toMatchObject({ engineKind: CLAUDE, model: 'claude-opus-5-6' });
  });

  it('does not go on when the user stops the goal', async () => {
    const w = workspace();
    w.onTurn((turn) => { w.org.cancelWave('user:cli', 'stop', 'w'); return refuse(turn); });
    expect(await w.goal('a')).toMatchObject({ status: 'cancelled' });
    expect(w.turns).toHaveLength(1);
    expect(w.store.listEventsAfter(0).some((e) => e.eventType === 'model.changed')).toBe(false);
  });
});

describe('refused work that the other engine cannot finish either', () => {
  /** The owner asks core/a for a review and then does `next` with each notice of a stop. */
  function review(w: ReturnType<typeof workspace>, next: (prompt: string, nth: number) => void, helper: (turn: Turn, who: Who) => unknown) {
    w.onTurn((turn, who) => {
      if (who.agent !== 'lead') return helper(turn, who);
      if (who.nth === 1) w.call('lead', { action: 'review', agent: 'a', text: 'review the kernel' });
      else next(turn.prompt, who.nth);
      return done(turn, 'noted', who.nth > 1 && !w.store.listTasks({ waveId: 'w' }).some((t) => t.status === 'ready') ? who.taskId : undefined);
    });
  }
  const again = (members: Record<string, unknown>[]) => ({ action: 'review', members, text: 'review the kernel' });

  it('goes back to its owner with the reason, and the owner may ask a member on a third engine', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    review(w, (prompt, nth) => {
      if (nth > 2) return;
      expect(prompt).toContain('"status":"failed","reason":"AGY 未完成本轮回复（max_tokens）。"');
      expect(prompt).toContain('带 reason 的任务没有交付');
      w.call('lead', again([{ id: 'fresh', adapter: CLAUDE, model: 'claude-opus-5-6', effort: 'high' }]));
    }, (turn, { engine, taskId }) => engine === CODEX ? refuse(turn) :
      engine === AGY ? fail(turn, 'AGY_INCOMPLETE', { nativeStatus: 'max_tokens', message: 'AGY 未完成本轮回复（max_tokens）。' }) : done(turn, 'the review', taskId, 'passed'));
    // The goal ends with what its owner delivered. The stopped review stays on record.
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    expect(w.turns.filter((t) => t.agent !== 'lead').map((t) => [t.agent, t.engine]))
      .toEqual([['a', CODEX], ['a', AGY], ['main/fresh', CLAUDE]]);
    expect(w.org.buildWorkspaceSnapshot().tasks.find((t) => t.assignee === 'a')).toMatchObject({ status: 'failed' });
  });

  it('tells Chief when it was asked in a conversation, and Chief may ask a member on a third engine', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    w.onTurn((turn, { agent, engine, taskId, nth }) => {
      if (agent === 'chief') {
        if (nth === 1) startAssignment(w.org, w.store.getPrincipal('chief')!, 'ask', { action: 'review', text: 'any defects?', members: [{ id: 'a' }] });
        if (nth === 2) {
          // Chief hears why the opinion did not come, and decides.
          expect(turn.prompt).toContain('"status":"failed","reason":');
          w.call('chief', { action: 'review', members: [{ id: 'fresh', adapter: CLAUDE }], text: 'any defects?' });
        }
        return done(turn, 'summary', nth === 3 ? taskId : undefined);
      }
      return engine === CODEX ? refuse(turn) : engine === AGY ? fail(turn, 'AGY_PROMPT_FAILED') : done(turn, 'none found', taskId, 'passed');
    });
    const { waveId } = await w.org.converse('chief', 'ask');
    expect(await w.org.runWave(waveId!)).toMatchObject({ status: 'succeeded' });
    expect(w.turns.filter((t) => t.agent !== 'chief').map((t) => [t.agent, t.engine]))
      .toEqual([['a', CODEX], ['a', AGY], ['main/fresh', CLAUDE]]);
    expect(w.turns.at(-1)!.prompt).toContain('none found');
  });

  it('ends there when the other engine refuses it too', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    let told = '';
    review(w, (prompt) => { told = prompt; },
      (turn, { engine }) => engine === CODEX ? refuse(turn) : fail(turn, 'AGY_INCOMPLETE', { nativeStatus: 'refusal', message: 'AGY 未完成本轮回复（refusal）。' }));
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    expect(told).toContain('"reason":"AGY 未完成本轮回复（refusal）。"');
    // Neither engine is asked a third time.
    expect(w.turns.filter((t) => t.agent !== 'lead').map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.org.buildWorkspaceSnapshot().tasks.find((t) => t.assignee === 'a')!.turnError).toBe('AGY 未完成本轮回复（refusal）。');
  });

  it('goes to its owner at once on a computer without the other engine', async () => {
    const w = workspace({ engines: [CODEX, CLAUDE], lead: CLAUDE });
    review(w, (prompt, nth) => {
      if (nth > 2) return;
      expect(prompt).toContain('本机没有备用引擎 agy-acp');
      w.call('lead', again([{ id: 'fresh', adapter: CLAUDE }]));
    }, (turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'the review', taskId, 'passed'));
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    expect(w.turns.filter((t) => t.agent !== 'lead').map((t) => t.engine)).toEqual([CODEX, CLAUDE]);
    expect(w.member('a')).toMatchObject({ engineKind: CODEX, model: 'solver' });
  });

  it('goes to its owner when the other engine does not start', async () => {
    const w = workspace();
    let told = '';
    review(w, (prompt) => { told = prompt; }, (turn) => refuse(turn));
    const provider = w.org.getProvider(AGY), start = provider.openSession.bind(provider);
    provider.openSession = async (input) => {
      if (input.hostSessionId.endsWith('a')) throw new AdapterCapabilityError(AGY, 'no protocol');
      return start(input);
    };
    expect(await w.goal()).toMatchObject({ status: 'succeeded' });
    const reason = w.store.getSetting<string>('startupError:' + w.store.listTasks({ waveId: 'w' }).find((t) => t.assignee === 'a')!.taskId);
    expect(reason).toBeTruthy();
    expect(told).toContain(JSON.stringify(reason).slice(1, -1));
    expect(w.turns.filter((t) => t.agent === 'lead')).toHaveLength(2);
  });

  it('waits for another model when the other engine has no quota left, and then goes on with that one', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE] });
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : engine === AGY ? fail(turn, 'AGY_RESOURCE_EXHAUSTED') : done(turn, 'finished', taskId));
    expect(await w.goal('a')).toMatchObject({ status: 'awaiting_human', reason: 'model_selection' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY]);
    expect(w.org.models.holds).toMatchObject([{ agentId: 'a', current: 'agy-acp/gemini-4-neon-xhigh', reason: 'quota' }]);
    w.org.models.select('a', { adapter: CLAUDE, model: 'claude-opus-5-6' });
    expect(await w.org.runWave('w')).toMatchObject({ status: 'succeeded' });
    expect(w.turns.map((t) => t.engine)).toEqual([CODEX, AGY, CLAUDE]);
    expect(w.member('a')).toMatchObject({ engineKind: CLAUDE });
  });
});

describe('the engine that takes over', () => {
  it('does nothing when it is turned off', async () => {
    const w = workspace({ defaults: 'cyberPolicy: false' });
    w.onTurn((turn) => refuse(turn));
    expect(await w.goal('a')).toMatchObject({ status: 'failed' });
    expect(w.turns).toHaveLength(1);
    expect(w.org.buildWorkspaceSnapshot().tasks[0]!.turnError).toBe('Codex 因内容安全策略中止本轮（cyber_policy）。已关闭自动换引擎，任务未完成。');
    expect(w.org.models.profiles().cyberPolicy).toBe(false);
  });

  it('is the configured one, and a choice of the engine alone takes its default model', async () => {
    const w = workspace({ engines: [CODEX, AGY, CLAUDE], defaults: 'cyberPolicy: { adapter: claude-code }' });
    w.onTurn((turn, { engine, taskId }) => engine === CODEX ? refuse(turn) : done(turn, 'finished', taskId));
    expect(await w.goal('a')).toMatchObject({ status: 'succeeded' });
    expect(w.sessions.at(-1)).toEqual({ agent: 'a', engine: CLAUDE, model: 'claude-opus-5-6', effort: 'high' });
  });

  it('is asked once when it is Codex with a different model', async () => {
    const w = workspace({ defaults: 'cyberPolicy: { adapter: codex-app-server, model: gpt-mini, effort: low }' });
    w.onTurn((turn) => refuse(turn));
    expect(await w.goal('a')).toMatchObject({ status: 'failed' });
    expect(w.sessions.map((s) => s.model)).toEqual(['solver', 'gpt-mini']);
    expect(w.store.getSetting('turnError:owner-w')).toContain('同样被拒');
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
    expect(models.profiles()).toMatchObject({ cyberPolicy: { adapter: AGY, model: 'gemini-4-neon-xhigh', effort: 'xhigh' } });
    expect(() => models.refresh({ scope: 'cyberPolicy', choice: { adapter: 'other' } })).toThrow();
  });


});

it.each(['recover','repeat','after tools'])('bounds AGY HTTP retries and preserves a resumable task (%s)',async mode=>{
  const a=workspace();
  a.onTurn((turn,{nth,taskId})=>{
    const fields={hostSessionId:turn.hostSessionId,turnId:turn.turnId,timestamp:Date.now()};
    if (nth===1 && mode==='after tools')
      turn.emit({...fields,type:'tool.started',toolCallId:'compile',toolName:'shell',source:'native',input:{}});
    if (nth===1 || (nth===2 && mode==='repeat')) {
      turn.emit({...fields,type:'turn.failed',code:'AGY_TRANSPORT',message:'AGY 请求暂时失败（HTTP 404）。',nativeStatus:'HTTP 404',retriable:true});
    } else {
      expect(turn.prompt).toContain('先检查已有文件');
      done(turn,'verified',taskId);
    }
  });
  const result=await a.goal();
  expect(a.turns).toHaveLength(mode==='after tools'?1:2);
  expect(a.store.listDirectoryLocks()).toHaveLength(0);
  if (mode!=='recover') {
    expect(result.status).toBe('paused');
    expect(a.store.listArtifacts()).toHaveLength(0);
    a.org.waitGroupEngine.unpauseTask('user:cli','continue','owner-w');
    expect((await a.org.runWave('w')).status).toBe('succeeded');
  } else expect(result.status).toBe('succeeded');
});
