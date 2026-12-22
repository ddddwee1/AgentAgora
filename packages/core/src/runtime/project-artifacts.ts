import { randomUUID } from 'node:crypto';
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentPrincipal } from '@agora/protocol';
import { RevisionConflictError } from '../errors.js';
import { fileLimit, localBytes } from '../library-files.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, deny, invalid, required } from '../support.js';
import { sharedBoard } from './review-material.js';

const documentName = /^[\p{L}\p{N}_-][\p{L}\p{N}._-]*\.md$/u;

// Publish complete files only. Concurrent writers and repeated calls never replace a document.
function createFile(path: string, text: string) {
  const tmp = join(dirname(path), '.' + randomUUID() + '.tmp');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, text);
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return false;
  } finally {
    closeSync(fd);
    unlinkSync(tmp);
  }
}

// A project document belongs to the registered checkout, not the agent's temporary cwd.
export async function projectDocument(store: WorkspaceStateStore, actor: AgentPrincipal, task: StoredTask | null,
  args: Record<string, unknown>, signal?: AbortSignal) {
  const write = args.action === 'write';
  const fields = ['action', 'artifact', 'projectId', 'commandId', ...(write ? ['text', 'itemId', 'revision'] : ['offset','limit'])];
  if (Object.keys(args).some(k => !fields.includes(k)) || typeof args.artifact !== 'string')
    invalid('INVALID_DOCUMENT', '请单独指定共享文档，保存时传 text 或 itemId 和 revision');
  const name = args.artifact.replace(/^\.agora\/artifacts\//, '');
  const list = !write && name === '*';
  if (!list && (!documentName.test(name) || Buffer.byteLength(name) > 255))
    invalid('INVALID_DOCUMENT', '请使用单个 Markdown 文件名，如 build-plan.md');

  const bound = task?.projectId ?? actor.projectId;
  if (bound && args.projectId !== undefined && args.projectId !== bound) deny('只可访问当前项目文档');
  const projects = store.listProjects('active');
  const id = bound ?? args.projectId;
  const project = id === undefined && new Set(projects.map(p => p.rootDir)).size === 1
    ? projects[0] : projects.find(p => p.projectId === id);
  if (!project) invalid('PROJECT_REQUIRED', '请用 projectId 指定一个活跃项目');
  if (write && store.getSetting<string[]>('org.frozen')?.includes(project.projectId)) deny('项目正在重组');

  let text = args.text;
  if (write && (args.itemId !== undefined || args.revision !== undefined)) {
    if (text !== undefined || typeof args.itemId !== 'string' || !Number.isSafeInteger(args.revision))
      invalid('INVALID_DOCUMENT', '导出当前看板正文时只传 itemId 和 revision');
    const item = required(store.getBoardItem(task ? sharedBoard(store, task) : 'council', args.itemId), 'Board item', args.itemId);
    if (args.revision !== item.revision) throw new RevisionConflictError('board:' + args.itemId, Number(args.revision), item.revision);
    text = item.content.text;
  }
  if (write && (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > fileLimit))
    invalid('INVALID_DOCUMENT', '需要非空的 Markdown 正文，最多 128 KiB');

  signal?.throwIfAborted();
  let dir = project.rootDir;
  if (realpathSync(dir) !== dir) deny('项目目录已改变');
  for (const part of ['.agora', 'artifacts']) {
    dir = join(dir, part);
    if (write && !lstatSync(dir, { throwIfNoEntry: false })) {
      mkdirSync(dir, { mode: 0o700 });
      if (part === 'artifacts') createFile(join(dir, '.gitignore'), '*\n');
    }
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry && list) return { files: [] };
    if (!entry?.isDirectory() || realpathSync(dir) !== dir) deny('共享文档目录不存在或不是项目内的实际目录');
  }
  if (list) return { files: readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && documentName.test(f.name)).map(f => f.name).sort() };
  const receipt = { projectId: project.projectId, path: '.agora/artifacts/' + name };
  const path = join(dir, name);
  if (write && typeof text === 'string' && createFile(path, text)) return receipt;
  const file = required(lstatSync(path, { throwIfNoEntry: false }), 'Document', name);
  if (!file.isFile() || file.nlink !== 1) deny('只允许读取独立的普通文件');
  const content = (await localBytes(dir, name, signal ?? new AbortController().signal)).toString('utf8');
  if (!write) {
    const {offset=0,limit=6000}=args;
    if (typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0 ||
        typeof limit!=='number' || !Number.isSafeInteger(limit) || limit<1)
      invalid('INVALID_DOCUMENT','offset 和 limit 必须是有效的字符区间');
    const text=content.slice(offset,offset+limit);
    return { ...receipt, text, offset, total:content.length,
      ...(offset+text.length<content.length && {nextOffset:offset+text.length}) };
  }
  if (content !== text) conflict('DOCUMENT_EXISTS', '同名文档已存在，请使用新的文件名');
  return receipt;
}
