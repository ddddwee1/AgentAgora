import { timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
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
  let receiving = 0;
  return createServer({requestTimeout: 12000, headersTimeout: 10000, connectionsCheckingInterval: 2000}, async (request, response) => {
    const end = (status: number, bytes?: Buffer, type = 'application/json') => {
      response.writeHead(status, {'cache-control': 'no-store', 'content-type': type + '; charset=utf-8',
        'x-content-type-options':'nosniff','referrer-policy':'no-referrer',
        'content-security-policy':"default-src 'self'; frame-ancestors 'none'; form-action 'none'; object-src 'none'; base-uri 'none'"});
      response.end(bytes);
    };
    const json = (status: number, value: unknown) => end(status,Buffer.from(JSON.stringify(value)));
    const url = request.url ?? '', get = request.method === 'GET';
    if (get && url === '/health') return end(204);
    const asset = get && assets.get(url);
    if (asset) return end(200,asset.data,asset.mime);
    const match = /^\/v1\/libraries\/([a-z0-9][a-z0-9_-]{0,63})\/(snapshot|admissions|proposals(?:\/([0-9a-f-]{36})|\?page=(\d{1,6}))?)$/.exec(url);
    if (!match || (!get && request.method !== 'POST')) return end(404);
    const [,source,route,id,page] = match;
    if (!source || (route === 'admissions' && get) || (route === 'snapshot' && !get) || (!get && page)) return end(404);
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.authorization ?? '')?.[1];
    if (!token) return end(403);
    try {
      if (route === 'snapshot') {
        let expected: Buffer | undefined;
        try { expected = Buffer.from(libraryToken(tokenHome,source)); }
        catch { /* A personal credential can still authorize the member's library. */ }
        const given = Buffer.from(token);
        if (!expected || expected.length !== given.length || !timingSafeEqual(expected,given)) {
          if (!store.memberAccess(source,token)) return end(403);
        }
        const current = store.head(source);
        if (!current) return end(404);
        const from = request.headers['x-agora-base'];
        if (from === current.version) return end(304);
        if (from !== undefined && (typeof from !== 'string' || !store.hasVersion(source,from))) return end(409);
        return end(200,store.encode(current));
      }
      const queue = store.reviews;
      if (get) return json(200,id ? queue.detail(source,token,id) : queue.list(source,token,Number(page ?? 0)));
      queue.identify(source,token);
      if (receiving >= 12) return end(429);
      receiving++;
      try {
        const body = await jsonInput(request);
        if (request.aborted || response.destroyed) return;
        if (route === 'admissions') return json(201,queue.admit(source,token,body));
        return id ? json(200,queue.decide(source,token,id,body)) : json(201,queue.submit(source,token,body));
      } finally { receiving--; }
    } catch (error) {
      if (error instanceof AgoraCoreError) return json(error.statusCode,{code:error.code, message:error.message});
      if (route === 'snapshot') return end(403);
      return json(500,{message:'处理提案失败，请检查格式或联系维护者'});
    }
  });
}

export async function fetchSnapshot(home: string, source: LibraryMount, base: string | undefined, signal: AbortSignal) {
  const token = libraryToken(home, source.id);
  const response = await fetch(source.origin + '/v1/libraries/' + source.id + '/snapshot', {
    signal, redirect: 'error', headers: {Authorization: 'Bearer ' + token, ...(base && {'X-Agora-Base': base})},
  });
  if (response.status === 304 && base) return;
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > wireLimit) {
    await response.body?.cancel();
    invalid('LIBRARY_SYNC', '知识服务拒绝或无法提供此版本，请核对授权和来源');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.byteLength) > wireLimit) invalid('LIBRARY_SYNC', '发布快照超过传输限额');
    chunks.push(Buffer.from(chunk));
  }
  return decodeSnapshot(Buffer.concat(chunks), source.id);
}
