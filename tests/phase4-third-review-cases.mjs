// pnpm build && node --test --test-reporter=spec --test-timeout=20000 tests/phase4-third-review-cases.mjs
// 沿用前两轮的隔离测试方式。所有 Git 操作只针对本文件创建的临时仓库和本地裸仓库。
// 不访问项目远端，不需要真实引擎。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgoraOrchestrator, ManualClock } from '../packages/core/dist/index.js';
import { ScriptedMockAdapter } from '../packages/adapters/dist/testing/index.js';
import { parseAgoraConfig } from '../packages/protocol/dist/index.js';
import { AgoraDaemonServer, AgoraDaemonClient } from '../packages/daemon/dist/index.js';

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

async function setup(t, { onTurn = async () => {}, withGit = false, box = sandbox(t), maxResidentProcesses = 10 } = {}) {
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
  const config = parseAgoraConfig({ runtime: { maxResidentProcesses } });
  const orch = new AgoraOrchestrator({ workspaceId: 'a', dbPath: join(dir, 'state.sqlite'),
    worktreeBaseDir: join(dir, 'vault'), config, clock, providers: { [engineKind]: mock },
    });
  stop.push(() => orch.shutdown());
  const chief = { workspaceId: 'a', agentId: 'chief', role: 'chief', projectId: null, generation: 1,
    allowedScopes: ['root', 'council'], fileScope: { projectRoots: [dir], writableRoots: [],
      sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
  orch.registerAgent(chief, { engineKind });
  const daemon = new AgoraDaemonServer({ socketPath, });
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
  store.createWave({ waveId: 'wave', goal: 'review' });
  const task = (taskId, assignee = w.agentId) => store.createTask({
    taskId, waveId: 'wave', projectId: 'p', assignee, title: taskId, acceptanceCriteria: 'ok',
  });
  const tree = taskId => orch.worktreeManager.createWorktree(pm, 'create-' + taskId, {
    taskId, agentId: store.getTask(taskId).assignee, projectId: 'p',
  }).worktree;
  async function operate(action, worktreeId) {
    try {
      const data = await orch.worktreeManager[action](pm, action + '-' + crypto.randomUUID(), { worktreeId });
      return { code: 0, data };
    } catch (error) { return { code: 1, err: error.message }; }
  }
  const a = { root, clock, orch, store, chief, pm, w, w2, mock, client, operate, task, tree, turns };
  return a;
}

async function firstMerge(t) {
  const a=await setup(t,{withGit:true});
  a.task('work');
  const wt=await a.tree('work');
  const approved=commit(wt.worktreePath,'answer.txt','draft\n');
  a.store.setSetting('autoTree:work',{id:wt.worktreeId,approved,branch:git(a.root,'symbolic-ref','HEAD')});
  const merged=await a.orch.worktreeManager.mergeWorktree(a.pm,'merge',{worktreeId:wt.worktreeId,approvedSha:approved});
  assert.equal(merged.merged,true);
  assert.equal(a.orch.parallel.state('work').verify,merged.mergedCommitSha);
  assert.notEqual(a.orch.waveTracker.evaluateWaveSummary('wave').status,'succeeded');
  return {a,wt,merged};
}
async function prepareRework(t,detached) {
  const {a,wt,merged}=await firstMerge(t);
  if(detached) git(wt.worktreePath,'switch','--detach');
  const sha=commit(wt.worktreePath,'answer.txt','revised');
  const result=await a.operate('mergeWorktree',wt.worktreeId);
  assert.notEqual(result.code,0);
  assert.equal(git(a.root,'rev-parse','HEAD'),merged.mergedCommitSha);
  return {a,wt,sha};
}
for(const detached of [false,true]) {
  test((detached ? 'W3c · 游离 HEAD' : 'C2 · 保留原分支') + '，普通清理须保留未合入的返工', async t => {
    const { a, wt, sha } = await prepareRework(t, detached);
    const result = await a.operate('cleanupWorktree', wt.worktreeId);
    const tree = existsSync(wt.worktreePath);
    const state = { code: result.code, tree, recorded: a.store.getWorktreeRecord(wt.worktreeId).status,
      headPreserved: tree && git(wt.worktreePath, 'rev-parse', 'HEAD') === sha };
    t.diagnostic(JSON.stringify(state));
    assert.ok(result.code !== 0 && state.headPreserved && state.recorded !== 'removed');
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
