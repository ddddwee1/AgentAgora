import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';
import type { AgentPrincipal } from '@agora/protocol';
import type { AgoraOrchestrator } from './orchestrator.js';
import { AgoraCoreError } from './errors.js';
import { conflict, deny, invalid } from './support.js';
import { entryLimit, fileLimit, localBytes, localIndex, localRoot, projectRoot, validPath } from './library-files.js';
import { publishedLibrary } from './published-library.js';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const stale = () => conflict('LIBRARY_CHANGED', '资料版本已改变，请重新搜索');
const text = (bytes: Buffer) => !bytes.includes(0) && isUtf8(bytes);
const scanLimit = 8 * 1024 * 1024;
let active = 0;

const libraryHome = () => resolve(process.env.AGORA_HOME || join(homedir(), '.agora'));
const commons = (home:string) => resolve(process.env.AGORA_COMMONS_DIR || join(home, 'commons'));

// Discovery only. Reads still validate the actual project, checkout and file.
export function hasLibrary(root?:string) {
  const home = libraryHome();
  return existsSync(join(home,'published','.git')) || existsSync(commons(home)) ||
    !!root && ['knowledge','skills','tools'].some(section => existsSync(join(root,'.agora',section)));
}

// The caller chooses a scope, never a directory, remote or Git revision.
export async function readLibrary(org: AgoraOrchestrator, args: Record<string,unknown>, actor?: AgentPrincipal, connection?: AbortSignal) {
  if (active >= 8) conflict('LIBRARY_BUSY', '资料查询繁忙，请稍后重试');
  const signal = AbortSignal.any([org.librarySignal(actor?.agentId), AbortSignal.timeout(8000), ...(connection ? [connection] : [])]);
  active++;
  try {
    signal.throwIfAborted();
    const result = await queryLibrary(org, args, actor, signal);
    signal.throwIfAborted();
    if (actor) org.policyGate.assertPrincipalActive(actor);
    return result;
  } catch (error) {
    if (signal.aborted) invalid('LIBRARY_CANCELLED', '资料查询已取消或超时，请缩小范围后重试');
    if (error instanceof AgoraCoreError) throw error;
    invalid('LIBRARY_UNAVAILABLE', '资料不可用，请检查文件与目录权限');
  } finally { active--; }
}

async function queryLibrary(org: AgoraOrchestrator, args: Record<string,unknown>, actor: AgentPrincipal | undefined, signal: AbortSignal) {
  const caller = actor && org.policyGate.assertPrincipalActive(actor);
  const action = args.action ?? (args.path != null ? 'read' : 'list');
  const search = action === 'search';
  const sync = action === 'sync';
  const scope = args.scope ?? ((sync || search || args.ref) && !args.projectId ? 'shared' : 'project');
  if (args.commitSha !== undefined || args.version !== undefined || args.root !== undefined)
    invalid('INVALID_LIBRARY_REF', '只允许核对搜索结果返回的 ref，不能选择任意目录或提交');
  if (scope !== 'shared' && scope !== 'project' && scope !== 'local') invalid('INVALID_SCOPE','请选择 shared、project 或 local');
  const task = caller && org.getActiveExecutionContextForAgent(caller.agentId);
  const projectId = String(args.projectId ?? caller?.projectId ?? (task && org.store.getTask(task.taskId)?.projectId) ?? '');
  if (caller?.projectId && projectId !== caller.projectId) deny('请选择自己的项目');
  const path = typeof args.path === 'string' ? args.path : undefined;
  const assertSync = () => {
    const live = task && org.store.getTask(task.taskId);
    if (!live || !task || !caller || caller.role!=='chief' || org.isReadOnlyTask(live) || live.repoWrite===false ||
        !org.canSaveDocument(caller.agentId,live) || org.parallel.state(live.taskId)?.verify ||
        org.getActiveExecutionContextForAgent(caller.agentId)?.attemptId!==task.attemptId ||
        org.store.getSetting<string[]>('org.frozen')?.includes(live.projectId))
      deny('仅执行可写任务的 Chief 可同步共享库');
    org.policyGate.assertPrincipalActive(caller);
  };
  if (sync) {
    if (scope!=='shared' || Object.keys(args).some(key=>!['action','scope','commandId'].includes(key)))
      invalid('INVALID_LIBRARY_ACTION','sync 只同步已配置的共享库，无需路径、远端或版本参数');
    assertSync();
  } else if (action === 'read') {
    if (!path || !validPath(path) || (scope === 'shared' && !path.startsWith('knowledge/')))
      invalid('INVALID_LIBRARY_PATH', '需要所选资料库中的相对文件名');
  } else if ((!search && action !== 'list') || args.path != null || args.ref != null)
    invalid('INVALID_LIBRARY_ACTION', '请选择 list、search 或 read，只有 read 接受 path 和 ref');
  const query = String(args.query ?? '').trim().toLowerCase();
  const terms = query.split(/\s+/);
  if ((search && !query) || query.length > 256 || (search && terms.length > 12))
    invalid('INVALID_LIBRARY_QUERY', '请输入搜索内容，最多 256 个字符、12 个关键词');

  const home = libraryHome();
  const project = scope === 'project' ? projectRoot(org, projectId, caller) : undefined;
  const published = scope === 'shared' ? await publishedLibrary(home, signal, path, sync ? assertSync : undefined) : undefined;
  const root = published ? undefined : await localRoot(project?.root ?? commons(home));
  const location = published
    ? {scope, sourceId: published.sourceId, version: published.version, ref: published.ref, label: '已发布 · 本机同步版本'}
    : project ? {scope, projectId: projectId || undefined, checkout: project.checkout, label: '项目草稿 · 未发布'}
    : {scope, label: '本机资料 · 未发布'};
  if (sync && published) return {...location, total:published.entries.length};
  const checkBinding = () => {
    if (!project) return;
    const current = projectRoot(org, projectId, caller);
    if (project.root !== current.root || project.binding !== current.binding) stale();
  };
  if (published && args.ref !== undefined && args.ref !== published.ref) stale();
  if (path) {
    const entry = published?.entries.find(b => b.path === path);
    if (published && (!entry || entry.size > fileLimit)) deny('未找到已发布的普通文本文件，或资料超过 128 KiB');
    const bytes = published ? (await published.read([entry!]))[0]!
      : await localBytes(root ?? deny('资料目录不可用'), path, signal);
    checkBinding();
    if (!text(bytes)) deny('仅支持 UTF-8 文本资料');
    const contentSha256 = sha256(bytes);
    const ref = published?.ref ?? 'sha256:' + contentSha256;
    if (args.ref !== undefined && args.ref !== ref) stale();
    return {...location, path, ref, contentSha256, content: bytes.toString('utf8')};
  }

  const local = root && !published ? await localIndex(root, search, signal) : undefined;
  const files = published ? published.entries.slice(0,entryLimit).map(b => b.path) : local?.files ?? [];
  let skipped = published?.skipped ?? local?.skipped ?? 0;
  let truncated = !!local?.truncated || (published?.entries.length ?? 0) > entryLimit;
  const available = !!(published || root);
  if (!search) {
    const filtered = files.filter(f => validPath(f) && f.toLowerCase().includes(query)).sort();
    checkBinding();
    return {...location, available, files: filtered.slice(0,200), total: filtered.length, skipped, truncated: truncated || filtered.length > 200};
  }

  const matches: {priority: number; density: number; path: string; line: number; excerpt: string; ref: string; contentSha256: string}[] = [];
  let scanned = 0, bytesRead = 0;
  const examine = (path: string, bytes: Buffer) => {
    bytesRead += bytes.length;
    if (!text(bytes)) { skipped++; return; }
    scanned++;
    const content = bytes.toString('utf8');
    const folded = content.toLowerCase();
    if (!terms.every(term => folded.includes(term))) return;
    let priority = 0, density = 0;
    let line = folded.slice(0,folded.indexOf(terms[0]!)).split('\n').length;
    const rows = content.split('\n');
    if (published) {
      // Prefer a topic's own card to an index linking to it. Excerpt the
      // matching title or passage, retaining line numbers in the original blob.
      for (let i=0;i<rows.length;i++) {
        const row = rows[i]!.toLowerCase();
        if (!terms.every(t=>row.includes(t))) continue;
        const score = /^(?:title:\s|#\s)/.test(row) ? 2 : 1;
        if (score > priority) { priority = score; line = i+1; }
        if (priority === 2) break;
      }
      // Bound repeated-term weight and use the least frequent search term.
      density = Math.min(...terms.map(t=>folded.split(t,65).length-1)) / folded.length;
    }
    const row = rows[line - 1]!;
    const start = Math.max(0, row.toLowerCase().indexOf(terms[0]!) - 60);
    const excerpt = row.slice(start, start + 240).trim();
    const contentSha256 = sha256(bytes);
    matches.push({priority, density, path, line, excerpt, contentSha256, ref: published?.ref ?? 'sha256:' + contentSha256});
  };

  // Small, bounded batches keep subprocess count low and yield between blocks.
  for (let i = 0; i < files.length;) {
    signal.throwIfAborted();
    if ((!published && matches.length >= 20) || bytesRead >= scanLimit) { truncated = true; break; }
    if (published) {
      const batch = [];
      let size = 0;
      while (i < files.length && batch.length < 512 && size < 512 * 1024) {
        const blob = published.entries[i++]!;
        if (!validPath(blob.path) || blob.size > fileLimit) { skipped++; continue; }
        if (bytesRead + size + blob.size > scanLimit) { truncated = true; i = files.length; break; }
        batch.push(blob);
        size += blob.size;
      }
      if (!batch.length) continue;
      const data = await published.read(batch);
      for (const [j, blob] of batch.entries()) {
        examine(blob.path, data[j]!);
      }
    } else {
      const name = files[i++]!;
      try {
        const bytes = await localBytes(root!, name, signal);
        if (bytesRead + bytes.length > scanLimit) { truncated = true; break; }
        examine(name, bytes);
      } catch { signal.throwIfAborted(); skipped++; }
    }
  }
  checkBinding();
  if (published) matches.sort((a,b) => b.priority - a.priority || b.density - a.density);
  const hits = matches.slice(0,20).map(({priority: _p, density: _d, ...hit}) => hit);
  return {...location, available, hits, scanned, skipped, bytesRead, truncated:truncated || matches.length > hits.length};
}
