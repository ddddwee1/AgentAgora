// 从仓库根目录运行 pnpm build，再运行 node --test --test-reporter=spec --test-timeout=10000 tests/phase2-review-cases.mjs
// 仅使用临时 SQLite、临时 Unix socket 与脚本适配器。所有资源均由本文件创建。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as flush } from 'node:timers/promises';
import { AgoraOrchestrator, ManualClock, SimulatedCrashError } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgoraDaemonServer } from '../packages/daemon/dist/index.js';
import { promisify } from 'node:util';

const user = 'user:review';
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p2r-'));
  const apps = [], daemons = [];
  t.after(async () => {
    for (const daemon of daemons) await daemon.stop();
    for (const app of apps.reverse()) await app.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    app(opts = {}) {
      const a = createApp(dir, opts);
      apps.push(a.orch);
      return a;
    },
    async serve(...orchestrators) {
      const socketPath = join(dir, 'api.sock');
      const daemon = new AgoraDaemonServer({ socketPath });
      for (const orch of orchestrators) daemon.registerWorkspace(orch);
      await daemon.start();
      daemons.push(daemon);
      return socketPath;
    },
  };
}

function createApp(dir, { ws = 'ws', clock = new ManualClock(), runtime = {}, onTurn = async () => {}, dbPath } = {}) {
  const mock = new ScriptedMockAdapter({ onTurn });
  const config = parseAgoraConfig({ runtime });
  const orch = new AgoraOrchestrator({
    workspaceId: ws, dbPath: dbPath ?? join(dir, ws + '.sqlite'), clock, config,
    providers: { 'scripted-mock': mock },
  });
  const register = (id, role) => {
    const root = join(dir, ws, id);
    mkdirSync(root, { recursive: true });
    const agent = {
      workspaceId: ws, agentId: id, role, projectId: 'p', generation: 1,
      allowedScopes: role === 'pm' ? ['project:p', 'council'] : ['project:p'],
      fileScope: { projectRoots: [root], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [root] },
    };
    orch.registerAgent(agent, { engineKind: 'scripted-mock' });
    return agent;
  };
  const pm = register('pm', 'pm'), w = register('w', 'worker'), w2 = register('w2', 'worker');
  const store = orch.store;
  orch.boot();
  if (!store.getWave('wave')) store.createWave({ waveId: 'wave', goal: 'demo', budget: config.runtime.waveBudget });
  function task(id = 't', assignee = 'w', extra = {}) {
    return store.createTask({
      taskId: id, waveId: 'wave', projectId: 'p', title: id, assignee,
      acceptor: 'pm', acceptanceCriteria: 'reviewed', ...extra
    });
  }
  return { orch, mock, store, task, pm, w, w2, clock, wg: orch.waitGroupEngine };
}

async function cli(socketPath, ...args) {
  const bin = fileURLToPath(new URL('../packages/cli/dist/bin.js', import.meta.url));
  const argv = [bin, ...args, '--socket', socketPath, '--workspace', 'ws'];
  const opts = { encoding: 'utf8', timeout: 7000, maxBuffer: 8 * 1024 * 1024 };
  const result = await promisify(execFile)(process.execPath, argv, opts).catch(error => {
    if (typeof error.code !== 'number' || error.killed) throw error;
    return error;
  });
  const { code = 0, stderr: err, stdout: out } = result;
  return { code, err, result: out ? JSON.parse(out) : null };
}

// 专用测试子进程在原本会释放目录锁的位置直接退出，不改动任何生产源码。
if (process.argv[2] === '--stop-in-cleanup') {
  assert.ok(process.argv[3]?.startsWith(join(tmpdir(), 'p2r-')));
  const a = createApp(process.argv[3]);
  a.task();
  a.orch.lockManager.release = () => process.exit(86);
  await a.orch.dispatchTaskAttempt('t', { prompt: 'finish' });
  process.exit(87);
}

test('01 CLI 对已验收的 Wave 返回成功', async t => {
  const env = sandbox(t);
  const { orch, task } = env.app();
  task('t', 'w', { status: 'succeeded' });
  const r = await cli(await env.serve(orch), 'run', '--wave', 'wave');
  assert.deepEqual([r.code, r.result.status], [0, 'succeeded']);
});

test('02 CLI 对尚未执行的必选任务不能返回 completed 和成功退出码', async t => {
  const env = sandbox(t);
  const { orch, task, store } = env.app();
  task();
  const r = await cli(await env.serve(orch), 'run', '--wave', 'wave');
  const info = { code: r.code, status: r.result?.status, reason: r.result?.reason, attempts: store.listAttempts().length };
  assert.ok(r.result && (r.code !== 0 || (r.result.status === 'succeeded' && info.attempts > 0)), JSON.stringify(info));
});

for (const [id, count] of [['03', 10], ['04', 1001]]) {
  test(id + ' 断线期间新增 ' + count + ' 条事件后仍能经 attach 找回最终答复', async t => {
    const env = sandbox(t);
    const { orch, store, task } = env.app({
      onTurn: async ctx => {
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'answer-unique', timestamp: 1 });
        ctx.emit({ type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, finalText: 'answer-unique', timestamp: 2 });
      }
    });
    task();
    const socket = await env.serve(orch);
    const cursor = store.getLatestWorkspaceSeq();
    store.transaction(() => {
      for (let i = 0; i < count; i++) store.appendEvent('progress', { i });
    });
    await orch.dispatchTaskAttempt('t', { prompt: 'summary' });
    const { code, result } = await cli(socket, 'attach', '--from-seq', String(cursor), '--drop-deltas');
    assert.equal(code, 0);
    assert.ok(JSON.stringify(result).includes('answer-unique'), JSON.stringify({
      cursor, ceil: result.snapshot.snapshotSeq, replayed: result.missedEvents.length,
      last: result.missedEvents.at(-1)?.workspaceSeq,
    }));
  });
}

test('05 两次正常 CLI 调用分别核对不同意图，不应共用同一业务命令 ID', async t => {
  const env = sandbox(t);
  const { orch, store, task } = env.app();
  for (const name of ['w', 'w2']) {
    const row = task('t' + name, name);
    await assert.rejects(orch.dispatchTaskAttempt(row.taskId, { prompt: 'prepare', crashPoint: 'after_execution_intent_before_dispatch' }), SimulatedCrashError);
    const intent = store.listExecutionIntents({ taskId: row.taskId })[0];
    orch.reconciliationManager.markNeedsReconciliation(intent.intentId, 'stopped_clean');
  }
  const socket = await env.serve(orch);
  for (const entry of store.listExecutionIntents()) {
    const r = await cli(socket, 'reconcile', entry.intentId, '--action', 'observe');
    assert.equal(r.code, 0, r.err);
  }
});

function request(a, { k = 1, n = 1, partialPolicy = 'fail' } = {}) {
  a.task('t', 'w', { status: 'running' });
  return a.wg.requestInternalDependencies(a.w, 'register', {
    taskId: 't', originTurnId: 'origin', deadlineMs: 100,
    quorum: { mode: 'count', threshold: k }, partialPolicy,
    items: Array.from({ length: n }, (_, i) => ({ handlerAgentId: i === 0 ? 'pm' : 'w2' })),
  });
}
function adopt(a, dep) {
  a.wg.resolveInternalDependency('agent:pm', 'adopt', { requestId: dep.requestId, stage: 'adopted' });
}

test('06 正常提前答复在原轮结束后只产生一份续跑意图', async t => {
  const a = sandbox(t).app();
  const g = request(a);
  adopt(a, g.dependencies[0]);
  assert.equal(a.store.listResumeIntents().length, 0);
  a.wg.markOriginTurnEnded('origin');
  a.wg.markOriginTurnEnded('origin');
  assert.equal(a.store.listResumeIntents('queued').length, 1);
});

test('07 截止时间前已收齐回复，只等待原轮收尾时不应超时', async t => {
  const a = sandbox(t).app();
  const g = request(a);
  adopt(a, g.dependencies[0]);
  a.clock.advance(101);
  await a.orch.sweepTimeouts();
  a.wg.markOriginTurnEnded('origin');
  const status = a.store.getWaitGroup(g.waitGroup.waitGroupId).status;
  assert.deepEqual([status, a.store.listResumeIntents('queued').length], ['satisfied', 1]);
});

test('08 部分采纳也必须等原轮结束才能排续跑', async t => {
  const a = sandbox(t).app();
  const g = request(a, { n: 2, k: 2, partialPolicy: 'use_partial' });
  adopt(a, g.dependencies[0]);
  a.clock.advance(101);
  await a.orch.sweepTimeouts();
  const before = a.store.listResumeIntents('queued').length;
  a.wg.markOriginTurnEnded('origin');
  assert.deepEqual([before, a.store.listResumeIntents('queued').length], [0, 1]);
});

test('09 任务已换负责人并提升版本，旧版本的队列记录不得再派单', async t => {
  let starts = 0;
  const a = sandbox(t).app({ onTurn: async () => { starts++; } });
  const g = request(a);
  a.wg.markOriginTurnEnded('origin');
  adopt(a, g.dependencies[0]);
  const ri = a.store.listResumeIntents('queued')[0];
  a.store.updateTask('t', { assignee: 'w2', bumpRevision: true });
  assert.notEqual(ri.taskRevision, a.store.getTask('t').revision);
  try {
    await a.orch.dispatchTaskAttempt('t', { prompt: 'old job', resumeIntentId: ri.intentId });
  } catch (err) {
    assert.ok(err.statusCode === 409 || /STALE|REVISION/.test(err.code), String(err));
  }
  assert.equal(starts, 0, '旧版本续跑已实际交给新负责人');
});

test('10 不可重试的失败结束后，任务不能永久显示 running', async t => {
  const a = sandbox(t).app({ onTurn: async () => { throw new Error('scripted failure'); } });
  a.task();
  const res = await a.orch.dispatchTaskAttempt('t', { prompt: 'fail' });
  assert.equal(res.terminalEvent.type, 'turn.failed');
  assert.equal(res.attempt.status, 'failed');
  assert.notEqual(a.store.getTask('t').status, 'running');
});

test('11 取消 Wave 时仍在执行的轮次须收到取消请求，收尾前不能报告取消完成', async t => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  let sawCancel = false;
  const a = sandbox(t).app({
    onTurn: async ctx => {
      start.resolve();
      await finish.promise;
      sawCancel = ctx.isCancelled();
    }
  });
  a.task();
  const work = a.orch.dispatchTaskAttempt('t', { prompt: 'wait' });
  await start.promise;
  const cancel = Promise.resolve(a.orch.cancelWave(user, 'stop', 'wave'));
  await flush();
  const early = a.orch.budgetTracker.evaluateWaveSummary('wave');
  const active = a.orch.scheduler.getStatusSnapshot(a.store).worker.active;
  finish.resolve();
  await Promise.all([work, cancel]);
  assert.ok(sawCancel && !(active > 0 && early.exitCode === 130),
    JSON.stringify({ active, early: early.status, exit: early.exitCode, sawCancel }));
});

test('12 已派发的流中途抛错，执行结果不明时不能释放写锁', async t => {
  const a = sandbox(t).app();
  a.task();
  a.mock.startTurn = async function*(hostSessionId, { turnId }) {
    yield { type: 'turn.started', turnId, hostSessionId, timestamp: a.clock.now() };
    throw new Error('simulated stream failure after dispatch');
  };
  try {
    await a.orch.dispatchTaskAttempt('t', { prompt: 'start' });
  } catch (err) {
    assert.match(err.message, /simulated stream failure|unknown|reconcil/i);
  }
  const intent = a.store.listExecutionIntents()[0];
  const lock = a.orch.lockManager.inspect(intent.targetDir);
  assert.deepEqual([intent.status, lock?.status ?? null], ['needs_reconciliation', 'reconciliation_protected']);
});

test('13 进程退出在意图完成落盘与目录锁释放之间，重启后不得留下孤立锁', async t => {
  const env = sandbox(t);
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--stop-in-cleanup', env.dir],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 86, child.stderr);
  const a = env.app();
  const intent = a.store.listExecutionIntents()[0];
  const lock = a.orch.lockManager.inspect(intent.targetDir);
  assert.ok(!lock || intent.status === 'needs_reconciliation',
    JSON.stringify({ intent: intent.status, lock: lock?.status, attempt: a.store.getAttempt(intent.attemptId).status }));
});

async function poolProbe(t, { twoWorkspaces = false, workerLimit = 1, residentLimit = 10 }) {
  const env = sandbox(t);
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let active = 0, peak = 0;
  const onTurn = async ctx => {
    if (ctx.prompt === 'init') return;
    active++;
    peak = Math.max(peak, active);
    entered.resolve();
    await gate.promise;
    active--;
  };
  const runtime = { concurrency: { chief: 1, pm: 1, worker: workerLimit }, maxResidentProcesses: residentLimit };
  const a = env.app({ ws: 'a', onTurn, runtime });
  const b = twoWorkspaces ? env.app({ ws: 'b', onTurn, runtime }) : a;
  a.task('t1', 'w');
  b.task('t2', 'w2');
  await env.serve(...new Set([a.orch, b.orch]));
  if (residentLimit === 2) await a.orch.dispatchCoordinationTurn('pm', { waveId: 'wave', prompt: 'init' });
  const first = a.orch.dispatchTaskAttempt('t1', { prompt: 'hold' });
  await entered.promise;
  const second = b.orch.dispatchTaskAttempt('t2', { prompt: 'hold' }).catch(e => e);
  await flush();
  const resident = a.orch.scheduler.listResidentSessions().length;
  gate.resolve();
  await first;
  const outcome = await second;
  if (outcome instanceof Error) assert.ok(outcome.statusCode === 429 || outcome.code === 'POOL_CAPACITY_EXHAUSTED', String(outcome));
  return { simultaneous: peak, resident };
}

test('14 同工作区 Worker 名额为 1，第二个 Worker 不能同时运行', async t => {
  const r = await poolProbe(t, {});
  assert.equal(r.simultaneous, 1);
});

test('15 同一个 Daemon 注册两个工作区，统一 Worker 上限为 1', async t => {
  const r = await poolProbe(t, { twoWorkspaces: true });
  assert.equal(r.simultaneous, 1);
});

test('16 已有 PM 与活动 Worker 时不能超出驻留上限 2', async t => {
  const r = await poolProbe(t, { workerLimit: 2, residentLimit: 2 });
  assert.ok(r.resident <= 2, JSON.stringify(r));
});

test('17 PM 的工具待办也应进入 ApprovalHub', async t => {
  const started = Promise.withResolvers();
  const a = sandbox(t).app({
    onTurn: async ctx => {
      const decision = ctx.waitForApproval(1, 'demo');
      started.resolve(ctx);
      await decision;
    }
  });
  const p = a.orch.dispatchCoordinationTurn('pm', { waveId: 'wave', prompt: 'coordinate' });
  const ctx = await started.promise;
  await flush();
  const seen = a.store.listApprovals().length;
  await a.mock.cancelTurn(ctx.hostSessionId, ctx.turnId);
  await p;
  assert.equal(seen, 1);
});

test('18 同一决议在收到引擎确认后不应被较晚的发送回执降级', async t => {
  const a = sandbox(t).app();
  a.task();
  const run = await a.orch.dispatchTaskAttempt('t', { prompt: 'done' });
  const ref = { connectionInstanceId: 'fixture', connectionGeneration: 1, turnId: run.attempt.turnId, nativeRequestId: 'q' };
  const hub = a.orch.approvalHub;
  const ap = hub.recordNativeToolApproval({ attemptId: run.attempt.attemptId, hostSessionId: 'ws:w', nativeRef: ref, summary: 'demo' });
  await hub.decideApproval(user, 'respond', { approvalId: ap.approvalId, decision: 'deny' }, async () => {
    hub.recordNativeApprovalResolution(ref, 'engine_confirmed');
    return 'sent_unconfirmed';
  });
  assert.equal(a.store.getApproval(ap.approvalId).deliveryState, 'engine_confirmed');
});

test('19 同一交付物只允许一次拒绝产生任务修订，重复提交不同命令号不能再次退回', async t => {
  const a = sandbox(t).app();
  a.task();
  const r = await a.orch.dispatchTaskAttempt('t', { prompt: 'work' });
  const { artifact } = a.orch.submitArtifact(a.w, 'submit', {
    taskId: 't', attemptId: r.attempt.attemptId,
    kind: 'report', versionRef: 'r1', checksPassed: false
  });
  const decision = { artifactId: artifact.artifactId, verdict: 'rejected' };
  a.orch.reviewArtifact(a.pm, 'review-a', decision);
  const rev = a.store.getTask('t').revision;
  try { a.orch.reviewArtifact(a.pm, 'review-b', decision); }
  catch (e) { assert.equal(e.statusCode, 409); }
  assert.equal(a.store.getTask('t').revision, rev);
});

test('20 引擎显式标记结果不明时保留原目录的保护锁', async t => {
  const a = sandbox(t).app({
    onTurn: async ctx => ctx.emit({
      type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
      code: 'UNKNOWN', message: 'uncertain', retriable: false, executionOutcomeUnknown: true, timestamp: 1
    })
  });
  a.task();
  const { executionIntent: intent } = await a.orch.dispatchTaskAttempt('t', { prompt: 'work' });
  assert.equal(intent.status, 'needs_reconciliation');
  assert.equal(a.orch.lockManager.inspect(intent.targetDir).status, 'reconciliation_protected');
});

// 与设计稿 §9.2 对应的 A1 排列。每次用数据库保存点回滚，隔离各个顺序。
function* orders(rest, prefix = '') {
  if (!rest) { yield prefix; return; }
  for (const c of rest) {
    if (c === 'U' && rest.includes('P')) continue;
    yield* orders(rest.replace(c, ''), prefix + c);
  }
}
test('21 暂停、恢复、原轮结束和三个答复的所有顺序最终只排一次且任务进入 ready', async t => {
  const a = sandbox(t).app({ dbPath: ':memory:' });
  a.orch.registerAgent({ ...a.w2, agentId: 'w3' }, { engineKind: 'scripted-mock' });
  const stats = [];
  const reset = new Error('rollback fixture');
  for (const quorum of [{ mode: 'any', threshold: 1 }, { mode: 'count', threshold: 2 }, { mode: 'all', threshold: 3 }]) {
    let total = 0, intentsWrong = 0, notReady = 0, example;
    for (const order of orders('ABCEPU')) {
      try {
        a.store.transaction(() => {
          a.task('t', 'w', { status: 'running' });
          const { dependencies } = a.wg.requestInternalDependencies(a.w, 'req', {
            taskId: 't', originTurnId: 'origin', quorum,
            items: ['pm', 'w2', 'w3'].map(handlerAgentId => ({ handlerAgentId })),
          });
          for (const c of order) {
            if (c === 'P') a.wg.pauseTask(user, 'pause', 't');
            else if (c === 'U') a.wg.unpauseTask(user, 'unpause', 't');
            else if (c === 'E') a.wg.markOriginTurnEnded('origin');
            else {
              const d = dependencies['ABC'.indexOf(c)];
              if (a.store.getDependency(d.requestId).stage === 'requested') {
                a.wg.resolveInternalDependency('agent:' + d.handlerAgentId, 'reply-' + c, { requestId: d.requestId, stage: 'adopted' });
              }
            }
          }
          total++;
          if (a.store.listResumeIntents('queued').length !== 1) intentsWrong++;
          if (a.store.getTask('t').status !== 'ready') {
            notReady++;
            example ??= [order, a.store.getTask('t').status];
          }
          throw reset;
        });
      } catch (e) { if (e !== reset) throw e; }
    }
    stats.push({ mode: quorum.mode, total, intentsWrong, notReady, example });
  }
  assert.ok(stats.every(s => s.total === 360 && s.intentsWrong === 0 && s.notReady === 0), JSON.stringify(stats));
});

// 两个版本均满足最初的内部最低要求。PM1 派生了更严格的外部请求，并明确拒绝 v1。
function externalFixture(t) {
  const a = sandbox(t).app();
  const pm2 = { ...a.pm, agentId: 'pm2', projectId: 'p2', allowedScopes: ['project:p2', 'council'] };
  a.orch.registerAgent(pm2, { engineKind: 'scripted-mock' });
  a.task('t', 'w', { status: 'running' });
  const contractId = 'schema';
  const g = a.wg.requestInternalDependencies(a.w, 'ask', {
    taskId: 't', originTurnId: 'origin', quorum: { mode: 'count', threshold: 1 },
    items: [{ handlerAgentId: 'pm', versionConstraint: '>=1', contractId }],
  });
  a.wg.markOriginTurnEnded('origin');
  const internalRequestId = g.dependencies[0].requestId;
  const { externalDependency } = a.wg.createExternalDependencyRequest(a.pm, 'derive', {
    internalRequestId, toProjectId: 'p2', toPmId: 'pm2', contractId,
    summary: 'Need schema revision 2', versionConstraint: '>=2',
  });
  const { externalRequestId } = externalDependency;
  for (const v of [1, 2]) {
    const contract = a.store.publishContract({
      contractId, publisherProjectId: 'p2', publishedByAgentId: 'pm2', schemaPayload: JSON.stringify({ v }),
    });
    a.wg.offerExternalDependency(pm2, 'offer-' + v, {
      externalRequestId, contractId, offeredRevision: contract.revision,
    });
    if (v === 1) a.wg.rejectExternalOffer(a.pm, 'reject', { externalRequestId, reason: 'Need revision 2' });
  }
  assert.equal(a.store.getExternalDependency(externalRequestId).offeredRevision, 2);
  assert.equal(a.store.listResumeIntents().length, 0);
  return {
    store: a.store,
    accept: v => a.wg.adoptExternalDependency(a.pm, 'adopt-' + v, {
      externalRequestId, internalRequestId, contractId, adoptedRevision: v,
    }),
  };
}

test('22 正常采用 v2 后只续跑一次', t => {
  const { store, accept } = externalFixture(t);
  assert.equal(accept(2).adoptedRevision, 2);
  assert.equal(store.listResumeIntents('queued').length, 1);
});

test('23 已拒绝 v1 并收到 v2 后，迟到的 v1 采用命令不得抢先唤醒 Worker', t => {
  const { store, accept } = externalFixture(t);
  try { accept(1); }
  catch (err) { assert.equal(err.statusCode, 409); }
  const prior = store.getTaskContractAdoption('t', 'schema')?.adoptedContractRevision;
  const queued = store.listResumeIntents('queued').length;
  const final = accept(2).adoptedRevision;
  assert.deepEqual({ prior: prior ?? null, queued, final }, { prior: null, queued: 0, final: 2 });
});

test('24 协调轮的事件流缺少终态时不得自行补成成功', async t => {
  const a = sandbox(t).app();
  a.mock.startTurn = async function* (hostSessionId, { turnId }) {
    yield { type: 'turn.started', turnId, hostSessionId, timestamp: a.clock.now() };
  };
  const result = await a.orch.dispatchCoordinationTurn('pm', { waveId: 'wave', prompt: 'plan' });
  assert.notEqual(result.terminalEvent.type, 'turn.completed');
});
