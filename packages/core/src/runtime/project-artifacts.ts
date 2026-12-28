import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AgentPrincipal } from '@agora/protocol';
import { RevisionConflictError } from '../errors.js';
import type { StoredTask, WorkspaceStateStore } from '../store/state-store.js';
import { conflict, deny, invalid, required } from '../support.js';
import { clippedReply } from '../store/records.js';
import { visibleResults } from '../waitgroup/waitgroup-engine.js';
import { taskFile } from './scratch.js';
import { sharedBoard } from './collaborate.js';

const fileLimit = 128 * 1024;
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

// Reads a regular file whose path does not lead through a link, and that does not change meanwhile.
async function localBytes(root: string, path: string, signal: AbortSignal) {
  const file = join(root, path);
  signal.throwIfAborted();
  if (await realpath(dirname(file)) !== dirname(file) || !(await lstat(file)).isFile())
    deny('只允许读取目录内的普通文件');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > fileLimit) deny('文件必须在 128 KiB 以内');
    const current = await lstat(file);
    if (stat.dev !== current.dev || stat.ino !== current.ino || await realpath(file) !== file)
      deny('文件路径发生变化，请重试');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const {bytesRead} = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) deny('文件大小已改变，请重试');
    return bytes.subarray(0, offset);
  } finally { await fd.close(); }
}

// A project document belongs to the registered checkout, not the agent's temporary cwd.
export async function projectDocument(store: WorkspaceStateStore, actor: AgentPrincipal, task: StoredTask | null,
  args: Record<string, unknown>, signal?: AbortSignal) {
  const write = args.action === 'write';
  const fields = ['action', 'artifact', 'commandId', ...(write ? ['text', 'itemId', 'revision', 'evidenceRef', 'file', 'versioned'] : ['offset','limit'])];
  if (Object.keys(args).some(k => !fields.includes(k)) || typeof args.artifact !== 'string')
    invalid('INVALID_DOCUMENT', '请单独指定共享文档和一种正文来源');
  const scope=store.getSetting<string>('reset.documents');
  if(scope && !/^[a-f0-9-]{36}$/.test(scope)) deny('项目文档范围无效');
  const prefix='.agora/artifacts/'+(scope?scope+'/':'');
  const name = args.artifact.startsWith(prefix) ? args.artifact.slice(prefix.length) : args.artifact.replace(/^\.agora\/artifacts\//, '');
  const list = !write && name === '*';
  if (!list && (!documentName.test(name) || Buffer.byteLength(name) > 255))
    invalid('INVALID_DOCUMENT', '请使用单个 Markdown 文件名，如 build-plan.md');

  const { project } = store;
  let text = args.text;
  const board = args.itemId !== undefined || args.revision !== undefined;
  if (write && [board, text !== undefined, args.file !== undefined, args.evidenceRef !== undefined].filter(Boolean).length !== 1)
    invalid('INVALID_DOCUMENT', '正文来源只选一种：text、itemId 与 revision、evidenceRef 或 file');
  if (write && board) {
    if (typeof args.itemId !== 'string' || !Number.isSafeInteger(args.revision))
      invalid('INVALID_DOCUMENT', '导出当前看板正文时只传 itemId 和 revision');
    const item = required(store.getBoardItem(task ? sharedBoard(store, task) : 'council', args.itemId), 'Board item', args.itemId);
    if (args.revision !== item.revision) throw new RevisionConflictError('board:' + args.itemId, Number(args.revision), item.revision);
    text = item.content.text;
  } else if (write && args.evidenceRef !== undefined) {
    if (!task || typeof args.evidenceRef !== 'string' || !args.evidenceRef) deny('需要当前任务可读的交付引用');
    const report = visibleResults(store,task,args.evidenceRef)[0];
    if (!report?.evidence || report.evidence.includes(clippedReply))
      deny('报告不可读、已失效或缺少原文，请先核实交付');
    // Archiving is not a read receipt and never adopts the delivery.
    text = report.evidence;
  } else if (write && args.file !== undefined) {
    if (!task || typeof args.file !== 'string') deny('请在执行任务中指定文件');
    const {input,stat} = taskFile(store,task,args.file);
    const bytes = await localBytes(dirname(input),basename(input),signal ?? new AbortController().signal);
    const now = store.getTask(task.taskId);
    if (!now || now.assignee!==actor.agentId || now.revision!==task.revision ||
        store.getWave(task.waveId)?.cancelledByUser)
      deny('任务已改变，请重新确认');
    const current = taskFile(store,now,args.file);
    if (current.input!==input || current.stat.ino!==stat.ino || current.stat.dev!==stat.dev ||
        current.stat.ctimeMs!==stat.ctimeMs || bytes.length!==stat.size) deny('文件已变化，请重新确认');
    if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes))
      invalid('INVALID_DOCUMENT','只支持 UTF-8 文本文件');
    text = bytes.toString('utf8');
  }
  if (write && (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > fileLimit))
    invalid('INVALID_DOCUMENT', '需要非空的 Markdown 正文，最多 128 KiB');

  signal?.throwIfAborted();
  let dir = project.rootDir;
  if (realpathSync(dir) !== dir) deny('项目目录已改变');
  for (const part of ['.agora', 'artifacts',...(scope?[scope]:[])]) {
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
  const receipt = { path: prefix + name,
    ...(write && typeof text==='string' && {bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')}) };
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
  if (typeof text==='string' && content !== text) {
    const sha256=createHash('sha256').update(content).digest('hex');
    const suffix='-'+receipt.sha256!.slice(0,12)+'.md';
    let stem=name.slice(0,-3);
    while(Buffer.byteLength(stem+suffix)>255) stem=Array.from(stem).slice(0,-1).join('');
    const next=stem+suffix;
    if (args.versioned!==true)
      conflict('DOCUMENT_EXISTS','同名文档已存在，原文摘要 '+sha256.slice(0,12)+'。请使用 '+next+' 或传 versioned:true 另存。');
    signal?.throwIfAborted();
    if (realpathSync(dir)!==dir) deny('项目文档目录已改变');
    const target=join(dir,next);
    if (!createFile(target,text)) {
      const existing=lstatSync(target);
      if (!existing.isFile() || existing.nlink!==1 ||
          (await localBytes(dir,next,signal??new AbortController().signal)).toString('utf8')!==text)
        conflict('DOCUMENT_EXISTS','版本文件已存在且内容不一致，请换名');
    }
    return {...receipt,path:prefix+next,previousPath:receipt.path,previousSha256:sha256};
  }
  return receipt;
}
