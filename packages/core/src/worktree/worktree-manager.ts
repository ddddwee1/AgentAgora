import { command } from '../store/command.js';
import { required, conflict, invalid, deny, fields } from '../support.js';
import type { AutomaticTree } from './automatic-tree.js';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type AgentPrincipal, type Artifact, formatAgentActorKey, type WorktreeRecord } from '@agora/protocol';
import type { Clock } from '../clock.js';
import { assertSafeRelativePath, computeFileMapDigest } from '../commons/tool-snapshot.js';
import { EntityNotFoundError, PolicyForbiddenError } from '../errors.js';
import type { DirectoryWriteLockManager } from '../locks/directory-write-lock.js';
import type { PolicyGate } from '../policy/policy-gate.js';
import type { WorkspaceStateStore } from '../store/state-store.js';
import { runGit, alreadyMerged, verifyRemoval } from './git.js';
import { requireReacceptance, settled } from './reacceptance.js';
export { runGit } from './git.js';

export interface WorktreeManagerOptions {
  readonly store: WorkspaceStateStore;
  readonly policyGate: PolicyGate;
  readonly lockManager: DirectoryWriteLockManager;
  readonly worktreeBaseDir: string;
  readonly clock?: Clock;
}

/** Separate physical write roots allow parallel work. Project read boundaries remain an adapter responsibility. */
export class WorktreeManager {
  readonly worktreeBaseDir: string;
  private readonly store: WorkspaceStateStore;
  private readonly policyGate: PolicyGate;
  private readonly lockManager: DirectoryWriteLockManager;

  constructor(options: WorktreeManagerOptions) {
    this.store = options.store;
    this.policyGate = options.policyGate;
    this.lockManager = options.lockManager;
    this.worktreeBaseDir = resolve(options.worktreeBaseDir);
  }

  /** Reject detached or switched HEADs before merging or removing an assigned worktree. */
  assertWorktreeBranch(wt: WorktreeRecord): void {
    let current: string;
    try {
      current = runGit(wt.worktreePath, ['symbolic-ref', '--quiet', 'HEAD']);
    } catch {
      conflict('WORKTREE_HEAD_UNBOUND',
        `Worktree "${wt.worktreeId}" HEAD is detached or unreadable; cannot confirm assigned branch "${wt.branchName}"`);
    }
    if (current !== `refs/heads/${wt.branchName}`) conflict('WORKTREE_BRANCH_CHANGED',
      `Worktree "${wt.worktreeId}" is currently on "${current}" instead of assigned branch "refs/heads/${wt.branchName}"`);
  }

  changes(projectId: string) {
    const project = required(this.store.getProject(projectId), 'Project', projectId);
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
    const project = required(this.store.getProject(projectId), 'Project', projectId);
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
      invalid('INVALID_COMMIT', 'Specify individual project-relative paths and a commit message');
    }
    const git = (...args: string[]) => runGit(cwd, ['--literal-pathspecs', ...args]);
    const paths = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...files).split('\0');
    if (files.some(f => !paths.includes(f)) || paths.some(f => f && !files.includes(f)))
      invalid('INVALID_COMMIT', 'Select individual tracked or untracked files');
    if (git('diff', '--cached', '--name-only', '--', ...files))
      conflict('STAGED_CHANGES', 'Selected files contain staged user changes');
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
    deny(`Only project "${projectId}" PM or Chief may allocate/merge/remove worktrees (caller="${verified.agentId}")`);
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
      invalid('NOT_A_GIT_REPOSITORY', `Project "${projectId}" root "${candidateRoot}" is not a Git repository`);
    }
    if (proj && realpathSync(proj.rootDir) !== realpathSync(root))
      deny('Worktree requires the registered repository root. Use focusPaths for module ownership.');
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

    const { replayed, result } = command(this.store, actorKey, commandId, 'worktree.create', input, () => {
      const task = this.store.getTask(input.taskId);
      if (!task || task.projectId !== input.projectId) {
        throw new EntityNotFoundError('Task', input.taskId);
      }
      const worker = this.store.getPrincipal(input.agentId);
      if (task.readOnly || task.assignee !== input.agentId || task.status === 'running' || task.status === 'needs_reconciliation') {
        throw new PolicyForbiddenError('Worktree requires an idle writable task owned by this member');
      }
      if (!worker || !worker.active || worker.projectId !== input.projectId)
        deny(`Agent "${input.agentId}" is not an active member of project "${input.projectId}"`);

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
        ...fields(input, 'projectId', 'taskId', 'agentId'),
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

      this.store.appendEvent('worktree.created', fields(record,
        'worktreeId', 'projectId', 'taskId', 'agentId', 'branchName', 'worktreePath', 'baseCommitSha'));
      return record;
    });
    return { replayed, worktree: result };
  }

  listWorktrees(caller: AgentPrincipal, filter?: { readonly projectId?: string; readonly taskId?: string }): WorktreeRecord[] {
    const verified = this.policyGate.assertPrincipalActive(caller);
    if (verified.role === 'chief') {
      return this.store.listWorktreeRecords(filter);
    }
    if (!verified.projectId) return [];
    if (filter?.projectId && filter.projectId !== verified.projectId)
      deny(`Agent "${verified.agentId}" cannot list worktrees of project "${filter.projectId}"`);
    return this.store.listWorktreeRecords({
      ...filter,
      projectId: verified.projectId,
    });
  }

  /** Merge under the root lock. Abort unresolved conflicts and require fresh acceptance of the combined revision. */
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
    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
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
        const wt = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
        if (wt.status === 'removed' || wt.status === 'abandoned')
          conflict('WORKTREE_NOT_MERGEABLE', `Worktree "${wt.worktreeId}" is "${wt.status}"`);
        this.assertWorktreeBranch(wt);
        if (wt.status === 'merged' && wt.mergedIntoCommitSha && alreadyMerged(wt)) {
          return { merged: true, worktree: wt, mergedCommitSha: wt.mergedIntoCommitSha,
            conflictedFiles: [] as string[], reacceptanceArtifacts: [] as Artifact[] };
        }

        // W2: Freeze already-settled Waves BEFORE mutating Git!
        // A task-bound merge cannot alter repoRoot HEAD without a post-merge acceptance workflow.
        const primaryTaskPre = this.store.getTask(wt.taskId);
        const wavePre = primaryTaskPre ? this.store.getWave(primaryTaskPre.waveId) : null;
        if (wavePre && settled(wavePre.status)) conflict('WAVE_ALREADY_TERMINAL',
          `Cannot merge worktree "${wt.worktreeId}" because wave "${wavePre.waveId}" is already frozen in terminal status "${wavePre.status}"`);

        // Refuse merge if an execution intent still holds a write lock on this worktree
        const activeWtLock = this.lockManager.inspect(wt.worktreePath);
        if (activeWtLock)
          conflict('WORKTREE_IN_USE', `Worktree "${wt.worktreeId}" is currently locked by task "${activeWtLock.taskId}"`);

        if (runGit(wt.repoRoot, ['status', '--porcelain', '--untracked-files=no']))
          conflict('DIRTY_MERGE_TARGET', 'Preserve tracked changes in the target branch before merging');
        // Verify worktree working directory is clean (or commit if autoCommitMessage explicitly provided)
        const wtStatus = runGit(wt.worktreePath, ['status', '--porcelain']);
        if (wtStatus.length > 0) {
          if (!input.autoCommitMessage) conflict('WORKTREE_DIRTY',
            `Worktree "${wt.worktreeId}" has uncommitted changes; commit inside worktree or pass autoCommitMessage`);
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
                ...fields(wt, 'worktreeId', 'projectId', 'taskId', 'branchName'),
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

        const reacceptanceArtifacts = requireReacceptance(this.store, wt, mergedCommitSha!, verified.agentId,
          input.postMergeChecksPassed ?? null);
        this.store.appendEvent('worktree.merged', {
          ...fields(updatedWt, 'worktreeId', 'projectId', 'taskId', 'branchName'),
          headCommitSha,
          mergedCommitSha,
          reacceptanceArtifactIds: reacceptanceArtifacts.map((a) => a.artifactId),
        });
        if (reacceptanceArtifacts.length > 0) {
          this.store.appendEvent('worktree.reacceptance_required', {
            worktreeId: updatedWt.worktreeId,
            projectId: updatedWt.projectId,
            mergedCommitSha,
            artifacts: reacceptanceArtifacts.map((a) => (fields(a, 'artifactId', 'taskId', 'versionRef'))),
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

  /** Preserve dirty and unmerged work unless force is explicit. Remove task and principal write bindings on cleanup. */
  cleanupWorktree(
    caller: AgentPrincipal,
    commandId: string,
    input: { readonly worktreeId: string; readonly deleteBranch?: boolean; readonly force?: boolean },
  ): { readonly replayed: boolean; readonly worktree: WorktreeRecord } {
    const existing = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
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
        const wt = required(this.store.getWorktreeRecord(input.worktreeId), 'Worktree', input.worktreeId);
        if (wt.status === 'removed') {
          return wt;
        }
        const lock = this.lockManager.inspect(wt.worktreePath);
        if (lock)
          conflict('WORKTREE_IN_USE', `Cannot remove worktree "${wt.worktreeId}" while held by task "${lock.taskId}"`);

        const forceDiscard = input.force === true;
        if (!forceDiscard) verifyRemoval(wt, () => this.assertWorktreeBranch(wt));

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
          ...fields(updated, 'worktreeId', 'projectId', 'taskId'),
          forced: forceDiscard,
        });
        return updated;
      },
    });
    return { replayed, worktree: result };
  }
}
