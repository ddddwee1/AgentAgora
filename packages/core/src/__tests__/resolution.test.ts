import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TaskSchema } from '@agora/protocol';
import { collaborate, unresolved, resolutionDetail } from '../index.js';
import { addWorker, makeGitWorkspace } from './reliability-fixtures.js';

const criterion = (id: string, title: string, environment?: string) => ({
  id,
  title,
  method: title,
  independent: true,
  owner: 'qa',
  environment,
});
const zip = criterion('C2', '解压清单'),
  phone = criterion('C3', '下载并打开', '真机');
const defect = { steps: '解压', expected: '有空目录', actual: '缺少空目录' };
const check = (id: string, build = 'V3', extra: object = {}) => ({
  id,
  build,
  outcome: 'passed',
  environment: id === 'C3' ? '真机' : 'Linux',
  evidence: '检查完成',
  ...extra,
});
type Source = {
  sourceRef: string;
  seq: number;
  taskId: string;
  checkId: string;
  kind: string;
  state: string;
  method: string;
  title: string;
  environment?: string;
  link?: { linkId: number };
};
const link = (s: Source) => ({
  ...criterion('new', s.method, s.environment),
  sourceRefs: [s.sourceRef],
  sourceSeqs: [s.seq],
  coverage: s.title,
});
function team() {
  const env = makeGitWorkspace(),
    { org } = env,
    { store } = org;
  for (const id of ['dev', 'qa']) addWorker(org, id);
  function create(name: string, agent = 'chief') {
    const waveId = 'wave-' + name,
      taskId = 'task-' + name;
    store.createWave({ waveId, goal: name });
    store.createTask({
      waveId,
      taskId,
      assignee: agent,
      projectId: 'main',
      title: name,
      acceptanceCriteria: name,
      repoWrite: false,
    });
    return waveId;
  }
  const call = (actor: string, action: string, options: object = {}, cmd: string = randomUUID()) =>
    collaborate(org, store.getPrincipal(actor)!, cmd, { action, text: action, ...options }) as { taskIds: string[] };
  const scan = (args: Record<string, unknown> = {}) => unresolved(store, args, 'chief').entries as Source[];
  const task = (name: string) => org.buildWorkspaceSnapshot('tui').tasks.find(t => t.taskId === 'task-' + name)!;
  const run = async (name: string, fn: (actor: string, round: number) => void, resume = false) => {
    let n = 0;
    const errors: unknown[] = [];
    const wave = resume ? 'wave-' + name : create(name);
    env.setTurnHandler(async t => {
      const actor = t.hostSessionId.split(':').at(-1)!;
      try {
        fn(actor, actor === 'chief' ? ++n : n);
      } catch (e) {
        errors.push(e);
      }
      t.emit({
        type: 'turn.completed',
        hostSessionId: t.hostSessionId,
        turnId: t.turnId,
        finalText: '完成',
        timestamp: env.clock.now(),
      });
    });
    const r = await org.runWave(wave, { maxTicks: 20 });
    if (errors.length) throw errors[0];
    return r;
  };
  const reviewed = async (
    name: string,
    criteria: object[],
    checks: ReturnType<typeof check>[],
    reviews: ReturnType<typeof check>[],
  ) => {
    let dev = '';
    return run(name, (actor, round) => {
      if (actor === 'dev') call(actor, 'report', { checks });
      else if (actor === 'qa') call(actor, 'report', { checks: reviews });
      else if (round === 1) {
        call(actor, 'plan', { criteria });
        dev = call(actor, 'delegate', { agent: 'dev', checkIds: checks.map(c => c.id), required: true }).taskIds[0]!;
      } else if (round === 2)
        call(actor, 'review', { agent: 'qa', reviewOf: dev, checkIds: reviews.map(c => c.id), required: true });
      else call(actor, 'report', { text: '汇总' });
    });
  };
  const legacy = (id: string, actor = 'chief') => {
    create(id, actor);
    const taskId = 'task-' + id;
    const { attemptId } = store.createAttempt({ taskId, taskRevision: 1, executorAgentId: actor, turnId: 'turn-' + id });
    store.updateAttemptStatus(attemptId, 'succeeded');
    const a = store.createArtifact({
      taskId,
      attemptId,
      kind: 'report',
      versionRef: 'legacy',
      evidence: '第一项缺少目录。第二项缺真机。',
    });
    store.markArtifactDelivered(a.artifactId);
    store.setSetting('assessment:' + attemptId, ['failed', 'unverified']);
    store.updateTask(taskId, { status: 'succeeded' });
    store.updateWave('wave-' + id, { status: 'succeeded' });
  };
  return { org, store, run, call, task, scan, reviewed, env, legacy, create };
}

it('links W1 to W2, W3 and W4 by obligation and preserves the sealed original across restart', async () => {
  const { org, store, run, call, task, scan, reviewed, env } = team();
  const first = await reviewed(
    'W1',
    [{ ...zip, id: 'C1', independent: false }, zip, phone],
    [check('C1', 'V1'), check('C2', 'V1'), check('C3', 'V1', { outcome: 'unverified' })],
    [check('C2', 'V1', { outcome: 'failed', findings: [defect] })],
  );
  expect(first.acceptance).toMatchObject({ passed: 1, open: 1, total: 3 });
  const frozen = task('W1').acceptance;
  const before = store.getLatestWorkspaceSeq();
  const sources = scan();
  expect(sources).toHaveLength(2);
  expect(store.getLatestWorkspaceSeq()).toBe(before);
  await reviewed('W2', [link(sources.find(s => s.checkId === 'C2')!)], [check('new')], [check('new')]);
  expect(task('W1').resolution).toMatchObject({ state: 'partial', remaining: 1, resolved: 1, open: 0 });
  expect(task('W2').resolution?.origins[0]?.taskId).toBe('task-W1');
  const pending = scan()[0]!;
  await run('W3', actor => {
    call(actor, 'plan', { criteria: [link(pending)] });
    call(actor, 'blocked', { user: true, defer: { id: 'new', reason: '暂无真机', owner: 'qa', due: '发布前' } });
  });
  const input = store.listUserInputs({ status: 'pending' })[0]!;
  await org.answerUserInput('user:cli', 'confirm', { inputId: input.inputId, answers: { answer: ['同意延期 new'] } });
  await run(
    'W3',
    actor => {
      call(actor, 'report', { assessment: ['deferred'] });
    },
    true,
  );
  expect(scan()).toMatchObject([{ checkId: 'C3', state: 'deferred' }]);
  expect(task('W1').resolution?.attention).toBe(false);
  const c = link(scan()[0]!);
  await reviewed('W4', [c], [check('new')], [check('new', 'V3', { environment: '真机' })]);
  expect(scan()).toEqual([]);
  const old = task('W1');
  expect(old.resolution).toMatchObject({ state: 'resolved', attention: false, resolved: 2, remaining: 0 });
  TaskSchema.parse(old);
  expect(old.acceptance).toEqual(frozen);
  expect(org.waveTracker.evaluateWaveSummary('wave-W1').acceptance).toEqual(first.acceptance);
  await env.restart();
  const restored = env.org.buildWorkspaceSnapshot('tui').tasks.find(x => x.taskId === 'task-W1');
  expect(restored?.resolution).toEqual(old.resolution);
  expect(restored?.acceptance).toEqual(frozen);
});

it('paginates all ended waves without reading unseen reports or including newly created work', () => {
  const { store, legacy, scan } = team();
  for (let n = 0; n < 41; n++) legacy('L' + n);
  legacy('hidden', 'qa');
  const page = unresolved(store, { limit: 10 }, 'chief');
  const entries = [...page.entries];
  legacy('later');
  let cursor = page.nextCursor;
  while (cursor) {
    const next = unresolved(store, { cursor, limit: 10 }, 'chief');
    cursor = next.nextCursor;
    entries.push(...next.entries);
  }
  expect(entries.length).toBe(42);
  expect(new Set(entries.map(x => (x as Source).taskId)).size).toBe(42);
  expect(entries.at(-1)).toEqual({ taskId: 'task-hidden', waveId: 'wave-hidden', state: 'unavailable', label: '资料不足' });
  expect(() => unresolved(store, {}, 'qa')).toThrow();
  expect(() => scan({ cursor: page.nextCursor, taskId: 'changed' })).toThrow();
  expect(scan({ taskId: 'task-L2' })[0]?.kind).toBe('legacy');
});

it('requires exact extracts and attested coverage for legacy parts; unrelated passes cannot close them', async () => {
  const { legacy, call, run, scan, reviewed, task } = team();
  legacy('old');
  const s = scan()[0]!;
  await run('split', actor => {
    const split = (parts: object[]) => call(actor, 'split', { parts, sourceRef: s.sourceRef, expectedSeq: s.seq });
    expect(() => split([{ title: '误判', quote: '不存在的内容', method: '核对' }])).toThrow();
    split([
      { title: '目录', quote: '第一项缺少目录', method: '解压清单' },
      { title: '手机', quote: '第二项缺真机', method: '下载并打开', environment: '真机' },
    ]);
    call(actor, 'report', { assessment: ['passed'] });
  });
  expect(scan()).toHaveLength(2);
  const item = () => scan().find(x => x.title === '目录')!;
  await reviewed('missing', [link(item())], [check('new')], [check('new')]);
  expect(task('old').resolution?.resolved).toBe(0);
  await reviewed('covered', [link(item())], [check('new')], [check('new', 'V3', { coversAll: true })]);
  expect(task('old').resolution).toMatchObject({ state: 'partial', remaining: 1 });
  expect(task('old').acceptance).toBeUndefined();
});

it('reuses independent results, revokes only the chosen proof, and reopens on a later verified regression', async () => {
  const { org, env, store, run, call, task, scan, reviewed } = team();
  const issue = async (id: string) => {
    env.clock.advance(10);
    await reviewed(id, [zip], [check('C2', id)], [check('C2', id, { outcome: 'failed', findings: [defect] })]);
  };
  await issue('a');
  await issue('b');
  const current = () => scan({ taskId: 'task-a', includeClosed: true })[0]!;
  const original = current();
  expect(scan().map(x => x.kind)).toEqual(['finding', 'finding']);
  expect(scan()[0]!.sourceRef).not.toBe(scan()[1]!.sourceRef);
  for (const id of ['good1', 'good2']) {
    env.clock.advance(10);
    await reviewed(id, [zip], [check('C2', id)], [check('C2', id)]);
  }
  function args(id: string, s = current()) {
    const taskId = 'task-' + id;
    return {
      sourceRef: s.sourceRef,
      expectedSeq: s.seq,
      taskId,
      revision: 1,
      evidenceRef: store.listArtifacts(taskId)[0]!.artifactId,
      checkId: 'C2',
    };
  }
  await run('attach', actor => {
    const command = randomUUID(),
      p = args('good1');
    expect(() => call(actor, 'associate', { ...p, revision: 2 })).toThrow();
    expect(() => call(actor, 'associate', { ...p, checkId: 'other' })).toThrow();
    call(actor, 'associate', p, command);
    call(actor, 'associate', p, command);
    expect(() => call(actor, 'associate', args('good2', original))).toThrow();
    call(actor, 'associate', args('good2'));
    call(actor, 'report', { assessment: ['passed'] });
  });
  expect(current().state).toBe('resolved');
  expect(task('a').resolution?.links).toHaveLength(2);
  expect(task('b').resolution?.state).toBe('pending');
  const s = current();
  await run('undo', actor => {
    call(actor, 'blocked', {
      user: true,
      resolution: {
        action: 'revoke',
        reason: '对应其他问题',
        sources: [{ sourceRef: s.sourceRef, expectedSeq: s.seq, linkId: s.link!.linkId }],
      },
    });
  });
  const inputId = store.listUserInputs({ status: 'pending' })[0]!.inputId;
  await org.answerUserInput('user:cli', 'undo', { inputId, answers: { answer: ['确认撤销关联 1 项'] } });
  await run(
    'undo',
    actor => {
      call(actor, 'report', { assessment: ['passed'] });
    },
    true,
  );
  expect(current().state).toBe('resolved');
  expect(task('a').resolution?.links.filter(x => x.state === 'resolved')).toHaveLength(1);
  await issue('regression');
  await run('open', actor => {
    call(actor, 'reopen', args('regression'));
    call(actor, 'report', { assessment: ['passed'] });
  });
  expect(current().state).toBe('reopened');
  expect(task('a').resolution?.attention).toBe(true);
  expect(resolutionDetail(store, store.getTask('task-a')!).resolutionHistory?.events.map(e => e.kind)).toContain('revoke');
});

it('binds a batch to exact user replies, requires due dates for reminders and never rewrites the old report', async () => {
  const { store, env, org, call, legacy, run, scan, task } = team();
  legacy('first');
  legacy('second');
  const originals = store.listArtifacts();
  async function ask(name: string, action: 'defer' | 'dismiss', answer: string) {
    const sources = scan().map(s => ({ sourceRef: s.sourceRef, expectedSeq: s.seq }));
    const due = new Date(env.clock.now() + 60000).toISOString();
    await run(name, actor => {
      call(actor, 'blocked', { user: true, resolution: { action, reason: '等待设备', owner: 'qa', due, sources } });
    });
    const inputId = store.listUserInputs({ status: 'pending' })[0]!.inputId;
    const payload = { inputId, answers: { answer: [answer] } };
    await expect(org.answerUserInput('agent:chief', name + 'no', payload)).rejects.toThrow();
    await org.answerUserInput('user:cli', name, payload);
    await org.answerUserInput('user:cli', name, payload);
    await run(
      name,
      actor => {
        call(actor, 'report', { assessment: ['passed'] });
      },
      true,
    );
  }
  await ask('declined', 'dismiss', '好的');
  expect(scan().map(x => x.state)).toEqual(['pending', 'pending']);
  await ask('deferred', 'defer', '同意延期 2 项');
  expect(scan().map(x => x.state)).toEqual(['deferred', 'deferred']);
  env.clock.advance(65000);
  await org.sweepTimeouts();
  expect(scan().map(x => x.state)).toEqual(['overdue', 'overdue']);
  const seq = store.getLatestWorkspaceSeq();
  await org.sweepTimeouts();
  expect(store.getLatestWorkspaceSeq()).toBe(seq);
  await ask('closed', 'dismiss', '确认不再跟进 2 项');
  expect(scan()).toEqual([]);
  expect(task('first').resolution).toMatchObject({ dismissed: 1, resolved: 0, attention: false });
  for (const a of originals) expect(store.getArtifact(a.artifactId)).toEqual(a);
});

it('protects source scope and prevents double claims, self-certification and propagation through follow-up plans', async () => {
  const { call, run, scan, reviewed, task } = team();
  await reviewed('phone', [phone], [check('C3')], [check('C3', 'V3', { outcome: 'unverified' })]);
  const original = scan()[0]!;
  await run('take', actor => {
    const c = link(original);
    for (const change of [{ environment: '模拟器' }, { independent: false }, { required: false }, { method: '自行判断' }])
      expect(() => call(actor, 'plan', { criteria: [{ ...c, ...change }] })).toThrow();
    call(actor, 'plan', { criteria: [c] });
    expect(scan({ taskId: 'task-phone' })[0]?.state).toBe('active');
    expect(() => call(actor, 'plan', { criteria: [c, { ...c, id: 'again' }], expectedSeq: 1 })).toThrow();
    call(actor, 'report', { checks: [check('new', 'V3', { environment: '真机' })] });
  });
  expect(task('phone').resolution?.resolved).toBe(0);
  expect(scan()).toHaveLength(1);
  expect(scan()[0]?.sourceRef).toBe(original.sourceRef);
});

it('claims once, rejects a second owner, releases after cancellation and reuses one proof for distinct sources', async () => {
  const { store, run, call, scan, reviewed, task } = team();
  for (const id of ['src1', 'src2']) {
    await reviewed(id, [zip], [check('C2')], [check('C2', 'V3', { outcome: 'failed', findings: [defect] })]);
  }
  const a = scan()[0]!;
  await run('holder', actor => {
    call(actor, 'plan', { criteria: [link(a)] });
    call(actor, 'blocked', { text: '需核对', user: true });
  });
  const claimed = () => scan({ taskId: a.taskId })[0]!;
  expect(claimed().state).toBe('active');
  await run('other', actor => {
    expect(() => call(actor, 'plan', { criteria: [link(claimed())] })).toThrow(/已有跟进/);
    call(actor, 'report', { assessment: ['passed'] });
  });
  store.updateTask('task-holder', { status: 'cancelled', bumpRevision: true });
  expect(claimed().state).toBe('reopened');
  expect(claimed().seq).toBeGreaterThan(a.seq);
  const all = scan();
  expect(all).toHaveLength(2);
  const fix = {
    ...link(all[0]!),
    sourceRefs: all.map(x => x.sourceRef),
    sourceSeqs: all.map(x => x.seq),
    coverage: '同一压缩包两项发现',
  };
  await reviewed('one-fix', [fix], [check('new', 'V4')], [check('new', 'V4')]);
  expect(task('one-fix').resolution?.origins).toHaveLength(2);
  expect(task('src1').resolution?.state).toBe('resolved');
  expect(task('src2').resolution?.state).toBe('resolved');
  store.updateTask('task-one-fix', { bumpRevision: true, status: 'ready' });
  expect(task('src1').resolution?.state).toBe('reopened');
});

it('will not apply stale, foreign or paused sources', async () => {
  const { call, legacy, scan, run, store, task } = team();
  const foreign = team();
  foreign.legacy('test');
  legacy('test');
  const original = scan()[0]!;
  await run('split-many', actor => {
    const split = (ref: string, seq: number) =>
      call(actor, 'split', { sourceRef: ref, expectedSeq: seq, parts: [{ title: '核对', quote: '第一项', method: '解压' }] });
    expect(() => split(foreign.scan()[0]!.sourceRef, 0)).toThrow();
    store.setSetting('goalControl:wave-test', { revision: 1, paused: true });
    expect(() => split(original.sourceRef, 0)).toThrow();
    store.setSetting('goalControl:wave-test', { revision: 2, paused: false });
    split(original.sourceRef, 0);
    call(actor, 'report', { assessment: ['passed'] });
  });
  const part = scan()[0]!;
  await run('self', actor => {
    expect(() => call(actor, 'plan', { criteria: [link({ ...part, seq: part.seq + 1 })] })).toThrow();
    call(actor, 'report', { assessment: ['passed'] });
  });
  expect(task('test').resolution?.state).toBe('pending');
});

it('batches 34 extracted obligations with no duplicate work after a restart', async () => {
  const { legacy, run, scan, call, reviewed, env } = team();
  for (const id of ['left', 'right']) legacy(id);
  await run('inventory', actor => {
    for (const s of scan().filter(x => x.kind === 'legacy')) {
      const parts = Array.from({ length: 17 }, (_, i) => ({ title: '清单 ' + i, quote: '第一项', method: '逐项检查 ' + i }));
      call(actor, 'split', { sourceRef: s.sourceRef, expectedSeq: s.seq, parts });
    }
    call(actor, 'report', { assessment: ['passed'] });
  });
  const list = scan({ limit: 100 });
  expect(list).toHaveLength(34);
  for (let offset = 0; offset < list.length; offset += 32) {
    const plans = list.slice(offset, offset + 32).map((s, i) => ({ ...link(s), id: 'C' + i }));
    const tested = plans.map(p => check(p.id, 'B1', { coversAll: true }));
    await reviewed(
      'batch' + offset,
      plans,
      plans.map(p => check(p.id, 'B1')),
      tested,
    );
    expect(scan().length).toBe(Math.max(0, 34 - offset - plans.length));
  }
  await env.restart();
  const after = unresolved(env.org.store, {}, 'chief');
  expect(after.entries).toEqual([]);
  expect(after.counts.resolved).toBe(34);
});
