import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { allowedChecks, GlobalDirectoryLockCoordinator, openWorkspace, UserWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { slowGit } from '../../../core/src/__tests__/slow-git.js';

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
  const mock = new ScriptedMockAdapter({ onTurn: confirming(turns) });
  const opens = vi.spyOn(mock, 'openSession');
  const open = () => openWorkspace({ workspaceId, dbPath: join(dir, 'state.sqlite'), rootDir: root,
    providers: { 'codex-app-server': mock, 'agy-acp': mock } });
  let org = open();
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const auth = new AgentTokenAuthority('repository-workflow-fixture');
  const handoff = (id: string, args: Record<string, unknown>) =>
    new RoleScopedMcpRouter(org, auth).callTool(auth.issue(org.store.getPrincipal(id)!), 'agora_handoff', args);
  const wave = () => org.store.createWave({ goal: 'two independent changes' });
  function task(waveId: string, id: string, readOnly = false) {
    const projectId = id.split('/')[0]!;
    return org.store.createTask({ projectId, waveId, assignee: id, title: 'test ' + id, readOnly,
      acceptanceCriteria: 'checked' });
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
        ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,finalText:'inspected',timestamp:1});
      }
    });
    for (const readOnly of [false, true, false]) {
      await user.submit('user:test', 'run-' + seen.length, { projectId: 'core', text: 'Inspect', readOnly });
    }
    expect(seen).toEqual([['yolo', 1], ['plan', 0], ['yolo', 1]]);
    expect(a.org.store.listWorktreeRecords()).toEqual([]);
    expect(a.opened('core/pm').cwd).toBe(a.root);
    expect(a.turns.mock.calls[0]![0].prompt).toContain('packages/core');
    expect(a.org.store.listArtifacts()[0]?.evidence).toContain('packages/cli/shared.txt');
    expect(a.org.store.listArtifacts()[0]?.evidence).toContain('cli/pm');
  });

  it.each([
    ['cli/a', false, 3], ['cli/pm', true, 2],
  ] as const)('runs a PM and %s concurrently, host checks %s in %d turns', async (partner, registered, count) => {
    const a = fixture();
    execFileSync('pnpm', ['install', '--ignore-scripts', '--offline', '--lockfile-only'], { cwd: a.root, stdio: 'pipe' });
    git(a.root, 'add', 'pnpm-lock.yaml');
    git(a.root, 'commit', '-m', 'lock dependencies');
    const { waveId } = a.wave();
    expect(a.org.store.getSetting('local.checks')).toEqual(allowedChecks(a.root));
    if (!registered) a.org.store.setSetting('local.checks', {});
    a.org.parallel.isolate(a.task(waveId, 'core/pm'));
    a.org.parallel.isolate(a.task(waveId, partner));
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
            await a.org.commitCurrentTask(principal, [path], 'Deliver ' + id);
          }
          if (verify) a.handoff(id, {action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),
            checksPassed:true,evidence:'pnpm run test passed'});
          ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,finalText:'changed files',timestamp:1});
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
    expect([...verified]).toEqual(registered ? [] : [version]);
    expect(readFileSync(join(a.root, 'tests/core.txt'), 'utf8')).toBe('core/pm');
    expect(readFileSync(join(a.root, 'packages/cli/about.txt'), 'utf8')).toBe(partner);
    for (const task of tasks) {
      const artifacts = a.org.store.listArtifacts(task.taskId);
      expect(artifacts.at(-1)).toMatchObject({ verdict: 'delivered', versionRef: version, checksPassed: true });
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
    store.setSetting('local.checks', {});
    a.turns.mockImplementation(async ctx=>{
      ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,finalText:'candidate',timestamp:1});
    });
    const attempt=await a.org.dispatchTaskAttempt(task.taskId,{prompt:'deliver'});
    expect(() => a.org.submitArtifact(pm,'stale',{taskId:task.taskId,attemptId:attempt.attempt.attemptId,
      kind:'git_commit',versionRef:version,checksPassed:true})).toThrow();
    expect(store.getTask(task.taskId)?.status).toBe('pending');
    await a.restart();
    await a.org.parallel.advance(wave);
    const integrated = git(a.root,'rev-parse','HEAD');
    expect(integrated).not.toBe(version);
    a.turns.mockImplementation(async ctx=>{
      const proof={action:'submit_artifact',versionRef:integrated,checksPassed:true};
      expect(()=>a.handoff(pm.agentId,proof)).toThrow();
      expect(()=>a.handoff(pm.agentId,{...proof,evidence:'wrong',versionRef:version})).toThrow();
      a.handoff(pm.agentId,{...proof,evidence:'test failed',checksPassed:false});
      ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,finalText:'failed',timestamp:2});
    });
    await a.org.dispatchTaskAttempt(task.taskId,{prompt:'verify'});
    expect(a.org.store.getTask(task.taskId)?.status).toBe('failed');
    expect(a.org.waveTracker.evaluateWaveSummary(wave.waveId).status).not.toBe('succeeded');
    a.org.cancelWave('user:test','stop',wave.waveId);
    expect(git(dir,'rev-parse','HEAD')).toBe(integrated);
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
  a.org.store.setSetting('local.checks', allowedChecks(a.root));
  for (const id of ['core/pm','cli/a']) a.org.parallel.isolate(a.task(waveId, id));
  const prompts: string[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    prompts.push(c.prompt);
    const {cwd, principal} = a.opened(id);
    const path = c.prompt.includes('previousReview=') ? 'repair.txt' : id.replace('/', '-') + '.txt';
    writeFileSync(join(cwd, path), 'changed');
    await a.org.commitCurrentTask(principal, [path], 'save ' + path);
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

describe('a check of a merged version', () => {
  // A registered check that runs until the test lets it end, and says where it runs.
  const slowCheck = (a: ReturnType<typeof fixture>) => {
    const started = join(a.dir, 'check-started'), done = join(a.dir, 'check-done'), pid = join(a.dir, 'check-pid');
    a.file('tests/check.mjs', [
      "import {existsSync, appendFileSync, writeFileSync} from 'node:fs';",
      "import {setTimeout as delay} from 'node:timers/promises';",
      'writeFileSync(' + JSON.stringify(pid) + ', String(process.pid));',
      'appendFileSync(' + JSON.stringify(started) + ', "x");',
      'while (!existsSync(' + JSON.stringify(done) + ')) await delay(25);',
    ].join('\n'));
    git(a.root, 'add', 'tests/check.mjs');
    git(a.root, 'commit', '-m', 'check merged checkout');
    a.org.store.setSetting('local.checks', allowedChecks(a.root));
    return { started, done, pid };
  };
  const member = (a: ReturnType<typeof fixture>, other: (c: Parameters<Parameters<typeof a.turns.mockImplementation>[0]>[0]) => void) =>
    a.turns.mockImplementation(async c => {
      const id = c.hostSessionId.split(':')[1]!;
      const {cwd, principal} = a.opened(id);
      if (id === 'core/pm') {
        writeFileSync(join(cwd, 'core.txt'), 'changed');
        await a.org.commitCurrentTask(principal, ['core.txt'], 'save core.txt');
      } else other(c);
      c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId, timestamp:Date.now(), finalText:'done'});
    });

  it('lets the rest of the goal go on while it runs', async () => {
    const a = fixture();
    const { waveId } = a.wave();
    const check = slowCheck(a);
    a.org.parallel.isolate(a.task(waveId, 'core/pm'));
    // Work of another member in the same goal, which the user resumes once the check runs.
    const later = a.task(waveId, 'cli/a');
    a.org.store.updateTask(later.taskId, { status: 'paused', prePauseStatus: 'ready', pausedAt: Date.now() });
    let startedDuringCheck = false;
    member(a, () => {
      startedDuringCheck = existsSync(check.started) && !existsSync(check.done);
      writeFileSync(check.done, 'end');
    });
    const work = a.org.runWave(waveId, {maxTicks: 40});
    try {
      await vi.waitFor(() => expect(existsSync(check.started)).toBe(true), {timeout: 10000});
      a.org.store.updateTask(later.taskId, { status: 'ready' });
      await vi.waitFor(() => expect(existsSync(check.done)).toBe(true), {timeout: 10000});
    } finally { writeFileSync(check.done, 'end'); }
    const summary = await work;
    expect(startedDuringCheck).toBe(true);
    expect(summary.status).toBe('succeeded');
    expect(readFileSync(join(a.root, 'core.txt'), 'utf8')).toBe('changed');
    expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
  }, 30000);

  it('stops when the goal is cancelled, without waiting for it to end', async () => {
    const a = fixture();
    const { waveId } = a.wave();
    const check = slowCheck(a);
    a.org.parallel.isolate(a.task(waveId, 'core/pm'));
    member(a, () => {});
    const work = a.org.runWave(waveId, {maxTicks: 40});
    try {
      await vi.waitFor(() => expect(existsSync(check.started)).toBe(true), {timeout: 10000});
      const before = Date.now();
      a.org.cancelWave('user:test', 'cancel-during-check', waveId);
      expect((await work).status).toBe('cancelled');
      expect(Date.now() - before).toBeLessThan(5000);
      // The check went with the goal.
      const pid = Number(readFileSync(check.pid, 'utf8'));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {timeout: 3000});
      expect(a.org.store.listTasks({waveId}).every(t => t.status !== 'succeeded')).toBe(true);
    } finally { writeFileSync(check.done, 'end'); }
  }, 30000);
});

it('runs writers concurrently in the shared checkout by default', async () => {
  const a = fixture();
  const {waveId} = a.wave();
  for (const who of ['core/pm','cli/a']) a.task(waveId,who);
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
  expect(peak).toBe(2);
  expect(dirs).toEqual([a.root,a.root]);
  expect(a.org.store.listWorktreeRecords()).toEqual([]);
});

it('keeps shared documents in the registered project across restarts and private checkouts', async () => {
  const a = fixture();
  const auth = new AgentTokenAuthority('project-documents-fixture');
  const call = (agent: string, args: Record<string, unknown>) =>
    new RoleScopedMcpRouter(a.org,auth).callTool(auth.issue(a.org.store.getPrincipal(agent)!), 'agora_board', args);
  const text = '## 验收记录\n\n已核对构建结果';
  const artifact = 'build-checks.md';
  const path = '.agora/artifacts/' + artifact;
  const failures: unknown[] = [];
  let copy = '';
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal, systemPrompt } = a.opened(id);
    try {
      if (id === 'chief') {
        expect(systemPrompt).toContain('.agora/artifacts/');
        expect(await call(id,{action:'write',artifact,text})).toMatchObject({path});
      } else if (c.prompt.includes('[VERIFY_MERGE]')) {
        a.handoff(id,{action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),checksPassed:true,evidence:'checked'});
      } else {
        copy = cwd;
        expect(existsSync(join(cwd,path))).toBe(false);
        expect(await call(id,{action:'read',artifact:'*'})).toEqual({files:[artifact]});
        expect(await call(id,{action:'read',artifact})).toMatchObject({text,path});
        writeFileSync(join(cwd,'change.txt'),'done');
        await a.org.commitCurrentTask(principal,['change.txt'],'work from shared document');
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  await new UserWorkspace(a.org).submit('user:test','save',{text:'记录验收标准'});
  expect(failures).toEqual([]);
  expect(git(a.root,'status','--porcelain')).toBe('');
  await a.restart();
  a.org.store.setSetting('local.checks',{});
  const result = await new UserWorkspace(a.org).submit('user:test','copy',{text:'update',projectId:'cli',worker:'a',worktree:true});
  expect(failures).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(copy).toBeTruthy();
  expect(copy).not.toBe(a.root);
  expect(readFileSync(join(a.root,path),'utf8')).toBe(text);
  expect(git(a.root,'status','--porcelain')).toBe('');
});

it.each(['cli','collaboration'])('opens a private checkout on %s request, validates it and releases it', async route => {
  const a = fixture();
  const root = a.root;
  const user = new UserWorkspace(a.org);
  a.org.store.setSetting('local.checks', {});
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
        await a.org.commitCurrentTask(principal,['request.txt'],'save request');
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed', hostSessionId:c.hostSessionId, turnId:c.turnId, timestamp:Date.now(), finalText:'complete'});
  });
  const result=await user.submit('user:test','isolated',{text:'do the work',
    ...(route === 'cli' ? {projectId:'cli',worker:'a',worktree:true} : {})});
  expect(failures).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(locations).toHaveLength(2);
  expect(locations).not.toContain(root);
  expect(a.org.store.listWorktreeRecords()).toMatchObject([{status:'removed'}]);
  expect(readFileSync(join(root,'request.txt'),'utf8')).toBe('ok');
});

it.each(['delivery','agora_commit'])('includes the earlier turns of a private copy in its %s', async route => {
  const a = fixture();
  a.org.store.setSetting('local.checks', {});
  const auth = new AgentTokenAuthority('private-copy-several-turns');
  const failures: unknown[] = [];
  let turn = 0;
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd, principal } = a.opened(id);
    try {
      if (c.prompt.includes('[VERIFY_MERGE]')) {
        a.handoff(id,{action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),checksPassed:true,evidence:'checked'});
      } else if (id === 'cli/a' && ++turn === 1) {
        writeFileSync(join(cwd,'one.txt'),'draft');
        new RoleScopedMcpRouter(a.org,auth).callTool(auth.issue(principal),'agora_collaborate',{action:'continue',text:'write the second file'});
      } else if (id === 'cli/a') {
        writeFileSync(join(cwd,'one.txt'),'final');
        writeFileSync(join(cwd,'two.txt'),'final');
        if (route === 'agora_commit') await a.org.commitCurrentTask(principal,['one.txt','two.txt'],'save both files');
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const result = await new UserWorkspace(a.org).submit('user:test','two-turns',{text:'write two files',projectId:'cli',worker:'a',worktree:true});
  expect(failures).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  expect(turn).toBe(2);
  for (const file of ['one.txt','two.txt']) expect(readFileSync(join(a.root,file),'utf8')).toBe('final');
  expect(git(a.root,'status','--porcelain')).toBe('');
});

it('restores the target branch when Git refuses the merge commit and merges once Git agrees', async () => {
  const a = fixture();
  a.org.store.setSetting('local.checks', {});
  // Git merges the files and then refuses to record the merge commit, as a signing key that cannot sign makes it.
  const agreed = join(a.root,'..','agreed');
  slowGit(a.root,{merge:{before:['[ -e '+JSON.stringify(agreed)+' ] && exit 0','git "$@" --no-commit >/dev/null 2>&1',
    'echo "merge commits need a ticket" >&2','exit 1']}});
  const before = git(a.root,'rev-parse','HEAD');
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    const { cwd } = a.opened(id);
    if (c.prompt.includes('[VERIFY_MERGE]'))
      a.handoff(id,{action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),checksPassed:true,evidence:'checked'});
    else writeFileSync(join(cwd,'request.txt'),'ok');
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const user = new UserWorkspace(a.org);
  const result = await user.submit('user:test','refused',{text:'write a file',projectId:'cli',worker:'a',worktree:true});
  expect(result).not.toMatchObject({status:'succeeded'});
  const { taskId, waveId } = a.org.store.listTasks()[0]!;
  expect(a.org.parallel.state(taskId)?.issue).toContain('merge commits need a ticket');
  expect(git(a.root,'rev-parse','HEAD')).toBe(before);
  expect(git(a.root,'status','--porcelain')).toBe('');
  expect(existsSync(join(a.root,'.git/MERGE_HEAD'))).toBe(false);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);

  writeFileSync(agreed,'');
  a.org.waitGroupEngine.unpauseTask('user:test','again',taskId);
  expect(await user.run(waveId)).toMatchObject({status:'succeeded'});
  expect(readFileSync(join(a.root,'request.txt'),'utf8')).toBe('ok');
  expect(a.org.parallel.state(taskId)?.issue).toBeUndefined();
});

it.each(['clean','dirty','explicit shared','explicit copy'])('isolates writers only on request (%s)', async mode => {
  const a=fixture();
  if (mode==='explicit copy'||mode==='clean') {
    execFileSync('pnpm',['install','--offline','--ignore-scripts','--lockfile-only'],{cwd:a.root,stdio:'pipe'});
    git(a.root,'add','pnpm-lock.yaml');
    git(a.root,'commit','-m','lock dependencies');
  }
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
          if(mode==='dirty') expect(()=>router.callTool(token,'agora_collaborate',{...request,worktree:true})).toThrow();
          router.callTool(token,'agora_collaborate',{...request,...(mode==='explicit shared'?{worktree:false}:mode==='explicit copy'?{worktree:true}:{})});
        }
      } else if(c.prompt.includes('[VERIFY_MERGE]')) {
        a.handoff(id,{action:'submit_artifact',versionRef:git(cwd,'rev-parse','HEAD'),kind:'git_commit',
          checksPassed:true,evidence:'checked integration'});
      } else {
        dirs.add(cwd);
        const name=id==='cli/a'?'alpha':'beta';
        expect(c.prompt).toContain('write '+name);
        writeFileSync(join(cwd,name),name);
        if (mode!=='explicit copy') await a.org.commitCurrentTask(principal,[name],'save '+name);
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'complete'});
  });
  const result=await new UserWorkspace(a.org).submit('user:test','batch',{text:'two changes',chief:true});
  expect(failures).toEqual([]);
  expect(result).toMatchObject({status:'succeeded'});
  if(mode==='explicit copy') {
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

it('prepares a newly requested checkout while unrelated temporary work is still executing',async()=>{
  const a=fixture();
  const {waveId}=a.wave();
  const probe=a.task(waveId,'core/pm');
  a.org.store.restrictToScratch(probe.taskId);
  let active=false,overlap=false;
  a.turns.mockImplementation(async c=>{
    if(c.hostSessionId.endsWith(':core/pm')) {
      active=true;
      await vi.waitFor(()=>expect(overlap).toBe(true),{timeout:6000});
      active=false;
    } else {
      overlap=active;
      expect(a.opened('cli/a').cwd).not.toBe(a.root);
    }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const run=a.org.runWave(waveId);
  await vi.waitFor(()=>expect(active).toBe(true));
  a.org.store.transaction(()=>{
    const work=a.org.store.createTask({waveId,projectId:'cli',assignee:'cli/a',title:'copy',acceptanceCriteria:'ok',
      helper:{parent:probe.taskId,parentRevision:1,action:'delegate',background:true}});
    a.org.parallel.isolate(work);
    expect(a.org.taskPhase(a.org.store.getTask(work.taskId)!)).toMatchObject({phase:'preparing'});
  });
  const result=await run;
  expect(overlap).toBe(true);
  expect(result.status).toBe('succeeded');
  expect(a.org.store.listDirectoryLocks()).toHaveLength(0);
},13000);

it('resumes an unstarted untouched allocation in place, preserving any ignored files',async()=>{
  const a=fixture();
  const {waveId}=a.wave();
  const parent=a.task(waveId,'core/pm',true);
  const tasks=['cli/pm','cli/a'].map(id=>a.org.store.updateTask(a.task(waveId,id).taskId,{
    helper:{parent:parent.taskId,parentRevision:1,action:'delegate',background:true}}));
  for (const t of tasks) {
    a.org.parallel.isolate(t);
    const data=a.org.parallel.state(t.taskId)!;
    a.org.store.setSetting('autoTree:'+t.taskId,{id:data.id,branch:data.branch});
  }
  const [empty,used]=tasks.map(t=>a.org.store.getTask(t.taskId)!);
  const keep=join(used!.targetDir!,'dist');
  mkdirSync(keep);
  writeFileSync(join(keep,'mine.txt'),'private');
  await a.restart();
  await a.org.parallel.advance(a.org.store.getWave(waveId)!);
  expect(a.org.parallel.state(empty!.taskId)).toBeUndefined();
  expect(a.org.store.getTask(empty!.taskId)).toMatchObject({targetDir:a.root,status:'ready'});
  expect(existsSync(empty!.targetDir!)).toBe(false);
  expect(a.org.store.getTask(used!.taskId)?.status).toBe('paused');
  expect(readFileSync(join(keep,'mine.txt'),'utf8')).toBe('private');
  expect(a.org.store.listAttempts(empty!.taskId)).toHaveLength(0);
});

it.each(['.', 'packages/cli'])('shares a checkout at %s only within one workspace and goal',async scope=>{
  const a=fixture('owner'),b=fixture('other');
  const global=new GlobalDirectoryLockCoordinator();
  for(const env of [a,b])env.org.lockManager.attachGlobalCoordinator(global);
  const {waveId}=a.wave();
  const store=a.org.store,locks=a.org.lockManager;
  const dir=join(a.root,scope);
  const [one,two]=['cli/pm','cli/a'].map(id=>{
    const t=a.task(waveId,id);
    if (scope!=='.') {
      store.updateTaskTargetDir(t.taskId,dir);
      store.setSetting('narrowScope:'+t.taskId,dir);
    }
    const attempt=store.createAttempt({taskId:t.taskId,executorAgentId:id,taskRevision:1,turnId:'turn-'+id});
    return locks.acquire({taskId:t.taskId,targetDir:dir,attemptId:attempt.attemptId,intentId:'exec-'+id,holderAgentId:id},true);
  });
  expect(store.listDirectoryLocks()).toHaveLength(2);
  expect(locks.inspect(dir,a.task(a.wave().waveId,'core/pm').taskId)).not.toBeNull();
  const peer=a.task(waveId,'core/pm');
  const alias=join(a.dir,'alias');
  symlinkSync(dir,alias);
  expect(locks.inspect(alias,peer.taskId)).toBeNull();
  expect(locks.inspect(join(dir,'subdir'),peer.taskId)).not.toBeNull();
  await expect(a.org.worktreeManager.commit('cli',['package.json'],'hold','user:test')).rejects.toThrow(/currently held/);
  b.org.store.createWave({waveId,goal:'same ID in a different workspace'});
  expect(b.org.lockManager.inspect(alias,b.task(waveId,'cli/a').taskId)).not.toBeNull();
  expect(locks.release(dir,two!.writeGeneration,{intentId:one!.intentId})).toBe(false);
  locks.markReconciliationProtected(dir,one!.writeGeneration);
  expect(locks.inspect(dir,peer.taskId)?.status).toBe('reconciliation_protected');
  expect(locks.release(dir,two!.writeGeneration,{intentId:two!.intentId})).toBe(true);
  expect(b.org.lockManager.inspect(dir)?.intentId).toBe(one!.intentId);
  locks.release(dir,one!.writeGeneration);
  expect(b.org.lockManager.inspect(dir)).toBeNull();
});
