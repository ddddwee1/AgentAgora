import { complete, invite } from './fixtures/turns.mjs';
// 从仓库根目录运行 pnpm build，然后运行 node --test --test-timeout=15000 tests/phase2-fifth-review-cases.mjs
// 仅复验四审 77 与 82 的恢复路径。每项使用全新的临时工作区和脚本适配器。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { AgoraOrchestrator } from '../packages/core/dist/index.js';
import { AgoraDaemonClient, AgoraDaemonServer } from '../packages/daemon/dist/index.js';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '../packages/mcp-server/dist/index.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p2f-'));
  const shared = join(dir, 'shared');
  mkdirSync(shared);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 每次只启动一个 Daemon。各工作区复用自己的同版 SQLite，指向同一实际目录。
  return async (workspaces, onWorker, body) => {
    const socketPath = join(dir, 'test.sock');
    const server = new AgoraDaemonServer({ socketPath });
    const client = new AgoraDaemonClient(socketPath);
    const apps = {};
    try {
      for (const workspaceId of workspaces) {
        const adapter = new ScriptedMockAdapter({
          onTurn: async ctx => {
            if (ctx.hostSessionId === workspaceId + ':w') {
              await onWorker(ctx,(name,args)=>call('w',name,args),orch);
            } else complete(ctx);
          },
        });
        const orch = new AgoraOrchestrator({
          workspaceId, dbPath: join(dir, workspaceId + '.sqlite'), providers: { 'scripted-mock': adapter },
        });
        const auth = new AgentTokenAuthority('offline-phase2-review');
        const router = new RoleScopedMcpRouter(orch, auth);
        const tokens = {};
        const call = (id, name, args) => router.callTool(tokens[id], name, args);
        const run = () => client.runWave('wave', workspaceId);
        const reconcile = async (intentId, action, extra = {}) => {
          const {seen,writeGeneration}=await client.request('reconcile.inspect',{workspaceId,intentId});
          return client.request('reconcile.execute',{workspaceId,intentId,action,seen,expectedWriteGeneration:writeGeneration||undefined,...extra});
        };
        const store = orch.store;
        apps[workspaceId]={orch,store,run,reconcile};
        for (const [agentId, role] of [['w', 'worker'], ['pm', 'pm']]) {
          const principal = {
            workspaceId, agentId, role, projectId: 'p', generation: 1, allowedScopes: ['project:p'],
            fileScope: {
              projectRoots: [shared], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [],
              writableRoots: role === 'worker' ? [shared] : [],
            },
          };
          orch.registerAgent(principal, { engineKind: 'scripted-mock' });
          tokens[agentId] = auth.issue(principal);
        }
        if (!store.getWave('wave')) {
          store.createWave({ waveId: 'wave', goal: 'review' });
          store.createTask({
            taskId: 't', waveId: 'wave', title: 'test', assignee: 'w', projectId: 'p',
            acceptanceCriteria: 'valid result', targetDir: shared,
          });
        }
        server.registerWorkspace(orch);
      }
      await server.start();
      await client.connect();
      await body(apps, shared);
    } finally {
      client.close();
      await server.stop();
      for (const { orch } of Object.values(apps)) await orch.shutdown();
    }
  };
}

function uncertain(ctx) {
  ctx.emit({
    type: 'turn.failed', hostSessionId: ctx.hostSessionId, turnId: ctx.turnId, timestamp: Date.now(),
    code: 'UNKNOWN', message: 'unconfirmed stop', retriable: false, executionOutcomeUnknown: true,
  });
}

test('四审 77 · 分别恢复的两份保护锁，只核对其中一份不能放行写者', async t => {
  const start = fixture(t);
  for (const ws of ['a', 'b']) {
    await start([ws], uncertain, async apps => {
      assert.equal((await apps[ws].run()).reason, 'needs_reconciliation');
    });
  }

  let starts = 0;
  await start(['a', 'b'], ctx => { starts++; complete(ctx); }, async ({ a, b }, shared) => {
    const [x] = a.store.listExecutionIntents({ status: 'needs_reconciliation' });
    const [y] = b.store.listExecutionIntents({ status: 'needs_reconciliation' });
    assert.equal(x.stopEvidence, 'unknown');
    assert.equal(y.stopEvidence, 'unknown');
    await a.reconcile(x.intentId, 'observe', { confirmedStopEvidence: 'stopped_partial' });
    await a.reconcile(x.intentId, 'retry-clean');
    const before = a.orch.lockManager.inspect(shared);
    const pending = a.run();
    await Promise.race([pending, delay(200, null, { ref: false })]);
    const evidence = {
      aSees: before?.status ?? null, bOwns: b.store.getDirectoryLock(shared)?.status,
      bEvidence: b.store.getExecutionIntent(y.intentId).stopEvidence, starts,
    };
    await b.reconcile(y.intentId, 'observe', { confirmedStopEvidence: 'stopped_partial' });
    await b.reconcile(y.intentId, 'abort');
    const result = await pending;
    assert.equal(evidence.starts, 0, JSON.stringify(evidence));
    assert.equal((result.exitCode === 0 ? result : await a.run()).exitCode, 0);
    assert.equal(starts, 1);
  });
});

for (const restart of [true, false]) {
  test('四审 82 · retry-clean 后' + (restart ? '重启再验收' : '直接验收') + '，第 1 版等待组不能阻塞第 2 版', async t => {
    const start = fixture(t);
    const worker = (ctx,call,orch) => {
      if (call('agora_context', {}).tasks[0].revision === 1) {
        invite(orch,'t',ctx.turnId);
        uncertain(ctx);
      } else complete(ctx);
    };
    async function verify({ a }) {
      const result = await a.run();
      const [artifact] = a.store.listArtifacts('t');
      const attempt = a.store.getAttempt(artifact.attemptId);
      assert.deepEqual([attempt.taskRevision, attempt.status], [2, 'succeeded']);
      const groups = a.store.listWaitGroups().map(g => [g.taskRevision, g.status]);
      assert.equal(result.exitCode,0,JSON.stringify(groups));
      assert.equal(artifact.verdict,'delivered');
    }
    await start(['a'], worker, async ({ a }) => {
      assert.equal((await a.run()).reason, 'needs_reconciliation');
      const [old] = a.store.listExecutionIntents();
      assert.equal((await a.reconcile(old.intentId, 'request-stop')).intent.stopEvidence, 'stopped_partial');
      await a.reconcile(old.intentId, 'retry-clean');
      if (!restart) await verify({ a });
    });
    if (restart) await start(['a'], worker, verify);
  });
}
