// 从仓库根目录运行 pnpm build，再运行 node --test --test-reporter=spec --test-timeout=15000 tests/phase2-fourth-review-cases.mjs
// 仅使用临时 SQLite、临时 Unix socket 与脚本适配器。所有资源均由本文件创建。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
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
  const dir = mkdtempSync(join(tmpdir(), 'p2d-'));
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
  if (!store.getWave('wave')) store.createWave({ waveId: 'wave', goal: 'demo' });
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

function emitUnknown(ctx) {
  ctx.emit({
    type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
    code: 'UNKNOWN', message: 'uncertain', retriable: false, executionOutcomeUnknown: true, timestamp: Date.now(),
  });
}

function ask(ctx, autoResolutionMs = null, requestId = 'q1') {
  ctx.emit({
    type: 'user_input.requested', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
    ref: {
      connectionInstanceId: ctx.connectionInstanceId, connectionGeneration: ctx.connectionGeneration,
      turnId: ctx.turnId, nativeRequestId: requestId,
    },
    isBlocking: true, autoResolutionMs, questions: [{ id: 'q1', question: 'Which region?' }], timestamp: Date.now(),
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

function rpc(socket, method, params) {
  const client = new AgoraDaemonClient(socket);
  return client.request(method, { workspaceId: 'ws', ...params }).finally(() => client.close());
}

function roleTools(a) {
  const auth = new AgentTokenAuthority('offline-review-fixture');
  const router = new RoleScopedMcpRouter(a.orch, auth);
  const roles = { pm: a.pm, w: a.w, w2: a.w2 };
  return (agent, name, args) => router.callTool(auth.issue(roles[agent]), name, args);
}

function submit(call, version = 'v1', agent = 'w') {
  return call(agent, 'agora_handoff', {
    action: 'submit_artifact', kind: 'report', versionRef: version, checksPassed: true,
  }).artifact;
}

function accept(call, artifactId) {
  return call('pm', 'agora_handoff', { action: 'review_artifact', artifactId, verdict: 'accepted' });
}


test('66 同一停机命令并发重放，关闭操作一次且返回同一最终证据', async t => {
  const env = sandbox(t);
  const a = env.app({ onTurn: async ctx => emitUnknown(ctx) });
  const socket = await env.serve(a.orch);
  a.task();
  const { executionIntent: old } = await a.orch.dispatchTaskAttempt('t', { prompt: 'first' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const close = a.mock.closeSession.bind(a.mock);
  let count = 0;
  a.mock.closeSession = async sid => {
    count++;
    entered.resolve();
    await release.promise;
    await close(sid);
  };
  const stop = () => rpc(socket, 'reconcile.execute', {
    intentId: old.intentId, action: 'request-stop', commandId: 'same-stop',
  });
  const first = stop();
  await entered.promise;
  const duplicate = stop();
  await delay(40);
  release.resolve();
  const results = await Promise.all([first, duplicate, stop()]);
  assert.equal(count, 1);
  assert.deepEqual(results.map(r => r.intent.stopEvidence), Array(3).fill('stopped_partial'));
  assert.deepEqual(results.map(r => r.replayed), [false, true, true]);
});

test('67 同一连接被下一轮使用时，核对旧尝试不能终止另一 Wave 的任务', async t => {
  const env = sandbox(t);
  const active = Promise.withResolvers(), finish = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const a = env.app({
    runtime: { concurrency: { interaction: 2, execution: 2 } },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:pm') {
        accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
        return;
      }
      if (ctx.prompt.includes('TASK:x ')) return emitUnknown(ctx);
      active.resolve(ctx);
      await finish.promise;
      if (!ctx.isCancelled()) submit(call);
    },
  });
  const socket = await env.serve(a.orch);
  a.store.createWave({ waveId: 'other', goal: 'unrelated' });
  for (const [id, waveId] of [['x', 'wave'], ['y', 'other']]) {
    const targetDir = join(a.w.fileScope.writableRoots[0], id);
    mkdirSync(targetDir);
    a.task(id, 'w', { waveId, targetDir });
  }
  const call = roleTools(a);
  const first = await cli(socket, 'auto', '--wave', 'wave');
  assert.equal(first.code, 2);
  const [old] = a.store.listExecutionIntents({ taskId: 'x' });
  assert.equal(old.stopEvidence, 'unknown');
  const other = cli(socket, 'auto', '--wave', 'other');
  const ctx = await Promise.race([active.promise, other.then(() => null), delay(700, null, { ref: false })]);
  const close = a.mock.closeSession.bind(a.mock);
  a.mock.closeSession = async sid => { closing.resolve(); await close(sid); };
  const stop = cli(socket, 'reconcile', old.intentId, '--action', 'request-stop');
  await Promise.race([closing.promise, stop, delay(500, null, { ref: false })]);
  finish.resolve();
  const [outcome, stopped] = await Promise.all([other, stop]);
  const next = a.store.getTask('y').status;
  // 也允许在原连接未核对前暂停调度这个宿主。
  if (!ctx && next === 'ready') return;
  const info = {
    sameConnection: old.connectionInstanceId === ctx?.connectionInstanceId,
    next, exit: outcome.code, oldEvidence: stopped.result?.intent?.stopEvidence,
  };
  assert.equal(next, 'succeeded', JSON.stringify(info));
});

test('68 取消含待核对尝试的 Wave 后，核对操作不能产生永远无法调度的 ready 任务', async t => {
  const env = sandbox(t);
  const a = env.app({ onTurn: async ctx => emitUnknown(ctx) });
  const socket = await env.serve(a.orch);
  a.task();
  const r = await cli(socket, 'auto', '--wave', 'wave');
  assert.equal(r.code, 2);
  const [intent] = a.store.listExecutionIntents();
  await rpc(socket, 'wave.cancel', { waveId: 'wave', commandId: 'user-cancel' });
  const reconcile = action => cli(socket, 'reconcile', intent.intentId, '--action', action);
  assert.equal((await reconcile('request-stop')).result.intent.stopEvidence, 'stopped_partial');
  const retry = await reconcile('retry-clean');
  if (retry.code !== 0) {
    assert.equal(a.store.getExecutionIntent(intent.intentId).status, 'needs_reconciliation');
    return;
  }
  const after = await cli(socket, 'auto', '--wave', 'wave');
  assert.equal(after.code, 130, JSON.stringify({
    cancelled: a.store.getWave('wave').cancelledByUser, task: a.store.getTask('t').status,
    status: after.result.status, reason: after.result.reason, attempts: a.store.listAttempts().length,
  }));
});


const region = 'review-west-774';

for (const [id, pause, expires] of [['69', false, false], ['70', true, false], ['71', true, true]]) {
  const title = expires ? '暂停期间问题逾期' : pause ? '暂停期间收到有效回答' : '直接回答';
  test(id + ' ' + title + '，恢复后不能等待一个已经关闭的问题', async t => {
    const env = sandbox(t);
    let runs = 0;
    const a = env.app({
      onTurn: async ctx => {
        if (ctx.hostSessionId === 'ws:w') {
          if (++runs === 1) ask(ctx, 100);
          else if (ctx.prompt.includes(region)) submit(call);
          else throw new Error('Missing human answer');
        } else accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
      },
    });
    const call = roleTools(a);
    a.task();
    const socket = await env.serve(a.orch);
    const first = await cli(socket, 'auto', '--wave', 'wave');
    assert.equal(first.code, 2);
    const [input] = first.result.pendingHumanInputs;
    assert.ok(input);
    if (pause) await rpc(socket, 'task.pause', { taskId: 't', commandId: 'pause' });
    if (expires) {
      a.clock.advance(101);
      await a.orch.sweepTimeouts();
    } else {
      await answer(socket, input, region);
    }
    if (pause) await rpc(socket, 'task.unpause', { taskId: 't', commandId: 'resume' });
    const result = await cli(socket, 'auto', '--wave', 'wave');
    const info = {
      state: a.store.getUserInput(input).status, task: a.store.getTask('t').status, runs,
      code: result.code, pending: result.result.pendingHumanInputs,
    };
    if (!expires) assert.deepEqual([runs, result.code], [2, 0], JSON.stringify(info));
    else assert.ok(result.code !== 2 || info.pending.length > 0, JSON.stringify(info));
  });
}

test('72 原轮已确认的第一项回答不得因第二项投递失效而重发', async t => {
  const env = sandbox(t);
  const first = Promise.withResolvers(), second = Promise.withResolvers(), end = Promise.withResolvers();
  const replies = [], prompts = [];
  const a = env.app({
    options: { userInputPolicy: 'in_turn' },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:w') {
        prompts.push(ctx.prompt);
        if (prompts.length === 1) {
          ask(ctx, null, 'one');
          first.resolve();
          await second.promise;
          ask(ctx, null, 'two');
          await end.promise;
        }
        submit(call, 'v' + prompts.length);
      } else {
        call('pm', 'agora_handoff', {
          action: 'review_artifact', artifactId: /artifactId=(\S+)/.exec(ctx.prompt)[1],
          verdict: prompts.length === 1 ? 'rejected' : 'accepted',
        });
      }
    },
  });
  const call = roleTools(a);
  a.mock.respondUserInput = async (_sid, ref, answers) => {
    if (ref.nativeRequestId === 'two') return 'stale';
    replies.push(answers.q1[0]);
    return 'engine_confirmed';
  };
  const socket = await env.serve(a.orch);
  a.task();
  const run = cli(socket, 'auto', '--wave', 'wave');
  await first.promise;
  await flush();
  const [one] = a.store.listUserInputs();
  await answer(socket, one.inputId, region);
  assert.deepEqual(replies, [region]);
  second.resolve();
  await flush();
  const [two] = a.store.listUserInputs({ status: 'pending' });
  let ack;
  try {
    ack = await answer(socket, two.inputId, 'review-east-2');
  } catch (err) {
    assert.ok([409, 410].includes(err.statusCode), String(err));
  } finally {
    end.resolve();
  }
  await run;
  const duplicate = prompts.slice(1).some(p => p.includes(region));
  assert.ok(ack?.action !== 'delivered_in_turn' && !duplicate, JSON.stringify({
    secondAction: ack?.action, firstAnswerRepeated: duplicate,
    newPromptCount: prompts.length - 1, firstDelivery: a.store.getUserInput(one.inputId).deliveredAttemptId,
  }));
});

for (const [id, explicit] of [['75', true], ['76', false]]) {
  test(id + ' 同项目两个 Worker 共用同一目录，' + (explicit ? '显式指定目录' : '使用默认可写目录') + '时自动排队', async t => {
    const env = sandbox(t);
    const trace = [];
    const a = env.app({
      clock: SystemClock,
      onTurn: async ctx => {
        const actor = ctx.hostSessionId.split(':')[1];
        trace.push(actor);
        if (actor === 'pm') accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
        else {
          await flush(); // 模拟普通异步 I/O，让另一项派单与本轮重叠。
          submit(call, 'version-' + actor, actor);
        }
      },
    });
    a.store.upsertProject({projectId:'p',rootDir:a.w.fileScope.projectRoots[0],name:'App',pmAgentId:'pm',status:'active'});
    a.w2 = { ...a.w2, fileScope: a.w.fileScope };
    a.orch.registerAgent(a.w2, { engineKind: 'scripted-mock' });
    const call = roleTools(a);
    let dispatchCalls = 0;
    const dispatch = a.orch.dispatchTaskAttempt.bind(a.orch);
    a.orch.dispatchTaskAttempt = (...args) => {
      dispatchCalls++;
      return dispatch(...args);
    };
    for (const actor of ['w', 'w2']) {
      call('pm', 'agora_collaborate', {
        action: 'delegate', waveId: 'wave', text: actor, agent: actor, acceptor: 'pm', acceptanceCriteria: 'ok',
        ...(explicit ? { targetDir: a.w.fileScope.writableRoots[0] } : {}),
      });
    }
    const r = await cli(await env.serve(a.orch), 'auto', '--wave', 'wave');
    const result = {
      status: r.result?.status, trace, dispatchCalls, attempts: a.store.listAttempts().length,
      tasks: a.store.listTasks().map(t => t.status),
    };
    assert.ok(r.code === 0 && result.attempts === 2, JSON.stringify(result));
  });
}

test('77 同一 Daemon 的两个工作区指向同一实际目录，写者不可重叠', async t => {
  const env = sandbox(t);
  const first = Promise.withResolvers(), second = Promise.withResolvers(), release = Promise.withResolvers();
  let active = 0, peak = 0;
  const onTurn = async ctx => {
    const [ws, role] = ctx.hostSessionId.split(':');
    const call = calls[ws];
    if (role === 'pm') {
      accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
      return;
    }
    peak = Math.max(peak, ++active);
    (ws === 'ws' ? first : second).resolve();
    await release.promise;
    active--;
    submit(call);
  };
  const a = env.app({ onTurn, clock: SystemClock });
  const b = env.app({ ws: 'other', onTurn, clock: SystemClock });
  const dir = a.w.fileScope.writableRoots[0];
  b.w = { ...b.w, fileScope: a.w.fileScope };
  b.orch.registerAgent(b.w, { engineKind: 'scripted-mock' });
  const calls = { ws: roleTools(a), other: roleTools(b) };
  a.task('one', 'w', { targetDir: dir });
  b.task('two', 'w', { targetDir: dir });
  const socket = await env.serve(a.orch, b.orch);
  const p = rpc(socket, 'wave.run', { waveId: 'wave' });
  await first.promise;
  const q = rpc(socket, 'wave.run', { waveId: 'wave', workspaceId: 'other' }).catch(e => e);
  await Promise.race([second.promise, q, delay(300, null, { ref: false })]);
  const locks = [a, b].map(app => app.orch.lockManager.inspect(dir)?.status);
  release.resolve();
  const results = await Promise.all([p, q]);
  assert.equal(peak, 1, JSON.stringify({ peak, locks, statuses: results.map(r => r.status) }));
});

for (const [id, failOnce] of [['78', false], ['79', true]]) {
  test(id + ' 重启后恢复 PM 的人工回答，' + (failOnce ? '首次打开失败后仍可重试' : '首次打开成功'), async t => {
    const env = sandbox(t);
    const old = createApp(env.dir, {
      onTurn: async ctx => {
        if (ctx.hostSessionId === 'ws:w') {
          oldTools('w', 'agora_handoff', { action: 'request', items: [{handlerAgentId: 'pm', summary: 'Which region?'}] });
        } else ask(ctx);
      },
    });
    const oldTools = roleTools(old);
    old.task();
    const start = await old.orch.runWave('wave');
    assert.equal(start.exitCode, 2);
    const [inputId] = start.pendingHumanInputs;
    assert.equal(old.store.getUserInput(inputId).hostSessionId, 'ws:pm');
    await old.orch.answerUserInput(user, 'respond', { inputId, answers: { q1: [region] } });
    await old.orch.shutdown();

    let openFailures = 0;
    const pmPrompts = [];
    const a = env.app({
      onTurn: async ctx => {
        if (ctx.hostSessionId === 'ws:w') submit(call);
        else if (ctx.prompt.includes('REVIEW_ARTIFACT')) accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
        else {
          pmPrompts.push(ctx.prompt);
          if (ctx.prompt.includes(region)) {
            const pending = call('pm', 'agora_handoff', { action: 'list' }).internal[0];
            call('pm', 'agora_handoff', { action: 'resolve_internal', requestId: pending.requestId, stage: 'adopted' });
          }
        }
      },
    });
    const call = roleTools(a);
    const open = a.mock.openSession.bind(a.mock);
    a.mock.openSession = async (...args) => {
      if (failOnce && args[0].hostSessionId === 'ws:pm' && openFailures === 0) {
        openFailures++;
        throw new Error('simulated failure before PM startTurn');
      }
      return open(...args);
    };
    const socket = await env.serve(a.orch);
    const r1 = await cli(socket, 'auto', '--wave', 'wave');
    const r2 = r1.code === 0 ? r1 : await cli(socket, 'auto', '--wave', 'wave');
    const evidence = {
      openFailures, starts: pmPrompts.length, answers: pmPrompts.filter(p => p.includes(region)).length,
      bound: a.store.getUserInput(inputId).deliveredAttemptId, task: a.store.getTask('t').status, exit: r2.code,
    };
    assert.ok(evidence.answers === 1 && r2.code === 0, JSON.stringify(evidence));
  });
}

test('80 关闭空闲会话失败时，公开运行入口应报告错误且不能连续空转', async t => {
  const env = sandbox(t);
  const a = env.app({ runtime: { maxResidentProcesses: 1 } });
  const socket = await env.serve(a.orch);
  a.store.createWave({ waveId: 'old', goal: 'warm' });
  a.task('warm', 'w', { waveId: 'old' });
  await a.orch.dispatchTaskAttempt('warm', { prompt: 'entry' });
  a.task('next', 'w2');
  let closeRequests = 0;
  const close = a.mock.closeSession.bind(a.mock);
  a.mock.closeSession = async id => {
    if (id === 'ws:w') {
      closeRequests++;
      throw new Error('simulated close failure');
    }
    return close(id);
  };
  try {
    const run = await cli(socket, 'auto', '--wave', 'wave');
    const attempts = a.store.listAttempts('next').length;
    const info = { closeRequests, attempts, exit: run.code, reason: run.result?.reason };
    assert.equal(attempts, 0);
    assert.ok(closeRequests > 0 && closeRequests < 500 && run.result?.reason !== 'in_progress', JSON.stringify(info));
  } finally {
    a.mock.closeSession = close;
  }
});

for (const [id, earlyCandidate] of [['81', false], ['82', true]]) {
  test(id + ' 阻塞依赖未满足时' + (earlyCandidate ? '已有阶段候选' : '没有候选') + '，Wave 不应提前报告成功', async t => {
    const env = sandbox(t);
    const trace = [];
    const a = env.app({
      onTurn: async ctx => {
        if (ctx.hostSessionId === 'ws:w') {
          if (ctx.prompt.includes('mode=initial')) {
            trace.push('request');
            call('w', 'agora_handoff', {
              action: 'request', items: [{handlerAgentId: 'pm', summary: 'Need review data'}],
            });
            if (earlyCandidate) submit(call, 'draft');
          } else {
            trace.push('resume');
            submit(call, 'final');
          }
        } else if (ctx.prompt.includes('REVIEW_ARTIFACT')) {
          trace.push('review');
          accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
        } else {
          trace.push('resolve');
          call('pm', 'agora_handoff', {
            action: 'resolve_internal', requestId: /requestId=(\S+)/.exec(ctx.prompt)[1], stage: 'adopted',
          });
        }
      },
    });
    const call = roleTools(a);
    a.task();
    const socket = await env.serve(a.orch);
    const r = await cli(socket, 'auto', '--wave', 'wave');
    const groups = a.store.listWaitGroups().map(g => g.status);
    if (!earlyCandidate) assert.equal(r.code, 0);
    const unresolved = groups.includes('collecting') || !trace.includes('resume');
    assert.ok(!(r.code === 0 && unresolved), JSON.stringify({ trace, groups, wave: r.result.status, exit: r.code }));
  });
}
