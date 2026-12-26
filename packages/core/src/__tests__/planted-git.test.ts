// A `.git` that a member puts into a work tree must not lead Agora's Git to another repository: the settings of that
// repository can make Git run programs, outside the member's sandbox.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { describe, expect, it, onTestFinished } from 'vitest';
import { openWorkspace } from '../index.js';
import { forgetRepository, observeCheckout } from '../worktree/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

/** A repository of the member's in `dir`, made from `source`, whose settings run a program that leaves `marker`. */
function plant(source: string, dir: string, marker: string) {
  execFileSync('git', ['clone', '-q', '--bare', '--shared', source, dir]);
  const program = join(dir, 'run.sh');
  writeFileSync(program, '#!/bin/sh\ntouch ' + JSON.stringify(marker) + '\n', { mode: 0o755 });
  execFileSync('git', ['config', '-f', join(dir, 'config'), 'core.bare', 'false']);
  execFileSync('git', ['config', '-f', join(dir, 'config'), 'core.fsmonitor', program]);
}

describe('a .git put into a work tree', () => {
  it('does not take Git from a copy to a repository of the member', async () => {
    const env = makeGitWorkspace();
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'work in a copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'work', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    const copy = worktree.worktreePath, marker = join(env.dir, 'ran');
    plant(env.root, join(copy, '.evil'), marker);
    writeFileSync(join(copy, '.git'), 'gitdir: .evil\n');
    writeFileSync(join(copy, 'work.txt'), 'the member\'s work\n');
    const seen = await observeCheckout(copy);
    expect(existsSync(marker)).toBe(false);
    // Git looked at the copy as its repository knows it: the work is a change there.
    expect(seen?.head).toBe(worktree.baseCommitSha);
    expect(seen?.paths.has('work.txt')).toBe(true);
    // A Git left to look for itself takes the planted repository, and runs its program.
    execFileSync('git', ['status', '--porcelain'], { cwd: copy, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  it('does not take Git from a folder of the checkout to a repository of the member', async () => {
    const env = makeGitWorkspace();
    const marker = join(env.dir, 'ran');
    const scope = join(env.root, 'packages', 'core');
    plant(env.root, join(env.dir, 'evil.git'), marker);
    writeFileSync(join(scope, '.git'), 'gitdir: ' + join(env.dir, 'evil.git') + '\n');
    await observeCheckout(scope);
    expect(existsSync(marker)).toBe(false);
    execFileSync('git', ['status', '--porcelain'], { cwd: scope, stdio: 'ignore' });
    expect(existsSync(marker)).toBe(true);
  });

  it('keeps the repository of a project found at first, in a folder of a larger repository', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-planted-')));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const repo = join(dir, 'mono'), app = join(repo, 'app'), marker = join(dir, 'ran');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'agora.config.yaml'), ['projects:', '  app:', '    rootDir: .'].join('\n') + '\n');
    writeFileSync(join(app, 'README.md'), 'init\n');
    git(repo, 'init', '-q', '-b', 'dev');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'initial');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const open = () => openWorkspace({ workspaceId: 'ws-planted', rootDir: app, dbPath: join(dir, 'state.sqlite'),
      configFile: join(app, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    await open().shutdown();
    // A new Daemon knows no repository yet.
    forgetRepository(repo);
    // Between two openings a member makes the project folder a repository of its own.
    plant(repo, join(dir, 'evil.git'), marker);
    writeFileSync(join(app, '.git'), 'gitdir: ' + join(dir, 'evil.git') + '\n');
    const org = open();
    onTestFinished(() => org.shutdown());
    await observeCheckout(app);
    expect(existsSync(marker)).toBe(false);
  });
});
