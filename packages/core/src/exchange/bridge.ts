import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { log } from '@agora/protocol';
import { AgoraCoreError } from '../errors.js';
import { exchangeClient } from './client.js';
import { check, ExchangeError, validId, type ClientContext, type ExchangeContext, type RequestBody } from './model.js';

const configPath = (home: string) => join(home, 'operator', 'exchange.json');
const certCodes = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const timeoutCodes = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ETIMEDOUT',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
]);

const routeOf = (path: string) => '/' + path.split('?')[0]!.split('/').filter(Boolean).slice(0, 2).join('/');

function unwrapErrors(error: unknown): Error[] {
  const list: Error[] = [];
  const queue: unknown[] = [error];
  while (queue.length && list.length < 8) {
    const current = queue.shift();
    if (!(current instanceof Error) || list.includes(current)) continue;
    list.push(current);
    const { cause, errors } = current as Error & { cause?: unknown; errors?: unknown[] };
    if (cause !== undefined) queue.push(cause);
    if (Array.isArray(errors)) queue.push(...errors);
  }
  return list;
}

/** Summarizes a fetch transport failure using only safe error categories and ASCII error codes. */
export function describeTransportFailure(error: unknown): string {
  const chain = unwrapErrors(error);
  if (chain.some((err) => /redirect/i.test(err.message) || (err as NodeJS.ErrnoException).code === 'ERR_FR_TOO_MANY_REDIRECTS')) {
    return '服务端或代理返回了重定向，已拒绝跟随';
  }
  const codes = chain
    .map((err) => (err as NodeJS.ErrnoException).code)
    .filter((code): code is string => typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code));
  const cert = codes.find((code) => certCodes.has(code) || /CERT/.test(code));
  if (cert) return `TLS 证书校验失败：${cert}`;
  const timeout = codes.find((code) => timeoutCodes.has(code));
  if (timeout) return `连接超时：${timeout}`;
  if (chain.some((err) => err.name === 'TimeoutError')) return '连接超时';
  const code = codes[0];
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `域名解析失败：${code}`;
  if (code === 'ECONNREFUSED') return `连接被拒绝：${code}`;
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return `连接被重置：${code}`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `网络不可达：${code}`;
  return code ?? '';
}

export { exchangeEnabled } from '../knowledge/home.js';

function readConfig(home: string) {
  const invalid = '请检查 operator/exchange.json 和文件权限（0600）';
  try {
    check(lstatSync(join(home, 'operator')).isDirectory(), invalid);
    const fd = openSync(configPath(home), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      check(stat.isFile() && !(stat.mode & 0o077) && stat.size <= 4096, invalid);
      return readFileSync(fd, 'utf8');
    } finally { closeSync(fd); }
  } catch { throw new ExchangeError(400, invalid); }
}

// This file belongs to the local operator. A repository cannot supply the destination,
// change the account or opt a member into sharing.
export function exchangeContext(ctx: ExchangeContext): ClientContext {
  const raw = readConfig(ctx.home);
  let config;
  try { config = JSON.parse(raw); } catch { throw new ExchangeError(400, '知识服务配置不是有效的 JSON'); }
  const {origin, account, token, policy = 'allow'} = config ?? {};
  check(typeof origin === 'string' && /^(?:https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1)(?::\d+)?$/i.test(origin)
    && new URL(origin).origin === origin, '请使用 HTTPS 服务地址或本机回环地址');
  check(validId(account) && typeof token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(token), '请检查个人知识凭证');
  check(['allow','ask','off'].includes(policy), '推送策略必须为 allow、ask 或 off');

  function guard() {
    ctx.guard();
    check(readConfig(ctx.home) === raw, '知识身份或分享策略已变更，请重新操作', 409);
  }
  return {...ctx, origin, account, policy, autoPublish:config.autoPublish===true, guard, async request(method, path, body) {
    guard();
    check(path.startsWith('/v1/') && !path.includes('..'), '无效的知识操作');
    const write = method !== 'GET';
    if (write) {
      check(policy !== 'off' && (ctx.operator || ctx.agent), '未启用共享写入', 403);
      if (ctx.agent) {
        if (method === 'DELETE')
          check(path.startsWith('/v1/entries/') && validId(path.slice('/v1/entries/'.length)), '撤回需要共享条目编号', 403);
        if (path === '/v1/entries' || method === 'PUT' || method === 'DELETE') body = {...body, agent:true};
      }
    }
    // Do not follow redirects carrying a member credential, including same-site redirects.
    let res: Response;
    try {
      res = await fetch(origin + path, {
        method, body: write ? JSON.stringify(body) : undefined,
        headers: {authorization:'Bearer ' + token, 'content-type':'application/json', 'x-agora-account':account},
        redirect:'error', signal:AbortSignal.any([ctx.signal, AbortSignal.timeout(18_000)]),
      });
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const reason = describeTransportFailure(error);
      log('warn', 'knowledge', `${method} ${routeOf(path)} 连接失败 · ${reason || '网络中断'}`, 'transport');
      throw new ExchangeError(503, `知识服务连接中断${reason ? `（${reason}）` : ''}，保留本机工作稿和未决请求`);
    }
    guard();
    const accountHeader = res.headers.get('x-agora-account');
    if (res.status === 401 && res.headers.get('x-agora-exchange') === '1') {
      await res.body?.cancel();
      throw new ExchangeError(401, '个人知识凭证已失效，请重新授权');
    }
    if (accountHeader !== account || !res.body) {
      await res.body?.cancel();
      log('warn', 'knowledge', `${method} ${routeOf(path)} 响应异常 · HTTP ${res.status}`, 'http');
      throw new ExchangeError(503, '服务不可用或知识账号不匹配');
    }
    const parts: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res.body) {
      bytes += chunk.byteLength;
      check(bytes <= 32 * 1024 * 1024, '知识响应过大，请分批同步', 502);
      parts.push(Buffer.from(chunk));
    }
    guard();
    let data;
    try { data = JSON.parse(Buffer.concat(parts).toString()); }
    catch { throw new ExchangeError(502, '无效的知识服务响应'); }
    if (!res.ok) throw new ExchangeError(res.status, data?.message ?? '知识操作未完成');
    return data;
  }};
}

export async function runExchange(ctx: ExchangeContext, args: RequestBody) {
  try {
    return await exchangeClient(exchangeContext(ctx), args);
  } catch (e) {
    if (e instanceof ExchangeError) throw new AgoraCoreError('EXCHANGE_' + e.status, e.status, e.message);
    throw e;
  }
}
