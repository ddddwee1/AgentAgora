// pnpm build && node --test --test-reporter=spec --test-timeout=15000 tests/phase3-second-review-cases.mjs
// 离线复验。只使用独立临时工作区、脚本适配器、Unix Socket 和本地 Ink。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { AgoraOrchestrator, ManualClock, CommonsCoordinator } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgoraDaemonServer, AgoraDaemonClient } from '../packages/daemon/dist/index.js';
import { startOrgTreeTui, runCli } from '../packages/cli/dist/index.js';

const engineKind = 'scripted-mock';

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p3b-'));
  const socketPath = join(dir, 'api.sock');
  const apps = new Set();
  let daemon, commons;

  async function shutdown() {
    if (daemon) await daemon.stop();
    daemon = null;
    for (const orch of apps) await orch.shutdown();
    apps.clear();
    commons?.close();
    commons = null;
  }
  t.after(async () => {
    try { await shutdown(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  function coordinator() {
    return commons ??= new CommonsCoordinator({
      commonsDir: join(dir, 'commons'), stateDbPath: join(dir, 'commons.sqlite'), clock: new ManualClock(),
    });
  }
  function app({ ws = 'a', clock = new ManualClock(), runtime = {}, onTurn = async () => {}, kb = false, kbPromotionPolicy = 'chief-review' } = {}) {
    const mock = new ScriptedMockAdapter({ onTurn });
    const config = parseAgoraConfig({ runtime, commons: { kbPromotionPolicy } });
    const orch = new AgoraOrchestrator({
      workspaceId: ws, dbPath: join(dir, ws + '.sqlite'), clock, config,
      vaultBaseDir: join(dir, ws + '-vault'), providers: { [engineKind]: mock },
      ...(kb ? { commonsCoordinator: coordinator() } : {}),
    });
    apps.add(orch);
    const chief = {
      workspaceId: ws, agentId: 'chief', role: 'chief', projectId: null, generation: 1,
      allowedScopes: ['root', 'council'],
      fileScope: { projectRoots: [dir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [] },
    };
    orch.registerAgent(chief, { engineKind });
    orch.boot();
    const store = orch.store, org = orch.topologyManager, rootDir = join(dir, ws, 'proj');
    const a = { orch, mock, store, org, chief, clock, service: orch.knowledgeService };
    a.setup = ({ pmKind = engineKind, workerKind = engineKind } = {}) => {
      a.pm = org.createProject(chief, 'project', { projectId: 'p', name: 'Project', rootDir, engineKind: pmKind }).pmPrincipal;
      a.w = org.createWorker(a.pm, 'worker', { agentId: 'p/w', engineKind: workerKind }).worker;
      store.createWave({ waveId: 'wave', goal: 'demo', budget: config.runtime.waveBudget });
      return a;
    };
    a.task = (taskId = 't', assignee = 'p/w') => store.createTask({
      taskId, waveId: 'wave', title: taskId, acceptanceCriteria: 'ok', assignee, acceptor: 'p/pm',
      projectId: 'p', targetDir: rootDir,
    });
    a.status = status => org.setProjectStatus(chief, 'project-' + status, { projectId: 'p', status });
    return a;
  }
  async function serve(a, options = {}) {
    daemon = new AgoraDaemonServer({ socketPath, ...options });
    daemon.registerWorkspace(a.orch);
    await daemon.start();
    return daemon;
  }
  return { app, serve, socketPath, coordinator, shutdown };
}

async function until(predicate, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await delay(20);
  return predicate();
}

function nominate(a, id, body) {
  a.service.proposeL1(a.w, 'write', { id, title: 'Topic', kind: 'pattern', tags: ['demo'], body });
  a.service.reviewL1(a.pm, 'verify', { entryId: id, verdict: 'verified' });
  return a.service.nominateL2(a.pm, 'nominate', { entryId: id }).proposal.proposalId;
}

function decide(a, proposalId, verdict = 'approve', options = {}) {
  return a.service.reviewL2Promotion(a.chief, verdict, { proposalId, verdict, ...options });
}

const benchmarkLimits = {
  slowClientDeltaDropHighWaterBytes: 32 * 1024, slowClientPersistentCatchupHighWaterBytes: 64 * 1024,
};

async function burst(a, paced = false) {
  // 保持和仓库压测相同的事件入口，集中送出 96 条带约 8 KiB 输出的持久终态。
  for (let i = 0; i < 96; i++) {
    a.store.appendEvent('turn.terminal', {
      turnId: 't-' + i, agentId: 'p/w', terminalType: 'turn.completed', finalText: 'result-' + i + '-' + 'x'.repeat(8192),
    });
    if (paced && i % 2 === 1) await delay(5);
  }
}

async function openTui(s, a) {
  const daemon = await s.serve(a, benchmarkLimits);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 140, rows: 30 });
  const stderr = new PassThrough();
  stdout.resume();
  stderr.resume();
  const tui = await startOrgTreeTui({ socketPath: s.socketPath, workspaceId: 'a', stdin, stdout, stderr });
  return {
    ...tui, daemon,
    view: () => tui.store.getViewState(),
    async stop() { tui.close(); await tui.waitUntilExit(); },
  };
}

test('S1a · 实际 Ink 连接完成快照追赶后，继续收到下一项审批与终态', async t => {
  const s = sandbox(t);
  const a = s.app({ kb: true, kbPromotionPolicy: 'require-approval' }).setup();
  const id = nominate(a, 'guide', 'Notes');
  const tui = await openTui(s, a);
  const hasText = text => tui.view().focusedLines.some(line => line.includes(text));
  const send = (turnId, finalText) => a.store.appendEvent('turn.terminal', {
    turnId, agentId: 'p/w', terminalType: 'turn.completed', finalText,
  });
  try {
    tui.store.selectAgent('p/w');
    send('before', 'before-load');
    assert.ok(await until(() => hasText('before-load')));
    await burst(a);
    send('last', 'last-of-burst');
    assert.ok(await until(() => hasText('last-of-burst'), 4000), '未补到积压末尾');
    const metrics = tui.daemon.getSlowClientTelemetry();
    t.diagnostic(JSON.stringify(metrics));
    assert.ok(metrics.degradedCatchupEvents > 0 && metrics.catchupNotificationsSent > 0);
    const { approvalId } = await decide(a, id);
    assert.ok(approvalId);
    send('next', 'after-catchup');
    const snapshot = await tui.client.getSnapshot('a');
    assert.ok(snapshot.approvals.some(item => item.approvalId === approvalId));
    assert.ok(snapshot.recentTurnOutputs.some(item => item.turnId === 'next'));
    const gotApproval = () => tui.view().pendingApprovals.some(item => item.approvalId === approvalId);
    await until(() => gotApproval() && hasText('after-catchup'));
    assert.deepEqual({ approval: gotApproval(), terminal: hasText('after-catchup') }, { approval: true, terminal: true });
  } finally { await tui.stop(); }
});

test('C0 · agora attach --follow 分批接收相同内容，终态完整', t => verifyFollow(t, true));
test('S1b · agora attach --follow 遇到积压后能补齐全部持久终态', t => verifyFollow(t, false));

async function verifyFollow(t, paced) {
  const s = sandbox(t);
  const a = s.app().setup();
  const daemon = await s.serve(a, benchmarkLimits);
  const seen = new Set();
  let ready = false;
  function record(ev) {
    if (ev.eventType === 'turn.terminal') seen.add(ev.payload.turnId);
  }
  const previous = new Set(process.listeners('SIGINT'));
  const follow = runCli(['attach', '--workspace', 'a', '--socket', s.socketPath, '--follow', '--drop-deltas'], {
    stdout(line) {
      const frame = JSON.parse(line);
      if (frame.kind === 'snapshot') ready = true;
      if (frame.kind === 'event') record(frame.event);
      for (const ev of frame.missedEvents ?? []) record(ev);
      for (const out of frame.snapshot?.recentTurnOutputs ?? []) seen.add(out.turnId);
    },
    stderr(line) { t.diagnostic(line); },
  });
  try {
    assert.ok(await until(() => ready));
    await burst(a, paced);
    if (!paced) assert.ok(await until(() => daemon.getSlowClientTelemetry().catchupNotificationsSent > 0));
    a.store.appendEvent('turn.terminal', {
      turnId: 'next', agentId: 'p/w', terminalType: 'turn.completed', finalText: 'after-catchup',
    });
    assert.ok(await until(() => seen.has('next')));
    await until(() => seen.size === 97);
    const expected = new Set(a.store.listEventsAfter(0).filter(e => e.eventType === 'turn.terminal').map(e => e.payload.turnId));
    assert.equal(expected.size, 97);
    const metrics = daemon.getSlowClientTelemetry();
    t.diagnostic(JSON.stringify({ ...metrics, persisted: expected.size, received: seen.size }));
    assert.equal([...expected].filter(id => !seen.has(id)).length, 0);
  } finally {
    // 仅调用本次 runCli 注册的退出回调，不发送系统信号。
    for (const cb of process.listeners('SIGINT')) if (!previous.has(cb)) cb();
    await follow;
  }
}

for (const role of ['worker', 'pm']) {
  test((role === 'worker' ? 'S2a' : 'S2b') + ' · 等待常驻名额期间项目暂停，' + role + ' 不应在暂停生效后开新轮', async t => {
    const s = sandbox(t);
    const closing = Promise.withResolvers(), release = Promise.withResolvers();
    const starts = [];
    const a = s.app({ runtime: { maxResidentProcesses: 1 }, onTurn: async ctx => {
      if (ctx.hostSessionId === 'a:p/w') {
        if (role === 'pm') {
          a.orch.waitGroupEngine.requestInternalDependencies(a.w, 'dep', {
            taskId: 'warm', originTurnId: ctx.turnId, quorum: { mode: 'all', threshold: 1 },
            items: [{ handlerAgentId: 'p/pm', summary: 'Confirm' }],
          });
        }
        return;
      }
      starts.push({ agent: ctx.hostSessionId, project: a.store.getProject('p').status });
    } }).setup();
    await s.serve(a);
    a.org.createWorker(a.pm, 'second', { agentId: 'p/w2', engineKind });
    a.task('warm');
    await a.orch.dispatchTaskAttempt('warm', { prompt: 'warm' });
    const close = a.mock.closeSession.bind(a.mock);
    a.mock.closeSession = async sid => {
      if (sid === 'a:p/w') { closing.resolve(); await release.promise; }
      return close(sid);
    };
    if (role === 'worker') a.task('next', 'p/w2');
    const dispatch = async () => {
      const client = new AgoraDaemonClient(s.socketPath);
      try { return await client.runWave('wave', 'a'); } finally { client.close(); }
    };
    const before = a.store.getWave('wave').totalTurnsUsed;
    const run = dispatch().catch(err => {
      if (err.code !== 'PROJECT_PAUSED') throw err;
    });
    try {
      await closing.promise;
      assert.equal(a.store.listAttempts('next').length, 0);
      a.status('paused');
      assert.equal(a.store.getProject('p').status, 'paused');
    } finally { release.resolve(); }
    await run;
    const after = a.store.getWave('wave').totalTurnsUsed;
    t.diagnostic(JSON.stringify({ before, after, starts }));
    assert.deepEqual(starts, []);
    assert.equal(after, before);
    assert.equal(a.store.listAttempts('next').length, 0);
    a.status('active');
    await dispatch();
    assert.equal(starts.length, 1);
  });
}

test('S3 · 发布意图落盘后、目标文件重命名前中断，重启后同命令仍可完成发布', async t => {
  const s = sandbox(t);
  const a = s.app({ kb: true }).setup();
  const proposalId = nominate(a, 'guide', 'Frozen notes');
  const commons = s.coordinator();
  // 只在本测试的临时 Commons 目录内模拟一次重命名失败，不改数据库或已有文件。
  const rename = fs.renameSync;
  const failure = new Error('simulated interruption before rename');
  try {
    fs.renameSync = (source, target) => {
      if (target === join(commons.knowledgeDir, 'guide.md')) throw failure;
      return rename(source, target);
    };
    syncBuiltinESMExports();
    await assert.rejects(decide(a, proposalId), err => err === failure);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(commons.listPublishIntents('publishing').length, 1);
  assert.equal(commons.readKnowledge('guide'), null);
  await s.shutdown();
  const b = s.app({ kb: true });
  const retry = await decide(b, proposalId).catch(err => {
    t.diagnostic(JSON.stringify({ message: err.message,
      intents: s.coordinator().listPublishIntents().map(i => i.status),
      proposal: b.store.getKbPromotionProposal(proposalId).status,
      body: s.coordinator().readKnowledge('guide')?.body ?? null }));
    throw err;
  });
  assert.equal(retry.proposal.status, 'published');
  assert.equal(s.coordinator().readKnowledge('guide')?.body.trim(), 'Frozen notes');
  assert.equal(s.coordinator().listPublishIntents('published').length, 1);
  assert.equal(b.store.listEventsAfter(0).filter(e => e.eventType === 'kb.l2_published').length, 1);
});

for (const unavailable of ['worker', 'pm']) {
  test((unavailable === 'worker' ? 'C1' : 'S4') + ' · 重启后缺少 ' + unavailable + ' 适配器时，wave.run 返回可定位的错误', async t => {
    const s = sandbox(t);
    // 只登记脚本适配器。以 agy-acp 表示同版重启后当前进程未提供的引擎，不调用真实引擎。
    const a = s.app({ onTurn: async ctx => {
      if (ctx.hostSessionId === 'a:p/w') {
        a.orch.waitGroupEngine.requestInternalDependencies(a.w, 'dep', {
          taskId: 't', originTurnId: ctx.turnId, quorum: { mode: 'all', threshold: 1 },
          items: [{ handlerAgentId: 'p/pm', summary: 'Need a decision' }],
        });
      }
    } }).setup(unavailable === 'pm' ? { pmKind: 'agy-acp' } : { workerKind: 'agy-acp' });
    a.task();
    if (unavailable === 'pm') {
      await a.orch.dispatchTaskAttempt('t', { prompt: 'first' });
      assert.equal(a.store.getTask('t').status, 'waiting_dependency');
    }
    await s.shutdown();
    const b = s.app();
    await s.serve(b);
    const client = new AgoraDaemonClient(s.socketPath);
    try {
      const result = await client.runWave('wave', 'a').catch(error => error);
      if (!(result instanceof Error)) t.diagnostic(JSON.stringify(result));
      assert.match(String(result.message ?? result.reason), /agy-acp|provider/i);
    } finally { client.close(); }
  });
}

test('C2 · 同一任务原生恢复失败时新开会话，保留明确回退事件', async t => {
  const ids = [];
  const a = sandbox(t).app({ onTurn: async ctx => {
    ids.push(ctx.nativeSessionId);
    if (ids.length === 1) a.orch.waitGroupEngine.requestInternalDependencies(a.w, 'request', {
      taskId: 't', originTurnId: ctx.turnId, quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p/pm', summary: 'Confirm' }],
    });
  } }).setup();
  a.task();
  await a.orch.dispatchTaskAttempt('t', { prompt: 'start' });
  a.clock.advance(301_000);
  assert.deepEqual(await a.orch.hibernateIdleWorkers(), ['a:p/w']);
  const open = a.mock.openSession.bind(a.mock);
  a.mock.openSession = async input => {
    if (input.resumeNativeSessionId) throw new Error('resume unavailable');
    return open(input);
  };
  a.orch.waitGroupEngine.resolveInternalDependency('agent:p/pm', 'confirm', {
    requestId: a.store.listDependencies()[0].requestId, stage: 'adopted',
  });
  const resumeIntentId = a.store.listResumeIntents('queued')[0].intentId;
  await a.orch.dispatchTaskAttempt('t', { resumeIntentId, prompt: 'continue' });
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(a.store.listEventsAfter(0).filter(e => e.eventType === 'session.resume_fallback').length, 1);
});
