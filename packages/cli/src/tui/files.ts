import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, join, parse, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

export type FileContext = { rootDir: string; paths?: string[]; documents?: string[] };
export type FileQuery = {
  op: 'list' | 'preview' | 'download' | 'zip' | 'outputs';
  path?: string;
  taskId?: string;
  offset?: number;
  query?: string;
};
type Entry = { path: string; name: string; dir: boolean; size: number; modified: number };
type Node = Entry & { absolute: string; stat: Stats };
export type Offer = { name: string; size: number | null; mime?: string; zip?: boolean; stream: AsyncGenerator<Uint8Array> };
export type FileResult = { result: object; offer?: Offer };

const block = 192 * 1024,
  previewLimit = 128 * 1024,
  pageSize = 120;
const unsafe = /[\\/:*?"<>|\p{Cc}\p{Cf}]/u;
const protectedNames = [
  /^(?:node_modules|__pycache__|venv|env(?:[.-].*)?|agora\.dev\.ya?ml)$/i,
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|authorized_keys|known_hosts|kubeconfig)$/i,
  /(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|(?:private|api)[-_]?keys?|service[-_]?account)(?:[._-]|$)/i,
  /^(?:remote|deploy|auth|oauth|cookies|exchange)\.json$/i,
  /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|sqlite3?|db)(?:-(?:wal|shm|journal))?$/i,
];
const privateKey = /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|^PuTTY-User-Key-File-|^AGE-SECRET-KEY-/m;

export class FileProblem extends Error {}
function fail(message = '文件不存在、已变化或不在分享范围内'): never {
  throw new FileProblem(message);
}
function visible(name: string) {
  return (
    !!name &&
    !name.startsWith('.') &&
    !unsafe.test(name) &&
    !/[. ]$/.test(name) &&
    Buffer.byteLength(name) <= 255 &&
    !protectedNames.some(rule => rule.test(name.normalize('NFKC')))
  );
}
function partsOf(path: string, doc: boolean) {
  if (typeof path !== 'string' || path.length > 2048) fail();
  const parts = path === '' ? [] : path.split('/');
  if (parts.length > 48 || parts.some((part, i) => !(doc && i === 0 && part === '.agora') && !visible(part))) fail();
  return parts;
}
const entry = ({ path, name, dir, size, modified }: Node): Entry => ({ path, name, dir, size, modified });
const unchanged = (a: Stats, b: Stats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.ctimeMs === b.ctimeMs &&
  a.mtimeMs === b.mtimeMs &&
  b.isFile() &&
  b.nlink === 1;

function picture(bytes: Buffer) {
  const sig = bytes.subarray(0, 12).toString('hex');
  if (sig.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (sig.startsWith('ffd8ff')) return 'image/jpeg';
  if (/^47494638(?:37|39)61/.test(sig)) return 'image/gif';
  if (/^52494646.{8}57454250/.test(sig)) return 'image/webp';
}

class Workspace {
  private constructor(
    private root: string,
    private rootStat: Stats,
    private home: string,
    private context: FileContext,
  ) {}
  static async at(context: FileContext) {
    const root = context.rootDir;
    if (!root || root !== resolve(root) || root === parse(root).root || root === homedir() || (await realpath(root)) !== root)
      fail();
    const configured = resolve(process.env.AGORA_HOME ?? join(homedir(), '.agora'));
    const home = await realpath(configured).catch(error => {
      if (error.code === 'ENOENT') return configured;
      throw error;
    });
    if (root === home || root.startsWith(home + sep)) fail();
    const info = await lstat(root);
    if (!info.isDirectory()) fail();
    return new Workspace(root, info, home, context);
  }

  // The browser never supplies an absolute path. Only the current task's
  // registered board documents may cross the otherwise hidden .agora directory.
  async lookup(path: string): Promise<Node> {
    const doc = !!this.context.documents?.includes(path) && /^\.agora\/artifacts\/(?:[a-f0-9-]{36}\/)?[^/]+\.md$/i.test(path);
    const parts = partsOf(path, doc);
    let absolute = this.root;
    let stat = await lstat(absolute);
    if (stat.dev !== this.rootStat.dev || stat.ino !== this.rootStat.ino) fail();
    for (const part of parts) {
      if (!stat.isDirectory()) fail();
      absolute = join(absolute, part);
      if (absolute === this.home) fail();
      stat = await lstat(absolute);
      if (stat.isSymbolicLink() || stat.dev !== this.rootStat.dev) fail();
    }
    const dir = stat.isDirectory();
    if ((doc && dir) || (!dir && (!stat.isFile() || stat.nlink !== 1)) || (await realpath(absolute)) !== absolute) fail();
    return {
      path,
      name: basename(absolute),
      absolute,
      stat,
      dir,
      size: dir ? 0 : stat.size,
      modified: Math.floor(stat.mtimeMs),
    };
  }

  async names(parent: Node, signal: AbortSignal) {
    if (!parent.dir) fail();
    const list: { name: string; dir: boolean }[] = [];
    const handle = await opendir(parent.absolute);
    for await (const item of handle) {
      signal.throwIfAborted();
      if (!visible(item.name) || !(item.isFile() || item.isDirectory())) continue;
      if (list.length >= 30000) fail('此目录条目过多，请在本机整理后再试');
      list.push({ name: item.name, dir: item.isDirectory() });
    }
    const current = await this.lookup(parent.path);
    if (current.stat.ino !== parent.stat.ino) fail();
    return list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  }

  async children(path: string, query: string, offset: number, signal: AbortSignal) {
    if (typeof query !== 'string' || query.length > 128 || !Number.isSafeInteger(offset) || offset < 0) fail();
    const parent = await this.lookup(path);
    let list = await this.names(parent, signal);
    if (query) list = list.filter(item => item.name.toLowerCase().includes(query.toLowerCase()));
    const rows: Entry[] = [];
    let index = offset;
    for (; index < list.length && rows.length < pageSize; index++) {
      signal.throwIfAborted();
      const child = await this.optional(join(path, list[index]!.name));
      if (child) rows.push(entry(child));
    }
    return { path, entries: rows, next: index < list.length ? index : null };
  }

  async optional(path: string) {
    try {
      return await this.lookup(path);
    } catch (error) {
      if (
        error instanceof FileProblem ||
        ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '')
      )
        return;
      throw error;
    }
  }

  async preview(file: Node) {
    const handle = await this.open(file);
    try {
      const first = await readAt(handle, 0, Math.min(file.size, previewLimit));
      if (privateKey.test(first.toString('utf8'))) fail();
      if (!unchanged(file.stat, await handle.stat())) fail();
      return first;
    } finally {
      await handle.close();
    }
  }

  private async open(file: Node) {
    if (file.dir) fail();
    const handle = await open(file.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await this.lookup(file.path);
      if (!unchanged(file.stat, current.stat) || !unchanged(file.stat, await handle.stat())) fail();
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async *bytes(file: Node, signal: AbortSignal) {
    const handle = await this.open(file);
    try {
      for (let offset = 0; offset < file.size; offset += block) {
        signal.throwIfAborted();
        const data = await readAt(handle, offset, Math.min(block, file.size - offset));
        if (!offset && privateKey.test(data.toString('utf8'))) fail();
        if (!unchanged(file.stat, await handle.stat())) fail();
        yield data;
      }
    } finally {
      await handle.close();
    }
  }

  async *archive(parent: Node, signal: AbortSignal) {
    const queue: Uint8Array[] = [];
    let failure: Error | undefined;
    const zip = new Zip((error, bytes) => {
      if (error) failure = error;
      else if (bytes.length) queue.push(bytes);
    });
    let count = 0,
      total = 0,
      nameBytes = 0;
    const workspace = this;
    async function* visit(node: Node, prefix: string): AsyncGenerator<Uint8Array> {
      signal.throwIfAborted();
      if (++count > 10000 || (total += node.size) > 2 * 1024 ** 3 || (nameBytes += Buffer.byteLength(prefix)) > 2 * 1024 ** 2)
        fail('文件夹过大，请分目录下载');
      if (node.dir) {
        const dir = new ZipPassThrough(prefix + '/');
        zip.add(dir);
        dir.push(new Uint8Array(), true);
        yield* queue.splice(0);
        for (const { name } of await workspace.names(node, signal)) {
          signal.throwIfAborted();
          const child = await workspace.optional(join(node.path, name));
          if (child) yield* visit(child, prefix + '/' + child.name);
        }
      } else {
        // Check the same content policy before writing even a ZIP header.
        const data = workspace.bytes(node, signal);
        try {
          let piece;
          try {
            piece = await data.next();
          } catch (err) {
            if (err instanceof FileProblem) return;
            throw err;
          }
          const file = new ZipDeflate(prefix, { level: 1 });
          zip.add(file);
          while (!piece.done) {
            file.push(piece.value);
            if (failure) throw failure;
            yield* queue.splice(0);
            piece = await data.next();
          }
          file.push(new Uint8Array(), true);
          if (failure) throw failure;
          yield* queue.splice(0);
        } finally {
          await data.return(undefined);
        }
      }
    }
    try {
      yield* visit(parent, visible(parent.name) ? parent.name : 'workspace');
      zip.end();
      if (failure) throw failure;
      yield* queue.splice(0);
    } finally {
      zip.terminate();
    }
  }
}

async function readAt(handle: FileHandle, offset: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(data, filled, length - filled, offset + filled);
    if (!bytesRead) fail();
    filled += bytesRead;
  }
  return data;
}

// Coalesce tiny ZIP headers and split the central directory at the same
// boundary as ordinary file chunks. The consumer controls backpressure.
async function* chunks(source: AsyncGenerator<Uint8Array>, signal: AbortSignal) {
  let buffer = Buffer.allocUnsafe(block),
    used = 0;
  let started = Date.now();
  for await (const piece of source) {
    signal.throwIfAborted();
    let offset = 0;
    while (offset < piece.length) {
      const size = Math.min(block - used, piece.length - offset);
      buffer.set(piece.subarray(offset, offset + size), used);
      used += size;
      offset += size;
      // Send progress even when a directory has thousands of tiny files.
      if (used === block || Date.now() - started >= 500) {
        yield buffer.subarray(0, used);
        buffer = Buffer.allocUnsafe(block);
        used = 0;
        started = Date.now();
      }
    }
  }
  if (used) yield buffer.subarray(0, used);
}

export async function workspaceFile(context: FileContext, request: FileQuery, signal: AbortSignal): Promise<FileResult> {
  const workspace = await Workspace.at(context);
  const { op, path = '', query = '', offset = 0 } = request;
  if (op === 'list') return { result: await workspace.children(path, query, offset, signal) };
  if (op === 'outputs') {
    const paths = new Set([...(context.documents ?? []), ...(context.paths ?? [])]);
    const entries: Entry[] = [];
    for (const path of paths) {
      signal.throwIfAborted();
      const file = await workspace.optional(path);
      if (file && !file.dir) entries.push(entry(file));
    }
    return { result: { entries } };
  }
  const file = await workspace.lookup(path);
  const result = entry(file);
  if (op === 'zip' && file.dir)
    return {
      result,
      offer: {
        name: (visible(file.name) ? file.name : 'workspace') + '.zip',
        zip: true,
        size: null,
        stream: chunks(workspace.archive(file, signal), signal),
      },
    };
  if (file.dir || (op !== 'preview' && op !== 'download')) fail();
  const bytes = await workspace.preview(file);
  const mime = picture(bytes);
  if (op === 'download' || (mime && file.size <= 20 * 1024 * 1024))
    return {
      result,
      offer: { name: file.name, size: file.size, stream: workspace.bytes(file, signal), ...(op === 'preview' && { mime }) },
    };
  let text: string | undefined;
  if (!mime && !bytes.includes(0)) {
    try {
      text = new TextDecoder('utf8', { fatal: true }).decode(bytes, { stream: file.size > bytes.length });
    } catch {
      /* unsupported encoding */
    }
  }
  return { result: { ...result, text, truncated: file.size > bytes.length, imageTooLarge: !!mime } };
}
