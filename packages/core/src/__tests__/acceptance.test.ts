import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TaskSchema, WaveRunSummarySchema } from '@agora/protocol';
import { acceptanceHistory, acceptanceContext, collaborate, goalAcceptance } from '../index.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

const criteria = [
  { id: 'C1', title: '下载', method: '字节一致', owner: 'dev' },
  { id: 'C2', title: 'ZIP', method: '解压清单', owner: 'qa', independent: true },
  { id: 'C3', title: '手机', method: '下载并打开', owner: 'qa', independent: true, environment: '真机' },
  { id: 'N', title: '建议', method: '可读性', owner: 'dev', required: false },
];
const defect = { steps: '解压', expected: '保留空目录', actual: '丢失空目录' };
const check = (id: string, build = 'V1', extra: object = {}) => ({
  id,
  build,
  environment: 'macOS',
  outcome: 'passed',
  evidence: '已核对',
  ...extra,
});

function fixture() {
  const env = makeGitWorkspace();
  const { org } = env,
    { store } = org;
  for (const id of ['lead', 'dev', 'qa']) addWorker(org, id);
  const waveId = 'wave-check',
    taskId = 'task-main';
  store.createWave({ waveId, goal: '验收' });
  store.createTask({
    waveId,
    taskId,
    projectId: 'main',
    assignee: 'lead',
    title: '交付',
    acceptanceCriteria: '测试',
    repoWrite: false,
  });
  const call = (actor: string, action: string, args: object = {}, commandId = randomUUID()) =>
    collaborate(org, store.getPrincipal(actor)!, commandId, { action, text: action, ...args }) as { taskIds: string[] };
  const root = () => store.getTask(taskId)!;
  const facts = () => acceptanceContext(store, root())!;
  function run(handler: (id: string) => void) {
    const errors: unknown[] = [];
    env.setTurnHandler(async t => {
      try {
        handler(t.hostSessionId.split(':').at(-1)!);
      } catch (e) {
        errors.push(e);
      }
      t.emit({
        type: 'turn.completed',
        hostSessionId: t.hostSessionId,
        turnId: t.turnId,
        timestamp: env.clock.now(),
        finalText: '回复',
      });
    });
    return org.runWave(waveId, { maxTicks: 40 }).then(result => {
      if (errors.length) throw errors[0];
      return result;
    });
  }
  return { env, org, store, call, waveId, taskId, root, facts, run };
}

it('binds reviews to a specific artifact, fixes two findings independently and restores the final receipt', async () => {
  const { env, org, store, call, waveId, taskId, facts, root, run } = fixture();
  let round = 0,
    original = '',
    fixed = '';
  const ids = ['C1', 'C2', 'C3'];
  const issue = (actual: string) => ({ ...defect, actual });
  const result = await run(actor => {
    if (actor === 'lead') {
      const assign = (action: string, agent: string, checkIds: string[], extra: object = {}) =>
        call(actor, action, { agent, checkIds, required: true, ...extra }).taskIds[0]!;
      switch (++round) {
        case 1: {
          const cmd = randomUUID();
          call(actor, 'plan', { criteria }, cmd);
          call(actor, 'plan', { criteria }, cmd);
          expect(facts().seq).toBe(1);
          expect(() => call(actor, 'plan', { criteria: criteria.slice(0, 2), expectedSeq: 1 })).toThrow();
          original = assign('delegate', 'dev', ids);
          return;
        }
        case 2:
          expect(facts()).toMatchObject({ total: 3, passed: 1, open: 0 });
          expect(() => assign('review', 'dev', ['C2'], { reviewOf: original })).toThrow();
          expect(() => assign('review', 'qa', ['C2'])).toThrow();
          assign('review', 'qa', ['C2'], { reviewOf: original });
          return;
        case 3:
          expect(facts()).toMatchObject({ state: 'failed', open: 2, passed: 1 });
          fixed = assign('delegate', 'dev', ids, { followUp: original });
          return;
        case 4:
          expect(facts()).toMatchObject({ state: 'retest', open: 2 });
          expect(() => assign('review', 'qa', ['C2'], { reviewOf: original })).toThrow();
          assign('review', 'qa', ['C2'], { reviewOf: fixed });
          return;
        case 5:
          expect(facts()).toMatchObject({ state: 'retest', open: 2 });
          assign('review', 'qa', ['C2', 'C3'], { reviewOf: fixed });
          return;
        case 6:
          expect(facts()).toMatchObject({ state: 'retest', open: 1, passed: 1 });
          assign('review', 'qa', ['C2', 'C3'], { reviewOf: fixed });
          return;
        default:
          expect(facts()).toMatchObject({ state: 'ready', open: 0, passed: 3 });
          call(actor, 'report', { assessment: ['passed'] });
      }
    } else if (actor === 'dev') {
      expect(() => call(actor, 'plan', { criteria })).toThrow();
      expect(() => call(actor, 'report', { checks: [check('N')] })).toThrow();
      const v = round === 1 ? 'V1' : 'V2';
      if (round === 3) expect(() => call(actor, 'report', { checks: [check('C2', v, { resolves: ['F1'] })] })).toThrow();
      call(actor, 'report', { checks: [check('C1', v, { outcome: 'failed' })] });
      call(actor, 'report', {
        checks: [
          check('C1', v),
          check('C2', v, round === 3 ? { addresses: ['F1', 'F2'] } : {}),
          check('C3', v, { outcome: 'unverified', evidence: '缺设备' }),
        ],
      });
    } else {
      expect(actor).toBe('qa');
      if (round === 2)
        call(actor, 'report', { checks: [check('C2', 'V1', { outcome: 'failed', findings: [issue('缺目录'), issue('乱码')] })] });
      else if (round === 4) call(actor, 'report', { checks: [check('C2', 'V1', { resolves: ['F1'] })] });
      else
        call(actor, 'report', {
          checks: [
            check('C2', 'V2', { resolves: [round === 5 ? 'F1' : 'F2'] }),
            check('C3', 'V2', { environment: round === 5 ? '模拟器' : '真机' }),
          ],
        });
    }
  });
  expect(round).toBe(7);
  expect(result).toMatchObject({
    status: 'succeeded',
    exitCode: 0,
    acceptance: { state: 'passed', passed: 3, total: 3, open: 0 },
  });
  WaveRunSummarySchema.parse(result);
  const events = acceptanceHistory(store, root())!.events;
  expect(events.flatMap(e => e.notes).join(' ')).toContain('实测环境不符');
  const snapshot = org.buildWorkspaceSnapshot('tui');
  for (const task of snapshot.tasks) TaskSchema.parse(task);
  expect(snapshot.tasks.find(t => t.checkReceipt?.findings.length === 2)?.checkReceipt?.open).toEqual([]);
  await env.restart();
  expect(env.org.waveTracker.evaluateWaveSummary(waveId).acceptance).toEqual(result.acceptance);
  expect(acceptanceHistory(env.org.store, env.org.store.getTask(taskId)!)!.events).toEqual(events);
  env.org.store.updateTask(taskId, { bumpRevision: true, status: 'ready' });
  expect(env.org.buildWorkspaceSnapshot('tui').tasks.find(t => t.taskId === taskId)?.acceptance).toBeUndefined();
});

it.each([
  ['同意延期 C3', 'deferred'],
  ['可以', 'unverified'],
  ['同意延期 C2', 'unverified'],
])('requires the exact user decision for a deferral (%s)', async (answer, state) => {
  const { org, store, call, facts, run } = fixture();
  const first = await run(actor => {
    call(actor, 'plan', { criteria: [criteria[2]] });
    call(actor, 'blocked', { user: true, defer: { id: 'C3', reason: '暂无设备', owner: 'qa', due: '发布前' } });
  });
  expect(first.acceptance?.state).toBe('decision');
  const input = store.listUserInputs({ status: 'pending' })[0]!;
  const args = { inputId: input.inputId, answers: { answer: [answer] } };
  await expect(org.answerUserInput('agent:lead', 'bad', args)).rejects.toThrow();
  expect(facts().state).toBe('decision');
  await org.answerUserInput('user:cli', 'accept', args);
  await org.answerUserInput('user:cli', 'accept', args);
  expect(facts().state).toBe(state);
  const result = await run(actor => {
    call(actor, 'report', { assessment: ['passed'] });
  });
  expect(result.acceptance).toMatchObject({ state, passed: 0, total: 1 });
  expect(facts().conflict).toBe(true);
  expect(facts().items[0]?.decision?.actor).toBe(state === 'deferred' ? 'user:cli' : undefined);
});

it('does not infer success from missing reports or from one root of several', async () => {
  const { call, facts, run } = fixture();
  const result = await run(actor => {
    call(actor, 'plan', { criteria: [criteria[0]] });
  });
  expect(result.acceptance?.state).toBe('unverified');
  const a = facts();
  const s = { taskId: 'first', status: 'succeeded' as const, acceptance: { ...a, state: 'passed' as const, passed: 1 } };
  expect(goalAcceptance([s, { taskId: 'second', status: 'succeeded' }])?.state).toBe('unverified');
  expect(
    goalAcceptance([s, { taskId: 'review', parentTaskId: 'first', status: 'succeeded', assessment: ['failed'] }])?.state,
  ).toBe('passed');
});

it('keeps repeated failed verification on one ID, reopens an issue and ignores a revision without a report', async () => {
  const { call, run, facts, store, root } = fixture();
  let step = 0,
    subject = '';
  const result = await run(actor => {
    if (actor === 'lead') {
      step++;
      const assign = (action: string, agent: string, params: object) =>
        call(actor, action, { agent, required: true, checkIds: ['C2'], ...params }).taskIds[0]!;
      if (step === 1) call(actor, 'plan', { criteria: [criteria[1]] });
      if (step === 1 || step === 3 || step === 5) {
        if (step > 1) expect(facts()).toMatchObject({ open: 1, state: 'failed' });
        subject = assign('delegate', 'dev', subject ? { followUp: subject } : {});
      } else if (step <= 7) {
        if (step === 7) expect(facts()).toMatchObject({ open: 0, state: 'ready' });
        assign('review', 'qa', { reviewOf: subject });
      } else {
        expect(facts().items[0]?.findings).toHaveLength(1);
        expect(facts().state).toBe('failed');
        call('lead', 'report', { assessment: ['passed'] });
      }
    } else if (actor === 'dev') {
      call(actor, 'report', { checks: [check('C2', 'V' + step, step > 1 ? { addresses: ['F1'] } : {})] });
    } else {
      const extra =
        step === 2
          ? { outcome: 'failed', findings: [defect] }
          : step === 6
            ? { resolves: ['F1'] }
            : { outcome: 'failed', addresses: ['F1'] };
      call(actor, 'report', { checks: [check('C2', 'V' + (step === 7 ? 5 : step - 1), extra)] });
    }
  });
  expect(result.acceptance).toMatchObject({ state: 'failed', passed: 0, total: 1, open: 1 });
  expect(facts().conflict).toBe(true);
  const history = acceptanceHistory(store, root())!;
  expect(history.events.flatMap(e => e.notes).filter(note => note.includes('F1 已解决'))).toHaveLength(1);
});

it('keeps old snapshots intact when reporting a gap, replacing a draft, or adding optional criteria', async () => {
  const { call, run, facts, store, root } = fixture();
  const result = await run(actor => {
    call(actor, 'plan', { criteria: [criteria[0]] });
    expect(() => call(actor, 'plan', { criteria: [criteria[0], criteria[3]], expectedSeq: 0 })).toThrow();
    call(actor, 'plan', { criteria: [criteria[0], criteria[3]], expectedSeq: 1 });
    expect(() => call(actor, 'report', { checks: [check('C1', 'V1', { evidence: '' })] })).toThrow();
    call(actor, 'report', { checks: [check('C1')] });
    expect(facts().passed).toBe(0);
    call(actor, 'report', { checks: [check('C1', 'V1', { outcome: 'unverified', evidence: '未实测' })] });
  });
  expect(result.acceptance).toMatchObject({ state: 'unverified', passed: 0, total: 1 });
  expect(acceptanceHistory(store, root())!.events).toHaveLength(3);
  expect(facts().items[0]?.evidence).toBe('未实测');
});

it.each([true, false])('keeps required delivery failures visible, replacement supplied %s', async replace => {
  const { env, org, call, facts, waveId } = fixture();
  let step = 0,
    child = '';
  env.setTurnHandler(async t => {
    const actor = t.hostSessionId.split(':').at(-1)!;
    const base = { hostSessionId: t.hostSessionId, turnId: t.turnId, timestamp: Date.now() };
    if (actor === 'dev') {
      t.emit({ ...base, type: 'turn.failed', code: 'TEST', message: 'failed', retriable: false });
      return;
    }
    if (++step === 1) {
      call(actor, 'plan', { criteria: [criteria[0]] });
      child = call(actor, 'delegate', { agent: 'dev', required: true, checkIds: ['C1'] }).taskIds[0]!;
    } else call(actor, 'report', { ...(replace && { checks: [check('C1')] }) });
    t.emit({ ...base, type: 'turn.completed', finalText: '结束' });
  });
  const result = await org.runWave(waveId, { maxTicks: 8 });
  expect(result.undelivered).toBe(1);
  expect(facts().covered).toEqual(replace ? [child] : []);
  expect(facts().missing).toEqual(replace ? [] : [child]);
  expect(result.acceptance?.state).toBe(replace ? 'passed' : 'unverified');
});

it('does not inherit untested criteria when a new version replaces a shared artifact', async () => {
  const { run, call, facts } = fixture();
  let step = 0,
    prior = '';
  const result = await run(actor => {
    if (actor === 'lead') {
      if (++step === 1) {
        call(actor, 'plan', { criteria: [criteria[0], { ...criteria[1], independent: false }] });
        prior = call(actor, 'delegate', { agent: 'dev', checkIds: ['C1', 'C2'], required: true }).taskIds[0]!;
      } else if (step === 2) {
        expect(facts().passed).toBe(2);
        call(actor, 'delegate', { agent: 'dev', checkIds: ['C2'], followUp: prior, required: true });
      } else call(actor, 'report', { assessment: ['passed'] });
      return;
    }
    call(actor, 'report', { checks: step === 1 ? [check('C1'), check('C2')] : [check('C2', 'V2')] });
  });
  expect(result.acceptance).toMatchObject({ passed: 1, total: 2, state: 'unverified' });
  expect(facts().items[0]?.candidate).toBeUndefined();
});

it('invalidates a previous pass when a replacement omits every assigned check', async () => {
  const { call, run, facts } = fixture();
  let step = 0;
  const result = await run(actor => {
    if (actor === 'lead') {
      if (++step === 1) call(actor, 'plan', { criteria: [criteria[0]] });
      if (step === 2) expect(facts().passed).toBe(1);
      if (step < 3) call(actor, 'delegate', { text: '替换当前版本', agent: 'dev', checkIds: ['C1'], required: true });
      else call(actor, 'report', { assessment: ['passed'] });
    } else call(actor, 'report', step === 1 ? { checks: [check('C1')] } : { assessment: ['passed'] });
  });
  expect(result.acceptance).toMatchObject({ state: 'unverified', passed: 0, total: 1 });
  expect(facts().items[0]?.proofRef).toBeUndefined();
});
