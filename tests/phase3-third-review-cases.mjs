// 从仓库根目录运行 pnpm build，再运行 node --test --test-reporter=spec --test-timeout=15000 tests/phase3-third-review-cases.mjs
// 只用临时 SQLite、真实 Unix Socket 和本地 Ink。两个客户端共享同一个工作区。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { AgoraOrchestrator, ManualClock, CommonsCoordinator } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgoraDaemonServer, AgoraDaemonClient } from '../packages/daemon/dist/index.js';
import { startOrgTreeTui } from '../packages/cli/dist/index.js';

async function until(predicate, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await delay(20);
  return predicate();
}

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'p3c-'));
  const clock = new ManualClock();
  const commons = new CommonsCoordinator({ commonsDir: join(dir, 'commons'), clock });
  const engineKind = 'scripted-mock';
  const orch = new AgoraOrchestrator({
    workspaceId: 'a', dbPath: join(dir, 'a.sqlite'), clock, commonsCoordinator: commons,
    config: parseAgoraConfig({ commons: { kbPromotionPolicy: 'require-approval' } }),
    vaultBaseDir: join(dir, 'vault'), providers: { [engineKind]: new ScriptedMockAdapter({ onTurn: async () => {} }) },
  });
  const socketPath = join(dir, 'api.sock');
  const daemon = new AgoraDaemonServer({ socketPath });
  const operator = new AgoraDaemonClient(socketPath);
  let tui;
  t.after(async () => {
    operator.close();
    if (tui) { tui.close(); await tui.waitUntilExit(); }
    await daemon.stop();
    await orch.shutdown();
    commons.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const chief = {
    workspaceId: 'a', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
    allowedScopes: ['root', 'council'],
    fileScope: { projectRoots: [dir], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [], writableRoots: [] },
  };
  orch.registerAgent(chief, { engineKind });
  daemon.registerWorkspace(orch);
  await daemon.start();
  const { pmPrincipal: pm } = orch.topologyManager.createProject(chief, 'project', {
    projectId: 'p', name: 'Project', rootDir: join(dir, 'proj'), engineKind,
  });
  const { worker } = orch.topologyManager.createWorker(pm, 'worker', { agentId: 'p/w', engineKind });

  const kb = orch.knowledgeService;
  function nominate(id) {
    kb.proposeL1(worker, 'write-' + id, { id, title: id, kind: 'pattern', body: id + ' notes' });
    kb.reviewL1(pm, 'verify-' + id, { entryId: id, verdict: 'verified' });
    return kb.nominateL2(pm, 'nom-' + id, { entryId: id }).proposal.proposalId;
  }
  const first = nominate('first'), second = nominate('second');
  async function sendForApproval(proposalId) {
    const { approvalId } = await kb.reviewL2Promotion(chief, 'review-' + proposalId, { proposalId, verdict: 'approve' });
    assert.ok(approvalId);
    return approvalId;
  }

  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 140, rows: 30 });
  const stderr = new PassThrough();
  stdout.resume();
  stderr.resume();
  await operator.connect();
  tui = await startOrgTreeTui({ socketPath, workspaceId: 'a', stdin, stdout, stderr });
  tui.store.selectAgent('p/w');
  return { orch, daemon, operator, tui, stdin, first, second, sendForApproval };
}

for (const during of [false, true]) {
  test((during ? 'T1' : 'C0') + ' · 另一终端在分页追赶' + (during ? '期间' : '结束后') + '完成审批，Dock 只处理下一项', async t => {
    const { orch, daemon, operator, tui, stdin, first, second, sendForApproval } = await setup(t);
    const view = () => tui.store.getViewState();
    const visible = mark => view().focusedLines.some(line => line.includes(mark));
    const mid = Promise.withResolvers();
    const remove = tui.store.subscribe(() => {
      if (visible('result-50-')) mid.resolve();
    });
    t.after(remove);
    const order = [];
    // 只记录抵达次序，消息仍全部按原路径处理。
    const ingest = tui.store.ingestPersistentEvent.bind(tui.store);
    tui.store.ingestPersistentEvent = ev => {
      if (ev.eventType.startsWith('approval.')) order.push([ev.workspaceSeq, ev.eventType]);
      ingest(ev);
    };

    const send = (turnId, finalText) => orch.store.appendEvent('turn.terminal', {
      turnId, agentId: 'p/w', terminalType: 'turn.completed', finalText,
    });
    // 沿用二审 S1 的数据量与事件入口，Daemon 使用默认配置。
    for (let i = 0; i < 96; i++) send('t-' + i, 'result-' + i + '-' + 'x'.repeat(8192));
    const oldId = await sendForApproval(first);
    send('last', 'backlog-end');
    if (during) {
      await mid.promise;
      assert.equal(visible('backlog-end'), false);
    } else {
      assert.ok(await until(() => visible('backlog-end')));
    }
    assert.ok(daemon.getSlowClientTelemetry().catchupNotificationsSent > 0);
    await operator.decideApproval({ workspaceId: 'a', approvalId: oldId, decision: 'deny' });
    assert.ok(await until(() => visible('backlog-end')));
    assert.equal(orch.store.getApproval(oldId).decisionState, 'decided');
    await delay(150);

    const nextId = await sendForApproval(second);
    assert.ok(await until(() => view().pendingApprovals.some(row => row.approvalId === nextId)));
    await delay(120);
    const dock = view().pendingApprovals.map(row => row.approvalId === oldId ? 'old' : 'next');
    const pending = orch.store.listApprovals({ decisionState: 'pending' });
    assert.deepEqual(pending.map(row => row.approvalId), [nextId]);
    stdin.write('d');
    await until(() => orch.store.getApproval(nextId).decisionState === 'decided', 900);
    const nextState = orch.store.getApproval(nextId).decisionState;
    t.diagnostic(JSON.stringify({ order, dock, nextState, ...daemon.getSlowClientTelemetry() }));
    assert.deepEqual({ dock, nextState }, { dock: ['next'], nextState: 'decided' });
  });
}
