import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { knowledgeServer } from '../knowledge/transport.js';
import { KnowledgeStore } from '../knowledge/store.js';
import { check, ExchangeError, type RequestBody } from './model.js';
import type { ExchangeStore } from './store.js';

const limit = 1024 * 1024;
async function input(req: IncomingMessage): Promise<RequestBody> {
  check(req.headers['content-type']?.split(';')[0] === 'application/json', '需要 JSON', 415);
  const parts: Buffer[] = [];
  let length = 0;
  for await (const data of req) {
    length += data.length;
    check(length <= limit, '请求过大', 413);
    parts.push(data);
  }
  let body;
  try { body = JSON.parse(new TextDecoder('utf8', {fatal:true}).decode(Buffer.concat(parts))); }
  catch { throw new ExchangeError(400, '需要有效 UTF-8 JSON'); }
  check(body && typeof body === 'object' && !Array.isArray(body), '请求不是对象');
  return body;
}

// An optional bridge to the *read-only* previous service. It expires even if
// the container isn't restarted. It never accepts an exchange credential.
function archive(home: string) {
  const file = join(home, 'legacy-until');
  if (!existsSync(file)) return;
  const expires = Date.parse(readFileSync(file, 'utf8').trim());
  if (!(Date.now() < expires)) return;
  const db = new KnowledgeStore(join(home,'knowledge.sqlite'), true);
  return {expires, server:knowledgeServer(db,home), close:()=>db.close()};
}

export function exchangeServer(store: ExchangeStore, home: string, ui?: string) {
  const legacy = archive(home);
  const assets = new Map<string, {data:Buffer; mime:string}>();
  if (ui) {
    const local = createRequire(resolve(ui,'exchange.js'));
    const files = ['exchange.html','exchange.css','exchange.js','session.js','reader.css','reader.js','marked.js','screen.js'];
    for (const file of files) {
      let path = join(ui,file);
      // The CLI uses its installed dependencies. The container only ships static files.
      if (!existsSync(path) && file === 'marked.js') path = local.resolve('marked');
      if (!existsSync(path) && file === 'screen.js') path = join(ui,'..','node_modules','@agora','core','dist','knowledge','secrets.js');
      const mime = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      assets.set(file==='exchange.html' ? '/' : '/'+file, {data:readFileSync(path),mime});
    }
  }
  let pending = 0;
  const server = createServer({requestTimeout:15000, headersTimeout:10000, connectionsCheckingInterval:2000}, async (req,res) => {
    const url = req.url ?? '';
    const method = req.method;
    res.setHeader('cache-control','no-store');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('content-security-policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function send(status: number, value?: unknown) {
      const json = value !== undefined ? Buffer.from(JSON.stringify(value)) : undefined;
      const compress = json && json.length > 4096 && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
      res.writeHead(status, {'content-type':'application/json; charset=utf-8',
        ...(compress && {'content-encoding':'gzip',vary:'Accept-Encoding'})});
      res.end(compress ? gzipSync(json, {level:3}) : json);
    }
    if (url.startsWith('/v1/libraries/')) {
      if (!legacy || Date.now() >= legacy.expires) return send(410);
      if (method !== 'GET') return send(405, {message:'旧库只读，请改用 agora kb'});
      legacy.server.emit('request',req,res);
      return;
    }
    res.setHeader('x-agora-exchange','1');
    if (method === 'GET' && url === '/health') return send(204);
    const asset = assets.get(url);
    if ((method === 'GET' || method === 'HEAD') && asset) {
      res.writeHead(200, {'content-type':asset.mime+'; charset=utf-8'});
      res.end(method === 'HEAD' ? undefined : asset.data);
      return;
    }
    if (!url.startsWith('/v1/')) return send(404);
    if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'DELETE') return send(405);
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) return send(401);
    if (pending >= 16) return send(429);
    pending++;
    try {
      let principal = store.identify(token);
      res.setHeader('x-agora-account', principal.name);
      if (req.headers['x-agora-account'] && req.headers['x-agora-account'] !== principal.name)
        return send(403, {message:'请核对账号'});
      if (method === 'GET' && url === '/v1/me') {
        return send(200,{name:principal.name,role:principal.role,readOnly:existsSync(join(home,'exchange-readonly'))});
      }
      let body;
      if (method !== 'GET') {
        body = await input(req);
        if (req.aborted || res.destroyed) return;
        if (existsSync(join(home,'exchange-readonly'))) return send(503, {message:'服务临时只读，保留请求号后重试'});
        principal = store.identify(token);
      }
      send(200, store.handle(principal,method,url,body));
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof ExchangeError) return send(error.status, {message:error.message});
      send(500,{message:'知识操作未完成，请核对回执'});
    } finally { pending--; }
  });
  server.once('close',()=>legacy?.close());
  return server;
}
