import { timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { gzipSync } from 'node:zlib';
import { AgoraCoreError } from '../errors.js';
import { join } from 'node:path';
import type { LibraryMount } from '@agora/protocol';
import { invalid } from '../support.js';
import { decodeSnapshot, wireLimit } from './snapshot.js';
import type { KnowledgeStore } from './store.js';

export function libraryToken(home: string, id: string) {
  const dir = join(home, 'tokens'), path = join(dir, id);
  const stat = lstatSync(path);
  if (!lstatSync(dir).isDirectory() || !stat.isFile() || stat.size > 256 || (stat.mode & 0o077))
    invalid('LIBRARY_TOKEN', '请核对知识库令牌文件及权限');
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) invalid('LIBRARY_TOKEN', '知识库令牌格式错误');
  return token;
}

const proposalLimit = 1100 * 1024;
async function jsonInput(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json' ||
      Number(request.headers['content-length']) > proposalLimit) invalid('REQUEST_SIZE','需要小于 1 MiB 的 JSON 提案');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    if ((size += chunk.length) > proposalLimit) invalid('REQUEST_SIZE','请求过大');
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
  catch { invalid('INVALID_REQUEST','需要 UTF-8 JSON'); }
}

// Reader keys only retrieve published articles. Review endpoints require a
// named member, even when the same machine already holds the reader key.
export function knowledgeServer(store: KnowledgeStore, tokenHome: string, staticRoot?: string) {
  const assets = new Map<string, {mime:string; data:Buffer}>();
  if (staticRoot) {
    for (const [name,mime] of [['index.html','text/html'],['review.js','text/javascript'],['style.css','text/css']] as const)
      assets.set(name === 'index.html' ? '/' : '/' + name, {mime, data:readFileSync(join(staticRoot,name))});
  }
  // Cache encoded full snapshots per library head so concurrent syncs never re-scan SQLite or spike container memory.
  const encodedCache = new Map<string, {version: string; raw: Buffer; gzip?: Buffer}>();
  const cachedSnapshot = (source: string, version: string, build: () => Buffer, wantGzip: boolean) => {
    let entry = encodedCache.get(source);
    if (!entry || entry.version !== version) {
      if (encodedCache.size >= 16) encodedCache.delete(encodedCache.keys().next().value!);
      entry = {version, raw: build()};
      encodedCache.set(source, entry);
    }
    if (wantGzip) return entry.gzip ??= gzipSync(entry.raw, {level: 6});
    return entry.raw;
  };
  let receiving = 0;
  let snapshotsInFlight = 0;
  return createServer({requestTimeout: 12000, headersTimeout: 10000, connectionsCheckingInterval: 2000}, async (request, response) => {
    const end = (status: number, bytes?: Buffer, type = 'application/json', extra: Record<string,string> = {}) => {
      response.writeHead(status, {'cache-control': 'no-store', 'content-type': type + '; charset=utf-8',
        'x-content-type-options':'nosniff','referrer-policy':'no-referrer',
        'content-security-policy':"default-src 'self'; frame-ancestors 'none'; form-action 'none'; object-src 'none'; base-uri 'none'",
        ...extra});
      response.end(bytes);
    };
    const json = (status: number, value: unknown) => end(status,Buffer.from(JSON.stringify(value)));
    const url = request.url ?? '', get = request.method === 'GET';
    if (get && url === '/health') return end(204);
    const asset = get && assets.get(url);
    if (asset) return end(200,asset.data,asset.mime);
    const match = /^\/v1\/libraries\/([a-z0-9][a-z0-9_-]{0,63})\/(snapshot|admissions|receipts\/[a-f0-9-]{36}|history\/[a-f0-9-]{36}\/[a-f0-9]{64}\/[a-f0-9-]{36}|proposals(?:\/([0-9a-f-]{36})|\?([A-Za-z0-9_=&-]{1,64}))?)$/.exec(url);
    if (!match || (!get && request.method !== 'POST')) return end(404);
    const [,source,route,id,query] = match;
    if (!source || !route || (route === 'admissions' && get) || (route === 'snapshot' && !get) || (!get && query)) return end(404);
    if (!get && route.includes('/') && !id) return end(404);
    let page = 0, stateFilter: 'pending' | 'history' | undefined;
    if (query) {
      const params = new URLSearchParams(query);
      for (const [k, v] of params) {
        if (k === 'page' && /^\d{1,6}$/.test(v)) page = Number(v);
        else if (k === 'state' && (v === 'pending' || v === 'history')) stateFilter = v;
        else return end(404);
      }
    }
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) return end(403);
    try {
      if (route === 'snapshot' || route.startsWith('history/')) {
        if (snapshotsInFlight >= 16) return end(429);
        snapshotsInFlight++;
        try {
          let expected: Buffer | undefined;
          try { expected = Buffer.from(libraryToken(tokenHome,source)); }
          catch { /* A personal credential can still authorize the member's library. */ }
          const given = Buffer.from(token);
          if (!expected || expected.length !== given.length || !timingSafeEqual(expected,given)) {
            if (!store.memberAccess(source,token)) return end(403);
          }
          if(route.startsWith('history/')) {
            const [,uid,version,docUid]=route.split('/');
            return json(200,store.historical(source,uid!,version!,docUid!));
          }
          const current = store.head(source);
          if (!current) return end(404);
          const from = request.headers['x-agora-base'];
          if (from === current.version) return end(304);
          if (from !== undefined && (typeof from !== 'string' || !store.hasVersion(source,from))) return end(409);
          const wantGzip = /\bgzip\b/i.test(String(request.headers['accept-encoding'] ?? ''));
          const wantDelta = typeof from === 'string' && request.headers['x-agora-delta'] === '1';
          let payload: Buffer;
          if (wantDelta) {
            const deltaRaw = store.encodeDelta(from, current);
            payload = wantGzip ? gzipSync(deltaRaw, {level: 6}) : deltaRaw;
          } else {
            payload = cachedSnapshot(source, current.version, () => store.encode(current), wantGzip);
          }
          return end(200, payload, 'application/json', {
            vary: 'Accept-Encoding, X-Agora-Base, X-Agora-Delta',
            ...(wantGzip && {'content-encoding': 'gzip'}),
          });
        } finally { snapshotsInFlight--; }
      }
      const queue = store.reviews;
      if(route.startsWith('receipts/'))return json(200,queue.operation(source,token,route.slice(9)));
      if (get) return json(200,id ? queue.detail(source,token,id) : queue.list(source,token,page,stateFilter));
      queue.identify(source,token);
      if (receiving >= 12) return end(429);
      receiving++;
      try {
        const body = await jsonInput(request);
        if (request.aborted || response.destroyed) return;
        const execute=()=>route==='admissions' ? queue.admit(source,token,body) :
          id ? queue.decide(source,token,id,body) : queue.submit(source,token,body);
        const op=request.headers['idempotency-key'];
        if(op!==undefined && typeof op!=='string') return end(400);
        return json(id?200:201,op===undefined?execute():queue.operation(source,token,op,route,body,execute));
      } finally { receiving--; }
    } catch (error) {
      if (error instanceof AgoraCoreError) return json(error.statusCode,{code:error.code, message:error.message});
      if (route === 'snapshot') return end(500);
      return json(500,{message:'处理提案失败，请检查格式或联系维护者'});
    }
  });
}

export async function fetchSnapshot(home: string, source: LibraryMount, base: string | undefined, signal: AbortSignal, allowDelta = false) {
  const token = libraryToken(home,source.reader ?? source.id);
  const response = await fetch(source.origin + '/v1/libraries/' + source.id + '/snapshot', {
    signal, redirect: 'error', headers: {
      Authorization: 'Bearer ' + token,
      ...(base && {'X-Agora-Base': base}),
      ...(base && allowDelta && {'X-Agora-Delta': '1'}),
    },
  });
  if (response.status === 304 && base) return;
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > wireLimit) {
    await response.body?.cancel();
    invalid(response.status===401 || response.status===403 ? 'READ_REVOKED' : 'LIBRARY_SYNC', '知识服务拒绝或无法提供此版本，请核对授权和来源');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.byteLength) > wireLimit) invalid('LIBRARY_SYNC', '发布快照超过传输限额');
    chunks.push(Buffer.from(chunk));
  }
  return decodeSnapshot(Buffer.concat(chunks), source.id);
}
