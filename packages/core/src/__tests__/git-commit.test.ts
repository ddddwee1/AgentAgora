// Commits that Agora makes for the user, and what it shows of the changes.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ScriptedMockAdapter } from '@agora/adapters/testing';
import { openWorkspace } from '../index.js';
import { gitLimits } from '../git/git.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';
import { slowGit } from './slow-git.js';

it('leaves new files untracked when Git refuses the commit, and says what Git said', async () => {
  const env = makeGitWorkspace();
  // Git refuses the commit, as a signing key that cannot sign makes it, until the user allows it.
  const allowed = join(env.dir, 'allowed');
  slowGit(env.root, { before: ['[ -e ' + JSON.stringify(allowed) + ' ] && exit 0', 'echo "error: gpg failed to sign the data" >&2', 'exit 1'] });
  writeFileSync(join(env.root, 'brand-new.ts'), 'export const x = 1;\n');
  writeFileSync(join(env.root, 'README.md'), 'changed by the user\n');
  await expect(env.org.git.commit(['brand-new.ts'], 'feat: new', 'user:cli'))
    .rejects.toMatchObject({ code: 'COMMIT_REJECTED', message: expect.stringContaining('gpg failed to sign the data') });
  // Left as an intended addition, the new file made the user's own `git stash` fail.
  expect(git(env.root, 'status', '--porcelain')).toBe('M README.md\n?? brand-new.ts');
  // The directory is free again, and the same commit goes through once Git allows it.
  expect(env.org.lockManager.inspect(env.root)).toBeNull();
  writeFileSync(allowed, '');
  expect((await env.org.git.commit(['brand-new.ts'], 'feat: new', 'user:cli')).files).toEqual(['brand-new.ts']);
  expect(git(env.root, 'status', '--porcelain')).toBe('M README.md');
});

it('takes only single files of the project, with a message', async () => {
  const env = makeGitWorkspace();
  mkdirSync(join(env.root, 'src'));
  writeFileSync(join(env.root, 'src', 'a.ts'), 'export const a = 1;\n');
  for (const files of [[], [''], ['src'], ['src/../src/a.ts'], ['../repo/src/a.ts'], [join(env.root, 'src/a.ts')], ['.git/config'], ['src/a.ts', './README.md']])
    await expect(env.org.git.commit(files, 'feat: a', 'user:cli')).rejects.toMatchObject({ code: 'INVALID_COMMIT' });
  await expect(env.org.git.commit(['src/a.ts'], ' ', 'user:cli')).rejects.toMatchObject({ code: 'INVALID_COMMIT' });
  expect(git(env.root, 'status', '--porcelain')).toBe('?? src/');
  expect(await env.org.git.commit(['src/a.ts'], 'feat: a', 'user:cli')).toMatchObject({ files: ['src/a.ts'] });
});

it('makes the commits of members that share a checkout one after another', async () => {
  const { org, root } = makeGitWorkspace();
  // A commit that starts while another one is at work fails here, as it does when Git has the index.
  slowGit(root, { before: ['sleep 0.1', 'mkdir .git/at-work'], after: ['rmdir .git/at-work'] });
  const { waveId } = org.store.createWave({ goal: 'a folder for each member' });
  const members = ['a', 'b', 'c'];
  await Promise.all(members.map((name) => {
    const targetDir = join(root, name);
    mkdirSync(targetDir);
    writeFileSync(join(targetDir, 'new.txt'), name);
    const { taskId } = org.store.createTask({ waveId, projectId: 'main', title: name, assignee: name, acceptanceCriteria: 'ok' });
    org.lockManager.acquire({ targetDir, intentId: name, attemptId: name, taskId, holderAgentId: name });
    return org.git.commitAttempt(name, name, targetDir, new Set(), ['new.txt'], 'feat: ' + name);
  }));
  expect(git(root, 'log', '-3', '--format=%s').split('\n').sort()).toEqual(members.map((name) => 'feat: ' + name));
  expect(git(root, 'status', '--porcelain')).toBe('');
});

describe('a commit past the time limit', () => {
  const limit = gitLimits.long;
  beforeEach(() => { gitLimits.long = 1500; });
  afterEach(() => { gitLimits.long = limit; });

  it('commits nothing, leaves new files untracked and frees the directory', async () => {
    const env = makeGitWorkspace();
    slowGit(env.root, { before: ['sleep 4'] });
    writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
    const before = git(env.root, 'rev-parse', 'HEAD');
    await expect(env.org.git.commit(['new.txt'], 'add new file', 'user:cli')).rejects.toMatchObject({ code: 'COMMIT_REJECTED',
      message: expect.stringContaining('提交 2 秒内没有完成，没有提交任何内容，Git 和它启动的程序已停止') });
    expect(git(env.root, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(env.root, 'status', '--porcelain')).toBe('?? new.txt');
    expect(env.org.lockManager.inspect(env.root)).toBeNull();
  });

  it('keeps the commit when only Git runs too long after it', async () => {
    const env = makeGitWorkspace();
    slowGit(env.root, { after: ['sleep 4'] });
    writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
    expect(await env.org.git.commit(['new.txt'], 'add new file', 'user:cli')).toMatchObject({ files: ['new.txt'],
      commit: git(env.root, 'rev-parse', 'HEAD'), note: '提交已完成。Git 在提交之后超过 2 秒仍未结束，已停止' });
    expect(git(env.root, 'status', '--porcelain')).toBe('');
  });

  it('does not take a commit that the user made meanwhile, whose files the index follows', async () => {
    // The project is a folder of a larger repository, as a package of a monorepo is.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agora-foreign-')));
    const repo = join(dir, 'mono'), app = join(repo, 'app'), odd = 'a*b :x [1].md';
    mkdirSync(app, { recursive: true });
    for (const [name, text] of Object.entries({ 'agora.config.yaml': 'version: 1\n', 'README.md': 'init\n', BUILD: '1\n', 'mine.txt': 'mine\n',
      [odd]: 'odd\n', 'CHANGELOG.md': 'one\ntwo\nthree\nfour\n' })) writeFileSync(join(app, name), text);
    writeFileSync(join(repo, 'VERSION'), '1\n');
    git(repo, 'init', '-q', '-b', 'dev'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'initial');
    const mock = new ScriptedMockAdapter({ onTurn: async () => {} });
    const org = openWorkspace({ workspaceId: 'ws-sub', rootDir: app, dbPath: join(dir, 'state.sqlite'),
      configFile: join(app, 'agora.config.yaml'), providers: { 'codex-app-server': mock, 'agy-acp': mock } });
    onTestFinished(async () => { await org.shutdown(); rmSync(dir, { recursive: true, force: true }); });
    // What the user has staged stays staged.
    writeFileSync(join(app, 'mine.txt'), 'staged by the user\n');
    git(app, 'add', 'mine.txt');
    writeFileSync(join(app, 'README.md'), 'changed by the member\n');
    writeFileSync(join(app, 'taken.txt'), 'agent work\n');
    writeFileSync(join(app, 'left.txt'), 'agent work\n');
    // Agora's commit holds the index, so the other one has an index of its own. It takes two of the member's files, renames
    // one, deletes one with an unusual name, and changes others in and above the project.
    slowGit(repo, { before: ['export GIT_INDEX_FILE="$(git rev-parse --absolute-git-dir)/other-index"', 'git read-tree HEAD', 'cd app',
      'git add README.md taken.txt', 'git mv CHANGELOG.md CHANGES.md', 'git rm -q --cached -- ' + JSON.stringify(odd),
      'echo 2 > BUILD', 'echo 2 > ../VERSION', 'git add BUILD ../VERSION', 'git commit -q -m "user: own commit"', 'sleep 4'] });
    await expect(org.git.commit(['README.md', 'taken.txt', 'left.txt'], 'update readme', 'user:cli')).rejects.toMatchObject({
      code: 'COMMIT_REJECTED', message: expect.stringContaining('其间 HEAD 被别的提交改动了') });
    expect(git(repo, 'log', '-1', '--format=%s')).toBe('user: own commit');
    // Anything else left staged would undo the other commit in the user's next one.
    expect(git(repo, 'diff', '--cached', '--name-status')).toBe('M\tapp/mine.txt');
    expect(git(app, 'status', '--porcelain', '--', 'left.txt')).toBe('?? app/left.txt');
  });
});

it('holds the directory of a commit that the daemon did not see through while Git still works there, and then frees it by itself', async () => {
  const env = makeGitWorkspace();
  const held = (id: string) => env.org.lockManager.acquire({ targetDir: env.root, intentId: id, taskId: id, attemptId: id, holderAgentId: 'user:cli' });
  const lock = held('commit-1');
  // Git has written the commit and given up the index. A hook of the user's still runs.
  mkdirSync(join(env.root, 'hooks'));
  writeFileSync(join(env.root, 'hooks/post-commit'), '#!/bin/sh\nsleep 2\n');
  chmodSync(join(env.root, 'hooks/post-commit'), 0o755);
  writeFileSync(join(env.root, 'README.md'), 'edited\n');
  const commit = spawn('git', ['-c', 'core.hooksPath=hooks', '-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
    'commit', '-q', '-m', 'docs', 'README.md'], { cwd: env.root, stdio: 'ignore' });
  const ended = new Promise((resolve) => commit.once('exit', resolve));
  await vi.waitFor(() => {
    if (existsSync(join(env.root, '.git/index.lock')) || git(env.root, 'log', '-1', '--format=%s') !== 'docs') throw new Error('Git still writes');
  }, { timeout: 5000 });
  let org = await env.restart();
  expect(org.lockManager.inspect(env.root)).toMatchObject({ intentId: 'commit-1', writeGeneration: lock.writeGeneration });
  await ended;
  await vi.waitFor(() => expect(org.lockManager.inspect(env.root)).toBeNull(), { timeout: 4000 });

  // After a power cut no Git process is left, only its index.lock. Git itself names that file when it is next used.
  held('commit-2');
  writeFileSync(join(env.root, '.git/index.lock'), '');
  org = await env.restart();
  expect(org.lockManager.inspect(env.root)).toBeNull();
  writeFileSync(join(env.root, 'README.md'), 'edited again\n');
  await expect(org.git.commit(['README.md'], 'docs: again', 'user:cli')).rejects.toThrow(/index\.lock/);
});

describe('the changes shown', () => {
  it('end after the first MiB of a larger diff, and say where the rest is', async () => {
    const env = makeGitWorkspace();
    const line = 'a line of generated output that goes on for a while\n';
    writeFileSync(join(env.root, 'README.md'), line.repeat(Math.ceil(2.5 * 1024 * 1024 / line.length)));
    const changes = await env.org.git.changes();
    expect(changes.status).toBe(' M README.md');
    expect(Buffer.byteLength(changes.diff)).toBeLessThan(1024 * 1024 + 300);
    expect(changes.diff).toMatch(/^diff --git a\/README.md b\/README.md[^]*…（改动共 \d+ 字节，以上只显示前 1 MiB。完整内容请在项目目录运行 git diff HEAD）$/);
    // A line is never cut in half.
    expect(changes.diff.split('\n').at(-2)).toBe('+' + line.trimEnd());
    // Unless it alone is longer than what is shown, such as minified code. Then no character is cut in half.
    writeFileSync(join(env.root, 'README.md'), '中'.repeat(700_000) + '\n');
    const long = (await env.org.git.changes()).diff.split('\n…（')[0]!;
    expect(Buffer.byteLength(long)).toBeGreaterThan(1024 * 1024 - 4);
    expect(long.endsWith('中')).toBe(true);
  });

  it('are those of the project, whatever repository the environment of the daemon names, with readable file names', async () => {
    const env = makeGitWorkspace();
    const other = join(env.dir, 'other');
    mkdirSync(other);
    git(other, 'init', '-b', 'elsewhere');
    writeFileSync(join(env.root, '设计说明.md'), '新的\n');
    // A daemon first started from a Git hook inherits these.
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    expect(await env.org.git.changes()).toMatchObject({ branch: 'dev', status: '?? 设计说明.md' });
  });

  it.runIf(process.platform === 'linux')('leave out the files with which a sandbox holds a place while a command runs', async () => {
    const env = makeGitWorkspace();
    writeFileSync(join(env.root, '.mcp.json'), '', { mode: 0o444 });
    expect((await env.org.git.changes()).status).toBe('');
    writeFileSync(join(env.root, 'a.txt'), 'new');
    expect((await env.org.git.changes()).status).toBe('?? a.txt');
  });
});
