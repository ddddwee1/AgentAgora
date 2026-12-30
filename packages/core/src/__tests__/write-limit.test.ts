// Every member runs directly on the host without a worker engine sandbox, while keeping task cwd and prompt guidance.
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
  const engine = new ScriptedMockAdapter({ onTurn: async ({ hostSessionId, turnId, emit, prompt }) =>
    emit({ type: 'message.final', hostSessionId, turnId, text: 'ok\n'+prompt.match(/\[\[agora:done:[^\]]+\]\]/)![0], timestamp: 1 }) });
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
    const input = open.mock.lastCall![0];
    return { cwd: relative(dir, input.cwd), input, systemPrompt: input.systemPrompt };
  };
  return { dir, session };
}
function repository(top: string) {
  mkdirSync(top, { recursive: true });
  git(top, 'init', '-b', 'dev');
  git(top, 'commit', '--allow-empty', '-m', 'initial');
}

describe('the session of a task', () => {
  it('runs every worker session directly without a sandbox while preserving cwd and scope guidance', async () => {
    const { session } = project();
    const whole = await session();
    expect(whole.cwd).toBe('repo');
    expect(whole.input).not.toHaveProperty('readOnlyRoots');
    expect(whole.systemPrompt).toContain('命令直接以用户账号的权限在本机运行，可用 conda、GPU、NPU、Docker 和 SSH');
    expect(whole.systemPrompt).not.toContain('只读');
    expect(whole.systemPrompt).not.toContain('不要改动其余部分');

    const part = await session({}, 'app');
    expect(part.cwd).toBe('repo/app');
    expect(part.input).not.toHaveProperty('readOnlyRoots');
    expect(part.systemPrompt).toContain('项目中只修改当前目录内的文件，不要改动其余部分');
    expect(part.systemPrompt).not.toContain('其余部分只读');

    const scratch = await session({ repoWrite: false });
    expect(scratch.cwd).toMatch(/scratch\/[0-9a-f]{64}$/);
    expect(scratch.input).not.toHaveProperty('readOnlyRoots');
    expect(scratch.systemPrompt).toContain('只供查阅');
    expect(scratch.systemPrompt).not.toContain('其余部分只读');
  });
});
