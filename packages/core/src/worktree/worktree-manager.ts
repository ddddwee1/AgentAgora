import { execFileSync } from 'node:child_process';
import type { AutomaticTree } from './parallel-worktrees.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  type AgentPrincipal,
  type Artifact,
  formatAgentActorKey,
  type WorktreeRecord,
} from '@agora/protocol';
import { type Clock, SystemClock } from '../clock.js';
import { assertSafeRelativePath, computeFileMapDigest } from '../commons/tool-snapshot.js';
import { AgoraCoreError, EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';

export interface WorktreeManagerOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly lockManager: DirectoryWriteLockManager;
  readonly worktreeBaseDir: string;
  readonly clock?: Clock;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? 'AgentAgora',
  GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? 'agora@local',
  GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? 'AgentAgora',
  GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? 'agora@local',
};

export function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  }).trim();
}

/**
 * WorktreeManager — Multi-Writer Parallel Coding Worktrees + PM Merge & Re-Acceptance (Rev 2.3 §5.2, §8.2, §9.1):
 *  - Allocates real Git worktrees under `<base>/projects/<projectId>/worktrees/<worktreeId>` so multiple Workers
 *    within the SAME project hold distinct physical `DirectoryWriteLock` paths and write concurrently!
 *  - NOTE (Rev 2.3 §3.4): Worktrees provide parallel-write isolation only, NEVER cross-project read isolation.
 *  - PM merges worktree branches into project `repoRoot` under `DirectoryWriteLock`, detects & resolves conflicts,
 *    and automatically creates new pending post-merge `Artifact` candidates (bumping task revision) so multi-writer
 *    changes ALWAYS require fresh independent re-acceptance while preserving historical verdicts!
 */
export class WorktreeManager {
  readonly worktreeBaseDir: string;
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly lockManager: DirectoryWriteLockManager;
  private readonly clock: Clock;

  constructor(options: WorktreeManagerOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.lockManager = options.lockManager;
    this.worktreeBaseDir = resolve(options.worktreeBaseDir);
    this.clock = options.clock ?? SystemClock;
  }

  /**
   * W2c / W3c: Confirm the physical Worktree HEAD is still symbolically bound to its assigned branch.
   * Rejects detached HEAD (`WORKTREE_HEAD_UNBOUND`) and switched branches (`WORKTREE_BRANCH_CHANGED`)
   * so merge never silently merges a stale branch ref and non-force cleanup never drops detached commits.
   */
  assertWorktreeBranch(wt: WorktreeRecord): void {
    let current: string;
    try {
      current = runGit(wt.worktreePath, ['symbolic-ref', '--quiet', 'HEAD']);
    } catch {
      throw new AgoraCoreError(
        'WORKTREE_HEAD_UNBOUND',
        409,
        `Worktree "${wt.worktreeId}" HEAD is detached or unreadable; cannot confirm assigned branch "${wt.branchName}"`,
      );
    }
    if (current !== `refs/heads/${wt.branchName}`) {
      throw new AgoraCoreError(
        'WORKTREE_BRANCH_CHANGED',
        409,
        `Worktree "${wt.worktreeId}" is currently on "${current}" instead of assigned branch "refs/heads/${wt.branchName}"`,
      );
    }
  }

  changes(projectId: string) {
    const project = this.store.getProject(projectId);
    if (!project) throw new EntityNotFoundError('Project', projectId);
    const cwd = project.rootDir;
    const branch = runGit(cwd, ['branch', '--show-current']);
    let head: string | null = null;
    try { head = runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']); } catch { /* unborn branch */ }
    return {
      projectId, branch, head,
      status: runGit(cwd, ['status', '--porcelain', '-uall', '--', '.']),
      diff: runGit(cwd, ['diff', '--no-ext-diff', ...(head ? ['HEAD'] : []), '--', '.']),
      worktrees: this.store.listWorktreeRecords({ projectId }),
      tasks: this.store.listTasks({ projectId }).map(t => ({
        taskId: t.taskId, status: t.status, version: this.store.listArtifacts(t.taskId).at(-1)?.versionRef,
      })),
    };
  }

  dirtyPaths(dir: string): Set<string> | null {
    try {
      const paths = runGit(dir, ['ls-files', '-z', '--modified', '--others', '--exclude-standard', '--', '.']);
      return new Set(paths.split('\0').filter(Boolean));
    } catch { return null; }
  }

  commitAttempt(agentId: string, attemptId: string, cwd: string, initial: Set<string>, files: string[], message: string) {
    const lock = this.lockManager.inspect(cwd);
    if (lock?.status !== 'held' || lock.attemptId !== attemptId || lock.holderAgentId !== agentId ||
        lock.workspaceId !== this.store.workspaceId) throw new PolicyForbiddenError('This attempt does not hold the project lock');
    const task = this.store.getTask(lock.taskId)!;
    if (files.some(f => initial.has(f))) throw new PolicyForbiddenError('Selected files already had changes when the attempt started');
    return this.commitPaths(cwd, task.projectId, files, message, formatAgentActorKey(agentId));
  }

  /** Commit only explicit paths. Unrelated staged and unstaged user changes stay untouched. */
  commit(projectId: string, files: string[], message: string, actor: string) {
    const project = this.store.getProject(projectId);
    if (!project) throw new EntityNotFoundError('Project', projectId);
    const cwd = project.rootDir;
    const intentId = 'commit-' + randomUUID();
    const lock = this.lockManager.acquire({ targetDir: cwd, intentId, taskId: intentId,
      attemptId: intentId, holderAgentId: actor });
    try {
      return this.commitPaths(cwd, projectId, files, message, actor);
    } finally {
      this.lockManager.release(cwd, lock.writeGeneration);
    }
  }

  private commitPaths(cwd: string, projectId: string, files: string[], message: string, actor: string) {
    if (!files.length || !message.trim() || files.some(f => typeof f !== 'string' || !f.trim() ||
      f.startsWith('/') || f.split('/').some(s => !s || s === '.' || s === '..' || s === '.git'))) {
      throw new AgoraCoreError('INVALID_COMMIT', 400, 'Specify individual project-relative paths and a commit message');
    }
    const git = (...args: string[]) => runGit(cwd, ['--literal-pathspecs', ...args]);
    const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...files).split('\0');
    if (files.some(f => !paths.includes(f)) || paths.some(f => f && !files.includes(f))) {
      throw new AgoraCoreError('INVALID_COMMIT', 400, 'Select individual tracked or untracked files');
    }
    if (git('diff', '--cached', '--name-only', '--', ...files)) {
      throw new AgoraCoreError('STAGED_CHANGES', 409, 'Selected files contain staged user changes');
    }
    const newFiles = git('ls-files', '--others', '--exclude-standard', '-z', '--', ...files).split('\0').filter(Boolean);
    if (newFiles.length) git('add', '--intent-to-add', '--', ...newFiles);
    git('commit', '--only', '-m', message, '--', ...files);
    const commit = git('rev-parse', 'HEAD');
    this.store.appendEvent('delivery.committed', { projectId, files, commit, actor });
    return { projectId, files, commit };
  }

  private assertCanManageProjectWorktrees(caller: AgentPrincipal, projectId: string): AgentPrincipal {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') return verified;
    if (verified.role === 'pm' && verified.projectId === projectId) return verified;
    throw new PolicyForbiddenError(
      `Only project "${projectId}" PM or Chief may allocate/merge/remove worktrees (caller="${verified.agentId}")`,
    );
  }

  private resolveProjectRepoRoot(projectId: string, explicitRoot?: string): string {
    const proj = this.store.getProject(projectId);
    const candidateRoot = explicitRoot ? resolve(explicitRoot) : proj?.rootDir ? resolve(proj.rootDir) : null;
    if (!candidateRoot || !existsSync(candidateRoot)) {
      throw new EntityNotFoundError('ProjectRepoRoot', projectId);
    }
    let root: string;
    try {
      root = runGit(candidateRoot, ['rev-parse', '--show-toplevel']);
    } catch {
      throw new AgoraCoreError(
        'NOT_A_GIT_REPOSITORY',
        400,
        `Project "${projectId}" root "${candidateRoot}" is not a Git repository`,
      );
    }
    if (proj && realpathSync(proj.rootDir) !== realpathSync(root)) {
      throw new PolicyForbiddenError('Worktree requires the registered repository root. Use focusPaths for module ownership.');
    }
    return root;
  }

  /** Allocates an isolated Git worktree for a PM or Worker task and binds `task.targetDir` + worker `writableRoots`. */
  createWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly projectId: string;
      readonly taskId: string;
      readonly agentId: string;
      readonly baseRef?: string;
      readonly repoRoot?: string;
    },
  ): { readonly replayed: boolean; readonly worktree: WorktreeRecord } {
    const verified = this.assertCanManageProjectWorktrees(caller, input.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'worktree.create',
      payload: input,
      handler: () => {
        const task = this.store.getTask(input.taskId);
        if (!task || task.projectId !== input.projectId) {
          throw new EntityNotFoundError('Task', input.taskId);
        }
        const worker = this.store.getPrincipal(input.agentId);
        if (task.readOnly || task.assignee !== input.agentId || task.status === 'running' || task.status === 'needs_reconciliation') {
          throw new PolicyForbiddenError('Worktree requires an idle writable task owned by this member');
        }
        if (!worker || !worker.active || worker.projectId !== input.projectId) {
          throw new PolicyForbiddenError(
            `Agent "${input.agentId}" is not an active member of project "${input.projectId}"`,
          );
        }

        const repoRoot = this.resolveProjectRepoRoot(input.projectId, input.repoRoot);
        if (this.store.getSetting('root') && !worker.fileScope.writableRoots.some(dir => realpathSync(dir) === repoRoot)) {
          throw new PolicyForbiddenError('Member does not have repository write access');
        }
        const baseRef = input.baseRef ?? 'HEAD';
        const baseCommitSha = runGit(repoRoot, ['rev-parse', baseRef]);

        const worktreeId = `wt-${randomUUID().slice(0, 8)}`;
        const safeProj = input.projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
        const safeTask = input.taskId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
        const branchName = `agora/${safeProj}/${safeTask}/${worktreeId}`;
        const worktreesDir = join(this.worktreeBaseDir, 'projects', safeProj, 'worktrees');
        mkdirSync(worktreesDir, { recursive: true });
        const worktreePath = join(worktreesDir, worktreeId);

        runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseCommitSha]);

        this.store.onRollback(() => {
          // Only remove a branch we just created if it is still clean and unchanged.
          try {
            if (runGit(worktreePath, ['rev-parse', 'HEAD']) !== baseCommitSha) return;
            runGit(repoRoot, ['worktree', 'remove', worktreePath]);
            runGit(repoRoot, ['branch', '-d', branchName]);
          } catch { /* Preserve any changed checkout for inspection. */ }
        });
        const record = this.store.createWorktreeRecord({
          worktreeId,
          projectId: input.projectId,
          taskId: input.taskId,
          agentId: input.agentId,
          repoRoot,
          worktreePath,
          branchName,
          baseCommitSha,
          headCommitSha: baseCommitSha,
          status: 'active',
        });

        // Bind task.targetDir to this isolated worktree so DirectoryWriteLock enables parallel multi-writer execution!
        this.store.updateTaskTargetDir(task.taskId, worktreePath);

        // Extend this worker's own-project writableRoots with the allocated worktree path (never crosses projects!)
        const nextWritable = [...new Set([...worker.fileScope.writableRoots, worktreePath])];
        this.store.upsertPrincipal(
          {
            ...worker,
            fileScope: {
              ...worker.fileScope,
              writableRoots: nextWritable,
            },
          },
          true,
        );

        this.store.appendEvent('worktree.created', {
          worktreeId: record.worktreeId,
          projectId: record.projectId,
          taskId: record.taskId,
          agentId: record.agentId,
          branchName: record.branchName,
          worktreePath: record.worktreePath,
          baseCommitSha: record.baseCommitSha,
        });
        return record;
      },
    });
    return { replayed, worktree: result };
  }

  listWorktrees(caller: AgentPrincipal, filter?: { readonly projectId?: string; readonly taskId?: string }): WorktreeRecord[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') {
      return this.store.listWorktreeRecords(filter);
    }
    if (!verified.projectId) return [];
    if (filter?.projectId && filter.projectId !== verified.projectId) {
      throw new PolicyForbiddenError(
        `Agent "${verified.agentId}" cannot list worktrees of project "${filter.projectId}"`,
      );
    }
    return this.store.listWorktreeRecords({
      ...filter,
      projectId: verified.projectId,
    });
  }

  /**
   * PM merges a Worker's worktree branch into project `repoRoot` under `DirectoryWriteLock`:
   *  - Clean merge OR explicit PM conflict resolution (`resolvedFiles`) advances `repoRoot` to `mergedCommitSha`.
   *  - Conflict without complete `resolvedFiles` safely aborts the in-progress merge, records `status='conflict'`
   *    with `conflictedFiles`, and returns `{ merged: false, conflictedFiles }` so PM resolves explicitly.
   *  - Upon successful merge, automatically generates fresh pending post-merge `Artifact` candidates (bumping
   *    `task.revision` and moving affected tasks to `awaiting_review`) while keeping all historical verdicts intact!
   */
  mergeWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: {
      readonly worktreeId: string;
      readonly autoCommitMessage?: string;
      readonly resolvedFiles?: Readonly<Record<string, string>>;
      readonly postMergeChecksPassed?: boolean | null;
    },
  ): {
    readonly replayed: boolean;
    readonly merged: boolean;
    readonly worktree: WorktreeRecord;
    readonly mergedCommitSha: string | null;
    readonly conflictedFiles: readonly string[];
    readonly reacceptanceArtifacts: readonly Artifact[];
  } {
    const existing = this.store.getWorktreeRecord(input.worktreeId);
    if (!existing) throw new EntityNotFoundError('Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'worktree.merge',
      payload: {
        worktreeId: input.worktreeId,
        autoCommitMessage: input.autoCommitMessage ?? null,
        resolvedFilesDigest: input.resolvedFiles ? computeFileMapDigest(input.resolvedFiles) : null,
        postMergeChecksPassed: input.postMergeChecksPassed ?? null,
      },
      handler: () => {
        const wt = this.store.getWorktreeRecord(input.worktreeId);
        if (!wt) throw new EntityNotFoundError('Worktree', input.worktreeId);
        if (wt.status === 'removed' || wt.status === 'abandoned') {
          throw new AgoraCoreError('WORKTREE_NOT_MERGEABLE', 409, `Worktree "${wt.worktreeId}" is "${wt.status}"`);
        }
        this.assertWorktreeBranch(wt);
        // W2b: Never blindly short-circuit on historical `status === 'merged'`!
        // Re-check live Git branch state so rework commits after a rejected re-acceptance merge cleanly.
        if (wt.status === 'merged' && wt.mergedIntoCommitSha) {
          const wtDirty = existsSync(wt.worktreePath) ? runGit(wt.worktreePath, ['status', '--porcelain']) : '';
          let liveHead: string | null = null;
          try {
            liveHead = existsSync(wt.worktreePath)
              ? runGit(wt.worktreePath, ['rev-parse', 'HEAD'])
              : runGit(wt.repoRoot, ['rev-parse', wt.branchName]);
          } catch {
            liveHead = wt.headCommitSha ?? null;
          }
          let aheadCount = 0;
          try {
            aheadCount = Number(runGit(wt.repoRoot, ['rev-list', '--count', `HEAD..${wt.branchName}`]));
          } catch {
            aheadCount = 0;
          }
          if (wtDirty.length === 0 && liveHead === wt.headCommitSha && aheadCount === 0) {
            return {
              merged: true,
              worktree: wt,
              mergedCommitSha: wt.mergedIntoCommitSha,
              conflictedFiles: [] as string[],
              reacceptanceArtifacts: [] as Artifact[],
            };
          }
        }

        // W2: Freeze already-settled Waves BEFORE mutating Git!
        // A task-bound merge cannot alter repoRoot HEAD without a post-merge acceptance workflow.
        const primaryTaskPre = this.store.getTask(wt.taskId);
        const wavePre = primaryTaskPre ? this.store.getWave(primaryTaskPre.waveId) : null;
        if (
          wavePre &&
          (wavePre.status === 'succeeded' ||
            wavePre.status === 'partial_success' ||
            wavePre.status === 'failed' ||
            wavePre.status === 'cancelled')
        ) {
          throw new AgoraCoreError(
            'WAVE_ALREADY_TERMINAL',
            409,
            `Cannot merge worktree "${wt.worktreeId}" because wave "${wavePre.waveId}" is already frozen in terminal status "${wavePre.status}"`,
          );
        }

        // Refuse merge if an execution intent still holds a write lock on this worktree
        const activeWtLock = this.lockManager.inspect(wt.worktreePath);
        if (activeWtLock) {
          throw new AgoraCoreError(
            'WORKTREE_IN_USE',
            409,
            `Worktree "${wt.worktreeId}" is currently locked by task "${activeWtLock.taskId}"`,
          );
        }

        if (runGit(wt.repoRoot, ['status', '--porcelain', '--untracked-files=no'])) {
          throw new AgoraCoreError('DIRTY_MERGE_TARGET', 409, 'Preserve tracked changes in the target branch before merging');
        }
        // Verify worktree working directory is clean (or commit if autoCommitMessage explicitly provided)
        const wtStatus = runGit(wt.worktreePath, ['status', '--porcelain']);
        if (wtStatus.length > 0) {
          if (!input.autoCommitMessage) {
            throw new AgoraCoreError(
              'WORKTREE_DIRTY',
              409,
              `Worktree "${wt.worktreeId}" has uncommitted changes; commit inside worktree or pass autoCommitMessage`,
            );
          }
          runGit(wt.worktreePath, ['add', '-A']);
          runGit(wt.worktreePath, ['commit', '-m', input.autoCommitMessage]);
        }
        const headCommitSha = runGit(wt.worktreePath, ['rev-parse', 'HEAD']);

        // Acquire single-writer DirectoryWriteLock on `repoRoot` for the duration of the Git merge!
        const mergeIntentId = `wt-merge-${randomUUID().slice(0, 8)}`;
        const rootLock = this.lockManager.acquire({
          targetDir: wt.repoRoot,
          intentId: mergeIntentId,
          attemptId: `att-${mergeIntentId}`,
          taskId: wt.taskId,
          holderAgentId: verified.agentId,
        });

        let mergedCommitSha: string | null = null;
        let conflictedFiles: string[] = [];

        try {
          try {
            runGit(wt.repoRoot, ['merge', '--no-ff', '--no-edit', wt.branchName]);
            mergedCommitSha = runGit(wt.repoRoot, ['rev-parse', 'HEAD']);
          } catch {
            // Inspect Git unmerged conflict list
            const conflictRaw = runGit(wt.repoRoot, ['diff', '--name-only', '--diff-filter=U']);
            conflictedFiles = conflictRaw
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean);

            const canResolveAll =
              conflictedFiles.length > 0 &&
              input.resolvedFiles !== undefined &&
              conflictedFiles.every((f) => f in input.resolvedFiles!);

            if (canResolveAll) {
              for (const rel of conflictedFiles) {
                const safeRel = assertSafeRelativePath(rel);
                const absPath = join(wt.repoRoot, safeRel);
                mkdirSync(dirname(absPath), { recursive: true });
                writeFileSync(absPath, input.resolvedFiles![rel]!, 'utf8');
                runGit(wt.repoRoot, ['add', '--', safeRel]);
              }
              runGit(wt.repoRoot, ['commit', '--no-edit']);
              mergedCommitSha = runGit(wt.repoRoot, ['rev-parse', 'HEAD']);
              conflictedFiles = [];
            } else {
              // Abort half-merged state so repoRoot stays clean for subsequent operations!
              try {
                runGit(wt.repoRoot, ['merge', '--abort']);
              } catch {
                // ignore
              }
              const conflictRecord = this.store.updateWorktreeRecord(wt.worktreeId, {
                headCommitSha,
                conflictedFiles,
                status: 'conflict',
              });
              this.store.appendEvent('worktree.merge_conflict', {
                worktreeId: wt.worktreeId,
                projectId: wt.projectId,
                taskId: wt.taskId,
                branchName: wt.branchName,
                conflictedFiles,
              });
              return {
                merged: false,
                worktree: conflictRecord,
                mergedCommitSha: null,
                conflictedFiles,
                reacceptanceArtifacts: [] as Artifact[],
              };
            }
          }
        } finally {
          this.lockManager.release(wt.repoRoot, rootLock.writeGeneration);
        }

        // Merge succeeded! Update worktree record & trigger mandatory new-version re-acceptance (Rev 2.3 §5.2 / §9.1)!
        const updatedWt = this.store.updateWorktreeRecord(wt.worktreeId, {
          headCommitSha,
          mergedIntoCommitSha: mergedCommitSha,
          conflictedFiles: [],
          status: 'merged',
        });

        const reacceptanceArtifacts: Artifact[] = [];
        const primaryTask = this.store.getTask(wt.taskId);
        if (primaryTask) {
          const wave = this.store.getWave(primaryTask.waveId);
          const waveIsTerminal =
            wave !== null &&
            (wave.status === 'succeeded' ||
              wave.status === 'partial_success' ||
              wave.status === 'failed' ||
              wave.status === 'cancelled');

          if (!waveIsTerminal) {
            // Find the merged task PLUS any previously merged worktree tasks in the same (waveId, projectId)
            // whose accepted/latest artifact predates the combined `mergedCommitSha`!
            const automatic = this.store.getSetting<AutomaticTree>('autoTree:' + wt.taskId)?.id === wt.worktreeId;
            const projectWorktrees = this.store.listWorktreeRecords(automatic ? {} : { projectId: wt.projectId });
            const affectedTaskIds = new Set<string>([primaryTask.taskId]);
            for (const otherWt of projectWorktrees) {
              if (otherWt.status !== 'merged' || otherWt.repoRoot !== wt.repoRoot) continue;
              if (automatic && this.store.getSetting<AutomaticTree>('autoTree:' + otherWt.taskId)?.id !== otherWt.worktreeId) continue;
              const otherTask = this.store.getTask(otherWt.taskId);
              if (
                otherTask &&
                otherTask.waveId === primaryTask.waveId &&
                otherTask.status !== 'cancelled' &&
                otherTask.status !== 'failed'
              ) {
                affectedTaskIds.add(otherTask.taskId);
              }
            }

            for (const tid of affectedTaskIds) {
              const targetTask = this.store.getTask(tid);
              if (!targetTask) continue;
              const auto = this.store.getSetting<AutomaticTree>('autoTree:' + tid);
              if (auto) {
                // Verify the actual combined revision in the assignee's sandbox before independent review.
                // Never replace a pending fix, paused writer, or unresolved execution with a validation turn.
                if (tid !== wt.taskId && !auto.verify && targetTask.status !== 'succeeded') continue;
                if (!['pending', 'ready', 'awaiting_review', 'succeeded'].includes(targetTask.status)) continue;
                this.store.updateTask(tid, { status: 'ready', bumpRevision: true });
                this.store.setSetting('autoTree:' + tid, { ...auto, approved: undefined, issue: undefined, verify: mergedCommitSha });
                this.store.appendEvent('worktree.validation_required', { taskId: tid, worktreeId: auto.id, version: mergedCommitSha });
                continue;
              }
              const latestArt = this.store.listArtifacts(tid).at(-1);
              if (latestArt && latestArt.versionRef === mergedCommitSha && latestArt.verdict === 'accepted') {
                continue;
              }
              // Bump revision & transition to `awaiting_review`, preserving all historical Artifact(v1) verdicts!
              const bumped = this.store.updateTask(tid, { status: 'awaiting_review', bumpRevision: true });
              const mergeTurnId = `merge-turn-${wt.worktreeId}-${randomUUID().slice(0, 6)}`;
              const mergeAttempt = this.store.createAttempt({
                taskId: tid,
                taskRevision: bumped.revision,
                executorAgentId: verified.agentId,
                turnId: mergeTurnId,
                retryReason: `worktree_merge_reacceptance:${wt.worktreeId}`,
              });
              this.store.updateAttemptStatus(mergeAttempt.attemptId, 'succeeded');
              const art = this.store.createArtifact({
                taskId: tid,
                attemptId: mergeAttempt.attemptId,
                kind: 'git_commit',
                versionRef: mergedCommitSha!,
                checksPassed: input.postMergeChecksPassed ?? null,
              });
              reacceptanceArtifacts.push(art);
            }
          }
        }

        this.store.appendEvent('worktree.merged', {
          worktreeId: updatedWt.worktreeId,
          projectId: updatedWt.projectId,
          taskId: updatedWt.taskId,
          branchName: updatedWt.branchName,
          headCommitSha,
          mergedCommitSha,
          reacceptanceArtifactIds: reacceptanceArtifacts.map((a) => a.artifactId),
        });
        if (reacceptanceArtifacts.length > 0) {
          this.store.appendEvent('worktree.reacceptance_required', {
            worktreeId: updatedWt.worktreeId,
            projectId: updatedWt.projectId,
            mergedCommitSha,
            artifacts: reacceptanceArtifacts.map((a) => ({
              artifactId: a.artifactId,
              taskId: a.taskId,
              versionRef: a.versionRef,
            })),
          });
        }

        return {
          merged: true,
          worktree: updatedWt,
          mergedCommitSha,
          conflictedFiles: [],
          reacceptanceArtifacts,
        };
      },
    });

    return { replayed, ...result };
  }

  /**
   * Safely removes a worktree directory & branch once no active DirectoryWriteLock holds it (W3):
   *  - Default (`force !== true`) refuses to discard uncommitted/untracked files (`409 WORKTREE_DIRTY`)
   *    or unmerged branch commits (`409 WORKTREE_UNMERGED`).
   *  - Explicit `force: true` discards dirty/unmerged state intentionally.
   *  - On removal, clears dangling `task.targetDir` and removes the worktree path from worker `writableRoots`!
   */
  cleanupWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: { readonly worktreeId: string; readonly deleteBranch?: boolean; readonly force?: boolean },
  ): { readonly replayed: boolean; readonly worktree: WorktreeRecord } {
    const existing = this.store.getWorktreeRecord(input.worktreeId);
    if (!existing) throw new EntityNotFoundError('Worktree', input.worktreeId);
    const verified = this.assertCanManageProjectWorktrees(caller, existing.projectId);
    const actorKey = formatAgentActorKey(verified.agentId);

    const { replayed, result } = this.store.executeIdempotentCommand({
      actorKey,
      commandId,
      commandType: 'worktree.cleanup',
      payload: {
        worktreeId: input.worktreeId,
        deleteBranch: input.deleteBranch !== false,
        force: input.force === true,
      },
      handler: () => {
        const wt = this.store.getWorktreeRecord(input.worktreeId);
        if (!wt) throw new EntityNotFoundError('Worktree', input.worktreeId);
        if (wt.status === 'removed') {
          return wt;
        }
        const lock = this.lockManager.inspect(wt.worktreePath);
        if (lock) {
          throw new AgoraCoreError(
            'WORKTREE_IN_USE',
            409,
            `Cannot remove worktree "${wt.worktreeId}" while held by task "${lock.taskId}"`,
          );
        }

        const forceDiscard = input.force === true;
        if (!forceDiscard) {
          if (existsSync(wt.worktreePath)) {
            this.assertWorktreeBranch(wt);
            const dirty = runGit(wt.worktreePath, ['status', '--porcelain']);
            if (dirty.length > 0) {
              throw new AgoraCoreError(
                'WORKTREE_DIRTY',
                409,
                `Worktree "${wt.worktreeId}" has uncommitted or untracked changes; commit/merge them first or pass force=true to explicitly discard`,
              );
            }
          }
          if (wt.status === 'conflict') {
            throw new AgoraCoreError(
              'WORKTREE_UNMERGED',
              409,
              `Worktree "${wt.worktreeId}" has unresolved merge conflicts; resolve/merge or pass force=true to explicitly discard`,
            );
          }
          // W3b: Verify actual Git reachability against repoRoot HEAD regardless of historical `status === 'merged'`!
          // Fail closed (keep tree & branch) if unmerged commits exist OR reachability cannot be proven.
          let branchExists = false;
          try {
            runGit(wt.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${wt.branchName}`]);
            branchExists = true;
          } catch {
            branchExists = false;
          }
          if (branchExists) {
            let aheadCount = -1;
            try {
              const rawCount = runGit(wt.repoRoot, ['rev-list', '--count', `HEAD..${wt.branchName}`]);
              aheadCount = Number(rawCount);
            } catch {
              aheadCount = -1;
            }
            if (!Number.isFinite(aheadCount) || aheadCount < 0) {
              throw new AgoraCoreError(
                'WORKTREE_UNMERGED',
                409,
                `Cannot verify whether worktree "${wt.worktreeId}" branch "${wt.branchName}" is fully merged; preserving worktree (pass force=true to discard)`,
              );
            }
            if (aheadCount > 0) {
              throw new AgoraCoreError(
                'WORKTREE_UNMERGED',
                409,
                `Worktree "${wt.worktreeId}" branch "${wt.branchName}" has ${aheadCount} unmerged commit(s); merge first or pass force=true to explicitly discard`,
              );
            }
          } else if (existsSync(wt.worktreePath)) {
            // Detached HEAD inside worktree: verify its HEAD commit is an ancestor of repoRoot HEAD!
            try {
              const wtHead = runGit(wt.worktreePath, ['rev-parse', 'HEAD']);
              const ahead = Number(runGit(wt.repoRoot, ['rev-list', '--count', `HEAD..${wtHead}`]));
              if (!Number.isFinite(ahead) || ahead > 0) {
                throw new AgoraCoreError(
                  'WORKTREE_UNMERGED',
                  409,
                  `Worktree "${wt.worktreeId}" HEAD "${wtHead}" has unmerged commit(s); merge first or pass force=true to explicitly discard`,
                );
              }
            } catch (err) {
              if (err instanceof AgoraCoreError) throw err;
              throw new AgoraCoreError(
                'WORKTREE_UNMERGED',
                409,
                `Cannot verify whether worktree "${wt.worktreeId}" commits are merged; preserving worktree (pass force=true to discard)`,
              );
            }
          }
        }

        if (existsSync(wt.worktreePath)) {
          if (forceDiscard) {
            try {
              runGit(wt.repoRoot, ['worktree', 'remove', '--force', wt.worktreePath]);
            } catch {
              rmSync(wt.worktreePath, { recursive: true, force: true });
              try {
                runGit(wt.repoRoot, ['worktree', 'prune']);
              } catch {
                // ignore
              }
            }
          } else {
            runGit(wt.repoRoot, ['worktree', 'remove', wt.worktreePath]);
          }
        }

        if (input.deleteBranch !== false) {
          try {
            runGit(wt.repoRoot, ['branch', forceDiscard ? '-D' : '-d', wt.branchName]);
          } catch {
            // branch may already be deleted
          }
        }

        // Unbind removed directory from task.targetDir and worker principal's writableRoots (W3)!
        const task = this.store.getTask(wt.taskId);
        if (task && task.targetDir === wt.worktreePath) {
          const project = this.store.getProject(wt.projectId);
          this.store.updateTaskTargetDir(task.taskId, project?.rootDir ?? null);
        }
        const worker = this.store.getPrincipal(wt.agentId);
        if (worker && worker.fileScope.writableRoots.includes(wt.worktreePath)) {
          this.store.upsertPrincipal(
            {
              ...worker,
              fileScope: {
                ...worker.fileScope,
                writableRoots: worker.fileScope.writableRoots.filter((r) => r !== wt.worktreePath),
              },
            },
            worker.active,
          );
        }

        if (this.store.getSetting<AutomaticTree>('autoTree:' + wt.taskId)?.id === wt.worktreeId) {
          this.store.setSetting('autoTree:' + wt.taskId, undefined);
        }
        const updated = this.store.updateWorktreeRecord(wt.worktreeId, { status: 'removed' });
        this.store.appendEvent('worktree.removed', {
          worktreeId: updated.worktreeId,
          projectId: updated.projectId,
          taskId: updated.taskId,
          forced: forceDiscard,
        });
        return updated;
      },
    });
    return { replayed, worktree: result };
  }
}
