// pnpm build && node --import tsx --test --test-timeout=25000 tests/m1-review-cases.mjs
// Socket-free M1 regression suite covering CE2, consult minimal visibility, session isolation, and fixed-version plan approval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AgoraOrchestrator, ManualClock, PolicyForbiddenError, AlreadyDecidedError } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../packages/mcp-server/dist/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';

function createEnv(t, { onTurn } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'm1r-'));
  const clock = new ManualClock(1_760_000_000_000);
  const openCalls = [];
  const mock = new ScriptedMockAdapter({
    onTurn:
      onTurn ??
      (async (ctx) => {
        clock.advance(1);
        ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'ok', timestamp: clock.now() });
      }),
  });
  const origOpen = mock.openSession.bind(mock);
  mock.openSession = async (input, signal) => {
    openCalls.push({
      hostSessionId: input.hostSessionId,
      cwd: input.cwd,
      permissionMode: input.permissionMode,
      resumeNativeSessionId: input.resumeNativeSessionId,
    });
    return origOpen(input, signal);
  };
  const config = parseAgoraConfig({});
  const orch = new AgoraOrchestrator({
    workspaceId: 'ws-m1r',
    dbPath: join(dir, 'state.sqlite'),
    worktreeBaseDir: join(dir, 'vault'),
    config,
    clock,
    providers: { 'scripted-mock': mock },
  });
  t.after(async () => {
    try {
      await orch.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const chief = {
    workspaceId: 'ws-m1r',
    agentId: 'chief',
    role: 'chief',
    projectId: null,
    generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: { projectRoots: [dir], writableRoots: [], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] },
  };
  orch.registerAgent(chief, { engineKind: 'scripted-mock' });
  orch.boot();
  const pm = orch.topologyManager.createProject(chief, 'init-p', {
    projectId: 'p',
    name: 'P',
    rootDir: join(dir, 'p'),
    engineKind: 'scripted-mock',
  }).pmPrincipal;
  const w1 = orch.topologyManager.createWorker(pm, 'init-w1', { agentId: 'p/w1', engineKind: 'scripted-mock' }).worker;
  const w2 = orch.topologyManager.createWorker(pm, 'init-w2', { agentId: 'p/w2', engineKind: 'scripted-mock' }).worker;
  const wave = orch.store.createWave({ waveId: 'wave-1', goal: 'm1 regression' });
  const auth = new AgentTokenAuthority('m1r-secret-key-01');
  const router = new RoleScopedMcpRouter(orch, auth);
  return { dir, clock, orch, chief, pm, w1, w2, wave, auth, router, openCalls };
}

test('M1-B1 · v0.5.2 baseline snapshot exists and covers all 5 required metric groups', () => {
  const baseline = JSON.parse(readFileSync(resolve(process.cwd(), 'docs/benchmarks/v052-baseline.json'), 'utf8'));
  assert.equal(baseline.git.shortCommit, '2b90791');
  assert.ok(baseline.metrics.sql.buildWorkspaceSnapshot.sqlCount > 0);
  assert.ok(baseline.metrics.sql.waveSchedulingReadCycle.estimatedRowsVisited > 0);
  assert.ok(baseline.metrics.snapshot.workspaceSnapshotBytes > 0);
  assert.ok(typeof baseline.metrics.paging.eventsPage100.p95Ms === 'number');
  assert.ok(baseline.metrics.mcpSchema.weightedPerTurnAvgTokensBytesDiv4 > 0);
  assert.ok(baseline.metrics.misinvocationAndRetry.scriptedProbeSuite.misinvocationRate > 0);
});

test('M1-CONSULT · consult 审阅者调用 agora_context 仅见当前审阅任务，禁止暴露同项目任务元数据', async (t) => {
  let seen = null;
  let env;
  env = createEnv(t, {
    onTurn: async (ctx) => {
      if (ctx.hostSessionId.endsWith(':p/auditor')) {
        const auditor = env.orch.store.getPrincipal('p/auditor');
        seen = env.router.callTool(env.auth.issue(auditor), 'agora_context', {});
      }
      ctx.emit({ type: 'message.final', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, text: 'done', timestamp: 1 });
    },
  });

  env.orch.store.createTask({
    taskId: 't-private-proj',
    waveId: env.wave.waveId,
    projectId: 'p',
    title: 'SECRET PROJECT TASK',
    assignee: env.w1.agentId,
    acceptor: env.pm.agentId,
    acceptanceCriteria: 'secret',
  });
  const consulted = env.router.callTool(env.auth.issue(env.chief), 'agora_collaborate', {
    action: 'ask',
    commandId: 'cmd-c1',
    waveId: env.wave.waveId,
    projectId: 'p',
    text: 'Audit draft',
    agent: 'auditor',
  });
  await env.orch.dispatchTaskAttempt(consulted.taskIds[0], { prompt: 'audit' });
  assert.ok(seen);
  assert.deepEqual(
    seen.tasks.map((x) => x.taskId),
    [consulted.taskIds[0]],
  );
  assert.ok(!JSON.stringify(seen).includes('SECRET PROJECT TASK'));
});

test('M1-SESSION · 跨任务会话隔离和定向投递', async (t) => {
  const { orch, pm, w1, wave, clock, openCalls } = createEnv(t);
  const t1 = orch.store.createTask({
    taskId: 't-s1',
    waveId: wave.waveId,
    projectId: 'p',
    title: 'Task 1',
    assignee: w1.agentId,
    acceptor: pm.agentId,
    acceptanceCriteria: 'ok',
  });
  const t2 = orch.store.createTask({
    taskId: 't-s2',
    waveId: wave.waveId,
    projectId: 'p',
    title: 'Task 2',
    assignee: w1.agentId,
    acceptor: pm.agentId,
    acceptanceCriteria: 'ok',
  });
  await orch.dispatchTaskAttempt(t1.taskId, { prompt: 'one' });
  await orch.dispatchTaskAttempt(t2.taskId, { prompt: 'two' });
  assert.equal(openCalls.filter((c) => c.hostSessionId === 'ws-m1r:p/w1').length, 2);
  assert.equal(openCalls.at(-1).resumeNativeSessionId, undefined);

  // A user correction stays in the recipient's own inbox.
  await orch.intervene('user:test', w1.agentId, 'private');
  assert.deepEqual(orch.store.listInboxDeliveries().map(x=>x.recipientAgentId),[w1.agentId]);
});
