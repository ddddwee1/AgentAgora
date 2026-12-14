// pnpm build && node --test --test-reporter=spec --test-timeout=20000 tests/phase4-second-review-cases.mjs
// 复用一审的临时测试环境。所有 Git 操作只针对本文件创建的临时仓库和本地裸仓库。
// 不访问项目远端，不需要真实引擎。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgoraOrchestrator, CommonsCoordinator, ManualClock } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgoraDaemonServer, AgoraDaemonClient } from '../packages/daemon/dist/index.js';
import { runCli } from '../packages/cli/dist/index.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Review', GIT_COMMITTER_NAME: 'Review',
      GIT_AUTHOR_EMAIL: 'review@example.test', GIT_COMMITTER_EMAIL: 'review@example.test' },
  }).trim();
}
function commit(dir, file, body) {
  writeFileSync(join(dir, file), body);
  git(dir, 'add', '--', file);
  git(dir, 'commit', '-m', 'Update ' + file);
  return git(dir, 'rev-parse', 'HEAD');
}

function sandbox(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'p4r-')));
  const stop = [];
  t.after(async () => {
    try { for (const cleanup of stop.reverse()) await cleanup(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return { dir, stop };
}

async function setup(t, { onTurn = async () => {}, withGit = false, commons, box = sandbox(t), maxResidentProcesses = 10 } = {}) {
  const clock = new ManualClock();
  const { dir, stop } = box;
  const root = join(dir, 'repo'), socketPath = join(dir, 'api.sock');
  mkdirSync(root, { recursive: true });
  if (withGit) {
    git(root, 'init', '-b', 'main');
    commit(root, 'base.txt', 'initial\n');
  }
  const engineKind = 'scripted-mock';
  const currentDir = new Map(), turns = [];
  const mock = new ScriptedMockAdapter({ onTurn: async ctx => {
    clock.advance(1);
    turns.push({ cwd: currentDir.get(ctx.hostSessionId) });
    await onTurn(ctx, a);
  } });
  const open = mock.openSession.bind(mock);
  mock.openSession = async (input, signal) => {
    const session = await open(input, signal);
    currentDir.set(input.hostSessionId, input.cwd);
    return session;
  };
  const config = parseAgoraConfig({ runtime: { maxResidentProcesses }, commons: { toolPromotionPolicy: 'auto-approve' } });
  const orch = new AgoraOrchestrator({ workspaceId: 'a', dbPath: join(dir, 'state.sqlite'),
    vaultBaseDir: join(dir, 'vault'), config, clock, providers: { [engineKind]: mock },
    ...(commons ? { commonsCoordinator: commons } : {}) });
  stop.push(() => orch.shutdown());
  const chief = { workspaceId: 'a', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
    allowedScopes: ['root', 'council'], fileScope: { projectRoots: [dir], writableRoots: [],
      sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
  orch.registerAgent(chief, { engineKind });
  const daemon = new AgoraDaemonServer({ socketPath, ...(commons ? { commonsCoordinator: commons } : {}) });
  daemon.registerWorkspace(orch);
  await daemon.start();
  stop.push(() => daemon.stop());
  const client = new AgoraDaemonClient(socketPath);
  await client.connect();
  stop.push(() => client.close());
  const { store, topologyManager: org } = orch;
  const pm = org.createProject(chief, 'create', { projectId: 'p', name: 'P', rootDir: root, engineKind }).pmPrincipal;
  const w = org.createWorker(pm, 'w', { agentId: 'p/w', engineKind }).worker;
  const w2 = org.createWorker(pm, 'w2', { agentId: 'p/w2', engineKind }).worker;
  store.createWave({ waveId: 'wave', goal: 'review', budget: config.runtime.waveBudget });
  const task = (taskId, assignee = w.agentId) => store.createTask({
    taskId, waveId: 'wave', projectId: 'p', assignee, acceptor: pm.agentId, title: taskId, acceptanceCriteria: 'ok',
  });
  const tree = async taskId => (await client.createWorktree({
    taskId, agentId: store.getTask(taskId).assignee, projectId: 'p', callerAgentId: pm.agentId,
  })).worktree;
  async function cli(...argv) {
    let out = '', err = '';
    const code = await runCli([...argv, '--socket', socketPath, '--workspace', 'a'], {
      stdout: text => { out += text; }, stderr: text => { err += text; },
    });
    return { code, err, data: out ? JSON.parse(out) : null };
  }
  const a = { root, clock, orch, store, chief, pm, w, w2, mock, client, cli, task, tree, turns };
  return a;
}

function submit(a, worker, taskId, attemptId, versionRef) {
  return a.orch.submitArtifact(worker, 'submit-' + attemptId, {
    taskId, attemptId, kind: 'report', versionRef, checksPassed: true,
  }).artifact;
}
function accept(a, artifactId) {
  return a.orch.reviewArtifact(a.pm, 'accept-' + artifactId, { artifactId, verdict: 'accepted' });
}

for (const warm of [false, true]) {
  test((warm ? 'W1b' : 'C1') + ' · ' + (warm ? '从已有会话切换目录' : '首次打开 Worktree 会话') + '时仍遵守常驻上限 1', async t => {
    const opening = Promise.withResolvers(), allowOpen = Promise.withResolvers();
    const finish = Promise.withResolvers(), otherStarted = Promise.withResolvers(), primaryStarted = Promise.withResolvers();
    let peak = 0;
    const a = await setup(t, { withGit: true, maxResidentProcesses: 1, onTurn: async (ctx, env) => {
      if (ctx.prompt === 'warm') return;
      peak = Math.max(peak, env.orch.scheduler.getStatusSnapshot(env.store).residentProcesses);
      (ctx.prompt === 'switch' ? primaryStarted : otherStarted).resolve();
      await finish.promise;
    } });
    if (warm) {
      a.task('warm');
      await a.orch.dispatchTaskAttempt('warm', { prompt: 'warm' });
    }
    a.task('switch');
    a.task('other', a.w2.agentId);
    const wt = await a.tree('switch');
    const open = a.mock.openSession.bind(a.mock);
    a.mock.openSession = async (input, signal) => {
      if (input.cwd === wt.worktreePath) { opening.resolve(); await allowOpen.promise; }
      return open(input, signal);
    };
    const primary = a.orch.dispatchTaskAttempt('switch', { prompt: 'switch' });
    await opening.promise;
    const other = a.orch.dispatchTaskAttempt('other', { prompt: 'other' }).catch(err => {
      if (err.code !== 'POOL_CAPACITY_EXHAUSTED') throw err;
      return err.code;
    });
    try {
      await Promise.race([otherStarted.promise, other, new Promise(done => setTimeout(done, 100))]);
      allowOpen.resolve();
      await Promise.race([primaryStarted.promise, primary]);
    } finally { allowOpen.resolve(); finish.resolve(); }
    const [res] = await Promise.all([primary, other]);
    assert.equal(res.terminalEvent.type, 'turn.completed');
    t.diagnostic(JSON.stringify({ peak, configured: a.orch.scheduler.getMaxResidentProcesses() }));
    assert.equal(peak, 1);
  });
}

async function firstMerge(t) {
  const a = await setup(t, { withGit: true, onTurn: async (ctx, env) => {
    const active = env.orch.getActiveExecutionContextForAgent('p/w');
    const sha = commit(env.turns.at(-1).cwd, 'answer.txt', ctx.prompt + '\n');
    submit(env, env.w, 'work', active.attemptId, sha);
  } });
  a.task('work');
  const wt = await a.tree('work');
  const work = async prompt => {
    const run = await a.orch.dispatchTaskAttempt('work', { prompt });
    assert.equal(run.terminalEvent.type, 'turn.completed');
    return a.store.listArtifacts('work').at(-1);
  };
  const draft = await work('draft');
  accept(a, draft.artifactId);
  a.clock.advance(10);
  const merged = await a.client.mergeWorktree({ worktreeId: wt.worktreeId, callerAgentId: a.pm.agentId });
  assert.equal(merged.merged, true);
  assert.equal(merged.reacceptanceArtifacts.length, 1);
  return { a, wt, merged, work };
}

test('C3 · 接受合并候选后，正常清理解除工作目录引用', async t => {
  const { a, wt, merged } = await firstMerge(t);
  accept(a, merged.reacceptanceArtifacts[0].artifactId);
  const result = await a.cli('worktree', 'cleanup', wt.worktreeId, '--caller', a.pm.agentId);
  assert.equal(result.code, 0, result.err);
  assert.equal(existsSync(wt.worktreePath), false);
  assert.notEqual(a.store.getTask('work').targetDir, wt.worktreePath);
  assert.ok(!a.store.getPrincipal(a.w.agentId).fileScope.writableRoots.includes(wt.worktreePath));
});

async function prepareRework(t) {
  const { a, wt, merged, work } = await firstMerge(t);
  a.clock.advance(10);
  a.orch.reviewArtifact(a.pm, 'request-rework', {
    artifactId: merged.reacceptanceArtifacts[0].artifactId, verdict: 'rejected', note: 'Update answer',
  });
  assert.equal(a.store.getTask('work').status, 'ready');
  const revision = await work('revised');
  const cwd = a.turns.at(-1).cwd;
  const current = a.store.listWorktreeRecords({ taskId: 'work' }).find(item => item.worktreePath === cwd);
  assert.ok(current, '返工仍应在独立工作副本内进行');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), revision.versionRef);
  assert.equal(git(cwd, 'status', '--porcelain'), '');
  assert.ok(Number(git(a.root, 'rev-list', '--count', 'HEAD..' + current.branchName)) > 0);
  t.diagnostic(JSON.stringify({ reusedTree: current.worktreeId === wt.worktreeId, recorded: current.status }));
  return { a, wt: current, merged };
}

test('W2b · 合并候选被驳回，返工后用新命令重新合并不能复用旧结果', async t => {
  const { a, wt, merged } = await prepareRework(t);
  const next = await a.cli('worktree', 'merge', wt.worktreeId, '--caller', a.pm.agentId);
  const head = git(a.root, 'rev-parse', 'HEAD');
  const content = readFileSync(join(a.root, 'answer.txt'), 'utf8').trim();
  if (next.code !== 0) {
    assert.ok(next.err && head === merged.mergedCommitSha);
    return;
  }
  const updated = { content, changed: head !== merged.mergedCommitSha,
    pending: next.data.reacceptanceArtifacts.filter(r => r.versionRef === head && r.verdict === 'pending').length };
  t.diagnostic(JSON.stringify({ merged: next.data.merged, ...updated }));
  assert.deepEqual(updated, { content: 'revised', changed: true, pending: 1 });
});

test('W3b · 普通 cleanup 必须保留已提交但尚未合入的返工', async t => {
  const { a, wt } = await prepareRework(t);
  const cleanup = await a.cli('worktree', 'cleanup', wt.worktreeId, '--caller', a.pm.agentId);
  const state = { blocked: cleanup.code !== 0, tree: existsSync(wt.worktreePath),
    branch: git(a.root, 'branch', '--list', wt.branchName).includes(wt.branchName) };
  t.diagnostic(JSON.stringify(state));
  assert.deepEqual(state, { blocked: true, tree: true, branch: true });
});

const tool = { name: 'review-count', version: '1.0.0' };
function registration(code = 'process.stdout.write(JSON.stringify({ count: 4 }));') {
  return {
    manifest: { ...tool, summary: 'Example counter', runtime: 'node', entry: 'index.mjs', testEntry: 'run.test.ts',
      inputSchema: { type: 'object' }, permissions: { filesystem: 'none', network: false }, timeoutSec: 5 },
    files: { 'index.mjs': code, 'run.test.ts': "import './index.mjs';" },
  };
}
async function publish(a) {
  const service = a.orch.toolService;
  const reg = await service.registerL1(a.w, 'register', registration());
  assert.equal(reg.candidate.status, 'test_passed', reg.selfTestReport?.stderr);
  service.reviewL1(a.pm, 'verify', { ...tool, verdict: 'verified' });
  const { proposal } = service.nominateL2(a.pm, 'nominate', tool);
  const result = await service.reviewL2Promotion(a.chief, 'approve', { proposalId: proposal.proposalId, verdict: 'approve' });
  assert.equal(result.proposal.status, 'published');
}

for (const [key, scenario] of [
  ['C2', '当前分支与远端一致'],
  ['G1b', '当前为 draft，指定远端 main'],
  ['G1c', '当前分支有未推送的无关提交'],
]) {
  test(key + ' · 全局撤回仅传播撤回记录，' + scenario, async t => {
    const box = sandbox(t);
    const { dir, stop } = box;
    const remote = join(dir, 'origin.git');
    const left = join(dir, 'left', 'commons'), right = join(dir, 'right', 'commons');
    git(dir, 'init', '--bare', '-b', 'main', remote);
    git(dir, 'clone', remote, left);
    const A = new CommonsCoordinator({ commonsDir: left });
    stop.push(() => A.close());
    const a = await setup(t, { commons: A, box });
    await publish(a);
    // 只在准备阶段将基准版本放入临时本地远端。撤回后不替产品执行 Git 操作。
    git(left, 'add', '-A');
    git(left, 'commit', '-m', 'initial tool');
    git(left, 'push', '-u', 'origin', 'main');
    git(dir, 'clone', remote, right);
    const B = new CommonsCoordinator({ commonsDir: right });
    stop.push(() => B.close());
    const b = await setup(t, { commons: B, box: { dir: join(dir, 'b'), stop } });
    assert.equal(B.getLocalPolicy().tools[tool.name].enabledVersion, null);
    await B.enableLocalTool(tool.name, tool.version);
    assert.equal(B.getLocalPolicy().tools[tool.name].enabledVersion, tool.version);
    if (key === 'G1b') git(left, 'switch', '-c', 'draft');
    if (key === 'G1c') commit(left, 'unpublished.txt', 'local draft\n');
    writeFileSync(join(left, 'extra.txt'), 'not part of the change');
    git(left, 'add', 'extra.txt');
    const result = await a.cli('commons', 'revoke-tool', tool.name, tool.version, '--global',
      '--remote', 'origin', '--branch', 'main', '--reason', 'retired');
    const propagation = result.data?.propagation;
    const sync = await b.cli('commons', 'sync', '--remote', 'origin', '--branch', 'main');
    assert.equal(sync.data.gitSynced, true);
    const files = git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    const tombstone = files.some(file => file.startsWith('tools/_tombstones/'));
    const call = await b.orch.toolService.run(b.w, { ...tool, input: {} })
      .then(r => r.ok ? 'ran' : 'failed', err => err.code);
    const state = { propagated: propagation?.propagated, pushed: propagation?.pushed, tombstone, call,
      unrelatedPushed: files.includes('unpublished.txt') };
    t.diagnostic(JSON.stringify(state));
    assert.ok(!files.includes('extra.txt'));
    assert.equal(git(left, 'diff', '--cached', '--name-only'), 'extra.txt');
    assert.equal(state.unrelatedPushed, false);
    if (key !== 'C2' && !propagation?.propagated) {
      assert.ok(result.err || propagation?.error);
      return;
    }
    assert.deepEqual(state, { propagated: true, pushed: true, tombstone: true, call: 'TOOL_VERSION_REVOKED', unrelatedPushed: false });
  });
}
