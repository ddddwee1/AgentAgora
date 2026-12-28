import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { formatAgentActorKey } from '@agora/protocol';
import { PolicyForbiddenError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { conflict, invalid } from '../support.js';
import {
  runGit, probeGit, probeGitAsync, gitAsync, gitRaw, readGitLimited, type GitFailure, gitLimits, spoken, gitWorkingDirectories, heldBySandbox,
  trustRepository, forgetRepository, knownRepository, discoverRepository, refuseForeignSubmodules, NO_REPOSITORY, nestedRepository, ownTop,
} from './git.js';

/** What the checkout was when a task explicitly selected files that had changes before it. */
type CommitBase = { readonly head?: string; readonly branch?: string };

/** Git in the project directories: which repositories count, what changed there, and commits of named files. */
export class ProjectGit {
  /** The last commit queued in each checkout. */
  private readonly commits = new Map<string, Promise<unknown>>();
  /** Commits that Git makes now. */
  private readonly working = new Set<Promise<unknown>>();
  private stopping = false;

  constructor(private readonly store: WorkspaceStateStore, private readonly lockManager: DirectoryWriteLockManager) {}

  /** Starts no new commit and resolves when Git has finished those it makes, so that the store can close. */
  async stop(): Promise<void> {
    this.stopping = true;
    while (this.working.size) await Promise.allSettled([...this.working]);
  }

  /**
   * The Git folder of the project, for every Git command Agora runs there. It is found once and kept: a member could later
   * put a `.git` of their own into a project that is a directory of its repository.
   */
  trustRepository(): void {
    const root = this.store.project.rootDir;
    if (!existsSync(root)) return;
    const saved = this.store.getSetting<Record<string, { top: string; gitDir: string }>>('git.repositories');
    const known = saved?.[root];
    if (known && existsSync(known.top) && existsSync(known.gitDir)) return trustRepository(known.top, known.gitDir);
    // Looked for again: a project that had none may be a repository now.
    if (knownRepository(root)?.gitDir === NO_REPOSITORY) forgetRepository(root);
    // By itself: the directory may be a repository of its own inside that of another workspace, which is known already.
    const found = discoverRepository(root);
    if (!found) return;
    // Only a repository whose top holds the `.git` naming it, which no setting of the repository can move (ownTop).
    // Inside a known repository it counts only when it is one of its own (nestedRepository): a `.git` that a member put
    // into a folder of the outer repository does not change whose files those are.
    const outer = knownRepository(root);
    if (ownTop(found, root)) {
      const repository = outer ? nestedRepository(outer, found) ?? outer : found;
      this.store.setSetting('git.repositories', { ...saved, [root]: repository });
      trustRepository(repository.top, repository.gitDir);
    // Agora cannot stand by it, such as one whose settings put its work tree where no `.git` names it: Git finds none
    // there either, rather than that one again. Not saved: the next start looks again.
    } else if (!outer) trustRepository(root, NO_REPOSITORY);
  }

  /**
   * Commits in one checkout run one after another. Members that share it may commit at the same moment, and Git takes
   * the index of the checkout for each commit.
   */
  private async inTurn<T>(cwd: string, work: () => Promise<T>): Promise<T> {
    const key = await probeGitAsync(cwd, ['rev-parse', '--show-toplevel']) ?? resolve(cwd);
    const run = (this.commits.get(key) ?? Promise.resolve()).then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    this.commits.set(key, settled);
    void settled.then(() => { if (this.commits.get(key) === settled) this.commits.delete(key); });
    return run;
  }

  async changes() {
    const { projectId, rootDir: cwd } = this.store.project;
    const branch = runGit(cwd, ['branch', '--show-current']);
    let head: string | null = null;
    try { head = runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']); } catch { /* unborn branch */ }
    // A diff of any size, but no more than a screen and a page can hold. The rest stays a command away.
    const [status, diff] = await Promise.all([readGitLimited(cwd, ['status', '--porcelain', '-uall', '--', '.'], 256 * 1024),
      readGitLimited(cwd, ['diff', '--no-ext-diff', ...(head ? ['HEAD'] : []), '--', '.'], 1024 * 1024)]);
    // Porcelain names files from the top of the repository, and quotes unusual names.
    const top = runGit(cwd, ['rev-parse', '--show-toplevel']);
    const listed = status.text.split('\n').filter((line) => !/^\?\? [^"]/.test(line) || !heldBySandbox(join(top, line.slice(3)))).join('\n');
    const size = (part: { bytes: number; more: boolean }) => (part.more ? '超过 ' : '共 ') + part.bytes + ' 字节';
    return {
      projectId, branch, head,
      status: listed + (status.truncated ? '\n…（' + size(status) + '，完整列表请在项目目录运行 git status）' : ''),
      diff: diff.text + (diff.truncated ? '\n…（改动' + size(diff) + '，以上只显示前 1 MiB。完整内容请在项目目录运行 git diff' +
        (head ? ' HEAD' : '') + '）' : ''),
      tasks: this.store.listTasks().map(t => ({
        taskId: t.taskId, status: t.status, version: this.store.listArtifacts(t.taskId).at(-1)?.versionRef,
      })),
    };
  }

  async commitAttempt(agentId: string, attemptId: string, cwd: string, initial: Set<string>, files: string[], message: string,
    existing?: CommitBase) {
    const lock = this.store.listDirectoryLocks().find(l=>l.attemptId===attemptId && l.targetDir===resolve(cwd));
    if (lock?.status !== 'held' || lock.attemptId !== attemptId || lock.holderAgentId !== agentId ||
        lock.workspaceId !== this.store.workspaceId) throw new PolicyForbiddenError('This attempt does not hold the project lock');
    const task = this.store.getTask(lock.taskId)!;
    if (!existing && files.some(f=>initial.has(f)))
      throw new PolicyForbiddenError('Selected files already had changes when the attempt started. 已核对且获准提交这些已有改动时，逐项指定 files 并传 includeExisting:true，无需 git add。');
    return this.commitPaths(cwd, task.projectId, files, message, formatAgentActorKey(agentId), existing);
  }

  /** Commit only explicit paths. Unrelated staged and unstaged user changes stay untouched. */
  async commit(files: string[], message: string, actor: string) {
    const { projectId, rootDir: cwd } = this.store.project;
    const intentId = 'commit-' + randomUUID();
    const lock = this.lockManager.acquire({ targetDir: cwd, intentId, taskId: intentId,
      attemptId: intentId, holderAgentId: actor });
    try {
      return await this.commitPaths(cwd, projectId, files, message, actor);
    } finally {
      this.lockManager.release(cwd, lock.writeGeneration);
    }
  }

  /**
   * Releases the directories of commits that the daemon could not see through. No task and no record belongs to them,
   * so nobody could decide about them, and nobody has to: Git finishes the commit alone or leaves the branch as it was.
   * Returns whether Git still works on one.
   */
  releaseInterruptedCommits(): boolean {
    let busy = false, working: string[] | undefined | null = null;
    for (const { intentId, targetDir, writeGeneration } of this.store.listDirectoryLocks()) {
      if (!intentId.startsWith('commit-') || this.store.getExecutionIntent(intentId)) continue;
      // A Git process that works there: its hooks may still run, after Git has given up the index. After a power cut
      // none does, and a leftover index.lock stays for Git to name when it is next used.
      working ??= gitWorkingDirectories();
      const top = probeGit(targetDir, ['rev-parse', '--show-toplevel']) ?? resolve(targetDir);
      const index = probeGit(targetDir, ['rev-parse', '--git-path', 'index.lock']);
      const running = working ? working.some(dir => dir === top || dir.startsWith(top + sep))
        : !!index && existsSync(resolve(targetDir, index));
      if (running) busy = true;
      else this.lockManager.release(targetDir, writeGeneration, { intentId });
    }
    return busy;
  }

  private async commitPaths(cwd: string, projectId: string, files: string[], message: string, actor: string, existing?: CommitBase) {
    if (!files.length || !message.trim() || files.some(f => typeof f !== 'string' || !f.trim() ||
      f.startsWith('/') || f.split('/').some(s => !s || s === '.' || s === '..' || s === '.git'))) {
      invalid('INVALID_COMMIT', 'Specify individual project-relative paths and a commit message');
    }
    if (this.stopping) conflict('DAEMON_STOPPING', 'Daemon 正在停止，Git 操作留到重新启动以后');
    const run = this.inTurn(cwd, () => this.commitNow(cwd, projectId, files, message, actor, existing));
    this.working.add(run);
    try {
      return await run;
    } finally {
      this.working.delete(run);
    }
  }

  private async commitNow(cwd: string, projectId: string, files: string[], message: string, actor: string, existing?: CommitBase) {
    const git = (...args: string[]) => gitAsync(cwd, ['--literal-pathspecs', ...args]);
    // Before anything else: Git may look into each submodule while it commits.
    await refuseForeignSubmodules(cwd);
    // With nothing to commit, Git itself would show what changed, and look into submodules to do so.
    if (!await gitRaw(cwd, ['--literal-pathspecs', 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...files]))
      invalid('NOTHING_TO_COMMIT', '所选文件没有改动，无需提交');
    const paths = (await git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...files)).split('\0');
    if (files.some(f => !paths.includes(f)) || paths.some(f => f && !files.includes(f)))
      invalid('INVALID_COMMIT', 'Select individual tracked or untracked files');
    if (await git('diff', '--cached', '--name-only', '--', ...files))
      conflict('STAGED_CHANGES', 'Selected files contain staged user changes');
    const newFiles = (await git('ls-files', '--others', '--exclude-standard', '-z', '--', ...files)).split('\0').filter(Boolean);
    const before = await probeGitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (existing) {
      // Inside the checkout's commit queue, before touching the index.
      const branch=await probeGitAsync(cwd,['symbolic-ref','--quiet','HEAD']);
      if (!existing.branch || branch!=='refs/heads/'+existing.branch ||
          before!==(existing.head??null))
        conflict('COMMIT_BASE_CHANGED','分支或 HEAD 已变化。请重新核对版本和指定文件后再开一轮提交。');
    }
    if (newFiles.length) await git('add', '--intent-to-add', '--', ...newFiles);
    // New files that no commit took go back to untracked. Left as intended additions, they made the user's `git stash` fail.
    const untrack = async () => {
      let committed = new Set<string>();
      try { committed = new Set((await git('ls-tree', '--name-only', '-z', 'HEAD', '--', ...newFiles)).split('\0')); } catch { /* no commit yet */ }
      const back = newFiles.filter((file) => !committed.has(file)), taken = newFiles.filter((file) => committed.has(file));
      try {
        if (back.length) await git('rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...back);
        // A commit made meanwhile took them. The index follows it.
        if (taken.length) await git('reset', '-q', '--', ...taken);
      } catch { /* the commit error says more */ }
    };
    // Someone committed meanwhile, as the user may in a terminal of their own, and the commit took these files or others.
    // The index follows HEAD for them, or the user's next commit would undo them. A file the user staged meanwhile stays
    // as it is.
    // Paths from the top of the repository, which may hold the project in a folder; a rename counts as both of its paths.
    const follow = async () => {
      try {
        const top = await git('rev-parse', '--show-toplevel');
        const prefix = await git('rev-parse', '--show-prefix');
        const list = async (...args: string[]) =>
          (await gitRaw(top, ['--literal-pathspecs', ...args])).split('\0').filter(Boolean);
        const changed = before ? await list('diff', '--name-only', '-z', '--no-renames', before, 'HEAD') : [];
        const staged = new Set(before && changed.length
          ? await list('diff', '--cached', '--name-only', '-z', '--no-renames', before, '--', ...changed) : []);
        await gitAsync(top, ['--literal-pathspecs', 'reset', '-q', '--',
          ...new Set([...files.map((file) => prefix + file), ...changed.filter((file) => !staged.has(file))])]);
      } catch { /* the commit error says more */ }
    };
    let note: string | undefined;
    try {
      // Git runs beside the Daemon, which serves every workspace meanwhile. A commit of a large checkout, or one a signing
      // key waits for, may take long; past the limit Git is stopped together with what it started. No hook runs.
      await gitAsync(cwd, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...files], gitLimits.long);
    } catch (error) {
      const late = (error as GitFailure).code === 'ETIMEDOUT';
      const after = await probeGitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
      // Git may report an error after the commit is made. Then the files belong to it and stay in the index.
      if (after !== before) {
        if (!late) throw error;
        // Ours only when it carries our message on top of what was there. Someone else may have committed meanwhile.
        const ours = (await probeGitAsync(cwd, ['log', '-1', '--format=%B', 'HEAD']))?.trim() === message.trim() &&
          (await probeGitAsync(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^'])) === before;
        if (!ours) {
          await follow();
          conflict('COMMIT_REJECTED', '提交 ' + spoken(gitLimits.long) + '内没有完成。其间 HEAD 被别的提交改动了（现在是 ' + (after ?? '').slice(0, 12) +
            '），本次提交没有完成，Git 已停止。请在项目目录用 git log 和 git status 核对后再提交');
        }
        note = '提交已完成。Git 在提交之后超过 ' + spoken(gitLimits.long) + '仍未结束，已停止';
      } else {
        if (newFiles.length) await untrack();
        const said = String((error as { stderr?: unknown }).stderr ?? '').trim() || (error instanceof Error ? error.message : String(error));
        conflict('COMMIT_REJECTED', (late
          ? '提交 ' + spoken(gitLimits.long) + '内没有完成，没有提交任何内容，Git 和它启动的程序已停止。请用 git status 核对，' +
            '再在项目目录直接用 git commit 提交。'
          : '提交没有完成，文件保持原样。') + 'Git 的回复：' + said.slice(0, 2000));
      }
    }
    const commit = await git('rev-parse', 'HEAD');
    this.store.appendEvent('delivery.committed', { projectId, files, commit, actor,
      ...(existing && {includeExisting:true}) });
    return { projectId, files, commit, ...(note && { note }) };
  }
}
