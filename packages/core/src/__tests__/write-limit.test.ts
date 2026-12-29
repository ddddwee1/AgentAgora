// A member may write anywhere. A task with a folder of its own writes only there, as far as the project goes.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace, UserWorkspace } from '../index.js';
import { addWorker, git } from './reliability-fixtures.js';

/** The project `root` in a folder of its own, and how the session of a task in it is opened. */
function project(root = 'repo', prepare: (dir: string) => void = (dir) => repository(join(dir, root))) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-limit-')));
  mkdirSync(join(dir, root), { recursive: true });
  prepare(dir);
  const at = join(dir, root);
  mkdirSync(join(at, 'app'), { recursive: true });
  writeFileSync(join(at, 'agora.config.yaml'), 'chief: { adapter: codex-app-server }\n');
  const engine = new ScriptedMockAdapter({ onTurn: async ({ hostSessionId, turnId, emit }) =>
    emit({ type: 'message.final', hostSessionId, turnId, text: 'ok', timestamp: 1 }) });
  const open = vi.spyOn(engine, 'openSession');
  const org = openWorkspace({ workspaceId: 'limit', rootDir: at, dbPath: join(dir, 'state.sqlite'),
    configFile: join(at, 'agora.config.yaml'), providers: { 'codex-app-server': engine } });
  onTestFinished(async () => { await org.shutdown(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
  addWorker(org, 'a', { engineKind: 'codex-app-server' });
  const session = async (task: object = {}, scopeDir?: string) => {
    const { waveId } = org.store.createWave({ goal: 'look at it' });
    const { taskId } = org.store.createTask({ waveId, projectId: 'main', title: 'look at it', assignee: 'a', acceptanceCriteria: 'look at it',
      ...(scopeDir && { targetDir: join(at, scopeDir) }), ...task });
    if (scopeDir) org.store.setSetting('narrowScope:' + taskId, join(at, scopeDir));
    await new UserWorkspace(org).run(waveId);
    const { cwd, readOnlyRoots, systemPrompt } = open.mock.lastCall![0];
    return { cwd: relative(dir, cwd), readOnly: readOnlyRoots?.map((path) => relative(dir, path)), systemPrompt };
  };
  return { dir, session };
}
function repository(top: string) {
  mkdirSync(top, { recursive: true });
  git(top, 'init', '-b', 'dev');
  git(top, 'commit', '--allow-empty', '-m', 'initial');
}

describe('the session of a task', () => {
  it('keeps the project as it is where the task has a folder of its own, and says so', async () => {
    const { session } = project();
    const whole = await session();
    expect(whole).toMatchObject({ cwd: 'repo', readOnly: undefined });
    expect(whole.systemPrompt).toContain('命令直接以用户账号的权限在本机运行，可用 conda、GPU、Docker 和 SSH');
    expect(whole.systemPrompt).not.toContain('只读');
    const part = await session({}, 'app');
    expect(part).toMatchObject({ cwd: 'repo/app', readOnly: ['repo', 'repo', 'repo/.git'] });
    expect(part.systemPrompt).toContain('项目中只有当前目录可写，其余部分只读');
    const scratch = await session({ repoWrite: false });
    expect(scratch.cwd).toMatch(/scratch\/[0-9a-f]{64}$/);
    expect(scratch.readOnly).toEqual(part.readOnly);
    expect(scratch.systemPrompt).toContain('只供查阅');
  });

  it('covers the repository around the project, and a Git folder that lies elsewhere', async () => {
    const inside = project('repo/packages/one', (dir) => repository(join(dir, 'repo')));
    expect((await inside.session({ repoWrite: false })).readOnly).toEqual(['repo/packages/one', 'repo', 'repo/.git']);
    const linked = project('linked', (dir) => {
      repository(join(dir, 'main'));
      rmSync(join(dir, 'linked'), { recursive: true });
      git(join(dir, 'main'), 'worktree', 'add', '-b', 'other', join(dir, 'linked'));
    });
    expect((await linked.session({ repoWrite: false })).readOnly).toEqual(['linked', 'linked', 'main/.git']);
    const none = project('plain', () => {});
    expect((await none.session({}, 'app')).readOnly?.[0]).toBe('plain');
  });

  it('leaves the home of the user open, where the engine keeps its own state', async () => {
    const home = (dir: string) => vi.stubEnv('HOME', dir);
    // Some keep their settings in a repository around their home.
    const settings = project('work/repo', (dir) => { home(dir); repository(dir); });
    expect((await settings.session({}, 'app')).readOnly).toEqual(['work/repo', '.git']);
    const all = project('home', (dir) => { home(join(dir, 'home')); repository(join(dir, 'home')); });
    expect((await all.session({}, 'app')).readOnly).toEqual(['home/.git']);
  });
});
