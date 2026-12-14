// pnpm build && node --test --test-reporter=spec --test-timeout=15000 tests/phase3-review-cases.mjs
// 离线复验。只使用独立临时工作区、脚本适配器、Unix Socket 和本地 Ink。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { AgoraOrchestrator, ManualClock, SystemClock, CommonsCoordinator, SimulatedCommonsCrashError } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgoraDaemonServer, AgoraDaemonClient } from '../packages/daemon/dist/index.js';
import { startOrgTreeTui, TuiStreamStore } from '../packages/cli/dist/index.js';

const engineKind = 'scripted-mock';

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p3r-'));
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
    const a = { orch, mock, store, org, chief, clock, rootDir, service: orch.knowledgeService };
    a.setup = () => {
      a.pm = org.createProject(chief, 'project', { projectId: 'p', name: 'Project', rootDir, engineKind }).pmPrincipal;
      a.w = org.createWorker(a.pm, 'worker', { agentId: 'p/w', engineKind }).worker;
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
  async function serve(a) {
    daemon = new AgoraDaemonServer({ socketPath });
    daemon.registerWorkspace(a.orch);
    await daemon.start();
  }
  return { app, serve, socketPath, coordinator, shutdown };
}

async function until(predicate, timeoutMs = 1500) {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await delay(20);
  return predicate();
}

function waitForContract(a, ctx) {
  a.orch.waitGroupEngine.requestInternalDependencies(a.w, 'need-api', {
    taskId: 't', originTurnId: ctx.turnId, quorum: { mode: 'all', threshold: 1 },
    items: [{ handlerAgentId: 'p/pm', contractId: 'api', summary: 'Need contract' }],
  });
}

for (const reboot of [false, true]) {
  test((reboot ? 'R1' : 'C1') + ' · offered v1 后' + (reboot ? '同版重启' : '保持在线') + '，采用 v2 恰好唤醒一次并验收', async t => {
    const s = sandbox(t);
    const prompts = [];
    const onTurn = async ctx => {
      if (ctx.hostSessionId === 'a:p/w') {
        if (ctx.prompt === 'first') return waitForContract(a, ctx);
        prompts.push(ctx.prompt);
        const { taskId, attemptId } = a.orch.getActiveExecutionContextForAgent('p/w');
        a.orch.submitArtifact(a.store.getPrincipal('p/w'), 'submit', {
          taskId, attemptId, kind: 'report', versionRef: 'done-v2', checksPassed: true,
        });
      } else if (ctx.hostSessionId === 'a:p/pm' && ctx.prompt.includes('REVIEW_ARTIFACT')) {
        const artifactId = /artifactId=(\S+)/.exec(ctx.prompt)[1];
        a.orch.reviewArtifact(a.store.getPrincipal('p/pm'), 'review', { artifactId, verdict: 'accepted' });
      }
    };
    const clock = new ManualClock();
    let a = s.app({ onTurn, clock }).setup();
    await s.serve(a);
    a.org.createProject(a.chief, 'project-q', { projectId: 'q', name: 'Q', rootDir: a.rootDir + '-q', engineKind });
    a.task();
    await a.orch.dispatchTaskAttempt('t', { prompt: 'first' });
    assert.equal(a.store.getTask('t').status, 'waiting_dependency');
    clock.advance(301_000);
    assert.deepEqual(await a.orch.hibernateIdleWorkers(), ['a:p/w']);
    const internalRequestId = a.store.listDependencies()[0].requestId;
    const { externalRequestId } = a.orch.waitGroupEngine.createExternalDependencyRequest(a.pm, 'ext', {
      internalRequestId, toProjectId: 'q', toPmId: 'q/pm', contractId: 'api', versionConstraint: '>=1', summary: 'Need api',
    }).externalDependency;
    const offer = revision => {
      a.store.publishContract({
        contractId: 'api', publisherProjectId: 'q', publishedByAgentId: 'q/pm', schemaPayload: JSON.stringify({ revision }),
      });
      a.orch.waitGroupEngine.offerExternalDependency(a.store.getPrincipal('q/pm'), 'offer-' + revision, {
        externalRequestId, contractId: 'api', offeredRevision: revision,
      });
    };
    offer(1);
    if (reboot) {
      await s.shutdown();
      a = s.app({ onTurn, clock }); // 仅按静态配置注册 Chief，动态成员由已落盘的组织恢复。
      await s.serve(a);
    }
    const pm = a.store.getPrincipal('p/pm');
    assert.ok(pm.active && a.store.getPrincipal('p/w').active);
    assert.equal(a.store.listResumeIntents('queued').length, 0);
    a.orch.waitGroupEngine.rejectExternalOffer(pm, 'reject', { externalRequestId, reason: 'Need v2' });
    offer(2);
    a.orch.waitGroupEngine.adoptExternalDependency(pm, 'adopt', {
      externalRequestId, internalRequestId, contractId: 'api', adoptedRevision: 2, boardItemId: 'api-board',
    });
    assert.equal(a.store.listResumeIntents('queued').length, 1);
    const client = new AgoraDaemonClient(s.socketPath);
    let result;
    try { result = await client.runWave('wave', 'a'); } finally { client.close(); }
    const actual = {
      status: result.status, workerStarts: prompts.length, v2: prompts[0]?.includes('api@rev2') ?? false,
      queued: a.store.listResumeIntents('queued').length,
    };
    assert.deepEqual(actual, { status: 'succeeded', workerStarts: 1, v2: true, queued: 0 });
  });
}

test('R2a · 项目暂停期间不启动待派 Worker，恢复后可执行', async t => {
  const s = sandbox(t);
  const starts = [];
  const a = s.app({ onTurn: async ctx => { starts.push(ctx.hostSessionId); } }).setup();
  a.task();
  a.status('paused');
  assert.equal(a.store.getProject('p').status, 'paused');
  await a.orch.runWave('wave', { maxTicks: 3 });
  assert.deepEqual(starts, []);
  a.status('active');
  await a.orch.runWave('wave', { maxTicks: 3 });
  assert.equal(starts.filter(id => id === 'a:p/w').length, 1);
});

test('R2b · 项目恢复应保留 PM 单独停用的 Worker', async t => {
  const a = sandbox(t).app().setup();
  a.org.setWorkerActive(a.pm, 'retire', { agentId: 'p/w', active: false });
  assert.equal(a.store.getPrincipal('p/w').active, false);
  a.status('paused');
  a.status('active');
  assert.equal(a.store.getPrincipal('p/w').active, false);
});

test('R3a · 真实时钟下 Daemon 到期自行休眠，不依赖外部调用扫描', async t => {
  const s = sandbox(t);
  const a = s.app({ clock: SystemClock, runtime: { idleHibernateSec: 1 }, onTurn: async ctx => {
    waitForContract(a, ctx);
  } }).setup();
  await s.serve(a);
  a.task();
  await a.orch.dispatchTaskAttempt('t', { prompt: 'first' });
  assert.equal(a.store.getTask('t').status, 'waiting_dependency');
  const slept = () => a.store.listEventsAfter(0).some(ev => ev.eventType === 'session.hibernated');
  const auto = await until(slept, 2600);
  const stillResident = a.orch.scheduler.listResidentSessions().some(r => r.agentId === 'p/w');
  const manual = await a.orch.hibernateIdleWorkers();
  assert.deepEqual({ auto, stillResident, manual }, { auto: true, stillResident: false, manual: [] });
});

test('R3b · 回收第一位空闲 Worker 期间，第二位已开新轮，须从休眠候选中剔除', async t => {
  const s = sandbox(t);
  const closing = Promise.withResolvers(), allowClose = Promise.withResolvers();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = s.app({ onTurn: async ctx => {
    if (ctx.prompt === 'busy') { started.resolve(); await finish.promise; }
  } }).setup();
  a.org.createWorker(a.pm, 'worker-2', { agentId: 'p/w2', engineKind });
  const close = a.mock.closeSession.bind(a.mock);
  a.mock.closeSession = async id => {
    if (id === 'a:p/w') { closing.resolve(); await allowClose.promise; }
    await close(id);
  };
  for (const agent of ['p/w', 'p/w2']) {
    a.task('warm-' + agent, agent);
    await a.orch.dispatchTaskAttempt('warm-' + agent, { prompt: 'warm' });
  }
  a.clock.advance(301_000);
  a.task('busy', 'p/w2');
  const sweep = a.orch.hibernateIdleWorkers();
  await closing.promise;
  const run = a.orch.dispatchTaskAttempt('busy', { prompt: 'busy' });
  let hibernated;
  try {
    await started.promise;
    assert.ok(a.orch.scheduler.listResidentSessions().find(r => r.agentId === 'p/w2')?.hasActiveTurn);
    allowClose.resolve();
    hibernated = await sweep;
  } finally {
    allowClose.resolve();
    finish.resolve();
  }
  const { terminalEvent } = await run;
  assert.deepEqual({ hibernated, terminal: terminalEvent.type }, { hibernated: ['a:p/w'], terminal: 'turn.completed' });
});

test('R3c · 同一任务等待契约后续跑，可原生恢复的适配器延续会话', async t => {
  const ids = [];
  const a = sandbox(t).app({ onTurn: async ctx => {
    ids.push(ctx.nativeSessionId);
    if (ctx.prompt === 'first') waitForContract(a, ctx);
  } }).setup();
  a.task();
  await a.orch.dispatchTaskAttempt('t', { prompt: 'first' });
  a.clock.advance(301_000);
  assert.deepEqual(await a.orch.hibernateIdleWorkers(), ['a:p/w']);
  a.store.publishContract({ contractId: 'api', publisherProjectId: 'p', publishedByAgentId: 'p/pm', schemaPayload: '{}' });
  a.orch.waitGroupEngine.resolveInternalDependency('agent:p/pm', 'adopt', {
    requestId: a.store.listDependencies()[0].requestId, stage: 'adopted', adoptedRevision: 1,
  });
  const resumeIntentId = a.store.listResumeIntents('queued')[0].intentId;
  await a.orch.dispatchTaskAttempt('t', { resumeIntentId, prompt: 'continue' });
  assert.equal(ids.length, 2);
  assert.equal(ids[1], ids[0]);
});

function nominate(a, id, body) {
  a.service.proposeL1(a.w, 'write', { id, title: 'Topic', kind: 'pattern', tags: ['demo'], body });
  a.service.reviewL1(a.pm, 'verify', { entryId: id, verdict: 'verified' });
  return a.service.nominateL2(a.pm, 'nominate', { entryId: id }).proposal.proposalId;
}

function decide(a, proposalId, verdict = 'approve', options = {}) {
  return a.service.reviewL2Promotion(a.chief, verdict, { proposalId, verdict, ...options });
}

for (const sameId of [false, true]) {
  test((sameId ? 'R4' : 'C2') + ' · 双工作区并发晋升' + (sameId ? '同名异文' : '不同词条') + '，已确认的内容均可读回', async t => {
    const s = sandbox(t);
    const apps = ['a', 'b'].map(ws => s.app({ ws, kb: true }).setup());
    const bodies = ['Alpha notes', 'Beta notes'];
    const proposals = apps.map((a, i) => nominate(a, sameId ? 'guide' : 'guide-' + i, bodies[i]));
    const outcomes = await Promise.allSettled(apps.map((a, i) => decide(a, proposals[i])));
    const published = [];
    const lost = [];
    for (const [i, result] of outcomes.entries()) {
      if (result.status === 'rejected') {
        assert.ok(sameId && result.reason.statusCode === 409, String(result.reason));
        continue;
      }
      const { entryId, status } = result.value.proposal;
      if (sameId && status !== 'published') continue;
      assert.equal(status, 'published');
      published.push(bodies[i]);
      if (s.coordinator().readKnowledge(entryId)?.body.trim() !== bodies[i]) lost.push(bodies[i]);
    }
    assert.ok(published.length >= (sameId ? 1 : 2));
    assert.deepEqual(lost, [], '不能静默覆盖已确认发布的内容');
  });
}

test('R5a · 重命名后中断，原命令重试时工作区提案与 Commons 发布结果一致', async t => {
  const s = sandbox(t);
  const a = s.app({ kb: true }).setup();
  const id = nominate(a, 'guide', 'Recovery notes');
  await assert.rejects(decide(a, id, 'approve', { crashPoint: 'after_rename_before_commit' }), SimulatedCommonsCrashError);
  assert.equal(s.coordinator().listPublishIntents('publishing').length, 1);
  await s.shutdown();
  const b = s.app({ kb: true });
  assert.equal(s.coordinator().readKnowledge('guide')?.effectiveStatus, 'verified');
  assert.equal(s.coordinator().listPublishIntents('published').length, 1);
  const replay = await decide(b, id);
  const actual = {
    stored: b.store.getKbPromotionProposal(id).status, retry: replay.proposal.status,
    events: b.store.listEventsAfter(0).filter(e => e.eventType === 'kb.l2_published').length,
    publishes: s.coordinator().listPublishIntents('published').length,
  };
  assert.deepEqual(actual, { stored: 'published', retry: 'published', events: 1, publishes: 1 });
});

test('R5b · 同一提案并发通过与驳回，只有一个决定生效', async t => {
  const s = sandbox(t);
  const a = s.app({ kb: true }).setup();
  const id = nominate(a, 'guide', 'One decision');
  const results = await Promise.allSettled([decide(a, id), decide(a, id, 'reject')]);
  const outcomes = results.map(r => r.status === 'fulfilled' ? r.value.proposal.status : r.reason.code);
  const events = a.store.listEventsAfter(0).filter(e => ['kb.l2_published', 'kb.l2_rejected'].includes(e.eventType));
  assert.equal(events.length, 1, JSON.stringify({ outcomes, events: events.map(e => e.eventType) }));
  const status = a.store.getKbPromotionProposal(id).status;
  assert.ok(['published', 'rejected'].includes(status));
  assert.equal(Boolean(s.coordinator().readKnowledge('guide')), status === 'published');
  assert.equal(outcomes.filter(v => ['published', 'rejected'].includes(v)).length, 1);
});

test('R5c · 人工批准后在重命名处中断，重启重试后不再滞留 pending_human', async t => {
  const s = sandbox(t);
  const options = { kb: true, kbPromotionPolicy: 'require-approval' };
  const a = s.app(options).setup();
  const id = nominate(a, 'guide', 'Approved notes');
  const { approvalId } = await decide(a, id);
  assert.ok(approvalId);
  const approve = app => app.orch.decideApproval('user:review', 'allow', { approvalId, decision: 'allow_once' });
  // 此路径没有直接暴露故障注入参数，仅在真实发布入口转发相同的中断点。
  const coordinator = s.coordinator();
  const publish = coordinator.publishKnowledgeSnapshot.bind(coordinator);
  coordinator.publishKnowledgeSnapshot = input => publish({ ...input, crashPoint: 'after_rename_before_commit' });
  await assert.rejects(approve(a), SimulatedCommonsCrashError);
  await s.shutdown();
  const b = s.app(options);
  assert.equal(s.coordinator().readKnowledge('guide').effectiveStatus, 'verified');
  assert.equal(b.store.getApproval(approvalId).decisionState, 'decided');
  await approve(b);
  const state = {
    proposal: b.store.getKbPromotionProposal(id).status,
    events: b.store.listEventsAfter(0).filter(e => e.eventType === 'kb.l2_published').length,
    publishes: s.coordinator().listPublishIntents('published').length,
  };
  assert.deepEqual(state, { proposal: 'published', events: 1, publishes: 1 });
});

async function openTui(s, a) {
  await s.serve(a);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 140, rows: 30 });
  const stderr = new PassThrough();
  stdout.resume();
  stderr.resume();
  const tui = await startOrgTreeTui({ socketPath: s.socketPath, workspaceId: 'a', stdin, stdout, stderr });
  return {
    ...tui,
    view: () => tui.store.getViewState(),
    async stop() { tui.close(); await tui.waitUntilExit(); },
  };
}

test('R6a · 长连接期间创建组织，无需先派单或重新连接即可看到 PM 和 Worker', async t => {
  const s = sandbox(t);
  const a = s.app();
  const tui = await openTui(s, a);
  try {
    a.setup();
    const { principals } = await tui.client.getSnapshot('a');
    const wanted = principals.map(p => p.agentId).sort();
    const seen = () => tui.view().orgNodes.map(n => n.agentId).sort();
    await until(() => seen().length === wanted.length);
    assert.deepEqual(seen(), wanted);
  } finally { await tui.stop(); }
});

test('R6b · 保持 Worker 运行，顶栏的并发计数与同连接 workspace.status 相符', async t => {
  const s = sandbox(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const a = s.app({ onTurn: async () => { started.resolve(); await finish.promise; } }).setup();
  a.task();
  const tui = await openTui(s, a);
  const run = a.orch.dispatchTaskAttempt('t', { prompt: 'hold' });
  try {
    await started.promise;
    const { status } = await tui.client.getStatus('a');
    assert.equal(status.worker.active, 1);
    await until(() => tui.view().scheduler.worker.active === 1);
    assert.ok(tui.view().orgNodes.find(n => n.agentId === 'p/w')?.running);
    assert.deepEqual(tui.view().scheduler.worker, status.worker);
  } finally {
    finish.resolve();
    await run;
    await tui.stop();
  }
});

test('R6c · 实时 Dock 能看到阻塞问题的正文，与重新拉取的快照一致', async t => {
  const s = sandbox(t);
  const a = s.app({ onTurn: async ctx => {
    ctx.emit({
      type: 'user_input.requested', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId,
      ref: { connectionInstanceId: ctx.connectionInstanceId, connectionGeneration: ctx.connectionGeneration,
        turnId: ctx.turnId, nativeRequestId: 'q1' },
      isBlocking: true, autoResolutionMs: null, questions: [{ id: 'q1', question: 'Which region?' }], timestamp: a.clock.now(),
    });
  } }).setup();
  a.task();
  const tui = await openTui(s, a);
  try {
    await a.orch.dispatchTaskAttempt('t', { prompt: 'ask' });
    const { userInputs } = await tui.client.getSnapshot('a');
    const question = userInputs.find(u => u.status === 'pending' && u.isBlocking)?.questions[0].question;
    assert.equal(question, 'Which region?');
    await until(() => tui.view().pendingUserInputs[0]?.summary === question);
    assert.equal(tui.view().pendingUserInputs[0]?.summary, question);
  } finally { await tui.stop(); }
});

test('R6d · 实时缓冲满后，翻页仍可查看更早的记录', t => {
  const a = sandbox(t).app().setup();
  const before = a.store.getLatestWorkspaceSeq();
  for (let i = 1; i <= 6; i++) {
    a.store.appendEvent('turn.message_final', { agentId: 'p/w', text: 'message-' + i, turnId: 'turn-' + i });
  }
  const view = new TuiStreamStore(a.orch.buildWorkspaceSnapshot(), { maxLinesPerSession: 3 });
  view.selectAgent('p/w');
  const latest = [...view.getViewState().focusedLines];
  assert.equal(latest.length, 3);
  const { events } = a.store.listEventsPage(before, before + 3, 3);
  assert.equal(events.length, 3);
  view.prependHistoryEvents('p/w', events);
  view.scrollViewport(3);
  assert.notDeepEqual(view.getViewState().focusedLines, latest, '更早一页被完整截掉');
});
