import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptedTurnHandler } from '@agora/adapters/testing';
import { collaborate } from '../runtime/collaborate.js';
import { completionLine } from '../runtime/turn-stream.js';
import { UserWorkspace } from '../workspace.js';
import { gitAsync, gitLimits, readGitLimited, runGit } from '../worktree/git.js';
import { refuseDiscardedCopy } from '../worktree/worktree-manager.js';
import { git, makeGitWorkspace } from './reliability-fixtures.js';

type Env = ReturnType<typeof makeGitWorkspace>;
type Turn = Parameters<ScriptedTurnHandler>[0];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const done = (turn: Turn, text: string, taskId?: string) => turn.emit({ type: 'turn.completed', hostSessionId: turn.hostSessionId,
  turnId: turn.turnId, finalText: text + (taskId ? '\n' + completionLine(taskId) : ''), timestamp: Date.now() });
const failure = (error: () => unknown) => {
  try { error(); } catch (err) { return err as Error & { code?: string }; }
  throw new Error('expected a failure');
};
const failing = async (work: Promise<unknown>) => {
  try { await work; } catch (err) { return err as Error & { code?: string }; }
  throw new Error('expected a failure');
};
/** A hook that the first run of a new executable, which macOS checks, does not slow down. */
const hook = (root: string, name: string, ...lines: string[]) => {
  const file = join(root, '.git/hooks', name);
  writeFileSync(file, ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', ...lines, ''].join('\n'), { mode: 0o755 });
  execFileSync(file, { env: { ...process.env, WARM: '1' } });
};

describe('committing and reading changes', () => {
  it('leaves new files untracked when a hook refuses the commit, and says what the hook said', async () => {
    const env = makeGitWorkspace();
    const hook = join(env.root, '.git/hooks/pre-commit');
    writeFileSync(hook, '#!/bin/sh\necho "lint failed: brand-new.ts" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    writeFileSync(join(env.root, 'brand-new.ts'), 'export const x = 1;\n');
    writeFileSync(join(env.root, 'README.md'), 'changed by the user\n');
    const error = await failing(env.org.worktreeManager.commit('core', ['brand-new.ts'], 'feat: new', 'user:cli'));
    expect(error.code).toBe('COMMIT_REJECTED');
    expect(error.message).toContain('lint failed: brand-new.ts');
    // Left as an intended addition, the new file made the user's own `git stash` fail.
    expect(git(env.root, 'status', '--porcelain')).toBe('M README.md\n?? brand-new.ts');
    git(env.root, 'stash');
    expect(readFileSync(join(env.root, 'README.md'), 'utf8')).toBe('init\n');
    git(env.root, 'stash', 'pop');
    // The directory is free again, and the same commit goes through once the hook allows it.
    expect(env.org.lockManager.inspect(env.root)).toBeNull();
    rmSync(hook);
    expect((await env.org.worktreeManager.commit('core', ['brand-new.ts'], 'feat: new', 'user:cli')).files).toEqual(['brand-new.ts']);
    expect(git(env.root, 'status', '--porcelain')).toBe('M README.md');
  });

  describe('a hook past the time limit', () => {
    const limit = gitLimits.hooks;
    beforeEach(() => { gitLimits.hooks = 1500; });
    afterEach(() => { gitLimits.hooks = limit; });

    it('stops the hook with Git, commits nothing and leaves new files untracked', async () => {
      const env = makeGitWorkspace();
      const late = join(env.root, '.git/hook-finished');
      hook(env.root, 'pre-commit', 'sleep 4', 'touch "$(git rev-parse --git-dir)/hook-finished"');
      writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
      const before = git(env.root, 'rev-parse', 'HEAD');
      const error = await failing(env.org.worktreeManager.commit('core', ['new.txt'], 'add new file', 'user:cli'));
      expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
      expect(error.message).toContain('提交 2 秒内没有完成，没有提交任何内容。Git 和它启动的钩子已停止');
      expect(git(env.root, 'rev-parse', 'HEAD')).toBe(before);
      expect(git(env.root, 'status', '--porcelain')).toBe('?? new.txt');
      expect(env.org.lockManager.inspect(env.root)).toBeNull();
      // The hook went with Git. Running on, it would have finished by now.
      await sleep(4500);
      expect(existsSync(late)).toBe(false);
    }, 20_000);

    it('does not take a commit that the hook made for its own', async () => {
      const env = makeGitWorkspace();
      hook(env.root, 'pre-commit', 'git -c core.hooksPath=/dev/null commit -q --allow-empty -m "hook: bump build number"', 'sleep 4');
      writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
      const error = await failing(env.org.worktreeManager.commit('core', ['new.txt'], 'add new file', 'user:cli'));
      expect(error).toMatchObject({ code: 'COMMIT_REJECTED' });
      expect(error.message).toContain('其间 Git 钩子改动了 HEAD');
      expect(git(env.root, 'log', '-1', '--format=%s')).toBe('hook: bump build number');
      // Git gave the hook its index for the commit, so the hook's commit took the file. The index follows that commit.
      expect(git(env.root, 'show', 'HEAD:new.txt')).toBe('agent work');
      expect(git(env.root, 'status', '--porcelain')).toBe('');
    }, 20_000);

    it('keeps the commit when only a hook after it runs too long', async () => {
      const env = makeGitWorkspace();
      hook(env.root, 'post-commit', 'sleep 4');
      writeFileSync(join(env.root, 'new.txt'), 'agent work\n');
      const result = await env.org.worktreeManager.commit('core', ['new.txt'], 'add new file', 'user:cli');
      expect(result).toMatchObject({ files: ['new.txt'], commit: git(env.root, 'rev-parse', 'HEAD'),
        note: '提交已完成。提交之后运行的 Git 钩子超过 2 秒，已和 Git 一起停止' });
      expect(git(env.root, 'log', '-1', '--format=%s')).toBe('add new file');
      expect(git(env.root, 'status', '--porcelain')).toBe('');
    }, 20_000);
  });

  it('shows a diff larger than 1 MiB up to its first MiB, and says where the rest is', async () => {
    const env = makeGitWorkspace();
    const line = 'a line of generated output that goes on for a while\n';
    writeFileSync(join(env.root, 'README.md'), line.repeat(Math.ceil(2.5 * 1024 * 1024 / line.length)));
    const changes = await env.org.worktreeManager.changes('core');
    expect(changes.status).toBe(' M README.md');
    expect(Buffer.byteLength(changes.diff)).toBeLessThan(1024 * 1024 + 300);
    expect(changes.diff.startsWith('diff --git a/README.md b/README.md')).toBe(true);
    expect(changes.diff).toMatch(/…（改动共 \d+ 字节，以上只显示前 1 MiB。完整内容请在项目目录运行 git diff HEAD）$/);
    // A line is never cut in half.
    expect(changes.diff.split('\n').at(-2)).toBe('+' + line.trimEnd());
    // Unless it alone is longer than what is shown, such as minified code. Then no character is cut in half.
    writeFileSync(join(env.root, 'README.md'), '中'.repeat(700_000) + '\n');
    const long = (await env.org.worktreeManager.changes('core')).diff.split('\n…（')[0]!;
    expect(Buffer.byteLength(long)).toBeGreaterThan(1024 * 1024 - 4);
    expect(long.endsWith('中')).toBe(true);
    expect(long).not.toContain('\uFFFD');
  });

  it('stops a Git read that takes too long, also when something it started keeps the output open', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'slow-git-'));
    // A hook or helper that outlives Git holds the pipe open for 5 seconds.
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'd="$(dirname "$0")"', 'echo "$GIT_OPTIONAL_LOCKS" > "$d/locks"',
      'trap \'echo term > "$d/signal"; exit 0\' TERM', 'sleep 5 &', 'wait', ''].join('\n'), { mode: 0o755 });
    // macOS checks a new executable on its first run, which can take longer than the limit below.
    execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
    const path = process.env.PATH;
    process.env.PATH = bin + ':' + path;
    try {
      const started = performance.now();
      await expect(readGitLimited(bin, ['status'], 1024, 1024 * 1024, 1000)).rejects.toThrow('git status 超过 1 秒没有完成，已停止');
      expect(performance.now() - started).toBeLessThan(4500);
      // A read takes no optional locks, so a commit made meanwhile finds the index free.
      expect(readFileSync(join(bin, 'locks'), 'utf8').trim()).toBe('0');
      // Git is asked to stop first, so that it can remove its lock files.
      expect(readFileSync(join(bin, 'signal'), 'utf8').trim()).toBe('term');
    } finally {
      process.env.PATH = path;
    }
  });

  it('returns what Git wrote when Git has exited, though something it started keeps the output open', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'quick-git-'));
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'echo hello', 'sleep 3 &', 'exit 0', ''].join('\n'), { mode: 0o755 });
    execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
    const path = process.env.PATH;
    process.env.PATH = bin + ':' + path;
    try {
      const started = performance.now();
      expect(await readGitLimited(bin, ['status'], 1024, 1024 * 1024, 1000)).toMatchObject({ text: 'hello', truncated: false });
      expect(performance.now() - started).toBeLessThan(2500);
    } finally {
      process.env.PATH = path;
    }
  });

  it('returns output stopped for its size, even when the time limit passes before Git is gone', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'loud-git-'));
    // Ignores the polite stop, so the time limit passes before it is killed.
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', "trap '' TERM", 'head -c 3000000 /dev/zero', 'sleep 5', ''].join('\n'),
      { mode: 0o755 });
    execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
    const path = process.env.PATH;
    process.env.PATH = bin + ':' + path;
    try {
      expect(await readGitLimited(bin, ['diff'], 1024, 1024 * 1024, 1000)).toMatchObject({ truncated: true, more: true });
    } finally {
      process.env.PATH = path;
    }
  });

  it('lets Git only look, without taking the index for a moment, so that a commit beside it finds the index free', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'locks-git-'));
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'echo "locks=$GIT_OPTIONAL_LOCKS"', ''].join('\n'), { mode: 0o755 });
    execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
    const path = process.env.PATH;
    process.env.PATH = bin + ':' + path;
    try {
      expect(runGit(bin, ['status'])).toBe('locks=0');
      expect(await gitAsync(bin, ['status'])).toBe('locks=0');
    } finally {
      process.env.PATH = path;
    }
  });

  it('counts a Git that exited while the event loop was busy as finished, not as late', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'busy-git-'));
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', '[ -n "$WARM" ] && exit 0', 'echo done', ''].join('\n'), { mode: 0o755 });
    execFileSync(join(bin, 'git'), { env: { ...process.env, WARM: '1' } });
    const path = process.env.PATH;
    process.env.PATH = bin + ':' + path;
    try {
      const reading = readGitLimited(bin, ['status'], 1024, 1024 * 1024, 300);
      // The Daemon is busy past the time limit; Git has long finished.
      const until = performance.now() + 800;
      while (performance.now() < until) { /* busy */ }
      expect(await reading).toMatchObject({ text: 'done', truncated: false });
    } finally {
      process.env.PATH = path;
    }
  });

  it('works in the project whatever repository the daemon\'s environment names, and keeps file names readable', async () => {
    const env = makeGitWorkspace();
    const other = join(env.dir, 'other');
    mkdirSync(other);
    git(other, 'init', '-b', 'elsewhere');
    writeFileSync(join(env.root, '设计说明.md'), '新的\n');
    // A daemon first started from a Git hook inherits these.
    vi.stubEnv('GIT_DIR', join(other, '.git'));
    vi.stubEnv('GIT_WORK_TREE', other);
    try {
      const changes = await env.org.worktreeManager.changes('core');
      expect(changes.branch).toBe('dev');
      // Not "\350\256\276\350\256\241…".
      expect(changes.status).toBe('?? 设计说明.md');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('discarding the copy of a task that has ended', () => {
  function copyOf(env: Env, taskStatus: 'failed' | 'running' | 'succeeded' = 'failed') {
    const { store } = env.org;
    const pm = store.getPrincipal(store.getProject('core')!.pmAgentId!)!;
    const { waveId } = store.createWave({ goal: 'g' });
    const task = store.createTask({ waveId, projectId: 'core', assignee: 'core/named', title: 'work in a copy', acceptanceCriteria: 'ok' });
    const { worktree } = env.org.worktreeManager.createWorktree(pm, 'copy-' + task.taskId, { projectId: 'core', taskId: task.taskId, agentId: 'core/named' });
    store.updateTask(task.taskId, { status: taskStatus });
    return { pm, task, worktree, chief: store.getPrincipal('chief')! };
  }

  it('lets the project be archived again, and keeps committed and uncommitted work on a branch', () => {
    const env = makeGitWorkspace();
    const { pm, worktree, chief } = copyOf(env);
    writeFileSync(join(worktree.worktreePath, 'done.txt'), 'committed in the copy\n');
    git(worktree.worktreePath, 'add', '.');
    git(worktree.worktreePath, 'commit', '-m', 'half of it');
    writeFileSync(join(worktree.worktreePath, 'draft.txt'), 'never committed\n');
    writeFileSync(join(worktree.worktreePath, 'README.md'), 'edited in the copy\n');

    const refused = failure(() => env.org.topologyManager.setProjectStatus(chief, 'archive-1', { projectId: 'core', status: 'archived' }));
    expect(refused.message).toContain(worktree.worktreeId);
    expect(refused.message).toContain('agora worktree discard');

    const result = env.org.worktreeManager.discardWorktree(pm, 'discard-1', { worktreeId: worktree.worktreeId });
    expect(result).toMatchObject({ keptBranch: worktree.branchName, keptBranches: [worktree.branchName], savedChanges: true, worktree: { status: 'removed' } });
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(git(env.root, 'worktree', 'list', '--porcelain')).not.toContain(worktree.worktreePath);
    // Everything is still there, a `git switch` away.
    expect(git(env.root, 'show', worktree.branchName + ':draft.txt')).toBe('never committed');
    expect(git(env.root, 'show', worktree.branchName + ':done.txt')).toBe('committed in the copy');
    expect(git(env.root, 'show', worktree.branchName + ':README.md')).toBe('edited in the copy');
    expect(git(env.root, 'log', '-1', '--format=%s', worktree.branchName)).toContain('丢弃副本 ' + worktree.worktreeId);
    // The project itself is untouched.
    expect(git(env.root, 'status', '--porcelain')).toBe('');
    expect(env.org.store.getPrincipal('core/named')!.fileScope.writableRoots).not.toContain(worktree.worktreePath);
    // The same command again changes nothing.
    expect(env.org.worktreeManager.discardWorktree(pm, 'discard-1', { worktreeId: worktree.worktreeId }).replayed).toBe(true);
    // Without its copy, a rerun would write to the project itself.
    expect(failure(() => refuseDiscardedCopy(env.org.store, worktree.taskId))).toMatchObject({ code: 'WORKTREE_DISCARDED' });
    expect(env.org.topologyManager.setProjectStatus(chief, 'archive-2', { projectId: 'core', status: 'archived' }).project.status).toBe('archived');
  });

  it('removes the branch when the project already has all of it, and handles a copy deleted by hand', () => {
    const env = makeGitWorkspace();
    const first = copyOf(env);
    const clean = env.org.worktreeManager.discardWorktree(first.pm, 'discard-clean', { worktreeId: first.worktree.worktreeId });
    expect(clean).toMatchObject({ keptBranch: null, keptBranches: [], savedChanges: false });
    expect(git(env.root, 'branch', '--list', first.worktree.branchName)).toBe('');

    const second = copyOf(env);
    writeFileSync(join(second.worktree.worktreePath, 'kept.txt'), 'committed\n');
    git(second.worktree.worktreePath, 'add', '.');
    git(second.worktree.worktreePath, 'commit', '-m', 'kept');
    rmSync(second.worktree.worktreePath, { recursive: true, force: true });
    const gone = env.org.worktreeManager.discardWorktree(second.pm, 'discard-gone', { worktreeId: second.worktree.worktreeId });
    expect(gone).toMatchObject({ keptBranch: second.worktree.branchName, savedChanges: false, worktree: { status: 'removed' } });
    expect(git(env.root, 'show', second.worktree.branchName + ':kept.txt')).toBe('committed');
  });

  it('keeps what only the copy holds: ignored files, nested repositories, a locked copy', () => {
    const env = makeGitWorkspace();
    writeFileSync(join(env.root, '.gitignore'), '*.local\n.env\nnode_modules/\n');
    git(env.root, 'add', '.gitignore');
    git(env.root, 'commit', '-m', 'ignore');
    const { pm, worktree } = copyOf(env);
    const discard = (id: string, deleteIgnored = false) => env.org.worktreeManager.discardWorktree(pm, id, { worktreeId: worktree.worktreeId, deleteIgnored });
    // Rebuildable directories go without a word; files that someone wrote do not.
    mkdirSync(join(worktree.worktreePath, 'node_modules/x'), { recursive: true });
    writeFileSync(join(worktree.worktreePath, 'node_modules/x/index.js'), '');
    writeFileSync(join(worktree.worktreePath, '.env'), 'API_KEY=only-here\n');
    writeFileSync(join(worktree.worktreePath, 'notes.local'), 'hand-written\n');
    const ignored = failure(() => discard('ignored'));
    expect(ignored.code).toBe('WORKTREE_IGNORED_FILES');
    expect(ignored.message).toContain('.env');
    expect(ignored.message).toContain('notes.local');
    expect(ignored.message).not.toContain('node_modules');
    // A repository inside the copy keeps its own history, which no branch of the project can hold.
    const nested = join(worktree.worktreePath, 'vendor/lib');
    mkdirSync(nested, { recursive: true });
    git(nested, 'init', '-b', 'main');
    writeFileSync(join(nested, 'lib.c'), 'int x;\n');
    git(nested, 'add', '.');
    git(nested, 'commit', '-m', 'nested work');
    expect(failure(() => discard('nested', true)).message).toContain('vendor/lib');
    rmSync(nested, { recursive: true });
    // A copy locked with git worktree lock is left alone, uncommitted work included.
    writeFileSync(join(worktree.worktreePath, 'draft.txt'), 'draft\n');
    git(env.root, 'worktree', 'lock', worktree.worktreePath);
    expect(failure(() => discard('locked', true)).code).toBe('WORKTREE_LOCKED');
    expect(git(env.root, 'log', '-1', '--format=%s', worktree.branchName)).toBe('ignore');
    git(env.root, 'worktree', 'unlock', worktree.worktreePath);
    // Confirmed: the ignored files go, the draft stays on the branch.
    const result = discard('confirmed', true);
    expect(result).toMatchObject({ savedChanges: true, keptBranches: [worktree.branchName] });
    expect(result.deletedIgnored).toBe(3);
    expect(git(env.root, 'show', worktree.branchName + ':draft.txt')).toBe('draft');
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  it('keeps every commit that the project lacks, under a name that is free, also for a copy deleted by hand', () => {
    const env = makeGitWorkspace();
    const commit = (dir: string, file: string) => {
      writeFileSync(join(dir, file), file + '\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-m', file);
      return git(dir, 'rev-parse', 'HEAD');
    };
    // Work on the branch, then more on a detached HEAD, and a "-saved" branch that the user already has.
    const first = copyOf(env);
    const onBranch = commit(first.worktree.worktreePath, 'on-branch.txt');
    git(first.worktree.worktreePath, 'checkout', '-q', '--detach', 'HEAD~1');
    const detached = commit(first.worktree.worktreePath, 'detached.txt');
    git(env.root, 'branch', first.worktree.branchName + '-saved', 'HEAD');
    const theirs = git(env.root, 'rev-parse', first.worktree.branchName + '-saved');
    const kept = env.org.worktreeManager.discardWorktree(first.pm, 'd1', { worktreeId: first.worktree.worktreeId }).keptBranches;
    expect(kept).toEqual([first.worktree.branchName, first.worktree.branchName + '-saved-2']);
    expect(git(env.root, 'rev-parse', first.worktree.branchName)).toBe(onBranch);
    expect(git(env.root, 'rev-parse', first.worktree.branchName + '-saved-2')).toBe(detached);
    expect(git(env.root, 'rev-parse', first.worktree.branchName + '-saved')).toBe(theirs);

    // Commits on a detached HEAD in a copy that someone deleted: Git still knows its HEAD.
    const second = copyOf(env);
    git(second.worktree.worktreePath, 'checkout', '-q', '--detach');
    const lost = commit(second.worktree.worktreePath, 'only-here.txt');
    rmSync(second.worktree.worktreePath, { recursive: true, force: true });
    const saved = env.org.worktreeManager.discardWorktree(second.pm, 'd2', { worktreeId: second.worktree.worktreeId }).keptBranches;
    expect(saved).toEqual([second.worktree.branchName + '-saved']);
    expect(git(env.root, 'rev-parse', saved[0]!)).toBe(lost);

    // The project has its branch checked out: the branch stays, the copy goes.
    const third = copyOf(env);
    git(third.worktree.worktreePath, 'checkout', '-q', '--detach');
    git(env.root, 'checkout', '-q', third.worktree.branchName);
    const result = env.org.worktreeManager.discardWorktree(third.pm, 'd3', { worktreeId: third.worktree.worktreeId });
    expect(result).toMatchObject({ keptBranches: [third.worktree.branchName], worktree: { status: 'removed' } });
    expect(git(env.root, 'branch', '--show-current')).toBe(third.worktree.branchName);
  });

  it('counts work as kept only on a branch of the project, not on a detached checkout or under a name it did not make', () => {
    const env = makeGitWorkspace();
    const commit = (dir: string, file: string) => {
      writeFileSync(join(dir, file), file + '\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', file);
      return git(dir, 'rev-parse', 'HEAD');
    };
    // The project looks at the result detached, as `git checkout <commit>` or a rebase in progress does.
    const first = copyOf(env);
    const result = commit(first.worktree.worktreePath, 'result.txt');
    git(env.root, 'checkout', '-q', '--detach', first.worktree.branchName);
    expect(env.org.worktreeManager.discardWorktree(first.pm, 'd1', { worktreeId: first.worktree.worktreeId }).keptBranches)
      .toEqual([first.worktree.branchName]);
    git(env.root, 'checkout', '-q', 'dev');
    expect(git(env.root, 'branch', '--contains', result)).toContain(first.worktree.branchName);

    // A branch of the user's own holds the copy's HEAD: the work is safe there, and the receipt does not offer it for deletion.
    git(env.root, 'checkout', '-q', '-b', 'feature-x');
    commit(env.root, 'mine.txt');
    git(env.root, 'checkout', '-q', 'dev');
    const second = copyOf(env);
    git(second.worktree.worktreePath, 'checkout', '-q', '--detach', 'feature-x');
    expect(env.org.worktreeManager.discardWorktree(second.pm, 'd2', { worktreeId: second.worktree.worktreeId }).keptBranches).toEqual([]);
    expect(git(env.root, 'rev-parse', '--verify', 'feature-x')).not.toBe('');

    // A first attempt saved the work and removed the copy, then stopped. The second names what was saved.
    const third = copyOf(env);
    git(third.worktree.worktreePath, 'checkout', '-q', '--detach');
    const only = commit(third.worktree.worktreePath, 'only-here.txt');
    git(env.root, 'branch', third.worktree.branchName + '-saved', only);
    git(env.root, 'worktree', 'remove', '--force', third.worktree.worktreePath);
    expect(env.org.worktreeManager.discardWorktree(third.pm, 'd3', { worktreeId: third.worktree.worktreeId }).keptBranches)
      .toEqual([third.worktree.branchName + '-saved']);
  });

  it('reads branch names in full, and names a branch that the member made in the copy', () => {
    const env = makeGitWorkspace();
    const commit = (dir: string, file: string) => {
      writeFileSync(join(dir, file), file + '\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', file);
    };
    // A tag of the same name makes Git print the branch as `heads/…`.
    const first = copyOf(env);
    commit(first.worktree.worktreePath, 'work.txt');
    git(env.root, 'tag', first.worktree.branchName);
    expect(env.org.worktreeManager.discardWorktree(first.pm, 'd1', { worktreeId: first.worktree.worktreeId }).keptBranches)
      .toEqual([first.worktree.branchName]);
    // The member switched to a branch of its own making and committed there.
    const second = copyOf(env);
    git(second.worktree.worktreePath, 'switch', '-q', '-c', 'fix-by-agent');
    commit(second.worktree.worktreePath, 'fix.txt');
    expect(env.org.worktreeManager.discardWorktree(second.pm, 'd2', { worktreeId: second.worktree.worktreeId }))
      .toMatchObject({ keptBranches: [], workBranch: 'fix-by-agent' });
    expect(git(env.root, 'show', 'fix-by-agent:fix.txt')).toBe('fix.txt');
  });

  it('never runs the task of a discarded copy again, whatever put it back in the queue', async () => {
    const env = makeGitWorkspace();
    const { pm, task, worktree } = copyOf(env);
    env.org.worktreeManager.discardWorktree(pm, 'discard', { worktreeId: worktree.worktreeId });
    env.org.store.updateTask(task.taskId, { status: 'ready', bumpRevision: true });
    await env.org.runWave(task.waveId);
    expect(env.org.store.getTask(task.taskId)!.status).toBe('failed');
    expect(env.org.store.listAttempts(task.taskId)).toEqual([]);
    expect(env.org.store.getSetting<string>('turnError:' + task.taskId)).toContain('副本已丢弃');
  });

  it.each(['succeeded', 'cancelled', 'failed'] as const)('leaves a %s task alone after discarding its copy, while its goal goes on', async (status) => {
    const env = makeGitWorkspace();
    const { store } = env.org;
    const { pm, task, worktree } = copyOf(env, status === 'cancelled' ? 'failed' : status);
    if (status === 'cancelled') store.updateTask(task.taskId, { status });
    store.setSetting('turnError:' + task.taskId, 'its own reason');
    env.org.worktreeManager.discardWorktree(pm, 'discard', { worktreeId: worktree.worktreeId });
    store.createTask({ waveId: task.waveId, projectId: 'cli', assignee: 'cli/a', title: 'other work', acceptanceCriteria: 'ok' });
    await env.org.runWave(task.waveId);
    expect(store.getTask(task.taskId)!.status).toBe(status);
    expect(store.getSetting('turnError:' + task.taskId)).toBe('its own reason');
  });

  it('refuses to reopen a finished root whose copy was discarded, though a reply came after its last turn', () => {
    const env = makeGitWorkspace();
    const { store } = env.org;
    const { pm, task, worktree } = copyOf(env);
    const attempt = store.createAttempt({ taskId: task.taskId, taskRevision: task.revision, turnId: 'turn-root', executorAgentId: 'core/named' });
    store.updateAttemptStatus(attempt.attemptId, 'succeeded');
    store.updateTask(task.taskId, { status: 'succeeded' });
    store.updateWave(task.waveId, { status: 'succeeded' });
    env.clock.advance(1000);
    const reply = store.createTask({ waveId: task.waveId, projectId: 'core', assignee: 'core/named', title: 'late reply', acceptanceCriteria: 'ok',
      status: 'succeeded', helper: { parent: task.taskId, parentRevision: task.revision, action: 'ask', background: true } });
    const replied = store.createAttempt({ taskId: reply.taskId, taskRevision: reply.revision, turnId: 'turn-reply', executorAgentId: 'core/named' });
    store.updateAttemptStatus(replied.attemptId, 'succeeded');
    store.markArtifactDelivered(store.createArtifact({ taskId: reply.taskId, attemptId: replied.attemptId, kind: 'report', versionRef: 'v1', checksPassed: null }).artifactId);
    env.org.worktreeManager.discardWorktree(pm, 'discard-root', { worktreeId: worktree.worktreeId });
    expect(failure(() => env.org.waitGroupEngine.unpauseTask('user:cli', 'resume-root', task.taskId))).toMatchObject({ code: 'WORKTREE_DISCARDED' });
    expect(store.getTask(task.taskId)!.status).toBe('succeeded');
  });

  it('refuses while the task still runs', () => {
    const env = makeGitWorkspace();
    const { pm, worktree, task } = copyOf(env, 'running');
    const refused = failure(() => env.org.worktreeManager.discardWorktree(pm, 'discard-early', { worktreeId: worktree.worktreeId }));
    expect(refused.code).toBe('WORKTREE_TASK_ACTIVE');
    expect(refused.message).toContain(task.taskId);
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });
});

describe('a task that changes hands or loses a branch', () => {
  it('runs on the member it was given to while it waited for a slot', async () => {
    const yaml = ['runtime: { maxResidentProcesses: 2 }', 'projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }', '    workers:',
      ...['a', 'b', 'c', 'd'].map((w) => '      ' + w + ': { adapter: codex-app-server }')].join('\n') + '\n';
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    const ran: string[] = [];
    let refused = '';
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId, me = store.getPrincipal(who)!;
      ran.push(id + ' by ' + who);
      if (id === 'owner' && store.listAttempts('owner').length === 1) {
        const child = (collaborate(org, me, 'd', { action: 'delegate', agent: 'core/c', text: 'part' }) as { taskIds: string[] }).taskIds[0]!;
        // The child now waits for an idle session to close before it can start.
        await sleep(150);
        collaborate(org, me, 'adj', { action: 'adjust', taskIds: [child], agent: 'core/d' });
      } else if (id !== 'owner') {
        try { collaborate(org, me, 'm' + id, { action: 'message', agent: 'core/a', text: 'hi' }); } catch (err) { refused = (err as Error).message; }
      }
      done(turn, 'ok', id);
    });
    store.createWave({ waveId: 'w0', goal: 'warm' });
    store.createTask({ taskId: 'warm', waveId: 'w0', projectId: 'core', title: 'warm', assignee: 'core/b', acceptanceCriteria: 'ok', readOnly: true });
    await org.runWave('w0');
    const close = env.mock.closeSession.bind(env.mock);
    // A normal shutdown of an engine takes this long.
    (env.mock as unknown as { closeSession: (id: string) => Promise<void> }).closeSession = async (id) => { await sleep(400); return close(id); };
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'o', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const summary = await org.runWave('wv');
    const child = store.listTasks({ waveId: 'wv' }).find((t) => t.helper)!;
    expect(child.assignee).toBe('core/d');
    expect(store.listAttempts(child.taskId).map((a) => a.executorAgentId)).toEqual(['core/d']);
    expect(ran).toContain(child.taskId + ' by core/d');
    expect(ran).not.toContain(child.taskId + ' by core/c');
    expect(refused).toBe('');
    expect(summary.status).toBe('succeeded');
  });

  it('lets an owner finish the turn in which a required branch fails, and keeps its answer without counting it as delivered', async () => {
    const yaml = ['projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }', '    workers:',
      ...['a', 'b', 'c'].map((w) => '      ' + w + ': { adapter: codex-app-server }')].join('\n') + '\n';
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0, toolCall = 'not tried';
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        if (++ownerTurns === 1) {
          const me = store.getPrincipal('core/a')!;
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        await ownerHold;
        try {
          collaborate(org, store.getPrincipal('core/a')!, 'm1', { action: 'message', agent: 'core/c', text: 'thanks' });
          toolCall = 'accepted';
        } catch (err) { toolCall = (err as Error).message; }
        return done(turn, 'FINAL ANSWER of the owner', 'owner');
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const result = new UserWorkspace(org).run('wv') as Promise<{ status: string; reason: string; resumeOwner?: string;
      deliveries: { taskId: string; status: string; evidence?: string; turnError?: string; verdict?: string }[] }>;
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    await vi.waitFor(() => expect(store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!.status).toBe('failed'), 5000);
    await sleep(100);
    // Failed in the middle of its turn, the owner lost its tools and its answer.
    expect(store.getTask('owner')!.status).toBe('running');
    releaseOwner();
    const summary = await result;
    expect(toolCall).toBe('accepted');
    expect(summary).toMatchObject({ status: 'failed', reason: 'required_failed' });
    const owner = summary.deliveries.find((d) => d.taskId === 'owner')!;
    expect(owner.status).toBe('failed');
    expect(owner.evidence?.startsWith('FINAL ANSWER of the owner')).toBe(true);
    expect(owner.verdict).toBeUndefined();
    expect(owner.turnError).toBe('必需的协作任务失败，本任务未完成。负责人本轮的回答已保存，未计为交付');
    expect(store.listArtifacts('owner').map((a) => a.verdict)).toEqual(['pending']);
    expect(store.listDirectoryLocks()).toEqual([]);
  });

  it('still fails that owner when its turn ends unknown and is later accepted', async () => {
    const yaml = ['projects:', '  core:', '    rootDir: .', '    pm: { adapter: codex-app-server }', '    workers:',
      ...['a', 'b', 'c'].map((w) => '      ' + w + ': { adapter: codex-app-server }')].join('\n') + '\n';
    const env = makeGitWorkspace({ yaml });
    const { org } = env, { store } = org;
    let releaseOwner!: () => void, failSlow!: () => void, ownerTurns = 0;
    const ownerHold = new Promise<void>((resolve) => { releaseOwner = resolve; });
    const slowHold = new Promise<void>((resolve) => { failSlow = resolve; });
    env.setTurnHandler(async (turn) => {
      const who = turn.hostSessionId.split(':')[1]!, id = org.getActiveExecutionContextForAgent(who)!.taskId;
      if (who === 'core/a') {
        if (++ownerTurns === 1) {
          const me = store.getPrincipal('core/a')!;
          collaborate(org, me, 'd1', { action: 'delegate', agent: 'core/b', text: 'slow part' });
          collaborate(org, me, 'd2', { action: 'delegate', agent: 'core/c', text: 'fast part' });
          return done(turn, 'delegated');
        }
        await ownerHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_PROCESS_EXITED', message: 'exited',
          retriable: true, executionOutcomeUnknown: true, timestamp: Date.now() });
      }
      if (who === 'core/b') {
        await slowHold;
        return turn.emit({ type: 'turn.failed', hostSessionId: turn.hostSessionId, turnId: turn.turnId, code: 'CODEX_TURN_FAILED', message: 'boom',
          retriable: false, timestamp: Date.now() });
      }
      done(turn, 'fast result', id);
    });
    store.createWave({ waveId: 'wv', goal: 'g' });
    store.createTask({ taskId: 'owner', waveId: 'wv', projectId: 'core', title: 'owner', assignee: 'core/a', acceptanceCriteria: 'ok' });
    const first = org.runWave('wv');
    await vi.waitFor(() => expect(ownerTurns).toBe(2), 8000);
    failSlow();
    await vi.waitFor(() => expect(store.listTasks({ waveId: 'wv' }).find((t) => t.assignee === 'core/b')!.status).toBe('failed'), 5000);
    releaseOwner();
    expect(await first).toMatchObject({ status: 'awaiting_human', reason: 'needs_reconciliation' });
    const intentId = store.listExecutionIntents({ taskId: 'owner' }).at(-1)!.intentId;
    org.reconciliationManager.reconcile('user:cli', 'look', { intentId, action: 'observe', confirmedStopEvidence: 'stopped_clean' });
    org.reconciliationManager.reconcile('user:cli', 'accept', { intentId, action: 'accept' });
    expect(store.getTask('owner')!.status).toBe('awaiting_review');
    expect(await org.runWave('wv')).toMatchObject({ status: 'failed', reason: 'required_failed' });
    expect(store.getTask('owner')!.status).toBe('failed');
    expect(ownerTurns).toBe(2);
  });
});
