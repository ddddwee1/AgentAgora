import { confirming } from './delivery-fixture.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedMockAdapter, type ScriptedTurnHandler } from '@agora/adapters/testing';
import { GlobalDirectoryLockCoordinator, openWorkspace, UserWorkspace } from '@agora/core';
import { AgentTokenAuthority, RoleScopedMcpRouter } from '@agora/mcp-server';
import type { AgentPrincipal } from '@agora/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// One workspace is one directory: here a small pnpm monorepo, with two members besides Chief.
function fixture(workspaceId = 'demo') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-projects-')));
  const root = join(dir, 'source');
  const file = (path: string, body: string) => writeFileSync(join(root, path), body);
  for (const d of ['packages/cli', 'packages/core', 'tests']) mkdirSync(join(root, d), { recursive: true });
  file('package.json', JSON.stringify({ name: 'demo', private: true, scripts: { test: 'node tests/check.mjs' } }));
  file('pnpm-workspace.yaml', 'packages: ["packages/*"]\n');
  file('packages/core/package.json', '{"name":"@demo/core","version":"1.0.0"}');
  file('packages/cli/package.json', '{"name":"@demo/cli","dependencies":{"@demo/core":"workspace:*"}}');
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
  const member = (agentId: string) => {
    const principal: AgentPrincipal = { workspaceId, agentId, role: 'worker', projectId: 'main', generation: 1,
      allowedScopes: ['project:main'],
      fileScope: { projectRoots: [root], writableRoots: [root], sharedReadOnlyDeps: [], runtimeReadOnlyDirs: [] } };
    org.registerAgent(principal, org.resolveMemberModel(principal));
  };
  for (const id of ['a', 'b']) member(id);
  onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  const wave = () => org.store.createWave({ goal: 'two independent changes' });
  function task(waveId: string, id: string, options: { repoWrite?: boolean } = {}) {
    return org.store.createTask({ projectId: 'main', waveId, assignee: id, title: 'test ' + id,
      acceptanceCriteria: 'checked', ...options });
  }
  const opened = (agent: string) => opens.mock.calls.map(c => c[0]).reverse().find(o => o.principal.agentId === agent)!;
  return { root, dir, file, turns, opens, opened, wave, task, member, get org() { return org; },
    async restart() { await org.shutdown(); org = open(); } };
}

describe('one directory per workspace', () => {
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

  it('uses the full repository directly for a writer and a directory of its own without locks', async () => {
    const a = fixture();
    const seen: Array<[string, number]> = [];
    a.turns.mockImplementation(async ctx => {
      const id = ctx.hostSessionId.split(':')[1]!;
      if (ctx.prompt.startsWith('[TASK')) {
        seen.push([a.opened(id).cwd === a.root ? 'repository' : 'own', a.org.store.listDirectoryLocks().length]);
        if (seen.length === 1) a.file('packages/cli/shared.txt', 'related change');
        ctx.emit({type:'turn.completed',hostSessionId:ctx.hostSessionId,turnId:ctx.turnId,finalText:'inspected',timestamp:1});
      }
    });
    for (const repoWrite of [true, false, true]) {
      const { waveId } = a.wave();
      a.task(waveId, 'a', { repoWrite });
      expect((await a.org.runWave(waveId)).status).toBe('succeeded');
    }
    expect(seen).toEqual([['repository', 1], ['own', 0], ['repository', 1]]);
    expect(a.org.store.listDirectoryLocks()).toEqual([]);
    expect(a.org.store.listArtifacts()[0]?.evidence).toContain('packages/cli/shared.txt');
  });

  it('does not unlock an overlapping tree belonging to a different workspace', () => {
    const a = fixture();
    const b = fixture('second');
    const coordinator = new GlobalDirectoryLockCoordinator();
    a.org.lockManager.attachGlobalCoordinator(coordinator);
    b.org.lockManager.attachGlobalCoordinator(coordinator);
    const acquire = (org: typeof a.org, targetDir: string) => org.lockManager.acquire({
      targetDir, taskId: 't', attemptId: 'a', intentId: targetDir, holderAgentId: 'a',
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
});

it('lets the writers of two goals take turns in the same checkout', async () => {
  const a = fixture();
  const first = a.wave(), second = a.wave();
  a.task(first.waveId,'a');
  a.task(second.waveId,'b');
  let active = 0, peak = 0;
  a.turns.mockImplementation(async c => {
    peak = Math.max(++active,peak);
    await delay(30);
    active--;
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  const results = await Promise.all([a.org.runWave(first.waveId), a.org.runWave(second.waveId)]);
  expect(results.map(r => r.status)).toEqual(['succeeded','succeeded']);
  expect(peak).toBe(1);
  expect(a.org.store.listDirectoryLocks()).toEqual([]);
});

it('keeps shared documents in the project across restarts', async () => {
  const a = fixture();
  const auth = new AgentTokenAuthority('project-documents-fixture');
  const call = (agent: string, args: Record<string, unknown>) =>
    new RoleScopedMcpRouter(a.org,auth).callTool(auth.issue(a.org.store.getPrincipal(agent)!), 'agora_board', args);
  const text = '## 验收记录\n\n已核对构建结果';
  const artifact = 'build-checks.md';
  const path = '.agora/artifacts/' + artifact;
  const failures: unknown[] = [];
  a.turns.mockImplementation(async c => {
    const id = c.hostSessionId.split(':')[1]!;
    const { principal, systemPrompt } = a.opened(id);
    try {
      if (id === 'chief') {
        expect(systemPrompt).toContain('.agora/artifacts/');
        expect(await call(id,{action:'write',artifact,text})).toMatchObject({path});
      } else {
        expect(await call(id,{action:'read',artifact:'*'})).toEqual({files:[artifact]});
        expect(await call(id,{action:'read',artifact})).toMatchObject({text,path});
        writeFileSync(join(a.root,'change.txt'),'done');
        await a.org.commitCurrentTask(principal,['change.txt'],'work from shared document');
      }
    } catch(e) { failures.push(e); throw e; }
    c.emit({type:'turn.completed',hostSessionId:c.hostSessionId,turnId:c.turnId,timestamp:Date.now(),finalText:'done'});
  });
  await new UserWorkspace(a.org).submit('user:test','save',{text:'记录验收标准'});
  expect(failures).toEqual([]);
  expect(git(a.root,'status','--porcelain')).toBe('');
  await a.restart();
  const { waveId } = a.wave();
  a.task(waveId,'a');
  expect(await a.org.runWave(waveId)).toMatchObject({status:'succeeded'});
  expect(failures).toEqual([]);
  expect(existsSync(join(a.root,path))).toBe(true);
  expect(readFileSync(join(a.root,path),'utf8')).toBe(text);
  expect(git(a.root,'log','-1','--format=%s')).toBe('work from shared document');
  expect(git(a.root,'status','--porcelain')).toBe('');
});

it('shares a checkout only within one workspace and goal',async()=>{
  const a=fixture('owner'),b=fixture('other');
  const global=new GlobalDirectoryLockCoordinator();
  for(const env of [a,b])env.org.lockManager.attachGlobalCoordinator(global);
  const {waveId}=a.wave();
  const store=a.org.store,locks=a.org.lockManager;
  const dir=join(a.root,'packages/cli');
  const [one,two]=['a','b'].map(id=>{
    const t=a.task(waveId,id);
    store.updateTaskTargetDir(t.taskId,dir);
    store.setSetting('narrowScope:'+t.taskId,dir);
    const attempt=store.createAttempt({taskId:t.taskId,executorAgentId:id,taskRevision:1,turnId:'turn-'+id});
    return locks.acquire({taskId:t.taskId,targetDir:dir,attemptId:attempt.attemptId,intentId:'exec-'+id,holderAgentId:id},true);
  });
  expect(store.listDirectoryLocks()).toHaveLength(2);
  a.member('c');
  expect(locks.inspect(dir,a.task(a.wave().waveId,'c').taskId)).not.toBeNull();
  const peer=a.task(waveId,'c');
  const alias=join(a.dir,'alias');
  symlinkSync(dir,alias);
  expect(locks.inspect(alias,peer.taskId)).toBeNull();
  expect(locks.inspect(join(dir,'subdir'),peer.taskId)).not.toBeNull();
  await expect(a.org.git.commit(['package.json'],'hold','user:test')).rejects.toThrow(/currently held/);
  b.org.store.createWave({waveId,goal:'same ID in a different workspace'});
  expect(b.org.lockManager.inspect(alias,b.task(waveId,'a').taskId)).not.toBeNull();
  expect(locks.release(dir,two!.writeGeneration,{intentId:one!.intentId})).toBe(false);
  locks.markReconciliationProtected(dir,one!.writeGeneration);
  expect(locks.inspect(dir,peer.taskId)?.status).toBe('reconciliation_protected');
  expect(locks.release(dir,two!.writeGeneration,{intentId:two!.intentId})).toBe(true);
  expect(b.org.lockManager.inspect(dir)?.intentId).toBe(one!.intentId);
  locks.release(dir,one!.writeGeneration);
  expect(b.org.lockManager.inspect(dir)).toBeNull();
});

it('lets the goal Chief coexist with active subdirectory writers in the same wave without weakening isolation',()=>{
  const a=fixture('owner');
  const global=new GlobalDirectoryLockCoordinator();
  a.org.lockManager.attachGlobalCoordinator(global);
  const {waveId}=a.wave();
  const otherWave=a.wave().waveId;
  const store=a.org.store,locks=a.org.lockManager;
  const sub=join(a.root,'packages/cli');
  const workerTask=a.task(waveId,'a');
  store.updateTaskTargetDir(workerTask.taskId,sub);
  store.setSetting('narrowScope:'+workerTask.taskId,sub);
  const workerAtt=store.createAttempt({taskId:workerTask.taskId,executorAgentId:'a',taskRevision:1,turnId:'turn-w'});
  const workerLock=locks.acquire({taskId:workerTask.taskId,targetDir:sub,attemptId:workerAtt.attemptId,intentId:'exec-w',holderAgentId:'a'},true);

  const chiefTask=store.createTask({projectId:'main',waveId,assignee:'chief',title:'lead',acceptanceCriteria:'lead',targetDir:a.root,repoWrite:true});
  store.setSetting('chiefTask:'+chiefTask.taskId,true);
  const otherChief=store.createTask({projectId:'main',waveId:otherWave,assignee:'chief',title:'other',acceptanceCriteria:'other',targetDir:a.root,repoWrite:true});
  store.setSetting('chiefTask:'+otherChief.taskId,true);

  // Same-wave Chief can inspect and acquire rootDir while worker holds packages/cli.
  expect(locks.inspect(a.root,chiefTask.taskId)).toBeNull();
  // Cross-wave Chief is still blocked.
  expect(locks.inspect(a.root,otherChief.taskId)?.intentId).toBe('exec-w');
  // Ordinary worker requesting a nested subdirectory is still blocked.
  const nestedWorker=a.task(waveId,'b');
  expect(locks.inspect(join(sub,'nested'),nestedWorker.taskId)?.intentId).toBe('exec-w');

  const chiefAtt=store.createAttempt({taskId:chiefTask.taskId,executorAgentId:'chief',taskRevision:1,turnId:'turn-c'});
  const chiefLock=locks.acquire({taskId:chiefTask.taskId,targetDir:a.root,attemptId:chiefAtt.attemptId,intentId:'exec-c',holderAgentId:'chief'},true);
  // Another same-wave subdirectory writer can start while Chief holds rootDir.
  const sibling=a.task(waveId,'b');
  expect(locks.inspect(join(a.root,'packages/core'),sibling.taskId)).toBeNull();

  // Reconciliation-protected subdirectory lock MUST still block same-wave Chief.
  locks.release(a.root,chiefLock.writeGeneration,{intentId:chiefLock.intentId});
  locks.markReconciliationProtected(sub,workerLock.writeGeneration);
  expect(locks.inspect(a.root,chiefTask.taskId)?.status).toBe('reconciliation_protected');
  locks.release(sub,workerLock.writeGeneration,{intentId:workerLock.intentId});
});
