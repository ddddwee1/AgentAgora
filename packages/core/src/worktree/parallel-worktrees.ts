import { conflict } from '../support.js';
import { installDependencies, type InstallLifecycleHooks, InstallCleanExitError, runCheck } from '../runtime/checks.js';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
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
  readonly waitGroupEngine: { onTargetTaskSucceeded(taskId: string): unknown };
  readonly policyGate: Pick<MemberRuntime['policyGate'], 'projectCoordinator'>;
  readonly worktreeManager: Pick<WorktreeManager,
    'assertWorktreeBranch' | 'commitAttempt' | 'createWorktree' | 'mergeWorktree' | 'cleanupWorktree' | 'dirtyPaths' |
    'findUnsettledOperation' | 'markOperationActive' | 'markOperationInactive'>;
  readonly lockManager: Pick<DirectoryWriteLockManager, 'inspect' | 'acquire' | 'release' | 'markReconciliationProtected'>;
  isReadOnlyTask(task: StoredTask): boolean;
}
import type { StoredTask, StoredWave } from '../store/state-store.js';
import { AgoraCoreError } from '../errors.js';
import {
  runGit, gitReason, probeGit, readGitBranchState, hasGitInProgressOperation, writePrepareDepsReceipt, isProcessAlive,
} from './git.js';
import {
  reconcileMergeReacceptanceOnAcceptance,
} from './reacceptance.js';

function head(dir: string) { return runGit(dir, ['rev-parse', 'HEAD']); }
function branch(dir: string) { return runGit(dir, ['symbolic-ref', '--quiet', 'HEAD']); }
function dirty(dir: string) { return !!runGit(dir, ['status', '--porcelain', '--untracked-files=normal']); }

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

  private *integrationGroup(leader: StoredTask, tree: AutomaticTree) {
    const root = this.store.getWorktreeRecord(tree.id)?.repoRoot;
    for (const task of this.store.listTasks({waveId: leader.waveId})) {
      if ((task.taskId !== leader.taskId && task.status !== 'ready') ||
          this.store.getProject(task.projectId)?.status !== 'active') continue;
      const data = this.state(task.taskId);
      if (data?.verify === tree.verify && data?.branch === tree.branch && root &&
          this.store.getWorktreeRecord(data.id)?.repoRoot === root) yield {task, data};
    }
  }

  private block(task: StoredTask, data: AutomaticTree, error: unknown) {
    const issue = error instanceof AgoraCoreError ? error.code + ' · ' + error.message :
      error instanceof Error && !('cmd' in error) ? error.message : 'Git 状态已改变，请检查分支和工作副本';
    this.store.transaction(() => {
      const group = data.verify ? this.integrationGroup(task, data) : [{task, data}];
      for (const entry of group) {
        const live = this.store.getTask(entry.task.taskId);
        if (!live || !['pending', 'ready'].includes(live.status)) continue;
        this.save(live.taskId, { ...entry.data, issue });
        this.store.updateTask(live.taskId, {status:'paused', prePauseStatus:live.status, pausedAt:Date.now()});
        this.store.appendEvent('worktree.blocked', {taskId:live.taskId, agentId:live.assignee, worktreeId:entry.data.id, issue});
      }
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

  // A checkout is shared unless the assignment explicitly requests a copy.
  allocate(tasks: StoredTask[], requested: unknown, ownerTaskId?: string) {
    if (requested===true) for (const task of tasks) this.isolate(task,ownerTaskId);
  }

  isolate(task: StoredTask, ownerTaskId?: string) {
    const {taskId, projectId, assignee:agentId} = task;
    const project = this.store.getProject(projectId);
    const root = project && realpathSync(project.rootDir);
    if (!root || project.status !== 'active' || task.repoWrite === false || this.org.isReadOnlyTask(task) || task.status !== 'ready' ||
        (task.targetDir && task.targetDir !== root) || this.store.listAttempts(taskId).length)
      conflict('WORKTREE_SCOPE', '独立副本需要一个未启动的可写仓库任务');
    const lock = this.org.lockManager.inspect(root);
    if (lock && (lock.status !== 'held' || lock.taskId !== ownerTaskId))
      conflict('LOCK_HELD','仓库正在写入，请稍后再创建副本');
    if (probeGit(root,['rev-parse','--show-toplevel']) !== root || dirty(root) ||
        !probeGit(root,['rev-parse','--verify','HEAD']) || !probeGit(root,['symbolic-ref','--quiet','HEAD']) ||
        hasGitInProgressOperation(root)) conflict('WORKTREE_DIRTY','请先确认仓库干净、已有提交且位于本地分支');
    this.store.transaction(() => {
      const owner = this.org.policyGate.projectCoordinator(projectId);
      const { worktree } = this.org.worktreeManager.createWorktree(owner, 'isolate:' + taskId, {projectId, taskId, agentId});
      this.save(taskId, {id:worktree.worktreeId, branch:branch(root),requested:true});
    });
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
    let waiting = false;
    // A directory waits for a check of its last writer. Work of the same goal stays queued until then, unlike a real conflict.
    const unchecked = (dir?: string) => {
      const lock = dir && this.org.lockManager.inspect(dir);
      return !!lock && lock.status !== 'held' && this.store.getTask(lock.taskId ?? '')?.waveId === wave.waveId;
    };
    // Do not verify an intermediate HEAD while another writer in the same
    // integration batch is still working. Unrelated work never gates prepare.
    const writing = new Set(this.store.listTasks({waveId:wave.waveId,status:'running'}).flatMap(t=>{
      const tree=this.state(t.taskId);
      return tree ? [this.store.getWorktreeRecord(tree.id)?.repoRoot] : [];
    }));
    for (const task of this.store.listTasks({waveId:wave.waveId,status:'pending'})) {
      const data = this.state(task.taskId);
      if (!data?.approved || !['active', 'draining'].includes(this.store.getProject(task.projectId)?.status ?? '')) continue;
      try {
        const wt = this.checkout(task, data);
        if (writing.has(wt.repoRoot)) { waiting=true; continue; }
        if (unchecked(wt.repoRoot)) continue;
        const unsettledOp =
          this.org.worktreeManager.findUnsettledOperation({ worktreeId: data.id }) ??
          this.org.worktreeManager.findUnsettledOperation({ targetDir: wt.repoRoot });
        if (unsettledOp && this.store.getTask(unsettledOp.taskId)?.waveId === wave.waveId) continue;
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
    // All merges for this tick have settled. Only one checkout needs a model to
    // verify an identical integration, and only if there is no trusted host check.
    const ready: StoredTask[] = [];
    const verifying = new Set<string>();
    for (const task of this.store.listTasks({ waveId: wave.waveId, status: 'ready' })) {
      const data = this.state(task.taskId);
      if (!data || this.store.getTask(task.taskId)?.status !== 'ready') continue;
      if (unchecked(this.store.getWorktreeRecord(data.id)?.repoRoot)) continue;
      // Before the first dispatch an unrequested, untouched auto-allocation can
      // return to the checkout. Never migrate an active or modified copy.
      if (!data.requested && !data.prepared && !data.verify && !data.approved && !data.issue &&
          task.helper && !this.store.listAttempts(task.taskId).length) {
        try {
          const wt=this.checkout(task,data);
          if (this.org.lockManager.inspect(wt.repoRoot)) {waiting=true;continue;}
          if (wt.status!=='active' || head(wt.worktreePath)!==wt.baseCommitSha || head(wt.repoRoot)!==wt.baseCommitSha ||
              branch(wt.repoRoot)!==data.branch || hasGitInProgressOperation(wt.worktreePath) ||
              runGit(wt.worktreePath,['status','--porcelain','--ignored','--untracked-files=all']))
            throw new Error('初始副本或目标版本已有变化，保留现场等待核对');
          const pm=this.org.policyGate.projectCoordinator(task.projectId);
          this.org.worktreeManager.cleanupWorktree(pm,'unallocated:'+data.id,{worktreeId:data.id});
          continue;
        } catch (e) {
          this.block(task,data,e);
          continue;
        }
      }
      if (data.verify) {
        const root = this.store.getWorktreeRecord(data.id)?.repoRoot;
        if (!root || this.store.getProject(task.projectId)?.status !== 'active') continue;
        const key = JSON.stringify([root, data.branch, data.verify]);
        if (verifying.has(key)) continue;
        verifying.add(key);
        const scripts = this.store.getSetting<Record<string,string>>('local.checks');
        const name = scripts?.verify ? 'verify' : scripts?.test ? 'test' : undefined;
        if (name && root === this.store.getSetting('root')) {
          try {
            if (branch(root) !== data.branch || head(root) !== data.verify || dirty(root))
              throw new Error('目标分支或合并版本已改变');
            const result = await runCheck(this.store, root, task.waveId, name, signal ?? new AbortController().signal, false, true);
            if (signal?.aborted || this.store.getWave(task.waveId)?.cancelledByUser) return false;
            if (result.version !== data.verify) throw new Error('合并版本已改变');
            if (result.ok) {
              this.finishIntegration(task, data, name + ' ✓ · ' + data.verify);
              continue;
            }
            // Repair in one checkout on top of the combined commit. A model reply
            // cannot override a failed registered check on that same version.
            await this.prepare(task, data, signal);
            const live = this.store.getTask(task.taskId);
            if (signal?.aborted || live?.status !== 'ready' || live.revision !== task.revision ||
                this.state(task.taskId)?.verify !== data.verify) continue;
            this.store.transaction(() => {
              this.save(task.taskId, {...data, prepared:data.verify, verify:undefined});
              this.store.setSetting('revisionFeedback:' + task.taskId, {
                version:data.verify, note:name + ' 失败，请修复并提交新版本。\n' + result.output,
              });
              this.store.appendEvent('task.checked', {taskId:task.taskId, waveId:wave.waveId, name,
                passed:false, version:data.verify});
            });
          } catch (e) {
            if (signal?.aborted) return false;
            if (e instanceof WorktreeSimulatedCrashError) throw e;
            this.block(task, this.state(task.taskId) ?? data, e);
            continue;
          }
        }
      }
      ready.push(task);
    }
    const batch = this.org.config.runtime.concurrency.execution;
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

  // An automatic delivery is never signed as an independent review. Keep its
  // dependencies closed until the merged version has passed verification.
  deliver(task: StoredTask, data: AutomaticTree, artifact: Artifact) {
    const failed = this.store.getSetting<{version:string}>('revisionFeedback:' + task.taskId);
    if (artifact.checksPassed === false || (!data.verify && failed?.version === artifact.versionRef)) return 'failed';
    if (data.verify) {
      this.checkedHead(task, data, artifact.versionRef);
      if (artifact.versionRef !== data.verify || artifact.checksPassed !== true || !artifact.evidence) return 'failed';
      this.finishIntegration(task, data, artifact.evidence, artifact);
      return 'integrating';
    }
    const { wt, sha } = this.checkedHead(task,data,artifact.versionRef);
    const integrate = sha !== wt.baseCommitSha;
    if (integrate) {
      this.save(task.taskId,{...data,approved:sha});
      this.store.appendEvent('worktree.approved',{taskId:task.taskId,version:sha,worktreeId:data.id});
    }
    this.store.markArtifactDelivered(artifact.artifactId);
    this.store.updateTask(task.taskId, {status: integrate ? 'pending' : 'succeeded'});
    return integrate ? 'integrating' : 'delivered';
  }

  private finishIntegration(leader: StoredTask, tree: AutomaticTree, evidence: string, proof?: Artifact) {
    const {store} = this;
    const versionRef = tree.verify!;
    const root = this.checkout(leader, tree).repoRoot;
    store.transaction(() => {
      const live = store.getTask(leader.taskId);
      if (!live || live.revision !== leader.revision || live.status !== leader.status ||
          store.getWave(leader.waveId)?.cancelledByUser || this.state(leader.taskId)?.verify !== versionRef ||
          branch(root) !== tree.branch || head(root) !== versionRef || dirty(root))
        conflict('STALE_MERGE', '目标分支、任务或合并版本已改变，无法复用验证结果');
      const completed: string[] = [];
      for (const {task, data} of this.integrationGroup(leader, tree)) {
        this.checkout(task, data);
        let receipt = task.taskId === leader.taskId ? proof : undefined;
        if (!receipt) {
          const {attemptId} = store.createAttempt({taskId:task.taskId, taskRevision:task.revision,
            executorAgentId:leader.assignee, turnId:'merge-check-' + randomUUID(), retryReason:'integration'});
          store.updateAttemptStatus(attemptId, 'succeeded');
          receipt = store.createArtifact({taskId:task.taskId, attemptId, kind:'git_commit', versionRef, checksPassed:true, evidence});
        }
        reconcileMergeReacceptanceOnAcceptance(store, task, receipt);
        store.markArtifactDelivered(receipt.artifactId);
        this.save(task.taskId, {...data, verify:undefined, issue:undefined});
        store.setSetting('revisionFeedback:' + task.taskId, undefined);
        store.updateTask(task.taskId, {status:'succeeded'});
        completed.push(task.taskId);
      }
      if (!completed.includes(leader.taskId)) conflict('STALE_MERGE', '验证任务已失效');
      for (const id of completed) this.org.waitGroupEngine.onTargetTaskSucceeded(id);
    });
  }

  // Only an explicit copy authorizes saving the final diff. It started clean and
  // belongs to this task, so changes from its earlier turns are included. Never use
  // 'git add -A' or touch the original index. An unsafe copy stays intact.
  saveChanges(task:StoredTask,attemptId:string,paths:Set<string>) {
    const data=this.state(task.taskId);
    if (!data?.requested || data.verify || !data.prepared) return false;
    try {
      const wt=this.checkout(task,data);
      this.org.worktreeManager.assertWorktreeBranch(wt);
      if (hasGitInProgressOperation(wt.worktreePath)) throw new Error('工作副本有未完成的 Git 操作');
      this.org.worktreeManager.commitAttempt(task.assignee,attemptId,wt.worktreePath,new Set(),
        [...paths],'agora: save isolated task '+task.taskId);
      return true;
    } catch (error) {
      const issue='独立副本的改动无法提交，已保留现场。'+gitReason(error);
      this.save(task.taskId,{...data,issue});
      this.store.updateTask(task.taskId,{status:'paused',prePauseStatus:'ready',pausedAt:Date.now()});
      this.store.appendEvent('worktree.blocked',{taskId:task.taskId,agentId:task.assignee,worktreeId:data.id,issue});
      return false;
    }
  }

  instructions(task: StoredTask) {
    const data = this.state(task.taskId);
    if (!data) return task.repoWrite!==false && !this.org.isReadOnlyTask(task) ?
      ' | 默认共享目录。按文件分工，改同一文件前先与同伴协调。未经授权不要提交。' : '';
    if (!data.requested && !data.verify) return ' | 此副本已在使用，请保留已有修改并按原授权交付。';
    if (!data.verify) return ' | 独立副本。交付时框架仅在此副本保存本任务的本地提交并按序集成。忽略文件需用 agora_board 的 file 显式共享。';
    return ' | [VERIFY_MERGE] 本轮只验证合并版本 ' + data.verify +
      '，不得修改或提交源码。重新执行集成检查 ' + (checks(task.targetDir!).join('、') || '（按项目实际构建与测试入口）') +
      '。用 git_commit 提交验收证据，versionRef 必须为该版本号，checksPassed 按实际结果填写，evidence 列出命令和结果。失败时写清需要修复的问题。';
  }

  private checkedHead(task: StoredTask, data: AutomaticTree, ref: string) {
    const wt = this.checkout(task, data);
    const sha = head(wt.worktreePath);
    if (dirty(wt.worktreePath) || (sha !== wt.baseCommitSha && sha !== ref) || (data.verify && sha !== data.verify)) {
      conflict('WORKTREE_VERSION_CHANGED', '请先提交副本修改并以实际完整 HEAD 交付；待验证的合并版本不得修改');
    }
    return { wt, sha };
  }

  ownership(task: StoredTask, files: string[]) {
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

  evidence(task: StoredTask, artifact: Pick<Artifact, 'versionRef' | 'checksPassed' | 'evidence'>) {
    const data = this.state(task.taskId);
    if (!data) return artifact.evidence;
    const { wt, sha } = this.checkedHead(task, data, artifact.versionRef);
    if (data.verify && (artifact.checksPassed == null || !artifact.evidence?.trim()))
      conflict('CHECKS_REQUIRED', '请提供合并版本的实际检查结果和证据');
    const changed = runGit(wt.worktreePath, ['diff', '--name-only', '-z', wt.baseCommitSha, sha]).split('\0').filter(Boolean);
    return [artifact.evidence, '副本 ' + data.id + ' · ' + sha, this.ownership(task, changed)].filter(Boolean).join('\n');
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
