// 从仓库根目录运行 pnpm build，再运行 node --test --test-reporter=spec --test-timeout=15000 tests/phase2-second-review-cases.mjs
// 仅使用临时 SQLite、临时 Unix socket 与脚本适配器。所有资源均由本文件创建。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { AgoraOrchestrator, ManualClock, SystemClock } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../packages/mcp-server/dist/index.js';
import { AgoraDaemonServer, AgoraDaemonClient } from '../packages/daemon/dist/index.js';
import { promisify } from 'node:util';

const user = 'user:review';
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p2b-'));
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

function createApp(dir, { ws = 'ws', clock = new ManualClock(), runtime = {}, onTurn = async () => {}, options = {} } = {}) {
  const mock = new ScriptedMockAdapter({ onTurn });
  const config = parseAgoraConfig({ runtime });
  const orch = new AgoraOrchestrator({
    workspaceId: ws, ...options, dbPath: join(dir, ws + '.sqlite'), clock, config,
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

// 子进程在 Worker 已经接收请求时退出。重启的宿主只能看到 SQLite，不能观察旧会话。
if (process.argv[2] === '--interrupt-worker') {
  assert.ok(process.argv[3]?.startsWith(join(tmpdir(), 'p2b-')));
  const a = createApp(process.argv[3], { onTurn: async () => process.exit(86) });
  a.task();
  await a.orch.dispatchTaskAttempt('t', { prompt: 'start' });
  process.exit(87);
}

async function interrupted(t) {
  const env = sandbox(t);
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--interrupt-worker', env.dir],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 86, child.stderr);
  const a = env.app();
  const [intent] = a.store.listExecutionIntents();
  assert.equal(intent.stopEvidence, 'unknown');
  assert.equal(a.orch.lockManager.inspect(intent.targetDir)?.status, 'reconciliation_protected');
  const socket = await env.serve(a.orch);
  return { ...a, intent, socket };
}

test('25 公开核对入口在无人确认停止时拒绝重试，人工确认后允许重试', async t => {
  const { socket, intent, orch } = await interrupted(t);
  const invoke = (...args) => cli(socket, 'reconcile', intent.intentId, '--action', ...args);
  const first = await invoke('retry-clean');
  assert.notEqual(first.code, 0);
  assert.match(first.err, /unknown/);
  assert.equal((await invoke('observe', '--confirmed-stop', 'stopped_partial')).code, 0);
  assert.equal((await invoke('retry-clean')).code, 0);
  assert.equal(orch.lockManager.inspect(intent.targetDir), null);
});

test('26 重启后无 PID、无绑定会话，request-stop 本身不能充当停机证据', async t => {
  const { socket, intent, orch, store } = await interrupted(t);
  assert.equal(intent.pid ?? null, null);
  const invoke = action => cli(socket, 'reconcile', intent.intentId, '--action', action);
  await invoke('request-stop');
  const evidence = store.getExecutionIntent(intent.intentId).stopEvidence;
  const retry = await invoke('retry-clean');
  const lock = orch.lockManager.inspect(intent.targetDir)?.status ?? null;
  assert.deepEqual({ evidence, retried: retry.code === 0, lock }, {
    evidence: 'unknown', retried: false, lock: 'reconciliation_protected',
  });
});

function emitUnknown(ctx) {
  ctx.emit({
    type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
    code: 'UNKNOWN', message: 'uncertain', retriable: false, executionOutcomeUnknown: true, timestamp: Date.now(),
  });
}

test('27 有绑定会话时，旧连接尚在关闭期间也不能允许新写者', async t => {
  const env = sandbox(t);
  const gate = Promise.withResolvers(), closing = Promise.withResolvers();
  const a = env.app({ onTurn: async ctx => emitUnknown(ctx) });
  a.task();
  const { executionIntent: intent } = await a.orch.dispatchTaskAttempt('t', { prompt: 'write' });
  const close = a.mock.closeSession.bind(a.mock);
  let closed = false;
  a.mock.closeSession = async id => {
    closing.resolve();
    await gate.promise;
    await close(id);
    closed = true;
  };
  const socket = await env.serve(a.orch);
  const invoke = action => cli(socket, 'reconcile', intent.intentId, '--action', action);
  const request = invoke('request-stop');
  try {
    await Promise.race([closing.promise, request]);
    const retry = await invoke('retry-clean');
    const lock = a.orch.lockManager.inspect(intent.targetDir)?.status ?? null;
    assert.ok(!closed && retry.code !== 0 && lock === 'reconciliation_protected',
      JSON.stringify({ closed, retry: retry.code, lock }));
  } finally {
    gate.resolve();
    await request;
    await flush();
  }
});

test('28 结果未知期间，Worker 上限 1 必须计入待核对占用', async t => {
  let secondRuns = 0;
  const a = sandbox(t).app({
    runtime: { concurrency: { chief: 1, pm: 1, worker: 1 } },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:w') emitUnknown(ctx);
      else secondRuns++;
    },
  });
  a.task();
  a.task('t2', 'w2');
  await a.orch.dispatchTaskAttempt('t', { prompt: 'first' });
  assert.equal(a.store.getTask('t').status, 'needs_reconciliation');
  try { await a.orch.dispatchTaskAttempt('t2', { prompt: 'second' }); }
  catch (err) { assert.equal(err.statusCode, 429); }
  assert.equal(secondRuns, 0);
});

// 通过真实 CLI 运行一个最小交付。对照组沿用仓库 E2E 的做法，由测试代码补入 attemptId。
async function runArtifact(t, { withStore, maxTurns = 10, verdict = 'accepted' }) {
  const env = sandbox(t);
  const trace = [];
  let workerFailure = '';
  const a = env.app({
    runtime: { waveBudget: { maxTotalTurns: maxTurns } },
    onTurn: async ctx => {
      trace.push(ctx.prompt);
      if (ctx.hostSessionId === 'ws:w') {
        const taskId = /TASK:([^ ]+)/.exec(ctx.prompt)?.[1];
        const attemptId = withStore ? a.store.listAttempts(taskId).at(-1)?.attemptId
          : /attemptId=([^ \]]+)/.exec(ctx.prompt)?.[1];
        try {
          router.callTool(worker, 'agora_handoff', {
            action: 'submit_artifact', taskId, attemptId, kind: 'report',
            versionRef: 'v1', checksPassed: verdict === 'accepted',
          });
        } catch (err) {
          workerFailure = err.message;
          throw err;
        }
      } else {
        const artifactId = /artifactId=(\S+)/.exec(ctx.prompt)?.[1];
        router.callTool(pm, 'agora_handoff', { action: 'review_artifact', artifactId, verdict });
      }
    },
  });
  const auth = new AgentTokenAuthority('offline-phase2-local-test');
  const router = new RoleScopedMcpRouter(a.orch, auth);
  const worker = auth.issue(a.w), pm = auth.issue(a.pm);
  a.task();
  const res = await cli(await env.serve(a.orch), 'run', '--wave', 'wave');
  return {
    code: res.code, status: res.result?.status, task: a.store.getTask('t').status,
    turns: res.result?.totalTurnsUsed, trace, workerFailure,
  };
}

test('29 CLI 自动执行 Worker 提交与 PM 验收，测试端提供 attemptId', async t => {
  const r = await runArtifact(t, { withStore: true });
  assert.deepEqual([r.code, r.task, r.status, r.turns], [0, 'succeeded', 'succeeded', 2], JSON.stringify(r));
});

test('30 仅使用任务提示和 MCP 工具完成提交，无需直接读库补入 attemptId', async t => {
  const r = await runArtifact(t, { withStore: false });
  assert.deepEqual([r.code, r.task, r.status], [0, 'succeeded', 'succeeded'], JSON.stringify(r));
});

test('31 PM 在第 2 轮退回交付物时耗尽 2 轮预算，应结算不能启动的返工', async t => {
  const r = await runArtifact(t, { withStore: true, maxTurns: 2, verdict: 'rejected' });
  assert.equal(r.trace.length, 2);
  assert.deepEqual([r.turns, r.task, r.status], [2, 'budget_exhausted', 'failed'], JSON.stringify(r));
});

test('32 驻留满时的排队不得产生失败 Attempt 或消耗轮次预算', async t => {
  const env = sandbox(t);
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  let modelTurns = 0;
  const a = env.app({
    runtime: {
      maxResidentProcesses: 2, concurrency: { chief: 1, pm: 1, worker: 2 },
      waveBudget: { maxTotalTurns: 6, maxParallelBranches: 2 },
    },
    onTurn: async ctx => {
      modelTurns++;
      if (ctx.hostSessionId === 'ws:w') {
        start.resolve();
        await finish.promise;
      }
    },
  });
  const socket = await env.serve(a.orch);
  await a.orch.dispatchCoordinationTurn('pm', { waveId: 'wave', prompt: 'init' });
  a.task('t1');
  a.task('t2', 'w2');
  const run = cli(socket, 'run', '--wave', 'wave');
  await start.promise;
  await flush();
  const during = {
    modelTurns, recordedTurns: a.store.getWave('wave').totalTurnsUsed,
    t2Attempts: a.store.listAttempts('t2').length,
  };
  finish.resolve();
  await run;
  assert.deepEqual(during, { modelTurns: 2, recordedTurns: 2, t2Attempts: 0 });
});

test('33 同一 Worker 接到目录不同的任务时，第二项必须等待同一会话空闲', async t => {
  const env = sandbox(t);
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = env.app({
    onTurn: async ctx => {
      if (ctx.prompt.includes('TASK:t1 ')) {
        start.resolve();
        await finish.promise;
      }
    },
  });
  const socket = await env.serve(a.orch);
  a.task('warm');
  const { attempt } = await a.orch.dispatchTaskAttempt('warm', { prompt: 'warm' });
  const { artifact } = a.orch.submitArtifact(a.w, 'submit', {
    taskId: 'warm', attemptId: attempt.attemptId, kind: 'report', versionRef: 'r1', checksPassed: true,
  });
  a.orch.reviewArtifact(a.pm, 'review', { artifactId: artifact.artifactId, verdict: 'accepted' });
  const root = a.w.fileScope.writableRoots[0];
  for (const id of ['t1', 't2']) {
    mkdirSync(join(root, id));
    a.task(id, 'w', { targetDir: join(root, id) });
  }
  const run = cli(socket, 'run', '--wave', 'wave');
  await start.promise;
  await flush();
  const state = {
    attempts: a.store.listAttempts('t2').length,
    status: a.store.getTask('t2').status,
    needsReview: a.store.listExecutionIntents({ status: 'needs_reconciliation' }).length,
  };
  finish.resolve();
  await run;
  assert.deepEqual(state, { attempts: 0, status: 'ready', needsReview: 0 });
});

function ask(ctx) {
  ctx.emit({
    type: 'user_input.requested', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
    ref: {
      connectionInstanceId: ctx.connectionInstanceId, connectionGeneration: ctx.connectionGeneration,
      turnId: ctx.turnId, nativeRequestId: 'q1',
    },
    isBlocking: true, questions: [{ id: 'q1', question: 'Which region?' }], timestamp: Date.now(),
  });
}

async function answer(socket, inputId, value) {
  const client = new AgoraDaemonClient(socket);
  try {
    return await client.request('user_input.answer', { workspaceId: 'ws', inputId, answers: { q1: [value] } });
  } finally {
    client.close();
  }
}

for (const [id, early] of [['34', false], ['35', true]]) {
  test(id + (early ? ' 人工答案先到' : ' 原轮先结束') + '，唯一续跑应实际取得答案', async t => {
    const env = sandbox(t);
    const sent = Promise.withResolvers(), finish = Promise.withResolvers();
    const prompts = [];
    const a = env.app({
      onTurn: async ctx => {
        prompts.push(ctx.prompt);
        if (prompts.length === 1) {
          ask(ctx);
          sent.resolve();
          if (early) await finish.promise;
        }
      },
    });
    a.task();
    const socket = await env.serve(a.orch);
    const one = cli(socket, 'run', '--wave', 'wave');
    await sent.promise;
    await flush();
    if (!early) assert.equal((await one).code, 2);
    const [input] = a.store.listUserInputs();
    const value = 'region-review-73';
    try {
      const ack = await answer(socket, input.inputId, value);
      assert.equal(ack.action, early ? 'buffered_until_origin_turn_ends' : 'trigger_single_resume');
      assert.equal(prompts.length, 1);
    } finally {
      finish.resolve();
    }
    await one;
    if (!early) await cli(socket, 'run', '--wave', 'wave');
    const result = a.store.getUserInput(input.inputId);
    assert.equal(result.consumed, true);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes(value), JSON.stringify({ consumed: result.consumed, prompts }));
  });
}

test('36 审批到期无需手动调用 sweepTimeouts，等待中的唯一 Worker 能收到明确拒绝', async t => {
  const env = sandbox(t);
  const pending = Promise.withResolvers();
  let decision = null;
  const a = env.app({
    clock: SystemClock, runtime: { defaultPermissionMode: 'ask' }, options: { approvalTimeoutMs: 30 },
    onTurn: async ctx => {
      const p = ctx.waitForApproval(1, 'test approval');
      pending.resolve();
      decision = await p;
    },
  });
  a.task();
  const run = cli(await env.serve(a.orch), 'run', '--wave', 'wave');
  await pending.promise;
  await delay(1200);
  const [approval] = a.store.listApprovals();
  const before = { state: approval.decisionState, decision };
  // 仅在取证后手动清扫，避免故障状态让测试进程停在未决审批上。
  await a.orch.sweepTimeouts();
  await run;
  assert.equal(decision, 'deny');
  assert.deepEqual(before, { state: 'expired', decision: 'deny' });
});

test('37 等待组在没有新事件时到期，Daemon 仍应自动处理', async t => {
  const env = sandbox(t);
  const asked = Promise.withResolvers();
  const a = env.app({
    clock: SystemClock,
    onTurn: async ctx => {
      if (ctx.hostSessionId !== 'ws:w') return;
      a.wg.requestInternalDependencies(a.w, 'req', {
        taskId: 't', originTurnId: ctx.turnId, deadlineMs: 100, quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'pm' }],
      });
      asked.resolve();
    },
  });
  a.task();
  const socket = await env.serve(a.orch);
  const run = cli(socket, 'run', '--wave', 'wave');
  await asked.promise;
  await delay(1200);
  const status = await cli(socket, 'status', '--wave', 'wave');
  const before = [a.store.getTask('t').status, status.result.status];
  await a.orch.sweepTimeouts();
  await run;
  assert.equal(a.store.getTask('t').status, 'timed_out');
  assert.deepEqual(before, ['timed_out', 'failed']);
});

test('38 PM 在协调轮提出阻塞问题，必须能从该 Wave 的人工待办中找到', async t => {
  const env = sandbox(t);
  const a = env.app({
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:pm') ask(ctx);
      else a.wg.requestInternalDependencies(a.w, 'req', {
        taskId: 't', originTurnId: ctx.turnId, quorum: { mode: 'all', threshold: 1 },
        items: [{ handlerAgentId: 'pm' }],
      });
    },
  });
  a.task();
  const run = await cli(await env.serve(a.orch), 'run', '--wave', 'wave');
  const [input] = a.store.listUserInputs({ status: 'pending' });
  assert.ok(input?.isBlocking);
  assert.deepEqual([run.code, run.result.pendingHumanInputs], [2, [input.inputId]]);
});

test('39 无等待组的任务在暂停期间发生不可重试的失败，恢复不能变回 running', async t => {
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = sandbox(t).app({
    onTurn: async () => {
      start.resolve();
      await finish.promise;
      throw new Error('non-retryable');
    },
  });
  a.task();
  const p = a.orch.dispatchTaskAttempt('t', { prompt: 'run' });
  await start.promise;
  a.wg.pauseTask(user, 'pause', 't');
  finish.resolve();
  const { attempt } = await p;
  assert.equal(attempt.status, 'failed');
  a.wg.unpauseTask(user, 'resume', 't');
  assert.equal(a.orch.scheduler.getStatusSnapshot(a.store).worker.active, 0);
  assert.equal(a.store.getTask('t').status, 'failed');
});

test('40 命令冲突返回 409 后不能留下阻止其他任务启动的取消标记', async t => {
  const env = sandbox(t);
  const a = env.app();
  a.task('x');
  a.task('y', 'w2');
  const c = new AgoraDaemonClient(await env.serve(a.orch));
  const cancel = taskId => c.request('task.cancel', { workspaceId: 'ws', taskId, commandId: 'stop-one' });
  try {
    await cancel('x');
    await assert.rejects(cancel('y'), err => err.statusCode === 409);
    assert.equal(a.store.getTask('y').status, 'ready');
    await c.runWave('wave', 'ws');
    assert.equal(a.store.listAttempts('y').length, 1);
  } finally {
    c.close();
  }
});

test('41 Worker 交付后尚未收尾，其他终端的 status 和 run 不能提前报告成功', async t => {
  const env = sandbox(t);
  const submitted = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = env.app({
    onTurn: async ctx => {
      const attempt = a.store.listAttempts('t').at(-1);
      const { artifact } = a.orch.submitArtifact(a.w, 'submit', {
        taskId: 't', attemptId: attempt.attemptId, kind: 'report', versionRef: 'v1', checksPassed: true,
      });
      submitted.resolve(artifact);
      await finish.promise;
      emitUnknown(ctx);
    },
  });
  a.task();
  const socket = await env.serve(a.orch);
  const run = cli(socket, 'run', '--wave', 'wave');
  const artifact = await submitted.promise;
  let early, other;
  try {
    try {
      a.orch.reviewArtifact(a.pm, 'accept', { artifactId: artifact.artifactId, verdict: 'accepted' });
    } catch (err) {
      assert.equal(err.statusCode, 409);
    }
    const status = await cli(socket, 'status', '--wave', 'wave');
    assert.equal(status.code, 0);
    // 第二个 CLI 调用在旧执行仍未收尾时进入，正确实现可以等待或返回进行中。
    other = cli(socket, 'run', '--wave', 'wave');
    const probe = await Promise.race([other, delay(350, null, { ref: false })]);
    early = {
      concurrentExit: probe?.code ?? null,
      active: a.orch.scheduler.getStatusSnapshot(a.store).worker.active,
      status: status.result.status, exit: status.result.exitCode,
    };
  } finally {
    finish.resolve();
  }
  const final = await run;
  await other;
  assert.equal(final.code, 2);
  assert.ok(early.active === 1 && early.concurrentExit !== 0 && early.status !== 'succeeded' && early.exit !== 0,
    JSON.stringify({ early, final: final.result.reason }));
});

test('42 Daemon 全局驻留上限较大时，工作区本地上限仍然有效', async t => {
  const env = sandbox(t);
  const start = Promise.withResolvers(), finish = Promise.withResolvers();
  const main = env.app({ ws: 'main', runtime: { maxResidentProcesses: 6 } });
  const limited = env.app({
    runtime: { maxResidentProcesses: 2, concurrency: { chief: 1, pm: 1, worker: 2 } },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:pm') return;
      start.resolve();
      await finish.promise;
    },
  });
  await env.serve(main.orch, limited.orch);
  await limited.orch.dispatchCoordinationTurn('pm', { waveId: 'wave', prompt: 'init' });
  limited.task('t1');
  limited.task('t2', 'w2');
  const first = limited.orch.dispatchTaskAttempt('t1', { prompt: 'first' });
  await start.promise;
  const second = limited.orch.dispatchTaskAttempt('t2', { prompt: 'second' }).catch(e => e);
  await flush();
  const residents = limited.orch.scheduler.listResidentSessions().filter(s => s.hostSessionId.startsWith('ws:'));
  finish.resolve();
  await first;
  const outcome = await second;
  if (outcome instanceof Error) assert.equal(outcome.statusCode, 429);
  assert.ok(residents.length <= 2, JSON.stringify(residents.map(s => s.hostSessionId)));
});

for (const [id, cursor] of [['43', true], ['44', false]]) {
  test(id + (cursor ? ' 从原游标追平' : ' 无游标首次 attach') + '，恢复仅在 turn.completed 中出现的最终答复', async t => {
    const env = sandbox(t);
    const finalText = 'final-text-only-73';
    const a = env.app({
      onTurn: async ctx => ctx.emit({
        type: 'turn.completed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
        finalText, timestamp: a.clock.now(),
      }),
    });
    a.task();
    const socket = await env.serve(a.orch);
    const from = String(a.store.getLatestWorkspaceSeq());
    await a.orch.dispatchTaskAttempt('t', { prompt: 'finish' });
    const args = cursor ? ['--from-seq', from] : [];
    const r = await cli(socket, 'attach', '--drop-deltas', ...args);
    assert.equal(r.code, 0);
    assert.ok(JSON.stringify(r.result).includes(finalText), JSON.stringify({
      missed: r.result.missedEvents.length, outputs: r.result.snapshot.recentTurnOutputs.length,
    }));
  });
}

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
    store: a.store, externalRequestId,
    repeat: () => a.wg.offerExternalDependency(pm2, 'late-v1', {
      externalRequestId, contractId, offeredRevision: 1,
    }),
    accept: v => a.wg.adoptExternalDependency(a.pm, 'adopt-' + v, {
      externalRequestId, internalRequestId, contractId, adoptedRevision: v,
    }),
  };
}


for (const [id, before] of [['45', false], ['46', true]]) {
  test(id + (before ? ' 采用 v2 前' : ' 采用 v2 后') + '，PM2 重送已被拒绝的 v1 不得覆盖 v2', t => {
    const { store, accept, repeat, externalRequestId } = externalFixture(t);
    if (!before) accept(2);
    try { repeat(); }
    catch (err) { assert.equal(err.statusCode, 409); }
    const offered = store.getExternalDependency(externalRequestId).offeredRevision;
    let error;
    if (before) {
      try { accept(2); }
      catch (err) { error = err.code; }
    }
    const adopted = store.getTaskContractAdoption('t', 'schema')?.adoptedContractRevision;
    const queued = store.listResumeIntents('queued').length;
    assert.deepEqual({ offered, adopted, queued, error }, { offered: 2, adopted: 2, queued: 1, error: undefined });
  });
}
