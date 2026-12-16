// pnpm --config.verify-deps-before-run=false build && node --import tsx --test --test-timeout=25000 tests/m2-review-cases.mjs
// Socket-free M2 (P0-2) fault regression suite covering:
//  1) Worktree prepare/merge intent journal, crash unknown-state protection, boot recovery & verified reconciliation
//  2) reconciliation.completed online retirement & TUI refresh (with legacy reconciliation.resolved compatibility)
//  3) Daemon multi-workspace order-independent global concurrency & resident process cap aggregation
//  4) Reliable transactional channel+inbox delivery ((messageId, generation, scope, turnLease)) replacing read-and-burn
//  5) F5 cut runtime model YAML leak & promote default-inherit vs explicit persistRuntimeModel/pinRuntimeModel
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgoraOrchestrator,
  ManualClock,
  PolicyForbiddenError,
  ReconcileConflictError,
  SimulatedCrashError,
  UserWorkspace,
  WorktreeSimulatedCrashError,
  openWorkspace,
} from '../packages/core/dist/index.js';
import {
  findPendingMergeReacceptanceForTask,
  getMergeReacceptanceObligations,
  saveMergeReacceptanceObligations,
} from '../packages/core/dist/worktree/reacceptance.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { AgoraDaemonServer } from '../packages/daemon/dist/daemon-server.js';
import { routeWorkspace } from '../packages/daemon/dist/workspace-routes.js';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../packages/mcp-server/dist/index.js';
import { DaemonRpcRequestSchema, formatUserActorKey, parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { TuiStreamStore, classifyTuiEventRefresh } from '../packages/cli/dist/tui/index.js';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'M2Test',
      GIT_AUTHOR_EMAIL: 'm2@example.invalid',
      GIT_COMMITTER_NAME: 'M2Test',
      GIT_COMMITTER_EMAIL: 'm2@example.invalid',
    },
  }).trim();
}

function createGitFixture(t, yamlText) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'm2r-git-')));
  const root = join(dir, 'repo');
  const dbPath = join(dir, 'state.sqlite');
  const configFile = join(root, 'agora.config.yaml');
  mkdirSync(join(root, 'packages/core'), { recursive: true });
  mkdirSync(join(root, 'packages/cli'), { recursive: true });
  writeFileSync(
    configFile,
    yamlText ??
      [
        'projects:',
        '  core:',
        '    rootDir: .',
        '    focusPaths: [packages/core]',
        '    pm: { adapter: codex-app-server, model: lead, effort: high }',
        '    worker: { adapter: codex-app-server, model: projectWorker, effort: max }',
        '    workers:',
        '      named: { adapter: codex-app-server, model: specialist, effort: max }',
        '  cli:',
        '    rootDir: .',
        '    focusPaths: [packages/cli]',
        '    workers:',
        '      a: { adapter: codex-app-server }',
      ].join('\n') + '\n',
  );
  writeFileSync(join(root, 'base.txt'), 'v0\n');
  writeFileSync(join(root, 'packages/core/init.txt'), 'core\n');
  writeFileSync(join(root, 'packages/cli/init.txt'), 'cli\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'init');

  const clock = new ManualClock(1_760_200_000_000);
  let onTurn = async (ctx) => {
    clock.advance(5);
    ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: clock.now() });
  };
  const open = () => {
    const mock = new ScriptedMockAdapter({ onTurn: (ctx) => onTurn(ctx) });
    const org = openWorkspace({
      workspaceId: 'ws-m2r',
      rootDir: root,
      dbPath,
      configFile,
      clock,
      providers: { 'codex-app-server': mock, 'agy-acp': mock, 'scripted-mock': mock },
    });
    return { mock, org };
  };
  let cur = open();
  t.after(async () => {
    try {
      await cur.org.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir,
    root,
    configFile,
    clock,
    get org() {
      return cur.org;
    },
    get mock() {
      return cur.mock;
    },
    setOnTurn(fn) {
      onTurn = fn;
    },
    async restart() {
      await cur.org.shutdown();
      cur = open();
      return cur.org;
    },
  };
}

test('M2-WT-PREPARE · prepare 意图持久化、崩溃未知态锁保护、禁盲目重试与核对恢复', async (t) => {
  const f = createGitFixture(t);
  const wave = f.org.store.createWave({ goal: 'prepare crash', budget: f.org.config.runtime.waveBudget });
  const t1 = f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'core',
    title: 'Core task',
    assignee: 'core/pm',
    acceptor: 'chief',
    acceptanceCriteria: 'ok',
  });
  f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'cli',
    title: 'CLI task',
    assignee: 'cli/pm',
    acceptor: 'chief',
    acceptanceCriteria: 'ok',
  });

  await f.org.parallel.advance(wave);
  const auto1 = f.org.parallel.state(t1.taskId);
  const wt1 = f.org.store.getWorktreeRecord(auto1.id);
  const baseSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
  f.org.store.setSetting('autoTree:' + t1.taskId, { ...auto1, prepared: undefined });

  let intentId = '';
  await assert.rejects(
    async () => {
      try {
        await f.org.parallel.prepareTask(t1.taskId, { crashPoint: 'after_intent_before_git' });
      } catch (err) {
        if (err instanceof WorktreeSimulatedCrashError) intentId = err.intentId;
        throw err;
      }
    },
    WorktreeSimulatedCrashError,
  );

  const opPre = f.org.store.getWorktreeOperationIntent(intentId);
  assert.equal(opPre.operationType, 'prepare');
  assert.equal(opPre.phase, 'prepared_intent');
  assert.equal(opPre.originalHeadSha, baseSha);

  const restarted = await f.restart();
  const opBoot = restarted.store.getWorktreeOperationIntent(intentId);
  assert.equal(opBoot.phase, 'unknown');
  assert.equal(restarted.lockManager.inspect(wt1.worktreePath)?.status, 'reconciliation_protected');

  await assert.rejects(
    () => restarted.parallel.prepareTask(t1.taskId),
    (err) => err?.code === 'WORKTREE_OPERATION_UNKNOWN',
  );

  const pm = restarted.store.getPrincipal('core/pm');
  const rec = restarted.worktreeManager.reconcileWorktreeOperation(pm, 'rec-prep-abort', {
    intentId,
    action: 'confirm_aborted',
    expectedWriteGeneration: opBoot.writeGeneration,
  });
  assert.equal(rec.lockReleased, true);
  assert.equal(restarted.lockManager.inspect(wt1.worktreePath), null);

  restarted.store.updateTask(t1.taskId, { status: 'ready', prePauseStatus: null, pausedAt: null });
  await restarted.parallel.prepareTask(t1.taskId);
  assert.equal(restarted.parallel.state(t1.taskId)?.prepared, baseSha);
});

test('M2-WT-MERGE · merge 先落意图、Git 后提交前崩溃保护现场、拒绝误判与核对触发复验', async (t) => {
  const f = createGitFixture(t);
  const wave = f.org.store.createWave({ goal: 'merge crash', budget: f.org.config.runtime.waveBudget });
  const t1 = f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'core',
    title: 'Core deliver',
    assignee: 'core/pm',
    acceptor: 'chief',
    acceptanceCriteria: 'ok',
  });
  const t2 = f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'cli',
    title: 'CLI sibling',
    assignee: 'cli/pm',
    acceptor: 'chief',
    acceptanceCriteria: 'ok',
  });
  await f.org.parallel.advance(wave);
  f.org.cancelTask('user:op', 'stop-t2', t2.taskId);

  const wt1 = f.org.store.getWorktreeRecord(f.org.parallel.state(t1.taskId).id);
  const originalHead = git(f.root, 'rev-parse', 'HEAD');
  writeFileSync(join(wt1.worktreePath, 'packages/core/m2.txt'), 'm2 merge\n');
  git(wt1.worktreePath, 'add', 'packages/core/m2.txt');
  git(wt1.worktreePath, 'commit', '-m', 'm2 change');
  const approvedSha = git(wt1.worktreePath, 'rev-parse', 'HEAD');
  f.org.store.setSetting('autoTree:' + t1.taskId, { ...f.org.parallel.state(t1.taskId), approved: approvedSha });
  f.org.store.updateTask(t1.taskId, { status: 'pending' });

  const pm = f.org.store.getPrincipal('core/pm');
  let mergeIntentId = '';
  assert.throws(() => {
    try {
      f.org.worktreeManager.mergeWorktree(pm, 'cmd-merge-crash', {
        worktreeId: wt1.worktreeId,
        crashPoint: 'after_git_before_commit',
      });
    } catch (err) {
      if (err instanceof WorktreeSimulatedCrashError) mergeIntentId = err.intentId;
      throw err;
    }
  }, WorktreeSimulatedCrashError);

  const mergedDiskHead = git(f.root, 'rev-parse', 'HEAD');
  assert.notEqual(mergedDiskHead, originalHead);

  const restarted = await f.restart();
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), mergedDiskHead);
  const op = restarted.store.getWorktreeOperationIntent(mergeIntentId);
  assert.equal(op.phase, 'unknown');
  assert.equal(op.originalHeadSha, originalHead);
  assert.equal(op.approvedSha, approvedSha);
  assert.equal(restarted.lockManager.inspect(f.root)?.status, 'reconciliation_protected');

  const pm2 = restarted.store.getPrincipal('core/pm');
  assert.throws(
    () => restarted.worktreeManager.mergeWorktree(pm2, 'cmd-merge-retry', { worktreeId: wt1.worktreeId }),
    (err) => err?.code === 'WORKTREE_OPERATION_UNKNOWN',
  );
  assert.throws(
    () =>
      restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-bad-abort', {
        intentId: mergeIntentId,
        action: 'confirm_aborted',
        expectedWriteGeneration: op.writeGeneration,
      }),
    (err) => err?.code === 'WORKTREE_RECONCILE_MISMATCH',
  );

  const settled = restarted.worktreeManager.reconcileWorktreeOperation(pm2, 'rec-merge-ok', {
    intentId: mergeIntentId,
    action: 'confirm_completed',
    expectedWriteGeneration: op.writeGeneration,
  });
  assert.equal(settled.lockReleased, true);
  assert.equal(restarted.lockManager.inspect(f.root), null);
  assert.equal(restarted.store.getWorktreeRecord(wt1.worktreeId).status, 'merged');
  assert.equal(restarted.parallel.state(t1.taskId)?.verify, mergedDiskHead);
});

test('M2-RECONCILE-EVT · reconciliation.completed 在线回收与 TUI 刷新兼读 reconciliation.resolved', async (t) => {
  const f = createGitFixture(t);
  const pm = f.org.store.getPrincipal('core/pm');
  const wave = f.org.store.createWave({ goal: 'online reconcile retire', budget: f.org.config.runtime.waveBudget });
  f.org.ensureRequestedWorkers(wave.waveId, pm, ['core/eph1']);
  const task = f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'core',
    title: 'Uncertain turn',
    assignee: 'core/eph1',
    acceptor: 'core/pm',
    acceptanceCriteria: 'ok',
    targetDir: f.root,
  });
  f.setOnTurn(async (ctx) => {
    ctx.emit({
      type: 'turn.failed',
      hostSessionId: ctx.hostSessionId,
      turnId: ctx.turnId,
      code: 'UNKNOWN',
      message: 'lost',
      retriable: false,
      executionOutcomeUnknown: true,
      timestamp: f.clock.now(),
    });
  });

  const res = await f.org.dispatchTaskAttempt(task.taskId, { prompt: 'work' });
  f.org.store.updateWave(wave.waveId, { status: 'cancelled', cancelledByUser: true });
  f.org.retireTemporary(wave.waveId);
  assert.equal(f.org.store.getPrincipal('core/eph1')?.active, true);

  f.org.reconciliationManager.reconcile('user:op', 'obs-r', {
    intentId: res.executionIntent.intentId,
    action: 'observe',
    confirmedStopEvidence: 'stopped_clean',
  });
  f.org.reconciliationManager.reconcile('user:op', 'abort-r', {
    intentId: res.executionIntent.intentId,
    action: 'abort',
    expectedWriteGeneration: res.executionIntent.writeGeneration,
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.org.store.getPrincipal('core/eph1')?.active, false);

  // Legacy event compatibility in orchestrator + TUI
  const wave2 = f.org.store.createWave({ goal: 'legacy resolved', budget: f.org.config.runtime.waveBudget });
  f.org.ensureRequestedWorkers(wave2.waveId, pm, ['core/eph2']);
  f.org.store.updateWave(wave2.waveId, { status: 'cancelled', cancelledByUser: true });
  f.org.store.appendEvent('reconciliation.resolved', { intentId: 'old', taskId: 'old' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.org.store.getPrincipal('core/eph2')?.active, false);

  assert.equal(classifyTuiEventRefresh('reconciliation.completed'), 'status');
  assert.equal(classifyTuiEventRefresh('reconciliation.resolved'), 'status');
  const snap = f.org.buildWorkspaceSnapshot();
  const tuiStore = new TuiStreamStore({
    ...snap,
    scheduler: { ...snap.scheduler, needsReconciliation: 2 },
  });
  tuiStore.ingestPersistentEvent({
    workspaceSeq: snap.snapshotSeq + 1,
    daemonEpoch: snap.daemonEpoch,
    workspaceId: snap.workspaceId,
    eventType: 'reconciliation.completed',
    payload: {},
    createdAt: 1,
  });
  assert.equal(tuiStore.getViewState().scheduler.needsReconciliation, 1);
  tuiStore.ingestPersistentEvent({
    workspaceSeq: snap.snapshotSeq + 2,
    daemonEpoch: snap.daemonEpoch,
    workspaceId: snap.workspaceId,
    eventType: 'reconciliation.resolved',
    payload: {},
    createdAt: 2,
  });
  assert.equal(tuiStore.getViewState().scheduler.needsReconciliation, 0);
  tuiStore.stop();
});

test('M2-DAEMON-CONC · 多工作区任意注册顺序全局并发与常驻上限一致且显式配置优先', async (t) => {
  const mk = (id, concurrency, maxResidentProcesses) => {
    const o = new AgoraOrchestrator({
      workspaceId: id,
      dbPath: ':memory:',
      clock: new ManualClock(),
      config: parseAgoraConfig({ runtime: { concurrency, maxResidentProcesses } }),
      providers: {},
    });
    t.after(() => o.shutdown());
    return o;
  };

  const d1 = new AgoraDaemonServer({ socketPath: '/tmp/m2r-d1.sock' });
  d1.registerWorkspace(mk('w1', { chief: 1, pm: 1, worker: 2 }, 3));
  d1.registerWorkspace(mk('w2', { chief: 2, pm: 4, worker: 5 }, 7));

  const d2 = new AgoraDaemonServer({ socketPath: '/tmp/m2r-d2.sock' });
  d2.registerWorkspace(mk('w2', { chief: 2, pm: 4, worker: 5 }, 7));
  d2.registerWorkspace(mk('w1', { chief: 1, pm: 1, worker: 2 }, 3));

  assert.deepEqual(d1.getGlobalScheduler().getLimits(), { chief: 2, pm: 4, worker: 5 });
  assert.deepEqual(d2.getGlobalScheduler().getLimits(), { chief: 2, pm: 4, worker: 5 });
  assert.equal(d1.getGlobalScheduler().getMaxResidentProcesses(), 7);
  assert.equal(d2.getGlobalScheduler().getMaxResidentProcesses(), 7);

  const dExplicit = new AgoraDaemonServer({
    socketPath: '/tmp/m2r-d3.sock',
    globalConcurrency: { chief: 1, pm: 2, worker: 3 },
    globalMaxResidentProcesses: 4,
  });
  dExplicit.registerWorkspace(mk('big', { chief: 4, pm: 6, worker: 9 }, 12));
  dExplicit.registerWorkspace(mk('small', { chief: 1, pm: 1, worker: 1 }, 2));
  assert.deepEqual(dExplicit.getGlobalScheduler().getLimits(), { chief: 1, pm: 2, worker: 3 });
  assert.equal(dExplicit.getGlobalScheduler().getMaxResidentProcesses(), 4);
});

test('M2-INBOX · 同事务写入、派发前失败回滚 queued、崩溃/未知态保留、确认后消费及代次/作用域隔离', async (t) => {
  const f = createGitFixture(t);
  const wave = f.org.store.createWave({ goal: 'inbox test', budget: f.org.config.runtime.waveBudget });
  const task = f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'core',
    title: 'Worker task',
    assignee: 'core/named',
    acceptor: 'core/pm',
    acceptanceCriteria: 'ok',
    targetDir: f.root,
  });

  const sent = await f.org.intervene('user:op', 'core/named', 'preserve-me');
  const row0 = f.org.store.getInboxDelivery(sent.messageId, 'core/named');
  assert.equal(row0.status, 'queued');
  assert.equal(row0.generation, 1);
  assert.equal(row0.scope, 'project:core');
  assert.equal(row0.turnLease, null);
  assert.ok(f.org.store.listChannelMessages('project:core').some((m) => m.messageId === sent.messageId));

  // Pre-dispatch crash -> boot rolls back to queued
  await assert.rejects(
    () => f.org.dispatchTaskAttempt(task.taskId, { prompt: 'p1', crashPoint: 'after_execution_intent_before_dispatch' }),
    SimulatedCrashError,
  );
  const r1 = await f.restart();
  assert.equal(r1.store.getInboxDelivery(sent.messageId, 'core/named')?.status, 'queued');
  const ei1 = r1.store.listExecutionIntents({ taskId: task.taskId })[0];
  r1.reconciliationManager.reconcile('user:op', 'rec-1', {
    intentId: ei1.intentId,
    action: 'retry-clean',
    expectedWriteGeneration: ei1.writeGeneration,
  });

  // Post-dispatch crash -> boot preserves as unknown (never burnt!)
  await assert.rejects(
    () => r1.dispatchTaskAttempt(task.taskId, { prompt: 'p2', crashPoint: 'after_dispatch_before_result' }),
    SimulatedCrashError,
  );
  const r2 = await f.restart();
  assert.equal(r2.store.getInboxDelivery(sent.messageId, 'core/named')?.status, 'unknown');
  const ei2 = r2.store.listExecutionIntents({ taskId: task.taskId, status: 'needs_reconciliation' })[0];
  r2.reconciliationManager.reconcile('user:op', 'obs-2', {
    intentId: ei2.intentId,
    action: 'observe',
    confirmedStopEvidence: 'stopped_clean',
  });
  r2.reconciliationManager.reconcile('user:op', 'rec-2', {
    intentId: ei2.intentId,
    action: 'retry-clean',
    expectedWriteGeneration: ei2.writeGeneration,
  });
  assert.equal(r2.store.getInboxDelivery(sent.messageId, 'core/named')?.status, 'queued');

  // Confirmed completion consumes lease
  const prompts = [];
  f.setOnTurn(async (ctx) => {
    prompts.push(ctx.prompt);
    ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: f.clock.now() });
  });
  const ok = await r2.dispatchTaskAttempt(task.taskId, { prompt: 'p3' });
  assert.ok(prompts.at(-1).includes('preserve-me'));
  assert.equal(r2.store.getInboxDelivery(sent.messageId, 'core/named')?.status, 'confirmed');
  assert.equal(r2.store.getInboxDelivery(sent.messageId, 'core/named')?.turnLease, ok.attempt.turnId);

  // Generation & cross-scope isolation
  const gen1 = await r2.intervene('user:op', 'core/named', 'old-gen-msg');
  r2.store.bumpPrincipalGeneration('core/named');
  r2.store.enqueueInboxDelivery({
    messageId: 'cross-scope-cli',
    recipientAgentId: 'core/named',
    generation: 2,
    scope: 'project:cli',
    body: 'wrong-scope-msg',
  });
  const tGen2 = r2.store.createTask({
    waveId: wave.waveId,
    projectId: 'core',
    title: 'Gen2 task',
    assignee: 'core/named',
    acceptor: 'core/pm',
    acceptanceCriteria: 'ok',
    targetDir: f.root,
  });
  await r2.dispatchTaskAttempt(tGen2.taskId, { prompt: 'p4' });
  assert.ok(!prompts.at(-1).includes('old-gen-msg'));
  assert.ok(!prompts.at(-1).includes('wrong-scope-msg'));
  assert.equal(r2.store.getInboxDelivery(gen1.messageId, 'core/named')?.status, 'queued');
  assert.equal(r2.store.getInboxDelivery('cross-scope-cli', 'core/named')?.status, 'queued');
});

test('M2-F5-YAML · 运行期切模不回写 YAML，promote 默认继承声明且显式选项可固化', async (t) => {
  const f = createGitFixture(t);
  const chief = f.org.store.getPrincipal('chief');
  const pm = f.org.store.getPrincipal('core/pm');
  const cliPm = f.org.store.getPrincipal('cli/pm');

  // Runtime switches (user + actor)
  f.org.models.select('core/pm', { adapter: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' });
  f.org.models.select('cli/pm', { adapter: 'agy-acp', model: 'gemini-4-carbon-low', effort: 'low' }, chief);
  f.org.topologyManager.createWorker(pm, 'w-add-core', { agentId: 'core/w2' });
  f.org.topologyManager.createWorker(cliPm, 'w-add-cli', { agentId: 'cli/b' });

  const afterAddYaml = readFileSync(f.configFile, 'utf8');
  assert.ok(!afterAddYaml.includes('gemini-4-neon-low'));
  assert.ok(!afterAddYaml.includes('gemini-4-carbon-low'));
  assert.deepEqual(f.org.config.projects.core.pm, { adapter: 'codex-app-server', model: 'lead', effort: 'high' });
  assert.equal(f.org.config.projects.cli.pm, undefined);

  // Ephemeral helpers promoted via team.promote, org.update_worker, and agora_configure(promote)
  const wave = f.org.store.createWave({ goal: 'promote f5', budget: f.org.config.runtime.waveBudget });
  f.org.ensureRequestedWorkers(wave.waveId, pm, ['core/p-def', 'core/p-pin', 'core/r-def', 'core/r-pin'], {
    'core/p-def': { engineKind: 'agy-acp', model: 'gemini-4-neon-low', effort: 'low' },
    'core/p-pin': { engineKind: 'agy-acp', model: 'gemini-4-neon-high', effort: 'high' },
    'core/r-def': { engineKind: 'agy-acp', model: 'gemini-4-carbon-low', effort: 'low' },
    'core/r-pin': { engineKind: 'agy-acp', model: 'gemini-4-carbon-medium', effort: 'medium' },
  });

  f.org.team.promote(chief, 'core/p-def');
  f.org.team.promote(chief, 'core/p-pin', { persistRuntimeModel: true });

  const user = new UserWorkspace(f.org);
  const auth = new AgentTokenAuthority('m2r-auth-secret-key-01');
  const router = new RoleScopedMcpRouter(f.org, auth);
  const reqDef = DaemonRpcRequestSchema.parse({
    id: 1,
    method: 'org.update_worker',
    params: { projectId: 'core', agentId: 'core/r-def', promote: true },
  });
  await routeWorkspace(reqDef, f.org, user, formatUserActorKey('op'), 'cmd-u-def', null, router, () => {}, () => {});

  f.setOnTurn(async () => {
    router.callTool(auth.issue(chief), 'agora_configure', {
      action: 'promote',
      agentId: 'core/r-pin',
      pinRuntimeModel: true,
    });
  });
  await f.org.converse('chief', 'pin helper', false);

  const afterPromoteYaml = readFileSync(f.configFile, 'utf8');
  assert.ok(!afterPromoteYaml.includes('gemini-4-neon-low'));
  assert.ok(!afterPromoteYaml.includes('gemini-4-carbon-low'));
  assert.ok(afterPromoteYaml.includes('gemini-4-neon-high'));
  assert.ok(afterPromoteYaml.includes('gemini-4-carbon-medium'));

  const restarted = await f.restart();
  restarted.models.refresh();
  assert.deepEqual(restarted.config.projects.core.pm, { adapter: 'codex-app-server', model: 'lead', effort: 'high' });
  assert.equal(restarted.config.projects.cli.pm, undefined);
  assert.deepEqual(restarted.config.projects.core.workers['p-def'], { adapter: 'codex-app-server' });
  assert.deepEqual(restarted.config.projects.core.workers['r-def'], { adapter: 'codex-app-server' });
  assert.deepEqual(restarted.config.projects.core.workers['p-pin'], {
    adapter: 'agy-acp',
    model: 'gemini-4-neon-high',
    effort: 'high',
  });
  assert.deepEqual(restarted.config.projects.core.workers['r-pin'], {
    adapter: 'agy-acp',
    model: 'gemini-4-carbon-medium',
    effort: 'medium',
  });
  assert.equal(restarted.models.list().find((m) => m.agentId === 'core/p-def')?.model, 'projectWorker');
  assert.equal(restarted.models.list().find((m) => m.agentId === 'core/r-def')?.model, 'projectWorker');
  assert.equal(restarted.models.list().find((m) => m.agentId === 'core/p-pin')?.model, 'gemini-4-neon-high');
  assert.equal(restarted.models.list().find((m) => m.agentId === 'core/r-pin')?.model, 'gemini-4-carbon-medium');
});

test('M2-R3-REGRESSIONS · 手动合并崩溃禁旧候选结项、observe只读、幂等键预留、订阅抛错隔离与pm-dm生产投递', async (t) => {
  const f = createGitFixture(t);
  const wave = f.org.store.createWave({ goal: 'r3 regressions', budget: f.org.config.runtime.waveBudget });
  const pm = f.org.store.getPrincipal('core/pm');
  const worker = f.org.store.getPrincipal('core/named');
  const task = f.org.store.createTask({
    waveId: wave.waveId,
    projectId: 'core',
    title: 'Manual crash reacceptance',
    assignee: worker.agentId,
    acceptor: pm.agentId,
    acceptanceCriteria: 'ok',
  });
  const { worktree: wt } = f.org.worktreeManager.createWorktree(pm, 'r3m-wt', {
    projectId: 'core',
    taskId: task.taskId,
    agentId: worker.agentId,
  });
  writeFileSync(join(wt.worktreePath, 'packages/core/r3.txt'), 'r3\n');
  git(wt.worktreePath, 'add', 'packages/core/r3.txt');
  git(wt.worktreePath, 'commit', '-m', 'r3 candidate A');
  const shaA = git(wt.worktreePath, 'rev-parse', 'HEAD');
  const att = f.org.store.createAttempt({
    taskId: task.taskId,
    taskRevision: task.revision,
    executorAgentId: worker.agentId,
    turnId: 'turn-r3m-a',
  });
  f.org.store.updateAttemptStatus(att.attemptId, 'succeeded');
  const artA = f.org.submitArtifact(worker, 'r3m-sub-a', {
    taskId: task.taskId,
    attemptId: att.attemptId,
    kind: 'git_commit',
    versionRef: shaA,
    checksPassed: true,
  }).artifact;

  let mergeIntentId = '';
  assert.throws(() => {
    try {
      f.org.worktreeManager.mergeWorktree(pm, 'r3m-merge-cmd', {
        worktreeId: wt.worktreeId,
        approvedSha: shaA,
        crashPoint: 'after_git_before_commit',
      });
    } catch (err) {
      if (err instanceof WorktreeSimulatedCrashError) mergeIntentId = err.intentId;
      throw err;
    }
  }, WorktreeSimulatedCrashError);
  const shaM = git(f.root, 'rev-parse', 'HEAD');

  // R2-NEW-P0 before boot: old candidate A rejected & Wave summary reports pendingReconciliations
  assert.throws(
    () => f.org.reviewArtifact(pm, 'r3m-rev-a1', { artifactId: artA.artifactId, verdict: 'accepted' }),
    (err) => err?.code === 'WORKTREE_OPERATION_UNKNOWN',
  );
  const sum1 = f.org.budgetTracker.evaluateWaveSummary(wave.waveId);
  assert.equal(sum1.status, 'awaiting_human');
  assert.equal(sum1.exitCode, 2);
  assert.ok(sum1.pendingReconciliations.includes(mergeIntentId));

  const r1 = await f.restart();
  const pm1 = r1.store.getPrincipal('core/pm');
  const op1 = r1.store.getWorktreeOperationIntent(mergeIntentId);
  assert.equal(op1.phase, 'unknown');

  // R1-P1-1: observe + confirmedStopped rejected
  assert.throws(
    () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r3m-obs-bad', { intentId: mergeIntentId, action: 'observe', confirmedStopped: true }),
    (err) => err?.code === 'OBSERVE_READ_ONLY',
  );
  // R1-P1-8: observe with original merge commandId rejected (idempotency reserved!)
  assert.throws(
    () => r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r3m-merge-cmd', { intentId: mergeIntentId, action: 'observe' }),
    /Idempotency|conflict/i,
  );
  // R2-NEW-P0 after boot: old candidate A still rejected, confirm_completed creates M candidate, only M passes
  assert.throws(
    () => r1.reviewArtifact(pm1, 'r3m-rev-a2', { artifactId: artA.artifactId, verdict: 'accepted' }),
    (err) => err?.code === 'WORKTREE_OPERATION_UNKNOWN',
  );
  const rec = r1.worktreeManager.reconcileWorktreeOperation(pm1, 'r3m-rec-ok', {
    intentId: mergeIntentId,
    action: 'confirm_completed',
    expectedWriteGeneration: op1.writeGeneration,
  });
  assert.equal(rec.lockReleased, true);
  assert.equal(rec.reacceptanceArtifacts.length, 1);
  assert.equal(rec.reacceptanceArtifacts[0].versionRef, shaM);
  assert.throws(
    () => r1.reviewArtifact(pm1, 'r3m-rev-a3', { artifactId: artA.artifactId, verdict: 'accepted' }),
    (err) => err?.code === 'STALE_ARTIFACT_REVISION',
  );
  r1.reviewArtifact(pm1, 'r3m-rev-m', { artifactId: rec.reacceptanceArtifacts[0].artifactId, verdict: 'accepted' });
  const sumDone = r1.budgetTracker.evaluateWaveSummary(wave.waveId);
  assert.equal(sumDone.status, 'succeeded');
  assert.equal(sumDone.exitCode, 0);
  assert.deepEqual(sumDone.pendingReconciliations, []);
  const replayed = r1.worktreeManager.mergeWorktree(pm1, 'r3m-merge-cmd', { worktreeId: wt.worktreeId, approvedSha: shaA });
  assert.equal(replayed.replayed, true);

  // R1-P1-5: real MCP pm-dm:cli__core directed message delivered by production WaveDriver in isolated pm-dm scope
  const auth = new AgentTokenAuthority('r3m-mcp-secret-key-01');
  const router = new RoleScopedMcpRouter(r1, auth);
  const dmSent = router.callTool(auth.issue(pm1), 'agora_send', {
    scopeId: 'pm-dm:cli__core',
    toAgentId: 'cli/pm',
    body: '[R3M_PM_DM_MSG]',
  });
  assert.equal(dmSent.delivery.status, 'queued');
  const dmPrompts = [];
  f.setOnTurn(async (ctx) => {
    dmPrompts.push(ctx.prompt);
    ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: f.clock.now() });
  });
  await r1.dispatchCoordinationTurn('cli/pm', { scope: 'project:cli', prompt: 'cli proj' });
  await r1.dispatchCoordinationTurn('cli/pm', { scope: 'council', prompt: 'cli council' });
  assert.equal(r1.store.getInboxDelivery(dmSent.message.messageId, 'cli/pm')?.status, 'queued');
  const wDm = r1.store.createWave({ goal: 'dm wave', budget: r1.config.runtime.waveBudget });
  const tWait = r1.store.createTask({
    waveId: wDm.waveId, projectId: 'core', title: 'Wait', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
  });
  r1.store.updateTask(tWait.taskId, { status: 'waiting_dependency' });
  await r1.runWave(wDm.waveId, { maxTicks: 3 });
  assert.ok(dmPrompts.some((p) => p.startsWith('[COORD:PM_DM]') && p.includes('[R3M_PM_DM_MSG]')));
  assert.equal(r1.store.getInboxDelivery(dmSent.message.messageId, 'cli/pm')?.status, 'confirmed');
});

test('M2-R6-REGRESSIONS · 累积复验义务与共用resume断言、预算嵌套回滚与未外发三分支核对、ls-files失败保护、ownerToken会话互斥、预算耗尽待复验与无waveId拒租私聊', async (t) => {
  // 1) R2-NEW-P0 + R5-NEW-P1-2: cumulative non-ancestral merges + budget exhaustion with pending merge reacceptance
  {
    const f = createGitFixture(t);
    const wave = f.org.store.createWave({
      goal: 'r6 dist smoke',
      budget: { maxTotalTurns: 1, maxDurationMs: 600_000, maxParallelBranches: 2 },
    });
    const up = f.org.store.createTask({
      waveId: wave.waveId, projectId: 'core', title: 'Up', assignee: 'core/pm', acceptor: 'chief', acceptanceCriteria: 'ok',
    });
    const pm = f.org.store.getPrincipal('core/pm');
    const chief = f.org.store.getPrincipal('chief');
    const baseSha = git(f.root, 'rev-parse', 'HEAD');

    const { worktree: wt1 } = f.org.worktreeManager.createWorktree(pm, 'r6d-wt1', {
      projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
    });
    writeFileSync(join(wt1.worktreePath, 'packages/core/r6d1.txt'), '1\n');
    git(wt1.worktreePath, 'add', 'packages/core/r6d1.txt');
    git(wt1.worktreePath, 'commit', '-m', 'r6d1');
    const m1 = f.org.worktreeManager.mergeWorktree(pm, 'r6d-m1', { worktreeId: wt1.worktreeId });
    const shaM1 = m1.mergedCommitSha;

    // R7: Switching target to diverged branch `r6-alt` (missing M1) MUST reject second merge BEFORE any Git merge!
    git(f.root, 'checkout', '-b', 'r6-alt', baseSha);
    const { worktree: wt2 } = f.org.worktreeManager.createWorktree(pm, 'r6d-wt2', {
      projectId: 'core', taskId: up.taskId, agentId: 'core/pm',
    });
    writeFileSync(join(wt2.worktreePath, 'packages/core/r6d2.txt'), '2\n');
    git(wt2.worktreePath, 'add', 'packages/core/r6d2.txt');
    git(wt2.worktreePath, 'commit', '-m', 'r6d2');
    assert.throws(
      () => f.org.worktreeManager.mergeWorktree(pm, 'r6d-m2', { worktreeId: wt2.worktreeId }),
      (e) => e?.code === 'TARGET_BRANCH_CHANGED',
    );
    assert.equal(git(f.root, 'rev-parse', 'HEAD'), baseSha);

    // Create diverged commit N on `r6-alt`, seed [M1, N] in store to verify single-candidate all-obligations invariant on dist JS
    writeFileSync(join(f.root, 'packages/core/r6d-alt.txt'), 'alt N\n');
    git(f.root, 'add', 'packages/core/r6d-alt.txt');
    git(f.root, 'commit', '-m', 'r6d alt N');
    const shaN = git(f.root, 'rev-parse', 'HEAD');
    const obM1 = getMergeReacceptanceObligations(f.org.store, up.taskId)[0];
    const bumpedRev = f.org.store.updateTask(up.taskId, { status: 'awaiting_review', bumpRevision: true }).revision;
    const attN = f.org.store.createAttempt({
      taskId: up.taskId, taskRevision: bumpedRev, executorAgentId: 'core/pm', turnId: 'r6d-div-n',
      retryReason: 'worktree_merge_reacceptance:' + wt2.worktreeId,
    });
    f.org.store.updateAttemptStatus(attN.attemptId, 'succeeded');
    const artN = f.org.store.createArtifact({
      taskId: up.taskId, attemptId: attN.attemptId, kind: 'git_commit', versionRef: shaN, checksPassed: true,
    });
    saveMergeReacceptanceObligations(f.org.store, up.taskId, [
      obM1,
      {
        obligationId: 'r6d-ob-n', worktreeId: wt2.worktreeId, repoRoot: f.root, targetBranch: 'refs/heads/dev',
        mergedCommitSha: shaN, requiredCommitShas: [shaN], attemptId: attN.attemptId, artifactId: artN.artifactId,
        taskRevision: bumpedRev, status: 'pending_reacceptance', forbiddenVersionRefs: [baseSha],
      },
    ]);

    // Exhaust turn budget -> awaiting_human + needs_reconciliation + exitCode=2 + non-empty pendingReconciliations!
    f.org.store.updateWave(wave.waveId, { totalTurnsUsed: 1 });
    const sumExh = await f.org.runWave(wave.waveId, { maxTicks: 2 });
    assert.equal(sumExh.status, 'awaiting_human');
    assert.equal(sumExh.reason, 'needs_reconciliation');
    assert.equal(sumExh.exitCode, 2);
    assert.ok(sumExh.pendingReconciliations.length >= 2);

    // Accepting N alone MUST FAIL (never strips M1/N individually!)
    assert.throws(
      () => f.org.reviewArtifact(chief, 'r6d-rev2', { artifactId: artN.artifactId, verdict: 'accepted' }),
      (e) => e?.code === 'MERGE_REACCEPTANCE_MISMATCH',
    );
    assert.equal(getMergeReacceptanceObligations(f.org.store, up.taskId).length, 2);

    // Reject N -> create ONE unified merge commit U on `dev` covering BOTH M1 and N -> submit & accept U clears all obligations & succeeds!
    f.org.reviewArtifact(chief, 'r6d-rej-n', { artifactId: artN.artifactId, verdict: 'rejected', note: 'unify' });
    git(f.root, 'checkout', 'dev');
    git(f.root, 'merge', '--no-ff', '-m', 'unified U covering M1 and N', 'r6-alt');
    const shaU = git(f.root, 'rev-parse', 'HEAD');
    const revNow = f.org.store.getTask(up.taskId).revision;
    const uAtt = f.org.store.createAttempt({ taskId: up.taskId, taskRevision: revNow, executorAgentId: 'core/pm', turnId: 'r6d-u' });
    f.org.store.updateAttemptStatus(uAtt.attemptId, 'succeeded');
    const artU = f.org.submitArtifact(pm, 'r6d-sub-u', {
      taskId: up.taskId, attemptId: uAtt.attemptId, kind: 'git_commit', versionRef: shaU, checksPassed: true, evidence: 'unified U',
    }).artifact;
    const revU = f.org.reviewArtifact(chief, 'r6d-rev-u', { artifactId: artU.artifactId, verdict: 'accepted' });
    assert.equal(revU.taskStatus, 'succeeded');
    assert.equal(getMergeReacceptanceObligations(f.org.store, up.taskId).length, 0);
    const sumDone = f.org.budgetTracker.evaluateWaveSummary(wave.waveId);
    assert.equal(sumDone.status, 'succeeded');
    assert.equal(sumDone.exitCode, 0);
    assert.deepEqual(sumDone.pendingReconciliations, []);
    assert.ok(shaM1);

    // R8 (R2-NEW-P0 #1 & #2c) on compiled dist JS: autoTree cleanup keeps task-level obligation & abbreviated forbidden SHA blocks full 40-char commit
    const wAuto = f.org.store.createWave({ goal: 'r8d auto cleanup', budget: f.org.config.runtime.waveBudget });
    const tAuto = f.org.store.createTask({
      waveId: wAuto.waveId, projectId: 'core', title: 'AutoR8', assignee: 'core/named', acceptor: 'core/pm', acceptanceCriteria: 'ok',
    });
    const worker = f.org.store.getPrincipal('core/named');
    const branchRef = git(f.root, 'symbolic-ref', '--quiet', 'HEAD');
    const { worktree: wtAuto } = f.org.worktreeManager.createWorktree(pm, 'r8d-auto-wt', {
      projectId: 'core', taskId: tAuto.taskId, agentId: 'core/named',
    });
    writeFileSync(join(wtAuto.worktreePath, 'packages/core/r8d-auto.txt'), 'auto\n');
    git(wtAuto.worktreePath, 'add', 'packages/core/r8d-auto.txt');
    git(wtAuto.worktreePath, 'commit', '-m', 'r8d auto');
    const shaAutoBr = git(wtAuto.worktreePath, 'rev-parse', 'HEAD');
    f.org.store.setSetting('autoTree:' + tAuto.taskId, { id: wtAuto.worktreeId, branch: branchRef, approved: shaAutoBr });
    const mAuto = f.org.worktreeManager.mergeWorktree(pm, 'r8d-auto-m', { worktreeId: wtAuto.worktreeId, approvedSha: shaAutoBr });
    const shaAutoM = mAuto.mergedCommitSha;
    const shaAutoP1 = git(f.root, 'rev-parse', `${shaAutoM}^1`);
    git(f.root, 'worktree', 'remove', '--force', wtAuto.worktreePath);
    git(f.root, 'branch', '-D', wtAuto.branchName);
    f.org.worktreeManager.cleanupWorktree(pm, 'r8d-auto-cln', { worktreeId: wtAuto.worktreeId, deleteBranch: false, force: false });
    const tAutoNow = f.org.store.getTask(tAuto.taskId);
    assert.ok(findPendingMergeReacceptanceForTask(f.org.store, tAutoNow));
    const aAtt = f.org.store.createAttempt({ taskId: tAuto.taskId, taskRevision: tAutoNow.revision, executorAgentId: 'core/named', turnId: 'r8d-a1' });
    f.org.store.updateAttemptStatus(aAtt.attemptId, 'succeeded');
    assert.throws(
      () => f.org.submitArtifact(worker, 'r8d-auto-old', { taskId: tAuto.taskId, attemptId: aAtt.attemptId, kind: 'git_commit', versionRef: shaAutoP1, checksPassed: true, evidence: 'old' }),
      (e) => e?.code === 'MERGE_REACCEPTANCE_MISMATCH',
    );
    const aGood = f.org.submitArtifact(worker, 'r8d-auto-good', { taskId: tAuto.taskId, attemptId: aAtt.attemptId, kind: 'git_commit', versionRef: shaAutoM, checksPassed: true, evidence: 'ok' }).artifact;
    assert.equal(f.org.reviewArtifact(pm, 'r8d-auto-acc', { artifactId: aGood.artifactId, verdict: 'accepted' }).taskStatus, 'succeeded');
    assert.equal(getMergeReacceptanceObligations(f.org.store, tAuto.taskId).length, 0);
  }

  // 2) R1-P1-4 + R5-NEW-P1-1 + R5-NEW-P2-1 on compiled dist JS
  {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-r6d-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const p1Dir = join(dir, 'p1');
    const p2Dir = join(dir, 'p2');
    mkdirSync(p1Dir, { recursive: true });
    mkdirSync(p2Dir, { recursive: true });
    const clock = new ManualClock(1_760_800_000_000);
    let onTurn = async (ctx) => {
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: clock.now() });
    };
    const mock = new ScriptedMockAdapter({ onTurn: async (ctx) => onTurn(ctx) });
    const orch = new AgoraOrchestrator({
      workspaceId: 'ws-r6d',
      dbPath: join(dir, 'state.sqlite'),
      vaultBaseDir: join(dir, 'vault'),
      config: parseAgoraConfig({}),
      clock,
      providers: { 'scripted-mock': mock },
    });
    t.after(() => orch.shutdown());
    const chief = {
      workspaceId: 'ws-r6d', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
      allowedScopes: ['root', 'council'],
      fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
    };
    orch.registerAgent(chief, { engineKind: 'scripted-mock' });
    orch.boot();
    const p1Pm = orch.topologyManager.createProject(chief, 'r6d-p1', { projectId: 'p1', name: 'P1', rootDir: p1Dir }).pmPrincipal;
    orch.topologyManager.createProject(chief, 'r6d-p2', { projectId: 'p2', name: 'P2', rootDir: p2Dir });
    orch.topologyManager.createWorker(p1Pm, 'r6d-w1', { agentId: 'p1/w1' });

    // R5-NEW-P2-1: waveId-less direct dispatch MUST NOT lease originWaveId-bound pm-dm
    const wa = orch.store.createWave({ waveId: 'wv-r6d-a', goal: 'wa', budget: orch.config.runtime.waveBudget });
    const dmWave = orch.sendChannelMessage({
      caller: p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm',
      body: '[R6D_WAVE_DM]', metadata: { originWaveId: wa.waveId },
    });
    const seen = [];
    onTurn = async (ctx) => {
      seen.push(ctx.prompt);
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: clock.now() });
    };
    await orch.dispatchCoordinationTurn('p2/pm', { scope: 'pm-dm:p1__p2', prompt: 'no-wave' });
    assert.ok(!seen[0].includes('[R6D_WAVE_DM]'));
    assert.equal(orch.store.getInboxDelivery(dmWave.message.messageId, 'p2/pm')?.status, 'queued');

    // Unconditional malformed/self pm-dm rejection without waveId
    const badDm = orch.store.appendChannelMessage({
      scopeId: 'pm-dm:p2__p1', fromActor: 'agent:p1/pm', toActor: 'agent:p2/pm', body: '[BAD_ORDER]',
    });
    orch.store.enqueueInboxDelivery({
      messageId: badDm.messageId, recipientAgentId: 'p2/pm', generation: 1, scope: 'pm-dm:p2__p1', body: '[BAD_ORDER]',
    });
    assert.deepEqual(
      orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p2__p1'], turnLease: 'r6d-bad', leaseAttemptId: 'coord:r6d-bad',
      }),
      [],
    );

    // R2-NEW-P0 strict check on compiled dist: explicit adopt on pending 0-artifact target MUST block dispatchTaskAttempt!
    const pendTarget = orch.store.createTask({
      waveId: wa.waveId, projectId: 'p1', title: 'Pending', assignee: 'p1/pm', acceptor: 'chief', acceptanceCriteria: 'ok', status: 'pending',
    });
    const waiterTask = orch.store.createTask({
      waveId: wa.waveId, projectId: 'p1', title: 'Waiter', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok', status: 'running',
    });
    const w1 = orch.store.getPrincipal('p1/w1');
    const wgPend = orch.waitGroupEngine.requestInternalDependencies(w1, 'r6d-pend-wg', {
      taskId: waiterTask.taskId, originTurnId: 'r6d-pend-turn', quorum: { mode: 'all', threshold: 1 },
      items: [{ handlerAgentId: 'p1/pm', targetTaskId: pendTarget.taskId }],
    });
    orch.waitGroupEngine.markOriginTurnEnded('r6d-pend-turn');
    orch.waitGroupEngine.resolveInternalDependency('agent:p1/pm', 'r6d-pend-ad', {
      requestId: wgPend.dependencies[0].requestId, stage: 'adopted',
    });
    const riPend = orch.store.listResumeIntents('queued').find((r) => r.taskId === waiterTask.taskId);
    await assert.rejects(
      () => orch.dispatchTaskAttempt(waiterTask.taskId, { resumeIntentId: riPend.intentId, prompt: 'blocked' }),
      (err) => err?.code === 'TARGET_TASK_NOT_ACCEPTED',
    );

    // R1-P1-4 undispatched accept rejected
    const tUndisp = orch.store.createTask({
      waveId: wa.waveId, projectId: 'p1', title: 'Undisp', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    const origUpdateEi = orch.store.updateExecutionIntent.bind(orch.store);
    orch.store.updateExecutionIntent = (id, patch) => {
      if (patch.status === 'completed') throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
      return origUpdateEi(id, patch);
    };
    await assert.rejects(() => orch.dispatchTaskAttempt(tUndisp.taskId, { prompt: () => { throw new Error('boom'); } }));
    orch.store.updateExecutionIntent = origUpdateEi;
    const ei = orch.store.listExecutionIntents({ taskId: tUndisp.taskId })[0];
    assert.throws(
      () => orch.reconciliationManager.reconcile('user:op', 'r6d-acc', { intentId: ei.intentId, action: 'accept', expectedWriteGeneration: ei.writeGeneration }),
      ReconcileConflictError,
    );
    // R7 (R6-NEW-P1-1): Misspelled action='retry_clean' rejected at schema & core with zero mutation
    assert.equal(
      DaemonRpcRequestSchema.safeParse({ id: 91, method: 'reconcile.execute', params: { intentId: ei.intentId, action: 'retry_clean' } }).success,
      false,
    );
    assert.throws(
      () => orch.reconciliationManager.reconcile('user:op', 'r7d-bad-act', { intentId: ei.intentId, action: 'retry_clean', expectedWriteGeneration: ei.writeGeneration }),
      (e) => e?.code === 'INVALID_INPUT',
    );
    assert.equal(orch.store.getExecutionIntent(ei.intentId)?.status, 'needs_reconciliation');

    // R7 (R6-NEW-P1-3): Direct sendChannelMessage with agent:* and omitted caller rejects self pm-dm
    assert.throws(
      () => orch.sendChannelMessage({ scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p1/pm', body: 'self' }),
      PolicyForbiddenError,
    );

    // R7 (R5-NEW-P2-1): leaseInboxDeliveries enforces waveProjectIds on non-wave pm-dm even when waveId is omitted
    const noWaveDm = orch.sendChannelMessage({
      caller: p1Pm, scopeId: 'pm-dm:p1__p2', fromActor: 'agent:p1/pm', toAgentId: 'p2/pm', body: '[R7D_PROJ_FILTER]',
    });
    assert.deepEqual(
      orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p1__p2'], turnLease: 'r7d-unrel', leaseAttemptId: 'coord:r7d-unrel',
        waveProjectIds: new Set(['p3']),
      }),
      [],
    );
    assert.equal(
      orch.store.leaseInboxDeliveries({
        recipientAgentId: 'p2/pm', generation: 1, scopes: ['pm-dm:p1__p2'], turnLease: 'r7d-match', leaseAttemptId: 'coord:r7d-match',
        waveProjectIds: new Set(['p1']),
      }).length,
      1,
    );
    assert.ok(noWaveDm.message.messageId);

    const aborted = orch.reconciliationManager.reconcile('user:op', 'r6d-ab', { intentId: ei.intentId, action: 'abort', expectedWriteGeneration: ei.writeGeneration });
    assert.equal(aborted.resultingTaskStatus, 'failed');

    // R8 (R1-P1-4 #3): recoverOnStartup MUST NOT fabricate `satisfied` for collecting WaitGroup with deps=[]
    const tBadWg = orch.store.createTask({
      waveId: wa.waveId, projectId: 'p1', title: 'BadWg', assignee: 'p1/w1', acceptor: 'p1/pm', acceptanceCriteria: 'ok',
    });
    const badWg = orch.store.createWaitGroup({
      taskId: tBadWg.taskId, taskRevision: 1, originTurnId: 'r8d-orig', originTurnEnded: false, quorum: { mode: 'all', threshold: 1 }, deadlineAt: null,
    });
    orch.store.insertUniqueResumeIntent({ taskId: tBadWg.taskId, waitGroupId: badWg.waitGroupId, taskRevision: 1 });
    orch.waitGroupEngine.recoverOnStartup();
    const badWgAfter = orch.store.getWaitGroup(badWg.waitGroupId);
    assert.notEqual(badWgAfter?.status, 'satisfied');
    assert.equal(badWgAfter?.originTurnEnded, false);
  }
});
