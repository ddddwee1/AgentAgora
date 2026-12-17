import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentPrincipal } from '@agora/protocol';
import type { AgoraOrchestrator } from './orchestrator.js';
import { deny, invalid, required } from './support.js';

export const fileLimit = 128 * 1024;
export const entryLimit = 4096;
const sections = ['knowledge', 'tools', 'skills'];
const allowed = (part: string) => !!part && part.length <= 255 && !part.startsWith('.') &&
  !/[\\/\x00-\x1f\x7f]/.test(part) && part !== 'node_modules';

export function validPath(path: string) {
  const parts = path.split('/');
  return path.length <= 1024 && parts.length > 1 && sections.includes(parts[0]!) && parts.every(allowed);
}

// Never derive a project library from task.targetDir (it can be a narrowed subdirectory).
export function projectRoot(org: AgoraOrchestrator, projectId: string, actor?: AgentPrincipal) {
  const {store} = org;
  const project = projectId ? required(store.getProject(projectId), 'Project', projectId) : undefined;
  const base = project?.rootDir ?? store.getSetting<string>('root');
  if (!base || (project && project.status !== 'active')) invalid('MISSING_ROOT','项目资料不可用');
  const task = actor && org.getActiveExecutionContextForAgent(actor.agentId);
  if (task) {
    const records = store.listWorktreeRecords({projectId, taskId: task.taskId}).filter(w => w.agentId === actor.agentId);
    if (records.length) {
      const active = records.filter(w => w.status === 'active');
      if (active.length !== 1) deny('任务工作副本已不可用');
      return {root: join(active[0]!.worktreePath, '.agora'), checkout: 'worktree', binding: active[0]!.worktreeId};
    }
  }
  return {root: join(base, '.agora'), checkout: 'project', binding: project?.epoch};
}

const directory = (file: string) => lstat(file).then(s => s.isDirectory(), (e: NodeJS.ErrnoException) => {
  if (e.code === 'ENOENT') return false;
  throw e;
});

// Resolve the trusted base once. Reject links at the root and on the path to a file.
export async function localRoot(root: string) {
  if (!await directory(root)) return;
  const canonical = await realpath(root);
  if (!await directory(root)) deny('资料目录已改变');
  return canonical;
}

export async function localIndex(root: string, search: boolean, signal: AbortSignal) {
  const files: string[] = [];
  let remaining = entryLimit, skipped = 0;
  async function visit(path: string) {
    const dir = join(root, path);
    if (!await directory(dir) || await realpath(dir) !== dir) return;
    const children = [];
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      if (--remaining < 0) break;
      const child = path + '/' + entry.name;
      if (!allowed(entry.name)) continue;
      if (child.length > 1024) { skipped++; continue; }
      if (entry.isDirectory()) children.push(child);
      else if (entry.isFile()) files.push(child);
      else skipped++;
    }
    for (const child of children.sort()) {
      if (remaining < 0) break;
      await visit(child);
    }
  }
  for (const part of search ? ['knowledge'] : sections) {
    if (remaining < 0) break;
    await visit(part);
  }
  return {files: files.sort(), skipped, truncated: remaining < 0};
}

export async function localBytes(root: string, path: string, signal: AbortSignal) {
  const file = join(root, path);
  signal.throwIfAborted();
  if (await realpath(dirname(file)) !== dirname(file) || !(await lstat(file)).isFile())
    deny('只允许读取目录内的普通文件');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > fileLimit) deny('资料必须是 128 KiB 以内的文本文件');
    const current = await lstat(file);
    if (stat.dev !== current.dev || stat.ino !== current.ino || await realpath(file) !== file)
      deny('资料路径发生变化，请重新搜索');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const {bytesRead} = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) deny('资料大小已改变，请重新搜索');
    return bytes.subarray(0, offset);
  } finally { await fd.close(); }
}
