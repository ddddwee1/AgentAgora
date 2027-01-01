import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgoraDaemonClient } from '@agora/daemon';
import { FileProblem, workspaceFile, type FileContext, type FileQuery, type Offer } from './files.js';

type Transfer = {
  viewer: string;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  stream?: Offer['stream'];
  busy: boolean;
  current: () => boolean;
  send: (type: string, body: object) => void;
  buffered: () => number;
};

// State lives on the foreground terminal, never the daemon. No contents are
// sent ahead of a browser's HTTP read, and no ticket survives a new watcher.
export class FileSender {
  private readonly transfers = new Map<string, Transfer>();
  private nextSend = 0;

  private expire(key: string, item: Transfer) {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.drop(key), 60000).unref();
  }
  private drop(key: string) {
    const item = this.transfers.get(key);
    if (!item) return;
    this.transfers.delete(key);
    clearTimeout(item.timer);
    item.controller.abort();
    void item.stream?.return(undefined).catch(() => {});
  }
  clear(viewer?: string) {
    for (const [key, item] of this.transfers) if (!viewer || item.viewer === viewer) this.drop(key);
  }

  async request(
    client: AgoraDaemonClient,
    workspaceId: string,
    viewer: string,
    id: string,
    request: FileQuery,
    current: () => boolean,
    send: Transfer['send'],
    buffered: () => number,
  ) {
    if (!id || typeof id !== 'string' || id.length > 80) return;
    const error = (message: string) => send('result', { id, ok: false, message });
    if (!current()) return error('工作区已离线，请重新连接');
    if (this.transfers.size >= 16 || [...this.transfers.values()].filter(t => t.viewer === viewer).length >= 5)
      return error('正在读取多个文件，请稍后再试');
    const key = randomUUID();
    const item: Transfer = { viewer, controller: new AbortController(), busy: false, current, send, buffered };
    this.transfers.set(key, item);
    this.expire(key, item);
    try {
      const taskId = request?.taskId;
      if (
        !request ||
        (taskId !== undefined && (typeof taskId !== 'string' || !taskId || taskId.length > 200)) ||
        (request.op === 'outputs' && !taskId)
      )
        throw new FileProblem('请指定有效的文件或任务');
      const context = await client.request<FileContext>('workspace.file_context', { workspaceId, taskId });
      const { signal } = item.controller;
      signal.throwIfAborted();
      const { result, offer } = await workspaceFile(context, request, signal);
      if (!current() || signal.aborted) return;
      if (!offer) return send('result', { id, ok: true, files: result });
      const { stream, ...header } = offer;
      item.stream = stream;
      send('fileOffer', { id, key, files: result, ...header });
    } catch (e) {
      if (current() && !item.controller.signal.aborted)
        error(e instanceof FileProblem ? e.message : '无法读取文件，请确认文件仍存在、可读且终端已更新');
    } finally {
      if (!item.stream) this.drop(key);
    }
  }

  async pull(viewer: string, key: string, stop: boolean) {
    const item = this.transfers.get(key);
    if (!item || item.viewer !== viewer || !item.stream) return;
    if (stop) return this.drop(key);
    if (item.busy) return;
    item.busy = true;
    this.expire(key, item);
    const { signal } = item.controller;
    try {
      if (!item.current()) throw Error();
      const next = await item.stream.next();
      const at = Math.max(Date.now(), this.nextSend);
      this.nextSend = at + 8;
      if (at > Date.now()) await delay(at - Date.now(), undefined, { signal });
      while (item.buffered() > 512000 && item.current()) await delay(25, undefined, { signal });
      if (!item.current() || signal.aborted) throw Error();
      if (next.done) {
        item.send('fileData', { key, done: true });
        this.drop(key);
      } else item.send('fileData', { key, data: Buffer.from(next.value).toString('base64') });
    } catch (error) {
      if (!signal.aborted)
        item.send('fileData', { key, error: error instanceof FileProblem ? error.message : '文件已变化或传输中断' });
      this.drop(key);
    } finally {
      item.busy = false;
    }
  }
}
