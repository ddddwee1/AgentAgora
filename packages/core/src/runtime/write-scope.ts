import { statSync } from 'node:fs';
import { join, relative, sep, isAbsolute } from 'node:path';
import type { AgentPrincipal } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { deny, insideGit, invalid, physicalPath } from '../support.js';

function within(root: string, dir: string) {
  const r = relative(root, dir);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep) && !insideGit(r);
}

// A scope is a narrower, physical directory.
export function narrowScope(roots: readonly string[], path: string) {
  if (!path.trim() || !roots.length) invalid('INVALID_SCOPE', '需要一个已授权的目录');
  const dir = physicalPath(isAbsolute(path) ? path : join(roots[0]!, path));
  if (!statSync(dir).isDirectory() || !roots.some(root => within(physicalPath(root), dir)))
    invalid('INVALID_SCOPE', '写入范围必须在项目授权目录内');
  return dir;
}

/**
 * A review takes no write lock: it neither waits for a writer nor holds one up. Its author works in the project like
 * everybody else, runs tests there and leaves the changes to the member that holds the lock.
 */
export function givesOpinion(store: Pick<WorkspaceStateStore, 'getSetting'>, {taskId, helper}: Pick<StoredTask, 'taskId' | 'helper'>) {
  // Asked for in a conversation, a review is one from the start, although it has no owner before the turn ends.
  return helper?.action === 'review' || !!store.getSetting('chatReview:' + taskId);
}

export function writeRoot(principal: AgentPrincipal, task: StoredTask) {
  if (task.repoWrite === false) return null;
  if (principal.role==='chief') return task.targetDir;
  return task.targetDir ?? principal.fileScope.writableRoots[0] ?? null;
}

// Intersect the recipient's project with the parent's effective lease. An
// omitted scope may inherit a narrower directory, never a wider checkout.
export function delegatedScope(store: WorkspaceStateStore, actor: AgentPrincipal, parent: StoredTask,
  member: AgentPrincipal, scope: unknown) {
  // Chief hands out writing in the whole project while it only coordinates.
  const coordinates = actor.role==='chief' && !parent.targetDir && parent.repoWrite!==false && store.getSetting('chiefTask:'+parent.taskId);
  const limit = coordinates ? store.project.rootDir : writeRoot(actor, parent);
  const roots = member.fileScope.writableRoots;
  if (!limit || !roots.length || !member.projectId) deny('需要双方已授权的写入范围');
  if (scope !== undefined) {
    if (typeof scope !== 'string') invalid('INVALID_SCOPE', '需要项目内目录');
    return narrowScope([limit], narrowScope(roots, scope));
  }
  return within(physicalPath(limit), physicalPath(roots[0]!)) ? null : narrowScope(roots, limit);
}

export function canWriteTask(store: WorkspaceStateStore, task: StoredTask, agent: AgentPrincipal, dir: string) {
  if (givesOpinion(store, task) || task.repoWrite === false || task.assignee !== agent.agentId) return false;
  if (agent.role === 'chief') return store.getSetting('chiefTask:' + task.taskId) === true && store.project.rootDir === dir;
  if (agent.projectId !== task.projectId) return false;
  if (agent.fileScope.writableRoots.includes(dir)) return true;
  return !!task.targetDir && store.getSetting('narrowScope:' + task.taskId) === dir &&
    narrowScope(agent.fileScope.writableRoots, dir) === physicalPath(dir);
}
