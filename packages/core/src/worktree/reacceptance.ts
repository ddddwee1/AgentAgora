import type { AutomaticTree } from './automatic-tree.js';
import { randomUUID } from 'node:crypto';
import type { Artifact, WorktreeRecord } from '@agora/protocol';
import type { WorkspaceStateStore } from '../store/state-store.js';

export function settled(status?: string) {
  return !!status && ['succeeded', 'partial_success', 'failed', 'cancelled'].includes(status);
}

// Keep historical verdicts immutable. Automatic worktrees verify the combined
// commit in their own sandbox. Manual merges create fresh review candidates.
export function requireReacceptance(store: WorkspaceStateStore, wt: WorktreeRecord, mergedCommitSha: string,
  executorAgentId: string, checksPassed: boolean | null): Artifact[] {
  const primary = store.getTask(wt.taskId);
  if (!primary || settled(store.getWave(primary.waveId)?.status)) return [];
  const autoTree = (id: string) => store.getSetting<AutomaticTree>('autoTree:' + id);
  const automatic = autoTree(wt.taskId)?.id === wt.worktreeId;
  const affected = new Set([primary.taskId]);
  for (const other of store.listWorktreeRecords(automatic ? {} : { projectId: wt.projectId })) {
    if (other.status !== 'merged' || other.repoRoot !== wt.repoRoot) continue;
    if (automatic && autoTree(other.taskId)?.id !== other.worktreeId) continue;
    const task = store.getTask(other.taskId);
    if (task?.waveId === primary.waveId && !['cancelled', 'failed'].includes(task.status)) affected.add(task.taskId);
  }

  const artifacts: Artifact[] = [];
  for (const taskId of affected) {
    const task = store.getTask(taskId);
    if (!task) continue;
    const auto = autoTree(taskId);
    if (auto) {
      if (taskId !== wt.taskId && !auto.verify && task.status !== 'succeeded') continue;
      if (!['pending', 'ready', 'awaiting_review', 'succeeded'].includes(task.status)) continue;
      store.updateTask(taskId, { status: 'ready', bumpRevision: true });
      store.setSetting('autoTree:' + taskId, { ...auto, approved: undefined, issue: undefined, verify: mergedCommitSha });
      store.appendEvent('worktree.validation_required', { taskId, worktreeId: auto.id, version: mergedCommitSha });
      continue;
    }
    const latest = store.listArtifacts(taskId).at(-1);
    if (latest?.versionRef === mergedCommitSha && latest.verdict === 'accepted') continue;
    const bumped = store.updateTask(taskId, { status: 'awaiting_review', bumpRevision: true });
    const { attemptId } = store.createAttempt({
      taskId, taskRevision: bumped.revision, executorAgentId: task.assignee,
      turnId: `merge-turn-${wt.worktreeId}-${randomUUID().slice(0, 6)}`,
      retryReason: 'worktree_merge_reacceptance:' + wt.worktreeId,
    });
    store.updateAttemptStatus(attemptId, 'succeeded');
    artifacts.push(store.createArtifact({ taskId, attemptId, kind: 'git_commit', versionRef: mergedCommitSha, checksPassed }));
  }
  return artifacts;
}
