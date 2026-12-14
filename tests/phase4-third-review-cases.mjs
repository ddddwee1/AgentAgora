// pnpm build && node --test --test-reporter=spec --test-timeout=20000 tests/phase4-third-review-cases.mjs
// 沿用前两轮的隔离测试方式。所有 Git 操作只针对本文件创建的临时仓库和本地裸仓库。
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

async function prepareRework(t, detached) {
  const { a, wt, merged, work } = await firstMerge(t);
  a.clock.advance(10);
  a.orch.reviewArtifact(a.pm, 'request-rework', {
    artifactId: merged.reacceptanceArtifacts[0].artifactId, verdict: 'rejected', note: 'Update answer',
  });
  assert.equal(a.store.getTask('work').status, 'ready');
  // Git 游离 HEAD 时原分支依然存在，工作副本中的新提交只出现在实际 HEAD 上。
  if (detached) git(wt.worktreePath, 'switch', '--detach');
  const revision = await work('revised');
  const cwd = a.turns.at(-1).cwd;
  const current = a.store.listWorktreeRecords({ taskId: 'work' }).find(item => item.worktreePath === cwd);
  assert.ok(current, '返工仍应在独立工作副本内进行');
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), revision.versionRef);
  assert.equal(git(cwd, 'status', '--porcelain'), '');
  const ahead = ref => Number(git(a.root, 'rev-list', '--count', 'HEAD..' + ref));
  const live = ahead(revision.versionRef);
  const named = ahead(current.branchName);
  t.diagnostic(JSON.stringify({ live, named }));
  assert.equal(live, 1);
  assert.equal(named, detached ? 0 : 1);
  return { a, wt: current, merged, sha: revision.versionRef };
}

for (const detached of [false, true]) {
  test((detached ? 'W2c · 游离 HEAD' : 'C1 · 保留原分支') + '，重新合并应包含返工提交，或明确拒绝', async t => {
    const { a, wt, merged, sha } = await prepareRework(t, detached);
    const result = await a.cli('worktree', 'merge', wt.worktreeId, '--caller', a.pm.agentId);
    const head = git(a.root, 'rev-parse', 'HEAD');
    if (result.code !== 0) {
      assert.ok(detached && result.err);
      assert.equal(head, merged.mergedCommitSha);
      assert.equal(git(wt.worktreePath, 'rev-parse', 'HEAD'), sha);
      return;
    }
    const state = {
      merged: result.data.merged,
      content: readFileSync(join(a.root, 'answer.txt'), 'utf8').trim(),
      changed: head !== merged.mergedCommitSha,
      included: git(a.root, 'rev-list', '--count', 'HEAD..' + sha) === '0',
      pending: result.data.reacceptanceArtifacts.filter(x => x.versionRef === head && x.verdict === 'pending').length,
    };
    t.diagnostic(JSON.stringify(state));
    assert.deepEqual(state, { merged: true, content: 'revised', changed: true, included: true, pending: 1 });
  });

  test((detached ? 'W3c · 游离 HEAD' : 'C2 · 保留原分支') + '，普通清理须保留未合入的返工', async t => {
    const { a, wt, sha } = await prepareRework(t, detached);
    const result = await a.cli('worktree', 'cleanup', wt.worktreeId, '--caller', a.pm.agentId);
    const tree = existsSync(wt.worktreePath);
    const state = { code: result.code, tree, recorded: a.store.getWorktreeRecord(wt.worktreeId).status,
      headPreserved: tree && git(wt.worktreePath, 'rev-parse', 'HEAD') === sha };
    t.diagnostic(JSON.stringify(state));
    assert.ok(result.code !== 0 && state.headPreserved && state.recorded !== 'removed');
  });
}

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

for (const existing of [true, false]) {
  test((existing ? 'C3 · 远端已有对应分支' : 'G1d · 远端没有对应分支') + '，全局撤回不能顺带上传本地提交', async t => {
    const box = sandbox(t);
    const { dir, stop } = box;
    const remote = join(dir, 'origin.git');
    const left = join(dir, 'left', 'commons');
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
    git(left, 'switch', '-c', 'draft');
    if (existing) git(left, 'push', '-u', 'origin', 'draft');
    const privateSha = commit(left, 'unpublished.txt', 'local only\n');
    const result = await a.cli('commons', 'revoke-tool', tool.name, tool.version, '--global',
      '--remote', 'origin', '--branch', 'draft', '--reason', 'retired');
    const propagation = result.data?.propagation;
    const publishedRefs = git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads');
    const remoteCommits = git(remote, 'rev-list', '--all').split('\n');
    const sent = remoteCommits.includes(privateSha);
    const enabled = A.getLocalPolicy().tools[tool.name].enabledVersion;
    t.diagnostic(JSON.stringify({ propagated: propagation?.propagated, branches: publishedRefs.split('\n'),
      unrelatedCommitPushed: sent, locallyEnabled: enabled }));
    assert.equal(enabled, null);
    assert.equal(sent, false, '全局撤回不应发布无关提交');
    if (!propagation?.propagated) assert.ok(propagation?.error || result.err);
    else assert.ok(git(remote, 'ls-tree', '-r', '--name-only', 'draft').includes('tools/_tombstones/'));
  });
}

test('C4 · 常驻上限为 1 时，切换工作目录后新会话若打开失败，应让其他会话接管名额', async t => {
  const a = await setup(t, { withGit: true, maxResidentProcesses: 1 });
  a.task('initial');
  await a.orch.dispatchTaskAttempt('initial', { prompt: 'first' });
  a.task('switch');
  const wt = await a.tree('switch');
  const open = a.mock.openSession.bind(a.mock);
  let attempted = 0;
  a.mock.openSession = (input, signal) => {
    if (input.cwd === wt.worktreePath) { attempted++; throw new Error('open unavailable in fixture'); }
    return open(input, signal);
  };
  const started = await a.orch.dispatchTaskAttempt('switch', { prompt: 'switch' }).catch(e => e);
  assert.ok(attempted > 0);
  assert.notEqual(started?.terminalEvent?.type, 'turn.completed');
  assert.equal(a.orch.scheduler.getStatusSnapshot(a.store).residentProcesses, 0);
  a.task('second', a.w2.agentId);
  const result = await a.orch.dispatchTaskAttempt('second', { prompt: 'second' });
  assert.equal(result.terminalEvent.type, 'turn.completed');
  assert.equal(a.orch.scheduler.getStatusSnapshot(a.store).residentProcesses, 1);
});
