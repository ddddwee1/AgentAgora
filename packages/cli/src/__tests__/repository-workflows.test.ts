import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, GlobalDirectoryLockCoordinator, openWorkspace, UserWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(workspaceId = 'demo') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/cli', 'packages/core', 'tests']) mkdirSync(join(root, d), { recursive: true });
  file('agora.config.yaml', [
    'projects:', '  core:', '    rootDir: .', '    focusPaths: [packages/core]',
    '  cli:', '    rootDir: .', '    focusPaths: [packages/cli]', '    workers:', '      a: { adapter: codex-app-server }',
  ].join('\n'));
  file('package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node tests/check.mjs' } }));
  file('pnpm-workspace.yaml', 'packages: ["packages/*"]\n');
  file('packages/core/package.json', '{"name":"@demo/core","version":"1.0.0"}');
  file('packages/cli/package.json', '{"name":"@demo/cli","dependencies":{"@demo/core":"workspace:*"}}');
  file('tests/check.mjs', "import { existsSync } from 'node:fs'; if (!existsSync('packages/cli/node_modules/@demo/core')) process.exit(1);");
  file('.gitignore', 'node_modules/\ndist/\n');
  git(root, 'init', '-b', 'dev');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'initial');
  const turns = vi.fn<ScriptedTurnHandler>(async () => {});
  const mock = new ScriptedMockAdapter({ onTurn: turns });
  const opens = vi.spyOn(mock, 'openSession');
  const open = () => openWorkspace({ workspaceId, dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  let org = open();
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const auth = new AgentTokenAuthority('repository-workflow-fixture');
  const handoff = (id: string, args: Record<string, unknown>) =>
    new RoleScopedMcpRouter(org, auth).callTool(auth.issue(org.store.getPrincipal(id)!), 'agora_handoff', args);
  const wave = () => org.store.createWave({ goal: 'two independent changes' });
  function task(waveId: string, id: string, readOnly = false, delivery?: 'auto' | 'required') {
    const projectId = id.split('/')[0]!;
    return org.store.createTask({ projectId, waveId, delivery, assignee: id, title: 'test ' + id, readOnly,
      acceptor: id.endsWith('/pm') ? 'chief' : projectId + '/pm', acceptanceCriteria: 'checked' });
  }
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  return { root, dir, file, turns, opens, opened, wave, task, handoff, get org() { return org; },
    async restart() { await org.shutdown(); org = open(); } };
}

describe('repository-aware workspaces', () => {
  it('reports package edges and independent Git roots, persists ownership and rejects escaped focus paths', async () => {
    const a = fixture();
    mkdirSync(join(a.root, 'other'));
    git(join(a.root, 'other'), 'init');
    symlinkSync(a.dir, join(a.root, 'outside'));
    const { team, store } = a.org;
    const chief = store.getPrincipal('chief')!;
    const info = team.inspect();
    expect(info.repositories.map(r => r.rootDir)).toEqual(['.', 'other']);
    expect(info.repositories[0]).toMatchObject({ monorepo: true, pnpm: true, git: true });
    expect(info.repositories[0]?.modules.find(m => m.path === 'packages/cli')?.dependsOn).toEqual(['@demo/core']);
    for (const focus of ['../dir', 'outside', 'other', '/absolute', '.git']) {
      expect(() => team.configure(chief, 'bad', JSON.stringify({ projects: { core: { focusPaths: [focus] } } }), true)).toThrow();
    }
    const preview = team.configure(chief, 'preview', 'projects: { core: { focusPaths: [packages/core, tests] } }', true);
    expect(preview.yaml).toContain('focusPaths');
    expect(team.routing().find(p => p.projectId === 'core')?.focusPaths).toEqual(['packages/core']);
    team.applyPreview(chief, 'apply');
    await a.restart();
    expect(a.org.team.routing().find(p => p.projectId === 'core')?.focusPaths).toEqual(['packages/core', 'tests']);
  });

  it('locks ancestors and descendants including aliases, wakes on the last conflicting release', async () => {
    const a = fixture();
    const { lockManager: locks } = a.org;
    const acquire = (targetDir: string) => locks.acquire({ targetDir, intentId: targetDir, taskId: 't', attemptId: 'a', holderAgentId: 'a' });
    const parent = join(a.root, 'packages');
    const one = join(parent, 'core');
    const two = join(parent, 'cli');
    symlinkSync(parent, join(a.dir, 'alias'));
    for (const global of [false, true]) {
      if (global) locks.attachGlobalCoordinator(new GlobalDirectoryLockCoordinator());
      const x = acquire(one), y = acquire(two);
      expect(() => acquire(parent)).toThrow();
      expect(() => acquire(join(a.dir, 'alias/core/new'))).toThrow();
      const woke = vi.fn();
      const promise = locks.waitForUnlock(parent, 'b', 'b').then(woke);
      locks.release(one, x.writeGeneration);
      await Promise.resolve();
      expect(woke).not.toHaveBeenCalled();
      locks.release(two, y.writeGeneration);
      await promise;
      const z = acquire(parent);
      expect(() => acquire(one)).toThrow();
      expect(locks.inspect(join(a.root, 'packages-2'))).toBeNull();
      locks.release(parent, z.writeGeneration);
    }
  });

  it('uses the full repository directly for a single writer and reopens read-only sessions without locks', async () => {
    const a = fixture();
    const user = new UserWorkspace(a.org);
    const seen: Array<[string, number]> = [];
    a.turns.mockImplementation(async ctx => {
      const id = ctx.hostSessionId.split(':')[1]!;
      if (ctx.prompt.startsWith('[TASK')) {
        seen.push([a.opened(id).permissionMode, a.org.store.listDirectoryLocks().length]);
        if (seen.length === 1) a.file('packages/cli/shared.txt', 'related change');
        a.handoff(id, { action: 'submit_artifact', kind: 'report', versionRef: 'one', checksPassed: true });
      } else a.handoff(id, { action: 'review_artifact', artifactId: /artifactId=(\S+)/.exec(ctx.prompt)![1], verdict: 'accepted' });
    });
    for (const readOnly of [false, true, false]) {
      await user.submit('user:test', 'run-' + seen.length, { mode: 'run', projectId: 'core', text: 'Inspect', readOnly, review:'required' });
    }
    expect(seen).toEqual([['yolo', 1], ['plan', 0], ['yolo', 1]]);
    expect(a.org.store.listWorktreeRecords()).toEqual([]);
    expect(a.opened('core/pm').cwd).toBe(a.root);
    expect(a.turns.mock.calls[0]![0].prompt).toContain('packages/core');
    expect(a.turns.mock.calls[1]![0].prompt).toContain('packages/cli/shared.txt');
    expect(a.turns.mock.calls[1]![0].prompt).toContain('cli/pm');
  });

  it.each([
    ['cli/a', false, 'auto', 3], ['cli/pm', true, 'auto', 2], ['cli/a', false, 'required', 8],
  ] as const)('runs a PM and %s concurrently, host checks %s, %s review in %d turns', async (partner, trusted, delivery, count) => {
    const a = fixture();
    execFileSync('pnpm', ['install', '--ignore-scripts', '--offline', '--lockfile-only'], { cwd: a.root, stdio: 'pipe' });
    git(a.root, 'add', 'pnpm-lock.yaml');
    git(a.root, 'commit', '-m', 'lock dependencies');
    const { waveId } = a.wave();
    if (trusted) {
      a.org.store.setSetting('local.trust','trusted');
      a.org.store.setSetting('local.checks', allowedChecks(a.root));
    }
    a.org.parallel.isolate(a.task(waveId, 'core/pm', false, delivery));
    a.org.parallel.isolate(a.task(waveId, partner, false, delivery));
    const roots = new Set<string>();
    const verified = new Set<string>();
    let concurrent = 0;
    const errors: string[] = [];
    a.turns.mockImplementation(async ctx => {
      const id = ctx.hostSessionId.split(':')[1]!;
      try {
        if (ctx.prompt.startsWith('[TASK')) {
          const { cwd, principal } = a.opened(id);
          expect(cwd).not.toBe(a.root);
          expect(principal.fileScope.writableRoots).toEqual([cwd]);
          expect(principal.fileScope.projectRoots).toEqual([cwd]);
          const verify = ctx.prompt.includes('[VERIFY_MERGE]');
          if (verify) {
            execFileSync('pnpm', ['run', 'test'], { cwd, stdio: 'pipe' });
            verified.add(git(cwd, 'rev-parse', 'HEAD'));
          } else {
            roots.add(cwd);
            await delay(35);
            concurrent = Math.max(concurrent, a.org.store.listDirectoryLocks().length);
            const path = id === 'core/pm' ? 'tests/core.txt' : 'packages/cli/about.txt';
            writeFileSync(join(cwd, path), id);
            a.org.commitCurrentTask(principal, [path], 'Deliver ' + id);
          }
          a.handoff(id, { action: 'submit_artifact', kind: 'git_commit', versionRef: git(cwd, 'rev-parse', 'HEAD'),
            checksPassed: true, evidence: verify ? 'pnpm run test passed' : 'changed files' });
        } else {
          a.handoff(id, { action: 'review_artifact', artifactId: /artifactId=(\S+)/.exec(ctx.prompt)![1], verdict: 'accepted' });
        }
      } catch (e) { errors.push(String(e)); throw e; }
    });
    const summary = await a.org.runWave(waveId, { maxTicks: 25 });
    const tasks = a.org.store.listTasks({ waveId });
    expect(errors).toEqual([]);
    expect(tasks.map(t => a.org.parallel.state(t.taskId)?.issue)).toEqual([undefined, undefined]);
    expect(summary.status).toBe('succeeded');
    expect(concurrent).toBe(2);
    expect(roots.size).toBe(2);
    const version = git(a.root, 'rev-parse', 'HEAD');
    expect(a.turns).toHaveBeenCalledTimes(count);
    expect([...verified]).toEqual(trusted ? [] : [version]);
    expect(readFileSync(join(a.root, 'tests/core.txt'), 'utf8')).toBe('core/pm');
    expect(readFileSync(join(a.root, 'packages/cli/about.txt'), 'utf8')).toBe(partner);
    for (const task of tasks) {
      const artifacts = a.org.store.listArtifacts(task.taskId);
      expect(artifacts.at(-1)).toMatchObject({ verdict: delivery === 'required' ? 'accepted' : 'delivered', versionRef: version, checksPassed: true });
      expect(artifacts.length).toBeGreaterThanOrEqual(2);
    }
    expect(a.org.store.listArtifacts(tasks[0]!.taskId)[0]?.evidence).toContain('tests/core.txt');
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
    expect(a.org.store.listWorktreeRecords().every(w => w.status === 'removed')).toBe(true);
    expect(git(a.root, 'worktree', 'list', '--porcelain').split('worktree ')).toHaveLength(2);
  });

  it('retains dirty user checkouts, restores prepared tasks, and stops at merge conflicts', async () => {
    const a = fixture();
    const wave = a.wave();
    const first = a.task(wave.waveId, 'cli/pm');
    const second = a.task(wave.waveId, 'core/pm');
    a.file('notes', 'local work');
    expect(() => a.org.parallel.isolate(first)).toThrow();
    expect(a.org.store.listWorktreeRecords()).toHaveLength(0);
    git(a.root, 'add', 'notes');
    git(a.root, 'commit', '-m', 'preserve notes');
    for (const t of [first,second]) a.org.parallel.isolate(t);
    await a.org.parallel.advance(wave);
    const initial = a.org.store.listWorktreeRecords().map(w => w.worktreeId);
    expect(initial).toHaveLength(2);
    await a.restart();
    await a.org.parallel.advance(wave);
    expect(a.org.store.listWorktreeRecords().map(w => w.worktreeId)).toEqual(initial);
    for (const task of [first, second]) {
      const cwd = a.org.store.getTask(task.taskId)!.targetDir!;
      writeFileSync(join(cwd, 'shared'), task.assignee);
      git(cwd, 'add', 'shared');
      git(cwd, 'commit', '-m', 'independent change');
      const data = a.org.parallel.state(task.taskId)!;
      a.org.store.setSetting('autoTree:' + task.taskId, { ...data, approved: git(cwd, 'rev-parse', 'HEAD') });
      a.org.store.updateTask(task.taskId, { status: 'pending' });
    }
    await a.org.parallel.advance(wave);
    expect(a.org.store.getTask(second.taskId)?.status).toBe('paused');
    expect(a.org.parallel.state(second.taskId)?.issue).toContain('shared');
    expect(readFileSync(join(a.root, 'notes'), 'utf8')).toBe('local work');
    expect(readFileSync(join(a.root, 'shared'), 'utf8')).toBe(first.assignee);
    expect(git(a.root, 'status', '--porcelain')).toBe('');
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
  });
  it('keeps comparison candidates separate from automatic integrations', async () => {
    const a = fixture();
    const pm = a.org.store.getPrincipal('cli/pm')!;
    a.org.topologyManager.createWorker(pm, 'add', { agentId: 'cli/b' });
    const wave = a.wave();
    a.org.presetService.launch(pm, 'compare', { kind: 'compare', projectId: 'cli', waveId: wave.waveId,
      workerIds: ['cli/a', 'cli/b'], goal: 'pick one solution', useWorktrees: true });
    await a.org.parallel.advance(wave);
    const records = a.org.store.listWorktreeRecords();
    expect(records).toHaveLength(2);
    for (const wt of records) expect(a.org.parallel.state(wt.taskId)).toBeUndefined();
    const other = a.task(wave.waveId, 'cli/a');
    a.org.store.updateTaskTargetDir(other.taskId, records[0]!.worktreePath);
    await expect(a.org.dispatchTaskAttempt(other.taskId, { prompt: 'wrong checkout' })).rejects.toThrow();
  });

  it('does not unlock an overlapping tree belonging to a different workspace', () => {
    const a = fixture();
    const b = fixture('second');
    const coordinator = new GlobalDirectoryLockCoordinator();
    a.org.lockManager.attachGlobalCoordinator(coordinator);
    b.org.lockManager.attachGlobalCoordinator(coordinator);
    const acquire = (org: typeof a.org, targetDir: string) => org.lockManager.acquire({
      targetDir, taskId: 't', attemptId: 'a', intentId: targetDir, holderAgentId: 'cli/pm',
    });
    const cli = join(a.root, 'packages/cli');
    const core = join(a.root, 'packages/core');
    const lock = acquire(a.org, cli);
    acquire(b.org, core);
    a.org.lockManager.markReconciliationProtected(cli, lock.writeGeneration);
    expect(b.org.lockManager.inspect(a.root)?.status).toBe('reconciliation_protected');
    expect(() => acquire(b.org, a.root)).toThrow();
    expect(b.org.lockManager.release(cli, lock.writeGeneration)).toBe(false);
    expect(b.org.lockManager.inspect(cli)?.status).toBe('reconciliation_protected');
  });

  it('never launches a writer when the dependency lock is inconsistent', async () => {
    const a = fixture();
    a.file('pnpm-lock.yaml', 'lockfileVersion: junk');
    git(a.root, 'add', 'pnpm-lock.yaml');
    git(a.root, 'commit', '-m', 'bad lock');
    const wave = a.wave();
    a.org.parallel.isolate(a.task(wave.waveId, 'cli/pm'));
    a.org.parallel.isolate(a.task(wave.waveId, 'core/pm'));
    const result = await a.org.runWave(wave.waveId);
    expect(result.status).toBe('paused');
    expect(a.turns).not.toHaveBeenCalled();
    expect(a.org.buildWorkspaceSnapshot().tasks.every(t => t.worktree?.issue?.includes('依赖准备失败'))).toBe(true);
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
  });
  it('holds a failed integration, rolls back premature acceptance and preserves the reviewed commits on cancel', async () => {
    const a = fixture();
    const wave = a.wave();
    const task = a.task(wave.waveId, 'core/pm');
    const other = a.task(wave.waveId, 'cli/pm');
    for (const t of [task,other]) a.org.parallel.isolate(t);
    await a.org.parallel.advance(wave);
    a.org.cancelTask('user:test', 'stop-other', other.taskId);
    const { store } = a.org;
    const dir = store.getTask(task.taskId)!.targetDir!;
    writeFileSync(join(dir, 'pending.txt'), 'candidate');
    git(dir, 'add', 'pending.txt');
    git(dir, 'commit', '-m', 'candidate');
    const version = git(dir, 'rev-parse', 'HEAD');
    const pm = store.getPrincipal(task.assignee)!;
    const chief = store.getPrincipal('chief')!;
    const attempt = await a.org.dispatchTaskAttempt(task.taskId, { prompt: 'deliver' });
    const payload = { taskId: task.taskId, attemptId: attempt.attempt.attemptId, versionRef: version,
      kind: 'git_commit' as const, checksPassed: true };
    expect(() => a.org.submitArtifact(pm, 'stale', { ...payload, versionRef: 'old' })).toThrow();
    const { artifact } = a.org.submitArtifact(pm, 'first', payload);
    expect(a.org.reviewArtifact(chief, 'accept-branch', { artifactId: artifact.artifactId, verdict: 'accepted' }).taskStatus).toBe('pending');
    await a.restart();
    await a.org.parallel.advance(wave);
    const integrated = git(a.root, 'rev-parse', 'HEAD');
    expect(integrated).not.toEqual(version);
    const verify = await a.org.dispatchTaskAttempt(task.taskId, { prompt: 'check' });
    const check = { ...payload, versionRef: integrated, attemptId: verify.attempt.attemptId };
    expect(() => a.org.submitArtifact(pm, 'missing', check)).toThrow();
    const failed = a.org.submitArtifact(pm, 'failed', { ...check, evidence: 'pnpm test failed', checksPassed: false }).artifact;
    expect(() => a.org.reviewArtifact(chief, 'bad-verdict', { artifactId: failed.artifactId, verdict: 'accepted' })).toThrow();
    expect(a.org.store.getArtifact(failed.artifactId)?.verdict).toBe('pending');
    a.org.reviewArtifact(chief, 'reject', { artifactId: failed.artifactId, verdict: 'rejected' });
    expect(a.org.store.getTask(task.taskId)?.status).toBe('ready');
    a.org.cancelWave('user:test', 'stop-all', wave.waveId);
    expect((await a.org.runWave(wave.waveId)).status).toBe('cancelled');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(integrated);
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
  });
});

it('retains usage for long-running work without rejecting subsequent turns', async () => {
  const a = fixture();
  const { waveId } = a.wave();
  a.org.store.updateWave(waveId, { totalTurnsUsed: 600, activeDurationMs: 48 * 3600000 });
  expect(a.org.waveTracker.recordTurnStarted(waveId)).toBe(601);
  await a.restart();
  expect(a.org.store.getWave(waveId)).toMatchObject({ totalTurnsUsed: 601, activeDurationMs: 48 * 3600000 });
});

it('lets one reviewer review multiple ready artifacts in one call without copying the verdict', async () => {
  const a = fixture();
  const { waveId } = a.wave();
  const tasks = [a.task(waveId, 'core/pm', true), a.task(waveId, 'cli/pm', true)];
  for (const task of tasks) {
    const { attempt } = await a.org.dispatchTaskAttempt(task.taskId, { prompt: 'Inspect' });
    a.org.submitArtifact(a.org.store.getPrincipal(task.assignee)!, task.taskId, { taskId: task.taskId,
      attemptId: attempt.attemptId, kind: 'report', versionRef: task.taskId, checksPassed: true });
  }
  a.turns.mockClear();
  a.turns.mockImplementation(async ({ prompt }) => {
    const ids = [...prompt.matchAll(/artifactId=(\S+)/g)];
    for (const [, artifactId] of ids) a.handoff('chief', { action: 'review_artifact', artifactId, verdict: 'accepted' });
  });
  expect((await a.org.runWave(waveId)).status).toBe('succeeded');
  expect(a.turns).toHaveBeenCalledTimes(1);
  expect(a.org.store.listArtifacts().map(a => a.verdict)).toEqual(['accepted', 'accepted']);
});

it.each(['compare', 'plan-exec'] as const)('uses ordinary tasks and final replies for /%s', async kind => {
  const a = fixture();
  const pm = a.org.store.getPrincipal('cli/pm')!;
  a.org.topologyManager.createWorker(pm, 'add', { agentId: 'cli/b' });
  const { waveId } = a.wave();
  const options = kind === 'compare' ? {kind, workerIds:['cli/a','cli/b']} : {kind, executorWorkerId:'cli/a'};
  a.org.presetService.launch(pm, 'request', {projectId:'cli', waveId, goal:'choose solution', ...options});
  const prompts: string[] = [];
  a.turns.mockImplementation(async c => {
    prompts.push(c.prompt);
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId,
      timestamp:Date.now(), finalText:'proposal for ' + c.hostSessionId});
  });
  const summary = await a.org.runWave(waveId, {maxTicks:12});
  expect(summary.status).toBe('succeeded');
  expect(prompts).toHaveLength(kind === 'compare' ? 3 : 2);
  expect(prompts.at(-1)).toContain('proposal for');
  expect(a.org.store.listArtifacts().every(a => a.verdict === 'delivered')).toBe(true);
  expect(a.org.store.listWorktreeRecords()).toHaveLength(0);
});

it.each(['repair', 'cancel', 'branch'] as const)('protects the shared integration result on %s', async scenario => {
  const a = fixture();
  const { waveId } = a.wave();
  const started = join(a.dir, 'check-started');
  const done = join(a.dir, 'check-done');
  a.file('tests/check.mjs', [
    "import {existsSync, appendFileSync} from 'node:fs';",
    "import {setTimeout as delay} from 'node:timers/promises';",
    'appendFileSync(' + JSON.stringify(started) + ', "x");',
    scenario === 'repair' ? "if (!existsSync('repair.txt')) process.exit(1);" :
      'while (!existsSync(' + JSON.stringify(done) + ')) await delay(25);',
  ].join('\n'));
  git(a.root, 'add', 'tests/check.mjs');
  git(a.root, 'commit', '-m', 'check merged checkout');
  a.org.store.setSetting('local.trust', 'trusted');
  a.org.store.setSetting('local.checks', allowedChecks(a.root));
  for (const id of ['core/pm','cli/a']) a.org.parallel.isolate(a.task(waveId, id, false, 'auto'));
  const prompts: string[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    prompts.push(c.prompt);
    const {cwd, principal} = a.opened(id);
    const path = c.prompt.includes('previousReview=') ? 'repair.txt' : id.replace('/', '-') + '.txt';
    writeFileSync(join(cwd, path), 'changed');
    a.org.commitCurrentTask(principal, [path], 'save ' + path);
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId, timestamp:Date.now(), finalText:'done'});
  });
  const work = a.org.runWave(waveId, {maxTicks:15});
  if (scenario !== 'repair') {
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), {timeout:10000});
      if (scenario === 'cancel') a.org.cancelWave('user:test','cancel-integration',waveId);
      else git(a.root, 'switch', '-c', 'changed');
    } finally { writeFileSync(done,'end'); }
  }
  const summary = await work;
  const tasks = a.org.store.listTasks({waveId});
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  if (scenario === 'repair') {
    expect(summary.status).toBe('succeeded');
    expect(prompts).toHaveLength(3);
    expect(readFileSync(started,'utf8')).toBe('xx');
    expect(readFileSync(join(a.root,'repair.txt'),'utf8')).toBe('changed');
    for (const t of tasks) expect(a.org.store.listArtifacts(t.taskId).at(-1)).toMatchObject({
      versionRef:git(a.root,'rev-parse','HEAD'), checksPassed:true, verdict:'delivered', verdictBy:null,
    });
  } else {
    expect(prompts).toHaveLength(2);
    expect(summary.status).toBe(scenario === 'cancel' ? 'cancelled' : 'paused');
    expect(tasks.every(t => t.status !== 'succeeded')).toBe(true);
    expect(a.org.store.listWorktreeRecords().every(w => w.status !== 'removed')).toBe(true);
  }
});

it('uses the shared checkout and serializes overlapping writers by default', async () => {
  const a = fixture();
  const {waveId} = a.wave();
  for (const who of ['core/pm','cli/a']) a.task(waveId,who,false,'auto');
  let active = 0, peak = 0;
  const dirs: string[] = [];
  a.turns.mockImplementation(async c => {
    dirs.push(a.opened(c.hostSessionId.split(':')[1]!).cwd);
    peak = Math.max(++active,peak);
    await delay(15);
    active--;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  expect((await a.org.runWave(waveId)).status).toBe('succeeded');
  expect(peak).toBe(1);
  expect(dirs).toEqual([a.root,a.root]);
  expect(a.org.store.listWorktreeRecords()).toEqual([]);
});

it.each(['cli','collaboration'])('opens a private checkout on %s request, validates it and releases it', async route => {
  const a = fixture();
  const root = a.root;
  const user = new UserWorkspace(a.org);
  const locations: string[] = [];
  const failures: unknown[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd,principal } = a.opened(id);
    try {
      if (id === 'chief') {
        if (!c.prompt.includes('acceptedResults=')) {
          const auth = new AgentTokenAuthority('worktree-collaboration');
          new RoleScopedMcpRouter(a.org, auth).callTool(auth.issue(principal), 'agora_collaborate',
            {action:'delegate',agent:'cli/a',text:'update',worktree:true});
        }
      } else locations.push(cwd);
      if (c.prompt.includes('[VERIFY_MERGE]')) {
        expect(readFileSync(join(cwd,'request.txt'),'utf8')).toBe('ok');
        a.handoff(id,{action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),kind:'git_commit',checksPassed:true,evidence:'request.txt validated'});
      } else if (id !== 'chief') {
        writeFileSync(join(cwd,'request.txt'),'ok');
        a.org.commitCurrentTask(principal,['request.txt'],'save request');
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId, timestamp:Date.now(), finalText:'complete'});
  });
  const result=await user.submit('user:test','isolated',{mode:'run',text:'do the work',
    ...(route === 'cli' ? {projectId:'cli',worker:'a',worktree:true} : {})});
  expect(failures).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(locations).toHaveLength(2);
  expect(locations).not.toContain(root);
  expect(a.org.store.listWorktreeRecords()).toMatchObject([{status:'removed'}]);
  expect(readFileSync(join(root,'request.txt'),'utf8')).toBe('ok');
});

it.each(['clean','dirty','explicit shared'])('only auto-isolates competing writers when safe (%s)', async mode => {
  const a=fixture();
  a.org.store.setSetting('local.trust','autonomous');
  if(mode==='dirty') a.file('mine.txt','untouched');
  const auth=new AgentTokenAuthority('automatic-batch-fixture');
  const router=new RoleScopedMcpRouter(a.org,auth);
  const dirs=new Set<string>(), failures:unknown[]=[];
  a.turns.mockImplementation(async c => {
    const id=c.hostSessionId.split(':')[1]!;
    const {principal,cwd}=a.opened(id);
    try {
      if(id==='chief') {
        if(!c.prompt.includes('acceptedResults=')) {
          const token=auth.issue(principal);
          const request={action:'delegate',members:[{id:'cli/a',text:'write alpha'},{id:'cli/b',text:'write beta'}],text:'write'};
          router.callTool(token,'agora_collaborate',{action:'spawn',agent:'cli/b'});
          if(mode==='dirty') expect(()=>router.callTool(token,'agora_collaborate',{...request,worktree:true})).toThrow();
          router.callTool(token,'agora_collaborate',{...request,...(mode==='explicit shared'?{worktree:false}:{})});
        }
      } else if(c.prompt.includes('[VERIFY_MERGE]')) {
        a.handoff(id,{action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),kind:'git_commit',
          checksPassed:true,evidence:'checked integration'});
      } else {
        dirs.add(cwd);
        const name=id==='cli/a'?'alpha':'beta';
        expect(c.prompt).toContain('write '+name);
        writeFileSync(join(cwd,name),name);
        a.org.commitCurrentTask(principal,[name],'save '+name);
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'complete'});
  });
  const result=await new UserWorkspace(a.org).submit('user:test','batch',{mode:'run',text:'two changes'});
  expect(failures).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  if(mode==='clean') {
    expect(dirs.size).toBe(2);
    expect(dirs.has(a.root)).toBe(false);
    expect(a.org.store.listWorktreeRecords().map(w=>w.status)).toEqual(['removed','removed']);
  } else {
    expect([...dirs]).toEqual([a.root]);
    expect(a.org.store.listWorktreeRecords()).toEqual([]);
  }
  if(mode==='dirty') expect(readFileSync(join(a.root,'mine.txt'),'utf8')).toBe('untouched');
  for (const name of ['alpha','beta']) expect(readFileSync(join(a.root,name),'utf8')).toBe(name);
},30000);
