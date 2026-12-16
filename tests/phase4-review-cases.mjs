// pnpm build && node --test --test-reporter=spec --test-timeout=20000 tests/phase4-review-cases.mjs
// 独立临时目录、本地 Git 测试仓库、SQLite、Unix Socket 和脚本适配器。无需外部远端或真实引擎。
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

async function setup(t, { onTurn = async () => {}, withGit = false, commons, box = sandbox(t) } = {}) {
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
    turns.push({ agent: ctx.hostSessionId.slice(2), cwd: currentDir.get(ctx.hostSessionId), prompt: ctx.prompt });
    await onTurn(ctx, a);
  } });
  const open = mock.openSession.bind(mock);
  mock.openSession = async (input, signal) => {
    const session = await open(input, signal);
    currentDir.set(input.hostSessionId, input.cwd);
    return session;
  };
  const config = parseAgoraConfig({ commons: { toolPromotionPolicy: 'auto-approve' } });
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
  const a = { root, clock, orch, store, chief, pm, w, w2, client, cli, task, tree, turns };
  return a;
}

function submit(a, worker, taskId, attemptId, versionRef) {
  return a.orch.submitArtifact(worker, 'submit-' + attemptId, {
    taskId, attemptId, kind: 'report', versionRef, checksPassed: true,
    ...(a.store.getSetting('formalReview:' + taskId) ? { reviewVerdict: 'accepted', evidence: 'Reviewed' } : {}),
  }).artifact;
}
function accept(a, artifactId) {
  return a.orch.reviewArtifact(a.pm, 'accept-' + artifactId, { artifactId, verdict: 'accepted' });
}

for (const warm of [false, true]) {
  test((warm ? 'W1' : 'C1') + ' · ' + (warm ? '复用已有会话' : '首次开会话') + '时执行目录与 Worktree 锁一致', async t => {
    const a = await setup(t, { withGit: true, onTurn: async (ctx, env) => {
      if (ctx.prompt !== 'edit') return;
      const target = env.store.getTask('edit').targetDir;
      assert.equal(env.orch.lockManager.inspect(target)?.taskId, 'edit');
      writeFileSync(join(env.turns.at(-1).cwd, 'draft.txt'), 'test change');
    } });
    if (warm) {
      a.task('warm');
      await a.orch.dispatchTaskAttempt('warm', { prompt: 'warm' });
    }
    a.task('edit');
    const wt = await a.tree('edit');
    const res = await a.orch.dispatchTaskAttempt('edit', { prompt: 'edit' });
    assert.equal(res.terminalEvent.type, 'turn.completed');
    assert.deepEqual({
      cwdMatches: a.turns.at(-1).cwd === wt.worktreePath, inRoot: existsSync(join(a.root, 'draft.txt')),
      inWorktree: existsSync(join(wt.worktreePath, 'draft.txt')),
    }, { cwdMatches: true, inRoot: false, inWorktree: true });
  });
}

for (const settle of [false, true]) {
  test((settle ? 'W2' : 'C2') + ' · ' + (settle ? 'Wave 已汇总成功' : 'Wave 尚未汇总') + '时合并，提交改变必须重新验收', async t => {
    const a = await setup(t, { withGit: true });
    a.task('work');
    const wt = await a.tree('work');
    const run = await a.orch.dispatchTaskAttempt('work', { prompt: 'work' });
    const sha = commit(wt.worktreePath, 'new.txt', 'content\n');
    const old = submit(a, a.w, 'work', run.attempt.attemptId, sha);
    accept(a, old.artifactId);
    if (settle) assert.equal((await a.client.runWave('wave', 'a')).exitCode, 0);
    a.clock.advance(10);
    const before = git(a.root, 'rev-parse', 'HEAD');
    const m = await a.cli('worktree', 'merge', wt.worktreeId, '--caller', a.pm.agentId);
    const after = git(a.root, 'rev-parse', 'HEAD');
    if (m.code !== 0) {
      assert.ok(settle && m.err.length > 0);
      assert.equal(after, before);
      return;
    }
    assert.equal(m.data.merged, true);
    assert.notEqual(after, before);
    assert.equal(after, m.data.mergedCommitSha);
    const summary = await a.client.getWaveSummary('wave', 'a');
    const fresh = a.store.listArtifacts('work').filter(r => r.versionRef === after && r.verdict === 'pending');
    t.diagnostic(JSON.stringify({ merged: m.data.merged, changed: after !== before, pending: fresh.length, wave: summary.status }));
    assert.deepEqual({ task: a.store.getTask('work').status, pending: fresh.length, success: summary.exitCode === 0 },
      { task: 'awaiting_review', pending: 1, success: false });
    accept(a, fresh[0].artifactId);
    assert.equal((await a.client.runWave('wave', 'a')).exitCode, 0);
    assert.equal(a.store.getArtifact(old.artifactId).verdict, 'accepted');
  });
}

test('W3 · 普通 cleanup 不应直接丢弃未提交的工作成果', async t => {
  const a = await setup(t, { withGit: true });
  a.task('edit');
  const wt = await a.tree('edit');
  const draft = join(wt.worktreePath, 'draft.txt');
  writeFileSync(draft, 'only copy');
  const res = await a.cli('worktree', 'cleanup', wt.worktreeId, '--caller', a.pm.agentId);
  t.diagnostic(JSON.stringify({ code: res.code, status: a.store.getWorktreeRecord(wt.worktreeId).status,
    draftExists: existsSync(draft), taskDirStillBound: a.store.getTask('edit').targetDir === wt.worktreePath }));
  assert.ok(existsSync(draft) && res.code !== 0);
});

async function completeTurn(ctx, a) {
  if (ctx.prompt.includes('REVIEW_ARTIFACT')) {
    const id = /artifactId=(\S+)/.exec(ctx.prompt)[1];
    const reviewer = a.store.getPrincipal(ctx.hostSessionId.slice(2));
    assert.notEqual(reviewer.agentId, a.store.getTask(a.store.getArtifact(id).taskId).assignee);
    a.orch.reviewArtifact(reviewer, 'accept-' + id, { artifactId: id, verdict: 'accepted' });
    return;
  }
  const agent = a.store.getPrincipal(ctx.hostSessionId.slice(2));
  const active = a.orch.getActiveExecutionContextForAgent(agent.agentId);
  if (active) submit(a, agent, active.taskId, active.attemptId, 'out-' + active.taskId);
}
async function preset(a, kind, ...args) {
  const res = await a.cli('/' + kind, '--project', 'p', '--wave', 'wave', '--goal', 'demo', '--caller', a.pm.agentId, ...args);
  assert.equal(res.code, 0, res.err);
  return res.data;
}
for (const kind of ['review', 'compare']) {
  test((kind === 'review' ? 'C3' : 'C4') + ' · /' + kind + ' 经 CLI 建立任务并由 wave.run 执行至验收', async t => {
    const a = await setup(t, { onTurn: completeTurn, withGit: true });
    const args = kind === 'review' ? ['--author', 'p/w', '--reviewer', 'p/w2'] : ['--workers', 'p/w,p/w2', '--worktrees'];
    const result = await preset(a, kind, ...args);
    const run = await a.cli('run', '--wave', 'wave');
    t.diagnostic(JSON.stringify({ status: run.data?.status, starts: a.turns.map(x => x.agent) }));
    assert.equal(run.code, 0, run.err);
    assert.equal(run.data.status, 'succeeded');
    assert.ok(result.createdTasks.every(task => a.store.getTask(task.taskId).status === 'succeeded'));
  });
}

test('A1 · /plan-exec 仅剩人工审批时应返回 awaiting_human，批准后只执行一次', async t => {
  const a = await setup(t, { onTurn: completeTurn });
  const res = await preset(a, 'plan-exec', '--planner', 'p/w', '--executor', 'p/w2', '--approve-plan');
  const [plan, work] = res.createdTasks;
  const first = await a.cli('run', '--wave', 'wave');
  assert.equal(a.store.getTask(plan.taskId).status, 'succeeded');
  assert.equal(a.store.getTask(work.taskId).status, 'waiting_dependency');
  assert.equal(a.store.getApproval(res.approvalId).decisionState, 'pending');
  assert.equal(a.store.listAttempts(work.taskId).length, 0);
  await a.client.decideApproval({ approvalId: res.approvalId, decision: 'allow_once' });
  const end = await a.cli('run', '--wave', 'wave');
  assert.equal(end.code, 0, end.err);
  assert.equal(a.store.listAttempts(work.taskId).length, 1);
  t.diagnostic(JSON.stringify({ waiting: first.data.reason, approved: end.data.status }));
  assert.deepEqual([first.code, first.data.status], [2, 'awaiting_human']);
});

test('C5 · /plan-exec 人工拒绝后执行者不启动', async t => {
  const a = await setup(t, { onTurn: completeTurn });
  const res = await preset(a, 'plan-exec', '--executor', 'p/w2', '--approve-plan');
  const [plan, work] = res.createdTasks;
  const first = await a.cli('run', '--wave', 'wave');
  assert.equal(a.store.getTask(plan.taskId).status, 'succeeded');
  await a.client.decideApproval({ approvalId: res.approvalId, decision: 'deny' });
  const end = await a.cli('run', '--wave', 'wave');
  t.diagnostic(JSON.stringify({ first: first.data?.status, end: end.data?.status, state: a.store.getTask(work.taskId).status }));
  assert.equal(a.store.listAttempts(work.taskId).length, 0);
  assert.notEqual(end.code, 0);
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

test('G1 · A 从 CLI 全局撤回，B 用产品 sync 同步后不再分配已撤回版本', async t => {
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
  const revoked = await a.cli('commons', 'revoke-tool', tool.name, tool.version, '--global', '--reason', 'retired');
  assert.equal(revoked.code, 0, revoked.err);
  assert.equal(A.getLocalPolicy().tools[tool.name].enabledVersion, null);
  assert.equal(revoked.data.scope, 'global');
  const sync = await b.cli('commons', 'sync', '--remote', 'origin', '--branch', 'main');
  assert.equal(sync.code, 0, sync.err);
  assert.equal(sync.data.gitSynced, true);
  const state = () => B.getLocalPolicy().tools[tool.name].enabledVersion;
  const after = state();
  const unchanged = sync.data.previousHead === sync.data.currentHead;
  const invoke = () => b.orch.toolService.run(b.w, { ...tool, input: {} });
  const call = await invoke().then(result => result.ok ? 'ran' : 'failed', error => error.code);
  t.diagnostic(JSON.stringify({ after, unchanged, call, uncommitted: git(left, 'status', '--porcelain') }));
  if (after) {
    // 对照：模拟现有集成用例中的额外手工提交，确认 B 的拉取和撤回应用本身有效。
    git(left, 'add', '-A');
    git(left, 'commit', '-m', 'manually relay tombstone');
    git(left, 'push', 'origin', 'main');
    await B.sync({ remote: 'origin', branch: 'main' });
    assert.equal(state(), null);
    await assert.rejects(invoke(), err => err.code === 'TOOL_VERSION_REVOKED');
  }
  assert.deepEqual({ after, call }, { after: null, call: 'TOOL_VERSION_REVOKED' });
});

test('I1 · 文件名与版本相同、源码不同，重用注册命令应报幂等冲突', async t => {
  const a = await setup(t);
  const register = code => a.orch.toolService.registerL1(a.w, 'same', { ...registration(code), runSelfTest: false });
  const first = await register();
  assert.equal(first.candidate.status, 'registered');
  assert.ok((await register()).replayed);
  const different = registration();
  different.manifest.summary = 'Another summary';
  await assert.rejects(a.orch.toolService.registerL1(a.w, 'same', { ...different, runSelfTest: false }),
    err => err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(register('process.stdout.write(JSON.stringify({ count: 5 }));'),
    err => err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT');
});

test('I2 · Skill 名称和版本相同但等长正文发生变化，重用命令应报幂等冲突', async t => {
  const a = await setup(t);
  const register = skillMarkdown => a.orch.toolService.registerSkillL1(a.w, 'same-skill', {
    manifest: { name: 'review-guide', version: '1.0.0', summary: 'Guide', entry: 'SKILL.md' }, skillMarkdown,
  });
  register('# Note A\n');
  assert.ok(register('# Note A\n').replayed);
  assert.throws(() => register('# Note B\n'), err => err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT');
});

test('I3 · 同一合并命令改变同一文件的冲突解决内容，应拒绝重放', async t => {
  const a = await setup(t, { withGit: true });
  a.task('branch');
  const wt = await a.tree('branch');
  commit(wt.worktreePath, 'base.txt', 'branch\n');
  commit(a.root, 'base.txt', 'main\n');
  const resolve = body => a.client.mergeWorktree({ callerAgentId: a.pm.agentId, commandId: 'merge',
    worktreeId: wt.worktreeId, resolvedFiles: { 'base.txt': body } });
  assert.equal((await resolve('choice A\n')).merged, true);
  assert.equal(readFileSync(join(a.root, 'base.txt'), 'utf8'), 'choice A\n');
  assert.equal((await resolve('choice A\n')).replayed, true);
  await assert.rejects(resolve('choice B\n'), err => err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT');
});

test('Compare CLI forwards any/count quorum and rejects impossible thresholds before creating tasks', async t => {
  const a = await setup(t, { onTurn: completeTurn });
  const result = await preset(a, 'compare', '--workers', 'p/w,p/w2', '--quorum', 'any');
  assert.deepEqual(result.waitGroup.quorum, { mode: 'any', threshold: 1 });
  const count = await preset(a, 'compare', '--workers', 'p/w,p/w2', '--quorum', 'count', '--threshold', '2');
  assert.deepEqual(count.waitGroup.quorum, { mode: 'count', threshold: 2 });
  const n = a.store.listTasks().length;
  const bad = await a.cli('/compare', '--wave', 'wave', '--project', 'p', '--goal', 'invalid',
    '--caller', a.pm.agentId, '--workers', 'p/w,p/w2', '--quorum', 'count', '--threshold', '3');
  assert.notEqual(bad.code, 0);
  assert.equal(a.store.listTasks().length, n);
});
