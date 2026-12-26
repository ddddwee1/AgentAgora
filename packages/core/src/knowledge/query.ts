import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { LibraryMount } from '@agora/protocol';
import { AgoraCoreError } from '../errors.js';
import { entryLimit, validPath } from '../library-files.js';
import { conflict, deny, invalid } from '../support.js';
import { localSnapshot, syncSnapshot } from './cache.js';
import { byteLimit, type Article, type Manifest } from './snapshot.js';

function location(manifest: Manifest) {
  const {sourceId, revision, version} = manifest;
  return {sourceId, revision, version, ref: sourceId + '@' + version};
}

function passage(content: string, terms: string[]) {
  const folded = content.toLowerCase();
  if (!terms.every(t => folded.includes(t))) return;
  let priority = 0, line = folded.slice(0, folded.indexOf(terms[0]!)).split('\n').length;
  const rows = content.split('\n');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.toLowerCase();
    if (!terms.every(t => row.includes(t))) continue;
    const score = /^(?:title:\s|#\s)/.test(row) ? 2 : 1;
    if (score > priority) { priority = score; line = i + 1; }
    if (priority === 2) break;
  }
  const density = Math.min(...terms.map(t => folded.split(t, 65).length - 1)) / folded.length;
  const row = rows[line - 1]!;
  const start = Math.max(0, row.toLowerCase().indexOf(terms[0]!) - 60);
  return {priority, density, line, excerpt: row.slice(start, start + 240).trim()};
}

type Hit = NonNullable<ReturnType<typeof passage>> & ReturnType<typeof location> &
  {path: string; docId: string; contentSha256: string};
type Source = {sourceId: string; name?: string; available: boolean; error?: string; scanned: number;
  truncated: boolean; version?: string; revision?: number; ref?: string};
type Reader = NonNullable<ReturnType<typeof localSnapshot>>;
type Cursor = {reader: Reader; status: Source; entries: Article[]; index: number};

function unavailable(status: Source, error?: unknown) {
  status.available = false;
  status.error = error instanceof AgoraCoreError ? error.code : 'LIBRARY_UNAVAILABLE';
}

export async function queryShared(home: string, mounts: LibraryMount[], args: Record<string, unknown>,
  action: string, query: string, projectId: string, signal: AbortSignal, check: () => void) {
  const {sourceId, ref} = args;
  const prefix = typeof args.prefix === 'string' ? args.prefix.replace(/\/$/, '') : args.prefix;
  if (sourceId !== undefined && typeof sourceId !== 'string') invalid('LIBRARY_ID', '需要知识库 ID');
  const fromRef = typeof ref === 'string' ? /^([a-z0-9][a-z0-9_-]{0,63})@[a-f0-9]{64}$/.exec(ref)?.[1] : undefined;
  if (ref !== undefined && (!fromRef || (sourceId !== undefined && fromRef !== sourceId)))
    invalid('INVALID_LIBRARY_REF', '请使用同一个库的来源和版本引用');
  if (prefix !== undefined && (typeof prefix !== 'string' || !prefix.startsWith('knowledge/') ||
      !validPath(prefix) || !['list', 'search'].includes(action)))
    invalid('INVALID_LIBRARY_PATH', '目录筛选只适用于共享库的 list 和 search，请填写 knowledge/ 下的目录');
  const id = sourceId ?? fromRef;
  const selected = id === undefined ? mounts : mounts.filter(s => s.id === id);
  if (id !== undefined && !selected.length) deny('该共享库不可用');
  if (!selected.length && action !== 'sources') invalid('NO_LIBRARY', '未配置可用的共享库，请检查本机 libraries.yaml');
  if ((action === 'read' || action === 'sync') && selected.length !== 1)
    invalid('LIBRARY_AMBIGUOUS', '请指定一个知识库，读原文也可使用搜索结果的 ref');
  const common = {scope: 'shared', projectId: projectId || undefined, label: '已发布 · 本机同步版本'};
  if (action === 'sync') {
    const manifest = await syncSnapshot(home, selected[0]!, signal, check);
    return {...common, ...location(manifest), total: manifest.articles.length};
  }

  const sources: Source[] = [], cursors: Cursor[] = [];
  const single = selected.length === 1;
  const required = action !== 'sources' && single;
  try {
    for (const mount of selected) {
      const status: Source = {sourceId: mount.id, name: mount.name, available: true, scanned: 0, truncated: false};
      sources.push(status);
      try {
        const reader = localSnapshot(home, mount);
        if (!reader) invalid('NO_SNAPSHOT', '本机尚未同步此知识库，请先同步');
        Object.assign(status, location(reader.manifest));
        const entries = reader.manifest.articles.filter(a => !prefix || a.path.startsWith(prefix + '/'));
        cursors.push({reader, status, entries, index: 0});
      } catch (error) {
        if (required) throw error;
        unavailable(status, error);
      }
    }
    const summary = () => {
      check();
      const available = sources.some(s => s.available);
      if (!available && action !== 'sources') invalid('NO_SNAPSHOT', '所选库均不可用，请检查本机快照或重新同步');
      const partial = sources.some(s => !s.available);
      return {...common, ...(single && cursors.length ? location(cursors[0]!.reader.manifest) : {}),
        sources, available, partial, truncated: partial || sources.some(s => s.truncated), skipped: 0};
    };
    if (action === 'sources') return summary();
    if (action === 'read') {
      const {reader} = cursors[0]!;
      const here = location(reader.manifest);
      if (ref !== undefined && ref !== here.ref) conflict('LIBRARY_CHANGED', '资料版本已改变，请重新搜索');
      const article = reader.manifest.articles.find(a => a.path === args.path);
      if (!article) deny('未找到该版本的已发布文档');
      const content = reader.read(article).toString();
      check();
      return {...common, ...here, path: article.path, docId: article.id, contentSha256: article.sha256, content};
    }

    const terms = query.split(/\s+/);
    const matches: Hit[] = [];
    const files: (ReturnType<typeof location> & {path: string; docId: string})[] = [];
    let scanned = 0, bytesRead = 0, visited = 0;
    // Give each source one turn per round. Small libraries release their share
    // immediately. There is one aggregate byte, entry and result budget.
    let pending = cursors;
    while (pending.length && visited < entryLimit) {
      for (const cursor of pending) {
        const {entries, reader, status} = cursor;
        const article = entries[cursor.index];
        if (!article || visited === entryLimit) continue;
        signal.throwIfAborted();
        if (action === 'search' && bytesRead + article.size > byteLimit) {
          status.truncated = true;
          continue;
        }
        cursor.index++;
        visited++;
        const identity = {...location(reader.manifest), path: article.path, docId: article.id};
        if (action === 'list') {
          if (article.path.toLowerCase().includes(query)) files.push(identity);
          continue;
        }
        try {
          bytesRead += article.size;
          const hit = passage(reader.read(article).toString(), terms);
          scanned++;
          status.scanned++;
          if (hit) matches.push({...identity, ...hit, contentSha256: article.sha256});
        } catch (error) {
          if (required) throw error;
          unavailable(status, error);
        }
        if (visited % 32 === 0 || article.size >= 65536) await yieldToLoop();
      }
      pending = pending.filter(c => c.status.available && !c.status.truncated && c.index < c.entries.length);
    }
    for (const cursor of pending) cursor.status.truncated = true;
    const result = summary();
    if (action === 'list') {
      const entries = files.slice(0, 200);
      return {...result, total: files.length, truncated: result.truncated || files.length > entries.length,
        entries, files: single ? entries.map(e => e.path) : undefined};
    }
    const healthy = new Set(sources.filter(s => s.available).map(s => s.sourceId));
    const ranked = matches.filter(hit => healthy.has(hit.sourceId))
      .sort((a, b) => b.priority - a.priority || b.density - a.density);
    const hits = ranked.slice(0, 20).map(({priority, density, ...hit}) => hit);
    return {...result, scanned, bytesRead, hits, truncated: result.truncated || ranked.length > hits.length};
  } finally {
    for (const {reader} of cursors) reader.close();
  }
}
