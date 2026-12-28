import { existsSync, statSync } from 'node:fs';
import { dirname, join, relative, sep, isAbsolute } from 'node:path';
import type { AgentPrincipal, ProjectRecord } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { deny, insideGit, invalid, physicalPath } from '../support.js';

function within(root: string, dir: string) {
  const r = relative(root, dir);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep) && !insideGit(r);
}

// A scope is a narrower, physical directory. A focusPaths hint alone is not a write boundary.
export function narrowScope(roots: readonly string[], path: string) {
  if (!path.trim() || !roots.length) invalid('INVALID_SCOPE', '需要一个已授权的目录');
  const dir = physicalPath(isAbsolute(path) ? path : join(roots[0]!, path));
  if (!statSync(dir).isDirectory() || !roots.some(root => within(physicalPath(root), dir)))
    invalid('INVALID_SCOPE', '写入范围必须在项目授权目录内');
  return dir;
}

/**
 * An answer or a review takes no write lock: it neither waits for a writer nor holds one up. Its author works in the
 * project like everybody else, runs tests there and leaves the changes to the member that holds the lock.
 */
export function givesOpinion(store: Pick<WorkspaceStateStore, 'getSetting'>, {taskId, helper}: Pick<StoredTask, 'taskId' | 'helper'>) {
  return helper?.action === 'ask' || (helper?.action === 'review' && !helper.fix) || !!store.getSetting('consult:' + taskId);
}

export function writeRoot(store: WorkspaceStateStore, principal: AgentPrincipal, task: StoredTask) {
  if (task.repoWrite === false) return null;
  if (principal.role==='chief') return task.targetDir;
  const base = principal.fileScope.writableRoots[0];
  if (task.targetDir || !base || store.getSetting('autoTree:' + task.taskId))
    return task.targetDir ?? base ?? null;
  return checkoutRoot(store, task.projectId, base);
}

function checkoutRoot(store: WorkspaceStateStore, projectId: string, base: string) {
  const root = store.getSetting<string>('root');
  if (!root || base === root || !within(root, base) || store.getProject(projectId)?.rootDir !== base) return base;
  // A nested checkout owns its own Git index. Keep commits and locks in that repository.
  for (let dir = base; dir !== root && dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
  }
  return root;
}

// Intersect the recipient's project with the parent's effective lease. An
// omitted scope may inherit a narrower directory, never a wider checkout.
export function delegatedScope(store: WorkspaceStateStore, actor: AgentPrincipal, parent: StoredTask,
  member: AgentPrincipal, scope: unknown) {
  if (store.getSetting('autoTree:' + parent.taskId)) deny('不能从隔离副本转派写入');
  const project=store.getProject(parent.projectId);
  const limit = actor.role==='chief' && !parent.targetDir && parent.repoWrite!==false && project &&
    store.getSetting('chiefTask:'+parent.taskId) && canLeadProject(actor,project) ? project.rootDir : writeRoot(store, actor, parent);
  const roots = member.fileScope.writableRoots;
  if (!limit || !roots.length || !member.projectId) deny('需要双方已授权的写入范围');
  if (scope !== undefined) {
    if (typeof scope !== 'string') invalid('INVALID_SCOPE', '需要项目内目录');
    return narrowScope([limit], narrowScope(roots, scope));
  }
  const target = checkoutRoot(store, member.projectId, roots[0]!);
  if (within(physicalPath(limit), physicalPath(target))) return null;
  return narrowScope(roots, limit);
}

export function canLeadProject(agent: AgentPrincipal, project: ProjectRecord) {
  return agent.role === 'chief' && project.status === 'active' && agent.fileScope.projectRoots.some(root =>
    root === project.rootDir || (project.pmAgentId === null && within(physicalPath(root), physicalPath(project.rootDir))));
}

export function canWriteTask(store: WorkspaceStateStore, task: StoredTask, agent: AgentPrincipal, dir: string) {
  if (givesOpinion(store, task) || task.repoWrite === false || task.assignee !== agent.agentId) return false;
  if (agent.role === 'chief') {
    const project = store.getProject(task.projectId);
    return !!project && store.getSetting('chiefTask:' + task.taskId) === true && project.rootDir === dir && canLeadProject(agent, project);
  }
  if (agent.projectId !== task.projectId) return false;
  if (agent.fileScope.writableRoots.includes(dir)) return true;
  if (!task.targetDir) return writeRoot(store, agent, task) === dir;
  return store.getSetting('narrowScope:' + task.taskId) === dir && narrowScope(agent.fileScope.writableRoots, dir) === physicalPath(dir);
}
