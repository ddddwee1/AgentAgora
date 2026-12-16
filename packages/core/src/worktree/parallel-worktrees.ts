import { conflict } from '../support.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Artifact } from '@agora/protocol';
import type { AutomaticTree } from './automatic-tree.js';
export type { AutomaticTree } from './automatic-tree.js';
import {
  WorktreeSimulatedCrashError,
  isWorktreeOperationUnsettled,
  type WorktreeManager,
  type WorktreeOperationCrashPoint,
} from './worktree-manager.js';
import type { MemberRuntime } from '../org/runtime.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';

interface TreeRuntime extends Pick<MemberRuntime, 'config' | 'store'> {
  readonly policyGate: Pick<MemberRuntime['policyGate'], 'projectCoordinator'>;
  readonly worktreeManager: Pick<WorktreeManager,
    'assertWorktreeBranch' | 'createWorktree' | 'mergeWorktree' | 'cleanupWorktree' | 'dirtyPaths' |
    'findUnsettledOperation' | 'markOperationActive' | 'markOperationInactive'>;
  readonly lockManager: Pick<DirectoryWriteLockManager, 'inspect' | 'acquire' | 'release' | 'markReconciliationProtected'>;
  isReadOnlyTask(task: StoredTask): boolean;
}
import type { StoredTask, StoredWave } from '../store/state-store.js';
import { AgoraCoreError } from '../errors.js';
import {
  runGit, probeGit, readGitBranchState, hasGitInProgressOperation, listDependencyLockfiles, writePrepareDepsReceipt, isProcessAlive,
} from './git.js';
import {
  collectObligationRequiredShas,
  getMergeReacceptanceObligations,
  markMergeReacceptanceRejected,
  setRejectedMergeReacceptanceObligation,
} from './reacceptance.js';

function head(dir: string) { return runGit(dir, ['rev-parse', 'HEAD']); }
function branch(dir: string) { return runGit(dir, ['symbolic-ref', '--quiet', 'HEAD']); }
function dirty(dir: string) { return !!runGit(dir, ['status', '--porcelain', '--untracked-files=normal']); }

class InstallInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallInterruptedError';
  }
}

class InstallCleanExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallCleanExitError';
  }
}

interface InstallLifecycleHooks {
  readonly onBeforeSpawn?: () => void;
  readonly onPidSpawned?: (pid: number) => void;
  readonly onChildExited?: () => void;
}

const MAX_INSTALL_STDERR_CHARS = 4096;

async function installDependencies(
  root: string,
  signal?: AbortSignal,
  hooks?: InstallLifecycleHooks,
) {
  const locks = listDependencyLockfiles(root);
  for (const file of locks) {
    const cwd = dirname(join(root, file));
    try {
      statSync(join(cwd, 'package.json'));
    } catch (statErr) {
      const code = (statErr as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') continue;
      throw statErr;
    }
    if (signal?.aborted) {
      throw new InstallInterruptedError(file + ' 依赖准备已中断');
    }
    // Persist `processStopped=false` strictly BEFORE spawning each child process.
    try {
      hooks?.onBeforeSpawn?.();
    } catch (preSpawnErr) {
      throw new InstallInterruptedError(
        `${file} 依赖准备启动前持久化状态失败：${preSpawnErr instanceof Error ? preSpawnErr.message : String(preSpawnErr)}`,
      );
    }
    const pnpm = file === 'pnpm-lock.yaml';
    const command = pnpm ? 'pnpm' : 'npm';
    const args = pnpm ? ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile']
      : ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
    await new Promise<void>((resolveInstall, rejectInstall) => {
      if (signal?.aborted) {
        rejectInstall(new InstallInterruptedError(file + ' 依赖准备已中断'));
        return;
      }
      const child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, CI: 'true', GIT_TERMINAL_PROMPT: '0' },
      });
      // Explicitly drain stderr with a bounded diagnostic tail so large warnings never fill the OS pipe buffer and deadlock.
      let stderrTail = '';
      child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stderrTail.length < MAX_INSTALL_STDERR_CHARS) {
          stderrTail += text.slice(0, MAX_INSTALL_STDERR_CHARS - stderrTail.length);
        }
      });
      child.stderr?.resume();

      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        child.stderr?.destroy();
        if (err) rejectInstall(err);
        else resolveInstall();
      };
      const onAbort = () => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        done(new InstallInterruptedError(file + ' 依赖准备已中断'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        done(new InstallInterruptedError(file + ' 依赖准备超时中断，请检查本机包管理器、网络和锁文件后核对恢复'));
      }, 180_000);
      timer.unref();

      // Register spawned PID strictly without swallowing persistence failures; terminate child & enter unknown protection if registration fails.
      if (typeof child.pid === 'number' && child.pid > 0) {
        try {
          hooks?.onPidSpawned?.(child.pid);
        } catch (pidErr) {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          done(
            new InstallInterruptedError(
              `${file} 依赖准备登记子进程 PID 失败：${pidErr instanceof Error ? pidErr.message : String(pidErr)}`,
            ),
          );
          return;
        }
      }

      child.once('error', () => {
        if (settled) return;
        try {
          hooks?.onChildExited?.();
        } catch (exitPersistErr) {
          done(
            new InstallInterruptedError(
              `${file} 依赖准备子进程退出状态落盘失败：${exitPersistErr instanceof Error ? exitPersistErr.message : String(exitPersistErr)}`,
            ),
          );
          return;
        }
        done(new InstallCleanExitError(file + ' 依赖准备失败，请检查本机包管理器、网络和锁文件后恢复任务'));
      });
      child.once('exit', (code, exitSignal) => {
        if (settled) return;
        try {
          hooks?.onChildExited?.();
        } catch (exitPersistErr) {
          done(
            new InstallInterruptedError(
              `${file} 依赖准备子进程退出状态落盘失败：${exitPersistErr instanceof Error ? exitPersistErr.message : String(exitPersistErr)}`,
            ),
          );
          return;
        }
        if (code === 0 && !exitSignal) done();
        else if (exitSignal) done(new InstallInterruptedError(file + ' 依赖准备被信号中断 (' + exitSignal + ')'));
        else {
          const detail = stderrTail.trim() ? `（${stderrTail.trim().slice(0, 200)}）` : '';
          done(new InstallCleanExitError(file + ' 依赖准备失败，请检查本机包管理器、网络和锁文件后恢复任务' + detail));
        }
      });
    });
  }
}

function checks(root: string) {
  const file = join(root, 'package.json');
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const scripts = JSON.parse(readFileSync(file, 'utf8')).scripts;
      const pm = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
      return ['build', 'test', 'test:regression', 'test:remote'].filter(s => scripts?.[s]).map(s => pm + ' run ' + s);
    }
  } catch { /* Non-Node repositories supply their own checks. */ }
  return [];
}

export class ParallelWorktrees {
  constructor(private readonly org: TreeRuntime) {}
  private get store() { return this.org.store; }

  state(id: string) { return this.store.getSetting<AutomaticTree>('autoTree:' + id); }

  private save(id: string, data: AutomaticTree) { this.store.setSetting('autoTree:' + id, data); }

  private checkout(task: StoredTask, data: AutomaticTree) {
    const wt = this.store.getWorktreeRecord(data.id);
    if (!wt || wt.taskId !== task.taskId || wt.agentId !== task.assignee || wt.worktreePath !== task.targetDir ||
        !['active', 'merged', 'conflict'].includes(wt.status)) throw new Error('任务已不再绑定该工作副本');
    this.org.worktreeManager.assertWorktreeBranch(wt);
    return wt;
  }

  private block(task: StoredTask, data: AutomaticTree, error: unknown) {
    const issue = error instanceof AgoraCoreError ? error.code + ' · ' + error.message :
      error instanceof Error && !('cmd' in error) ? error.message : 'Git 状态已改变，请检查分支和工作副本';
    this.store.transaction(() => {
      const live = this.store.getTask(task.taskId);
      if (!live || !['pending', 'ready'].includes(live.status)) return;
      this.save(task.taskId, { ...data, issue });
      this.store.updateTask(task.taskId, { status: 'paused', prePauseStatus: live.status, pausedAt: Date.now() });
      this.store.appendEvent('worktree.blocked', { taskId: task.taskId, agentId: task.assignee, worktreeId: data.id, issue });
    });
  }

  assertBound(task: StoredTask, root: string) {
    const assigned = this.store.listWorktreeRecords({ projectId: task.projectId })
      .find(w => w.worktreePath === root && w.status !== 'removed');
    if (assigned && (assigned.taskId !== task.taskId || assigned.agentId !== task.assignee)) {
      throw new AgoraCoreError('WORKTREE_TASK_MISMATCH', 403, '不能使用其他任务的工作副本');
    }
    const auto = this.state(task.taskId);
    const taskWorktrees = this.store.listWorktreeRecords({ taskId: task.taskId }).filter(w => w.status !== 'removed');
    const worktreeIds = new Set<string>([
      ...(auto ? [auto.id] : []),
      ...(assigned ? [assigned.worktreeId] : []),
      ...taskWorktrees.map(w => w.worktreeId),
    ]);
    let unsettled = this.org.worktreeManager.findUnsettledOperation({
      taskId: task.taskId,
      targetDir: root,
    });
    if (!unsettled) {
      for (const worktreeId of worktreeIds) {
        unsettled = this.org.worktreeManager.findUnsettledOperation({ worktreeId });
        if (unsettled) break;
      }
    }
    if (unsettled) {
      conflict('WORKTREE_OPERATION_UNKNOWN',
        `工作副本操作 "${unsettled.intentId}" (${unsettled.operationType}) 处于 "${unsettled.phase}" 状态，请核对后再继续`);
    }
    if (auto) {
      const wt = this.checkout(task, auto);
      if (!auto.prepared || wt.worktreePath !== root || (auto.verify && auto.prepared !== auto.verify)) {
        conflict('WORKTREE_NOT_PREPARED', '工作副本尚未完成初始化');
      }
    }
  }

  private allocate(wave: StoredWave, tasks: StoredTask[]) {
    if (Math.min(wave.budget.maxParallelBranches, this.org.config.runtime.concurrency.worker) < 2) return;
    const groups = new Map<string, StoredTask[]>();
    for (const task of tasks) {
      if (task.status !== 'ready' || this.org.isReadOnlyTask(task) || this.state(task.taskId) || this.store.getSetting('compare:' + task.taskId) ||
          this.store.listAttempts(task.taskId).length) continue;
      const project = this.store.getProject(task.projectId);
      const member = this.store.getPrincipal(task.assignee);
      if (!project || !['active', 'draining'].includes(project.status) || !member?.active ||
          !member.fileScope.writableRoots.includes(project.rootDir) ||
          (task.targetDir && task.targetDir !== project.rootDir)) continue;
      if (!existsSync(project.rootDir)) continue;
      const root = realpathSync(project.rootDir);
      const group = groups.get(root) ?? [];
      group.push(task);
      groups.set(root, group);
    }
    for (const [root, group] of groups) {
      if (new Set(group.map(t => t.assignee)).size < 2 || this.org.lockManager.inspect(root)) continue;
      let ref: string;
      try {
        if (runGit(root, ['rev-parse', '--show-toplevel']) !== root || dirty(root)) continue;
        ref = branch(root);
        head(root);
      } catch { continue; } // Unborn, detached or non-Git checkout: the regular directory lock serializes writers.
      this.store.transaction(() => {
        for (const task of group) {
          const pm = this.org.policyGate.projectCoordinator(task.projectId);
          const { worktree } = this.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
            projectId: task.projectId, taskId: task.taskId, agentId: task.assignee,
          });
          this.save(task.taskId, { id: worktree.worktreeId, branch: ref });
        }
      });
    }
  }

  /** Explicitly prepares a task's automatic worktree with durable intent journaling (also used by fault tests). */
  async prepareTask(
    taskId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly crashPoint?: WorktreeOperationCrashPoint;
      readonly installDeps?: (root: string, signal?: AbortSignal) => Promise<void>;
      readonly writeDepsReceipt?: typeof writePrepareDepsReceipt;
      readonly simulatedProcessPid?: number;
    } = {},
  ): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error('Task not found: ' + taskId);
    const data = this.state(taskId);
    if (!data) throw new Error('Task has no automatic worktree: ' + taskId);
    await this.prepare(task, data, options.signal, options);
  }

  private async prepare(
    task: StoredTask,
    data: AutomaticTree,
    signal?: AbortSignal,
    options?: {
      readonly crashPoint?: WorktreeOperationCrashPoint;
      readonly installDeps?: (root: string, signal?: AbortSignal) => Promise<void>;
      readonly writeDepsReceipt?: typeof writePrepareDepsReceipt;
      readonly simulatedProcessPid?: number;
    },
  ) {
    const wt = this.checkout(task, data);
    const dir = wt.worktreePath;
    const version = data.verify ?? wt.baseCommitSha;
    const unsettled = this.org.worktreeManager.findUnsettledOperation({
      worktreeId: wt.worktreeId,
      taskId: task.taskId,
      targetDir: dir,
    });
    if (unsettled) {
      conflict('WORKTREE_OPERATION_UNKNOWN',
        `工作副本操作 "${unsettled.intentId}" (${unsettled.operationType}) 处于 "${unsettled.phase}" 状态，禁止盲目重试`);
    }
    if (data.prepared === version) return;

    const inProgressBefore = hasGitInProgressOperation(dir);
    if (inProgressBefore) {
      conflict('WORKTREE_OPERATION_UNKNOWN', `副本存在进行中的 Git 操作 "${inProgressBefore}"，已保留现场`);
    }
    const initialBranchState = readGitBranchState(dir);
    if (!initialBranchState.ok) {
      conflict('WORKTREE_OPERATION_UNKNOWN', `无法读取工作副本 "${wt.worktreeId}" 分支状态：${initialBranchState.error}`);
    }
    const originalBranch = initialBranchState.branch;
    const originalHeadSha = head(dir);
    const intentId = 'prepare-' + randomUUID();

    // Phase 1 (Committed BEFORE any Git/dependency mutation): acquire lock + persist operation intent!
    const lock = this.store.transaction(() => {
      const raceUnsettled = this.org.worktreeManager.findUnsettledOperation({
        worktreeId: wt.worktreeId,
        taskId: task.taskId,
        targetDir: dir,
      });
      if (raceUnsettled) {
        conflict('WORKTREE_OPERATION_UNKNOWN',
          `工作副本操作 "${raceUnsettled.intentId}" (${raceUnsettled.operationType}) 处于 "${raceUnsettled.phase}" 状态，禁止盲目重试`);
      }
      const acquired = this.org.lockManager.acquire({
        targetDir: dir,
        taskId: task.taskId,
        holderAgentId: task.assignee,
        intentId,
        attemptId: intentId,
      });
      this.store.createWorktreeOperationIntent({
        intentId,
        operationType: 'prepare',
        worktreeId: wt.worktreeId,
        taskId: task.taskId,
        projectId: task.projectId,
        targetDir: dir,
        writeGeneration: acquired.writeGeneration,
        holderAgentId: task.assignee,
        originalBranch,
        originalHeadSha,
        approvedSha: data.approved ?? null,
        targetVersion: version,
        phase: 'prepared_intent',
        depsReceipt: null,
        processPid: null,
        processStopped: true,
      });
      this.store.appendEvent('worktree.operation_started', {
        intentId,
        operationType: 'prepare',
        worktreeId: wt.worktreeId,
        taskId: task.taskId,
        targetDir: dir,
        writeGeneration: acquired.writeGeneration,
        originalBranch,
        originalHeadSha,
        targetVersion: version,
      });
      return acquired;
    });

    if (options?.crashPoint === 'after_intent_before_git') {
      throw new WorktreeSimulatedCrashError('prepare', options.crashPoint, intentId);
    }

    const owner = { intentId, holderAgentId: task.assignee };

    const settleCleanFailure = (reason: string): void => {
      this.store.transaction(() => {
        this.store.updateWorktreeOperationIntent(intentId, {
          phase: 'failed_clean',
          outcomeNote: reason,
          processPid: null,
          processStopped: true,
        });
        const released = this.org.lockManager.release(dir, lock.writeGeneration, owner);
        if (!released) {
          conflict('WORKTREE_LOCK_RELEASE_FAILED', `Failed to release prepare lock on "${dir}" for "${intentId}"`);
        }
      });
    };

    const protectUnknown = (reason: string, processStopped: boolean): void => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          this.store.transaction(() => {
            const current = this.store.getWorktreeOperationIntent(intentId);
            // Never regress an already-settled terminal intent back to `unknown`.
            if (!current || !isWorktreeOperationUnsettled(current.phase)) {
              return;
            }
            this.org.lockManager.markReconciliationProtected(dir, lock.writeGeneration);
            this.store.updateWorktreeOperationIntent(intentId, {
              phase: 'unknown',
              outcomeNote: reason,
              processStopped,
              ...(processStopped ? { processPid: null } : {}),
            });
            this.store.appendEvent('worktree.operation_unknown', {
              intentId,
              operationType: 'prepare',
              worktreeId: wt.worktreeId,
              taskId: task.taskId,
              targetDir: dir,
              writeGeneration: lock.writeGeneration,
              reason,
            });
          });
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr;
    };

    let settledCleanly = false;
    let enteredExecuting = false;
    let enteredVerifyingOrSettlement = false;
    let trackedChildPid: number | null = options?.simulatedProcessPid ?? null;
    let installReturnedCleanly = false;
    this.org.worktreeManager.markOperationActive(intentId);
    try {
      // Pre-mutation clean guards (nothing mutated yet -> safe to release lock cleanly on failure,
      // and guarded inside try/catch so git timeouts or failed_clean DB errors transition safely to `unknown`!)
      if (dirty(dir)) {
        const reason = '副本存在未提交修改，已保留现场';
        settleCleanFailure(reason);
        settledCleanly = true;
        throw new Error(reason);
      }
      if (!data.verify && head(dir) !== version) {
        const reason = '副本版本与待验证版本不一致';
        settleCleanFailure(reason);
        settledCleanly = true;
        throw new Error(reason);
      }

      this.store.updateWorktreeOperationIntent(intentId, {
        phase: 'executing',
        processStopped: false,
        ...(trackedChildPid !== null ? { processPid: trackedChildPid } : {}),
      });
      enteredExecuting = true;
      if (data.verify && head(dir) !== version) runGit(dir, ['merge', '--ff-only', version]);
      if (head(dir) !== version) throw new Error('副本版本与待验证版本不一致');

      const installHooks: InstallLifecycleHooks = {
        onBeforeSpawn: () => {
          trackedChildPid = null;
          this.store.updateWorktreeOperationIntent(intentId, {
            processPid: null,
            processStopped: false,
          });
        },
        onPidSpawned: (pid: number) => {
          trackedChildPid = pid;
          this.store.updateWorktreeOperationIntent(intentId, {
            processPid: pid,
            processStopped: false,
          });
        },
        onChildExited: () => {
          trackedChildPid = null;
          // Keep `processStopped: false` until the ENTIRE multi-package install batch finishes cleanly!
          this.store.updateWorktreeOperationIntent(intentId, {
            processPid: null,
            processStopped: false,
          });
        },
      };

      if (options?.crashPoint === 'during_install') {
        if (options.installDeps) {
          await options.installDeps(dir, signal);
        }
        throw new WorktreeSimulatedCrashError('prepare', options.crashPoint, intentId);
      }

      if (options?.installDeps) {
        await options.installDeps(dir, signal);
      } else {
        await installDependencies(dir, signal, installHooks);
      }
      installReturnedCleanly = true;

      this.org.worktreeManager.assertWorktreeBranch(wt);
      if (hasGitInProgressOperation(dir) !== null || head(dir) !== version || dirty(dir)) {
        throw new Error('初始化改变了副本源码，请检查锁文件或忽略规则');
      }

      // Enter verifying/settlement protection BEFORE writing the dependency receipt so any receipt EIO/FS error
      // ALWAYS transitions to `unknown` and preserves the directory lock (NEVER downgraded to `failed_clean`).
      enteredVerifyingOrSettlement = true;
      const writeReceipt = options?.writeDepsReceipt ?? writePrepareDepsReceipt;
      const depsReceipt = writeReceipt(dir, {
        intentId,
        worktreeId: wt.worktreeId,
        targetVersion: version,
        writeGeneration: lock.writeGeneration,
        completedAt: Date.now(),
      });

      this.store.updateWorktreeOperationIntent(intentId, {
        phase: 'verifying',
        depsReceipt,
        processPid: null,
        processStopped: true,
      });
      if (options?.crashPoint === 'after_git_before_commit') {
        throw new WorktreeSimulatedCrashError('prepare', options.crashPoint, intentId);
      }

      this.store.transaction(() => {
        const liveIntent = this.store.getWorktreeOperationIntent(intentId);
        if (!liveIntent || !isWorktreeOperationUnsettled(liveIntent.phase) || liveIntent.writeGeneration !== lock.writeGeneration) {
          conflict('WORKTREE_OPERATION_UNKNOWN', `工作副本操作 "${intentId}" 状态已被更改`);
        }
        const finalBranchState = readGitBranchState(dir);
        if (
          hasGitInProgressOperation(dir) !== null ||
          !finalBranchState.ok ||
          finalBranchState.branch !== originalBranch ||
          probeGit(dir, ['rev-parse', 'HEAD']) !== version ||
          dirty(dir)
        ) {
          conflict('WORKTREE_OPERATION_UNKNOWN', `工作副本 "${wt.worktreeId}" 在准备落账前发生 Git 漂移或分支状态不可读`);
        }
        this.store.updateWorktreeOperationIntent(intentId, {
          phase: 'completed',
          targetVersion: version,
          depsReceipt,
          processPid: null,
          processStopped: true,
          outcomeNote: null,
        });
        this.save(task.taskId, { ...data, prepared: version, issue: undefined });
        const released = this.org.lockManager.release(dir, lock.writeGeneration, owner);
        if (!released) {
          conflict('WORKTREE_LOCK_RELEASE_FAILED', `Failed to release prepare lock on "${dir}" for "${intentId}"`);
        }
        this.store.appendEvent('worktree.prepared', {
          taskId: task.taskId,
          worktreeId: data.id,
          version,
          intentId,
          writeGeneration: lock.writeGeneration,
        });
      });
    } catch (error) {
      if (error instanceof WorktreeSimulatedCrashError || settledCleanly) {
        // Real crash simulation or already cleanly settled pre-mutation guard: preserve exact error!
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      const childAlive = trackedChildPid !== null && isProcessAlive(trackedChildPid);
      // Strictly narrow `failed_clean` to explicit clean installer exit/spawn failures AFTER executing persisted cleanly,
      // BEFORE entering verifying/receipt settlement, and ONLY when Git state is positively verified unchanged & readable!
      // DB persistence errors (e.g. SQLITE_BUSY on executing/hooks) and receipt/FS EIO errors NEVER qualify for `failed_clean`.
      let verifiedCleanUnchanged = false;
      if (
        enteredExecuting &&
        !enteredVerifyingOrSettlement &&
        error instanceof InstallCleanExitError &&
        !signal?.aborted &&
        !childAlive &&
        !options?.installDeps
      ) {
        const postInProgress = hasGitInProgressOperation(dir);
        const postBranchState = readGitBranchState(dir);
        const postHead = probeGit(dir, ['rev-parse', 'HEAD']);
        const postPorcelain = probeGit(dir, ['status', '--porcelain', '--untracked-files=normal']);
        verifiedCleanUnchanged =
          postInProgress === null &&
          postBranchState.ok &&
          postBranchState.branch === originalBranch &&
          postHead === originalHeadSha &&
          postPorcelain === '';
      }
      if (verifiedCleanUnchanged) {
        try {
          settleCleanFailure(message);
          settledCleanly = true;
        } catch (settleErr) {
          const settleMsg = settleErr instanceof Error ? settleErr.message : String(settleErr);
          const stopped = !signal?.aborted && !childAlive;
          protectUnknown(`${message}（failed_clean 落账失败：${settleMsg}）`, stopped);
          conflict('WORKTREE_OPERATION_UNKNOWN', `工作副本准备清理落账失败，已转入未知态保护现场：${settleMsg}`);
        }
        throw error;
      }
      const errCode = (error as NodeJS.ErrnoException | null)?.code;
      const timedOut = errCode === 'ETIMEDOUT' || /timed out|ETIMEDOUT/i.test(message);
      const processStopped = !enteredExecuting
        ? !timedOut
        : !signal?.aborted && !childAlive && installReturnedCleanly;
      protectUnknown(message, processStopped);
      conflict('WORKTREE_OPERATION_UNKNOWN', `工作副本准备处于未知态，已保留锁保护现场：${message}`);
    } finally {
      this.org.worktreeManager.markOperationInactive(intentId);
    }
  }

  // Run at a scheduling boundary, never inside an open SQLite transaction. Serialize published
  // commits, then fast-forward each clean private branch to the combined version for its checks.
  async advance(wave: StoredWave, signal?: AbortSignal) {
    const tasks = this.store.listTasks({ waveId: wave.waveId });
    this.allocate(wave, tasks);
    // Two PMs may share a single Chief. Collect the remaining initial reviews before
    // publishing their branches so both validators see the same integration commit.
    const awaitingReview = new Set(tasks.filter(t => {
      if (t.status !== 'awaiting_review') return false;
      const state = this.state(t.taskId);
      return state && !state.verify;
    }).map(t => this.store.getProject(t.projectId)?.rootDir));
    let waiting = false;
    for (const task of tasks) {
      const data = this.state(task.taskId);
      if (!data?.approved || task.status !== 'pending' || !['active', 'draining'].includes(this.store.getProject(task.projectId)?.status ?? '')) continue;
      try {
        const wt = this.checkout(task, data);
        if (awaitingReview.has(wt.repoRoot)) continue;
        const unsettledOp =
          this.org.worktreeManager.findUnsettledOperation({ worktreeId: data.id }) ??
          this.org.worktreeManager.findUnsettledOperation({ targetDir: wt.repoRoot });
        if (unsettledOp) {
          conflict('WORKTREE_OPERATION_UNKNOWN',
            `工作副本操作 "${unsettledOp.intentId}" (${unsettledOp.operationType}) 处于 "${unsettledOp.phase}" 状态，请核对后再合并`);
        }
        const lock = this.org.lockManager.inspect(wt.repoRoot);
        if (lock?.status === 'held') { waiting = true; continue; }
        if (lock) throw new Error('目标仓库正在等待核对');
        if (branch(wt.repoRoot) !== data.branch || dirty(wt.repoRoot)) throw new Error('目标分支已切换或出现未提交改动');
        if (head(wt.worktreePath) !== data.approved || dirty(wt.worktreePath)) throw new Error('副本已不再是审核通过的版本');
        const pm = this.org.policyGate.projectCoordinator(task.projectId);
        const result = this.org.worktreeManager.mergeWorktree(pm, 'integrate:' + task.taskId + ':' + task.revision, {
          worktreeId: data.id,
          approvedSha: data.approved,
        });
        if (!result.merged) throw new Error('合并冲突，请处理后再验证：' + result.conflictedFiles.join(', '));
      } catch (e) {
        if (e instanceof WorktreeSimulatedCrashError) throw e;
        this.block(task, data, e);
      }
    }
    const ready = this.store.listTasks({ waveId: wave.waveId }).filter(t => t.status === 'ready' && this.state(t.taskId));
    const batch = Math.min(wave.budget.maxParallelBranches, this.org.config.runtime.concurrency.worker);
    for (let i = 0; i < ready.length; i += batch) {
      await Promise.all(ready.slice(i, i + batch).map(async task => {
        const data = this.state(task.taskId)!;
        if (data.prepared && (!data.verify || data.prepared === data.verify)) return;
        try { await this.prepare(task, data, signal); }
        catch (e) {
          if (e instanceof WorktreeSimulatedCrashError) throw e;
          this.block(task, data, e);
        }
      }));
    }
    return waiting;
  }

  instructions(task: StoredTask) {
    const data = this.state(task.taskId);
    if (!data) return '';
    if (!data.verify) return ' | 当前在独立 Git 工作副本。只在当前副本修改并测试。用 agora_commit 提交明确的文件，以完整 HEAD 提交号作为 versionRef，证据列出跨模块改动。调度器负责合并。';
    return ' | [VERIFY_MERGE] 本轮只验证合并版本 ' + data.verify +
      '，不得修改或提交源码。重新执行集成检查 ' + (checks(task.targetDir!).join('、') || '（按项目实际构建与测试入口）') +
      '。用 git_commit 提交验收证据，versionRef 必须为该版本号，checksPassed 按实际结果填写，evidence 列出命令和结果。失败时交由验收人退回修复。';
  }

  private checkedHead(task: StoredTask, data: AutomaticTree, ref: string) {
    const wt = this.checkout(task, data);
    const sha = head(wt.worktreePath);
    if (dirty(wt.worktreePath) || (sha !== wt.baseCommitSha && sha !== ref) || (data.verify && sha !== data.verify)) {
      conflict('WORKTREE_VERSION_CHANGED', '请先提交副本修改并以实际完整 HEAD 交付；待验证的合并版本不得修改');
    }
    return { wt, sha };
  }

  baseline(task: StoredTask, dir: string | null) {
    if (!dir || this.state(task.taskId) || !this.org.config.projects[task.projectId]?.focusPaths?.length) return;
    try { return head(dir); } catch { return; }
  }

  private ownership(task: StoredTask, files: string[]) {
    const scopes = this.org.config.projects;
    const focus = scopes[task.projectId]?.focusPaths ?? [];
    if (!focus.length) return '';
    const matches = (file: string, paths: string[]) => paths.some(p => file === p || file.startsWith(p + '/'));
    const outside = files.filter(file => !matches(file, focus));
    if (!outside.length) return '';
    const root = this.store.getProject(task.projectId)?.rootDir;
    const owners = this.store.listProjects('active').filter(p => p.rootDir === root &&
      outside.some(file => matches(file, scopes[p.projectId]?.focusPaths ?? []))).map(p => p.pmAgentId);
    return '跨模块文件 ' + JSON.stringify(outside.slice(0, 40)) + (owners.length ? ' · 相关 PM ' + owners.join(', ') : '');
  }

  evidence(task: StoredTask, artifact: Pick<Artifact, 'versionRef' | 'checksPassed' | 'evidence'>,
    attempt?: { targetDir: string | null; baseCommit?: string; initialChanges?: Set<string> | null }) {
    const data = this.state(task.taskId);
    if (!data) {
      if (!attempt?.baseCommit || !attempt.targetDir) return artifact.evidence;
      try {
        const dir = attempt.targetDir;
        const files = new Set(runGit(dir, ['diff', '--relative', '--name-only', '-z', attempt.baseCommit, '--', '.']).split('\0'));
        for (const file of this.org.worktreeManager.dirtyPaths(dir) ?? []) files.add(file);
        const note = this.ownership(task, [...files].filter(f => f && !attempt.initialChanges?.has(f)));
        return note ? [artifact.evidence, note].filter(Boolean).join('\n') : artifact.evidence;
      } catch { return artifact.evidence; }
    }
    const { wt, sha } = this.checkedHead(task, data, artifact.versionRef);
    if (data.verify && (artifact.checksPassed == null || !artifact.evidence?.trim()))
      conflict('CHECKS_REQUIRED', '请提供合并版本的实际检查结果和证据');
    const changed = runGit(wt.worktreePath, ['diff', '--name-only', '-z', wt.baseCommitSha, sha]).split('\0').filter(Boolean);
    return [artifact.evidence, '副本 ' + data.id + ' · ' + sha, this.ownership(task, changed)].filter(Boolean).join('\n');
  }

  review(task: StoredTask, artifact: Artifact): boolean {
    const data = this.state(task.taskId);
    if (!data) return false;
    if (artifact.verdict === 'rejected') {
      if (data.verify) {
        const verifyLower = data.verify.trim().toLowerCase();
        const existingObs = getMergeReacceptanceObligations(this.store, task.taskId);
        const alreadyTracked = existingObs.some((ob) =>
          collectObligationRequiredShas(ob).some((sha) => sha.trim().toLowerCase() === verifyLower),
        );
        if (alreadyTracked) {
          markMergeReacceptanceRejected(this.store, task.taskId, artifact.artifactId);
        } else {
          const wt = this.store.getWorktreeRecord(data.id);
          if (wt) {
            setRejectedMergeReacceptanceObligation(this.store, task.taskId, {
              worktreeId: wt.worktreeId,
              repoRoot: wt.repoRoot,
              targetBranch: data.branch,
              mergedCommitSha: data.verify,
              attemptId: artifact.attemptId,
              artifactId: artifact.artifactId,
              taskRevision: task.revision,
              forbiddenVersionRefs: [wt.baseCommitSha],
            });
          }
        }
      }
      this.save(task.taskId, { ...data, verify: undefined, approved: undefined });
      return false;
    }
    const { wt, sha } = this.checkedHead(task, data, artifact.versionRef);
    if (artifact.checksPassed === false || (data.verify && artifact.checksPassed !== true))
      conflict('CHECKS_REQUIRED', '验证未通过，需退回修复');
    if (data.verify) {
      if (branch(wt.repoRoot) !== data.branch || head(wt.repoRoot) !== data.verify)
        conflict('STALE_MERGE', '目标版本已经改变，不能沿用原验证结果');
      this.save(task.taskId, { ...data, verify: undefined, approved: undefined });
      return false;
    }
    if (sha === wt.baseCommitSha) return false;
    this.save(task.taskId, { ...data, approved: sha });
    this.store.appendEvent('worktree.approved', { taskId: task.taskId, version: sha, worktreeId: data.id });
    return true;
  }

  cleanup(waveId: string) {
    for (const task of this.store.listTasks({ waveId })) {
      const data = this.state(task.taskId);
      if (!data || task.status !== 'succeeded') continue;
      try {
        const wt = this.checkout(task, data);
        if (dirty(wt.worktreePath)) continue;
        const pm = this.org.policyGate.projectCoordinator(task.projectId);
        this.org.worktreeManager.cleanupWorktree(pm, 'finish:' + data.id, { worktreeId: data.id });
      } catch {
        this.store.appendEvent('worktree.retained', { taskId: task.taskId, worktreeId: data.id });
      }
    }
  }
}
