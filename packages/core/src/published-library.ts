import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { invalid } from './support.js';

const execute = promisify(execFile);
const published = 'refs/remotes/origin/published';
type Blob = { path: string; size: number; oid: string };

// Reads only use the pinned local snapshot. Explicit sync is restricted to
// this clone's configured origin and rechecks the caller before advancing it.
export async function publishedLibrary(home: string, signal: AbortSignal, path?: string, sync?: () => void) {
  const dir = join(home, 'published');
  const gitDir = join(dir, '.git');
  const directory = (p: string) => lstat(p).then(s => s.isDirectory(), () => false);
  if (!await directory(dir) || !await directory(gitDir))
    invalid('NO_LIBRARY', '未配置共享发布库。请先按 README 同步知识库，或用 --scope project 查项目草稿。');

  async function git(args: string[], maxBuffer: number, input?: string) {
    signal.throwIfAborted();
    const network = args[0]==='fetch' || args[0]==='ls-remote';
    const job = execute('git', ['--no-replace-objects', '--literal-pathspecs', '--git-dir=' + gitDir,
      '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: dir, env: {PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
        ...(network ? {HOME: process.env.HOME, GIT_ALLOW_PROTOCOL: 'https:ssh:file', GCM_INTERACTIVE: 'never',
          GIT_SSH_COMMAND: 'ssh -o BatchMode=yes'} : {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'})},
      signal, encoding: 'buffer', maxBuffer, timeout: 5000,
    });
    job.child.stdin?.on('error', () => {}).end(input);
    try { return (await job).stdout; }
    catch {
      signal.throwIfAborted();
      if (sync) invalid('LIBRARY_SYNC', network ? '无法同步共享库，请检查 origin、网络与 Git 访问权限' :
        args[0]==='merge-base' ? '发布分支无法快进，请核对发布历史' : '无法更新本机发布版本，请重新检查共享库');
      invalid('LIBRARY_UNAVAILABLE', '无法读取本机发布版本。请核对 published 分支、仓库大小和同步状态。');
    }
  }

  // Each frame is header + exactly N original bytes + LF. The caller bounds
  // each batch before requesting it. Never parse blob content as line protocol.
  async function read(blobs: Blob[]) {
    const bytes = await git(['cat-file', '--batch'], blobs.reduce((n,b) => n + b.size + 128, 0),
      blobs.map(b => b.oid + '\n').join(''));
    let offset = 0;
    const parts = blobs.map(b => {
      const header = Buffer.from(b.oid + ' blob ' + b.size + '\n');
      const start = offset + header.length;
      const end = start + b.size;
      if (!bytes.subarray(offset, start).equals(header) || bytes[end] !== 10)
        invalid('LIBRARY_UNAVAILABLE', '资料不完整，请重新同步');
      offset = end + 1;
      return bytes.subarray(start, end);
    });
    if (offset !== bytes.length) invalid('LIBRARY_UNAVAILABLE', '发布版本校验失败');
    return parts;
  }

  async function snapshot(version: string) {
    const tree = await git(['ls-tree', '-rlz', version, '--', 'library.id', path ?? 'knowledge/'], 1024 * 1024);
    const entries: Blob[] = [];
    let id: Blob | undefined;
    let skipped = 0;
    for (const line of tree.toString('utf8').split('\0')) {
      if (!line) continue;
      const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/.exec(line);
      if (!match || line.includes('\ufffd')) { skipped++; continue; }
      const blob = {path: match[3]!, size: Number(match[2]), oid: match[1]!};
      if (blob.path === 'library.id') id = blob;
      else if (blob.path.startsWith('knowledge/') && (!path || path === blob.path)) entries.push(blob);
    }
    if (!id || id.size > 128) invalid('LIBRARY_ID', '发布库根目录缺少有效的 library.id');
    const sourceId = (await read([id]))[0]!.toString().trim();
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}._-]{0,63}$/u.test(sourceId))
      invalid('LIBRARY_ID', 'library.id 需要稳定的短名称，不能使用路径或网址');
    return {sourceId, version, ref: sourceId + '@' + version, entries, skipped, read};
  }

  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  const version = (await git(['show-ref', '--verify', '--hash', published], 4096)).toString().trim();
  if (!oid.test(version)) invalid('LIBRARY_UNAVAILABLE','无效的发布版本');
  const current = await snapshot(version);
  if (!sync) return current;

  const upstream = 'refs/heads/published';
  const [head, branch] = (await git(['ls-remote','--refs','--exit-code','origin',upstream],4096)).toString().trim().split('\t');
  if (!head || !oid.test(head) || branch!==upstream) invalid('LIBRARY_SYNC','无法确认已发布分支');
  if (head===version) return current;
  // Fetch objects only. A rejected publication never changes the local snapshot.
  sync();
  await git(['fetch','--quiet','--no-tags','--no-write-fetch-head','--no-auto-maintenance',
    '--no-recurse-submodules','--refmap=','origin',head],4096);
  await git(['merge-base','--is-ancestor',version,head],4096);
  const next = await snapshot(head);
  if (next.sourceId!==current.sourceId) invalid('LIBRARY_ID','发布库名称改变，请核对来源');
  sync();
  await git(['update-ref','--no-deref',published,head,version],4096);
  return next;
}
