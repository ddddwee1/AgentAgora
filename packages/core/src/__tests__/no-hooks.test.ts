// Agora runs Git without the hooks of the repository. A hook is a script of the project, or runs one, and a member may
// have written it: it would run outside the member's sandbox, with all the Daemon may reach.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { runGit, withGitSettings } from '../worktree/git.js';
import { git, makeGitWorkspace, pinCheckout } from './reliability-fixtures.js';

const names = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-merge-commit', 'post-merge', 'post-checkout',
  'post-rewrite', 'reference-transaction', 'post-index-change'];

/** Hooks in `dir` that each note their name in `log`. */
function hooks(dir: string, log: string) {
  mkdirSync(dir, { recursive: true });
  for (const name of names) writeFileSync(join(dir, name), '#!/bin/sh\necho ' + name + ' >> ' + JSON.stringify(log) + '\n', { mode: 0o755 });
}

/** Variables of the environment for the rest of the test. */
function environment(values: Record<string, string>) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  onTestFinished(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
}

/** The test's own Git, which leaves the hooks out too: only Agora's Git is under test. */
const own = (cwd: string, ...args: string[]) => git(cwd, '-c', 'core.hooksPath=/dev/null', ...args);

describe('the hooks of the repository', () => {
  it('do not run when Agora commits for the user', async () => {
    const env = makeGitWorkspace();
    const log = join(env.dir, 'hooks.log');
    hooks(join(env.root, '.git/hooks'), log);
    writeFileSync(join(env.root, 'README.md'), 'changed\n');
    writeFileSync(join(env.root, 'new.txt'), 'new\n');
    const result = await env.org.worktreeManager.commit('core', ['README.md', 'new.txt'], 'update readme', 'user:cli');
    expect(result.files).toEqual(['README.md', 'new.txt']);
    expect(git(env.root, 'log', '-1', '--format=%s')).toBe('update readme');
    expect(existsSync(log)).toBe(false);
    // The hooks are there and run for a Git of the user's.
    git(env.root, 'commit', '-q', '--allow-empty', '-m', 'by the user');
    expect(readFileSync(log, 'utf8')).toContain('pre-commit');
  });

  it('do not run from a folder of the project, also when the environment names it', async () => {
    const env = makeGitWorkspace();
    const log = join(env.dir, 'hooks.log');
    // As husky keeps them: in the work tree, where a member may change them.
    hooks(join(env.root, '.husky'), log);
    own(env.root, 'config', 'core.hooksPath', '.husky');
    // A Daemon started from a shell or a Git command that names the folder as well.
    environment({ GIT_CONFIG_PARAMETERS: "'core.hookspath'='.husky'", GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '.husky' });
    writeFileSync(join(env.root, 'README.md'), 'changed\n');
    expect((await env.org.worktreeManager.commit('core', ['README.md'], 'update readme', 'user:cli')).files).toEqual(['README.md']);
    expect(existsSync(log)).toBe(false);
    git(env.root, 'commit', '-q', '--allow-empty', '-m', 'by the user');
    expect(readFileSync(log, 'utf8')).toContain('pre-commit');
  });

  it('do not run when Agora makes a copy for a task and merges it', async () => {
    const env = makeGitWorkspace();
    const log = join(env.dir, 'hooks.log');
    hooks(join(env.root, '.git/hooks'), log);
    const { org } = env;
    const pm = org.store.getPrincipal('core/pm')!;
    const wave = org.store.createWave({ goal: 'merge a copy' });
    const task = org.store.createTask({ waveId: wave.waveId, projectId: 'core', assignee: 'core/pm', title: 'feature', acceptanceCriteria: 'ok' });
    const { worktree } = org.worktreeManager.createWorktree(pm, 'copy', { projectId: 'core', taskId: task.taskId, agentId: 'core/pm' });
    writeFileSync(join(worktree.worktreePath, 'feature.txt'), 'from the member\n');
    own(worktree.worktreePath, 'add', 'feature.txt');
    own(worktree.worktreePath, 'commit', '-qm', 'feature');
    pinCheckout(org, worktree);
    expect(await org.worktreeManager.mergeWorktree(pm, 'merge', { worktreeId: worktree.worktreeId })).toMatchObject({ merged: true });
    expect(git(env.root, 'log', '-1', '--format=%s')).toContain('Merge commit');
    expect(existsSync(log)).toBe(false);
    git(env.root, 'commit', '-q', '--allow-empty', '-m', 'by the user');
    expect(readFileSync(log, 'utf8')).toContain('pre-commit');
  });
});

describe('the settings Agora gives Git', () => {
  it('come after those of the environment', () => {
    const env = withGitSettings({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1', GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '.husky' });
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '7', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '.husky',
      GIT_CONFIG_KEY_2: 'core.quotepath', GIT_CONFIG_VALUE_2: 'false', GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: '/dev/null',
      GIT_CONFIG_KEY_4: 'core.fsmonitor', GIT_CONFIG_VALUE_4: 'false', GIT_CONFIG_KEY_5: 'diff.submodule', GIT_CONFIG_VALUE_5: 'short',
      GIT_CONFIG_KEY_6: 'submodule.recurse', GIT_CONFIG_VALUE_6: 'false' });
    // A count Git could not read starts over.
    expect(withGitSettings({ GIT_CONFIG_COUNT: 'many' })).toMatchObject({ GIT_CONFIG_COUNT: '5', GIT_CONFIG_KEY_1: 'core.hooksPath' });
    // Settings given with `-c` stay, and Agora's come after them, where they win.
    expect(withGitSettings({ GIT_CONFIG_PARAMETERS: "'safe.directory'='*'" }).GIT_CONFIG_PARAMETERS)
      .toBe("'safe.directory'='*' 'core.quotepath'='false' 'core.hooksPath'='/dev/null' 'core.fsmonitor'='false' 'diff.submodule'='short' 'submodule.recurse'='false'");
    expect(withGitSettings({}).GIT_CONFIG_PARAMETERS).toBeUndefined();
  });
});

describe('a file system monitor', () => {
  it('is not started by any Git that Agora runs, nor by the Git it starts for a submodule', () => {
    const env = makeGitWorkspace();
    const marker = join(env.dir, 'monitor-ran');
    writeFileSync(join(env.dir, 'monitor.sh'), '#!/bin/sh\ntouch ' + JSON.stringify(marker) + '\nexit 1\n', { mode: 0o755 });
    own(env.root, 'config', 'core.fsmonitor', join(env.dir, 'monitor.sh'));
    writeFileSync(join(env.root, 'README.md'), 'changed\n');
    // The setting comes from the repository itself here; for a submodule it reaches the Git started there as well.
    runGit(env.root, ['status', '--porcelain']);
    expect(existsSync(marker)).toBe(false);
    own(env.root, 'status', '--porcelain');
    expect(existsSync(marker)).toBe(true);
  });
});
