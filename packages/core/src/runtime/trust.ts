import { realpathSync, statSync } from 'node:fs';
import { join, relative, sep, isAbsolute } from 'node:path';
import { WorkspaceTrustSchema, type AgentPrincipal } from '@agora/protocol';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { invalid } from '../support.js';
import { probeGit } from '../worktree/git.js';

export function trustLevel(store: WorkspaceStateStore) {
  return WorkspaceTrustSchema.parse(store.getSetting('local.trust') ?? 'strict');
}

function within(root: string, dir: string) {
  const r = relative(root, dir);
  return !isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep) && !r.split(sep).includes('.git');
}

// A scope is a narrower, physical directory. A focusPaths hint alone is not a write boundary.
export function narrowScope(roots: readonly string[], path: string) {
  if (!path.trim() || !roots.length) invalid('INVALID_SCOPE', '需要一个已授权的目录');
  const dir = realpathSync(isAbsolute(path) ? path : join(roots[0]!, path));
  if (!statSync(dir).isDirectory() || !roots.some(root => within(realpathSync(root), dir)))
    invalid('INVALID_SCOPE', '写入范围必须在项目授权目录内');
  return dir;
}

export function writeRoot(store: WorkspaceStateStore, principal: AgentPrincipal, task: StoredTask) {
  const base = principal.fileScope.writableRoots[0];
  if (!base || task.targetDir || principal.role === 'chief') return task.targetDir ?? base ?? null;
  const root = store.getSetting<string>('root');
  const trust = trustLevel(store);
  if (!root || base === root || trust === 'strict' || !within(root, base) ||
      store.getProject(task.projectId)?.rootDir !== base || store.getSetting('autoTree:' + task.taskId)) return base;
  if (trust === 'autonomous' || probeGit(base, ['rev-parse', '--show-toplevel']) === root) return root;
  return base;
}

export function canWriteTask(store: WorkspaceStateStore, task: StoredTask, agent: AgentPrincipal, dir: string) {
  if (agent.role === 'chief') return !task.readOnly && task.assignee === agent.agentId &&
    store.getSetting('chiefTask:' + task.taskId) === true && store.getProject(task.projectId)?.rootDir === dir &&
    agent.fileScope.projectRoots.includes(dir);
  if (agent.fileScope.writableRoots.includes(dir)) return true;
  if (!task.targetDir) return writeRoot(store, agent, task) === dir;
  return store.getSetting('narrowScope:' + task.taskId) === dir && narrowScope(agent.fileScope.writableRoots, dir) === dir;
}
