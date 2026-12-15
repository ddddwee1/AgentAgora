import { conflict } from '../support.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Artifact } from '@agora/protocol';
import type { AutomaticTree } from './automatic-tree.js';
export type { AutomaticTree } from './automatic-tree.js';
import type { WorktreeManager } from './worktree-manager.js';
import type { MemberRuntime } from '../org/runtime.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';

interface TreeRuntime extends Pick<MemberRuntime, 'config' | 'store'> {
  readonly policyGate: Pick<MemberRuntime['policyGate'], 'resolveProjectPm'>;
  readonly worktreeManager: Pick<WorktreeManager,
    'assertWorktreeBranch' | 'createWorktree' | 'mergeWorktree' | 'cleanupWorktree' | 'dirtyPaths'>;
  readonly lockManager: Pick<DirectoryWriteLockManager, 'inspect' | 'acquire' | 'release'>;
  isReadOnlyTask(task: StoredTask): boolean;
}
import type { StoredTask, StoredWave } from '../store/state-store.js';
import { AgoraCoreError } from '../errors.js';
import { runGit } from './git.js';

const exec = promisify(execFile);

function head(dir: string) { return runGit(dir, ['rev-parse', 'HEAD']); }
function branch(dir: string) { return runGit(dir, ['symbolic-ref', '--quiet', 'HEAD']); }
function dirty(dir: string) { return !!runGit(dir, ['status', '--porcelain', '--untracked-files=normal']); }

async function installDependencies(root: string, signal?: AbortSignal) {
  const locks = runGit(root, ['ls-files', '-z', '--', 'pnpm-lock.yaml', 'package-lock.json', '*/package-lock.json'])
    .split('\0').filter(Boolean);
  for (const file of locks) {
    const cwd = dirname(join(root, file));
    if (!existsSync(join(cwd, 'package.json'))) continue;
    const pnpm = file === 'pnpm-lock.yaml';
    const command = pnpm ? 'pnpm' : 'npm';
    const args = pnpm ? ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile']
      : ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
    try {
      await exec(command, args, { cwd, signal, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, CI: 'true', GIT_TERMINAL_PROMPT: '0' } });
    } catch {
      throw new Error(file + ' 依赖准备失败，请检查本机包管理器、网络和锁文件后恢复任务');
    }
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
    const auto = this.state(task.taskId);
    if (auto) {
      const wt = this.checkout(task, auto);
      if (!auto.prepared || wt.worktreePath !== root || (auto.verify && auto.prepared !== auto.verify)) {
        conflict('WORKTREE_NOT_PREPARED', '工作副本尚未完成初始化');
      }
    }
    const assigned = this.store.listWorktreeRecords({ projectId: task.projectId })
      .find(w => w.worktreePath === root && w.status !== 'removed');
    if (assigned && (assigned.taskId !== task.taskId || assigned.agentId !== task.assignee)) {
      throw new AgoraCoreError('WORKTREE_TASK_MISMATCH', 403, '不能使用其他任务的工作副本');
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
          const pm = this.org.policyGate.resolveProjectPm(task.projectId);
          const { worktree } = this.org.worktreeManager.createWorktree(pm, 'auto:' + task.taskId, {
            projectId: task.projectId, taskId: task.taskId, agentId: task.assignee,
          });
          this.save(task.taskId, { id: worktree.worktreeId, branch: ref });
        }
      });
    }
  }

  private async prepare(task: StoredTask, data: AutomaticTree, signal?: AbortSignal) {
    const wt = this.checkout(task, data);
    const dir = wt.worktreePath;
    const version = data.verify ?? wt.baseCommitSha;
    if (data.prepared === version) return;
    const intentId = 'prepare-' + randomUUID();
    const lock = this.org.lockManager.acquire({ targetDir: dir, taskId: task.taskId,
      holderAgentId: task.assignee, intentId, attemptId: intentId });
    try {
      if (dirty(dir)) throw new Error('副本存在未提交修改，已保留现场');
      if (data.verify && head(dir) !== version) runGit(dir, ['merge', '--ff-only', version]);
      if (head(dir) !== version) throw new Error('副本版本与待验证版本不一致');
      await installDependencies(dir, signal);
      this.org.worktreeManager.assertWorktreeBranch(wt);
      if (head(dir) !== version || dirty(dir)) throw new Error('初始化改变了副本源码，请检查锁文件或忽略规则');
      this.save(task.taskId, { ...data, prepared: version, issue: undefined });
      this.store.appendEvent('worktree.prepared', { taskId: task.taskId, worktreeId: data.id, version });
    } finally {
      this.org.lockManager.release(dir, lock.writeGeneration);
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
        const lock = this.org.lockManager.inspect(wt.repoRoot);
        if (lock?.status === 'held') { waiting = true; continue; }
        if (lock) throw new Error('目标仓库正在等待核对');
        if (branch(wt.repoRoot) !== data.branch || dirty(wt.repoRoot)) throw new Error('目标分支已切换或出现未提交改动');
        if (head(wt.worktreePath) !== data.approved || dirty(wt.worktreePath)) throw new Error('副本已不再是审核通过的版本');
        const pm = this.org.policyGate.resolveProjectPm(task.projectId);
        const result = this.org.worktreeManager.mergeWorktree(pm, 'integrate:' + task.taskId + ':' + task.revision, {
          worktreeId: data.id,
        });
        if (!result.merged) throw new Error('合并冲突，请处理后再验证：' + result.conflictedFiles.join(', '));
      } catch (e) { this.block(task, data, e); }
    }
    const ready = this.store.listTasks({ waveId: wave.waveId }).filter(t => t.status === 'ready' && this.state(t.taskId));
    const batch = Math.min(wave.budget.maxParallelBranches, this.org.config.runtime.concurrency.worker);
    for (let i = 0; i < ready.length; i += batch) {
      await Promise.all(ready.slice(i, i + batch).map(async task => {
        const data = this.state(task.taskId)!;
        if (data.prepared && (!data.verify || data.prepared === data.verify)) return;
        try { await this.prepare(task, data, signal); }
        catch (e) { this.block(task, data, e); }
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
      this.save(task.taskId, { ...data, verify: undefined, approved: undefined });
      return false;
    }
    const { wt, sha } = this.checkedHead(task, data, artifact.versionRef);
    if (artifact.checksPassed === false || (data.verify && artifact.checksPassed !== true))
      conflict('CHECKS_REQUIRED', '验证未通过，需退回修复');
    if (data.verify) {
      if (branch(wt.repoRoot) !== data.branch || head(wt.repoRoot) !== data.verify)
        conflict('STALE_MERGE', '目标版本已经改变，不能沿用原验证结果');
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
        const pm = this.org.policyGate.resolveProjectPm(task.projectId);
        this.org.worktreeManager.cleanupWorktree(pm, 'finish:' + data.id, { worktreeId: data.id });
      } catch {
        this.store.appendEvent('worktree.retained', { taskId: task.taskId, worktreeId: data.id });
      }
    }
  }
}
