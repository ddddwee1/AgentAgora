// 从仓库根目录运行 pnpm build，再运行 node --test --test-reporter=spec --test-timeout=15000 tests/phase2-third-review-cases.mjs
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
  const dir = mkdtempSync(join(tmpdir(), 'p2c-'));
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

function ask(ctx, autoResolutionMs = null) {
  ctx.emit({
    type: 'user_input.requested', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
    ref: {
      connectionInstanceId: ctx.connectionInstanceId, connectionGeneration: ctx.connectionGeneration,
      turnId: ctx.turnId, nativeRequestId: 'q1',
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

function childExit(env, mode, status) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, env.dir],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, status, child.stderr);
}

if (process.argv[2] === '--exit-during-turn') {
  const dir = process.argv[3];
  assert.ok(dir?.startsWith(join(tmpdir(), 'p2c-')));
  const a = createApp(dir, { onTurn: async () => process.exit(86) });
  const targetDir = join(a.w.fileScope.writableRoots[0], 'old');
  mkdirSync(targetDir);
  a.task('t', 'w', { targetDir });
  await a.orch.dispatchTaskAttempt('t', { prompt: 'original' });
  process.exit(1);
}

for (const [id, reuse] of [['47', false], ['48', true]]) {
  test(id + ' 重启后核对旧执行，' + (reuse ? '同一 Worker 已建立新连接' : '尚未建立新连接'), async t => {
    const env = sandbox(t);
    childExit(env, '--exit-during-turn', 86);
    const a = env.app();
    const socket = await env.serve(a.orch);
    const [old] = a.store.listExecutionIntents();
    assert.equal(old.stopEvidence, 'unknown');
    assert.equal(a.orch.scheduler.getReconcilingSlotCount(), 1);
    const closed = [];
    const close = a.mock.closeSession.bind(a.mock);
    a.mock.closeSession = async sid => { closed.push(sid); await close(sid); };
    if (reuse) {
      // 先使用一个独立协调会话，让新旧 mock 原生会话号也不同。
      a.store.createWave({ waveId: 'other', goal: 'independent' });
      await a.orch.dispatchCoordinationTurn('pm', { waveId: 'other', prompt: 'prepare' });
      const dir = join(a.w.fileScope.writableRoots[0], 'other');
      mkdirSync(dir);
      a.task('other-task', 'w', { waveId: 'other', targetDir: dir });
      try {
        await a.orch.dispatchTaskAttempt('other-task', { prompt: 'second epoch' });
        const current = a.store.listExecutionIntents({ taskId: 'other-task' })[0];
        assert.equal(current.hostSessionId, old.hostSessionId);
        assert.notEqual(current.nativeSessionId, old.nativeSessionId);
      } catch (e) {
        // 也允许在旧连接未核对时阻止该宿主重开。
        assert.ok([409, 429].includes(e.statusCode), String(e));
      }
    }
    const reconcile = action => cli(socket, 'reconcile', old.intentId, '--action', action);
    await reconcile('request-stop');
    const retry = await reconcile('retry-clean');
    const state = {
      closed: [...closed], evidence: a.store.getExecutionIntent(old.intentId).stopEvidence,
      retryAccepted: retry.code === 0, lock: a.orch.lockManager.inspect(old.targetDir)?.status ?? null,
    };
    assert.deepEqual(state, { closed: [], evidence: 'unknown', retryAccepted: false, lock: 'reconciliation_protected' });
  });
}

test('49 异步停机完成后，同一命令号应重放最终回执', async t => {
  const env = sandbox(t);
  const a = env.app({ onTurn: async ctx => emitUnknown(ctx) });
  const socket = await env.serve(a.orch);
  a.task();
  const { executionIntent: intent } = await a.orch.dispatchTaskAttempt('t', { prompt: 'work' });
  const stop = () => cli(socket, 'reconcile', intent.intentId, '--action', 'request-stop', '--command-id', 'same-stop');
  const first = await stop(), again = await stop();
  assert.deepEqual([first.code, again.code, again.result.replayed], [0, 0, true]);
  assert.equal(first.result.intent.stopEvidence, 'stopped_partial');
  assert.equal(again.result.intent.stopEvidence, first.result.intent.stopEvidence);
});

test('50 retry-clean 提升任务版本后，旧版未裁决交付物不得完成新版', async t => {
  const env = sandbox(t);
  let old;
  const a = env.app({
    onTurn: async ctx => {
      old = submit(call);
      emitUnknown(ctx);
    },
  });
  const call = roleTools(a);
  a.task();
  const socket = await env.serve(a.orch);
  const run1 = await cli(socket, 'auto', '--wave', 'wave');
  assert.equal(run1.code, 2);
  const [intent] = a.store.listExecutionIntents();
  for (const action of ['request-stop', 'retry-clean']) {
    assert.equal((await cli(socket, 'reconcile', intent.intentId, '--action', action)).code, 0);
  }
  const task = a.store.getTask('t');
  assert.deepEqual([task.status, task.revision], ['ready', 2]);
  try { accept(call, old.artifactId); }
  catch (err) { assert.equal(err.statusCode, 409); }
  const after = await cli(socket, 'status', '--wave', 'wave');
  const attempts = a.store.listAttempts('t').map(attempt => attempt.taskRevision);
  // 只有在已误报成功时才再次验证 run 的进程退出码，避免在已修复的实现上启动有效返工。
  const run2 = after.result.status === 'succeeded' ? await cli(socket, 'auto', '--wave', 'wave') : null;
  assert.ok(a.store.getTask('t').status === 'ready' && after.result.status !== 'succeeded',
    JSON.stringify({ attempts, revision: task.revision, wave: after.result.status, exit: run2?.code }));
});

const region = 'CENTRAL-713';
if (['--answer-saved', '--exit-before-launch'].includes(process.argv[2])) {
  const dir = process.argv[3];
  assert.ok(dir?.startsWith(join(tmpdir(), 'p2c-')));
  const first = createApp(dir, { onTurn: async ctx => ask(ctx) });
  first.task();
  await first.orch.dispatchTaskAttempt('t', { prompt: 'question' });
  const [ui] = first.store.listUserInputs();
  await first.orch.answerUserInput(user, 'answer', { inputId: ui.inputId, answers: { q1: [region] } });
  assert.equal(first.store.getTask('t').status, 'ready');
  await first.orch.shutdown();
  if (process.argv[2] === '--answer-saved') process.exit(85);
  // 此次打开前已提交执行意图。进程在打开新会话的入口退出，未调用 startTurn。
  const second = createApp(dir);
  second.mock.openSession = async () => process.exit(87);
  await second.orch.runWave('wave');
  process.exit(1);
}

for (const [id, beforeLaunch] of [['51', false], ['52', true]]) {
  test(id + ' 人工回答在' + (beforeLaunch ? '下一尝试已登记但未外发时中断' : '下一尝试登记前重启') + '后仍能送达', async t => {
    const env = sandbox(t);
    childExit(env, beforeLaunch ? '--exit-before-launch' : '--answer-saved', beforeLaunch ? 87 : 85);
    const prompts = [];
    const a = env.app({
      onTurn: async ctx => {
        if (ctx.hostSessionId === 'ws:w') {
          prompts.push(ctx.prompt);
          if (!ctx.prompt.includes(region)) throw new Error('missing reply');
          submit(call, 'chosen-' + region);
        } else accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
      },
    });
    const call = roleTools(a);
    const socket = await env.serve(a.orch);
    const [saved] = a.store.listUserInputs();
    assert.deepEqual(saved.answers, { q1: [region] });
    if (beforeLaunch) {
      const [old] = a.store.listExecutionIntents({ status: 'needs_reconciliation' });
      assert.equal(old.stopEvidence, 'stopped_clean');
      const retry = await cli(socket, 'reconcile', old.intentId, '--action', 'retry-clean');
      assert.equal(retry.code, 0, retry.err);
    }
    const run = await cli(socket, 'auto', '--wave', 'wave');
    const info = { boundBefore: saved.deliveredAttemptId, prompts, status: run.result?.status };
    assert.ok(prompts.length === 1 && prompts[0].includes(region) && run.code === 0, JSON.stringify(info));
  });
}

test('53 已在原轮交付的人工回答不会在后续返工中再次注入', async t => {
  const env = sandbox(t);
  const question = Promise.withResolvers(), delivered = Promise.withResolvers();
  const seen = [];
  const a = env.app({
    options: { userInputPolicy: 'in_turn' },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:w') {
        seen.push(ctx.prompt);
        if (seen.length === 1) {
          ask(ctx);
          question.resolve();
          await delivered.promise;
        }
        submit(call, 'v' + seen.length);
      } else {
        call('pm', 'agora_handoff', {
          action: 'review_artifact', artifactId: /artifactId=(\S+)/.exec(ctx.prompt)[1],
          verdict: seen.length === 1 ? 'rejected' : 'accepted',
        });
      }
    },
  });
  const call = roleTools(a);
  let received;
  a.mock.respondUserInput = async (_host, _ref, answers) => {
    received = answers;
    delivered.resolve();
    return 'engine_confirmed';
  };
  a.task();
  const socket = await env.serve(a.orch);
  const run = cli(socket, 'auto', '--wave', 'wave');
  await question.promise;
  await flush();
  const ack = await answer(socket, a.store.listUserInputs()[0].inputId, region);
  assert.equal(ack.action, 'delivered_in_turn');
  assert.equal((await run).code, 0);
  assert.deepEqual(received, { q1: [region] });
  assert.equal(seen.length, 2);
  assert.ok(!seen[1].includes(region), JSON.stringify({ received, rework: seen[1] }));
});

test('54 用户取消正在等人工回答的 Wave，已终结的问题不应继续阻挡退出', async t => {
  const env = sandbox(t);
  const a = env.app({ onTurn: async ctx => ask(ctx) });
  a.task();
  const socket = await env.serve(a.orch);
  const run = await cli(socket, 'auto', '--wave', 'wave');
  assert.equal(run.code, 2);
  await rpc(socket, 'wave.cancel', { waveId: 'wave', commandId: 'stop' });
  const after = await cli(socket, 'auto', '--wave', 'wave');
  assert.deepEqual([a.store.getTask('t').status, after.code, after.result.pendingHumanInputs], ['cancelled', 130, []]);
});

for (const [id, concurrency] of [['55', 1], ['56', 2]]) {
  test(id + ' 一个任务失败不阻断其余任务，Worker 并发为 ' + concurrency, async t => {
    const env = sandbox(t);
    const started = [];
    const a = env.app({
      runtime: {
        concurrency: { chief: 1, pm: 1, worker: concurrency },
      },
      onTurn: async ctx => {
        started.push(ctx.hostSessionId);
        throw new Error('stop immediately after first start');
      },
    });
    a.task('t1');
    a.task('t2', 'w2');
    const r = await cli(await env.serve(a.orch), 'auto', '--wave', 'wave');
    const actual = {
      starts: started.length, turns: r.result.totalTurnsUsed, attempts: a.store.listAttempts().length,
      states: a.store.listTasks().map(t => t.status).sort(),
    };
    assert.deepEqual(actual, { starts: 2, turns: 2, attempts: 2, states: ['failed', 'failed'] });
  });
}

for (const [id, initial] of [['57', 0], ['58', 600]]) {
  test(id + ' 长任务仍能完成验收，重复运行不增加轮次', async t => {
    const env = sandbox(t);
    const a = env.app({
      onTurn: async ctx => {
        if (ctx.hostSessionId === 'ws:w') submit(call);
        else accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
      },
    });
    const call = roleTools(a);
    a.task();
    const socket = await env.serve(a.orch);
    const results = [];
    a.store.updateWave('wave', {totalTurnsUsed: initial});
    for (let i = 0; i < 2; i++) {
      const r = await cli(socket, 'auto', '--wave', 'wave');
      results.push([r.result.status, r.result.reason, r.result.totalTurnsUsed, a.store.getTask('t').status]);
    }
    assert.equal(a.store.listArtifacts().length, 1);
    assert.ok(results.every(([state,,turns]) => state === 'succeeded' && turns === initial + 2));
    assert.ok(results.every(([state]) => state !== 'running'), JSON.stringify(results));
  });
}

test('59 另一 Wave 临时占满 Worker 池，释放后原请求应可自动继续', async t => {
  const env = sandbox(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = env.app({
    clock: SystemClock,
    runtime: { concurrency: { chief: 1, pm: 1, worker: 1 } },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:w') {
        started.resolve();
        await finish.promise;
      } else if (ctx.hostSessionId === 'ws:w2') submit(call, 'v1', 'w2');
      else accept(call, /artifactId=(\S+)/.exec(ctx.prompt)[1]);
    },
  });
  const call = roleTools(a);
  a.store.createWave({ waveId: 'other', goal: 'waiting' });
  a.task();
  a.task('t2', 'w2', { waveId: 'other' });
  const socket = await env.serve(a.orch);
  const first = a.orch.dispatchTaskAttempt('t', { prompt: 'holding' });
  await started.promise;
  const other = cli(socket, 'auto', '--wave', 'other');
  const early = await Promise.race([other, delay(300, null, { ref: false })]);
  finish.resolve();
  await first;
  const eventual = await other;
  await flush();
  const task = a.store.getTask('t2');
  assert.ok(task.status === 'succeeded' && eventual.code === 0, JSON.stringify({
    returnedBeforeRelease: early !== null, status: eventual.result.status, exit: eventual.code, task: task.status,
    attempts: a.store.listAttempts('t2').length,
  }));
});

test('60 休眠旧 Worker 失败时不得当作驻留名额已释放', async t => {
  const env = sandbox(t);
  const a = env.app({ runtime: { maxResidentProcesses: 1 } });
  const alive = new Set(), opened = a.mock.openSession.bind(a.mock), close = a.mock.closeSession.bind(a.mock);
  a.mock.openSession = async (...args) => {
    const r = await opened(...args);
    alive.add(args[0].hostSessionId);
    return r;
  };
  a.mock.closeSession = async id => {
    if (id === 'ws:w') throw new Error('simulated unconfirmed stop');
    await close(id);
    alive.delete(id);
  };
  a.task();
  a.task('t2', 'w2');
  await a.orch.dispatchTaskAttempt('t', { prompt: 'idle' });
  try {
    try { await a.orch.dispatchTaskAttempt('t2', { prompt: 'try' }); }
    catch (e) { assert.match(String(e), /unconfirmed|capacity|resident|close/i); }
    const accounted = a.orch.scheduler.listResidentSessions().map(s => s.hostSessionId);
    assert.ok(alive.size === 1 && accounted.includes('ws:w'), JSON.stringify({ alive: [...alive], accounted }));
  } finally {
    a.mock.closeSession = close;
    await close('ws:w');
  }
});

// 简化的双项目协作。所有角色通过 MCP 取得上下文，测试代码只建初始任务并读取结果。
for (const [id, cap] of [['61', 3], ['62', 2]]) {
  test(id + ' 两名 PM 和一个 Worker 轮次，驻留上限 ' + cap + '，W2 应能接单或提前得到容量诊断', async t => {
    const env = sandbox(t);
    const trace = [];
    const contractId = 'example';
    const a = env.app({
      clock: SystemClock,
      runtime: { maxResidentProcesses: cap, concurrency: { chief: 1, pm: 2, worker: 1 } },
      onTurn: async ctx => {
        const agent = ctx.hostSessionId.split(':')[1];
        const prompt = ctx.prompt;
        trace.push(agent);
        const use = (tool, args) => router.callTool(auth.issue(actors[agent]), tool, args);
        const dep = args => use('agora_handoff', args);
        const handoff = args => use('agora_handoff', args);
        if (agent === 'w' && prompt.includes('mode=initial')) {
          dep({ action: 'request', items: [{handlerAgentId: 'pm', contractId, summary: 'Need example schema'}] });
        } else if (agent === 'w' || agent === 'remote') {
          handoff({ action: 'submit_artifact', kind: 'report', versionRef: 'v1', checksPassed: true });
        } else if (prompt.includes('REVIEW_ARTIFACT')) {
          handoff({ action: 'review_artifact', artifactId: /artifactId=(\S+)/.exec(prompt)[1], verdict: 'accepted' });
        } else if (prompt.includes('INTERNAL_DEP')) {
          dep({
            action: 'request_external', internalRequestId: /requestId=(\S+)/.exec(prompt)[1],
            toProjectId: 'other', toPmId: 'lead', contractId, summary: 'Need example schema',
          });
        } else if (prompt.includes('EXTERNAL_DEP_INBOUND')) {
          const { tasks } = use('agora_context', {});
          if (tasks.length === 0) {
            use('agora_collaborate',{ action: 'delegate', waveId: /waveId=(\S+)/.exec(prompt)[1], projectId: 'other',
              text: 'example', agent: 'remote', acceptor: 'lead', acceptanceCriteria: 'valid' });
          } else if (tasks[0].status === 'succeeded') {
            const { contract } = use('agora_board', { action: 'publish_contract', contractId, schemaPayload: '{}' });
            dep({ action: 'offer', contractId, externalRequestId: /externalRequestId=(\S+)/.exec(prompt)[1],
              offeredRevision: contract.revision });
          }
        } else if (prompt.includes('EXTERNAL_OFFER')) {
          dep({ action: 'adopt', contractId, externalRequestId: /externalRequestId=(\S+)/.exec(prompt)[1],
            internalRequestId: /internalRequestId=(\S+)/.exec(prompt)[1], adoptedRevision: 1 });
        }
      },
    });
    const auth = new AgentTokenAuthority('offline-review-two-projects');
    const router = new RoleScopedMcpRouter(a.orch, auth);
    a.store.upsertProject({projectId:'p',rootDir:a.pm.fileScope.projectRoots[0],name:'App',pmAgentId:'pm',status:'active'});
    a.store.upsertProject({projectId:'other',rootDir:join(env.dir,'other'),name:'Other',pmAgentId:'lead',status:'active'});
    const actors = { w: a.w, pm: a.pm };
    for (const [agentId, role] of [['lead', 'pm'], ['remote', 'worker']]) {
      const root = join(env.dir, 'other', agentId);
      mkdirSync(root, { recursive: true });
      actors[agentId] = {
        ...a.w, agentId, role, projectId: 'other',
        fileScope: { ...a.w.fileScope, projectRoots: [root], writableRoots: [root] },
        allowedScopes: role === 'pm' ? ['project:other', 'council'] : ['project:other'],
      };
      a.orch.registerAgent(actors[agentId], { engineKind: 'scripted-mock' });
    }
    a.task();
    const r = await cli(await env.serve(a.orch), 'auto', '--wave', 'wave');
    const report = {
      trace, status: r.result?.status, reason: r.result?.reason,
      residents: a.orch.scheduler.listResidentSessions().map(s => s.agentId),
      tasks: a.store.listTasks().map(row => [row.assignee, row.status]),
    };
    const refusedBeforeWork = cap === 2 && trace.length === 0 && /resident|capacity|驻留/i.test(r.err + r.result?.reason);
    assert.ok(refusedBeforeWork || (r.code === 0 && trace.includes('remote')), JSON.stringify(report));
  });
}

test('64 Wave 在等待驻留名额时取消，名额释放后不得再启动 PM', async t => {
  const env = sandbox(t);
  const evicting = Promise.withResolvers(), finish = Promise.withResolvers();
  let pmStarts = 0;
  const a = env.app({
    runtime: { maxResidentProcesses: 1 },
    onTurn: async ctx => {
      if (ctx.hostSessionId === 'ws:pm') pmStarts++;
      else call('w', 'agora_handoff', { action: 'request', items: [{handlerAgentId: 'pm', summary: 'review'}] });
    },
  });
  const call = roleTools(a);
  const socket = await env.serve(a.orch);
  const close = a.mock.closeSession.bind(a.mock);
  a.mock.closeSession = async id => {
    if (id === 'ws:w') {
      evicting.resolve();
      await finish.promise;
    }
    await close(id);
  };
  a.task();
  const run = cli(socket, 'auto', '--wave', 'wave');
  await evicting.promise;
  const cancel = rpc(socket, 'wave.cancel', { waveId: 'wave', wait: false, commandId: 'stop' });
  let before;
  try {
    before = await Promise.race([cancel, delay(500, null, { ref: false })]);
  } finally {
    finish.resolve();
  }
  await cancel;
  const final = await run;
  assert.equal(final.code, 130);
  assert.equal(pmStarts, 0, JSON.stringify({
    before: before?.summary?.status, pmStarts, turns: final.result.totalTurnsUsed, final: final.result.status,
  }));
});

test('65 人工输入逾期后，awaiting_human 仍须提供可用的恢复入口', async t => {
  const env = sandbox(t);
  const a = env.app({
    clock: SystemClock,
    onTurn: async ctx => ask(ctx, 150),
  });
  a.task();
  const socket = await env.serve(a.orch);
  const pending = await cli(socket, 'auto', '--wave', 'wave');
  assert.equal(pending.code, 2);
  const [old] = pending.result.pendingHumanInputs;
  assert.ok(old);
  await delay(400);
  const current = await cli(socket, 'auto', '--wave', 'wave');
  const record = a.store.getUserInput(old);
  assert.equal(record.status, 'expired');
  assert.ok(current.code !== 2 || current.result.pendingHumanInputs.length > 0,
    JSON.stringify({ old: record.status, task: a.store.getTask('t').status, exit: current.code, pending: current.result.pendingHumanInputs }));
});
